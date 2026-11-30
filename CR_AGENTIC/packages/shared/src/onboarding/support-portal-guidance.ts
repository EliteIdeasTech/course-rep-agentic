/**
 * Portal guidance written by the support agent / builder through the support
 * API (support_portal_overrides + student-reported URLs on support issues),
 * applied to discovery candidates. Pure: no Prisma, unit-tested.
 */
import { normalizePortalUrl, portalMatchKey } from './portal-url';
import { safePortalUrl } from './support-webhook';

export const SUPPORT_OVERRIDE_KINDS = ['pin', 'verified', 'bad'] as const;
export type SupportOverrideKind = (typeof SUPPORT_OVERRIDE_KINDS)[number];

export interface SupportGuidancePortal {
  loginUrl: string;
  lmsType?: string | null;
}

export interface SupportPortalGuidance {
  /** Support-pinned portal for the school (shown first). */
  pin: SupportGuidancePortal | null;
  /** Support-verified portals (always offered). */
  verified: SupportGuidancePortal[];
  /** portalMatchKey values that must never be suggested. */
  bad: string[];
  /** Portal URLs students sent to support (offered with modest confidence). */
  studentReported: string[];
}

export const EMPTY_SUPPORT_GUIDANCE: SupportPortalGuidance = { pin: null, verified: [], bad: [], studentReported: [] };

/** Storable portal URL: normalized, https/http, public host, no userinfo/query/hash. */
export function storablePortalUrl(input: string | null | undefined): string | null {
  return safePortalUrl(normalizePortalUrl(input));
}

export function hasSupportGuidance(g: SupportPortalGuidance | null | undefined): boolean {
  return Boolean(g && (g.pin || g.verified.length || g.bad.length || g.studentReported.length));
}

interface GuidanceCandidate {
  loginUrl: string;
  confidence: number;
  evidence: string[];
  lmsType: string;
  portalName?: string;
  label?: string;
}

/**
 * Drops bad portals, puts the pin first (0.995), lifts verified portals to at
 * least 0.97, and appends student-reported URLs (0.55) that discovery missed.
 * Never re-adds a URL marked bad. Order of the remaining candidates is kept.
 */
export function applySupportPortalGuidance<T extends GuidanceCandidate>(
  candidates: T[],
  guidance: SupportPortalGuidance | null | undefined,
  make: (p: { loginUrl: string; lmsType?: string | null; confidence: number; evidence: string; portalName: string }) => T,
): T[] {
  if (!guidance || !hasSupportGuidance(guidance)) return candidates;
  const keyOf = (u: string) => portalMatchKey(u) ?? u.trim().toLowerCase();
  const bad = new Set(guidance.bad);
  const out: T[] = candidates.filter((c) => !bad.has(keyOf(c.loginUrl)));
  const boost = (p: SupportGuidancePortal, confidence: number, evidence: string, portalName: string, front: boolean) => {
    const url = storablePortalUrl(p.loginUrl);
    if (!url || bad.has(keyOf(url))) return;
    const idx = out.findIndex((c) => keyOf(c.loginUrl) === keyOf(url));
    let row: T;
    if (idx >= 0) {
      const cur = out.splice(idx, 1)[0];
      row = {
        ...cur,
        confidence: Math.max(cur.confidence, confidence),
        evidence: Array.from(new Set([...(cur.evidence ?? []), evidence])),
        ...(p.lmsType ? { lmsType: p.lmsType } : {}),
      };
    } else {
      row = make({ loginUrl: url, lmsType: p.lmsType ?? null, confidence, evidence, portalName });
    }
    if (front) out.unshift(row);
    else {
      // after any rows that are at least as confident
      const at = out.findIndex((c) => c.confidence < row.confidence);
      if (at < 0) out.push(row);
      else out.splice(at, 0, row);
    }
  };
  // verified first so the pin ends up at index 0
  for (const v of [...guidance.verified].reverse()) boost(v, 0.97, 'support-verified portal', 'Student portal', false);
  if (guidance.pin) boost(guidance.pin, 0.995, 'support-pinned portal', 'Student portal', true);
  for (const u of guidance.studentReported) {
    const url = storablePortalUrl(u);
    if (!url || bad.has(keyOf(url)) || out.some((c) => keyOf(c.loginUrl) === keyOf(url))) continue;
    out.push(make({ loginUrl: url, confidence: 0.55, evidence: 'reported by a student via support', portalName: 'Student-reported portal' }));
  }
  return out;
}
