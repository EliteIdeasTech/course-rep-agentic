import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  getSupportPortalGuidance,
  prisma,
  Prisma,
  universityCacheIdFor,
  universityKeysFor,
  type LmsType,
} from '@cr-agentic/database';
import {
  portalMatchKey,
  safePortalUrl,
  sanitizeFunnelMessage,
  sessionIsTestAccount,
  storablePortalUrl,
  supportTestSignal,
} from '@cr-agentic/shared';
import { createLogger, writeAuditLog } from '@cr-agentic/observability';
import { sessionIsDemo } from '../onboarding/reviewer-demo';
import { clampInt, failureFromAudit, FAILURE_STAGES, planRetry } from './support-ops.logic';
import {
  cleanSupportText,
  credentialTextReason,
  isAllowedPrLink,
  ISSUE_TEXT_MAX,
  isOpenStatus,
  ISSUE_STATUSES,
  mergeFeed,
  NOTE_MAX,
  normalizeActor,
  OPEN_ISSUE_STATUSES,
  parseSince,
  planPinRevert,
  resolvedAtFor,
  RETRY_LIMITS,
  sanitizeStudentInfo,
  summarizeFailures,
  urlCarriesCredential,
  type FailureRow,
  type FeedItem,
  type StudentInfo,
  type StudentInfoInput,
} from './support-access.logic';
import type {
  CreateIssueDto,
  CreatePortalOverrideDto,
  IssueCommentDto,
  RevertOverrideDto,
  UpdateIssueDto,
} from './support-access.dto';

export const RETRY_AUDIT_ACTION = 'support_retry.started';

type Json = Prisma.InputJsonValue;

/**
 * Support agent access to CR Agentic: shared issue tracker, reversible portal
 * overrides, stalled-import list, feed and summary. Every write stores the
 * caller's actor + timestamps and an audit_logs row. Nothing here accepts or
 * returns student portal credentials.
 */
@Injectable()
export class SupportAccessService {
  private readonly logger = createLogger('support-access');

  /* ================================ issues ================================ */

  async createIssue(dto: CreateIssueDto) {
    const actor = this.actor(dto.actor);
    this.rejectCredentialText({ details: dto.details });
    if (urlCarriesCredential(dto.portalUrl)) throw new BadRequestException('portalUrl must not contain credentials');
    const studentInfo = this.studentInfo(dto.studentInfo);

    if (dto.idempotencyKey) {
      const existing = await prisma.supportIssue.findUnique({ where: { idempotencyKey: dto.idempotencyKey } });
      if (existing) return { created: false, issue: this.issueView(existing) };
    }

    let { userId, universityId, universityName } = dto;
    let jobId = dto.jobId ?? null;
    let portalUrl = storablePortalUrl(dto.portalUrl ?? null);
    if (jobId || userId) {
      const session = jobId
        ? await prisma.onboardingSession.findUnique({ where: { id: jobId } })
        : await prisma.onboardingSession.findFirst({ where: { userId }, orderBy: { createdAt: 'desc' } });
      if (jobId && !session) throw new NotFoundException('jobId not found');
      if (session && userId && session.userId !== userId) throw new BadRequestException('jobId belongs to another user');
      if (session) {
        jobId = session.id;
        userId = session.userId;
        universityId = universityId ?? session.universityId ?? undefined;
        universityName = universityName ?? session.universityName;
        if (!portalUrl && session.selectedCandidateId) {
          const c = await prisma.portalCandidate.findUnique({ where: { id: session.selectedCandidateId }, select: { loginUrl: true } });
          portalUrl = safePortalUrl(c?.loginUrl ?? null);
        }
      }
    }
    if (!universityName?.trim()) throw new BadRequestException('universityName is required (or pass userId / jobId)');
    // A student-supplied portal URL is the most useful thing discovery can get.
    if (studentInfo?.portalUrl && !dto.portalUrl) portalUrl = studentInfo.portalUrl;

    const issue = await prisma.$transaction(async (tx) => {
      const row = await tx.supportIssue.create({
        data: {
          userId: userId ?? null,
          onboardingSessionId: jobId,
          universityId: universityId ?? null,
          universityName: universityName!.trim(),
          portalUrl,
          step: dto.step ?? null,
          symptom: dto.symptom,
          details: cleanSupportText(dto.details, ISSUE_TEXT_MAX),
          studentInfo: (studentInfo ?? undefined) as Json | undefined,
          severity: dto.severity ?? 'normal',
          source: dto.source ?? (actor === 'builder' || actor === 'buchi' ? 'builder' : 'support_agent'),
          idempotencyKey: dto.idempotencyKey ?? null,
          createdBy: actor,
          updatedBy: actor,
        },
      });
      await tx.supportIssueEvent.create({
        data: { issueId: row.id, actor, kind: 'created', toStatus: row.status, data: { symptom: row.symptom, step: row.step } },
      });
      return row;
    });
    await this.audit('support_issue.created', 'support_issue', issue.id, actor, {
      symptom: issue.symptom,
      school: issue.universityName,
      userId: issue.userId,
      jobId: issue.onboardingSessionId,
      hasStudentPortalUrl: Boolean(studentInfo?.portalUrl),
    });
    this.logger.warn(
      { issueId: issue.id, symptom: issue.symptom, school: issue.universityName, userId: issue.userId, actor },
      'Support issue opened',
    );
    return { created: true, issue: this.issueView(issue) };
  }

  async listIssues(q: { status?: string; school?: string; userId?: string; universityId?: string; limit?: string; since?: string }) {
    const limit = clampInt(q.limit, 50, 1, 200);
    const status = (q.status ?? 'open').trim();
    const statusWhere =
      status === 'all'
        ? {}
        : status === 'open'
          ? { status: { in: [...OPEN_ISSUE_STATUSES] } }
          : (ISSUE_STATUSES as readonly string[]).includes(status)
            ? { status }
            : null;
    if (!statusWhere) throw new BadRequestException(`status must be open, all or one of ${ISSUE_STATUSES.join(', ')}`);
    const where: Prisma.SupportIssueWhereInput = {
      ...statusWhere,
      ...(q.school ? { universityName: { contains: q.school.slice(0, 100), mode: 'insensitive' } } : {}),
      ...(q.userId ? { userId: q.userId } : {}),
      ...(q.universityId ? { universityId: q.universityId } : {}),
      ...(q.since ? { updatedAt: { gte: parseSince(q.since, new Date(), 24 * 30, 365) } } : {}),
    };
    const [rows, counts] = await Promise.all([
      prisma.supportIssue.findMany({ where, orderBy: { updatedAt: 'desc' }, take: limit, include: { _count: { select: { events: true } } } }),
      prisma.supportIssue.groupBy({ by: ['status'], _count: { _all: true } }),
    ]);
    return {
      status,
      count: rows.length,
      totalsByStatus: Object.fromEntries(counts.map((c) => [c.status, c._count._all])),
      items: rows.map((r) => ({ ...this.issueView(r), eventCount: r._count.events })),
    };
  }

  async getIssue(id: string) {
    const issue = await prisma.supportIssue.findUnique({
      where: { id },
      include: { events: { orderBy: { createdAt: 'asc' }, take: 200 } },
    });
    if (!issue) throw new NotFoundException('Issue not found');
    let live: Record<string, unknown> | null = null;
    if (issue.onboardingSessionId || issue.userId) {
      const s = issue.onboardingSessionId
        ? await prisma.onboardingSession.findUnique({ where: { id: issue.onboardingSessionId } })
        : await prisma.onboardingSession.findFirst({ where: { userId: issue.userId! }, orderBy: { createdAt: 'desc' } });
      if (s) {
        const courses = await prisma.discoveredCourse.count({ where: { onboardingSessionId: s.id } });
        live = { jobId: s.id, stage: s.stage, updatedAt: s.updatedAt, coursesDiscovered: courses };
      }
    }
    return {
      ...this.issueView(issue),
      live,
      events: issue.events.map((e) => ({
        id: e.id,
        at: e.createdAt,
        actor: e.actor,
        kind: e.kind,
        fromStatus: e.fromStatus,
        toStatus: e.toStatus,
        note: e.note,
        data: e.data,
      })),
    };
  }

  async updateIssue(id: string, dto: UpdateIssueDto) {
    const actor = this.actor(dto.actor);
    this.rejectCredentialText({ note: dto.note, resolution: dto.resolution });
    if (dto.linkPr && !isAllowedPrLink(dto.linkPr)) {
      throw new BadRequestException('linkPr must be a github.com/EliteIdeasTech/<repo>/pull/<n> or cursor.com/codebase/.../pull/<n> link');
    }
    const incomingInfo = this.studentInfo(dto.studentInfo);
    const current = await prisma.supportIssue.findUnique({ where: { id } });
    if (!current) throw new NotFoundException('Issue not found');

    const data: Prisma.SupportIssueUpdateInput = { updatedBy: actor };
    const events: Array<Omit<Prisma.SupportIssueEventCreateManyInput, 'issueId'>> = [];
    const now = new Date();
    if (dto.status && dto.status !== current.status) {
      data.status = dto.status;
      data.resolvedAt = resolvedAtFor(dto.status, current.resolvedAt, now);
      events.push({ actor, kind: 'status', fromStatus: current.status, toStatus: dto.status, note: cleanSupportText(dto.note, NOTE_MAX) });
    } else if (dto.note) {
      events.push({ actor, kind: 'comment', note: cleanSupportText(dto.note, NOTE_MAX) });
    }
    if (dto.severity && dto.severity !== current.severity) {
      data.severity = dto.severity;
      events.push({ actor, kind: 'severity', data: { from: current.severity, to: dto.severity } });
    }
    if (dto.assignee && dto.assignee !== current.assignee) {
      data.assignee = dto.assignee;
      events.push({ actor, kind: 'assigned', data: { from: current.assignee, to: dto.assignee } });
    }
    if (dto.linkPr && !current.linkedPrs.includes(dto.linkPr.trim())) {
      data.linkedPrs = { push: dto.linkPr.trim() };
      events.push({ actor, kind: 'pr_linked', data: { url: dto.linkPr.trim() } });
    }
    if (dto.resolution) {
      data.resolution = cleanSupportText(dto.resolution, NOTE_MAX);
      events.push({ actor, kind: 'resolution', note: data.resolution as string });
    }
    if (incomingInfo) {
      const merged = this.mergeStudentInfo(current.studentInfo as StudentInfo | null, incomingInfo);
      data.studentInfo = merged as unknown as Json;
      if (merged.portalUrl && !current.portalUrl) data.portalUrl = merged.portalUrl;
      events.push({ actor, kind: 'student_info', data: { portalUrl: Boolean(incomingInfo.portalUrl), screenshots: incomingInfo.screenshots.length, attachmentRefs: incomingInfo.attachmentRefs.length } });
    }
    if (events.length === 0) return { updated: false, issue: this.issueView(current) };

    const updated = await prisma.$transaction(async (tx) => {
      const row = await tx.supportIssue.update({ where: { id }, data });
      await tx.supportIssueEvent.createMany({ data: events.map((e) => ({ ...e, issueId: id, data: (e.data ?? undefined) as Json | undefined })) });
      return row;
    });
    await this.audit('support_issue.updated', 'support_issue', id, actor, { kinds: events.map((e) => e.kind), status: updated.status });
    return { updated: true, issue: this.issueView(updated) };
  }

  async commentIssue(id: string, dto: IssueCommentDto) {
    const actor = this.actor(dto.actor);
    this.rejectCredentialText({ note: dto.note });
    const exists = await prisma.supportIssue.findUnique({ where: { id }, select: { id: true } });
    if (!exists) throw new NotFoundException('Issue not found');
    const [event] = await prisma.$transaction([
      prisma.supportIssueEvent.create({ data: { issueId: id, actor, kind: 'comment', note: cleanSupportText(dto.note, NOTE_MAX) } }),
      prisma.supportIssue.update({ where: { id }, data: { updatedBy: actor } }),
    ]);
    await this.audit('support_issue.commented', 'support_issue', id, actor, { noteLength: dto.note.length });
    return { id: event.id, at: event.createdAt, actor, kind: 'comment', note: event.note };
  }

  /** Called by the retry endpoint when an issueId is passed. */
  async logIssueEvent(issueId: string, actor: string, kind: string, data: Record<string, unknown>) {
    const exists = await prisma.supportIssue.findUnique({ where: { id: issueId }, select: { id: true } });
    if (!exists) return;
    await prisma.supportIssueEvent.create({ data: { issueId, actor, kind, data: data as Json } });
    await prisma.supportIssue.update({ where: { id: issueId }, data: { updatedBy: actor } });
  }

  private issueView(r: {
    id: string;
    userId: string | null;
    onboardingSessionId: string | null;
    universityId: string | null;
    universityName: string;
    portalUrl: string | null;
    step: string | null;
    symptom: string;
    details: string | null;
    studentInfo: unknown;
    status: string;
    severity: string;
    source: string;
    assignee: string | null;
    linkedPrs: string[];
    resolution: string | null;
    createdBy: string;
    updatedBy: string;
    resolvedAt: Date | null;
    createdAt: Date;
    updatedAt: Date;
  }) {
    return {
      id: r.id,
      status: r.status,
      open: isOpenStatus(r.status),
      severity: r.severity,
      symptom: r.symptom,
      step: r.step,
      school: { id: r.universityId, name: r.universityName },
      userId: r.userId,
      jobId: r.onboardingSessionId,
      portalUrl: r.portalUrl,
      details: r.details,
      studentInfo: r.studentInfo ?? null,
      source: r.source,
      assignee: r.assignee,
      linkedPrs: r.linkedPrs,
      resolution: r.resolution,
      createdBy: r.createdBy,
      updatedBy: r.updatedBy,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
      resolvedAt: r.resolvedAt,
    };
  }

  private mergeStudentInfo(cur: StudentInfo | null, next: StudentInfo): StudentInfo {
    const base: StudentInfo = cur ?? { portalUrl: null, screenshots: [], attachmentRefs: [], notes: null };
    const shots = [...base.screenshots];
    for (const s of next.screenshots) if (!shots.some((x) => x.url === s.url)) shots.push(s);
    return {
      portalUrl: next.portalUrl ?? base.portalUrl,
      screenshots: shots.slice(0, 10),
      attachmentRefs: [...new Set([...base.attachmentRefs, ...next.attachmentRefs])].slice(0, 20),
      notes: next.notes ? cleanSupportText([base.notes, next.notes].filter(Boolean).join('\n'), 1000) : base.notes,
    };
  }

  /* ============================ portal overrides ============================ */

  async schoolPortal(q: { universityId?: string; name?: string }) {
    if (!q.universityId && !q.name?.trim()) throw new BadRequestException('universityId or name is required');
    const cache = await this.findCache(q.universityId ?? null, q.name ?? null);
    const name = q.name?.trim() || cache?.name;
    if (!name) throw new NotFoundException('School not found; pass name');
    const keys = new Set(universityKeysFor({ universityId: q.universityId ?? null, universityName: name }));
    if (cache) keys.add(cache.universityId);

    const sessions = await prisma.onboardingSession.findMany({
      where: {
        OR: [
          ...(q.universityId ? [{ universityId: q.universityId }] : []),
          { universityName: { equals: name, mode: 'insensitive' as const } },
        ],
      },
      orderBy: { createdAt: 'desc' },
      take: 40,
      select: { id: true, userId: true, stage: true, metadata: true, universityName: true, selectedCandidateId: true, createdAt: true },
    });
    const sessionIds = sessions.map((s) => s.id);
    const [overrides, candidates, accounts, issues, guidance] = await Promise.all([
      prisma.supportPortalOverride.findMany({ where: { universityKey: { in: [...keys] } }, orderBy: { createdAt: 'desc' }, take: 50 }),
      sessionIds.length
        ? prisma.portalCandidate.findMany({
            where: { onboardingSessionId: { in: sessionIds } },
            select: { onboardingSessionId: true, id: true, loginUrl: true, lmsType: true, source: true, selected: true, createdAt: true, metadata: true },
          })
        : Promise.resolve([]),
      sessionIds.length
        ? prisma.connectedAccount.findMany({ where: { onboardingSessionId: { in: sessionIds } }, select: { lmsBaseUrl: true, status: true, discoveryStatus: true } })
        : Promise.resolve([]),
      prisma.supportIssue.findMany({
        where: {
          OR: [...(q.universityId ? [{ universityId: q.universityId }] : []), { universityName: { equals: name, mode: 'insensitive' as const } }],
        },
        orderBy: { updatedAt: 'desc' },
        take: 20,
        select: { id: true, status: true, symptom: true, portalUrl: true, updatedAt: true },
      }),
      getSupportPortalGuidance({ universityId: q.universityId ?? cache?.universityId ?? null, universityName: name }),
    ]);

    const byKey = new Map<string, { url: string | null; lmsType: string; suggested: number; selected: number; connected: number; blockedFromServer: boolean; lastSeen: Date }>();
    for (const c of candidates) {
      const key = portalMatchKey(c.loginUrl) ?? c.loginUrl;
      const cur = byKey.get(key) ?? { url: safePortalUrl(c.loginUrl), lmsType: c.lmsType, suggested: 0, selected: 0, connected: 0, blockedFromServer: false, lastSeen: c.createdAt };
      cur.suggested += 1;
      if (c.selected) cur.selected += 1;
      if ((c.metadata as { blockedFromServer?: boolean } | null)?.blockedFromServer) cur.blockedFromServer = true;
      if (c.createdAt > cur.lastSeen) cur.lastSeen = c.createdAt;
      byKey.set(key, cur);
    }
    for (const a of accounts) {
      const key = portalMatchKey(a.lmsBaseUrl);
      if (key && byKey.has(key)) byKey.get(key)!.connected += 1;
    }
    const hints = (cache?.hints ?? {}) as { portalLoginSuccesses?: Record<string, { count?: number; lastSuccessAt?: string }>; supportPin?: { overrideId?: string } };
    const loginSuccesses = Object.entries(hints.portalLoginSuccesses ?? {}).slice(0, 20).map(([url, v]) => ({
      url: safePortalUrl(url),
      count: typeof v?.count === 'number' ? v.count : 0,
      lastSuccessAt: v?.lastSuccessAt ?? null,
    }));
    const badKeys = new Set(guidance.bad);
    return {
      school: { name, universityId: q.universityId ?? null, cacheKey: cache?.universityId ?? universityCacheIdFor({ universityId: q.universityId, universityName: name }) },
      cache: cache
        ? {
            studentPortalUrl: safePortalUrl(cache.studentPortalUrl),
            lmsType: cache.lmsType,
            portalDiscoveredAt: cache.portalDiscoveredAt,
            pinnedByOverrideId: hints.supportPin?.overrideId ?? null,
            updatedAt: cache.updatedAt,
          }
        : null,
      discoveryGuidance: guidance,
      overrides: overrides.map((o) => this.overrideView(o)),
      candidatesSeen: [...byKey.entries()]
        .map(([key, v]) => ({ matchKey: key, ...v, markedBad: badKeys.has(key) }))
        .sort((a, b) => b.connected - a.connected || b.selected - a.selected || b.suggested - a.suggested),
      loginSuccesses,
      recentSessions: sessions.slice(0, 10).map((s) => ({
        jobId: s.id,
        userId: s.userId,
        stage: s.stage,
        createdAt: s.createdAt,
        isTest: sessionIsTestAccount(s.metadata) || sessionIsDemo(s.metadata) || supportTestSignal({ universityName: s.universityName }) !== null,
      })),
      issues,
    };
  }

  async createOverride(dto: CreatePortalOverrideDto) {
    const actor = this.actor(dto.actor);
    this.rejectCredentialText({ reason: dto.reason });
    if (urlCarriesCredential(dto.loginUrl)) throw new BadRequestException('loginUrl must not contain credentials');
    const url = storablePortalUrl(dto.loginUrl);
    const matchKey = portalMatchKey(url);
    if (!url || !matchKey) throw new BadRequestException('loginUrl is not a usable public http(s) URL');
    const name = dto.universityName.trim();
    const cache = await this.findCache(dto.universityId ?? null, name);
    const universityKey = cache?.universityId ?? universityCacheIdFor({ universityId: dto.universityId, universityName: name });
    const keys = new Set([universityKey, ...universityKeysFor({ universityId: dto.universityId ?? null, universityName: name })]);

    const active = await prisma.supportPortalOverride.findMany({ where: { universityKey: { in: [...keys] }, revertedAt: null } });
    const same = active.find((o) => o.kind === dto.kind && o.matchKey === matchKey);
    if (same) return { created: false, override: this.overrideView(same) };
    const clash = active.find((o) => o.matchKey === matchKey && (dto.kind === 'bad' ? o.kind !== 'bad' : o.kind === 'bad'));
    if (clash) {
      throw new ConflictException({ reason: 'conflicting_override', detail: `Revert ${clash.kind} override ${clash.id} first`, overrideId: clash.id });
    }
    if (dto.kind === 'pin') {
      const pin = active.find((o) => o.kind === 'pin');
      if (pin) throw new ConflictException({ reason: 'active_pin_exists', detail: `Revert pin ${pin.id} first`, overrideId: pin.id });
    }

    const reason = cleanSupportText(dto.reason, 500) ?? dto.reason.slice(0, 500);
    const lmsType = (dto.lmsType as LmsType | undefined) ?? null;
    const row = await prisma.$transaction(async (tx) => {
      let previous: Json | undefined;
      if (dto.kind === 'pin') {
        const cur = await tx.universityCache.findUnique({ where: { universityId: universityKey } });
        previous = { hadCacheRow: Boolean(cur), studentPortalUrl: cur?.studentPortalUrl ?? null, lmsType: cur?.lmsType ?? null };
      }
      const created = await tx.supportPortalOverride.create({
        data: {
          universityKey,
          universityId: dto.universityId ?? null,
          universityName: name,
          kind: dto.kind,
          loginUrl: url,
          matchKey,
          lmsType: dto.kind === 'bad' ? null : lmsType,
          reason,
          issueId: dto.issueId ?? null,
          previous,
          createdBy: actor,
        },
      });
      if (dto.kind === 'pin') {
        const cur = await tx.universityCache.findUnique({ where: { universityId: universityKey } });
        const hints = { ...((cur?.hints as Record<string, unknown> | null) ?? {}), supportPin: { url, overrideId: created.id, at: new Date().toISOString() } };
        await tx.universityCache.upsert({
          where: { universityId: universityKey },
          create: { universityId: universityKey, name, studentPortalUrl: url, lmsType: lmsType ?? undefined, portalDiscoveredAt: new Date(), hints: hints as Json },
          update: { studentPortalUrl: url, ...(lmsType ? { lmsType } : {}), portalDiscoveredAt: new Date(), hints: hints as Json },
        });
      }
      if (dto.issueId) {
        const issue = await tx.supportIssue.findUnique({ where: { id: dto.issueId }, select: { id: true } });
        if (issue) {
          await tx.supportIssueEvent.create({ data: { issueId: dto.issueId, actor, kind: 'portal_override', data: { overrideId: created.id, kind: dto.kind, url } } });
        }
      }
      return created;
    });
    await this.audit('support_portal_override.created', 'support_portal_override', row.id, actor, {
      kind: row.kind,
      school: name,
      universityKey,
      url,
      lmsType: row.lmsType,
      issueId: row.issueId,
    });
    const cacheMarkedBad = dto.kind === 'bad' && cache?.studentPortalUrl && portalMatchKey(cache.studentPortalUrl) === matchKey;
    return {
      created: true,
      override: this.overrideView(row),
      ...(cacheMarkedBad ? { note: 'This URL is the school\'s cached portal; discovery will now skip it. Pin a replacement if you know it.' } : {}),
    };
  }

  async revertOverride(id: string, dto: RevertOverrideDto) {
    const actor = this.actor(dto.actor);
    this.rejectCredentialText({ reason: dto.reason });
    const o = await prisma.supportPortalOverride.findUnique({ where: { id } });
    if (!o) throw new NotFoundException('Override not found');
    if (o.revertedAt) throw new ConflictException({ reason: 'already_reverted', revertedAt: o.revertedAt, revertedBy: o.revertedBy });

    let cacheRestored = false;
    let note: string | undefined;
    const row = await prisma.$transaction(async (tx) => {
      if (o.kind === 'pin') {
        const cur = await tx.universityCache.findUnique({ where: { universityId: o.universityKey } });
        const plan = planPinRevert(o, cur?.studentPortalUrl ?? null);
        const hints = { ...((cur?.hints as Record<string, unknown> | null) ?? {}) };
        const pinRef = hints.supportPin as { overrideId?: string } | undefined;
        if (pinRef?.overrideId === o.id) delete hints.supportPin;
        if (cur && plan.restoreCache) {
          const prev = (o.previous ?? {}) as { studentPortalUrl?: string | null; lmsType?: LmsType | null };
          await tx.universityCache.update({
            where: { universityId: o.universityKey },
            data: { studentPortalUrl: prev.studentPortalUrl ?? null, lmsType: prev.lmsType ?? null, hints: hints as Json },
          });
          cacheRestored = true;
        } else if (cur) {
          await tx.universityCache.update({ where: { universityId: o.universityKey }, data: { hints: hints as Json } });
          note = plan.note;
        }
      }
      const updated = await tx.supportPortalOverride.update({
        where: { id },
        data: { revertedAt: new Date(), revertedBy: actor, revertReason: cleanSupportText(dto.reason, 500) },
      });
      if (o.issueId) {
        const issue = await tx.supportIssue.findUnique({ where: { id: o.issueId }, select: { id: true } });
        if (issue) await tx.supportIssueEvent.create({ data: { issueId: o.issueId, actor, kind: 'portal_override_reverted', data: { overrideId: o.id, kind: o.kind } } });
      }
      return updated;
    });
    await this.audit('support_portal_override.reverted', 'support_portal_override', id, actor, { kind: o.kind, cacheRestored, note });
    return { reverted: true, cacheRestored, ...(note ? { note } : {}), override: this.overrideView(row) };
  }

  async listOverrides(q: { active?: string; school?: string; limit?: string }) {
    const limit = clampInt(q.limit, 50, 1, 200);
    const activeOnly = q.active !== 'false';
    const rows = await prisma.supportPortalOverride.findMany({
      where: {
        ...(activeOnly ? { revertedAt: null } : {}),
        ...(q.school ? { universityName: { contains: q.school.slice(0, 100), mode: 'insensitive' as const } } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: limit,
    });
    return { active: activeOnly, count: rows.length, items: rows.map((o) => this.overrideView(o)) };
  }

  private overrideView(o: {
    id: string; universityKey: string; universityId: string | null; universityName: string; kind: string; loginUrl: string;
    matchKey: string; lmsType: string | null; reason: string; issueId: string | null; previous: unknown; createdBy: string;
    revertedAt: Date | null; revertedBy: string | null; revertReason: string | null; createdAt: Date;
  }) {
    const prev = (o.previous ?? null) as { studentPortalUrl?: string | null; lmsType?: string | null } | null;
    return {
      id: o.id,
      kind: o.kind,
      active: !o.revertedAt,
      school: { name: o.universityName, universityId: o.universityId, cacheKey: o.universityKey },
      loginUrl: o.loginUrl,
      matchKey: o.matchKey,
      lmsType: o.lmsType,
      reason: o.reason,
      issueId: o.issueId,
      previous: prev ? { studentPortalUrl: safePortalUrl(prev.studentPortalUrl ?? null), lmsType: prev.lmsType ?? null } : null,
      createdBy: o.createdBy,
      createdAt: o.createdAt,
      revertedAt: o.revertedAt,
      revertedBy: o.revertedBy,
      revertReason: o.revertReason,
    };
  }

  private async findCache(universityId: string | null, name: string | null) {
    if (universityId) {
      const byId = await prisma.universityCache.findUnique({ where: { universityId } });
      if (byId) return byId;
    }
    if (!name?.trim()) return null;
    const derived = await prisma.universityCache.findUnique({ where: { universityId: universityCacheIdFor({ universityName: name }) } });
    if (derived) return derived;
    return prisma.universityCache.findFirst({ where: { name: { equals: name.trim(), mode: 'insensitive' } } });
  }

  /* ================================ imports ================================ */

  /** Connected portals whose course import found nothing or failed. */
  async stalledImports(daysRaw: unknown, limitRaw: unknown, testUserIds: (ids: string[]) => Promise<Map<string, string>>) {
    const days = clampInt(daysRaw, 7, 1, 60);
    const limit = clampInt(limitRaw, 50, 1, 200);
    const since = new Date(Date.now() - days * 86_400_000);
    const accounts = await prisma.connectedAccount.findMany({
      where: { createdAt: { gte: since }, onboardingSessionId: { not: null }, status: { not: 'REVOKED' } },
      orderBy: { createdAt: 'desc' },
      take: 1000,
      select: { id: true, userId: true, onboardingSessionId: true, lmsType: true, lmsBaseUrl: true, status: true, discoveryStatus: true, createdAt: true, updatedAt: true },
    });
    const sessionIds = [...new Set(accounts.map((a) => a.onboardingSessionId!))];
    if (sessionIds.length === 0) return { days, since, count: 0, items: [] };
    const [courseCounts, sessions, tests] = await Promise.all([
      prisma.discoveredCourse.groupBy({ by: ['onboardingSessionId'], where: { onboardingSessionId: { in: sessionIds } }, _count: { _all: true } }),
      prisma.onboardingSession.findMany({ where: { id: { in: sessionIds } } }),
      testUserIds([...new Set(accounts.map((a) => a.userId))]),
    ]);
    const countBy = new Map(courseCounts.map((c) => [c.onboardingSessionId, c._count._all]));
    const sessionBy = new Map(sessions.map((s) => [s.id, s]));
    const seen = new Set<string>();
    const stalled = accounts.filter((a) => {
      const sid = a.onboardingSessionId!;
      if (seen.has(sid)) return false;
      seen.add(sid);
      const s = sessionBy.get(sid);
      if (!s || s.stage === 'CANCELLED') return false;
      return (countBy.get(sid) ?? 0) === 0 || a.discoveryStatus === 'FAILED';
    });
    const items = await Promise.all(
      stalled.slice(0, limit).map(async (a) => {
        const s = sessionBy.get(a.onboardingSessionId!)!;
        const [failure, lastRetry] = await Promise.all([
          prisma.onboardingFunnelEvent.findFirst({
            where: { onboardingSessionId: s.id, event: 'failed' },
            orderBy: { createdAt: 'desc' },
            select: { step: true, reason: true, rawReason: true, message: true, createdAt: true },
          }),
          prisma.auditLog.findFirst({ where: { action: RETRY_AUDIT_ACTION, resourceId: s.userId }, orderBy: { createdAt: 'desc' }, select: { createdAt: true } }),
        ]);
        return {
          userId: s.userId,
          jobId: s.id,
          school: { id: s.universityId, name: s.universityName },
          stage: s.stage,
          account: { status: a.status, discoveryStatus: a.discoveryStatus, lmsType: a.lmsType, lmsBaseUrl: safePortalUrl(a.lmsBaseUrl), connectedAt: a.createdAt, updatedAt: a.updatedAt },
          coursesDiscovered: countBy.get(s.id) ?? 0,
          lastFailure: failure ? { ...failure, message: sanitizeFunnelMessage(failure.message ?? '') || null } : null,
          retryPlan: planRetry({
            stage: s.stage,
            discoveryStatus: a.discoveryStatus,
            hasConnectedAccount: true,
            expired: s.expiresAt.getTime() <= Date.now(),
            isDemo: sessionIsDemo(s.metadata),
          }),
          lastRetryAt: lastRetry?.createdAt ?? null,
          isTest: tests.has(s.userId),
          testReason: tests.get(s.userId) ?? null,
        };
      }),
    );
    return { days, since, count: items.length, studentCount: items.filter((i) => !i.isTest).length, items };
  }

  /** Retriggers recorded for a student (and globally) for the rate limiter. */
  async retryHistory(userId: string) {
    const now = Date.now();
    const [user, global] = await Promise.all([
      prisma.auditLog.findMany({
        where: { action: RETRY_AUDIT_ACTION, resourceId: userId, createdAt: { gte: new Date(now - 86_400_000) } },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true, metadata: true },
      }),
      prisma.auditLog.findMany({
        where: { action: RETRY_AUDIT_ACTION, createdAt: { gte: new Date(now - 3_600_000) } },
        select: { createdAt: true },
      }),
    ]);
    return { user, global, limits: RETRY_LIMITS };
  }

  /* ============================= feed / summary ============================= */

  async feed(sinceRaw: unknown, limitRaw: unknown) {
    const now = new Date();
    const since = parseSince(sinceRaw, now, 24, 30);
    const limit = clampInt(limitRaw, 100, 1, 500);
    const [events, overrides, reverts, failures, retries] = await Promise.all([
      prisma.supportIssueEvent.findMany({
        where: { createdAt: { gte: since } },
        orderBy: { createdAt: 'desc' },
        take: limit,
        include: { issue: { select: { universityName: true, userId: true, symptom: true, status: true } } },
      }),
      prisma.supportPortalOverride.findMany({ where: { createdAt: { gte: since } }, orderBy: { createdAt: 'desc' }, take: limit }),
      prisma.supportPortalOverride.findMany({ where: { revertedAt: { gte: since } }, orderBy: { revertedAt: 'desc' }, take: limit }),
      prisma.onboardingFunnelEvent.findMany({
        where: { event: 'failed', createdAt: { gte: since } },
        orderBy: { createdAt: 'desc' },
        take: limit,
        select: {
          onboardingSessionId: true, step: true, reason: true, rawReason: true, source: true, createdAt: true,
          onboardingSession: { select: { userId: true, universityName: true, metadata: true } },
        },
      }),
      prisma.auditLog.findMany({ where: { action: RETRY_AUDIT_ACTION, createdAt: { gte: since } }, orderBy: { createdAt: 'desc' }, take: limit }),
    ]);
    const items = mergeFeed(
      [
        events.map((e) => ({
          at: e.createdAt, type: 'issue' as const, issueId: e.issueId, kind: e.kind, actor: e.actor,
          fromStatus: e.fromStatus, toStatus: e.toStatus, note: e.note, school: e.issue.universityName,
          userId: e.issue.userId, symptom: e.issue.symptom, issueStatus: e.issue.status,
        })),
        overrides.map((o) => ({ at: o.createdAt, type: 'override' as const, kind: `${o.kind}_added`, overrideId: o.id, actor: o.createdBy, school: o.universityName, url: o.loginUrl })),
        reverts.map((o) => ({ at: o.revertedAt!, type: 'override' as const, kind: `${o.kind}_reverted`, overrideId: o.id, actor: o.revertedBy, school: o.universityName, url: o.loginUrl })),
        failures.map((f) => ({
          at: f.createdAt, type: 'failure' as const, jobId: f.onboardingSessionId, userId: f.onboardingSession.userId,
          school: f.onboardingSession.universityName, step: f.step, reason: f.reason, rawReason: f.rawReason, source: f.source,
          isTest: sessionIsTestAccount(f.onboardingSession.metadata) || sessionIsDemo(f.onboardingSession.metadata) ||
            supportTestSignal({ universityName: f.onboardingSession.universityName }) !== null,
        })),
        retries.map((r) => {
          const m = (r.metadata ?? {}) as Record<string, unknown>;
          return { at: r.createdAt, type: 'retry' as const, userId: r.resourceId, jobId: m.jobId ?? null, action: m.action ?? null, actor: m.actor ?? null };
        }),
      ] as FeedItem[][],
      limit,
    );
    return { since, until: now, count: items.length, items };
  }

  async summary(q: { days?: string; period?: string }) {
    const days = q.period === 'day' ? 1 : q.period === 'week' ? 7 : clampInt(q.days, 7, 1, 30);
    const now = new Date();
    const since = new Date(now.getTime() - days * 86_400_000);
    const [funnel, audit] = await Promise.all([
      prisma.onboardingFunnelEvent.findMany({
        where: { event: 'failed', createdAt: { gte: since } },
        take: 5000,
        select: { onboardingSessionId: true, step: true, reason: true },
      }),
      prisma.onboardingAuditEvent.findMany({
        where: { toStage: { in: [...FAILURE_STAGES] }, createdAt: { gte: since } },
        take: 5000,
        select: { onboardingSessionId: true, fromStage: true, toStage: true, detail: true, createdAt: true },
      }),
    ]);
    const funnelSessions = new Set(funnel.map((f) => f.onboardingSessionId));
    const auditRows = audit
      .filter((a) => !funnelSessions.has(a.onboardingSessionId))
      .map((a) => ({ a, f: failureFromAudit(a, sanitizeFunnelMessage) }))
      .filter((x) => x.f);
    const sessionIds = [...new Set([...funnelSessions, ...auditRows.map((x) => x.a.onboardingSessionId)])];
    const sessions = sessionIds.length
      ? await prisma.onboardingSession.findMany({ where: { id: { in: sessionIds } }, select: { id: true, universityName: true, metadata: true } })
      : [];
    const sBy = new Map(sessions.map((s) => [s.id, s]));
    const isTest = (id: string) => {
      const s = sBy.get(id);
      return !s ? false : sessionIsTestAccount(s.metadata) || sessionIsDemo(s.metadata) || supportTestSignal({ universityName: s.universityName }) !== null;
    };
    const rows: FailureRow[] = [
      ...funnel.map((f) => ({ sessionId: f.onboardingSessionId, universityName: sBy.get(f.onboardingSessionId)?.universityName ?? null, step: f.step, reason: f.reason, isTest: isTest(f.onboardingSessionId) })),
      ...auditRows.map(({ a, f }) => ({ sessionId: a.onboardingSessionId, universityName: sBy.get(a.onboardingSessionId)?.universityName ?? null, step: f!.step, reason: f!.reason, isTest: isTest(a.onboardingSessionId) })),
    ];

    const [started, completed, issuesOpened, issuesClosed, openByStatus, openBySymptom, overridesAdded, overridesReverted, retries] = await Promise.all([
      prisma.onboardingSession.count({ where: { createdAt: { gte: since } } }),
      prisma.onboardingSession.count({ where: { completedAt: { gte: since } } }),
      prisma.supportIssue.count({ where: { createdAt: { gte: since } } }),
      prisma.supportIssue.count({ where: { resolvedAt: { gte: since } } }),
      prisma.supportIssue.groupBy({ by: ['status'], where: { status: { in: [...OPEN_ISSUE_STATUSES] } }, _count: { _all: true } }),
      prisma.supportIssue.groupBy({ by: ['symptom'], where: { status: { in: [...OPEN_ISSUE_STATUSES] } }, _count: { _all: true } }),
      prisma.supportPortalOverride.groupBy({ by: ['kind'], where: { createdAt: { gte: since } }, _count: { _all: true } }),
      prisma.supportPortalOverride.count({ where: { revertedAt: { gte: since } } }),
      prisma.auditLog.count({ where: { action: RETRY_AUDIT_ACTION, createdAt: { gte: since } } }),
    ]);
    return {
      period: { days, since, until: now },
      funnel: { sessionsStarted: started, sessionsCompleted: completed, note: 'counts include test sessions' },
      failures: summarizeFailures(rows),
      issues: {
        openedInPeriod: issuesOpened,
        closedInPeriod: issuesClosed,
        openByStatus: Object.fromEntries(openByStatus.map((r) => [r.status, r._count._all])),
        openBySymptom: Object.fromEntries(openBySymptom.map((r) => [r.symptom, r._count._all])),
      },
      portalOverrides: { addedByKind: Object.fromEntries(overridesAdded.map((r) => [r.kind, r._count._all])), reverted: overridesReverted },
      retriggers: retries,
    };
  }

  /* ================================ helpers ================================ */

  private actor(raw: string): string {
    const a = normalizeActor(raw);
    if (!a) throw new BadRequestException('actor must be a lowercase slug, e.g. support_agent');
    return a;
  }

  private rejectCredentialText(fields: Record<string, unknown>) {
    for (const [k, v] of Object.entries(fields)) {
      if (credentialTextReason(v)) {
        throw new BadRequestException(`${k} looks like it contains a password, OTP, cookie or token. Never send student credentials.`);
      }
    }
  }

  private studentInfo(input: StudentInfoInput | undefined): StudentInfo | null {
    try {
      return sanitizeStudentInfo(input);
    } catch (e) {
      throw new BadRequestException((e as Error).message);
    }
  }

  private async audit(action: string, resourceType: string, resourceId: string, actor: string, metadata: Record<string, unknown>) {
    await writeAuditLog({ action, resourceType, resourceId, actorId: undefined, metadata: { actor, ...metadata } }).catch((err) =>
      this.logger.warn({ action, resourceId, err: (err as Error).message }, 'audit write failed'),
    );
  }
}
