import { test } from 'node:test';
import assert from 'node:assert/strict';
import { forbiddenKeys, portalSummary, studentAccessContext } from './support-student.logic';

test('purpose is required, actor defaults to support_agent', () => {
  assert.deepEqual(studentAccessContext(undefined, 'student replied by email'), {
    actor: 'support_agent',
    purpose: 'student replied by email',
  });
  assert.deepEqual(studentAccessContext('builder', ''), { error: 'purpose_required' });
  assert.deepEqual(studentAccessContext('has space', 'valid purpose'), { error: 'actor_invalid' });
  assert.deepEqual(studentAccessContext('builder', 'x'.repeat(201)), { error: 'purpose_too_long' });
});

test('forbidden keys are found at any depth; flags like hasPushToken are fine', () => {
  assert.deepEqual(forbiddenKeys({ identity: { email: 'a@b.c' }, push: { hasPushToken: true } }), []);
  assert.deepEqual(forbiddenKeys({ a: [{ notificationToken: 'x' }] }), ['a[0].notificationToken']);
  assert.deepEqual(forbiddenKeys({ portal: { sessions: [{ connectedAccount: { encryptedCredentials: 'x' } }] } }), [
    'portal.sessions[0].connectedAccount.encryptedCredentials',
  ]);
  assert.deepEqual(forbiddenKeys({ Password: 'x' }), ['Password']);
});

test('portal summary: never started', () => {
  const s = portalSummary([]);
  assert.equal(s.status, 'never_started');
  assert.equal(s.connected, false);
  assert.deepEqual(s.recentErrors, []);
});

test('portal summary: latest session drives status, errors collected across sessions', () => {
  const s = portalSummary([
    {
      jobId: 'j2',
      stage: 'REAUTH_REQUIRED',
      portalStatus: 'login_failed',
      updatedAt: '2026-11-30T10:00:00Z',
      university: { name: 'Bahir Dar University' },
      connectedAccount: { status: 'ACTIVE', discoveryStatus: 'FAILED', lastSyncAt: null },
      courses: { discovered: 0, synced: 0 },
      lastFailure: { reason: 'session_expired', step: 'import', message: 'Portal session expired', createdAt: '2026-11-30T10:00:00Z' },
    },
    {
      jobId: 'j1',
      stage: 'FAILED',
      lastError: { reason: 'portal_unreachable', code: 'ETIMEDOUT', message: null },
      updatedAt: '2026-11-29T10:00:00Z',
    },
    { jobId: 'j0', stage: 'CANCELLED' },
  ]);
  assert.equal(s.status, 'login_failed');
  assert.equal(s.jobId, 'j2');
  assert.equal(s.connected, true);
  assert.equal(s.schoolOnSession, 'Bahir Dar University');
  assert.equal(s.recentErrors.length, 2);
  assert.equal(s.recentErrors[0].reason, 'session_expired');
  assert.equal(s.recentErrors[1].reason, 'portal_unreachable');
});
