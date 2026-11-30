/**
 * Portal-connect support: outbound webhook payloads, signing, stuck detection
 * and the two allow-listed student pushes. Pure functions only (no Prisma /
 * Nest / fetch) so agent-api and the workers share one vocabulary and the rules
 * are unit-tested.
 *
 * Nothing here may carry portal usernames, passwords, OTPs, cookies or tokens.
 * Portal URLs are reduced to scheme + host + path (no query, hash or userinfo).
 */
import { createHmac, timingSafeEqual } from 'crypto';
import { sanitizeFunnelMessage } from './portal-funnel';

export const SUPPORT_EVENTS = [
  'start_failed',
  'failed',
  'stuck',
  'portal_found',
  'courses_imported',
] as const;
export type SupportEventKind = (typeof SUPPORT_EVENTS)[number];

export function isSupportEventKind(v: unknown): v is SupportEventKind {
  return typeof v === 'string' && (SUPPORT_EVENTS as readonly string[]).includes(v);
}

/** Minimal view of a funnel row, enough to decide whether support should hear about it. */
export interface SupportFunnelInput {
  event: string;
  step?: string | null;
  reason?: string | null;
  rawReason?: string | null;
}

/**
 * Funnel row -> support event, or null when support does not need a ping.
 * - `failed` rows become `start_failed` (when the reason or raw reason is
 *   start_failed) or `failed`. Per-phase deep-scrape failures are skipped:
 *   the worker carries on to the next phase, so they are not terminal.
 * - reaching the `portal_suggested` step becomes `portal_found`.
 * `courses_imported` and `stuck` are emitted directly by the deep-scrape
 * worker and the agent-api sweep, not derived from funnel rows.
 */
export function supportEventForFunnel(input: SupportFunnelInput): SupportEventKind | null {
  if (input.event === 'failed') {
    const raw = input.rawReason ?? '';
    if (/^deep_scrape_.+_failed$/.test(raw)) return null;
    if (input.reason === 'start_failed' || raw === 'start_failed') return 'start_failed';
    return 'failed';
  }
  if (input.event === 'step' && input.step === 'portal_suggested') return 'portal_found';
  return null;
}

/** Scheme + host + path only. Returns null for anything that is not http(s). */
export function safePortalUrl(url: string | null | undefined): string | null {
  if (!url || typeof url !== 'string') return null;
  try {
    const u = new URL(url.trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return `${u.protocol}//${u.host}${u.pathname}`.slice(0, 300);
  } catch {
    return null;
  }
}

export interface SupportWebhookPayload {
  /** Stable id for this delivery (receivers can dedupe on it). */
  deliveryId: string;
  event: SupportEventKind;
  /** ISO-8601 UTC. */
  timestamp: string;
  userId: string;
  /** Onboarding session id; this is the "job" the ops API takes. */
  jobId: string;
  connectedAccountId: string | null;
  university: { id: string | null; name: string };
  portalUrl: string | null;
  stage: string | null;
  step: string | null;
  error: {
    code: string | null;
    rawCode: string | null;
    message: string | null;
    /**
     * Set when code is `portal_unreachable`: our server could not reach the
     * portal (dns | connection | timeout | tls). Not a sign-in problem; the
     * student can still sign in on their own phone.
     */
    unreachableKind?: string | null;
  } | null;
  /** Onboarding sessions this user has started (all schools). */
  attemptCount: number;
  /** `failed` funnel rows in this session so far. */
  failureCount: number;
  courseCount: number | null;
  /** For `stuck`: minutes since the last sign of progress. */
  stuckMinutes: number | null;
  isGuest: boolean;
  isTestAccount: boolean;
}

export interface SupportWebhookContext {
  deliveryId: string;
  event: SupportEventKind;
  now: Date;
  userId: string;
  sessionId: string;
  connectedAccountId?: string | null;
  universityId?: string | null;
  universityName?: string | null;
  portalUrl?: string | null;
  stage?: string | null;
  step?: string | null;
  errorCode?: string | null;
  rawErrorCode?: string | null;
  errorMessage?: string | null;
  unreachableKind?: string | null;
  attemptCount?: number;
  failureCount?: number;
  courseCount?: number | null;
  stuckMinutes?: number | null;
  isGuest?: boolean;
  isTestAccount?: boolean;
}

const clip = (v: string | null | undefined, n: number) =>
  typeof v === 'string' && v ? v.slice(0, n) : null;

export function buildSupportWebhookPayload(ctx: SupportWebhookContext): SupportWebhookPayload {
  const hasError = Boolean(ctx.errorCode || ctx.rawErrorCode || ctx.errorMessage);
  return {
    deliveryId: ctx.deliveryId,
    event: ctx.event,
    timestamp: ctx.now.toISOString(),
    userId: ctx.userId,
    jobId: ctx.sessionId,
    connectedAccountId: ctx.connectedAccountId ?? null,
    university: { id: ctx.universityId ?? null, name: clip(ctx.universityName, 200) ?? '' },
    portalUrl: safePortalUrl(ctx.portalUrl),
    stage: clip(ctx.stage, 40),
    step: clip(ctx.step, 40),
    error: hasError
      ? {
          code: clip(ctx.errorCode, 40),
          rawCode: clip(ctx.rawErrorCode, 60),
          message: sanitizeFunnelMessage(ctx.errorMessage ?? '') || null,
          ...(ctx.errorCode === 'portal_unreachable'
            ? { unreachableKind: clip(ctx.unreachableKind, 20) }
            : {}),
        }
      : null,
    attemptCount: Math.max(0, Math.floor(ctx.attemptCount ?? 0)),
    failureCount: Math.max(0, Math.floor(ctx.failureCount ?? 0)),
    courseCount: typeof ctx.courseCount === 'number' && ctx.courseCount >= 0 ? ctx.courseCount : null,
    stuckMinutes: typeof ctx.stuckMinutes === 'number' ? Math.round(ctx.stuckMinutes) : null,
    isGuest: ctx.isGuest === true,
    isTestAccount: ctx.isTestAccount === true,
  };
}

export const SUPPORT_SIGNATURE_HEADER = 'X-CR-Signature';
/**
 * GitHub-style header for receivers that only understand X-Hub-Signature-256
 * (e.g. the Grok Bot routine webhook). Same value as X-CR-Signature.
 */
export const SUPPORT_HUB_SIGNATURE_HEADER = 'X-Hub-Signature-256';

/** `sha256=<hex HMAC-SHA256(secret, rawBody)>`. Sign the exact bytes you send. */
export function signSupportWebhookBody(rawBody: string, secret: string): string {
  return `sha256=${createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex')}`;
}

/** Receiver-side check (also used in tests). Constant-time. */
export function verifySupportWebhookSignature(
  rawBody: string,
  secret: string,
  header: string | null | undefined,
): boolean {
  if (!secret || !header) return false;
  const a = Buffer.from(signSupportWebhookBody(rawBody, secret));
  const b = Buffer.from(header.trim());
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Stages where the server (not the student) owns the next step. */
export const STUCK_WATCH_STAGES = [
  'PORTAL_DISCOVERING',
  'LOGIN_IN_PROGRESS',
  'SESSION_CAPTURED',
  'DEEP_DISCOVERY',
] as const;

export const DEFAULT_SUPPORT_STUCK_MINUTES = 15;

export function parseStuckMinutes(raw: string | undefined | null): number {
  const n = Number(raw);
  return Number.isFinite(n) && n >= 1 && n <= 24 * 60 ? Math.floor(n) : DEFAULT_SUPPORT_STUCK_MINUTES;
}

export interface StuckSnapshot {
  stage: string;
  discoveryStatus: string | null;
  /** Latest sign of progress: session update, funnel row, account update, discovered row. */
  lastProgressAt: Date;
  expiresAt: Date;
  /** Stages already reported as stuck for this session. */
  alreadyReported: string[];
  now: Date;
}

/** Minutes stuck if the session should be reported now, otherwise null. */
export function stuckMinutesFor(s: StuckSnapshot, thresholdMinutes: number): number | null {
  if (!(STUCK_WATCH_STAGES as readonly string[]).includes(s.stage)) return null;
  if (s.expiresAt.getTime() <= s.now.getTime()) return null;
  if (s.alreadyReported.includes(s.stage)) return null;
  // Import finished; the student just has not picked courses yet.
  if (s.stage === 'DEEP_DISCOVERY' && s.discoveryStatus === 'COMPLETE') return null;
  const mins = (s.now.getTime() - s.lastProgressAt.getTime()) / 60_000;
  if (mins < thresholdMinutes) return null;
  // Older than a day: abandoned, not stuck. Support cannot help it now.
  if (mins > 24 * 60) return null;
  return mins;
}

/* ------------------------------------------------------------------ */
/* Student pushes: exactly two templates, no free text.                */
/* ------------------------------------------------------------------ */

export const SUPPORT_PUSH_TEMPLATES = ['courses_imported', 'portal_found'] as const;
export type SupportPushTemplate = (typeof SUPPORT_PUSH_TEMPLATES)[number];

export function isSupportPushTemplate(v: unknown): v is SupportPushTemplate {
  return typeof v === 'string' && (SUPPORT_PUSH_TEMPLATES as readonly string[]).includes(v);
}

export interface SupportPush {
  title: string;
  message: string;
  dedupeKey: string;
  data: Record<string, string>;
}

/** YYYY-MM-DD in Africa/Lagos (UTC+1, no DST): the rate-limit day. */
export function lagosDay(d: Date): string {
  return new Date(d.getTime() + 60 * 60 * 1000).toISOString().slice(0, 10);
}

/** One push per template per user per Lagos day. Also the main API dedupe key. */
export function supportPushDedupeKey(template: SupportPushTemplate, userId: string, now: Date): string {
  return `support:${template}:${userId}:${lagosDay(now)}`;
}

function schoolLabel(name: string | null | undefined): string {
  const n = typeof name === 'string' ? name.replace(/\s+/g, ' ').trim() : '';
  return n ? n.slice(0, 80) : 'your school';
}

export function buildSupportPush(
  template: SupportPushTemplate,
  ctx: { userId: string; sessionId?: string | null; universityName?: string | null; now: Date },
): SupportPush {
  const dedupeKey = supportPushDedupeKey(template, ctx.userId, ctx.now);
  const base: Record<string, string> = {
    type: 'portal_import',
    route: '/school-connect',
    source: 'support',
    template,
    // The app opens school-connect only for this account (shared phones).
    targetUserId: ctx.userId,
    ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
  };
  if (template === 'courses_imported') {
    return {
      title: 'Your courses are ready',
      message: `Your courses from ${schoolLabel(ctx.universityName)} are ready in Course Rep`,
      dedupeKey,
      data: { ...base, status: 'ready' },
    };
  }
  return {
    title: 'Your school portal',
    message: 'We found your school portal, tap to finish connecting',
    dedupeKey,
    data: { ...base, status: 'portal_found' },
  };
}

/* ------------------------- test / demo detection ------------------------- */

const STAFF_HOST = /(^|\.)courserep\.(org|ng|com)$/i;

/**
 * Why a portal-connect session is App Review / robot / demo traffic rather
 * than a student, or null. Complements `sessionIsTestAccount` (metadata tag),
 * catching sessions that were never tagged:
 *  - reviewer logins typed into the school field (appreview@courserep.org),
 *  - the Course Rep Demo University,
 *  - a demo portal on a courserep.* host (demo.courserep.org).
 * Deliberately no length rule: real schools are often 2-3 letters (UI, OAU).
 */
export function supportTestSignal(input: {
  universityName?: string | null;
  portalUrls?: ReadonlyArray<string | null | undefined>;
}): 'reviewer_login_as_school' | 'demo_university' | 'demo_portal' | null {
  const name = (input.universityName ?? '').trim().toLowerCase();
  if (name.includes('@') || name.startsWith('appreview') || name.startsWith('reviewerapp')) {
    return 'reviewer_login_as_school';
  }
  if (/course\s*rep\s*demo|demo\s+univ/.test(name)) return 'demo_university';
  for (const raw of input.portalUrls ?? []) {
    if (!raw) continue;
    try {
      const host = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`).hostname;
      if (STAFF_HOST.test(host)) return 'demo_portal';
    } catch {
      /* not a URL */
    }
  }
  return null;
}
