// T-1485 staff auth on the wire, over dispatch(app) on PGlite with the real migrations and the simulator passkey:
// TST-AUTH-009 (a) to (h), (k); TST-AUTH-006 (i). The console assertion is the only credential the public routes take.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { Secret, uuidv7 } from '@zuz/domain';
import { AuthSimulator, fixedClock, SimPasskeyDevice, type AdvanceableClock } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { PostgresIdentityRepository } from '../auth/pg-repository.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import { TOOLS } from '../mcp/tools/registry.ts';
import { ROUTES } from '../routes.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { CONSOLE_AUDIENCE } from './console-assertion.ts';
import { FOUNDING_INVITE_TTL_MS, inviteHash, newInviteCode } from './staff-invites.ts';
import { StaffRepository } from './staff-repository.ts';
import { STAFF_AUDIENCE, STAFF_ISSUER } from './staff-token.ts';
import { signedUp } from '../test-accounts.ts';

const START = '2026-12-14T09:00:00Z';
const PUBLIC_IP = '198.51.100.7';
const FORGED_IP = '198.51.100.99';
const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
const OPS = ['enrolStaff', 'signInStaff', 'getStaffSession', 'signOutStaff', 'stepUpStaff'];

let db: TestDatabase;
let app: App;
let clock: AdvanceableClock;
let repo: StaffRepository;
let privateKey: CryptoKey;
let otherKey: CryptoKey;

const at = (d: Date) => Math.floor(d.getTime() / 1000);
const jwt = (aud: string, o: { key?: CryptoKey; iat?: Date; exp?: Date; sub?: string; claims?: Record<string, unknown> } = {}) => {
  const iat = o.iat ?? clock.now();
  return new SignJWT({ roles: ['admin'], ...(o.claims ?? {}) }).setProtectedHeader({ alg: 'ES256', kid: 'admin-1' }).setIssuer(STAFF_ISSUER).setAudience(aud).setIssuedAt(at(iat)).setExpirationTime(at(o.exp ?? new Date(iat.getTime() + 60_000))).setSubject(o.sub ?? 'console').sign(o.key ?? privateKey);
};
const assertion = () => jwt(CONSOLE_AUDIENCE);
const call = async (method: string, url: string, body: unknown, headers: Record<string, string> = {}) =>
  dispatch(app, { method, url, headers, rawBody: body === undefined ? '' : JSON.stringify(body), now: clock.now() });
const asConsole = async (method: string, url: string, body?: unknown, headers: Record<string, string> = {}) =>
  call(method, url, body, { authorization: `Bearer ${await assertion()}`, ...headers });
const count = async (sql: string) => Number((await db.query<{ n: string }>(`select count(*) as n from ${sql}`)).rows[0]!.n);
const bodyOf = (r: { body?: unknown }) => r.body as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

async function account(): Promise<string> {
  const id = await repo.createAccount({ displayName: 'Dana Staff', email: `p-${uuidv7()}@zuz.example`, status: 'invited', createdVia: 'founding', now: clock.now() });
  await db.query(`insert into identity.staff_role (id, staff_id, role, granted_at, approval_id) values ($1, $2, 'admin', $3, null)`, [uuidv7(), id, START]);
  return id;
}
async function invite(staffId: string): Promise<string> {
  const code = newInviteCode();
  await repo.createInvite({ staffId, kind: 'founding', codeHash: inviteHash(code), issuedAt: clock.now(), expiresAt: new Date(clock.now().getTime() + FOUNDING_INVITE_TTL_MS) });
  return code;
}
/** Founding enrolment through the routes; the device is the staff member's passkey. */
async function enrolThroughRoutes() {
  const staffId = await account();
  const code = await invite(staffId);
  const device = new SimPasskeyDevice();
  const step1 = await asConsole('POST', '/v1/admin/auth/enrol', { code });
  const done = await asConsole('POST', '/v1/admin/auth/enrol', { code, response: await device.register(bodyOf(step1)['options']) });
  return { staffId, code, device, step1, done };
}
async function signIn(device: SimPasskeyDevice, attemptId = `attempt-${uuidv7()}`) {
  const opts = await asConsole('POST', '/v1/admin/auth/sign-in', { attemptId });
  return asConsole('POST', '/v1/admin/auth/sign-in', { attemptId, response: await device.authenticate(bodyOf(opts)['options']) });
}

beforeEach(async () => {
  db = await createTestDatabase();
  clock = fixedClock(START) as AdvanceableClock;
  repo = new StaffRepository(db, pii);
  const pair = await generateKeyPair('ES256');
  privateKey = pair.privateKey;
  otherKey = (await generateKeyPair('ES256')).privateKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'admin-1', alg: 'ES256', use: 'sig' };
  app = createApp({ db, registry: new SimulatorHost().registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', staffJwks: [jwk], staffAuth: new AuthSimulator(clock), pii, identity: new PostgresIdentityRepository(db, pii), clock: () => clock.now() });
}, 60_000);
afterEach(async () => {
  vi.restoreAllMocks();
  await db.close();
});

describe('the console assertion on enrol and sign-in (a), (d)', () => {
  it('without one, expired (61 s), with the staff audience, or signed by another key: 401, and no ceremony is saved', async () => {
    const code = newInviteCode();
    const stale = new Date(clock.now().getTime() - 61_000);
    const bad: (string | undefined)[] = [
      undefined,
      await jwt(CONSOLE_AUDIENCE, { iat: stale, exp: new Date(stale.getTime() + 60_000) }),
      await jwt(STAFF_AUDIENCE),
      await jwt(CONSOLE_AUDIENCE, { key: otherKey }),
      await jwt(CONSOLE_AUDIENCE, { exp: new Date(clock.now().getTime() + 120_000) }),
    ];
    for (const t of bad) {
      const h = t === undefined ? {} : { authorization: `Bearer ${t}` };
      expect((await call('POST', '/v1/admin/auth/enrol', { code }, h)).status).toBe(401);
      expect((await call('POST', '/v1/admin/auth/sign-in', { attemptId: 'attempt-0001' }, h)).status).toBe(401);
    }
    expect(await count('identity.passkey_ceremony')).toBe(0);
  });

  it('a console assertion on a data operation is 401, and a member access token on enrol is 401', async () => {
    expect((await asConsole('GET', '/v1/admin/customers?q=x')).status).toBe(401);
    expect((await asConsole('GET', '/v1/admin/flags')).status).toBe(401);
    const member = (await app.services.tokens.issue({ partyId: await signedUp(app.services.identity, uuidv7()), deviceId: 'phone-1', roles: ['member'] })).accessToken;
    expect((await call('POST', '/v1/admin/auth/enrol', { code: newInviteCode() }, { authorization: `Bearer ${member}` })).status).toBe(401);
    expect((await call('POST', '/v1/admin/auth/sign-in', { attemptId: 'attempt-0001' }, { authorization: `Bearer ${member}` })).status).toBe(401);
    expect((await call('POST', '/v1/admin/auth/enrol', { code: newInviteCode() }, { authorization: `Bearer ${await jwt(STAFF_AUDIENCE)}` })).status).toBe(401);
    expect(await count('identity.passkey_ceremony')).toBe(0);
  });
});

describe('a console that cannot prove itself is not a dead session (T-1624, TST-AUTH-009 a, b)', () => {
  const PUBLIC_ROUTES: readonly (readonly [string, string, unknown])[] = [
    ['POST', '/v1/admin/auth/enrol', { code: 'invite-code-0001' }],
    ['POST', '/v1/admin/auth/sign-in', { attemptId: 'attempt-0001' }],
    ['GET', '/v1/admin/auth/session', undefined],
    ['DELETE', '/v1/admin/auth/session', undefined],
  ];

  it('(a) an expired, wrong-key, wrong-audience and missing assertion each answer 401 CONSOLE_ASSERTION_INVALID with one identical body on all four public routes', async () => {
    const stale = new Date(clock.now().getTime() - 61_000);
    const bad: Record<string, string | undefined> = {
      missing: undefined,
      expired: await jwt(CONSOLE_AUDIENCE, { iat: stale, exp: new Date(stale.getTime() + 60_000) }),
      wrongKey: await jwt(CONSOLE_AUDIENCE, { key: otherKey }),
      wrongAudience: await jwt(STAFF_AUDIENCE),
    };
    const bodies = new Set<string>();
    for (const [method, url, body] of PUBLIC_ROUTES) {
      for (const [why, t] of Object.entries(bad)) {
        const r = await call(method, url, body, { 'x-staff-session': 'zss_whatever', ...(t === undefined ? {} : { authorization: `Bearer ${t}` }) });
        expect([why, method, url, r.status, bodyOf(r)['code']]).toEqual([why, method, url, 401, 'CONSOLE_ASSERTION_INVALID']);
        const { traceId: _traceId, ...rest } = bodyOf(r);
        bodies.add(JSON.stringify(rest));
      }
    }
    expect(bodies.size).toBe(1);
  });

  it('(b) a valid assertion with an unknown, revoked or idle session is 401 UNAUTHENTICATED; a bad assertion with a live secret is CONSOLE_ASSERTION_INVALID', async () => {
    const { device } = await enrolThroughRoutes();
    const live = bodyOf(await signIn(device))['sessionSecret'] as string;
    const ended = bodyOf(await signIn(device))['sessionSecret'] as string;
    expect((await asConsole('DELETE', '/v1/admin/auth/session', undefined, { 'x-staff-session': ended })).status).toBe(204);
    for (const secret of ['zss_unknown_secret', ended]) {
      const r = await asConsole('GET', '/v1/admin/auth/session', undefined, { 'x-staff-session': secret });
      expect([r.status, bodyOf(r)['code']]).toEqual([401, 'UNAUTHENTICATED']);
    }
    // a bad assertion never reveals whether the secret is live: the live and the dead secret answer the same body
    const wrong = await jwt(CONSOLE_AUDIENCE, { key: otherKey });
    for (const secret of [live, 'zss_unknown_secret']) {
      const r = await call('GET', '/v1/admin/auth/session', undefined, { authorization: `Bearer ${wrong}`, 'x-staff-session': secret });
      expect([r.status, bodyOf(r)['code']]).toEqual([401, 'CONSOLE_ASSERTION_INVALID']);
    }
    // the bad-assertion DELETE did not end the live session
    await call('DELETE', '/v1/admin/auth/session', undefined, { authorization: `Bearer ${wrong}`, 'x-staff-session': live });
    expect((await asConsole('GET', '/v1/admin/auth/session', undefined, { 'x-staff-session': live })).status).toBe(200);
    // idle: past the idle window with a valid assertion at the new time
    clock.advance(31 * 60_000);
    const idle = await asConsole('GET', '/v1/admin/auth/session', undefined, { 'x-staff-session': live });
    expect([idle.status, bodyOf(idle)['code']]).toEqual([401, 'UNAUTHENTICATED']);
  });
});

describe('enrol, sign-in and the session (b), (c), (e)', () => {
  it('a founding enrolment answers options, then a session secret and a StaffSession with roles [admin]', async () => {
    const { step1, done, staffId } = await enrolThroughRoutes();
    expect(step1.status).toBe(200);
    expect(bodyOf(step1)['options']).toBeDefined();
    expect(bodyOf(step1)['sessionSecret']).toBeUndefined();
    expect(done.status).toBe(200);
    expect(bodyOf(done)['sessionSecret']).toMatch(/^zss_/);
    expect(bodyOf(done)['session']).toMatchObject({ staffId, displayName: 'Dana Staff', roles: ['admin'] });
    expect(Object.keys(bodyOf(done)['session']).sort()).toEqual(['displayName', 'expiresAt', 'roles', 'sessionId', 'staffId']);
  });

  it('sign-in, GET the session with its secret, DELETE ends it, a second GET is 401, a second DELETE is 204', async () => {
    const { device, done } = await enrolThroughRoutes();
    const r = await signIn(device);
    expect(r.status).toBe(200);
    const secret = bodyOf(r)['sessionSecret'] as string;
    expect(secret).not.toBe(bodyOf(done)['sessionSecret']);
    const got = await asConsole('GET', '/v1/admin/auth/session', undefined, { 'x-staff-session': secret });
    expect(got.status).toBe(200);
    expect(got.body).toEqual(bodyOf(r)['session']);
    expect((await call('GET', '/v1/admin/auth/session', undefined, { 'x-staff-session': secret })).status).toBe(401); // no assertion
    expect((await asConsole('GET', '/v1/admin/auth/session')).status).toBe(401); // no secret
    expect((await asConsole('DELETE', '/v1/admin/auth/session', undefined, { 'x-staff-session': secret })).status).toBe(204);
    expect((await asConsole('GET', '/v1/admin/auth/session', undefined, { 'x-staff-session': secret })).status).toBe(401);
    expect((await asConsole('DELETE', '/v1/admin/auth/session', undefined, { 'x-staff-session': secret })).status).toBe(204);
    expect((await call('DELETE', '/v1/admin/auth/session', undefined, { 'x-staff-session': secret })).status).toBe(401); // the assertion is still needed
  });

  it('answers no e-mail, the secret only in the one answer, and logs nothing that holds a secret, code or token', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
    const staffId = await account();
    const code = await invite(staffId);
    const device = new SimPasskeyDevice();
    const token = await assertion();
    const step1 = await call('POST', '/v1/admin/auth/enrol', { code }, { authorization: `Bearer ${token}` });
    const done = await call('POST', '/v1/admin/auth/enrol', { code, response: await device.register(bodyOf(step1)['options']) }, { authorization: `Bearer ${token}` });
    const secret = bodyOf(done)['sessionSecret'] as string;
    const session = await call('GET', '/v1/admin/auth/session', undefined, { authorization: `Bearer ${token}`, 'x-staff-session': secret });
    const refused = await call('POST', '/v1/admin/auth/enrol', { code }, { authorization: `Bearer ${token}` });
    for (const r of [step1, done, session, refused]) expect(JSON.stringify(r.body)).not.toMatch(/@zuz\.example|"email"/);
    for (const r of [step1, session, refused]) expect(JSON.stringify(r.body)).not.toContain(secret);
    expect(JSON.stringify(refused.body)).not.toContain(code);
    const logged = spies.map((s) => JSON.stringify(s.mock.calls)).join('');
    for (const needle of [secret, code, token]) expect(logged).not.toContain(needle);
  });
});

describe('the rate limit and the forwarded address (f), (k)', () => {
  it('the 11th ceremony call from one address in a minute is 429 problem+json RATE_LIMITED', async () => {
    for (let i = 0; i < 10; i++) expect((await asConsole('POST', '/v1/admin/auth/sign-in', { attemptId: `attempt-${i}-xxxx` }, { 'x-forwarded-for': PUBLIC_IP })).status).toBe(200);
    const r = await asConsole('POST', '/v1/admin/auth/sign-in', { attemptId: 'attempt-11-xxxx' }, { 'x-forwarded-for': PUBLIC_IP });
    expect(r.status).toBe(429);
    expect(r.headers?.['content-type']).toBe('application/problem+json');
    expect(bodyOf(r)['code']).toBe('RATE_LIMITED');
    expect((await asConsole('POST', '/v1/admin/auth/sign-in', { attemptId: 'attempt-12-xxxx' }, { 'x-forwarded-for': FORGED_IP })).status).toBe(200); // another address
  });

  it('a forged X-Forwarded-For without an assertion is 401 and writes no bucket; with one, the forwarded address is the one counted', async () => {
    for (let i = 0; i < 12; i++) expect((await call('POST', '/v1/admin/auth/sign-in', { attemptId: `attempt-${i}-xxxx` }, { 'x-forwarded-for': FORGED_IP })).status).toBe(401);
    expect(await count('identity.auth_rate_bucket')).toBe(0);
    expect((await asConsole('POST', '/v1/admin/auth/sign-in', { attemptId: 'attempt-real-1' }, { 'x-forwarded-for': FORGED_IP })).status).toBe(200);
    expect(await count('identity.auth_rate_bucket')).toBe(1);
    const staffBucket = pii.index(FORGED_IP, 'identity.auth_rate_bucket.staff');
    const r = await db.query<{ hits: number }>(`select hits from identity.auth_rate_bucket where address_index = $1`, [Buffer.from(staffBucket)]);
    expect(r.rows.map((x) => Number(x.hits))).toEqual([1]);
  });
});

describe('the contract (g), (h)', () => {
  it('the five operations are in routes.ts, four public and stepUpStaff not, and the MCP tools wrap none of them', () => {
    const ops = Object.fromEntries(ROUTES.filter((r) => OPS.includes(r.operationId)).map((r) => [r.operationId, r]));
    expect(Object.keys(ops).sort()).toEqual([...OPS].sort());
    expect(ops['enrolStaff']).toMatchObject({ method: 'POST', path: '/admin/auth/enrol', public: true });
    expect(ops['signInStaff']).toMatchObject({ method: 'POST', path: '/admin/auth/sign-in', public: true });
    expect(ops['getStaffSession']).toMatchObject({ method: 'GET', path: '/admin/auth/session', public: true });
    expect(ops['signOutStaff']).toMatchObject({ method: 'DELETE', path: '/admin/auth/session', public: true });
    expect(ops['stepUpStaff']).toMatchObject({ method: 'POST', path: '/admin/auth/step-up' });
    expect(ops['stepUpStaff']!.public).toBeUndefined();
    expect(TOOLS.filter((t) => OPS.includes(t.operationId))).toEqual([]);
    expect(readFileSync(new URL('../../../../contracts/mcp-tools.md', import.meta.url), 'utf8')).not.toMatch(/StaffSession|\/admin\/auth|enrolStaff|signInStaff/);
  });

  it('an unknown body field is 422, as is an attemptId of 7 or 129 characters, a missing code, and a body that is not an object', async () => {
    const code = newInviteCode();
    // step-up is not public: its body is parsed only for a live staff session (T-1494 refuses any other staff token before the handler)
    const live = await enrolThroughRoutes();
    const liveToken = await jwt(STAFF_AUDIENCE, { sub: live.staffId, claims: { sid: bodyOf(await signIn(live.device))['session'].sessionId } });
    const cases: [string, unknown][] = [
      ['enrol', { code, extra: 1 }],
      ['enrol', {}],
      ['enrol', { code: 5 }],
      ['enrol', { code, response: 'x' }],
      ['sign-in', { attemptId: 'attempt-0001', extra: 1 }],
      ['sign-in', { attemptId: 'a'.repeat(7) }],
      ['sign-in', { attemptId: 'a'.repeat(129) }],
      ['sign-in', {}],
      ['sign-in', [1]],
      ['step-up', { extra: 1 }],
    ];
    for (const [op, body] of cases) {
      const r = op === 'step-up' ? await call('POST', '/v1/admin/auth/step-up', body, { authorization: `Bearer ${liveToken}` }) : await asConsole('POST', `/v1/admin/auth/${op}`, body);
      expect([op, r.status, bodyOf(r)['code']]).toEqual([op, 422, 'VALIDATION_FAILED']);
    }
    expect((await asConsole('POST', '/v1/admin/auth/sign-in', { attemptId: 'a'.repeat(8) })).status).toBe(200);
    expect((await asConsole('POST', '/v1/admin/auth/sign-in', { attemptId: 'a'.repeat(128) })).status).toBe(200);
  });
});

describe('step-up through the route (i)', () => {
  it('mints a token for a staff session, keyed staff:<sid>; refuses a member token, a token without sid and one for a dead session', async () => {
    const { device, staffId } = await enrolThroughRoutes();
    const r = await signIn(device);
    const sid = bodyOf(r)['session'].sessionId as string;
    const staffToken = await jwt(STAFF_AUDIENCE, { sub: staffId, claims: { sid } });
    const stepUp = (body: unknown, token: string) => call('POST', '/v1/admin/auth/step-up', body, { authorization: `Bearer ${token}` });
    const opts = await stepUp({}, staffToken);
    expect(opts.status).toBe(200);
    const done = await stepUp({ response: await device.authenticate(bodyOf(opts)['options']) }, staffToken);
    expect(done.status).toBe(200);
    expect(bodyOf(done)['stepUpToken']).toMatch(/^su_/);
    expect(await app.services.identity.findStepUp(`staff:${sid}`)).toBeDefined();
    expect(await count('identity.step_up_token')).toBe(1);

    const member = (await app.services.tokens.issue({ partyId: await signedUp(app.services.identity, uuidv7()), deviceId: 'phone-1', roles: ['member'] })).accessToken;
    expect((await stepUp({}, member)).status).toBe(403);
    expect((await call('POST', '/v1/admin/auth/step-up', {})).status).toBe(401);
    expect((await stepUp({}, await assertion())).status).toBe(401);
    const noSid = await stepUp({}, await jwt(STAFF_AUDIENCE, { sub: staffId }));
    expect([noSid.status, bodyOf(noSid)['code']]).toEqual([401, 'UNAUTHENTICATED']);
    const uuidSub = uuidv7();
    expect((await stepUp({}, await jwt(STAFF_AUDIENCE, { sub: uuidSub }))).status).toBe(401); // sub shaped like a session id, still no sid
    // A dead session: the token verifier refuses it before the handler, on start and on complete alike (T-1494).
    const deadToken = await jwt(STAFF_AUDIENCE, { sub: staffId, claims: { sid: uuidv7() } });
    expect((await stepUp({}, deadToken)).status).toBe(401);
    const liveOpts = await stepUp({}, staffToken);
    const dead = await stepUp({ response: await device.authenticate(bodyOf(liveOpts)['options']) }, deadToken);
    expect(dead.status).toBe(401);
    expect(await count('identity.step_up_token')).toBe(1); // still only the live session's
  });
});

describe('request edges and the off state', () => {
  it('a session secret over 256 characters is 401 on GET and DELETE', async () => {
    const long = `zss_${'a'.repeat(300)}`;
    expect((await asConsole('GET', '/v1/admin/auth/session', undefined, { 'x-staff-session': long })).status).toBe(401);
    expect((await asConsole('DELETE', '/v1/admin/auth/session', undefined, { 'x-staff-session': long })).status).toBe(401);
  });

  it('the five operations answer FEATURE_OFF without staffAuth, and without staffJwks', async () => {
    const jwk = { ...(await exportJWK((await generateKeyPair('ES256')).publicKey)), kid: 'admin-1', alg: 'ES256', use: 'sig' };
    const base = { db, registry: new SimulatorHost().registry, market: 'IL' as const, signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', pii, clock: () => clock.now() };
    for (const off of [createApp({ ...base, staffJwks: [jwk] }), createApp({ ...base, staffAuth: new AuthSimulator(clock) })]) {
      for (const [method, path] of [['POST', 'enrol'], ['POST', 'sign-in'], ['GET', 'session'], ['DELETE', 'session'], ['POST', 'step-up']] as const) {
        const r = await dispatch(off, { method, url: `/v1/admin/auth/${path}`, headers: { authorization: `Bearer ${await assertion()}` }, rawBody: method === 'POST' ? '{}' : '', now: clock.now() });
        // step-up is not public: with no staff token it is 401 before the handler; the four public ones reach the FEATURE_OFF fallback
        expect([path, r.status]).toEqual(path === 'step-up' ? [path, 401] : [path, 404]);
        if (path !== 'step-up') expect(bodyOf(r)['code']).toBe('FEATURE_OFF');
      }
    }
  });
});
