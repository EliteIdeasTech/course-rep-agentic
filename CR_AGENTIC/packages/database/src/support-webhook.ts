import { randomUUID } from 'crypto';
import {
  SUPPORT_HUB_SIGNATURE_HEADER,
  SUPPORT_SIGNATURE_HEADER,
  buildSupportWebhookPayload,
  safePortalUrl,
  sessionIsTestAccount,
  signSupportWebhookBody,
  supportTestSignal,
  type SupportEventKind,
  type SupportWebhookPayload,
} from '@cr-agentic/shared';
import { prisma } from './index';

/**
 * Outbound portal-connect support webhook.
 *
 * Env (all optional; unset URL or secret = disabled, nothing is sent):
 *   SUPPORT_WEBHOOK_URL         target (the support agent's webhook routine)
 *   SUPPORT_WEBHOOK_SECRET      HMAC-SHA256 key for X-CR-Signature and X-Hub-Signature-256
 *   SUPPORT_WEBHOOK_TIMEOUT_MS  per-request timeout, default 3000, max 10000
 *   SUPPORT_WEBHOOK_INCLUDE_TEST  "true" to also send for test / reviewer accounts
 *
 * Fire-and-forget: `emitSupportEvent` returns immediately and never throws, so
 * it can sit inside the import path without blocking or breaking it.
 */

export interface SupportEventExtra {
  step?: string | null;
  errorCode?: string | null;
  rawErrorCode?: string | null;
  errorMessage?: string | null;
  /** For `failed` with code `portal_unreachable`: dns | connection | timeout | tls. */
  unreachableKind?: string | null;
  courseCount?: number | null;
  stuckMinutes?: number | null;
}

interface SupportWebhookConfig {
  url: string;
  secret: string;
  timeoutMs: number;
  includeTest: boolean;
}

export function supportWebhookConfig(env: NodeJS.ProcessEnv = process.env): SupportWebhookConfig | null {
  const url = (env.SUPPORT_WEBHOOK_URL ?? '').trim();
  const secret = env.SUPPORT_WEBHOOK_SECRET ?? '';
  if (!url || !secret || !/^https?:\/\//i.test(url)) return null;
  const t = Number(env.SUPPORT_WEBHOOK_TIMEOUT_MS);
  return {
    url,
    secret,
    timeoutMs: Number.isFinite(t) && t >= 200 ? Math.min(t, 10_000) : 3000,
    includeTest: env.SUPPORT_WEBHOOK_INCLUDE_TEST === 'true',
  };
}

// In-process dedupe so a burst of identical failures (e.g. app retries) sends
// one ping. Key: session + event + code. Ten-minute window.
const recent = new Map<string, number>();
const DEDUPE_MS = 10 * 60 * 1000;
function seenRecently(key: string, now: number): boolean {
  for (const [k, at] of recent) if (now - at > DEDUPE_MS) recent.delete(k);
  if (recent.has(key)) return true;
  recent.set(key, now);
  return false;
}

/** Test hook. */
export function resetSupportWebhookDedupe(): void {
  recent.clear();
}

export function emitSupportEvent(
  event: SupportEventKind,
  sessionId: string,
  extra: SupportEventExtra = {},
): void {
  const config = supportWebhookConfig();
  if (!config) return;
  const key = `${sessionId}:${event}:${extra.errorCode ?? ''}:${extra.rawErrorCode ?? ''}`;
  if (seenRecently(key, Date.now())) return;
  void deliverSupportEvent(config, event, sessionId, extra).catch((err: unknown) => {
    // Never surface: support pings are best-effort.
    console.warn(
      `[support-webhook] ${event} for session ${sessionId} not delivered: ${
        err instanceof Error ? err.name : 'error'
      }`,
    );
  });
}

export async function buildSupportPayloadForSession(
  event: SupportEventKind,
  sessionId: string,
  extra: SupportEventExtra = {},
  now = new Date(),
): Promise<SupportWebhookPayload | null> {
  const session = await prisma.onboardingSession.findUnique({
    where: { id: sessionId },
    select: {
      id: true,
      userId: true,
      universityId: true,
      universityName: true,
      stage: true,
      metadata: true,
      selectedCandidateId: true,
    },
  });
  if (!session) return null;

  const [account, candidate, cache, attemptCount, failureCount, courseCount] = await Promise.all([
    prisma.connectedAccount.findFirst({
      where: { onboardingSessionId: sessionId },
      orderBy: { createdAt: 'desc' },
      select: { id: true, lmsBaseUrl: true },
    }),
    prisma.portalCandidate.findFirst({
      where: session.selectedCandidateId
        ? { id: session.selectedCandidateId }
        : { onboardingSessionId: sessionId },
      orderBy: { confidence: 'desc' },
      select: { loginUrl: true },
    }),
    session.universityId
      ? prisma.universityCache.findUnique({
          where: { universityId: session.universityId },
          select: { studentPortalUrl: true },
        })
      : Promise.resolve(null),
    prisma.onboardingSession.count({ where: { userId: session.userId } }),
    prisma.onboardingFunnelEvent.count({ where: { onboardingSessionId: sessionId, event: 'failed' } }),
    extra.courseCount ?? prisma.discoveredCourse.count({ where: { onboardingSessionId: sessionId } }),
  ]);

  const meta = (session.metadata ?? {}) as Record<string, unknown>;
  return buildSupportWebhookPayload({
    deliveryId: randomUUID(),
    event,
    now,
    userId: session.userId,
    sessionId: session.id,
    connectedAccountId: account?.id ?? null,
    universityId: session.universityId,
    universityName: session.universityName,
    portalUrl:
      safePortalUrl(account?.lmsBaseUrl) ??
      safePortalUrl(candidate?.loginUrl) ??
      safePortalUrl(cache?.studentPortalUrl),
    stage: session.stage,
    step: extra.step ?? null,
    errorCode: extra.errorCode ?? null,
    rawErrorCode: extra.rawErrorCode ?? null,
    errorMessage: extra.errorMessage ?? null,
    unreachableKind: extra.unreachableKind ?? null,
    attemptCount,
    failureCount,
    courseCount,
    stuckMinutes: extra.stuckMinutes ?? null,
    isGuest: meta.isGuest === true,
    isTestAccount:
      sessionIsTestAccount(session.metadata) ||
      supportTestSignal({
        universityName: session.universityName,
        portalUrls: [account?.lmsBaseUrl, candidate?.loginUrl],
      }) !== null,
  });
}

async function deliverSupportEvent(
  config: SupportWebhookConfig,
  event: SupportEventKind,
  sessionId: string,
  extra: SupportEventExtra,
): Promise<void> {
  const payload = await buildSupportPayloadForSession(event, sessionId, extra);
  if (!payload) return;
  if (payload.isTestAccount && !config.includeTest) return;
  // portal_found with nothing to suggest is not a find.
  if (event === 'portal_found' && !payload.portalUrl) return;

  const body = JSON.stringify(payload);
  const signature = signSupportWebhookBody(body, config.secret);
  const res = await fetch(config.url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': 'course-rep-agent-api/support-webhook',
      // Both headers carry sha256=<hex HMAC-SHA256(raw body, secret)>.
      [SUPPORT_SIGNATURE_HEADER]: signature,
      [SUPPORT_HUB_SIGNATURE_HEADER]: signature,
      'X-CR-Event': event,
      'X-CR-Delivery': payload.deliveryId,
    },
    body,
    signal: AbortSignal.timeout(config.timeoutMs),
  });
  if (!res.ok) {
    console.warn(`[support-webhook] ${event} for session ${sessionId}: HTTP ${res.status}`);
  }
}
