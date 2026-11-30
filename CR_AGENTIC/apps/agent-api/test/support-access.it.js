/*
 * DB integration test for the support access endpoints (issues, portal
 * overrides, feed, summary, stalled imports) over real HTTP + Postgres.
 * Opt-in, needs a THROWAWAY local database with migrations applied:
 *
 *   AGENT_DATABASE_URL=postgresql://agent:agent@127.0.0.1:55433/cr_agent \
 *     yarn workspace @cr-agentic/database prisma:migrate:deploy
 *   yarn workspace @cr-agentic/agent-api build
 *   AGENT_DATABASE_URL=... yarn workspace @cr-agentic/agent-api test:support-it
 *
 * Refuses to run against a non-local host. Writes rows; does not clean up.
 */
const dbUrl = process.env.AGENT_DATABASE_URL || '';
if (!/@(127\.0\.0\.1|localhost)(:\d+)?\//.test(dbUrl)) {
  console.error('support-access.it: AGENT_DATABASE_URL must point at a local throwaway database');
  process.exit(2);
}
require('reflect-metadata');
const path = require('path');
const D = path.resolve('dist');
const { NestFactory } = require('@nestjs/core');
const { Module, ValidationPipe } = require('@nestjs/common');
const { ConfigModule } = require('@nestjs/config');
const { SupportAccessController } = require(D + '/modules/support/support-access.controller');
const { SupportAccessService } = require(D + '/modules/support/support-access.service');
const { SupportOpsService } = require(D + '/modules/support/support-ops.service');
const { SupportAgentGuard } = require(D + '/modules/support/support-agent.guard');
const { SupportCallLogInterceptor } = require(D + '/modules/support/support-call-log.interceptor');
const { prisma, getSupportPortalGuidance, recordSuccessfulPortalLogin } = require('@cr-agentic/database');
const assert = require('assert/strict');

const KEY = 'k'.repeat(40);
process.env.SUPPORT_AGENT_API_KEY = KEY;

class OpsStub {
  async testUserIds() { return new Map(); }
  async connectStatus({ jobId }) {
    const s = await prisma.onboardingSession.findUnique({ where: { id: jobId } });
    return { userId: s.userId, sessions: [{ jobId, stage: s.stage }] };
  }
}
class TestModule {}
Module({
  imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true })],
  controllers: [SupportAccessController],
  providers: [SupportAccessService, SupportAgentGuard, SupportCallLogInterceptor, { provide: SupportOpsService, useClass: OpsStub }],
})(TestModule);

(async () => {
  const app = await NestFactory.create(TestModule, { logger: false });
  app.setGlobalPrefix('api/v1/agent');
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }));
  await app.listen(0, '127.0.0.1');
  const base = (await app.getUrl()).replace('[::1]', '127.0.0.1') + '/api/v1/agent/support';
  const call = async (method, p, body, key = KEY) => {
    const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const text = await r.text();
    let json; try { json = JSON.parse(text); } catch { json = text; }
    return { status: r.status, json };
  };

  // seed: one student at HTU with a connected portal and 0 courses
  const userId = '11111111-1111-4111-8111-111111111111';
  const session = await prisma.onboardingSession.create({ data: { userId, universityName: 'Ho Technical University', country: 'Ghana', stage: 'DEEP_DISCOVERY', expiresAt: new Date(Date.now() + 86400000) } });
  await prisma.connectedAccount.create({ data: { userId, onboardingSessionId: session.id, lmsType: 'GENERIC', lmsBaseUrl: 'https://portal.htu.edu.gh/', status: 'ACTIVE', discoveryStatus: 'COMPLETE' } }).catch(async (e) => { console.log('connectedAccount seed failed:', e.message.split('\n').slice(-2).join(' ')); });
  await prisma.onboardingFunnelEvent.create({ data: { onboardingSessionId: session.id, event: 'failed', step: 'portal_suggested', reason: 'wrong_portal', source: 'server' } });

  // auth
  assert.equal((await call('GET', '/issues', null, null)).status, 401);
  assert.equal((await call('GET', '/issues', null, 'wrong'.repeat(10))).status, 401);

  // issue create: validation + credentials
  assert.equal((await call('POST', '/issues', { symptom: 'wrong_portal', universityName: 'X' })).status, 400, 'actor required');
  assert.equal((await call('POST', '/issues', { actor: 'support_agent', symptom: 'wrong_portal', userId, password: 'x' })).status, 400, 'unknown field rejected');
  assert.equal((await call('POST', '/issues', { actor: 'support_agent', symptom: 'wrong_portal', userId, details: 'password: hunter2' })).status, 400, 'credential text rejected');
  assert.equal((await call('POST', '/issues', { actor: 'support_agent', symptom: 'wrong_portal', userId, studentInfo: { otp: '1234' } })).status, 400, 'nested unknown rejected');
  assert.equal((await call('POST', '/issues', { actor: 'support_agent', symptom: 'wrong_portal', userId, studentInfo: { portalUrl: 'https://a:b@portal.htu.edu.gh' } })).status, 400);
  const created = await call('POST', '/issues', {
    actor: 'support_agent', symptom: 'wrong_portal', step: 'portal_suggested', userId, severity: 'high', idempotencyKey: 'htu-99699935-wrong-portal',
    details: 'We suggested the Jordan HTU portal. Student emailed from jane@example.com',
    studentInfo: { portalUrl: 'sis.htu.edu.gh/login?x=1', screenshots: [{ url: 'https://files.example.com/a.png', caption: 'sign in' }], attachmentRefs: ['zoho:<m1@zoho>'] },
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const issue = created.json.issue;
  assert.equal(issue.school.name, 'Ho Technical University');
  assert.equal(issue.jobId, session.id);
  assert.equal(issue.portalUrl, 'https://sis.htu.edu.gh/login');
  assert.ok(issue.details.includes('[email]'));
  assert.equal(issue.createdBy, 'support_agent');
  const again = await call('POST', '/issues', { actor: 'support_agent', symptom: 'wrong_portal', userId, idempotencyKey: 'htu-99699935-wrong-portal' });
  assert.equal(again.json.created, false);
  assert.equal(again.json.issue.id, issue.id);

  // update / comment / list / get
  assert.equal((await call('PATCH', `/issues/${issue.id}`, { actor: 'builder', linkPr: 'https://evil.test/pull/1' })).status, 400);
  const upd = await call('PATCH', `/issues/${issue.id}`, { actor: 'builder', status: 'fix_in_progress', note: 'country filter PR', linkPr: 'https://github.com/EliteIdeasTech/course-rep-agentic/pull/24', assignee: 'builder' });
  assert.equal(upd.status, 200, JSON.stringify(upd.json));
  assert.equal(upd.json.issue.status, 'fix_in_progress');
  assert.equal((await call('POST', `/issues/${issue.id}/comments`, { actor: 'cr_agentic', note: 'discovery will now offer sis.htu.edu.gh' })).status, 201);
  assert.equal((await call('POST', `/issues/${issue.id}/comments`, { actor: 'cr_agentic', note: 'my password is abc' })).status, 400);
  const list = await call('GET', '/issues?status=open');
  assert.equal(list.json.count, 1);
  const got = await call('GET', `/issues/${issue.id}`);
  assert.deepEqual(got.json.events.map((e) => e.kind), ['created', 'status', 'assigned', 'pr_linked', 'comment']);
  assert.equal(got.json.live.coursesDiscovered, 0);

  // discovery guidance picks up the student-reported URL
  let g = await getSupportPortalGuidance({ universityName: 'Ho Technical University' });
  assert.deepEqual(g.studentReported, ['https://sis.htu.edu.gh/login']);

  // overrides: bad, verified, pin, conflicts, revert
  const bad = await call('POST', '/portal-overrides', { actor: 'support_agent', universityName: 'Ho Technical University', kind: 'bad', loginUrl: 'https://portal.htu.edu.jo/login', reason: 'Jordan HTU, wrong country', issueId: issue.id });
  assert.equal(bad.status, 201, JSON.stringify(bad.json));
  assert.equal((await call('POST', '/portal-overrides', { actor: 'support_agent', universityName: 'Ho Technical University', kind: 'verified', loginUrl: 'https://portal.htu.edu.jo/login', reason: 'conflict test' })).status, 409);
  assert.equal((await call('POST', '/portal-overrides', { actor: 'support_agent', universityName: 'Ho Technical University', kind: 'pin', loginUrl: 'https://x:y@sis.htu.edu.gh', reason: 'cred url' })).status, 400);
  // pre-existing cache value to prove reversibility
  const { universityCacheIdFor } = require('@cr-agentic/database');
  const key = universityCacheIdFor({ universityName: 'Ho Technical University' });
  await prisma.universityCache.create({ data: { universityId: key, name: 'Ho Technical University', studentPortalUrl: 'https://old.htu.edu.gh', lmsType: 'GENERIC' } });
  const pin = await call('POST', '/portal-overrides', { actor: 'support_agent', universityName: 'Ho Technical University', kind: 'pin', loginUrl: 'sis.htu.edu.gh/login', lmsType: 'MOODLE', reason: 'student confirmed this is where they sign in', issueId: issue.id });
  assert.equal(pin.status, 201, JSON.stringify(pin.json));
  assert.equal(pin.json.override.previous.studentPortalUrl, 'https://old.htu.edu.gh/');
  let cache = await prisma.universityCache.findUnique({ where: { universityId: key } });
  assert.equal(cache.studentPortalUrl, 'https://sis.htu.edu.gh/login');
  assert.equal(cache.lmsType, 'MOODLE');
  assert.equal((await call('POST', '/portal-overrides', { actor: 'support_agent', universityName: 'Ho Technical University', kind: 'pin', loginUrl: 'https://other.htu.edu.gh', reason: 'second pin' })).status, 409);
  // idempotent repeat
  const pin2 = await call('POST', '/portal-overrides', { actor: 'support_agent', universityName: 'Ho Technical University', kind: 'pin', loginUrl: 'https://sis.htu.edu.gh/login', reason: 'repeat' });
  assert.equal(pin2.json.created, false);
  // login-count promotion must not replace a support pin
  for (let i = 0; i < 6; i++) await recordSuccessfulPortalLogin({ universityName: 'Ho Technical University', loginUrl: 'https://another.htu.edu.gh/' });
  cache = await prisma.universityCache.findUnique({ where: { universityId: key } });
  assert.equal(cache.studentPortalUrl, 'https://sis.htu.edu.gh/login');
  g = await getSupportPortalGuidance({ universityName: 'Ho Technical University' });
  assert.equal(g.pin.loginUrl, 'https://sis.htu.edu.gh/login');
  assert.deepEqual(g.bad, ['portal.htu.edu.jo/login']);
  const school = await call('GET', '/schools/portal?name=' + encodeURIComponent('Ho Technical University'));
  assert.equal(school.status, 200, JSON.stringify(school.json));
  assert.equal(school.json.cache.pinnedByOverrideId, pin.json.override.id);
  assert.equal(school.json.overrides.length, 2);

  const rv = await call('POST', `/portal-overrides/${pin.json.override.id}/revert`, { actor: 'builder', reason: 'testing revert' });
  assert.equal(rv.status, 201, JSON.stringify(rv.json));
  assert.equal(rv.json.cacheRestored, true);
  cache = await prisma.universityCache.findUnique({ where: { universityId: key } });
  assert.equal(cache.studentPortalUrl, 'https://old.htu.edu.gh');
  assert.equal(cache.lmsType, 'GENERIC');
  assert.equal(cache.hints.supportPin, undefined);
  assert.ok(cache.hints.portalLoginSuccesses, 'login counters kept');
  assert.equal((await call('POST', `/portal-overrides/${pin.json.override.id}/revert`, { actor: 'builder', reason: 'again' })).status, 409);
  const ov = await call('GET', '/portal-overrides?active=false');
  assert.equal(ov.json.count, 2);
  assert.equal((await call('GET', '/portal-overrides')).json.count, 1);

  // imports / feed / summary
  const stalled = await call('GET', '/imports/stalled?days=7');
  assert.equal(stalled.status, 200, JSON.stringify(stalled.json));
  console.log('stalled count', stalled.json.count);
  const imp = await call('GET', `/sessions/${session.id}/import`);
  assert.equal(imp.status, 200, JSON.stringify(imp.json));
  const feed = await call('GET', '/feed?limit=50');
  assert.equal(feed.status, 200);
  const types = new Set(feed.json.items.map((i) => i.type));
  assert.ok(types.has('issue') && types.has('override') && types.has('failure'), [...types].join(','));
  const sum = await call('GET', '/summary?period=week');
  assert.equal(sum.status, 200, JSON.stringify(sum.json));
  assert.equal(sum.json.failures.bySchool[0].school, 'Ho Technical University');
  assert.equal(sum.json.issues.openByStatus.fix_in_progress, 1);
  assert.equal(sum.json.portalOverrides.reverted, 1);

  // close issue -> resolvedAt
  const closed = await call('PATCH', `/issues/${issue.id}`, { actor: 'support_agent', status: 'fixed', resolution: 'pinned + PR #24' });
  assert.ok(closed.json.issue.resolvedAt);

  // audit rows carry the actor
  const audits = await prisma.auditLog.findMany({ where: { action: { startsWith: 'support_' } } });
  assert.ok(audits.some((a) => a.action === 'support_portal_override.created' && a.metadata.actor === 'support_agent'));
  assert.ok(audits.some((a) => a.action === 'support_api.createIssue' && a.metadata.actor === 'support_agent'));
  // nothing stored contains the attempted secrets
  const dump = JSON.stringify(await prisma.supportIssue.findMany()) + JSON.stringify(await prisma.supportIssueEvent.findMany()) + JSON.stringify(audits);
  assert.ok(!dump.includes('hunter2'));
  assert.ok(!dump.includes('jane@example.com'));
  console.log('INTEGRATION OK', audits.length, 'audit rows');
  await app.close();
  await prisma.$disconnect();
})().catch(async (e) => { console.error('FAIL', e); process.exit(1); });
