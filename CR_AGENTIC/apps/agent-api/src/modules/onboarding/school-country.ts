import { universityRecord } from '../../integrations/course-rep/university-record';

const clean = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() ? v.trim().slice(0, 80) : undefined;

/**
 * Country used to steer portal discovery away from other countries' portals.
 * Order: what the client sent, the university row, then the student's own
 * profile (`country`, else `signupCountry`, an ISO-2 code such as "GH").
 * Free-typed schools have no university row, so without the profile fallback
 * discovery ran with no country at all (Ho Technical University, 19 Oct).
 */
export function resolveDiscoveryCountry(
  provided: string | null | undefined,
  university: unknown,
  user?: { country?: unknown; signupCountry?: unknown } | null,
): string | undefined {
  return (
    clean(provided) ??
    clean(universityRecord(university)?.country) ??
    clean(user?.country) ??
    clean(user?.signupCountry)
  );
}
