// Staff tokens (T-0906, ADR-013; T-1494, ADR-020 sections 1, 3, 5): only the console's key, the staff audience and a fresh token
// yield a staff principal, and only with a live session of an active account. Roles are read from identity.staff_role on every request
// and never from the token; `admin` is implied for nobody. TST-AUTH-009 (a) to (h), (j) lives in team-handlers.test.ts, (i) in
// staff-cutover.test.ts, TST-ADM-001 (l) here. PGlite with the real migrations; the verifier gets its own mutable clock.
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';
import { Secret, uuidv7 } from '@zuz/domain';
import { AuthSimulator, fixedClock, type AdvanceableClock, type Clock } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import { makeRequest } from '../test-http.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { staffFor, stepUpHeaders, type TestStaff } from '../test-staff.ts';
import { StaffRepository } from './staff-repository.ts';
import { STAFF_SESSION_ABSOLUTE_MS, STAFF_SESSION_IDLE_MS } from './staff-auth.ts';
import { staffStepUpKey } from './staff-step-up.ts';
import { looksLikeStaffToken, requireStaff, STAFF_AUDIENCE, STAFF_ISSUER, staffActor, staffBearerMiddleware, StaffTokenVerifier } from './staff-token.ts';

const START = new Date('2026-12-15T09:00:00Z');
const MIN = 60_000;
const at = (d: Date) => Math.floor(d.getTime() / 1000);
const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });

let db: TestDatabase;
let key: CryptoKey;
let jwk: JWK;
let repo: StaffRepository;
let now = START;
const clock: Clock = { now: () => now };
let verifier: StaffTokenVerifier;
let app: App;
let seq = 0;

const label = (p: string) => `${p}-${++seq}`;
const person = (roles: string[], l = label('p')): Promise<TestStaff> => staffFor(db, l, roles, { key, now: START });
/** A token for any sub and sid with any claims, signed with the console key at `iat`. */
const mint = (claims: { sub?: string | undefined; sid?: unknown; roles?: unknown }, iat = now, k = key) => {
  const jwt = new SignJWT({ ...(claims.roles === undefined ? {} : { roles: claims.roles }), ...(claims.sid === undefined ? {} : { sid: claims.sid }) })
    .setProtectedHeader({ alg: 'ES256', kid: 'admin-1' })
    .setIssuer(STAFF_ISSUER)
    .setAudience(STAFF_AUDIENCE)
    .setIssuedAt(at(iat))
    .setExpirationTime(at(iat) + 300);
  return (claims.sub === undefined ? jwt : jwt.setSubject(claims.sub)).sign(k);
};
const tokenOf = (s: TestStaff, claims: { roles?: unknown } = {}) => mint({ sub: s.staffId, sid: s.sessionId, ...claims });
const refusal = async (token: string) => verifier.verify(token).then(() => 'accepted', (e: { code: string; message: string }) => `${e.code}: ${e.message}`);
const lastSeen = async (s: TestStaff) => (await db.query<{ last_seen_at: Date }>('select last_seen_at from identity.staff_session where id = $1', [s.sessionId])).rows[0]!.last_seen_at;
const setSession = (s: TestStaff, col: 'last_seen_at' | 'expires_at', to: Date) => db.query(`update identity.staff_session set ${col} = $2 where id = $1`, [s.sessionId, to]);
const call = async (method: string, url: string, body?: unknown, token?: string) =>
  dispatch(app, { method, url, headers: await stepUpHeaders(app.services.identity, token ? { authorization: `Bearer ${token}` } : {}, START), rawBody: body === undefined ? '' : JSON.stringify(body), now: START });

beforeAll(async () => {
  db = await createTestDatabase();
  const pair = await generateKeyPair('ES256');
  key = pair.privateKey;
  jwk = { ...(await exportJWK(pair.publicKey)), kid: 'admin-1', alg: 'ES256', use: 'sig' };
  repo = new StaffRepository(db, pii);
  verifier = new StaffTokenVerifier({ jwks: [jwk], clock, repo });
  const appClock = fixedClock(START.toISOString()) as AdvanceableClock;
  app = createApp({ db, registry: new SimulatorHost().registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', staffJwks: [jwk], appEnv: 'test', staffAuth: new AuthSimulator(appClock), pii, clock: () => appClock.now() });
}, 60_000);
afterAll(async () => db.close());
beforeEach(() => {
  now = START;
});

describe('StaffTokenVerifier: the principal (a), (h)', () => {
  it('(a) a live session of an active account passes with exactly that account\'s live roles: no implied admin, partyId = subject = the staff id, sessionId = staff:<sid>', async () => {
    now = START;
    const fin = await person(['finance']);
    expect(await verifier.verify(await tokenOf(fin))).toEqual({ kind: 'staff', partyId: fin.staffId, subject: fin.staffId, roles: ['finance'], sessionId: `staff:${fin.sessionId}`, sid: fin.sessionId, deviceId: 'admin-console' });
    const two = await person(['support', 'ops']);
    expect((await verifier.verify(await tokenOf(two))).roles).toEqual(['ops', 'support']);
    const none = await person([]);
    expect((await verifier.verify(await tokenOf(none))).roles).toEqual([]);
  });

  it('(a) a grant or a revocation after sign-in is live on the next request: the token is not re-minted', async () => {
    now = START;
    const s = await person(['ops']);
    const token = await tokenOf(s);
    await repo.grantRole({ staffId: s.staffId, role: 'compliance', now: START, approvalId: uuidv7() });
    expect((await verifier.verify(token)).roles).toEqual(['compliance', 'ops']);
    await db.query(`update identity.staff_role set revoked_at = $2 where staff_id = $1 and role = 'ops'`, [s.staffId, START]);
    expect((await verifier.verify(token)).roles).toEqual(['compliance']);
  });

  it('(b) a roles claim that says admin gives no admin; the claim is ignored whatever it holds', async () => {
    now = START;
    const ops = await person(['ops']);
    for (const roles of [['admin'], ['admin', 'finance'], 'admin', null, [1, 2]]) {
      expect((await verifier.verify(await tokenOf(ops, { roles }))).roles, JSON.stringify(roles)).toEqual(['ops']);
    }
  });

  it('(h) the principal\'s sessionId is exactly staff:<sid>, the pinned step-up key', async () => {
    now = START;
    const s = await person(['admin']);
    const p = await verifier.verify(await tokenOf(s));
    expect(p.sessionId).toBe(`staff:${s.sessionId}`);
    expect(p.sessionId).toBe(staffStepUpKey(s.sessionId));
  });
});

describe('StaffTokenVerifier: refusals (c), (d), (e)', () => {
  it('(c) a signed-out, suspended, removed or re-enrolled session is refused on the next request though the token is within its 5 minutes', async () => {
    now = START;
    const reasons = ['sign_out', 'suspended', 'removed', 'reenrolment'] as const;
    for (const reason of reasons) {
      const s = await person(['ops']);
      const token = await tokenOf(s);
      expect(await refusal(token)).toBe('accepted');
      if (reason === 'sign_out') await repo.signOut(s.sessionId, START);
      else await repo.revokeSessions(s.staffId, reason, START);
      expect(await refusal(token), reason).toMatch(/^UNAUTHENTICATED/);
    }
  });

  it('(c) idle: 30 minutes since last_seen_at is refused, one second less is not (the injected clock, the token minted at that time)', async () => {
    const s = await person(['ops']);
    const base = new Date(START.getTime() + 60 * MIN);
    await setSession(s, 'last_seen_at', base);
    now = new Date(base.getTime() + STAFF_SESSION_IDLE_MS - 1000);
    expect(await refusal(await tokenOf(s))).toBe('accepted');
    await setSession(s, 'last_seen_at', base);
    now = new Date(base.getTime() + STAFF_SESSION_IDLE_MS);
    expect(await refusal(await tokenOf(s))).toMatch(/^UNAUTHENTICATED/);
    now = new Date(base.getTime() + STAFF_SESSION_IDLE_MS + 5 * MIN);
    expect(await refusal(await tokenOf(s))).toMatch(/^UNAUTHENTICATED/);
  });

  it('(c) expired: now >= expires_at is refused (8 hours after sign-in) while the session is not idle; one second earlier is not', async () => {
    const s = await person(['ops']);
    const end = new Date(START.getTime() + STAFF_SESSION_ABSOLUTE_MS);
    now = new Date(end.getTime() - 1000);
    await setSession(s, 'last_seen_at', new Date(end.getTime() - 5 * MIN));
    expect(await refusal(await tokenOf(s))).toBe('accepted');
    now = end;
    await setSession(s, 'last_seen_at', new Date(end.getTime() - 5 * MIN));
    expect(await refusal(await tokenOf(s))).toMatch(/^UNAUTHENTICATED/);
  });

  it('(d) the sid of another account\'s session, an unknown sid, and a missing or non-uuid sid or sub are refused', async () => {
    now = START;
    const [a, b] = [await person(['ops']), await person(['ops'])];
    expect(await refusal(await mint({ sub: a.staffId, sid: b.sessionId }))).toMatch(/^UNAUTHENTICATED/);
    expect(await refusal(await mint({ sub: b.staffId, sid: a.sessionId }))).toMatch(/^UNAUTHENTICATED/);
    expect(await refusal(await mint({ sub: a.staffId, sid: uuidv7() }))).toMatch(/^UNAUTHENTICATED/);
    for (const sid of [undefined, '', 'not-a-uuid', 5, [a.sessionId], `${a.sessionId}x`]) expect(await refusal(await mint({ sub: a.staffId, sid })), `sid ${JSON.stringify(sid)}`).toMatch(/^UNAUTHENTICATED/);
    for (const sub of [undefined, '', 'zvi', 'not-a-uuid', `${a.staffId}x`]) expect(await refusal(await mint({ sub, sid: a.sessionId })), `sub ${JSON.stringify(sub)}`).toMatch(/^UNAUTHENTICATED/);
    expect(await refusal(await tokenOf(a))).toBe('accepted');
  });

  it('(e) a suspended (or removed) account\'s live, unrevoked session is refused at once', async () => {
    now = START;
    for (const status of ['suspended', 'removed']) {
      const s = await person(['admin']);
      const token = await tokenOf(s);
      expect(await refusal(token)).toBe('accepted');
      await db.query('update identity.staff_account set status = $2 where id = $1', [s.staffId, status]);
      expect(await db.query('select 1 from identity.staff_session where id = $1 and revoked_at is null', [s.sessionId])).toMatchObject({ rowCount: 1 });
      expect(await refusal(token), status).toMatch(/^UNAUTHENTICATED/);
    }
  });

  it('every reason a staff token is refused is the same code and the same message: no oracle on revoked, idle, expired, foreign, suspended or forged', async () => {
    now = START;
    const [live, revoked, idle, expired, foreign, suspended] = [await person(['ops']), await person(['ops']), await person(['ops']), await person(['ops']), await person(['ops']), await person(['ops'])];
    await repo.signOut(revoked.sessionId, START);
    await setSession(idle, 'last_seen_at', new Date(START.getTime() - STAFF_SESSION_IDLE_MS));
    await setSession(expired, 'expires_at', START);
    await db.query(`update identity.staff_account set status = 'suspended' where id = $1`, [suspended.staffId]);
    const other = await generateKeyPair('ES256');
    const refused = [
      await tokenOf(revoked),
      await tokenOf(idle),
      await tokenOf(expired),
      await mint({ sub: live.staffId, sid: foreign.sessionId }),
      await tokenOf(suspended),
      await mint({ sub: live.staffId, sid: uuidv7() }),
      await mint({ sub: live.staffId }),
      await mint({ sub: 'zvi', sid: live.sessionId }),
      await mint({ sid: live.sessionId }),
      await mint({ sub: live.staffId, sid: live.sessionId }, new Date(START.getTime() - 6 * MIN)),
      await mint({ sub: live.staffId, sid: live.sessionId }, START, other.privateKey),
      'not.a.jwt',
    ];
    expect(new Set(await Promise.all(refused.map(refusal)))).toEqual(new Set(['UNAUTHENTICATED: Invalid or expired staff token']));
  });
});

describe('the last_seen_at rule (T-1508): a touch only when it is more than 60 seconds old', () => {
  it('moves last_seen_at at 61 seconds and not at 60, and never moves it for a refused request', async () => {
    const s = await person(['ops']);
    now = new Date(START.getTime() + 60_000);
    await verifier.verify(await tokenOf(s));
    expect((await lastSeen(s)).getTime()).toBe(START.getTime());
    now = new Date(START.getTime() + 61_000);
    await verifier.verify(await tokenOf(s));
    expect((await lastSeen(s)).getTime()).toBe(now.getTime());
    const gone = await person(['ops']);
    await repo.signOut(gone.sessionId, START);
    await expect(verifier.verify(await tokenOf(gone))).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    expect((await lastSeen(gone)).getTime()).toBe(START.getTime());
  });
});

describe('the middleware and requireStaff', () => {
  it('the middleware only intercepts bearers that claim the staff audience, and 401s when staff access is off', async () => {
    now = START;
    const s = await person(['ops']);
    const staff = await tokenOf(s);
    const memberLike = await new SignJWT({}).setProtectedHeader({ alg: 'ES256', kid: 'admin-1' }).setIssuer(STAFF_ISSUER).setAudience('https://api.zuz.example').setSubject(s.staffId).setIssuedAt(at(now)).setExpirationTime(at(now) + 300).sign(key);
    expect(looksLikeStaffToken(staff)).toBe(true);
    expect(looksLikeStaffToken(memberLike)).toBe(false);
    expect(looksLikeStaffToken('garbage')).toBe(false);
    const on = staffBearerMiddleware(verifier);
    expect((await on(makeRequest({ method: 'GET', path: '/admin/flags', headers: { authorization: `Bearer ${staff}` } }))).principal).toMatchObject({ kind: 'staff', partyId: s.staffId });
    expect((await on(makeRequest({ method: 'GET', path: '/me/capabilities', headers: { authorization: `Bearer ${memberLike}` } }))).principal).toBeUndefined();
    await expect(on(makeRequest({ method: 'GET', path: '/admin/flags', headers: { authorization: `Bearer ${await mint({ sub: s.staffId })}` } }))).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    await expect(staffBearerMiddleware(undefined)(makeRequest({ method: 'GET', path: '/admin/flags', headers: { authorization: `Bearer ${staff}` } }))).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    expect(() => new StaffTokenVerifier({ jwks: [], clock, repo })).toThrow(/empty/);
  });

  it('requireStaff refuses members and agents even with an admin role, and checks staff roles', () => {
    const member = makeRequest({ method: 'GET', path: '/admin/flags', principal: { partyId: 'p1', roles: ['admin'], sessionId: 's', deviceId: 'd' } });
    expect(() => requireStaff(member)).toThrow(/staff session/);
    const staff = makeRequest({ method: 'GET', path: '/admin/flags', principal: { kind: 'staff', partyId: 'p', subject: 'p', roles: ['finance', 'ops'], sessionId: 's', deviceId: 'admin-console' } });
    expect(requireStaff(staff, 'ops').subject).toBe('p');
    expect(() => requireStaff(staff, 'admin')).toThrow(/Needs one of/);
    expect(() => requireStaff(makeRequest({ method: 'GET', path: '/admin/flags' }))).toThrow(/sign-in/);
  });

  it('staffActor answers the first role among admin, finance, compliance, ops, support, and refuses a principal with none', () => {
    const p = (roles: string[]) => ({ kind: 'staff' as const, partyId: 'p', subject: 'p', roles, sessionId: 's', deviceId: 'admin-console' });
    expect(staffActor(p(['support', 'ops', 'compliance', 'finance', 'admin']))).toEqual({ partyId: 'p', role: 'admin' });
    expect(staffActor(p(['support', 'ops', 'compliance', 'finance']))).toEqual({ partyId: 'p', role: 'finance' });
    expect(staffActor(p(['support', 'ops', 'compliance'])).role).toBe('compliance');
    expect(staffActor(p(['support', 'ops'])).role).toBe('ops');
    expect(staffActor(p(['support'])).role).toBe('support');
    expect(() => staffActor(p([]))).toThrow(/staff role/);
    expect(() => staffActor(p(['bogus']))).toThrow(/staff role/);
  });
});

describe('over the wire: the roles gate (b), (f), the staff id in approvals (g) and audit (l), step-up (h)', () => {
  const flip = (to: boolean, token: string, k = 'esim.airalo') => call('POST', `/v1/admin/flags/${k}/flips`, { to, reason: 'T-1494 test' }, token);

  it('(b) a token whose roles claim says admin, for an account without the grant, is 403 on an admin-gated operation; the same account\'s own claim of nothing changes nothing', async () => {
    const ops = await person(['ops']);
    const forged = await flip(true, await tokenOf(ops, { roles: ['admin'] }));
    expect([forged.status, (forged.body as { code: string }).code]).toEqual([403, 'FORBIDDEN']);
    expect((await call('GET', '/v1/admin/bindings', undefined, await tokenOf(ops, { roles: ['admin'] }))).status).toBe(200); // staff-only routes stay open to any live staff
  });

  it('(f) requireStaff(req, admin) answers 403 to a finance-only staff member and 201 to an admin', async () => {
    const [fin, admin] = [await person(['finance']), await person(['admin'])];
    expect((await flip(true, await tokenOf(fin), 'esim.holafly')).status).toBe(403);
    expect((await flip(true, await tokenOf(admin), 'esim.holafly')).status).toBe(201);
  });

  it('(g) and (l) approval rows and audit rows written by staff actions carry the staff id; the audit chain verifies', async () => {
    const [a, b] = [await person(['admin']), await person(['admin'])];
    const proposed = await flip(true, await tokenOf(a));
    expect(proposed.status).toBe(201);
    const id = (proposed.body as { id: string }).id;
    const decided = await call('POST', `/v1/admin/flag-flips/${id}/approve`, undefined, await tokenOf(b));
    expect(decided.status).toBe(200);
    expect((await db.query<{ requested_by: string }>('select requested_by from ops.approval_request where id = $1', [id])).rows[0]!.requested_by).toBe(a.staffId);
    expect((await db.query<{ decided_by: string; role: string }>('select decided_by, role from ops.approval_decision where request_id = $1', [id])).rows.map((r) => [r.decided_by, r.role]).sort()).toEqual([[a.staffId, 'admin'], [b.staffId, 'admin']].sort());
    const entries = (await call('GET', '/v1/admin/audit?subject=esim.airalo', undefined, await tokenOf(a))).body as { items: { action: string; actorId: string; actorRole: string }[] };
    expect(entries.items.map((e) => [e.action, e.actorId])).toContainEqual(['flag.flip', b.staffId]);
    expect((await call('POST', '/v1/admin/audit/verify', undefined, await tokenOf(a))).body).toMatchObject({ ok: true });
    expect(await app.services.audit.verify()).toMatchObject({ ok: true });
  });

  it('(h) a step-up minted through /admin/auth/step-up is fresh for that session\'s principal and for no other session of the account', async () => {
    const s = await person(['admin']);
    const token = await tokenOf(s);
    const stepUp = (body: unknown) => call('POST', '/v1/admin/auth/step-up', body, token);
    const opts = await stepUp({});
    expect(opts.status).toBe(200);
    const done = await stepUp({ response: await s.device.authenticate((opts.body as { options: never }).options) });
    expect(done.status).toBe(200);
    const stepUpToken = (done.body as { stepUpToken: string }).stepUpToken;
    const principal = await verifier.verify(token);
    const svc = app.services.staffAuthServices!.stepUp;
    expect(await svc.isFresh({ staffId: s.staffId, key: principal.sessionId }, stepUpToken, START)).toBe(true);
    expect(await svc.isFresh({ staffId: s.staffId, key: staffStepUpKey(uuidv7()) }, stepUpToken, START)).toBe(false);
  });
});

// T-1628 (e): the header says what the subject is (a staff id of the passkey session), not an identity provider's.
describe('(T-1628 e) staff-token.ts names no identity provider subject', () => {
  it('the source has no "Identity Center" and no "OIDC"', () => {
    const src = readFileSync(new URL('./staff-token.ts', import.meta.url), 'utf8');
    expect(src).not.toMatch(/Identity Center/i);
    expect(src).not.toMatch(/OIDC/);
  });
});
