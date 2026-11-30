import {
  EMPTY_SUPPORT_GUIDANCE,
  portalMatchKey,
  type SupportPortalGuidance,
} from '@cr-agentic/shared';
import { prisma } from './index';
import { universityCacheIdFor } from './university-portal-memory';

/** Issue statuses whose student-reported portal URL discovery should not use. */
const IGNORED_ISSUE_STATUSES = ['wont_fix', 'duplicate'];
const STUDENT_REPORT_WINDOW_DAYS = 120;

/** Every university_cache key a school can live under (real id + name-derived id). */
export function universityKeysFor(opts: { universityId?: string | null; universityName: string }): string[] {
  const keys = new Set<string>();
  if (opts.universityId) keys.add(opts.universityId);
  if (opts.universityName?.trim()) keys.add(universityCacheIdFor({ universityName: opts.universityName }));
  return [...keys];
}

/**
 * Active support overrides + student-reported portal URLs for a school.
 * Never throws: discovery must keep working if these tables are missing.
 */
export async function getSupportPortalGuidance(opts: {
  universityId?: string | null;
  universityName: string;
}): Promise<SupportPortalGuidance> {
  try {
    const keys = universityKeysFor(opts);
    if (keys.length === 0) return EMPTY_SUPPORT_GUIDANCE;
    const since = new Date(Date.now() - STUDENT_REPORT_WINDOW_DAYS * 86_400_000);
    const [overrides, issues] = await Promise.all([
      prisma.supportPortalOverride.findMany({
        where: { universityKey: { in: keys }, revertedAt: null },
        orderBy: { createdAt: 'desc' },
        take: 50,
      }),
      prisma.supportIssue.findMany({
        where: {
          OR: [
            ...(opts.universityId ? [{ universityId: opts.universityId }] : []),
            { universityName: { equals: opts.universityName, mode: 'insensitive' as const } },
          ],
          status: { notIn: IGNORED_ISSUE_STATUSES },
          portalUrl: { not: null },
          createdAt: { gte: since },
        },
        orderBy: { createdAt: 'desc' },
        select: { portalUrl: true },
        take: 20,
      }),
    ]);
    const pin = overrides.find((o) => o.kind === 'pin');
    return {
      pin: pin ? { loginUrl: pin.loginUrl, lmsType: pin.lmsType } : null,
      verified: overrides.filter((o) => o.kind === 'verified').map((o) => ({ loginUrl: o.loginUrl, lmsType: o.lmsType })),
      bad: [...new Set(overrides.filter((o) => o.kind === 'bad').map((o) => o.matchKey || portalMatchKey(o.loginUrl) || o.loginUrl))],
      studentReported: [...new Set(issues.map((i) => i.portalUrl).filter((u): u is string => Boolean(u)))],
    };
  } catch {
    return EMPTY_SUPPORT_GUIDANCE;
  }
}
