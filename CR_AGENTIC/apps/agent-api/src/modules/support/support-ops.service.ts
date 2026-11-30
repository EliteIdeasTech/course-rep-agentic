import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { prisma, type OnboardingStage } from '@cr-agentic/database';
import {
  buildSupportPush,
  safePortalUrl,
  sanitizeFunnelMessage,
  sessionIsTestAccount,
  supportTestSignal,
  type SupportPushTemplate,
} from '@cr-agentic/shared';
import { AgentNotificationService } from '../notifications/notifications.service';
import { DeepDiscoveryService } from '../onboarding/deep-discovery.service';
import { PortalService } from '../onboarding/portal.service';
import { readBackgroundImportState, sessionCanReceivePush } from '../onboarding/background-import';
import { sessionIsDemo } from '../onboarding/reviewer-demo';
import {
  CourseRepClient,
  type SupportContactInfo,
} from '../../integrations/course-rep/course-rep.client';
import {
  clampInt,
  FAILURE_STAGES,
  failureFromAudit,
  mainApiTestReason,
  outreachPortalStatus,
  planRetry,
  type SupportFailureView,
  portalStatusFor,
  type OutreachChannel,
  type OutreachTemplate,
  type PortalStatus,
} from './support-ops.logic';
import { retryRateDecision } from './support-access.logic';
import { RETRY_AUDIT_ACTION, SupportAccessService } from './support-access.service';
import { createLogger, writeAuditLog } from '@cr-agentic/observability';

/** Buchi's standing rule: no outreach to anyone who signed up before 1 Oct 2026. */
export const OUTREACH_SIGNUP_FLOOR = new Date('2026-10-01T00:00:00+01:00');

type SessionRow = NonNullable<Awaited<ReturnType<typeof prisma.onboardingSession.findFirst>>>;

@Injectable()
export class SupportOpsService {
  private readonly logger = createLogger('support-ops');

  constructor(
    private readonly notifications: AgentNotificationService,
    private readonly deepDiscovery: DeepDiscoveryService,
    private readonly portal: PortalService,
    private readonly courseRep: CourseRepClient,
    private readonly access: SupportAccessService,
  ) {}

  /* ------------------------------ status ------------------------------ */

  async connectStatus(q: { userId?: string; jobId?: string }) {
    if (!q.userId && !q.jobId) throw new BadRequestException('userId or jobId is required');
    const sessions = await prisma.onboardingSession.findMany({
      where: q.jobId ? { id: q.jobId } : { userId: q.userId },
      orderBy: { createdAt: 'desc' },
      take: q.jobId ? 1 : 5,
    });
    if (sessions.length === 0) throw new NotFoundException('No portal-connect sessions found');
    const userId = sessions[0].userId;
    const views = await Promise.all(sessions.map((s) => this.sessionView(s)));
    return {
      userId,
      attemptCount: await prisma.onboardingSession.count({ where: { userId } }),
      sessions: views,
    };
  }

  private async sessionView(s: SessionRow) {
    const [audit, funnel, candidates, account, courseCount, selectedCount, syncedCount, cache] =
      await Promise.all([
        prisma.onboardingAuditEvent.findMany({
          where: { onboardingSessionId: s.id },
          orderBy: { createdAt: 'asc' },
          take: 50,
          select: { fromStage: true, toStage: true, detail: true, createdAt: true },
        }),
        prisma.onboardingFunnelEvent.findMany({
          where: { onboardingSessionId: s.id },
          orderBy: { createdAt: 'desc' },
          take: 30,
          select: {
            event: true,
            step: true,
            reason: true,
            rawReason: true,
            errorClass: true,
            httpStatus: true,
            message: true,
            source: true,
            platform: true,
            appVersion: true,
            createdAt: true,
          },
        }),
        prisma.portalCandidate.findMany({
          where: { onboardingSessionId: s.id },
          orderBy: { confidence: 'desc' },
          take: 10,
          select: { id: true, loginUrl: true, portalName: true, lmsType: true, confidence: true, source: true, selected: true },
        }),
        prisma.connectedAccount.findFirst({
          where: { onboardingSessionId: s.id },
          orderBy: { createdAt: 'desc' },
          select: { id: true, lmsType: true, lmsBaseUrl: true, status: true, discoveryStatus: true, lastSyncAt: true, updatedAt: true },
        }),
        prisma.discoveredCourse.count({ where: { onboardingSessionId: s.id } }),
        prisma.discoveredCourse.count({ where: { onboardingSessionId: s.id, selected: true } }),
        prisma.discoveredCourse.count({ where: { onboardingSessionId: s.id, syncedAt: { not: null } } }),
        s.universityId
          ? prisma.universityCache.findUnique({
              where: { universityId: s.universityId },
              select: { studentPortalUrl: true, lmsType: true, portalDiscoveredAt: true, hints: true, updatedAt: true },
            })
          : Promise.resolve(null),
      ]);
    const funnelFailure = funnel.find((f) => f.event === 'failed');
    const lastFailure: SupportFailureView | null = funnelFailure
      ? { ...funnelFailure, message: sanitizeFunnelMessage(funnelFailure.message ?? '') || null, source: 'funnel' as const }
      : this.lastAuditFailure(audit);
    const meta = (s.metadata ?? {}) as Record<string, unknown>;
    const testSignal = supportTestSignal({
      universityName: s.universityName,
      portalUrls: [account?.lmsBaseUrl, ...candidates.filter((c) => c.selected).map((c) => c.loginUrl)],
    });
    return {
      jobId: s.id,
      stage: s.stage,
      university: { id: s.universityId, name: s.universityName, country: s.country, website: safePortalUrl(s.website) },
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
      expiresAt: s.expiresAt,
      completedAt: s.completedAt,
      isGuest: meta.isGuest === true,
      isTestAccount: sessionIsTestAccount(s.metadata) || testSignal !== null,
      testSignal,
      isDemo: sessionIsDemo(s.metadata),
      lastError: this.safeLastError(s.lastError) ?? this.errorFromFailure(lastFailure),
      lastFailure,
      portalStatus: portalStatusFor({
        stage: s.stage,
        candidateCount: candidates.length,
        lastFailureReason: lastFailure?.reason ?? null,
      }),
      steps: audit.map((a) => ({
        from: a.fromStage,
        to: a.toStage,
        at: a.createdAt,
        reason: typeof (a.detail as { reason?: unknown } | null)?.reason === 'string'
          ? ((a.detail as { reason: string }).reason)
          : null,
      })),
      funnelEvents: funnel,
      portalCandidates: candidates.map((c) => ({ ...c, loginUrl: safePortalUrl(c.loginUrl) })),
      connectedAccount: account ? { ...account, lmsBaseUrl: safePortalUrl(account.lmsBaseUrl) } : null,
      courses: { discovered: courseCount, selected: selectedCount, synced: syncedCount },
      schoolPortalConfig: cache
        ? {
            studentPortalUrl: safePortalUrl(cache.studentPortalUrl),
            lmsType: cache.lmsType,
            portalDiscoveredAt: cache.portalDiscoveredAt,
            updatedAt: cache.updatedAt,
            hints: this.safeHints(cache.hints),
          }
        : null,
      backgroundImport: readBackgroundImportState(s.metadata),
      retryPlan: planRetry({
        stage: s.stage,
        discoveryStatus: account?.discoveryStatus ?? null,
        hasConnectedAccount: Boolean(account),
        expired: s.expiresAt.getTime() <= Date.now(),
        isDemo: sessionIsDemo(s.metadata),
      }),
    };
  }

  /** Latest FAILED / REAUTH_REQUIRED audit row as a sanitized failure. */
  private lastAuditFailure(
    audit: Array<{ fromStage: string | null; toStage: string; detail: unknown; createdAt: Date }>,
  ): SupportFailureView | null {
    for (let i = audit.length - 1; i >= 0; i -= 1) {
      const f = failureFromAudit(audit[i], sanitizeFunnelMessage);
      if (f) return f;
    }
    return null;
  }

  private errorFromFailure(f: { reason?: string | null; rawReason?: string | null; message?: string | null } | null) {
    if (!f) return null;
    return { reason: f.reason ?? null, code: f.rawReason ?? null, message: f.message ?? null };
  }

  /** Funnel `failed` row, else audit failure, else session.lastError, for one session. */
  private async latestFailureFor(sessionId: string, sessionLastError: unknown): Promise<SupportFailureView | null> {
    const [funnel, audit] = await Promise.all([
      prisma.onboardingFunnelEvent.findFirst({
        where: { onboardingSessionId: sessionId, event: 'failed' },
        orderBy: { createdAt: 'desc' },
        select: { reason: true, rawReason: true, message: true, step: true, createdAt: true },
      }),
      prisma.onboardingAuditEvent.findFirst({
        where: { onboardingSessionId: sessionId, toStage: { in: [...FAILURE_STAGES] } },
        orderBy: { createdAt: 'desc' },
        select: { fromStage: true, toStage: true, detail: true, createdAt: true },
      }),
    ]);
    const fromAudit = audit ? failureFromAudit(audit, sanitizeFunnelMessage) : null;
    if (funnel && (!fromAudit || funnel.createdAt >= fromAudit.createdAt)) {
      return { ...funnel, message: sanitizeFunnelMessage(funnel.message ?? '') || null, source: 'funnel' };
    }
    if (fromAudit) return fromAudit;
    const le = this.safeLastError(sessionLastError);
    return le && (le.reason || le.message)
      ? { step: null, reason: le.reason, rawReason: le.code, message: le.message, source: 'session', createdAt: new Date(0) }
      : null;
  }

  private safeLastError(raw: unknown) {
    if (!raw || typeof raw !== 'object') return null;
    const e = raw as Record<string, unknown>;
    return {
      reason: typeof e.reason === 'string' ? e.reason.slice(0, 60) : null,
      code: typeof e.code === 'string' ? e.code.slice(0, 60) : null,
      message: sanitizeFunnelMessage(typeof e.message === 'string' ? e.message : '') || null,
    };
  }

  /** University hints: keep URL-keyed counters and short scalars only. */
  private safeHints(raw: unknown): Record<string, unknown> | null {
    if (!raw || typeof raw !== 'object') return null;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (/pass|secret|token|cookie|credential/i.test(k)) continue;
      if (typeof v === 'number' || typeof v === 'boolean') out[k] = v;
      else if (typeof v === 'string') out[k] = sanitizeFunnelMessage(v).slice(0, 200);
      else if (v && typeof v === 'object' && !Array.isArray(v)) {
        const inner: Record<string, number | string | boolean> = {};
        for (const [ik, iv] of Object.entries(v as Record<string, unknown>).slice(0, 20)) {
          if (typeof iv === 'number' || typeof iv === 'boolean') inner[safePortalUrl(ik) ?? ik.slice(0, 80)] = iv;
          else if (typeof iv === 'string') inner[ik.slice(0, 80)] = sanitizeFunnelMessage(iv).slice(0, 120);
        }
        out[k] = inner;
      } else if (Array.isArray(v)) {
        out[k] = v.filter((x) => typeof x === 'string').slice(0, 10).map((x) => safePortalUrl(x as string) ?? sanitizeFunnelMessage(x).slice(0, 120));
      }
    }
    return out;
  }

  /* ----------------------------- failures ----------------------------- */

  async recentFailures(hoursRaw: unknown) {
    const hours = clampInt(hoursRaw, 24, 1, 72);
    const since = new Date(Date.now() - hours * 3600_000);
    const rows = await prisma.onboardingFunnelEvent.findMany({
      where: { event: 'failed', createdAt: { gte: since } },
      orderBy: { createdAt: 'desc' },
      take: 1000,
      select: {
        onboardingSessionId: true,
        step: true,
        reason: true,
        rawReason: true,
        errorClass: true,
        httpStatus: true,
        message: true,
        source: true,
        platform: true,
        appVersion: true,
        createdAt: true,
      },
    });
    const bySession = new Map<string, { last: (typeof rows)[number]; count: number; reasons: Set<string> }>();
    for (const r of rows) {
      const cur = bySession.get(r.onboardingSessionId);
      if (cur) {
        cur.count += 1;
        if (r.reason) cur.reasons.add(r.reason);
      } else {
        bySession.set(r.onboardingSessionId, { last: r, count: 1, reasons: new Set(r.reason ? [r.reason] : []) });
      }
    }
    // Funnel rows are pruned and older app builds never sent them, so also
    // take FAILED / REAUTH_REQUIRED transitions from the audit trail.
    const auditRows = await prisma.onboardingAuditEvent.findMany({
      where: { toStage: { in: [...FAILURE_STAGES] }, createdAt: { gte: since } },
      orderBy: { createdAt: 'desc' },
      take: 1000,
      select: { onboardingSessionId: true, fromStage: true, toStage: true, detail: true, createdAt: true },
    });
    const auditBySession = new Map<string, { last: SupportFailureView; count: number }>();
    for (const a of auditRows) {
      const f = failureFromAudit(a, sanitizeFunnelMessage);
      if (!f) continue;
      const cur = auditBySession.get(a.onboardingSessionId);
      if (cur) cur.count += 1;
      else auditBySession.set(a.onboardingSessionId, { last: f, count: 1 });
    }
    const sessionIds = [...new Set([...bySession.keys(), ...auditBySession.keys()])];
    const sessions = await prisma.onboardingSession.findMany({
      where: { id: { in: sessionIds } },
      select: {
        id: true,
        userId: true,
        universityId: true,
        universityName: true,
        stage: true,
        metadata: true,
        lastError: true,
        updatedAt: true,
      },
    });
    const items = sessions
      .map((s) => {
        const funnelAgg = bySession.get(s.id);
        const auditAgg = auditBySession.get(s.id);
        const funnelLast: SupportFailureView | null = funnelAgg
          ? {
              ...funnelAgg.last,
              message: sanitizeFunnelMessage(funnelAgg.last.message ?? '') || null,
              source: 'funnel',
            }
          : null;
        const last =
          funnelLast && (!auditAgg || funnelLast.createdAt >= auditAgg.last.createdAt)
            ? funnelLast
            : (auditAgg?.last ?? funnelLast)!;
        const reasons = new Set(funnelAgg?.reasons ?? []);
        if (auditAgg?.last.reason) reasons.add(auditAgg.last.reason);
        const agg = { count: Math.max(funnelAgg?.count ?? 0, auditAgg?.count ?? 0), last, reasons };
        const testSignal = supportTestSignal({ universityName: s.universityName });
        return {
          jobId: s.id,
          userId: s.userId,
          university: { id: s.universityId, name: s.universityName },
          stage: s.stage,
          failureCount: agg.count,
          reasons: [...agg.reasons],
          lastFailure: agg.last,
          lastError: this.safeLastError(s.lastError) ?? this.errorFromFailure(agg.last),
          isGuest: (s.metadata as { isGuest?: unknown } | null)?.isGuest === true,
          isTestAccount: sessionIsTestAccount(s.metadata) || testSignal !== null || sessionIsDemo(s.metadata),
          testSignal,
        };
      })
      .sort((a, b) => b.lastFailure.createdAt.getTime() - a.lastFailure.createdAt.getTime());
    const byReason: Record<string, number> = {};
    for (const i of items) if (!i.isTestAccount) for (const r of i.reasons) byReason[r] = (byReason[r] ?? 0) + 1;
    const bySchool: Record<string, number> = {};
    for (const i of items) if (!i.isTestAccount) bySchool[i.university.name ?? 'unknown'] = (bySchool[i.university.name] ?? 0) + 1;
    // Counts are students only; test / demo rows stay in `items` flagged.
    const testCount = items.filter((i) => i.isTestAccount).length;
    return { hours, since, sessionCount: items.length - testCount, testSessionCount: testCount, byReason, bySchool, items };
  }

  /* ---------------------------- unconnected --------------------------- */

  async unconnected(daysRaw: unknown, limitRaw: unknown) {
    const days = clampInt(daysRaw, 30, 1, 120);
    const limit = clampInt(limitRaw, 50, 1, 200);
    const since = new Date(Math.max(Date.now() - days * 86_400_000, OUTREACH_SIGNUP_FLOOR.getTime()));

    // Users who started portal connect here, plus users the main API knows
    // picked a school (users.universityId) but have no course offerings.
    const sessions = await prisma.onboardingSession.findMany({
      where: { createdAt: { gte: since } },
      orderBy: { createdAt: 'desc' },
      select: { userId: true, metadata: true },
      take: 5000,
    });
    const agentUserIds = [
      ...new Set(sessions.filter((s) => sessionCanReceivePush(s.metadata)).map((s) => s.userId)),
    ];
    const contact: SupportContactInfo[] = [];
    for (let i = 0; i < agentUserIds.length; i += 100) {
      contact.push(...(await this.courseRep.supportContactInfo(agentUserIds.slice(i, i + 100))));
    }
    const fromMain = await this.courseRep.supportUnconnectedUsers(days, 500);
    const merged = new Map<string, SupportContactInfo>();
    for (const c of [...contact, ...fromMain]) merged.set(c.userId, c);

    // A user is test traffic if ANY of their sessions is (App Review robots
    // type the reviewer login as the school, or confirm demo.courserep.org).
    const testUsers = await this.testUserIds([...merged.keys()]);

    const eligible = [...merged.values()]
      .filter((c) => c.eligibleForOutreach && !c.hasCourseOfferings)
      .filter((c) => !testUsers.has(c.userId) && !mainApiTestReason(c))
      // Defence in depth: the main API already applies the floor.
      .filter((c) => c.signupAt && new Date(c.signupAt).getTime() >= OUTREACH_SIGNUP_FLOOR.getTime())
      .sort((a, b) => (b.signupAt ?? '').localeCompare(a.signupAt ?? ''))
      .slice(0, limit);

    const items = await Promise.all(eligible.map((c) => this.unconnectedView(c)));
    return { days, since, floor: OUTREACH_SIGNUP_FLOOR, count: items.length, items };
  }

  /**
   * Session signals first (no network), then the main API's account check
   * (email domain e.g. Firebase Test Lab, Play robot, test flag). Fails closed:
   * if the main API cannot be asked, nothing is sent.
   */
  private async testReasonFor(userId: string): Promise<string | null> {
    const fromSessions = (await this.testUserIds([userId])).get(userId);
    if (fromSessions) return fromSessions;
    let info: SupportContactInfo | undefined;
    try {
      [info] = await this.courseRep.supportContactInfo([userId]);
    } catch (err) {
      this.logger.warn({ userId, err: (err as Error).message }, 'support: contact-info check failed; refusing send');
      return 'eligibility_check_failed';
    }
    return mainApiTestReason(info);
  }

  /** Users with any test / demo / reviewer session, across all their sessions. */
  async testUserIds(userIds: string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    for (let i = 0; i < userIds.length; i += 500) {
      const chunk = userIds.slice(i, i + 500);
      const sessions = await prisma.onboardingSession.findMany({
        where: { userId: { in: chunk } },
        select: { id: true, userId: true, universityName: true, metadata: true, selectedCandidateId: true },
      });
      const selectedIds = sessions.map((s) => s.selectedCandidateId).filter((x): x is string => Boolean(x));
      const [selected, accounts] = await Promise.all([
        selectedIds.length
          ? prisma.portalCandidate.findMany({ where: { id: { in: selectedIds } }, select: { id: true, loginUrl: true } })
          : Promise.resolve([] as Array<{ id: string; loginUrl: string | null }>),
        prisma.connectedAccount.findMany({
          where: { onboardingSessionId: { in: sessions.map((s) => s.id) } },
          select: { onboardingSessionId: true, lmsBaseUrl: true },
        }),
      ]);
      const urlById = new Map(selected.map((c) => [c.id, c.loginUrl]));
      const accountUrls = new Map<string, string[]>();
      for (const a of accounts) {
        if (!a.onboardingSessionId || !a.lmsBaseUrl) continue;
        accountUrls.set(a.onboardingSessionId, [...(accountUrls.get(a.onboardingSessionId) ?? []), a.lmsBaseUrl]);
      }
      for (const s of sessions) {
        if (out.has(s.userId)) continue;
        const reason = sessionIsTestAccount(s.metadata)
          ? 'test_account'
          : sessionIsDemo(s.metadata)
            ? 'demo_session'
            : supportTestSignal({
                universityName: s.universityName,
                portalUrls: [
                  s.selectedCandidateId ? urlById.get(s.selectedCandidateId) : null,
                  ...(accountUrls.get(s.id) ?? []),
                ],
              });
        if (reason) out.set(s.userId, reason);
      }
    }
    return out;
  }

  private async unconnectedView(c: SupportContactInfo) {
    const latest = await prisma.onboardingSession.findFirst({
      where: { userId: c.userId },
      orderBy: { createdAt: 'desc' },
    });
    const attemptCount = latest ? await prisma.onboardingSession.count({ where: { userId: c.userId } }) : 0;
    let portalUrl: string | null = null;
    let lastError: Record<string, unknown> | null = null;
    let portalStatus: PortalStatus = 'unknown';
    if (latest) {
      const [account, candidate, failure, candidateCount] = await Promise.all([
        prisma.connectedAccount.findFirst({ where: { onboardingSessionId: latest.id }, orderBy: { createdAt: 'desc' }, select: { lmsBaseUrl: true } }),
        prisma.portalCandidate.findFirst({
          where: latest.selectedCandidateId ? { id: latest.selectedCandidateId } : { onboardingSessionId: latest.id },
          orderBy: { confidence: 'desc' },
          select: { loginUrl: true },
        }),
        this.latestFailureFor(latest.id, latest.lastError),
        prisma.portalCandidate.count({ where: { onboardingSessionId: latest.id } }),
      ]);
      portalUrl = safePortalUrl(account?.lmsBaseUrl) ?? safePortalUrl(candidate?.loginUrl);
      lastError = failure ? { ...failure } : null;
      portalStatus = portalStatusFor({ stage: latest.stage, candidateCount, lastFailureReason: failure?.reason ?? null });
    }
    return {
      userId: c.userId,
      signupAt: c.signupAt,
      school: {
        id: latest?.universityId ?? c.universityId,
        name: latest?.universityName ?? c.universityName,
      },
      startedPortalConnect: Boolean(latest),
      latestJobId: latest?.id ?? null,
      stage: latest?.stage ?? null,
      portalUrl,
      portalStatus,
      lastError,
      attemptCount,
      contact: { hasEmail: c.hasEmail, hasPushToken: c.hasPushToken },
      lastOutreachAt: c.lastOutreachAt,
    };
  }

  /* ------------------------------- retry ------------------------------ */

  /**
   * Server-side retrigger (deep scrape or portal discovery). Rate limited per
   * student and globally (RETRY_LIMITS, counted from audit_logs so it holds
   * across restarts). Never needs or takes portal credentials.
   */
  async retryImport(userId: string, sessionId?: string, opts: { actor?: string; issueId?: string } = {}) {
    const actor = opts.actor ?? 'support_agent';
    const session = await this.pickSession(userId, sessionId);
    const account = await prisma.connectedAccount.findFirst({
      where: { onboardingSessionId: session.id },
      orderBy: { createdAt: 'desc' },
      select: { id: true, discoveryStatus: true },
    });
    const plan = planRetry({
      stage: session.stage,
      discoveryStatus: account?.discoveryStatus ?? null,
      hasConnectedAccount: Boolean(account),
      expired: session.expiresAt.getTime() <= Date.now(),
      isDemo: sessionIsDemo(session.metadata),
    });
    if (plan.action === 'none') {
      throw new ConflictException({ jobId: session.id, stage: session.stage, retried: false, reason: plan.reason });
    }
    const history = await this.access.retryHistory(session.userId);
    const rate = retryRateDecision({
      userRecent: history.user.map((r) => r.createdAt),
      globalLastHour: history.global.map((r) => r.createdAt),
      now: new Date(),
    });
    if (!rate.allowed) {
      throw new HttpException(
        { jobId: session.id, retried: false, reason: 'rate_limited', detail: rate.reason, retryAfterSec: rate.retryAfterSec, limits: history.limits },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    const result =
      plan.action === 'deep_scrape'
        ? await this.deepDiscovery.start(session.userId, session.id)
        : await this.portal.discover(session.userId, session.id);
    this.logger.info({ jobId: session.id, userId, action: plan.action, actor }, 'Support retry started');
    await writeAuditLog({
      action: RETRY_AUDIT_ACTION,
      resourceType: 'support_retry',
      resourceId: session.userId,
      metadata: { actor, jobId: session.id, action: plan.action, issueId: opts.issueId ?? null },
    }).catch((err) => this.logger.warn({ err: (err as Error).message }, 'retry audit write failed'));
    if (opts.issueId) {
      await this.access
        .logIssueEvent(opts.issueId, actor, 'retry', { jobId: session.id, action: plan.action })
        .catch(() => undefined);
    }
    return { jobId: session.id, retried: true, action: plan.action, result };
  }

  private async pickSession(userId: string, sessionId?: string): Promise<SessionRow> {
    const session = sessionId
      ? await prisma.onboardingSession.findFirst({ where: { id: sessionId, userId } })
      : await prisma.onboardingSession.findFirst({
          where: { userId, stage: { not: 'CANCELLED' as OnboardingStage } },
          orderBy: { createdAt: 'desc' },
        });
    if (!session) throw new NotFoundException('No portal-connect session for this user');
    return session;
  }

  /* -------------------------- success pushes -------------------------- */

  /**
   * One of the two allow-listed success pushes. No free text. Rate limit: one
   * per template per user per Lagos day (dedupe key also enforced by the main API).
   */
  async sendTemplatePush(
    userId: string,
    template: SupportPushTemplate,
    sessionId?: string,
    source: 'support_agent' | 'auto' = 'support_agent',
  ) {
    const session = await this.pickSession(userId, sessionId).catch(() => null);
    if (session && !sessionCanReceivePush(session.metadata)) {
      throw new ConflictException({ sent: false, reason: 'guest_session_not_claimed' });
    }
    const testReason = await this.testReasonFor(userId);
    if (testReason) {
      throw new ConflictException({ sent: false, reason: 'test_or_demo_account', detail: testReason });
    }
    const push = buildSupportPush(template, {
      userId,
      sessionId: session?.id ?? null,
      universityName: session?.universityName ?? null,
      now: new Date(),
    });
    const existing = await prisma.agentNotification.findFirst({
      where: { userId, dedupeKey: push.dedupeKey },
      select: { id: true, createdAt: true },
    });
    if (existing) {
      throw new HttpException(
        { sent: false, reason: 'rate_limited', detail: 'One push per template per user per day', previous: existing },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    const local = await this.notifications.sendNotification({
      userId,
      title: push.title,
      message: push.message,
      dedupeKey: push.dedupeKey,
      metadata: { ...push.data, requestedBy: source },
    });
    this.logger.info({ userId, template, jobId: session?.id, source }, 'Support push queued');
    return { sent: true, queued: true, notificationId: local.id, dedupeKey: push.dedupeKey, title: push.title, message: push.message };
  }

  /* ------------------------------ outreach ---------------------------- */

  /**
   * Templated email / push to a student who has not connected. Rendering,
   * eligibility (signup >= 1 Oct 2026, not test/reviewer), the 7-day rate
   * limit, idempotency and the send log all live in the main API, which owns
   * users, devices and the email provider.
   */
  async outreach(
    userId: string,
    dto: {
      channel: OutreachChannel;
      template: OutreachTemplate;
      idempotencyKey: string;
      note?: string;
      dryRun?: boolean;
      sessionId?: string;
      portalStatus?: PortalStatus;
    },
  ) {
    const session = await this.pickSession(userId, dto.sessionId).catch(() => null);
    const testReason = await this.testReasonFor(userId);
    if (testReason) {
      throw new ConflictException({ sent: false, reason: 'test_or_demo_account', detail: testReason });
    }
    let portalStatus: PortalStatus = dto.portalStatus ?? 'unknown';
    if (!dto.portalStatus && session) {
      const [candidateCount, failure] = await Promise.all([
        prisma.portalCandidate.count({ where: { onboardingSessionId: session.id } }),
        prisma.onboardingFunnelEvent.findFirst({
          where: { onboardingSessionId: session.id, event: 'failed' },
          orderBy: { createdAt: 'desc' },
          select: { reason: true },
        }),
      ]);
      portalStatus = portalStatusFor({ stage: session.stage, candidateCount, lastFailureReason: failure?.reason ?? null });
    }
    try {
      return await this.courseRep.supportOutreach({
        userId,
        channel: dto.channel,
        template: dto.template,
        idempotencyKey: dto.idempotencyKey,
        dryRun: dto.dryRun === true,
        note: dto.note,
        variables: {
          schoolName: session?.universityName ?? undefined,
          // The main API outreach templates do not know 'unreachable' yet. The
          // portal was found and the student can sign in on their phone, so the
          // closest copy is 'found' ("you're one sign-in away"), never
          // 'login_failed'.
          portalStatus: outreachPortalStatus(portalStatus),
        },
        context: { jobId: session?.id ?? null, requestedBy: 'support_agent' },
      });
    } catch (err) {
      const e = err as { status?: number; body?: string };
      if (e.status && e.status >= 400 && e.status < 500) {
        let body: unknown = e.body;
        try {
          body = JSON.parse(e.body ?? '');
        } catch {
          /* keep text */
        }
        throw new HttpException(body ?? { message: 'Outreach rejected' }, e.status);
      }
      throw err;
    }
  }
}
