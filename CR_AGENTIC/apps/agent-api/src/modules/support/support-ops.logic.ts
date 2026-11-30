/**
 * Pure rules for the support agent ops API (no Nest / Prisma), unit-tested.
 */
import { timingSafeEqual, createHash } from 'crypto';
import { classifyPortalUnreachable } from '@cr-agentic/shared';

/** Bearer check against SUPPORT_AGENT_API_KEY. Empty key = API disabled. */
export function supportKeyMatches(authorization: string | undefined, expected: string | undefined): boolean {
  if (!expected || expected.length < 24 || !authorization) return false;
  const m = /^Bearer\s+(.+)$/i.exec(authorization.trim());
  if (!m) return false;
  const a = Buffer.from(m[1].trim());
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Short, non-reversible label for logs (never log the key). */
export function keyFingerprint(authorization: string | undefined): string {
  const token = (authorization ?? '').replace(/^Bearer\s+/i, '').trim();
  return token ? createHash('sha256').update(token).digest('hex').slice(0, 8) : 'none';
}

export function clampInt(raw: unknown, def: number, min: number, max: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

export type RetryAction = 'deep_scrape' | 'portal_discovery' | 'none';

export interface RetryPlan {
  action: RetryAction;
  /** Why nothing can be done server-side, when action is 'none'. */
  reason?:
    | 'needs_student_login'
    | 'discovery_already_running'
    | 'already_complete'
    | 'no_connected_account'
    | 'session_closed'
    | 'session_expired';
}

/**
 * What a server-side retry can do for a session. Anything that needs the
 * student's password, OTP or captcha is 'none' + needs_student_login: the
 * agent never has portal credentials.
 */
export function planRetry(s: {
  stage: string;
  discoveryStatus: string | null;
  hasConnectedAccount: boolean;
  expired: boolean;
  isDemo?: boolean;
}): RetryPlan {
  if (s.expired) return { action: 'none', reason: 'session_expired' };
  switch (s.stage) {
    case 'UNIVERSITY_SELECTED':
    case 'PORTAL_SUGGESTED':
      return s.isDemo ? { action: 'none', reason: 'session_closed' } : { action: 'portal_discovery' };
    case 'PORTAL_DISCOVERING':
      return { action: 'none', reason: 'discovery_already_running' };
    case 'SESSION_CAPTURED':
    case 'DEEP_DISCOVERY':
      return s.hasConnectedAccount
        ? { action: 'deep_scrape' }
        : { action: 'none', reason: 'no_connected_account' };
    case 'ONBOARDING_COMPLETE':
      return { action: 'none', reason: 'already_complete' };
    case 'CANCELLED':
      return { action: 'none', reason: 'session_closed' };
    default:
      // PORTAL_CONFIRMED, AWAITING_LOGIN, LOGIN_IN_PROGRESS, REAUTH_REQUIRED, FAILED
      return { action: 'none', reason: 'needs_student_login' };
  }
}

export const PORTAL_STATUSES = ['not_found', 'found', 'login_failed', 'unreachable', 'importing', 'fixed', 'unknown'] as const;
export type PortalStatus = (typeof PORTAL_STATUSES)[number];

const LOGIN_REASONS = new Set([
  'login_rejected',
  'login_not_confirmed',
  'otp_required',
  'captcha_required',
  'sso_required',
  'interactive_required',
  'session_expired',
  'invalid_credentials',
]);

/** Best-effort portal status for outreach copy, from the latest session. */
export function portalStatusFor(s: {
  stage: string | null;
  candidateCount: number;
  lastFailureReason: string | null;
}): PortalStatus {
  if (!s.stage) return 'unknown';
  if (s.lastFailureReason === 'no_portal_found') return 'not_found';
  // Our server could not reach the portal (DNS, reset, timeout, TLS). The
  // session sits in REAUTH_REQUIRED so the student can still sign in on their
  // phone, but this is not a sign-in failure.
  if (s.lastFailureReason === 'portal_unreachable') return 'unreachable';
  if (s.stage === 'REAUTH_REQUIRED' || (s.lastFailureReason && LOGIN_REASONS.has(s.lastFailureReason))) {
    return 'login_failed';
  }
  if (s.stage === 'SESSION_CAPTURED' || s.stage === 'DEEP_DISCOVERY') return 'importing';
  if (['PORTAL_SUGGESTED', 'PORTAL_CONFIRMED', 'AWAITING_LOGIN', 'LOGIN_IN_PROGRESS'].includes(s.stage)) {
    return 'found';
  }
  if (s.stage === 'PORTAL_DISCOVERING' || s.stage === 'UNIVERSITY_SELECTED') {
    return s.candidateCount > 0 ? 'found' : 'unknown';
  }
  if (s.stage === 'FAILED') return s.candidateCount > 0 ? 'found' : 'not_found';
  return 'unknown';
}

export const OUTREACH_CHANNELS = ['email', 'push'] as const;
export type OutreachChannel = (typeof OUTREACH_CHANNELS)[number];

/** Must match course-rep-backend support-outreach templates. */
export const OUTREACH_TEMPLATES = ['portal_help', 'portal_fixed_retry', 'use_without_portal'] as const;
export type OutreachTemplate = (typeof OUTREACH_TEMPLATES)[number];

export const OUTREACH_NOTE_MAX = 300;

/** Portal status values the main API outreach templates accept. */
export type OutreachPortalStatus = Exclude<PortalStatus, 'unreachable'>;

/** Maps an ops portal status to one the main API outreach templates accept. */
export function outreachPortalStatus(status: PortalStatus): OutreachPortalStatus {
  return status === 'unreachable' ? 'found' : status;
}

/** Stages an audit row can move to that mean the attempt failed. */
export const FAILURE_STAGES = ['FAILED', 'REAUTH_REQUIRED'] as const;

export interface SupportFailureView {
  step: string | null;
  reason: string | null;
  rawReason: string | null;
  message: string | null;
  source: 'funnel' | 'audit' | 'session';
  createdAt: Date;
}

const clipStr = (v: unknown, n: number): string | null =>
  typeof v === 'string' && v.trim() ? v.trim().slice(0, n) : null;

/**
 * Failure summary from an onboarding audit row, used when the funnel table has
 * no `failed` row (funnel rows are pruned / older clients never sent them).
 * `sanitize` strips emails, tokens and query strings from free text.
 */
export function failureFromAudit(
  row: { fromStage: string | null; toStage: string; detail: unknown; createdAt: Date },
  sanitize: (s: string) => string,
): SupportFailureView | null {
  if (!(FAILURE_STAGES as readonly string[]).includes(row.toStage)) return null;
  const d = row.detail && typeof row.detail === 'object' ? (row.detail as Record<string, unknown>) : {};
  const rawMessage = clipStr(d.message, 500) ?? clipStr(d.error, 500);
  const recorded =
    clipStr(d.reason, 60) ?? clipStr(d.code, 60) ?? (row.toStage === 'REAUTH_REQUIRED' ? 'reauth_required' : null);
  // Older rows recorded network failures as credential_login_error (e.g.
  // Marmara, 7 Oct: ERR_CONNECTION_RESET). Surface them as portal_unreachable.
  const unreachable =
    recorded === 'portal_unreachable' ||
    ((recorded === 'credential_login_error' || recorded === 'reauth_required') &&
      classifyPortalUnreachable(rawMessage) !== null);
  const reason = unreachable ? 'portal_unreachable' : recorded;
  return {
    step: clipStr(row.fromStage, 40)?.toLowerCase() ?? null,
    reason,
    rawReason:
      clipStr(d.rawReason, 60) ??
      clipStr(d.errorCode, 60) ??
      (unreachable && recorded !== 'portal_unreachable' ? recorded : null),
    message: rawMessage ? sanitize(rawMessage) || null : null,
    source: 'audit',
    createdAt: row.createdAt,
  };
}

/**
 * Main API exclusion reasons that mean "not a real student" (test lab,
 * Play robot, reviewer, staff, demo school). Other reasons (signup floor,
 * deleted, suspended) are not test traffic and are handled by the main API.
 */
const MAIN_API_TEST_REASONS: ReadonlySet<string> = new Set([
  'test_account',
  'reviewer',
  'demo_school',
  'test_email',
  'play_robot',
]);

export function mainApiTestReason(c: { excludedReason?: string | null } | null | undefined): string | null {
  const r = c?.excludedReason ?? null;
  return r && MAIN_API_TEST_REASONS.has(r) ? r : null;
}
