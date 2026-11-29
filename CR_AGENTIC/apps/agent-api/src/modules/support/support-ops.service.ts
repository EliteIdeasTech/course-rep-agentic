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
  type SupportPushTemplate,
} from '@cr-agentic/shared';
import { createLogger } from '@cr-agentic/observability';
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
  planRetry,
  portalStatusFor,
  type OutreachChannel,
  type OutreachTemplate,
  type PortalStatus,
} from './support-ops.logic';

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
    const lastFailure = funnel.find((f) => f.event === 'failed');
    const meta = (s.metadata ?? {}) as Record<string, unknown>;
    return {
      jobId: s.id,
      stage: s.stage,
      university: { id: s.universityId, name: s.universityName, country: s.country, website: safePortalUrl(s.website) },
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
      expiresAt: s.expiresAt,
      completedAt: s.completedAt,
      isGuest: meta.isGuest === true,
      isTestAccount: sessionIsTestAccount(s.metadata),
      isDemo: sessionIsDemo(s.metadata),
      lastError: this.safeLastError(s.lastError),
      lastFailure: lastFailure ?? null,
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
    const sessions = await prisma.onboardingSession.findMany({
      where: { id: { in: [...bySession.keys()] } },
      select: { id: true, userId: true, universityId: true, universityName: true, stage: true, metadata: true, updatedAt: true },
    });
    const items = sessions
      .map((s) => {
        const agg = bySession.get(s.id)!;
        return {
          jobId: s.id,
          userId: s.userId,
          university: { id: s.universityId, name: s.universityName },
          stage: s.stage,
          failureCount: agg.count,
          reasons: [...agg.reasons],
          lastFailure: agg.last,
          isGuest: (s.metadata as { isGuest?: unknown } | null)?.isGuest === true,
          isTestAccount: sessionIsTestAccount(s.metadata),
        };
      })
      .sort((a, b) => b.lastFailure.createdAt.getTime() - a.lastFailure.createdAt.getTime());
    const byReason: Record<string, number> = {};
    for (const i of items) for (const r of i.reasons) byReason[r] = (byReason[r] ?? 0) + 1;
    const bySchool: Record<string, number> = {};
    for (const i of items) bySchool[i.university.name] = (bySchool[i.university.name] ?? 0) + 1;
    return { hours, since, sessionCount: items.length, byReason, bySchool, items };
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
      ...new Set(
        sessions
          .filter((s) => !sessionIsTestAccount(s.metadata) && !sessionIsDemo(s.metadata) && sessionCanReceivePush(s.metadata))
          .map((s) => s.userId),
      ),
    ];
    const contact: SupportContactInfo[] = [];
    for (let i = 0; i < agentUserIds.length; i += 100) {
      contact.push(...(await this.courseRep.supportContactInfo(agentUserIds.slice(i, i + 100))));
    }
    const fromMain = await this.courseRep.supportUnconnectedUsers(days, 500);
    const merged = new Map<string, SupportContactInfo>();
    for (const c of [...contact, ...fromMain]) merged.set(c.userId, c);

    const eligible = [...merged.values()]
      .filter((c) => c.eligibleForOutreach && !c.hasCourseOfferings)
      // Defence in depth: the main API already applies the floor.
      .filter((c) => c.signupAt && new Date(c.signupAt).getTime() >= OUTREACH_SIGNUP_FLOOR.getTime())
      .sort((a, b) => (b.signupAt ?? '').localeCompare(a.signupAt ?? ''))
      .slice(0, limit);

    const items = await Promise.all(eligible.map((c) => this.unconnectedView(c)));
    return { days, since, floor: OUTREACH_SIGNUP_FLOOR, count: items.length, items };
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
        prisma.onboardingFunnelEvent.findFirst({
          where: { onboardingSessionId: latest.id, event: 'failed' },
          orderBy: { createdAt: 'desc' },
          select: { reason: true, rawReason: true, message: true, step: true, createdAt: true },
        }),
        prisma.portalCandidate.count({ where: { onboardingSessionId: latest.id } }),
      ]);
      portalUrl = safePortalUrl(account?.lmsBaseUrl) ?? safePortalUrl(candidate?.loginUrl);
      lastError = failure ?? this.safeLastError(latest.lastError);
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

  async retryImport(userId: string, sessionId?: string) {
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
    const result =
      plan.action === 'deep_scrape'
        ? await this.deepDiscovery.start(session.userId, session.id)
        : await this.portal.discover(session.userId, session.id);
    this.logger.info({ jobId: session.id, userId, action: plan.action }, 'Support retry started');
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
    if (session && (sessionIsTestAccount(session.metadata) || sessionIsDemo(session.metadata))) {
      throw new ConflictException({ sent: false, reason: 'test_or_demo_account' });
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
    if (session && (sessionIsTestAccount(session.metadata) || sessionIsDemo(session.metadata))) {
      throw new ConflictException({ sent: false, reason: 'test_or_demo_account' });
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
          portalStatus,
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
