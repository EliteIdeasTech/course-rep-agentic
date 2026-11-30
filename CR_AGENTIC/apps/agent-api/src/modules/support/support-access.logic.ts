/**
 * Pure rules for the support agent's CR Agentic access endpoints (issues,
 * portal overrides, retrigger rate limits, feed/summary). No Nest / Prisma.
 */
import { portalMatchKey, safePortalUrl, storablePortalUrl } from '@cr-agentic/shared';

/* ------------------------------- actors -------------------------------- */

/** Who did it. Self-asserted by the caller (one shared key), stored on every write. */
export const ACTOR_PATTERN = /^[a-z0-9][a-z0-9_.:@-]{1,59}$/;
export const KNOWN_ACTORS = ['support_agent', 'builder', 'buchi', 'cr_agentic', 'mobile', 'web'] as const;

export function normalizeActor(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const a = raw.trim().toLowerCase();
  return ACTOR_PATTERN.test(a) ? a : null;
}

/* ------------------------------- issues -------------------------------- */

export const ISSUE_STATUSES = [
  'open',
  'investigating',
  'waiting_student',
  'fix_in_progress',
  'fixed',
  'wont_fix',
  'duplicate',
] as const;
export type IssueStatus = (typeof ISSUE_STATUSES)[number];
export const OPEN_ISSUE_STATUSES: readonly IssueStatus[] = ['open', 'investigating', 'waiting_student', 'fix_in_progress'];
export const CLOSED_ISSUE_STATUSES: readonly IssueStatus[] = ['fixed', 'wont_fix', 'duplicate'];
export const ISSUE_SEVERITIES = ['low', 'normal', 'high'] as const;
export const ISSUE_SOURCES = ['support_agent', 'builder', 'cr_agentic', 'mobile', 'web'] as const;
/** Suggested symptoms; any lowercase slug is accepted. */
export const SUGGESTED_SYMPTOMS = [
  'no_portal_found',
  'wrong_portal',
  'portal_unreachable',
  'login_rejected',
  'otp_or_captcha',
  'sso_required',
  'stuck',
  'no_courses',
  'wrong_courses',
  'app_error',
  'other',
] as const;
export const SYMPTOM_PATTERN = /^[a-z][a-z0-9_]{1,39}$/;
export const STEP_PATTERN = /^[a-z][a-z0-9_]{1,39}$/;
export const ISSUE_TEXT_MAX = 1000;
export const NOTE_MAX = 1000;
export const STUDENT_NOTES_MAX = 500;

export function isOpenStatus(s: string): boolean {
  return (OPEN_ISSUE_STATUSES as readonly string[]).includes(s);
}

/** resolvedAt bookkeeping for a status change. */
export function resolvedAtFor(to: string, current: Date | null, now: Date): Date | null {
  if ((CLOSED_ISSUE_STATUSES as readonly string[]).includes(to)) return current ?? now;
  return null;
}

/* -------------------------- credential guard --------------------------- */

const CREDENTIAL_TEXT = [
  /\b(pass(word|wd|code)?|pwd|otp|one[- ]time code|pin|cookie|session[_ -]?(id|token)|access[_ -]?token|auth[_ -]?token|secret)\b\s*(is\s*)?[:=]\s*\S+/i,
  /\b(my|the)\s+(pass(word|wd)?|pin|otp)\s+(is|was)\s+\S+/i,
  /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/, // JWT
  /\bbearer\s+[A-Za-z0-9._~+/=-]{16,}/i,
];

/**
 * Returns why free text looks like it carries a credential, or null. Callers
 * reject such input (400) instead of storing it: these endpoints never accept
 * or return student passwords, OTPs, cookies or tokens.
 */
export function credentialTextReason(text: unknown): string | null {
  if (typeof text !== 'string' || !text) return null;
  for (const re of CREDENTIAL_TEXT) if (re.test(text)) return 'looks_like_credential';
  return null;
}

/** URL with userinfo is a credential in plain text. */
export function urlCarriesCredential(raw: unknown): boolean {
  if (typeof raw !== 'string') return false;
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw.trim()) ? raw.trim() : `https://${raw.trim()}`);
    if (u.username || u.password) return true;
    for (const k of u.searchParams.keys()) if (/pass|pwd|otp|token|session|auth|secret|cookie/i.test(k)) return true;
    return false;
  } catch {
    return false;
  }
}

/** Light clean-up for stored free text: collapse whitespace, redact emails / query strings / blobs, clip. */
export function cleanSupportText(input: unknown, max: number): string | null {
  if (typeof input !== 'string') return null;
  let s = input.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ');
  s = s.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]');
  s = s.replace(/(https?:\/\/[^\s?#"']+)\?[^\s"']*/gi, '$1?[query]');
  s = s.replace(/[A-Za-z0-9+/_-]{40,}={0,2}/g, '[blob]');
  s = s.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  if (!s) return null;
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

export interface StudentInfoInput {
  portalUrl?: string;
  screenshots?: Array<{ url?: string; caption?: string }>;
  attachmentRefs?: string[];
  notes?: string;
}
export interface StudentInfo {
  portalUrl: string | null;
  screenshots: Array<{ url: string; caption: string | null }>;
  attachmentRefs: string[];
  notes: string | null;
}

export const ATTACHMENT_REF_PATTERN = /^[A-Za-z0-9:<>@._+/=-]{3,200}$/;

/**
 * Validated, credential-free student info. Throws Error(message) on input
 * that must be rejected (credential in text or URL).
 */
export function sanitizeStudentInfo(input: StudentInfoInput | null | undefined): StudentInfo | null {
  if (!input) return null;
  if (urlCarriesCredential(input.portalUrl)) throw new Error('studentInfo.portalUrl must not contain credentials');
  if (credentialTextReason(input.notes)) throw new Error('studentInfo.notes looks like it contains a password, OTP or token');
  const screenshots: StudentInfo['screenshots'] = [];
  for (const s of (input.screenshots ?? []).slice(0, 5)) {
    if (urlCarriesCredential(s?.url)) throw new Error('screenshot url must not contain credentials');
    if (credentialTextReason(s?.caption)) throw new Error('screenshot caption looks like it contains a credential');
    const url = safePortalUrl(s?.url ?? null);
    if (!url || !url.startsWith('https://')) continue;
    screenshots.push({ url, caption: cleanSupportText(s?.caption, 200) });
  }
  const attachmentRefs = (input.attachmentRefs ?? [])
    .filter((r) => typeof r === 'string' && ATTACHMENT_REF_PATTERN.test(r))
    .slice(0, 10);
  const out: StudentInfo = {
    portalUrl: storablePortalUrl(input.portalUrl ?? null),
    screenshots,
    attachmentRefs,
    notes: cleanSupportText(input.notes, STUDENT_NOTES_MAX),
  };
  return out.portalUrl || out.screenshots.length || out.attachmentRefs.length || out.notes ? out : null;
}

/* ------------------------------ PR links ------------------------------- */

const PR_URL = /^https:\/\/(github\.com\/EliteIdeasTech\/[A-Za-z0-9._-]+\/pull\/\d+|cursor\.com\/codebase\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/pull\/\d+)$/;
export function isAllowedPrLink(url: unknown): boolean {
  return typeof url === 'string' && PR_URL.test(url.trim());
}

/* -------------------------- retrigger limits --------------------------- */

export const RETRY_LIMITS = {
  /** minimum minutes between two retriggers for one student */
  perUserGapMinutes: 15,
  /** max retriggers per student per rolling 24 h */
  perUserPerDay: 4,
  /** max retriggers across all students per rolling hour */
  globalPerHour: 30,
} as const;

export interface RetryRateDecision {
  allowed: boolean;
  reason?: 'user_gap' | 'user_daily_cap' | 'global_hourly_cap';
  retryAfterSec?: number;
}

/** `userRecent`: this student's retriggers in the last 24 h; `globalLastHour`: count across everyone. */
export function retryRateDecision(input: {
  userRecent: Date[];
  globalLastHour: Date[];
  now: Date;
  limits?: typeof RETRY_LIMITS;
}): RetryRateDecision {
  const l = input.limits ?? RETRY_LIMITS;
  const now = input.now.getTime();
  const day = input.userRecent.filter((d) => now - d.getTime() < 86_400_000).sort((a, b) => b.getTime() - a.getTime());
  if (day.length > 0) {
    const sinceLast = now - day[0].getTime();
    const gap = l.perUserGapMinutes * 60_000;
    if (sinceLast < gap) return { allowed: false, reason: 'user_gap', retryAfterSec: Math.ceil((gap - sinceLast) / 1000) };
  }
  if (day.length >= l.perUserPerDay) {
    const oldest = day[day.length - 1].getTime();
    return { allowed: false, reason: 'user_daily_cap', retryAfterSec: Math.ceil((oldest + 86_400_000 - now) / 1000) };
  }
  const hour = input.globalLastHour.filter((d) => now - d.getTime() < 3_600_000).sort((a, b) => a.getTime() - b.getTime());
  if (hour.length >= l.globalPerHour) {
    return { allowed: false, reason: 'global_hourly_cap', retryAfterSec: Math.ceil((hour[0].getTime() + 3_600_000 - now) / 1000) };
  }
  return { allowed: true };
}

/* --------------------------- portal overrides -------------------------- */

export interface PinRevertPlan {
  /** restore university_cache to `previous` */
  restoreCache: boolean;
  /** why the cache was left alone */
  note?: 'cache_changed_since_pin' | 'not_a_pin';
}

/**
 * A pin is undone by putting back the school's previous studentPortalUrl /
 * lmsType, but only if the cache still holds what the pin wrote (otherwise a
 * later pin or login-count promotion owns it and is left alone).
 */
export function planPinRevert(o: { kind: string; loginUrl: string }, currentCacheUrl: string | null): PinRevertPlan {
  if (o.kind !== 'pin') return { restoreCache: false, note: 'not_a_pin' };
  const a = portalMatchKey(o.loginUrl);
  const b = portalMatchKey(currentCacheUrl);
  return a && b && a === b ? { restoreCache: true } : { restoreCache: false, note: 'cache_changed_since_pin' };
}

/* ---------------------------- feed / summary --------------------------- */

export interface FailureRow {
  sessionId: string;
  universityName: string | null;
  step: string | null;
  reason: string | null;
  isTest: boolean;
}

export interface SchoolSummary {
  school: string;
  failures: number;
  sessions: number;
  byStep: Record<string, number>;
  byReason: Record<string, number>;
}

/** Failure counts by school, step and reason (students only; test rows counted separately). */
export function summarizeFailures(rows: FailureRow[]) {
  const bySchool = new Map<string, SchoolSummary & { _s: Set<string> }>();
  const byStep: Record<string, number> = {};
  const byReason: Record<string, number> = {};
  const sessions = new Set<string>();
  let testRows = 0;
  for (const r of rows) {
    if (r.isTest) {
      testRows += 1;
      continue;
    }
    const school = r.universityName?.trim() || 'unknown';
    const step = r.step || 'unknown';
    const reason = r.reason || 'unknown';
    sessions.add(r.sessionId);
    byStep[step] = (byStep[step] ?? 0) + 1;
    byReason[reason] = (byReason[reason] ?? 0) + 1;
    const cur = bySchool.get(school) ?? { school, failures: 0, sessions: 0, byStep: {}, byReason: {}, _s: new Set<string>() };
    cur.failures += 1;
    cur._s.add(r.sessionId);
    cur.byStep[step] = (cur.byStep[step] ?? 0) + 1;
    cur.byReason[reason] = (cur.byReason[reason] ?? 0) + 1;
    bySchool.set(school, cur);
  }
  const schools: SchoolSummary[] = [...bySchool.values()]
    .map(({ _s, ...s }) => ({ ...s, sessions: _s.size }))
    .sort((a, b) => b.failures - a.failures || a.school.localeCompare(b.school));
  return {
    failures: rows.length - testRows,
    sessions: sessions.size,
    testRowsExcluded: testRows,
    byStep: sortCounts(byStep),
    byReason: sortCounts(byReason),
    bySchool: schools,
  };
}

function sortCounts(c: Record<string, number>): Record<string, number> {
  return Object.fromEntries(Object.entries(c).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])));
}

export interface FeedItem {
  at: Date;
  type: 'issue' | 'override' | 'failure' | 'retry';
  [k: string]: unknown;
}

/** Newest first, clipped. */
export function mergeFeed(groups: FeedItem[][], limit: number): FeedItem[] {
  return groups
    .flat()
    .sort((a, b) => b.at.getTime() - a.at.getTime())
    .slice(0, limit);
}

/** ?since= ISO time, default now - defaultHours, never older than maxDays. */
export function parseSince(raw: unknown, now: Date, defaultHours: number, maxDays: number): Date {
  const floor = now.getTime() - maxDays * 86_400_000;
  const def = new Date(now.getTime() - defaultHours * 3_600_000);
  if (typeof raw !== 'string' || !raw.trim()) return def;
  const t = Date.parse(raw);
  if (!Number.isFinite(t)) return def;
  return new Date(Math.min(now.getTime(), Math.max(floor, t)));
}
