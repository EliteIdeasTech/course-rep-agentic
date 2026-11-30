/**
 * Pure helpers for GET /support/students/:ref (backend profile + CR Agentic
 * portal history). Unit-tested in support-student.test.ts.
 */
import { normalizeActor } from './support-access.logic';

export function studentAccessContext(
  actorRaw: unknown,
  purposeRaw: unknown,
): { actor: string; purpose: string } | { error: string } {
  const actor = normalizeActor(actorRaw ?? 'support_agent');
  const purpose = typeof purposeRaw === 'string' ? purposeRaw.replace(/\s+/g, ' ').trim() : '';
  if (!actor) return { error: 'actor_invalid' };
  if (purpose.length < 5) return { error: 'purpose_required' };
  if (purpose.length > 200) return { error: 'purpose_too_long' };
  return { actor, purpose };
}

/** Keys that must never leave the support API. */
const FORBIDDEN = new Set(
  [
    'password',
    'passwordhash',
    'passwordresettoken',
    'refreshtoken',
    'accesstoken',
    'notificationtoken',
    'token',
    'cookies',
    'cookie',
    'credentials',
    'encryptedcredentials',
    'sessionstate',
    'storagestate',
    'googlesub',
    'applesub',
  ].map((k) => k.toLowerCase()),
);

export function forbiddenKeys(value: unknown, path = ''): string[] {
  if (!value || typeof value !== 'object') return [];
  if (Array.isArray(value)) return value.flatMap((v, i) => forbiddenKeys(v, `${path}[${i}]`));
  const out: string[] = [];
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const p = path ? `${path}.${k}` : k;
    if (FORBIDDEN.has(k.toLowerCase())) out.push(p);
    out.push(...forbiddenKeys(v, p));
  }
  return out;
}

interface SessionLike {
  jobId: string;
  stage: string;
  updatedAt?: string | Date;
  portalStatus?: string;
  lastFailure?: { reason?: string | null; step?: string | null; message?: string | null; createdAt?: string | Date } | null;
  lastError?: { reason?: string | null; code?: string | null; message?: string | null } | null;
  courses?: { discovered?: number; selected?: number; synced?: number };
  university?: { name?: string | null } | null;
  connectedAccount?: { status?: string | null; discoveryStatus?: string | null; lastSyncAt?: string | Date | null } | null;
}

/** One-line portal summary from the latest session, plus recent portal errors across sessions. */
export function portalSummary(sessions: SessionLike[]) {
  const latest = sessions[0];
  const errors = sessions
    .map((s) => {
      const f = s.lastFailure ?? null;
      const e = s.lastError ?? null;
      if (!f && !e) return null;
      return {
        source: 'portal_connect',
        jobId: s.jobId,
        stage: s.stage,
        at: f?.createdAt ?? s.updatedAt ?? null,
        reason: f?.reason ?? e?.reason ?? null,
        step: f?.step ?? null,
        message: f?.message ?? e?.message ?? null,
      };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null)
    .slice(0, 10);
  return {
    status: latest ? latest.portalStatus ?? latest.stage : 'never_started',
    stage: latest?.stage ?? null,
    jobId: latest?.jobId ?? null,
    schoolOnSession: latest?.university?.name ?? null,
    connected: Boolean(latest?.connectedAccount && latest.connectedAccount.status !== 'FAILED'),
    coursesDiscovered: latest?.courses?.discovered ?? 0,
    coursesSynced: latest?.courses?.synced ?? 0,
    lastSyncAt: latest?.connectedAccount?.lastSyncAt ?? null,
    updatedAt: latest?.updatedAt ?? null,
    recentErrors: errors,
  };
}
