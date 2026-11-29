import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSupportPush,
  buildSupportWebhookPayload,
  isSupportPushTemplate,
  lagosDay,
  parseStuckMinutes,
  safePortalUrl,
  signSupportWebhookBody,
  stuckMinutesFor,
  supportEventForFunnel,
  supportPushDedupeKey,
  verifySupportWebhookSignature,
} from '@cr-agentic/shared';
import { supportWebhookConfig } from '@cr-agentic/database';
import { clampInt, keyFingerprint, planRetry, portalStatusFor, supportKeyMatches } from './support-ops.logic';

test('funnel rows map to support events', () => {
  assert.equal(supportEventForFunnel({ event: 'failed', reason: 'start_failed' }), 'start_failed');
  assert.equal(supportEventForFunnel({ event: 'failed', reason: 'timeout', rawReason: 'start_failed' }), 'start_failed');
  assert.equal(supportEventForFunnel({ event: 'failed', reason: 'login_rejected' }), 'failed');
  assert.equal(supportEventForFunnel({ event: 'failed', reason: 'import_empty', rawReason: 'deep_scrape_no_courses' }), 'failed');
  assert.equal(supportEventForFunnel({ event: 'failed', reason: 'page_structure_changed', rawReason: 'deep_scrape_courses_failed' }), null);
  assert.equal(supportEventForFunnel({ event: 'step', step: 'portal_suggested' }), 'portal_found');
  assert.equal(supportEventForFunnel({ event: 'step', step: 'importing' }), null);
  assert.equal(supportEventForFunnel({ event: 'cancelled', reason: 'user_cancelled' }), null);
  assert.equal(supportEventForFunnel({ event: 'client', reason: 'step_viewed' }), null);
});

test('portal URL keeps scheme/host/path only', () => {
  assert.equal(safePortalUrl('https://user:pw@portal.unilag.edu.ng/login?token=abc#x'), 'https://portal.unilag.edu.ng/login');
  assert.equal(safePortalUrl('javascript:alert(1)'), null);
  assert.equal(safePortalUrl('not a url'), null);
});

test('webhook payload has no secrets and is signed over the exact body', () => {
  const p = buildSupportWebhookPayload({
    deliveryId: 'd1',
    event: 'failed',
    now: new Date('2026-11-29T13:00:00Z'),
    userId: 'u1',
    sessionId: 's1',
    universityName: 'University of Lagos',
    portalUrl: 'https://studentportal.unilag.edu.ng/?session=XYZ',
    errorCode: 'login_rejected',
    errorMessage: 'Login failed for password=hunter2 user matric 190401234',
    attemptCount: 3,
    failureCount: 2,
  });
  const body = JSON.stringify(p);
  assert.ok(!body.includes('hunter2'));
  assert.ok(!body.includes('190401234'));
  assert.ok(!body.includes('XYZ'));
  assert.equal(p.portalUrl, 'https://studentportal.unilag.edu.ng/');
  assert.equal(p.jobId, 's1');
  const sig = signSupportWebhookBody(body, 'k'.repeat(32));
  assert.match(sig, /^sha256=[0-9a-f]{64}$/);
  assert.ok(verifySupportWebhookSignature(body, 'k'.repeat(32), sig));
  assert.ok(!verifySupportWebhookSignature(body + ' ', 'k'.repeat(32), sig));
  assert.ok(!verifySupportWebhookSignature(body, 'other', sig));
});

test('webhook config is off unless URL and secret are both set', () => {
  assert.equal(supportWebhookConfig({}), null);
  assert.equal(supportWebhookConfig({ SUPPORT_WEBHOOK_URL: 'https://x.test/h' }), null);
  assert.equal(supportWebhookConfig({ SUPPORT_WEBHOOK_URL: 'ftp://x', SUPPORT_WEBHOOK_SECRET: 's' }), null);
  const c = supportWebhookConfig({ SUPPORT_WEBHOOK_URL: 'https://x.test/h', SUPPORT_WEBHOOK_SECRET: 's', SUPPORT_WEBHOOK_TIMEOUT_MS: '99999' });
  assert.equal(c?.timeoutMs, 10_000);
  assert.equal(c?.includeTest, false);
});

test('stuck detection', () => {
  const now = new Date('2026-11-29T12:00:00Z');
  const base = { stage: 'DEEP_DISCOVERY', discoveryStatus: 'IN_PROGRESS', expiresAt: new Date('2026-11-30T00:00:00Z'), alreadyReported: [] as string[], now };
  assert.equal(stuckMinutesFor({ ...base, lastProgressAt: new Date('2026-11-29T11:50:00Z') }, 15), null);
  assert.equal(Math.round(stuckMinutesFor({ ...base, lastProgressAt: new Date('2026-11-29T11:40:00Z') }, 15)!), 20);
  assert.equal(stuckMinutesFor({ ...base, discoveryStatus: 'COMPLETE', lastProgressAt: new Date('2026-11-29T11:00:00Z') }, 15), null);
  assert.equal(stuckMinutesFor({ ...base, alreadyReported: ['DEEP_DISCOVERY'], lastProgressAt: new Date('2026-11-29T11:00:00Z') }, 15), null);
  assert.equal(stuckMinutesFor({ ...base, stage: 'AWAITING_LOGIN', lastProgressAt: new Date('2026-11-29T11:00:00Z') }, 15), null);
  assert.equal(stuckMinutesFor({ ...base, lastProgressAt: new Date('2026-11-27T11:00:00Z') }, 15), null);
  assert.equal(parseStuckMinutes('30'), 30);
  assert.equal(parseStuckMinutes('0'), 15);
  assert.equal(parseStuckMinutes(undefined), 15);
});

test('only two push templates, fixed copy, daily dedupe in Lagos time', () => {
  assert.ok(isSupportPushTemplate('courses_imported'));
  assert.ok(isSupportPushTemplate('portal_found'));
  assert.ok(!isSupportPushTemplate('anything_else'));
  const now = new Date('2026-11-29T23:30:00Z'); // 00:30 on 30 Nov in Lagos
  assert.equal(lagosDay(now), '2026-11-30');
  const a = buildSupportPush('courses_imported', { userId: 'u1', universityName: 'UNILAG', now });
  assert.equal(a.message, 'Your courses from UNILAG are ready in Course Rep');
  assert.equal(a.dedupeKey, 'support:courses_imported:u1:2026-11-30');
  const b = buildSupportPush('portal_found', { userId: 'u1', now });
  assert.equal(b.message, 'We found your school portal, tap to finish connecting');
  assert.notEqual(a.dedupeKey, b.dedupeKey);
  assert.equal(supportPushDedupeKey('portal_found', 'u1', new Date('2026-11-29T22:59:00Z')), 'support:portal_found:u1:2026-11-29');
});

test('bearer key check', () => {
  const key = 'a'.repeat(40);
  assert.ok(supportKeyMatches(`Bearer ${key}`, key));
  assert.ok(!supportKeyMatches(`Bearer ${key}x`, key));
  assert.ok(!supportKeyMatches(key, key));
  assert.ok(!supportKeyMatches(`Bearer ${'short'}`, 'short'));
  assert.ok(!supportKeyMatches(`Bearer x`, undefined));
  assert.equal(keyFingerprint(`Bearer ${key}`).length, 8);
  assert.ok(!keyFingerprint(`Bearer ${key}`).includes('a'.repeat(8)));
});

test('retry plan never needs portal credentials', () => {
  const s = { discoveryStatus: null, hasConnectedAccount: true, expired: false };
  assert.equal(planRetry({ ...s, stage: 'DEEP_DISCOVERY' }).action, 'deep_scrape');
  assert.equal(planRetry({ ...s, stage: 'SESSION_CAPTURED', hasConnectedAccount: false }).reason, 'no_connected_account');
  assert.equal(planRetry({ ...s, stage: 'PORTAL_SUGGESTED' }).action, 'portal_discovery');
  assert.equal(planRetry({ ...s, stage: 'PORTAL_DISCOVERING' }).reason, 'discovery_already_running');
  assert.equal(planRetry({ ...s, stage: 'REAUTH_REQUIRED' }).reason, 'needs_student_login');
  assert.equal(planRetry({ ...s, stage: 'FAILED' }).reason, 'needs_student_login');
  assert.equal(planRetry({ ...s, stage: 'DEEP_DISCOVERY', expired: true }).reason, 'session_expired');
  assert.equal(clampInt('500', 24, 1, 72), 72);
  assert.equal(clampInt('abc', 24, 1, 72), 24);
});

test('portal status for outreach copy', () => {
  assert.equal(portalStatusFor({ stage: 'FAILED', candidateCount: 0, lastFailureReason: 'no_portal_found' }), 'not_found');
  assert.equal(portalStatusFor({ stage: 'REAUTH_REQUIRED', candidateCount: 2, lastFailureReason: null }), 'login_failed');
  assert.equal(portalStatusFor({ stage: 'AWAITING_LOGIN', candidateCount: 2, lastFailureReason: 'captcha_required' }), 'login_failed');
  assert.equal(portalStatusFor({ stage: 'PORTAL_SUGGESTED', candidateCount: 2, lastFailureReason: null }), 'found');
  assert.equal(portalStatusFor({ stage: 'DEEP_DISCOVERY', candidateCount: 1, lastFailureReason: null }), 'importing');
  assert.equal(portalStatusFor({ stage: null, candidateCount: 0, lastFailureReason: null }), 'unknown');
});

test('emitSupportEvent returns immediately and never throws, even when delivery fails', async () => {
  const { emitSupportEvent, resetSupportWebhookDedupe } = await import('@cr-agentic/database');
  const prev = { ...process.env };
  process.env.SUPPORT_WEBHOOK_URL = 'http://127.0.0.1:9/unreachable';
  process.env.SUPPORT_WEBHOOK_SECRET = 'test-secret';
  process.env.AGENT_DATABASE_URL = 'postgresql://nobody:x@127.0.0.1:1/none';
  const warn = console.warn;
  console.warn = () => undefined;
  try {
    resetSupportWebhookDedupe();
    const t0 = Date.now();
    assert.equal(emitSupportEvent('failed', '00000000-0000-0000-0000-000000000000', { errorCode: 'x' }), undefined);
    assert.ok(Date.now() - t0 < 50);
    await new Promise((r) => setTimeout(r, 300));
  } finally {
    console.warn = warn;
    process.env = prev;
  }
});
