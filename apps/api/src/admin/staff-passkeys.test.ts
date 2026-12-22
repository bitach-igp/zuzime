// T-1501 "My passkeys": TST-AUTH-009 (a) to (e), TST-AUTH-006 (f), TST-ADM-001 (g), over dispatch(app) on PGlite with the real migrations,
// real staff sessions, the simulator passkey and the injected clock.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { Secret, uuidv7 } from '@zuz/domain';
import { AuthSimulator, fixedClock, SimPasskeyDevice, type AdvanceableClock } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { AuditService } from '../audit/service.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import { TOOLS } from '../mcp/tools/registry.ts';
import { ROUTES } from '../routes.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { staffFor, type TestStaff } from '../test-staff.ts';
import { CONSOLE_AUDIENCE } from './console-assertion.ts';
import { credentialIdHint, parseNickname, StaffPasskeyService } from './staff-passkeys.ts';
import { StaffRepository } from './staff-repository.ts';
import { STAFF_STEP_UP_OPS } from './staff-step-up-ops.ts';
import { staffStepUpKey } from './staff-step-up.ts';
import { STAFF_ISSUER } from './staff-token.ts';
import { signedUp } from '../test-accounts.ts';

const START = new Date('2026-12-15T09:00:00Z');
const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
const YAML = readFileSync(new URL('../../../../contracts/openapi.yaml', import.meta.url), 'utf8');
const OPS = ['listStaffPasskeys', 'addStaffPasskey', 'removeStaffPasskey'];

let db: TestDatabase;
let app: App;
let clock: AdvanceableClock;
let key: CryptoKey;
let seq = 0;

type Body = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const bodyOf = (r: { body?: unknown }): Body => r.body as Body;
const who = (label: string, roles: string[] = ['support']): Promise<TestStaff> => staffFor(db, `${label}-${++seq}`, roles, { key, now: clock.now(), ttlSeconds: 3600 });
const call = async (staff: TestStaff, method: string, url: string, body?: unknown, headers: Record<string, string> = {}) =>
  dispatch(app, { method, url: `/v1${url}`, headers: { authorization: `Bearer ${await staff.token(clock.now())}`, ...headers }, rawBody: body === undefined ? '' : JSON.stringify(body), now: clock.now() });
/** A call with a fresh step-up minted for the staff member's CURRENT session. */
const withStepUp = async (staff: TestStaff, method: string, url: string, body?: unknown) => call(staff, method, url, body, { 'x-step-up': await staff.stepUp(app.services.identity, clock.now()) });
const list = async (staff: TestStaff) => bodyOf(await call(staff, 'GET', '/admin/auth/passkeys'))['items'] as Body[];
const live = async (staffId: string) => Number((await db.query<{ n: string }>(`select count(*) as n from identity.staff_passkey where staff_id = $1 and revoked_at is null`, [staffId])).rows[0]!.n);
const auditRows = async (action: string, staffId: string) => (await db.query<{ actor_id: string; subject: string; payload: Body }>(`select actor_id, subject, payload from audit.entry where action = $1 and subject = $2 order by seq`, [action, staffId])).rows;

/** Adds a passkey through the two steps; the device is the new authenticator. */
async function addPasskey(staff: TestStaff, nickname?: string, device = new SimPasskeyDevice()) {
  const start = await withStepUp(staff, 'POST', '/admin/auth/passkeys', {});
  const done = await withStepUp(staff, 'POST', '/admin/auth/passkeys', { ...(nickname ? { nickname } : {}), response: await device.register(bodyOf(start)['options']) });
  return { device, start, done };
}

const console_ = async () => new SignJWT({ roles: ['admin'] }).setProtectedHeader({ alg: 'ES256', kid: 'admin-1' }).setIssuer(STAFF_ISSUER).setAudience(CONSOLE_AUDIENCE).setIssuedAt(Math.floor(clock.now().getTime() / 1000)).setExpirationTime(Math.floor(clock.now().getTime() / 1000) + 60).setSubject('console').sign(key);
/** The sign-in a browser does with this authenticator; the answer is the API's. */
async function signInWith(device: SimPasskeyDevice) {
  const attemptId = `attempt-${uuidv7()}`;
  const headers = { authorization: `Bearer ${await console_()}` };
  const opts = await dispatch(app, { method: 'POST', url: '/v1/admin/auth/sign-in', headers, rawBody: JSON.stringify({ attemptId }), now: clock.now() });
  return dispatch(app, { method: 'POST', url: '/v1/admin/auth/sign-in', headers, rawBody: JSON.stringify({ attemptId, response: await device.authenticate(bodyOf(opts)['options']) }), now: clock.now() });
}

beforeAll(async () => {
  db = await createTestDatabase();
  clock = fixedClock(START.toISOString()) as AdvanceableClock;
  const pair = await generateKeyPair('ES256');
  key = pair.privateKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'admin-1', alg: 'ES256', use: 'sig' };
  app = createApp({ db, registry: new SimulatorHost().registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', staffJwks: [jwk], staffAuth: new AuthSimulator(clock), pii, clock: () => clock.now() });
}, 60_000);
afterAll(async () => db.close());

describe('(a) adding a passkey needs a fresh step-up, and the new passkey then signs in', () => {
  it('without a step-up, on both steps, is 401 STEP_UP_REQUIRED and saves no ceremony; with one the new passkey signs in as the same account', async () => {
    const ada = await who('ada');
    for (const body of [{}, { response: { credentialId: 'x' } }]) {
      const r = await call(ada, 'POST', '/admin/auth/passkeys', body);
      expect([r.status, bodyOf(r)['code']]).toEqual([401, 'STEP_UP_REQUIRED']);
    }
    expect((await db.query(`select 1 from identity.passkey_ceremony where kind = 'staff_registration' and session_id = $1`, [staffStepUpKey(ada.sessionId)])).rowCount).toBe(0);
    expect(await live(ada.staffId)).toBe(1);

    const { device, start, done } = await addPasskey(ada, 'Backup key');
    expect(start.status).toBe(200);
    expect(done.status).toBe(200);
    expect(bodyOf(done)['passkey']).toMatchObject({ credentialIdHint: credentialIdHint(device.credentialId), nickname: 'Backup key' });
    expect(await live(ada.staffId)).toBe(2);
    const signed = await signInWith(device);
    expect(signed.status).toBe(200);
    expect(bodyOf(signed)['session']).toMatchObject({ staffId: ada.staffId });
  });

  it('the ceremony is this session\'s: saved under staff:<sid>, one use, and 60 seconds', async () => {
    const bea = await who('bea');
    const device = new SimPasskeyDevice();
    const start = await withStepUp(bea, 'POST', '/admin/auth/passkeys', {});
    const row = await db.query<{ session_id: string; party_id: string }>(`select session_id, party_id from identity.passkey_ceremony where kind = 'staff_registration' and session_id = $1`, [staffStepUpKey(bea.sessionId)]);
    expect(row.rows).toEqual([{ session_id: `staff:${bea.sessionId}`, party_id: bea.staffId }]);
    const response = await device.register(bodyOf(start)['options']);
    expect((await withStepUp(bea, 'POST', '/admin/auth/passkeys', { response })).status).toBe(200);
    // the ceremony was consumed: the same response again is refused
    expect((await withStepUp(bea, 'POST', '/admin/auth/passkeys', { response })).status).toBe(401);
    // no ceremony at all
    expect((await withStepUp(bea, 'POST', '/admin/auth/passkeys', { response: await new SimPasskeyDevice().register(bodyOf(start)['options']) })).status).toBe(401);
    // too old: 61 seconds
    const cara = await who('cara');
    const s2 = await withStepUp(cara, 'POST', '/admin/auth/passkeys', {});
    const late = await new SimPasskeyDevice().register(bodyOf(s2)['options']);
    clock.advance(61_000);
    expect((await withStepUp(cara, 'POST', '/admin/auth/passkeys', { response: late })).status).toBe(401);
    expect(await live(cara.staffId)).toBe(1);
  });

  it('options started in one session cannot be finished in another session of the same account', async () => {
    const dee = await who('dee');
    const started = await withStepUp(dee, 'POST', '/admin/auth/passkeys', {});
    const device = new SimPasskeyDevice();
    const response = await device.register(bodyOf(started)['options']);
    await dee.signIn(clock.now()); // a second session: its own key
    const r = await withStepUp(dee, 'POST', '/admin/auth/passkeys', { response });
    expect(r.status).toBe(401);
    expect(await live(dee.staffId)).toBe(1);
  });

  it('nickname: trimmed and stored; 61 characters, a control character, a blank, a non-string and an unknown field are 422 and add nothing', async () => {
    const eve = await who('eve');
    const ok = await addPasskey(eve, '  <b>Work</b> key  ');
    expect(bodyOf(ok.done)['passkey']['nickname']).toBe('<b>Work</b> key'); // stored as given, shown as text by the console
    for (const bad of ['n'.repeat(61), 'a\u0000b', 'a\nb', '   ', 5]) {
      const r = await withStepUp(eve, 'POST', '/admin/auth/passkeys', { nickname: bad, response: await new SimPasskeyDevice().register(bodyOf(ok.start)['options']) });
      expect([bad, r.status]).toEqual([bad, 422]);
    }
    expect((await withStepUp(eve, 'POST', '/admin/auth/passkeys', { surprise: 1 })).status).toBe(422);
    expect(await live(eve.staffId)).toBe(2);
    expect(parseNickname('n'.repeat(60))).toHaveLength(60);
    expect(parseNickname(undefined)).toBeUndefined();
  });
});

describe('(b) a credential already on the account is excluded', () => {
  it('the options list the live passkeys in excludeCredentials; registering one of them again is refused and adds nothing', async () => {
    const fay = await who('fay');
    const second = await addPasskey(fay);
    const start = await withStepUp(fay, 'POST', '/admin/auth/passkeys', {});
    const ids = (bodyOf(start)['options']['excludeCredentials'] as { id: string; type: string }[]).map((c) => c.id).sort();
    expect(ids).toEqual([fay.device.credentialId, second.device.credentialId].sort());
    expect(bodyOf(start)['options']['excludeCredentials'][0]).toMatchObject({ type: 'public-key' });
    // the same authenticator again: the account already has it
    const again = await withStepUp(fay, 'POST', '/admin/auth/passkeys', { response: await second.device.register(bodyOf(start)['options']) });
    expect([again.status, bodyOf(again)['code']]).toEqual([409, 'IDEMPOTENCY_CONFLICT']);
    expect(await live(fay.staffId)).toBe(2);
    expect(await auditRows('zuz_staff.passkey_added', fay.staffId)).toHaveLength(1);
  });

  it('a revoked passkey is no longer excluded, but its id stays taken: a second registration of it is refused, not a 500', async () => {
    const gil = await who('gil');
    const extra = await addPasskey(gil);
    expect((await withStepUp(gil, 'DELETE', `/admin/auth/passkeys/${credentialIdHint(extra.device.credentialId)}`)).status).toBe(204);
    const start = await withStepUp(gil, 'POST', '/admin/auth/passkeys', {});
    expect((bodyOf(start)['options']['excludeCredentials'] as { id: string }[]).map((c) => c.id)).toEqual([gil.device.credentialId]);
    const r = await withStepUp(gil, 'POST', '/admin/auth/passkeys', { response: await extra.device.register(bodyOf(start)['options']) });
    expect(r.status).toBe(409);
  });

  it("another account's credential id is refused the same way, and tells nothing about whose it is", async () => {
    const hal = await who('hal');
    const ivy = await who('ivy');
    const start = await withStepUp(hal, 'POST', '/admin/auth/passkeys', {});
    const r = await withStepUp(hal, 'POST', '/admin/auth/passkeys', { response: await ivy.device.register(bodyOf(start)['options']) });
    expect([r.status, bodyOf(r)['detail']]).toEqual([409, 'That passkey is already on your account']);
    expect(await live(hal.staffId)).toBe(1);
    expect(await live(ivy.staffId)).toBe(1);
  });
});

describe('(c) removing a passkey', () => {
  it('the last live passkey is 409 and stays; with a second one added, the first can go', async () => {
    const jo = await who('jo');
    const hint = credentialIdHint(jo.device.credentialId);
    const r = await withStepUp(jo, 'DELETE', `/admin/auth/passkeys/${hint}`);
    expect([r.status, bodyOf(r)['code'], bodyOf(r)['detail']]).toEqual([409, 'IDEMPOTENCY_CONFLICT', 'Add another passkey before removing this one']);
    expect(await live(jo.staffId)).toBe(1);
    await addPasskey(jo);
    expect((await withStepUp(jo, 'DELETE', `/admin/auth/passkeys/${hint}`)).status).toBe(204);
    expect(await live(jo.staffId)).toBe(1);
    // and that one is now the last
    const rest = (await list(jo))[0]!['credentialIdHint'];
    expect((await withStepUp(jo, 'DELETE', `/admin/auth/passkeys/${rest}`)).status).toBe(409);
  });

  it("another account's passkey is 404 (even one whose hint matches), an unknown or revoked hint is 404, and nothing is revoked", async () => {
    const kim = await who('kim');
    const lou = await who('lou');
    await addPasskey(kim);
    const theirs = credentialIdHint(lou.device.credentialId);
    for (const hint of [theirs, 'zzzzzz', 'abc', lou.device.credentialId]) {
      const r = await withStepUp(kim, 'DELETE', `/admin/auth/passkeys/${encodeURIComponent(hint)}`);
      expect([hint, r.status, bodyOf(r)['code']]).toEqual([hint, 404, 'NOT_FOUND']);
    }
    expect(await live(lou.staffId)).toBe(1);
    expect(await live(kim.staffId)).toBe(2);
  });

  it('a second passkey can be removed with reason self, and it no longer signs in; the other still does', async () => {
    const mo = await who('mo');
    const extra = await addPasskey(mo);
    expect((await signInWith(extra.device)).status).toBe(200);
    const hint = credentialIdHint(extra.device.credentialId);
    expect((await withStepUp(mo, 'DELETE', `/admin/auth/passkeys/${hint}`)).status).toBe(204);
    const row = await db.query<{ revoked_reason: string }>(`select revoked_reason from identity.staff_passkey where credential_id = $1`, [extra.device.credentialId]);
    expect(row.rows).toEqual([{ revoked_reason: 'self' }]);
    expect((await signInWith(extra.device)).status).toBe(401);
    expect((await signInWith(mo.device)).status).toBe(200);
    expect((await withStepUp(mo, 'DELETE', `/admin/auth/passkeys/${hint}`)).status).toBe(404); // already gone
  });

  it('two removals at once on a two-passkey account leave exactly one: one 204, one 409', async () => {
    const ned = await who('ned');
    const extra = await addPasskey(ned);
    const su = await ned.stepUp(app.services.identity, clock.now()); // one token: the store keeps one per session, so parallel mints would replace each other
    const both = await Promise.all([ned.device.credentialId, extra.device.credentialId].map(async (id) => call(ned, 'DELETE', `/admin/auth/passkeys/${credentialIdHint(id)}`, undefined, { 'x-step-up': su })));
    expect(both.map((r) => r.status).sort()).toEqual([204, 409]);
    expect(await live(ned.staffId)).toBe(1);
  });

  it('two live passkeys of one account that share their last 6 characters: removing by that hint is 409 with its own reason, and revokes neither', async () => {
    const pam = await who('pam');
    const hint = credentialIdHint(pam.device.credentialId);
    await db.query(`insert into identity.staff_passkey (credential_id, staff_id, public_key, counter, created_at) values ($1, $2, $3, 0, $4)`, [`collide-${uuidv7()}${hint}`.slice(-40), pam.staffId, Buffer.from('k'), clock.now()]);
    expect(await live(pam.staffId)).toBe(2);
    const r = await withStepUp(pam, 'DELETE', `/admin/auth/passkeys/${hint}`);
    expect([r.status, bodyOf(r)['code'], bodyOf(r)['reason']]).toEqual([409, 'IDEMPOTENCY_CONFLICT', 'ambiguous_hint']);
    expect(bodyOf(r)['detail']).not.toBe('Add another passkey before removing this one'); // the last-passkey 409 has no reason and other words
    expect(await live(pam.staffId)).toBe(2);
    expect(await auditRows('zuz_staff.passkey_revoked', pam.staffId)).toHaveLength(0);
  });

  it('the last-passkey 409 carries no ambiguity reason (the console tells them apart by it)', async () => {
    const quo = await who('quo');
    const r = await withStepUp(quo, 'DELETE', `/admin/auth/passkeys/${credentialIdHint(quo.device.credentialId)}`);
    expect([r.status, bodyOf(r)['reason']]).toEqual([409, undefined]);
  });

  it('without a step-up the removal is 401 STEP_UP_REQUIRED and revokes nothing', async () => {
    const oz = await who('oz');
    await addPasskey(oz);
    const r = await call(oz, 'DELETE', `/admin/auth/passkeys/${credentialIdHint(oz.device.credentialId)}`);
    expect([r.status, bodyOf(r)['code']]).toEqual([401, 'STEP_UP_REQUIRED']);
    expect(await live(oz.staffId)).toBe(2);
  });
});

describe('(d) the list is the caller\'s own, with no full credential id', () => {
  it('shows hint, nickname, createdAt and lastUsedAt of this account only', async () => {
    const pat = await who('pat');
    const quin = await who('quin');
    clock.advance(1000); // the list is oldest first; a tie on the second would fall back to the credential id
    const added = await addPasskey(pat, 'Spare');
    await addPasskey(quin, 'Quin only');
    expect((await signInWith(added.device)).status).toBe(200); // moves last_used_at
    const r = await call(pat, 'GET', '/admin/auth/passkeys');
    expect(r.status).toBe(200);
    const items = bodyOf(r)['items'] as Body[];
    expect(items.map((i) => i['credentialIdHint'])).toEqual([credentialIdHint(pat.device.credentialId), credentialIdHint(added.device.credentialId)]);
    expect(items[1]).toMatchObject({ nickname: 'Spare', lastUsedAt: clock.now().toISOString() });
    expect(items[0]).not.toHaveProperty('lastUsedAt');
    for (const i of items) expect(Object.keys(i).every((k) => ['credentialIdHint', 'nickname', 'createdAt', 'lastUsedAt'].includes(k))).toBe(true);
    const text = JSON.stringify(r.body);
    for (const id of [pat.device.credentialId, added.device.credentialId, quin.device.credentialId]) expect(text).not.toContain(id);
    expect(text).not.toContain('Quin only');
    expect(text).not.toMatch(/publicKey|public_key|counter/);
  });

  it('a revoked passkey leaves the list, and a member or anonymous caller gets no list', async () => {
    const rae = await who('rae');
    const extra = await addPasskey(rae);
    await withStepUp(rae, 'DELETE', `/admin/auth/passkeys/${credentialIdHint(extra.device.credentialId)}`);
    expect(await list(rae)).toHaveLength(1);
    const member = (await app.services.tokens.issue({ partyId: await signedUp(app.services.identity, uuidv7()), deviceId: 'phone-1', roles: ['member'] })).accessToken;
    for (const [method, url] of [['GET', '/v1/admin/auth/passkeys'], ['POST', '/v1/admin/auth/passkeys'], ['DELETE', '/v1/admin/auth/passkeys/abcdef']] as const) {
      expect((await dispatch(app, { method, url, headers: { authorization: `Bearer ${member}` }, rawBody: '', now: clock.now() })).status).toBe(403);
      expect((await dispatch(app, { method, url, headers: {}, rawBody: '', now: clock.now() })).status).toBe(401);
    }
  });
});

describe('(e) the contract', () => {
  it('routes.ts and openapi.yaml agree on the three operations; the two writes are step-up operations; the MCP gateway lists none', () => {
    const inYaml: Record<string, string> = {};
    let path = '';
    let method = '';
    for (const line of YAML.split('\n')) {
      path = /^ {2}(\/\S+):$/.exec(line)?.[1] ?? path;
      method = /^ {4}(get|post|patch|delete|put):$/.exec(line)?.[1] ?? method;
      const id = /^ {6}operationId: (\w+)$/.exec(line)?.[1];
      if (id && OPS.includes(id)) inYaml[id] = `${method.toUpperCase()} ${path}`;
    }
    const inRoutes = Object.fromEntries(ROUTES.filter((r) => OPS.includes(r.operationId)).map((r) => [r.operationId, `${r.method} ${r.path}`]));
    expect(inYaml).toEqual({ listStaffPasskeys: 'GET /admin/auth/passkeys', addStaffPasskey: 'POST /admin/auth/passkeys', removeStaffPasskey: 'DELETE /admin/auth/passkeys/{credentialId}' });
    expect(inRoutes).toEqual(inYaml);
    expect(ROUTES.filter((r) => OPS.includes(r.operationId) && r.public)).toEqual([]);
    expect(STAFF_STEP_UP_OPS).toEqual(expect.arrayContaining(['addStaffPasskey', 'removeStaffPasskey']));
    expect(STAFF_STEP_UP_OPS).not.toContain('listStaffPasskeys');
    expect(TOOLS.filter((t) => OPS.includes(t.operationId))).toEqual([]);
    expect(readFileSync(new URL('../../../../contracts/mcp-tools.md', import.meta.url), 'utf8')).not.toMatch(/StaffPasskey|\/admin\/auth\/passkeys/);
  });
});

describe('(f) the step-up must be this session\'s own', () => {
  it('a step-up token from another session of the same account is refused on both writes; the session\'s own is accepted', async () => {
    const sam = await who('sam');
    const olderSession = await sam.stepUp(app.services.identity, clock.now());
    await sam.signIn(clock.now()); // sam's token now carries the second session
    const token = await sam.token(clock.now());
    const send = (method: string, url: string, body: unknown, stepUp: string) => dispatch(app, { method, url: `/v1${url}`, headers: { authorization: `Bearer ${token}`, 'x-step-up': stepUp }, rawBody: JSON.stringify(body), now: clock.now() });
    const add = await send('POST', '/admin/auth/passkeys', {}, olderSession);
    expect([add.status, bodyOf(add)['code']]).toEqual([401, 'STEP_UP_REQUIRED']);
    const del = await send('DELETE', `/admin/auth/passkeys/${credentialIdHint(sam.device.credentialId)}`, undefined, olderSession);
    expect([del.status, bodyOf(del)['code']]).toEqual([401, 'STEP_UP_REQUIRED']);
    const own = await sam.stepUp(app.services.identity, clock.now());
    expect((await send('POST', '/admin/auth/passkeys', {}, own)).status).toBe(200);
    // and a token minted for ANOTHER ACCOUNT's session is no better
    const tess = await who('tess');
    expect((await send('POST', '/admin/auth/passkeys', {}, await tess.stepUp(app.services.identity, clock.now()))).status).toBe(401);
  });

  it('a stale step-up (5 minutes and 1 second) is refused', async () => {
    const uma = await who('uma');
    const su = await uma.stepUp(app.services.identity, clock.now());
    clock.advance(5 * 60_000 + 1000);
    const r = await dispatch(app, { method: 'POST', url: '/v1/admin/auth/passkeys', headers: { authorization: `Bearer ${await uma.token(clock.now())}`, 'x-step-up': su }, rawBody: '{}', now: clock.now() });
    expect([r.status, bodyOf(r)['code']]).toEqual([401, 'STEP_UP_REQUIRED']);
  });
});

describe('(g) every add and removal is one audit row naming the staff id, and the chain verifies', () => {
  it('add writes one passkey_added, remove one passkey_revoked; a refused call writes none; AuditService.verify is ok', async () => {
    const vic = await who('vic');
    expect(await auditRows('zuz_staff.passkey_added', vic.staffId)).toHaveLength(0);
    const extra = await addPasskey(vic);
    const hint = credentialIdHint(extra.device.credentialId);
    const added = await auditRows('zuz_staff.passkey_added', vic.staffId);
    expect(added).toEqual([{ actor_id: vic.staffId, subject: vic.staffId, payload: { credentialIdHint: hint } }]);
    // refusals write nothing
    const again = await withStepUp(vic, 'POST', '/admin/auth/passkeys', {});
    expect((await withStepUp(vic, 'POST', '/admin/auth/passkeys', { response: await extra.device.register(bodyOf(again)['options']) })).status).toBe(409); // already on the account
    await call(vic, 'DELETE', `/admin/auth/passkeys/${hint}`); // no step-up
    await withStepUp(vic, 'DELETE', '/admin/auth/passkeys/nobody');
    expect(await auditRows('zuz_staff.passkey_added', vic.staffId)).toHaveLength(1);
    expect(await auditRows('zuz_staff.passkey_revoked', vic.staffId)).toHaveLength(0);
    expect((await withStepUp(vic, 'DELETE', `/admin/auth/passkeys/${hint}`)).status).toBe(204);
    expect(await auditRows('zuz_staff.passkey_revoked', vic.staffId)).toEqual([{ actor_id: vic.staffId, subject: vic.staffId, payload: { credentialIdHint: hint, reason: 'self' } }]);
    expect((await withStepUp(vic, 'DELETE', `/admin/auth/passkeys/${credentialIdHint(vic.device.credentialId)}`)).status).toBe(409);
    expect(await auditRows('zuz_staff.passkey_revoked', vic.staffId)).toHaveLength(1);
    expect(await new AuditService(db).verify()).toMatchObject({ ok: true });
  });
});

/** A repository whose transactions record, in order, the account lock and every statement that touches the passkey table. */
class Recording extends StaffRepository {
  readonly events: string[];
  constructor(events: string[], override?: Partial<StaffRepository>) {
    super(db, pii);
    this.events = events;
    Object.assign(this, override ?? {});
  }
  override transaction<T>(fn: (tx: StaffRepository) => Promise<T>): Promise<T> {
    return super.transaction(async (tx) => {
      const events = this.events;
      const wrapped = new Proxy(tx, {
        get(t, k) {
          if (k === 'lockAccount') return async (id: string) => (events.push('lock'), t.lockAccount(id));
          if (k === 'db') return { ...t.db, query: (sql: string, p?: unknown[]) => (events.push(/staff_passkey/.test(sql) ? `passkeys${/for update/.test(sql) ? ':for-update' : ''}` : 'other'), t.db.query(sql, p)), transaction: t.db.transaction.bind(t.db) };
          const v = (t as unknown as Record<string | symbol, unknown>)[k];
          return typeof v === 'function' ? v.bind(wrapped) : v;
        },
      });
      return fn(wrapped);
    });
  }
}

describe('the account lock that serialises removals (PGlite serialises transactions, so the race above is a behavioural check; this proves the lock)', () => {
  it('remove takes the account lock BEFORE it reads the passkey rows, and reads them for update', async () => {
    const events: string[] = [];
    const tom = await who('tom');
    await addPasskey(tom);
    const service = new StaffPasskeyService({ repo: new Recording(events), port: new AuthSimulator(clock), audit: new AuditService(db), clock });
    await service.remove(tom.staffId, credentialIdHint(tom.device.credentialId));
    expect(events.filter((e) => e !== 'other').slice(0, 2)).toEqual(['lock', 'passkeys:for-update']);
    expect(await live(tom.staffId)).toBe(1);
  });

  it('a registration whose credential id is taken between the check and the insert (the primary key) is a 409, not a 500', async () => {
    const una = await who('una');
    const vee = await who('vee');
    const sim = new AuthSimulator(clock);
    const repo = new Recording([], {});
    // The duplicate check is blind (as when two registrations race): only the primary key stands between them.
    const blind = new Proxy(repo, { get: (t, k) => (k === 'transaction' ? <T,>(fn: (tx: StaffRepository) => Promise<T>) => t.transaction((tx) => fn(new Proxy(tx, { get: (x, kk) => (kk === 'findPasskey' ? async () => undefined : typeof (x as never)[kk] === 'function' ? ((x as never)[kk] as (...a: unknown[]) => unknown).bind(x) : (x as never)[kk]) }))) : typeof (t as never)[k] === 'function' ? ((t as never)[k] as (...a: unknown[]) => unknown).bind(t) : (t as never)[k]) });
    const service = new StaffPasskeyService({ repo: blind, port: sim, audit: new AuditService(db), clock });
    const ctx = { staffId: una.staffId, key: staffStepUpKey(una.sessionId) };
    const { options } = await service.start(ctx);
    await expect(service.finish(ctx, await vee.device.register(options), undefined)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', message: 'That passkey is already on your account' });
    expect(await live(vee.staffId)).toBe(1);
    expect(await live(una.staffId)).toBe(1);
  });

  // T-1628 (a): only the passkey table's own key means "already on your account"; the same transaction appends the audit row.
  it('(T-1628 a) a unique violation on another constraint (the audit row, after the passkey insert) is not the duplicate 409: it is rethrown and the transaction leaves no passkey and no audit row', async () => {
    const una = await who('una');
    const fresh = new SimPasskeyDevice(); // a credential id no account has
    const sim = new AuthSimulator(clock);
    const real = new AuditService(db);
    const racing = Object.assign(Object.create(real) as AuditService, {
      record: async () => {
        throw Object.assign(new Error('duplicate key value violates unique constraint "entry_seq_key"'), { code: '23505', constraint: 'entry_seq_key' });
      },
    });
    const service = new StaffPasskeyService({ repo: new Recording([], {}), port: sim, audit: racing, clock });
    const ctx = { staffId: una.staffId, key: staffStepUpKey(una.sessionId) };
    const { options } = await service.start(ctx);
    const before = Number((await db.query<{ n: string }>(`select count(*) as n from audit.entry where action = 'zuz_staff.passkey_added'`)).rows[0]!.n);
    const err = await service.finish(ctx, await fresh.register(options), undefined).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: '23505', constraint: 'entry_seq_key' });
    expect(err).not.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(await live(una.staffId)).toBe(1);
    expect(Number((await db.query<{ n: string }>(`select count(*) as n from audit.entry where action = 'zuz_staff.passkey_added'`)).rows[0]!.n)).toBe(before);
  });
});
