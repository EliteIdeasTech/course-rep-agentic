import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { Prisma, emitSupportEvent, prisma, supportWebhookConfig, type OnboardingStage } from '@cr-agentic/database';
import {
  STUCK_WATCH_STAGES,
  funnelStepForStage,
  parseStuckMinutes,
  stuckMinutesFor,
  type SupportPushTemplate,
} from '@cr-agentic/shared';
import { createLogger } from '@cr-agentic/observability';
import { SupportOpsService } from './support-ops.service';
import { readBackgroundImportState } from '../onboarding/background-import';

interface SupportWatchState {
  stuckReported?: string[];
  autoPushed?: Partial<Record<SupportPushTemplate, string>>;
}

function readWatch(metadata: unknown): SupportWatchState {
  const raw = (metadata as { supportWatch?: unknown } | null)?.supportWatch;
  return raw && typeof raw === 'object' ? { ...(raw as SupportWatchState) } : {};
}

/**
 * Every minute:
 *  - stuck: sessions with no progress for SUPPORT_STUCK_MINUTES (default 15)
 *    in a server-owned stage get one `stuck` webhook per stage. Only runs when
 *    SUPPORT_WEBHOOK_URL + SECRET are set.
 *  - auto push (SUPPORT_AUTO_PUSH_ENABLED=true, default OFF): sends the
 *    courses_imported / portal_found templates without waiting for the agent.
 */
@Injectable()
export class SupportWatchService {
  private readonly logger = createLogger('support-watch');
  private running = false;

  constructor(
    private readonly config: ConfigService,
    private readonly ops: SupportOpsService,
  ) {}

  @Cron('0 * * * * *')
  async tick() {
    if (this.running) return;
    this.running = true;
    try {
      if (supportWebhookConfig()) await this.stuckSweep();
      if (this.config.get<string>('SUPPORT_AUTO_PUSH_ENABLED') === 'true') await this.autoPushSweep();
    } catch (err) {
      this.logger.error({ err }, 'Support watch tick failed');
    } finally {
      this.running = false;
    }
  }

  async stuckSweep(now = new Date()) {
    const threshold = parseStuckMinutes(this.config.get<string>('SUPPORT_STUCK_MINUTES'));
    const sessions = await prisma.onboardingSession.findMany({
      where: {
        stage: { in: [...STUCK_WATCH_STAGES] as OnboardingStage[] },
        expiresAt: { gt: now },
        updatedAt: { gte: new Date(now.getTime() - 24 * 3600_000), lte: new Date(now.getTime() - threshold * 60_000) },
      },
      orderBy: { updatedAt: 'asc' },
      take: 100,
      select: { id: true, stage: true, updatedAt: true, expiresAt: true, metadata: true },
    });
    for (const s of sessions) {
      const watch = readWatch(s.metadata);
      if (watch.stuckReported?.includes(s.stage)) continue;
      const [funnel, account, course] = await Promise.all([
        prisma.onboardingFunnelEvent.findFirst({ where: { onboardingSessionId: s.id }, orderBy: { createdAt: 'desc' }, select: { createdAt: true } }),
        prisma.connectedAccount.findFirst({ where: { onboardingSessionId: s.id }, orderBy: { createdAt: 'desc' }, select: { updatedAt: true, discoveryStatus: true } }),
        prisma.discoveredCourse.findFirst({ where: { onboardingSessionId: s.id }, orderBy: { createdAt: 'desc' }, select: { createdAt: true } }),
      ]);
      const lastProgressAt = new Date(
        Math.max(s.updatedAt.getTime(), funnel?.createdAt.getTime() ?? 0, account?.updatedAt.getTime() ?? 0, course?.createdAt.getTime() ?? 0),
      );
      const mins = stuckMinutesFor(
        {
          stage: s.stage,
          discoveryStatus: (account?.discoveryStatus as string | undefined) ?? null,
          lastProgressAt,
          expiresAt: s.expiresAt,
          alreadyReported: watch.stuckReported ?? [],
          now,
        },
        threshold,
      );
      if (mins === null) continue;
      await this.writeWatch(s.id, { ...watch, stuckReported: [...(watch.stuckReported ?? []), s.stage] });
      emitSupportEvent('stuck', s.id, { step: funnelStepForStage(s.stage), stuckMinutes: mins, errorCode: 'stuck' });
      this.logger.info({ jobId: s.id, stage: s.stage, minutes: Math.round(mins) }, 'Portal connect stuck; support notified');
    }
  }

  async autoPushSweep(now = new Date()) {
    const windowStart = new Date(now.getTime() - 30 * 60_000);
    // courses_imported: deep scrape finished with courses in the last 30 min.
    const accounts = await prisma.connectedAccount.findMany({
      where: { discoveryStatus: 'COMPLETE', updatedAt: { gte: windowStart }, onboardingSessionId: { not: null } },
      select: { onboardingSessionId: true },
      take: 100,
    });
    for (const a of accounts) {
      const s = await prisma.onboardingSession.findUnique({ where: { id: a.onboardingSessionId! } });
      if (!s || s.stage === 'CANCELLED') continue;
      const watch = readWatch(s.metadata);
      if (watch.autoPushed?.courses_imported) continue;
      // The student already asked for (and got) the background-import push.
      if (readBackgroundImportState(s.metadata)?.notified?.ready) continue;
      const n = await prisma.discoveredCourse.count({ where: { onboardingSessionId: s.id } });
      if (n === 0) continue;
      await this.autoSend(s.id, s.userId, 'courses_imported', watch);
    }

    // portal_found: discovery suggested a portal 5-30 min ago and the student
    // has not moved on (likely left the app).
    const delayMin = Math.max(1, Number(this.config.get<string>('SUPPORT_AUTO_PUSH_PORTAL_FOUND_DELAY_MINUTES') ?? 5) || 5);
    const suggested = await prisma.onboardingSession.findMany({
      where: {
        stage: 'PORTAL_SUGGESTED' as OnboardingStage,
        expiresAt: { gt: now },
        updatedAt: { gte: windowStart, lte: new Date(now.getTime() - delayMin * 60_000) },
      },
      take: 100,
    });
    for (const s of suggested) {
      const watch = readWatch(s.metadata);
      if (watch.autoPushed?.portal_found) continue;
      const candidates = await prisma.portalCandidate.count({ where: { onboardingSessionId: s.id } });
      if (candidates === 0) continue;
      await this.autoSend(s.id, s.userId, 'portal_found', watch);
    }
  }

  private async autoSend(sessionId: string, userId: string, template: SupportPushTemplate, watch: SupportWatchState) {
    // Claim first so a restart cannot double-send; the daily dedupe key is the backstop.
    await this.writeWatch(sessionId, { ...watch, autoPushed: { ...watch.autoPushed, [template]: new Date().toISOString() } });
    try {
      await this.ops.sendTemplatePush(userId, template, sessionId, 'auto');
    } catch (err) {
      const status = (err as { getStatus?: () => number }).getStatus?.();
      if (status !== 429 && status !== 409) this.logger.warn({ err, sessionId, template }, 'Auto push failed');
    }
  }

  private async writeWatch(sessionId: string, watch: SupportWatchState) {
    const fresh = await prisma.onboardingSession.findUnique({ where: { id: sessionId }, select: { metadata: true } });
    const metadata = { ...((fresh?.metadata as Record<string, unknown> | null) ?? {}), supportWatch: watch };
    await prisma.onboardingSession.update({
      where: { id: sessionId },
      // Keep updatedAt meaningful for progress detection: Prisma bumps it, so the
      // stuck check also looks at funnel/account/course timestamps and remembers
      // which stages were reported.
      data: { metadata: metadata as unknown as Prisma.InputJsonValue },
    });
  }
}
