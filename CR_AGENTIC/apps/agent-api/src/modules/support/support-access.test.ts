import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applySupportPortalGuidance, EMPTY_SUPPORT_GUIDANCE, storablePortalUrl } from '@cr-agentic/shared';
import {
  cleanSupportText,
  credentialTextReason,
  isAllowedPrLink,
  mergeFeed,
  normalizeActor,
  parseSince,
  planPinRevert,
  resolvedAtFor,
  retryRateDecision,
  RETRY_LIMITS,
  sanitizeStudentInfo,
  summarizeFailures,
  urlCarriesCredential,
} from './support-access.logic';

test('actor must be a lowercase slug', () => {
  assert.equal(normalizeActor('Support_Agent'), 'support_agent');
  assert.equal(normalizeActor('builder'), 'builder');
  assert.equal(normalizeActor('cr_agentic:find-portal'), 'cr_agentic:find-portal');
  assert.equal(normalizeActor(''), null);
  assert.equal(normalizeActor('a'), null);
  assert.equal(normalizeActor('has space'), null);
  assert.equal(normalizeActor(42), null);
});

test('credential text is rejected, ordinary portal talk is not', () => {
  assert.equal(credentialTextReason('password: hunter2'), 'looks_like_credential');
  assert.equal(credentialTextReason('My password is Abc123!'), 'looks_like_credential');
  assert.equal(credentialTextReason('otp=482913'), 'looks_like_credential');
  assert.equal(credentialTextReason('PIN: 0000'), 'looks_like_credential');
  assert.equal(credentialTextReason('session_id=abcdef'), 'looks_like_credential');
  assert.equal(credentialTextReason('token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig'), 'looks_like_credential');
  assert.equal(credentialTextReason('Bearer abcdefghijklmnopqrstuvwxyz'), 'looks_like_credential');
  assert.equal(credentialTextReason('Student says the login page rejects their password after 3 tries'), null);
  assert.equal(credentialTextReason('Portal only opens on campus Wi-Fi; course code CSC 401'), null);
  assert.equal(credentialTextReason(undefined), null);
});

test('URLs with userinfo or secret query params are credentials', () => {
  assert.ok(urlCarriesCredential('https://matric:pw@portal.school.edu/login'));
  assert.ok(urlCarriesCredential('https://portal.school.edu/login?password=x'));
  assert.ok(urlCarriesCredential('portal.school.edu/?sessionid=abc'));
  assert.ok(!urlCarriesCredential('https://portal.school.edu/login?lang=en'));
  assert.ok(!urlCarriesCredential(undefined));
});

test('student info: portal URL normalized, screenshots https only, notes cleaned, credentials rejected', () => {
  const info = sanitizeStudentInfo({
    portalUrl: ' Portal.HTU.edu.gh/student/login?ref=mail ',
    screenshots: [
      { url: 'https://files.courserep.org/s/abc.png?sig=123', caption: 'login page' },
      { url: 'http://insecure.example.com/x.png' },
      { url: 'javascript:alert(1)' },
    ],
    attachmentRefs: ['zoho:<abc@mail.zoho.com>', 'bad ref with spaces'],
    notes: 'Student email jane@example.com, says portal is htu',
  })!;
  assert.equal(info.portalUrl, 'https://portal.htu.edu.gh/student/login');
  assert.deepEqual(info.screenshots, [{ url: 'https://files.courserep.org/s/abc.png', caption: 'login page' }]);
  assert.deepEqual(info.attachmentRefs, ['zoho:<abc@mail.zoho.com>']);
  assert.equal(info.notes, 'Student email [email], says portal is htu');
  assert.throws(() => sanitizeStudentInfo({ notes: 'password: x1' }), /password/);
  assert.throws(() => sanitizeStudentInfo({ portalUrl: 'https://u:p@portal.x.edu' }), /credentials/);
  assert.equal(sanitizeStudentInfo({}), null);
  assert.equal(sanitizeStudentInfo(undefined), null);
});

test('cleanSupportText redacts emails, query strings, blobs and clips', () => {
  assert.equal(cleanSupportText('see https://p.x.edu/login?token=abc  ok', 100), 'see https://p.x.edu/login?[query] ok');
  assert.equal(cleanSupportText('a'.repeat(50), 100), '[blob]');
  assert.equal(cleanSupportText('x'.repeat(20), 10)!.length, 10);
  assert.equal(cleanSupportText('   ', 10), null);
});

test('PR links limited to EliteIdeasTech GitHub or Cursor Origin', () => {
  assert.ok(isAllowedPrLink('https://github.com/EliteIdeasTech/course-rep-agentic/pull/24'));
  assert.ok(isAllowedPrLink('https://cursor.com/codebase/eliteideas/cr/pull/3'));
  assert.ok(!isAllowedPrLink('https://github.com/someone/else/pull/1'));
  assert.ok(!isAllowedPrLink('https://evil.test/pull/1'));
});

test('resolvedAt set on close, kept if already set, cleared on reopen', () => {
  const now = new Date('2026-11-30T17:00:00Z');
  const earlier = new Date('2026-11-29T10:00:00Z');
  assert.equal(resolvedAtFor('fixed', null, now), now);
  assert.equal(resolvedAtFor('duplicate', earlier, now), earlier);
  assert.equal(resolvedAtFor('investigating', earlier, now), null);
});

test('retrigger rate limit: 15 min gap, 4 per student per day, 30 per hour overall', () => {
  const now = new Date('2026-11-30T12:00:00Z');
  const ago = (min: number) => new Date(now.getTime() - min * 60_000);
  assert.deepEqual(retryRateDecision({ userRecent: [], globalLastHour: [], now }), { allowed: true });
  const gap = retryRateDecision({ userRecent: [ago(5)], globalLastHour: [ago(5)], now });
  assert.equal(gap.allowed, false);
  assert.equal(gap.reason, 'user_gap');
  assert.equal(gap.retryAfterSec, 600);
  assert.equal(retryRateDecision({ userRecent: [ago(20)], globalLastHour: [], now }).allowed, true);
  const daily = retryRateDecision({ userRecent: [ago(30), ago(120), ago(300), ago(600)], globalLastHour: [], now });
  assert.equal(daily.reason, 'user_daily_cap');
  assert.equal(daily.retryAfterSec, (24 * 60 - 600) * 60);
  // older than 24h does not count
  assert.equal(retryRateDecision({ userRecent: [ago(30), ago(120), ago(300), ago(25 * 60)], globalLastHour: [], now }).allowed, true);
  const many = Array.from({ length: RETRY_LIMITS.globalPerHour }, (_, i) => ago(1 + i));
  const g = retryRateDecision({ userRecent: [], globalLastHour: many, now });
  assert.equal(g.reason, 'global_hourly_cap');
  assert.ok(g.retryAfterSec! > 0);
});

test('pin revert restores cache only when the cache still holds the pinned URL', () => {
  const pin = { kind: 'pin', loginUrl: 'https://portal.school.edu/login' };
  assert.deepEqual(planPinRevert(pin, 'https://PORTAL.school.edu/login/'), { restoreCache: true });
  assert.deepEqual(planPinRevert(pin, 'https://other.school.edu/'), { restoreCache: false, note: 'cache_changed_since_pin' });
  assert.deepEqual(planPinRevert(pin, null), { restoreCache: false, note: 'cache_changed_since_pin' });
  assert.deepEqual(planPinRevert({ kind: 'bad', loginUrl: pin.loginUrl }, pin.loginUrl), { restoreCache: false, note: 'not_a_pin' });
});

type C = { loginUrl: string; confidence: number; evidence: string[]; lmsType: string; portalName?: string };
const make = (p: { loginUrl: string; lmsType?: string | null; confidence: number; evidence: string; portalName: string }): C => ({
  loginUrl: p.loginUrl,
  confidence: p.confidence,
  evidence: [p.evidence],
  lmsType: p.lmsType ?? 'GENERIC',
  portalName: p.portalName,
});

test('discovery guidance: bad removed, pin first, verified lifted, student-reported appended', () => {
  const found: C[] = [
    { loginUrl: 'https://portal.htu.edu.jo/login', confidence: 0.9, evidence: ['search'], lmsType: 'GENERIC' },
    { loginUrl: 'https://elearning.htu.edu.gh/', confidence: 0.6, evidence: ['search'], lmsType: 'MOODLE' },
    { loginUrl: 'https://www.htu.edu.gh/', confidence: 0.4, evidence: ['search'], lmsType: 'GENERIC' },
  ];
  const out = applySupportPortalGuidance(
    found,
    {
      pin: { loginUrl: 'https://portal.htu.edu.gh/student/login', lmsType: 'GENERIC' },
      verified: [{ loginUrl: 'https://elearning.htu.edu.gh', lmsType: 'MOODLE' }],
      bad: ['portal.htu.edu.jo/login'],
      studentReported: ['https://sis.htu.edu.gh/', 'https://portal.htu.edu.jo/login', 'https://www.htu.edu.gh'],
    },
    make,
  );
  assert.deepEqual(out.map((c) => c.loginUrl), [
    'https://portal.htu.edu.gh/student/login',
    'https://elearning.htu.edu.gh/',
    'https://www.htu.edu.gh/',
    'https://sis.htu.edu.gh/',
  ]);
  assert.equal(out[0].confidence, 0.995);
  assert.ok(out[0].evidence.includes('support-pinned portal'));
  assert.equal(out[1].confidence, 0.97);
  assert.ok(out[1].evidence.includes('search') && out[1].evidence.includes('support-verified portal'));
  assert.equal(out[3].confidence, 0.55);
  // a pin that is also marked bad is never shown
  const conflict = applySupportPortalGuidance(found, { ...EMPTY_SUPPORT_GUIDANCE, pin: { loginUrl: found[0].loginUrl }, bad: ['portal.htu.edu.jo/login'] }, make);
  assert.ok(!conflict.some((c) => c.loginUrl.includes('htu.edu.jo')));
  // empty guidance is a no-op (same array)
  assert.equal(applySupportPortalGuidance(found, EMPTY_SUPPORT_GUIDANCE, make), found);
  assert.equal(storablePortalUrl('https://u:p@portal.x.edu/a?b=c#d'), 'https://portal.x.edu/a');
});

test('summary groups failures by school, step and reason; test rows excluded', () => {
  const s = summarizeFailures([
    { sessionId: 's1', universityName: 'Marmara University', step: 'portal_suggested', reason: 'portal_unreachable', isTest: false },
    { sessionId: 's1', universityName: 'Marmara University', step: 'awaiting_login', reason: 'portal_unreachable', isTest: false },
    { sessionId: 's2', universityName: 'Ho Technical University', step: 'portal_suggested', reason: 'wrong_portal', isTest: false },
    { sessionId: 's3', universityName: 'Course Rep Demo University', step: 'login', reason: 'login_rejected', isTest: true },
    { sessionId: 's4', universityName: null, step: null, reason: null, isTest: false },
  ]);
  assert.equal(s.failures, 4);
  assert.equal(s.sessions, 3);
  assert.equal(s.testRowsExcluded, 1);
  assert.equal(s.bySchool[0].school, 'Marmara University');
  assert.equal(s.bySchool[0].failures, 2);
  assert.equal(s.bySchool[0].sessions, 1);
  assert.deepEqual(s.bySchool[0].byStep, { portal_suggested: 1, awaiting_login: 1 });
  assert.equal(s.byReason.portal_unreachable, 2);
  assert.equal(Object.keys(s.byReason)[0], 'portal_unreachable');
  assert.ok(s.bySchool.some((x) => x.school === 'unknown'));
  assert.ok(!s.bySchool.some((x) => x.school === 'Course Rep Demo University'));
});

test('feed merges newest first and clips; since is clamped', () => {
  const t = (h: number) => new Date(Date.UTC(2026, 10, 30, h));
  const feed = mergeFeed(
    [
      [{ at: t(1), type: 'issue' }, { at: t(5), type: 'issue' }],
      [{ at: t(3), type: 'failure' }],
      [{ at: t(4), type: 'override' }],
    ],
    3,
  );
  assert.deepEqual(feed.map((f) => f.at.getUTCHours()), [5, 4, 3]);
  const now = new Date('2026-11-30T12:00:00Z');
  assert.equal(parseSince(undefined, now, 24, 30).toISOString(), '2026-11-29T12:00:00.000Z');
  assert.equal(parseSince('2020-01-01T00:00:00Z', now, 24, 30).toISOString(), '2026-10-31T12:00:00.000Z');
  assert.equal(parseSince('2030-01-01T00:00:00Z', now, 24, 30).toISOString(), now.toISOString());
  assert.equal(parseSince('garbage', now, 2, 30).toISOString(), '2026-11-30T10:00:00.000Z');
});
