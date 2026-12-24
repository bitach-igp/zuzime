// T-1495 (TST-AUTH-006 (a) to (e), TST-AUTH-009 (g)): the staff step-up guard on sensitive admin operations, over dispatch(app) on PGlite with
// the real migrations. The list is checked against routes.ts, the contract and the SDK's header table; the guard is driven on EVERY listed
// operation, with a real staff session, a real passkey ceremony and the injected clock.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { exportJWK, generateKeyPair } from 'jose';
import { Secret, uuidv7 } from '@zuz/domain';
import { AuthSimulator, fixedClock, SIM_OTP_CODE, SimPasskeyDevice, type AdvanceableClock } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import { ROUTES } from '../routes.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { staffFor, stepUpHeaders, type TestStaff } from '../test-staff.ts';
import { requireStaffStepUp, STAFF_STEP_UP_OPS, withStaffStepUp } from './staff-step-up-ops.ts';
import { staffStepUpKey } from './staff-step-up.ts';
import { makeRequest } from '../test-http.ts';
import type { Handler } from '../http.ts';

const START = new Date('2026-12-15T09:00:00Z');
const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
const YAML = readFileSync(new URL('../../../../contracts/openapi.yaml', import.meta.url), 'utf8').split('\n');
const CLIENT = readFileSync(new URL('../../../../packages/sdk/src/client.ts', import.meta.url), 'utf8');

let db: TestDatabase;
let app: App;
let clock: AdvanceableClock;
let key: CryptoKey;
let admin: TestStaff;
let seq = 0;
const ROLES = ['admin', 'finance', 'compliance', 'ops', 'support'];

const route = (operationId: string) => ROUTES.find((r) => r.operationId === operationId)!;
/** The path with every `{param}` filled: the guard answers before any handler reads them. */
const urlOf = (operationId: string) => `/v1${route(operationId).path.replace(/\{(\w+)\}/g, (_m, n: string) => (n === 'version' ? '1' : n === 'documentId' ? 'doc_' + 'a'.repeat(26) : n === 'key' ? 'wallet.enabled' : uuidv7(START)))}`;
const send = async (token: string | undefined, operationId: string, headers: Record<string, string> = {}, at: Date = clock.now()) => {
  const r = route(operationId);
  return dispatch(app, {
    method: r.method,
    url: urlOf(operationId),
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'idempotency-key': `idem-${++seq}-${uuidv7(START)}`, ...headers },
    rawBody: r.method === 'GET' ? '' : '{}',
    now: at,
  });
};
const code = (r: { body?: unknown }) => (r.body as { code?: string } | undefined)?.code;
const STEP_UP_BODY = { code: 'STEP_UP_REQUIRED', status: 401 };
const refused = (r: { status: number; body?: unknown }) => ({ status: r.status, code: code(r) });

/** The operation's block in the contract: from its `operationId` line to the next operation or path. */
function contractBlock(operationId: string): string {
  const i = YAML.findIndex((l) => l.includes(`operationId: ${operationId}`));
  let e = i + 1;
  while (e < YAML.length && !/^ {2}\S/.test(YAML[e]!) && !/^ {4}(get|post|patch|delete|put):/.test(YAML[e]!)) e++;
  return YAML.slice(i, e).join('\n');
}
const headerRow = (operationId: string) => {
  const r = route(operationId);
  const m = new RegExp(`^  '${r.method.toLowerCase()} ${r.path.replace(/[{}]/g, '\\$&')}': \\{ idempotency: (true|false), stepUp: (true|false|'when-asked') \\},$`, 'm').exec(CLIENT);
  return m ? { idempotency: m[1] === 'true', stepUp: m[2] } : undefined;
};

beforeAll(async () => {
  db = await createTestDatabase();
  clock = fixedClock(START.toISOString()) as AdvanceableClock;
  const pair = await generateKeyPair('ES256');
  key = pair.privateKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'admin-1', alg: 'ES256', use: 'sig' };
  app = createApp({ db, registry: new SimulatorHost().registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', staffJwks: [jwk], staffAuth: new AuthSimulator(clock), pii, clock: () => clock.now() });
  admin = await staffFor(db, 'ada', ROLES, { key, now: START, ttlSeconds: 3600 });
}, 60_000);
afterAll(async () => db.close());

describe('(a) the list covers every admin approve and reject and every team write, computed from routes.ts', () => {
  const adminRoutes = ROUTES.filter((r) => r.path.startsWith('/admin/'));
  it('every /admin/**/approve and /admin/**/reject and every /admin/team write is on the list', () => {
    const must = adminRoutes.filter((r) => /\/(approve|reject)$/.test(r.path) || (r.path.startsWith('/admin/team') && r.method !== 'GET'));
    expect(must.length).toBeGreaterThanOrEqual(20); // a computed set that shrinks to nothing proves nothing
    expect(must.filter((r) => !STAFF_STEP_UP_OPS.includes(r.operationId)).map((r) => `${r.method} ${r.path}`)).toEqual([]);
  });

  it('ending a staff member\'s IdP link is on the list (T-1816)', () => {
    expect(route('unlinkAdminInstitutionStaffSso')).toEqual({ method: 'POST', path: '/admin/institutions/{id}/staff/{partyId}/sso-unlink', operationId: 'unlinkAdminInstitutionStaffSso' });
    expect(STAFF_STEP_UP_OPS).toContain('unlinkAdminInstitutionStaffSso');
  });

  it('blocking and unblocking an assistant client are on the list, listing them is not (T-1873)', () => {
    expect(route('blockAdminAssistantClient')).toEqual({ method: 'POST', path: '/admin/assistant-clients/block', operationId: 'blockAdminAssistantClient' });
    expect(route('unblockAdminAssistantClient')).toEqual({ method: 'POST', path: '/admin/assistant-clients/unblock', operationId: 'unblockAdminAssistantClient' });
    expect(route('listAdminAssistantClients')).toEqual({ method: 'GET', path: '/admin/assistant-clients', operationId: 'listAdminAssistantClients' });
    expect(STAFF_STEP_UP_OPS).toEqual(expect.arrayContaining(['blockAdminAssistantClient', 'unblockAdminAssistantClient']));
    expect(STAFF_STEP_UP_OPS).not.toContain('listAdminAssistantClients');
  });

  it('ending one member\'s assistant grant is on the list (T-1874)', () => {
    expect(route('revokeAdminAgentGrant')).toEqual({ method: 'POST', path: '/admin/customers/{id}/agent-grants/{grantId}/revoke', operationId: 'revokeAdminAgentGrant' });
    expect(STAFF_STEP_UP_OPS).toContain('revokeAdminAgentGrant');
  });

  it('member and institution approve routes are not on the list: it is staff-only', () => {
    const memberApproves = ROUTES.filter((r) => !r.path.startsWith('/admin/') && /\/(approve|reject)$/.test(r.path));
    expect(memberApproves.map((r) => r.path)).toEqual(expect.arrayContaining(['/payouts/{id}/approve', '/institutions/{id}/staff-grants/{grantId}/approve', '/intents/{id}/approve']));
    expect(memberApproves.filter((r) => STAFF_STEP_UP_OPS.includes(r.operationId))).toEqual([]);
    expect(STAFF_STEP_UP_OPS.filter((id) => !route(id)?.path.startsWith('/admin/'))).toEqual([]);
  });

  it('the list has no duplicates and nothing from the ceremony routes (the passkey add and remove, T-1501, are ordinary staff calls)', () => {
    expect(new Set(STAFF_STEP_UP_OPS).size).toBe(STAFF_STEP_UP_OPS.length);
    expect(STAFF_STEP_UP_OPS.filter((id) => route(id)?.path.startsWith('/admin/auth/'))).toEqual(['addStaffPasskey', 'removeStaffPasskey']);
    expect(STAFF_STEP_UP_OPS).not.toContain('listStaffPasskeys');
  });
});

describe('(b) every listed operation exists, declares X-Step-Up and 401 in the contract, and is stepUp: true in HEADER_OPS', () => {
  it.each(STAFF_STEP_UP_OPS)('%s', (id) => {
    expect(route(id), `${id} is not in routes.ts`).toBeDefined();
    const block = contractBlock(id);
    expect(block, `${id} lacks the X-Step-Up parameter`).toContain('#/components/parameters/StepUp');
    expect(block, `${id} lacks the 401 response`).toMatch(/^ {8}"401":/m);
    expect(headerRow(id), `${id} is not stepUp: true in HEADER_OPS`).toMatchObject({ stepUp: 'true' });
  });

  it('no other admin operation declares the header (the contract and the list say the same)', () => {
    const declared = ROUTES.filter((r) => r.path.startsWith('/admin/') && contractBlock(r.operationId).includes('#/components/parameters/StepUp')).map((r) => r.operationId);
    expect(declared.sort()).toEqual([...STAFF_STEP_UP_OPS].sort());
  });
});

describe('(c) the guard, on every listed operation, with a real staff session and the injected clock', () => {
  it.each(STAFF_STEP_UP_OPS)('%s: no token is 401 STEP_UP_REQUIRED; a fresh staff step-up proceeds', async (id) => {
    const token = await admin.token(clock.now());
    expect(refused(await send(token, id))).toEqual({ status: 401, code: 'STEP_UP_REQUIRED' });
    const fresh = await admin.stepUp(app.services.identity, clock.now());
    const r = await send(token, id, { 'x-step-up': fresh });
    expect(code(r)).not.toBe('STEP_UP_REQUIRED');
    expect(r.status).not.toBe(401);
  });

  it('the refusal body is the same for a missing, empty, garbled, stale, other-session and forged token', async () => {
    const other = await staffFor(db, 'ben', ROLES, { key, now: START, ttlSeconds: 3600 });
    const token = await admin.token(clock.now());
    const otherSessions = await other.stepUp(app.services.identity, clock.now());
    const stale = await admin.stepUp(app.services.identity, new Date(clock.now().getTime() - 5 * 60_000 - 1000));
    const bodies: unknown[] = [];
    for (const h of [{}, { 'x-step-up': '' }, { 'x-step-up': 'garbage' }, { 'x-step-up': 'su_' + 'A'.repeat(32) }, { 'x-step-up': otherSessions }, { 'x-step-up': stale }]) {
      const r = await send(token, 'approveFlagFlip', h);
      expect(r.status).toBe(401);
      const { traceId, ...rest } = r.body as Record<string, unknown>; // eslint-disable-line @typescript-eslint/no-unused-vars
      bodies.push(rest);
    }
    expect(bodies[0]).toMatchObject(STEP_UP_BODY);
    for (const b of bodies) expect(b).toEqual(bodies[0]);
  });

  it('a token 5 minutes old is fresh; at 5 minutes and 1 second it is 401 (the injected clock, not the wall clock)', async () => {
    const who = await staffFor(db, 'erin', ROLES, { key, now: clock.now(), ttlSeconds: 3600 });
    const su = await who.stepUp(app.services.identity, clock.now());
    const call = async () => send(await who.token(clock.now()), 'approveFlagFlip', { 'x-step-up': su });
    expect(code(await call())).not.toBe('STEP_UP_REQUIRED');
    clock.advance(5 * 60_000); // the app clock verifies the bearer and the step-up alike
    expect(code(await call())).not.toBe('STEP_UP_REQUIRED');
    clock.advance(1000);
    expect(refused(await call())).toEqual({ status: 401, code: 'STEP_UP_REQUIRED' });
    // expiry deleted the token: a new one is needed even for a call that would be inside the window of the old one
    expect(await app.services.identity.findStepUp(staffStepUpKey(who.sessionId))).toBeUndefined();
  });

  it('the real ceremony: /admin/auth/step-up mints a token for THIS session; another session of the same account cannot use it', async () => {
    const who = await staffFor(db, 'carol', ROLES, { key, now: START, ttlSeconds: 3600 });
    const t1 = await who.token(clock.now());
    const start = await dispatch(app, { method: 'POST', url: '/v1/admin/auth/step-up', headers: { authorization: `Bearer ${t1}` }, rawBody: '{}', now: clock.now() });
    expect(start.status).toBe(200);
    const options = (start.body as { options: Parameters<SimPasskeyDevice['authenticate']>[0] }).options;
    const done = await dispatch(app, { method: 'POST', url: '/v1/admin/auth/step-up', headers: { authorization: `Bearer ${t1}` }, rawBody: JSON.stringify({ response: await who.device.authenticate(options) }), now: clock.now() });
    expect(done.status).toBe(200);
    const su = (done.body as { stepUpToken: string }).stepUpToken;
    expect(code(await send(t1, 'approveFlagFlip', { 'x-step-up': su }))).not.toBe('STEP_UP_REQUIRED');
    const firstSession = who.sessionId;
    await who.signIn(clock.now()); // a second live session of the same account
    expect(who.sessionId).not.toBe(firstSession);
    expect(refused(await send(await who.token(clock.now()), 'approveFlagFlip', { 'x-step-up': su }))).toEqual({ status: 401, code: 'STEP_UP_REQUIRED' });
    // the first session still holds its own token
    expect(code(await send(t1, 'approveFlagFlip', { 'x-step-up': su }))).not.toBe('STEP_UP_REQUIRED');
  });

  it('a block or an unblock without a fresh step-up changes nothing (T-1873)', async () => {
    const clientId = 'https://steps.example/client.json';
    await db.query(`insert into agent.client (client_id, name, metadata, fetched_at) values ($1, 'Assistant', '{}', $2)`, [clientId, START]);
    const token = await admin.token(clock.now());
    const state = async () => ({ client: (await db.query('select status, blocked_reason from agent.client where client_id = $1', [clientId])).rows[0], audit: (await db.query(`select count(*)::int as n from audit.entry where subject = $1`, [clientId])).rows[0] });
    const post = (path: string, headers: Record<string, string> = {}) => dispatch(app, { method: 'POST', url: `/v1/admin/assistant-clients/${path}`, headers: { authorization: `Bearer ${token}`, 'idempotency-key': `assistant-${++seq}-key`, ...headers }, rawBody: JSON.stringify({ clientId, reason: 'x' }), now: clock.now() });
    const before = await state();
    expect(refused(await post('block'))).toEqual({ status: 401, code: 'STEP_UP_REQUIRED' });
    expect(await state()).toEqual(before);
    expect((await post('block', { 'x-step-up': await admin.stepUp(app.services.identity, clock.now()) })).status).toBe(200);
    const blocked = await state();
    expect(blocked.client).toEqual({ status: 'blocked', blocked_reason: 'x' });
    expect(refused(await post('unblock'))).toEqual({ status: 401, code: 'STEP_UP_REQUIRED' });
    expect(await state()).toEqual(blocked);
  });

  it('a revoke of one grant without a fresh step-up changes nothing (T-1874)', async () => {
    const clientId = 'https://grants.example/client.json';
    const [partyId, grantId] = [uuidv7(START), uuidv7(START)];
    await db.query(`insert into agent.client (client_id, name, metadata, fetched_at) values ($1, 'Assistant', '{}', $2)`, [clientId, START]);
    await db.query(`insert into agent.grant (id, client_id, party_id, scopes, status, created_at) values ($1, $2, $3, $4, 'active', $5)`, [grantId, clientId, partyId, ['balances:read'], START]);
    const token = await admin.token(clock.now());
    const state = async () => ({ grant: (await db.query('select status from agent.grant where id = $1', [grantId])).rows[0], audit: (await db.query(`select count(*)::int as n from audit.entry where subject = $1`, [partyId])).rows[0] });
    const post = (headers: Record<string, string> = {}) => dispatch(app, { method: 'POST', url: `/v1/admin/customers/${partyId}/agent-grants/${grantId}/revoke`, headers: { authorization: `Bearer ${token}`, 'idempotency-key': `grant-${++seq}-key`, ...headers }, rawBody: JSON.stringify({ reason: 'x' }), now: clock.now() });
    const before = await state();
    expect(refused(await post())).toEqual({ status: 401, code: 'STEP_UP_REQUIRED' });
    expect(await state()).toEqual(before);
    expect((await post({ 'x-step-up': await admin.stepUp(app.services.identity, clock.now()) })).status).toBe(200);
    expect(await state()).toEqual({ grant: { status: 'revoked' }, audit: { n: 1 } });
  });

  it('idempotent replays: the same Idempotency-Key without a step-up is still refused, and with one it is served', async () => {
    const token = await admin.token(clock.now());
    const idem = { 'idempotency-key': `replay-${uuidv7(START)}` };
    expect(refused(await send(token, 'proposeAdminStaffInvite', idem))).toEqual({ status: 401, code: 'STEP_UP_REQUIRED' });
    const su = await admin.stepUp(app.services.identity, clock.now());
    const first = await send(token, 'proposeAdminStaffInvite', { ...idem, 'x-step-up': su });
    expect(first.status).not.toBe(401);
    expect(refused(await send(token, 'proposeAdminStaffInvite', idem))).toEqual({ status: 401, code: 'STEP_UP_REQUIRED' });
  });

  it('a staff principal without a session id is refused as unauthenticated, never stepped up, and a member call passes through to its own refusal', async () => {
    const fresh = { isFresh: async () => true };
    const staffNoSid = makeRequest({ method: 'POST', path: '/x', principal: { kind: 'staff', partyId: uuidv7(), subject: uuidv7(), roles: ['admin'], sessionId: `staff:${uuidv7()}`, deviceId: 'admin-console' }, now: START });
    await expect(requireStaffStepUp(fresh, staffNoSid)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    const member = makeRequest({ method: 'POST', path: '/x', principal: { partyId: uuidv7(), roles: ['member'], sessionId: uuidv7(), deviceId: 'phone' }, now: START });
    await expect(requireStaffStepUp({ isFresh: async () => false }, member)).resolves.toBeUndefined();
    const calls: string[] = [];
    const handlers: Partial<Record<string, Handler>> = { op: async () => ({ status: 200, body: {} }) };
    withStaffStepUp(handlers, ['op', 'absent'], { isFresh: async (ctx) => (calls.push(ctx.key), false) });
    expect(handlers['absent']).toBeUndefined();
    const sid = uuidv7();
    const res = await handlers['op']!(makeRequest({ method: 'POST', path: '/x', principal: { kind: 'staff', partyId: uuidv7(), subject: uuidv7(), roles: ['admin'], sessionId: 'staff:not-the-sid', sid, deviceId: 'admin-console' }, now: START }));
    expect(res.status).toBe(401);
    expect(calls).toEqual([staffStepUpKey(sid)]); // keyed by the session id itself, whatever the principal's sessionId says
  });
});

describe('(d) a member and a staff step-up are not interchangeable', () => {
  it('a member step-up token is refused on a staff operation, and a staff step-up token is refused on a member money route', async () => {
    const s = app.services;
    const started = await s.otp.start({ phone: '+972501234567', locale: 'he' });
    const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
    await memberCase(verified.otpSessionToken!, new SimPasskeyDevice());
  });

  async function memberCase(otpSessionToken: string, device: SimPasskeyDevice) {
    const s = app.services;
    const r1 = await s.passkeys.register({ otpSessionToken, deviceId: 'iphone-1', deviceName: 'Noa' });
    const r2 = await s.passkeys.register({ otpSessionToken, deviceId: 'iphone-1', deviceName: 'Noa', response: await device.register(r1.options!) });
    const access = r2.tokens!.accessToken;
    const principal = await s.tokens.verifyAccess(access);
    const su = await s.stepUp.start(principal);
    const memberStepUp = (await s.stepUp.complete(principal, await device.authenticate(su.options))).stepUpToken;
    // The member token really is a fresh step-up for the member's own routes...
    const staffToken = await admin.token(clock.now());
    expect(refused(await send(staffToken, 'approveFlagFlip', { 'x-step-up': memberStepUp }))).toEqual({ status: 401, code: 'STEP_UP_REQUIRED' });
    // ...and a staff step-up on a member money route is the member's own STEP_UP_REQUIRED.
    const staffStepUp = await admin.stepUp(app.services.identity, clock.now());
    const body = JSON.stringify({ toPartyId: uuidv7(START), amount: { minor: '100', currency: 'ILS' } });
    const money = (stepUp: string) => dispatch(app, { method: 'POST', url: '/v1/transfers', headers: { authorization: `Bearer ${access}`, 'idempotency-key': `member-${uuidv7(START)}`, 'x-step-up': stepUp }, rawBody: body, now: clock.now() });
    expect(refused(await money(staffStepUp))).toEqual({ status: 401, code: 'STEP_UP_REQUIRED' });
    expect(code(await money(memberStepUp))).not.toBe('STEP_UP_REQUIRED'); // the control: the member's own token passes its own guard
    // a member token on a listed staff operation is refused as a member (403), not told to step up
    expect(refused(await dispatch(app, { method: 'POST', url: urlOf('approveFlagFlip'), headers: { authorization: `Bearer ${access}`, 'x-step-up': memberStepUp }, rawBody: '{}', now: clock.now() }))).toEqual({ status: 403, code: 'FORBIDDEN' });
  }
});

describe('(e) operations not on the list need no step-up', () => {
  it('GET /admin/customers, POST /admin/cases/{id}/assign and the other unlisted admin routes never answer STEP_UP_REQUIRED', async () => {
    const token = await admin.token(clock.now());
    for (const id of ['listAdminCustomers', 'assignAdminCase', 'listAdminTeam', 'listAdminFlags', 'listAdminAudit', 'listAdminQualificationEvidence', 'decideAdminCase', 'openAdminComplaint', 'verifyAdminAudit', 'listAdminBindings']) {
      expect(STAFF_STEP_UP_OPS).not.toContain(id);
      const r = await send(token, id);
      expect([id, code(r)]).not.toEqual([id, 'STEP_UP_REQUIRED']);
    }
    const list = await dispatch(app, { method: 'GET', url: '/v1/admin/customers?q=nobody', headers: { authorization: `Bearer ${token}` }, rawBody: '', now: clock.now() });
    expect(list.status).toBe(200);
  });
});

describe('(g) the test helper: stepUp() writes what the staff ceremony writes', () => {
  it('a token from staffFor(...).stepUp() is stored as a hash under staff:<current session id>, 5 minutes from its time', async () => {
    const who = await staffFor(db, 'dave', ROLES, { key, now: START, ttlSeconds: 3600 });
    const su = await who.stepUp(app.services.identity, START);
    const entry = await app.services.identity.findStepUp(staffStepUpKey(who.sessionId));
    expect(entry?.expiresAt).toBe(new Date(START.getTime() + 5 * 60_000).toISOString());
    expect(entry?.tokenHash).not.toContain(su);
    expect(await app.services.staffStepUpGuard.isFresh({ staffId: who.staffId, key: staffStepUpKey(who.sessionId) }, su, START)).toBe(true);
    // stepUpHeaders adds it for a staff bearer only, and leaves member and anonymous calls alone
    const withSu = await stepUpHeaders(app.services.identity, { authorization: `Bearer ${await who.token(START)}` }, START);
    expect(withSu['x-step-up']).toMatch(/^su_/);
    expect(await stepUpHeaders(app.services.identity, {}, START)).toEqual({});
    expect(await stepUpHeaders(app.services.identity, { authorization: 'Bearer not-a-jwt' }, START)).toEqual({ authorization: 'Bearer not-a-jwt' });
  });
});
