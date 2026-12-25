// Referral codes and attribution (T-1110), and rotating or revoking a code with paged admin counts (T-1137): a member's one active code, recorded once on the new member at sign-up, counted without ever naming
// the people it brought in. Attribution only: nothing is paid or promised. Fixture data only.
import fs from 'node:fs';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { exportJWK, generateKeyPair } from 'jose';
import { SIM_OTP_CODE, SimPasskeyDevice, type PasskeyRegistrationOptions } from '@zuz/ports';
import { uuidv7 } from '@zuz/domain';
import { SimulatorHost } from '@zuz/simulators';
import { staffFor } from '../test-staff.ts';
import { createApp, type App } from '../app.ts';
import type { Database, SqlClient } from '../db.ts';
import { RECOVERY_HOLD_MS } from '../auth/recovery.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { newReferralCode, normaliseReferralCode, REFERRAL_ALPHABET, ReferralService, ROTATION_WINDOW_MS } from './referral.ts';

let db: TestDatabase;
let app: App;
let appOff: App;
let staff: string;
const T0 = new Date('2026-11-29T09:00:00Z');
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);
const tokens: Record<string, string> = {};
const offTokens: Record<string, string> = {};
let phoneSeq = 0;
const nextPhone = () => `+9725010${String(1000 + phoneSeq++)}`;
const WHO = ['noa', 'ben', 'cal', 'dov', 'eli', 'fay', 'gil', 'hod', 'ivy', 'jon'] as const;
const ids: Record<string, string> = Object.fromEntries(WHO.map((w) => [w, uuidv7(T0)]));

const asMember = (who: string, target: App = app) => ({ authorization: `Bearer ${(target === app ? tokens : offTokens)[who]}` });
const call = (who: string | undefined, method: string, url: string, body?: unknown, now: Date = T0, target: App = app) =>
  dispatch(target, { method, url: `/v1${url}`, headers: who ? asMember(who, target) : {}, rawBody: body === undefined ? '' : JSON.stringify(body), now });
const asStaff = (url: string, token: string = staff, target: App = app) => dispatch(target, { method: 'GET', url: `/v1${url}`, headers: token ? { authorization: `Bearer ${token}` } : {}, rawBody: '', now: T0 });
const mine = (who: string) => call(who, 'GET', '/me/referral');
const makeCode = async (who: string, now: Date = T0) => ((await call(who, 'POST', '/me/referral/code', undefined, now)).body as { code: string }).code;

/** The real sign-up over HTTP: a phone, its OTP, then the passkey ceremony, with an optional `referralCode` on the step that carries the response. */
async function signUp(target: App, referralCode?: unknown, phone = nextPhone()) {
  const post = (url: string, body: unknown, headers: Record<string, string> = {}) => dispatch(target, { method: 'POST', url: `/v1${url}`, headers, rawBody: JSON.stringify(body), now: T0 });
  const { otpId } = (await post('/auth/otp', { phone })).body as { otpId: string };
  const { otpSessionToken } = (await post('/auth/otp/verify', { otpId, code: SIM_OTP_CODE })).body as { otpSessionToken: string };
  const authorization = `Bearer ${otpSessionToken}`;
  const device = new SimPasskeyDevice();
  const opts = (await post('/auth/passkeys/register', { deviceId: `dev-${phone}` }, { authorization })).body as { options: PasskeyRegistrationOptions };
  const res = await post('/auth/passkeys/register', { deviceId: `dev-${phone}`, response: await device.register(opts.options), ...(referralCode !== undefined ? { referralCode } : {}) }, { authorization });
  const user = await target.services.identity.findUserByPhone(phone);
  return { res, phone, partyId: user?.partyId };
}

const rows = async (sql: string, params: unknown[] = []) => (await db.query<Record<string, unknown>>(sql, params)).rows;
const attributions = async (referred: string | undefined) => rows('select ambassador_party_id from identity.referral_attribution where referred_party_id = $1', [referred]);
const codeRows = async (partyId: string) => rows('select code from identity.referral_code where party_id = $1', [partyId]);
const approveKyc = (partyId: string, tier = 'T1', status = 'approved') =>
  db.query(`insert into identity.kyc_session (session_id, party_id, tier, market, provider, status, started_at, expires_at, updated_at) values ($1, $2, $3, 'IL', 'sim', $4, $5, $5, $5)`, [`kyc-${uuidv7(T0)}`, partyId, tier, status, T0]);
async function transfer(from: string, state: string, kind = 'p2p', history: string[] = [state]) {
  const id = uuidv7(T0);
  await db.query(`insert into ops.transfer (id, idempotency_key, kind, from_party_id, to_party_id, amount_minor, currency, state, market, created_at, updated_at) values ($1, $2, $3, $4, $5, 123400, 'ILS', $6, 'IL', $7, $7)`, [id, `k-${id}`, kind, from, uuidv7(T0), state, T0]);
  for (const to of history) await db.query('insert into ops.transfer_event (transfer_id, to_state, at) values ($1, $2, $3)', [id, to, T0]);
}

beforeAll(async () => {
  db = await createTestDatabase();
  const pair = await generateKeyPair('ES256');
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'admin-1', alg: 'ES256', use: 'sig' };
  staff = await staffFor(db, 'ada', ['support'], { key: pair.privateKey, now: T0 }).then((x) => x.token(T0));
  const base = { db, registry: new SimulatorHost().registry, market: 'IL' as const, signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => T0, staffJwks: [jwk] };
  app = createApp({ ...base, flags: new StaticFlags(undefined, { 'growth.referral': true }) });
  appOff = createApp({ ...base, flags: new StaticFlags() });
  for (const [k, id] of Object.entries(ids)) {
    for (const a of [app, appOff]) await a.services.identity.createUser({ partyId: id, phone: nextPhone(), status: 'active', roles: ['member'], createdAt: T0.toISOString() });
    tokens[k] = (await app.services.tokens.issue({ partyId: id, deviceId: `phone-${k}`, roles: ['member'] })).accessToken;
    offTokens[k] = (await appOff.services.tokens.issue({ partyId: id, deviceId: `phone-${k}`, roles: ['member'] })).accessToken;
  }
}, 60_000);
afterAll(async () => db.close());
afterEach(() => vi.restoreAllMocks());

describe('T-1110: a code is short, random and free of look-alikes', () => {
  it('is 8 characters from the 32 symbols without I, O, 0 and 1, and every symbol turns up', () => {
    expect(REFERRAL_ALPHABET).toHaveLength(32);
    expect(REFERRAL_ALPHABET).not.toMatch(/[01OIl]/);
    const seen = new Set<string>();
    for (let i = 0; i < 4000; i++) {
      const code = newReferralCode();
      expect(code).toMatch(/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/);
      for (const ch of code) seen.add(ch);
    }
    expect(seen.size).toBe(32);
  });

  it('reads each character from the low five bits of a random byte, so a byte of 32 or more still lands inside the alphabet', () => {
    expect(newReferralCode(() => Uint8Array.from([0, 1, 2, 3, 4, 5, 6, 7]))).toBe('ABCDEFGH');
    expect(newReferralCode(() => Uint8Array.from([31, 32, 33, 255, 64, 65, 128, 129]))).toBe('9AB9ABAB');
  });

  it('normalises what a person types: spaces, hyphens and case do not matter, and anything that cannot be a code is nothing', () => {
    expect(normaliseReferralCode('abcd-efgh')).toBe('ABCDEFGH');
    expect(normaliseReferralCode('  ab cd 2345 ')).toBe('ABCD2345');
    for (const bad of ['ABCDEFG', 'ABCDEFGHJ', 'ABCDEFG0', 'ABCDEFGO', 'ABCDEFG1', 'ABCDEFGI', 'ABCDEFG!', '', '        ', 'A'.repeat(500), 12345678, null, undefined, {}, ['ABCDEFGH'], true]) {
      expect(normaliseReferralCode(bad)).toBeUndefined();
    }
  });
});

describe('T-1110: making and reading a code', () => {
  it('is 401 without a bearer on both member operations, and a staff token is refused', async () => {
    expect((await call(undefined, 'GET', '/me/referral')).status).toBe(401);
    expect((await call(undefined, 'POST', '/me/referral/code')).status).toBe(401);
    const r = await dispatch(app, { method: 'POST', url: '/v1/me/referral/code', headers: { authorization: `Bearer ${staff}` }, rawBody: '', now: T0 });
    expect(r.status).toBe(403);
  });

  it('reads null and zero counts before a code exists, and a read makes nothing', async () => {
    expect((await mine('noa')).body).toEqual({ code: null, signUps: 0, verified: 0, firstTransfer: 0 });
    expect(await codeRows(ids.noa!)).toEqual([]);
  });

  it('makes one code on the first call and returns that same code on every later call', async () => {
    const first = await call('noa', 'POST', '/me/referral/code');
    expect(first.status).toBe(200);
    const code = (first.body as { code: string }).code;
    expect(code).toMatch(/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/);
    expect(first.body).toEqual({ code, signUps: 0, verified: 0, firstTransfer: 0 });
    expect((await call('noa', 'POST', '/me/referral/code', undefined, at(5))).body).toMatchObject({ code });
    expect((await mine('noa')).body).toMatchObject({ code });
    expect(await codeRows(ids.noa!)).toEqual([{ code }]);
  });

  it('gives different members different codes, and another member never sees a code that is not theirs', async () => {
    const [a, b] = [await makeCode('ben'), await makeCode('cal')];
    expect(a).not.toBe(b);
    expect((await mine('dov')).body).toMatchObject({ code: null });
  });

  it('never derives a code from the id: members whose ids tie on the leading digits still get unrelated codes', async () => {
    const who = ['eli', 'fay', 'gil', 'hod', 'ivy', 'jon'];
    expect(new Set(who.map((w) => ids[w]!.slice(0, 8))).size).toBe(1);
    const codes = await Promise.all(who.map((w) => makeCode(w)));
    expect(new Set(codes).size).toBe(codes.length);
    who.forEach((w, i) => {
      const leading = ids[w]!.replace(/-/g, '').toUpperCase().slice(0, 8);
      expect(codes[i]).not.toBe(leading);
      expect(codes.every((c) => c.slice(0, 3) === codes[0]!.slice(0, 3))).toBe(false);
    });
  });

  it('only an active member gets a code: a restricted or closed one is FORBIDDEN and no row is made', async () => {
    for (const status of ['restricted', 'closed', 'pending'] as const) {
      const partyId = uuidv7(T0);
      await app.services.identity.createUser({ partyId, phone: nextPhone(), status: 'active', roles: ['member'], createdAt: T0.toISOString() });
      const token = (await app.services.tokens.issue({ partyId, deviceId: 'x', roles: ['member'] })).accessToken;
      await app.services.identity.setUserStatus(partyId, status); // signed in first: a closed account gets no session
      const r = await dispatch(app, { method: 'POST', url: '/v1/me/referral/code', headers: { authorization: `Bearer ${token}` }, rawBody: '', now: T0 });
      expect([status, r.status]).toEqual([status, 403]);
      expect(await codeRows(partyId)).toEqual([]);
    }
  });

  it('two simultaneous first calls end with one code and one row', async () => {
    const partyId = uuidv7(T0);
    await app.services.identity.createUser({ partyId, phone: nextPhone(), status: 'active', roles: ['member'], createdAt: T0.toISOString() });
    const svc = app.services.referral;
    const got = await Promise.all([svc.getOrCreate(partyId, T0), svc.getOrCreate(partyId, T0), svc.getOrCreate(partyId, T0)]);
    expect(new Set(got).size).toBe(1);
    expect(await codeRows(partyId)).toEqual([{ code: got[0] }]);
  });

  it('draws again when a code collides with another member, and gives up without leaving a row when it never finds a free one', async () => {
    const fixed = (...bytes: number[][]) => {
      const queue = [...bytes];
      return () => Uint8Array.from(queue.length > 1 ? queue.shift()! : queue[0]!);
    };
    const mk = async () => {
      const partyId = uuidv7(T0);
      await app.services.identity.createUser({ partyId, phone: nextPhone(), status: 'active', roles: ['member'], createdAt: T0.toISOString() });
      return partyId;
    };
    const first = new ReferralService({ db, identity: app.services.identity, flags: app.services.flags, random: fixed([2, 3, 4, 5, 6, 7, 8, 9]) });
    const second = new ReferralService({ db, identity: app.services.identity, flags: app.services.flags, random: fixed([2, 3, 4, 5, 6, 7, 8, 9], [9, 8, 7, 6, 5, 4, 3, 2]) });
    const [x, y, z] = [await mk(), await mk(), await mk()];
    const a = await first.getOrCreate(x, T0);
    const b = await second.getOrCreate(y, T0);
    expect([a, b]).toEqual([newReferralCode(() => Uint8Array.from([2, 3, 4, 5, 6, 7, 8, 9])), newReferralCode(() => Uint8Array.from([9, 8, 7, 6, 5, 4, 3, 2]))]);
    const stuck = new ReferralService({ db, identity: app.services.identity, flags: app.services.flags, random: fixed([2, 3, 4, 5, 6, 7, 8, 9]) });
    await expect(stuck.getOrCreate(z, T0)).rejects.toThrow();
    expect(await codeRows(z)).toEqual([]);
  });

  it('T-1239: a code collision redraws, but a conflict on the member\'s own generation draws once and answers IDEMPOTENCY_CONFLICT', async () => {
    const mk = async () => {
      const partyId = uuidv7(T0);
      await app.services.identity.createUser({ partyId, phone: nextPhone(), status: 'active', roles: ['member'], createdAt: T0.toISOString() });
      return partyId;
    };
    type Issue = (tx: SqlClient, partyId: string, after: number | undefined, now: Date) => Promise<string>;
    let draws = 0;
    const svc = new ReferralService({ db, identity: app.services.identity, flags: app.services.flags, random: (n) => ((draws += 1), Uint8Array.from({ length: n }, (_, i) => 11 * draws + i)) });
    const issue = (s: ReferralService): Issue => (s as unknown as { issue: Issue }).issue.bind(s);
    const party = await mk();
    const first = await db.transaction((tx) => issue(svc)(tx, party, undefined, T0));
    expect(first).toMatch(/^[A-Z2-9]{8}$/);
    const before = draws;
    await expect(db.transaction((tx) => issue(svc)(tx, party, undefined, T0))).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(draws - before).toBe(1);
    expect(await codeRows(party)).toEqual([{ code: first }]);
  });
});

describe('T-1110: sign-up carries a code that is recorded once', () => {
  it('credits a new member to the code carried at sign-up, typed in any case', async () => {
    const code = await makeCode('noa');
    const spaced = `${code.slice(0, 4).toLowerCase()}-${code.slice(4).toLowerCase()}`;
    const a = await signUp(app, spaced);
    expect(a.res.status).toBe(200);
    expect(await attributions(a.partyId)).toEqual([{ ambassador_party_id: ids.noa }]);
    const b = await signUp(app, ` ${code} `);
    expect(await attributions(b.partyId)).toEqual([{ ambassador_party_id: ids.noa }]);
  });

  it('answers the same whether the code is known, unknown, malformed or absent, and unknown or malformed codes record nothing', async () => {
    const code = await makeCode('noa');
    const outcomes = [];
    for (const carried of [code, 'ZZZZZZZZ', 'ABCDEFG0', 'x', 12345678, { code }, ['ABCDEFGH'], 'A'.repeat(300), undefined]) {
      const s = await signUp(app, carried);
      outcomes.push({ carried, status: s.res.status, keys: Object.keys(s.res.body as object).sort(), tokenKeys: Object.keys((s.res.body as { tokens: object }).tokens).sort(), headers: Object.keys(s.res.headers ?? {}).sort(), partyId: s.partyId });
      expect(s.res.status).toBe(200);
    }
    const [known, ...others] = outcomes;
    for (const o of others) expect({ ...o, carried: 0, partyId: 0 }).toEqual({ ...known, carried: 0, partyId: 0 });
    expect(await attributions(known!.partyId)).toHaveLength(1);
    for (const o of others) expect(await attributions(o.partyId)).toEqual([]);
  });

  it('ignores a code while the flag is off: sign-up works and nothing is recorded', async () => {
    const code = await makeCode('noa');
    const s = await signUp(appOff, code);
    expect(s.res.status).toBe(200);
    expect(await attributions(s.partyId)).toEqual([]);
  });

  it('never blocks sign-up when attribution itself fails', async () => {
    const code = await makeCode('noa');
    const failing: Database = { query: ((sql: string, params?: readonly unknown[]) => (sql.includes('referral_attribution') ? Promise.reject(new Error('boom')) : db.query(sql, params))) as Database['query'], transaction: db.transaction.bind(db) };
    const brokenApp = createApp({ db: failing, registry: new SimulatorHost().registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => T0, flags: new StaticFlags(undefined, { 'growth.referral': true }) });
    const s = await signUp(brokenApp, code);
    expect(s.res.status).toBe(200);
    expect(s.partyId).toBeTruthy();
    expect(await attributions(s.partyId)).toEqual([]);
    const broken = new ReferralService({ db: { query: () => Promise.reject(new Error('boom')), transaction: () => Promise.reject(new Error('boom')) } as Database, identity: app.services.identity, flags: new StaticFlags(undefined, { 'growth.referral': true }) });
    await expect(broken.attribute(uuidv7(T0), code, T0)).resolves.toBeUndefined();
    const down = new ReferralService({ db, identity: app.services.identity, flags: { isOn: () => Promise.reject(new Error('flags down')), keys: () => [] } });
    await expect(down.attribute(uuidv7(T0), code, T0)).resolves.toBeUndefined();
  });

  it('keeps the first code when a second arrives, one after another and at the same instant', async () => {
    const [c1, c2] = [await makeCode('ben'), await makeCode('cal')];
    const svc = app.services.referral;
    const sequential = uuidv7(T0);
    await svc.attribute(sequential, c1, T0);
    await svc.attribute(sequential, c2, at(1));
    await svc.attribute(sequential, c1, at(2));
    expect(await attributions(sequential)).toEqual([{ ambassador_party_id: ids.ben }]);
    const together = uuidv7(T0);
    await Promise.all([svc.attribute(together, c1, T0), svc.attribute(together, c2, T0)]);
    const got = await attributions(together);
    expect(got).toHaveLength(1);
    expect([ids.ben, ids.cal]).toContain(got[0]!.ambassador_party_id);
  });

  it('refuses to credit a member to their own code', async () => {
    const code = await makeCode('dov');
    await app.services.referral.attribute(ids.dov!, code, T0);
    expect(await attributions(ids.dov)).toEqual([]);
  });

  it('never attributes an account that already exists: signing up again with its phone is refused and the code is dropped', async () => {
    const code = await makeCode('noa');
    const first = await signUp(app);
    const again = await signUp(app, code, first.phone);
    expect(again.res.status).toBe(409);
    expect(await attributions(first.partyId)).toEqual([]);
  });

  it('records only on the step that creates the account: options alone record nothing', async () => {
    const code = await makeCode('noa');
    const before = ((await rows('select count(*)::int as n from identity.referral_attribution'))[0] as { n: number }).n;
    const phone = nextPhone();
    const post = (url: string, body: unknown, headers: Record<string, string> = {}) => dispatch(app, { method: 'POST', url: `/v1${url}`, headers, rawBody: JSON.stringify(body), now: T0 });
    const { otpId } = (await post('/auth/otp', { phone })).body as { otpId: string };
    const { otpSessionToken } = (await post('/auth/otp/verify', { otpId, code: SIM_OTP_CODE })).body as { otpSessionToken: string };
    expect((await post('/auth/passkeys/register', { deviceId: 'd', referralCode: code }, { authorization: `Bearer ${otpSessionToken}` })).status).toBe(200);
    expect(((await rows('select count(*)::int as n from identity.referral_attribution'))[0] as { n: number }).n).toBe(before);
  });
});

describe('T-1110: an ambassador sees counts and nothing else', () => {
  it('counts sign-ups, those with an approved T1 or higher, and those with a settled P2P send of their own', async () => {
    const code = await makeCode('eli');
    const [a, b, c, d, e] = [await signUp(app, code), await signUp(app, code), await signUp(app, code), await signUp(app, code), await signUp(app, code)];
    expect((await mine('eli')).body).toEqual({ code, signUps: 5, verified: 0, firstTransfer: 0 });
    await approveKyc(a.partyId!, 'T1');
    await approveKyc(b.partyId!, 'T2');
    await approveKyc(c.partyId!, 'T1', 'pending');
    await approveKyc(d.partyId!, 'T1', 'rejected');
    await approveKyc(d.partyId!, 'T1', 'review');
    await approveKyc(ids.noa!, 'T1');
    await transfer(a.partyId!, 'settled');
    await transfer(a.partyId!, 'settled');
    await transfer(b.partyId!, 'reversed', 'p2p', ['submitted', 'settled', 'reversed']);
    await transfer(c.partyId!, 'failed', 'p2p', ['submitted', 'failed']);
    await transfer(d.partyId!, 'settled', 'load');
    await transfer(e.partyId!, 'pending', 'p2p', ['submitted', 'pending']);
    expect((await mine('eli')).body).toEqual({ code, signUps: 5, verified: 2, firstTransfer: 2 });
  });

  it('counts a person once however many sends they make, and a send they only received is not theirs', async () => {
    const code = await makeCode('fay');
    const [a, b] = [await signUp(app, code), await signUp(app, code)];
    for (let i = 0; i < 3; i++) await transfer(a.partyId!, 'settled');
    const stranger = uuidv7(T0);
    await transfer(stranger, 'settled');
    await db.query(`update ops.transfer set to_party_id = $1 where from_party_id = $2`, [b.partyId, stranger]);
    expect((await mine('fay')).body).toEqual({ code, signUps: 2, verified: 0, firstTransfer: 1 });
  });

  it('keeps one ambassador apart from another', async () => {
    const [c1, c2] = [await makeCode('gil'), await makeCode('hod')];
    await signUp(app, c1);
    await signUp(app, c1);
    await signUp(app, c2);
    expect((await mine('gil')).body).toMatchObject({ code: c1, signUps: 2 });
    expect((await mine('hod')).body).toMatchObject({ code: c2, signUps: 1 });
  });

  it('answers with exactly four fields and never a name, phone, amount or id of anyone referred', async () => {
    const code = await makeCode('ivy');
    const s = await signUp(app, code);
    await approveKyc(s.partyId!);
    await transfer(s.partyId!, 'settled');
    const r = await mine('ivy');
    expect(Object.keys(r.body as object).sort()).toEqual(['code', 'firstTransfer', 'signUps', 'verified']);
    const text = JSON.stringify(r.body) + JSON.stringify((await call('ivy', 'POST', '/me/referral/code')).body);
    for (const secret of [s.partyId!, s.phone, s.phone.slice(-4), '123400', '1234']) expect(text).not.toContain(secret);
  });
});

describe('T-1110: the code and the attribution stay out of logs, audit entries and errors', () => {
  it('writes nothing to the console or the audit chain, and an error never echoes the code', async () => {
    const spies = [vi.spyOn(console, 'log'), vi.spyOn(console, 'info'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'error'), vi.spyOn(process.stdout, 'write'), vi.spyOn(process.stderr, 'write')];
    const auditBefore = ((await rows('select count(*)::int as n from audit.entry'))[0] as { n: number }).n;
    const code = await makeCode('jon');
    await signUp(app, code);
    await signUp(app, 'ZZZZZZZZ');
    await mine('jon');
    const refused = await dispatch(app, { method: 'POST', url: '/v1/me/referral/code', headers: { authorization: `Bearer ${offTokens.jon}` }, rawBody: JSON.stringify({ code }), now: T0 });
    const bad = await asStaff(`/admin/referrals?cursor=${code}`);
    expect(JSON.stringify(refused.body) + JSON.stringify(bad.body)).not.toContain(code);
    const printed = spies.flatMap((s) => s.mock.calls.map((c) => String(c[0])));
    expect(printed.filter((l) => l.includes(code) || l.includes('ZZZZZZZZ'))).toEqual([]);
    expect(((await rows('select count(*)::int as n from audit.entry'))[0] as { n: number }).n).toBe(auditBefore);
  });
});

describe('T-1110: behind growth.referral', () => {
  it('answers FEATURE_OFF (404) on every operation while the flag is off, bearer first', async () => {
    expect(await call('noa', 'GET', '/me/referral', undefined, T0, appOff)).toMatchObject({ status: 404, body: { code: 'FEATURE_OFF' } });
    expect(await call('noa', 'POST', '/me/referral/code', undefined, T0, appOff)).toMatchObject({ status: 404, body: { code: 'FEATURE_OFF' } });
    expect((await call(undefined, 'GET', '/me/referral', undefined, T0, appOff)).status).toBe(401);
    expect(await asStaff('/admin/referrals', staff, appOff)).toMatchObject({ status: 404, body: { code: 'FEATURE_OFF' } });
  });

  it('is registered off in production, owned like the other non-money flags, with its turn-on trigger', async () => {
    const flags = JSON.parse(fs.readFileSync(new URL('../../../../config/flags.json', import.meta.url), 'utf8')) as { key: string; defaultProd: boolean; owner: string; turnOnTrigger: string }[];
    const f = flags.find((x) => x.key === 'growth.referral');
    expect(f).toMatchObject({ defaultProd: false, owner: 'Kathleen' });
    expect(f?.turnOnTrigger).toContain('T-1111');
  });
});

describe('T-1110: staff see every code with its counts', () => {
  it('is 401 without a token and 403 for a member token', async () => {
    expect((await asStaff('/admin/referrals', '')).status).toBe(401);
    expect(await asStaff('/admin/referrals', tokens.noa!)).toMatchObject({ status: 403, body: { code: 'FORBIDDEN' } });
  });

  it('lists each code with its ambassador and counts, newest first, and never the people who signed up', async () => {
    const stored = await rows('select code, party_id from identity.referral_code');
    const seen: { code: string; ambassadorPartyId: string; signUps: number; verified: number; firstTransfer: number; createdAt: string }[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const r = await asStaff(`/admin/referrals?limit=3${cursor ? `&cursor=${cursor}` : ''}`);
      expect(r.status).toBe(200);
      const body = r.body as { items: typeof seen; nextCursor?: string };
      expect(body.items.length).toBeLessThanOrEqual(3);
      seen.push(...body.items);
      cursor = body.nextCursor;
      if (!cursor) break;
    }
    expect(seen.map((s) => s.code).sort()).toEqual(stored.map((s) => s.code as string).sort());
    expect(new Set(seen.map((s) => s.code)).size).toBe(seen.length);
    const times = seen.map((s) => Date.parse(s.createdAt));
    expect(times).toEqual([...times].sort((a, b) => b - a));
    const eli = seen.find((s) => s.ambassadorPartyId === ids.eli);
    expect(eli).toMatchObject({ signUps: 5, verified: 2, firstTransfer: 2 });
    for (const item of seen) expect(Object.keys(item).sort()).toEqual(['ambassadorPartyId', 'code', 'createdAt', 'firstTransfer', 'signUps', 'status', 'verified']);
    const referred = await rows('select referred_party_id from identity.referral_attribution');
    const text = JSON.stringify(seen);
    for (const r of referred) expect(text).not.toContain(r.referred_party_id as string);
  });

  it('refuses a cursor it did not give out and a limit outside 1 to 100', async () => {
    expect((await asStaff('/admin/referrals?cursor=garbage')).status).toBe(422);
    expect((await asStaff('/admin/referrals?limit=0')).status).toBe(422);
    expect((await asStaff('/admin/referrals?limit=101')).status).toBe(422);
    expect((await asStaff('/admin/referrals?limit=2.5')).status).toBe(422);
  });
});

describe('T-1110: the database holds the rules', () => {
  const as = (sql: string, params: unknown[] = []) => db.asRole('club_app', (c) => c.query(sql, params));

  it('keeps attribution insert-only for the app role: no update, delete or truncate, on either table', async () => {
    for (const sql of ["update identity.referral_attribution set ambassador_party_id = referred_party_id", 'delete from identity.referral_attribution', 'truncate identity.referral_attribution', "update identity.referral_code set code = 'AAAAAAAA'", 'delete from identity.referral_code', 'truncate identity.referral_code', "update identity.referral_code_state set revoked_at = now()", 'delete from identity.referral_code_state', 'truncate identity.referral_code_state']) {
      await expect(as(sql)).rejects.toThrow(/permission denied/);
    }
    await expect(as('select count(*) from identity.referral_attribution')).resolves.toBeTruthy();
  });

  it('refuses a second attribution for the same member even as a raw insert', async () => {
    const referred = uuidv7(T0);
    const ins = (amb: string) => as('insert into identity.referral_attribution (id, referred_party_id, ambassador_party_id, recorded_at) values ($1, $2, $3, now())', [uuidv7(T0), referred, amb]);
    await ins(ids.noa!);
    await expect(ins(ids.ben!)).rejects.toThrow(/referral_attribution_referred_idx/);
    expect(await attributions(referred)).toEqual([{ ambassador_party_id: ids.noa }]);
  });

  it('refuses a self-attribution, a duplicate code, a second code for one member and a code of the wrong shape', async () => {
    const p = uuidv7(T0);
    await expect(as('insert into identity.referral_attribution (id, referred_party_id, ambassador_party_id, recorded_at) values ($1, $2, $2, now())', [uuidv7(T0), p])).rejects.toThrow(/referral_attribution_check/);
    const code = (await rows('select code from identity.referral_code limit 1'))[0]!.code as string;
    await expect(as('insert into identity.referral_code (party_id, code, created_at) values ($1, $2, now())', [p, code])).rejects.toThrow(/referral_code_code_idx/);
    await expect(as('insert into identity.referral_code (party_id, code, created_at) values ($1, $2, now())', [ids.noa, 'QQQQQQQQ'])).rejects.toThrow(/referral_code_party_generation_idx/);
    for (const bad of ['abcdefgh', 'ABCDEFG', 'ABCDEFG0', 'ABCDEFGO', 'ABCDEFG1', 'ABCDEFGI', 'ABCDEFGHJ']) {
      await expect(as('insert into identity.referral_code (party_id, code, created_at) values ($1, $2, now())', [uuidv7(T0), bad])).rejects.toThrow(/referral_code_code_check/);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
// T-1137: rotate or revoke a code, the old attributions stand, and the staff list pages before it counts.
// ---------------------------------------------------------------------------------------------------------------------------------
const DAY = ROTATION_WINDOW_MS;
const later = (ms: number) => new Date(T0.getTime() + ms);
/** A fresh active member with a bearer on `app` (and none on `appOff`). */
async function newMember(): Promise<{ partyId: string; token: string }> {
  const partyId = uuidv7(T0);
  await app.services.identity.createUser({ partyId, phone: nextPhone(), status: 'active', roles: ['member'], createdAt: T0.toISOString() });
  return { partyId, token: (await app.services.tokens.issue({ partyId, deviceId: `phone-${partyId}`, roles: ['member'] })).accessToken };
}
const withToken = (token: string, method: string, url: string, target: App = app) => dispatch(target, { method, url: `/v1${url}`, headers: { authorization: `Bearer ${token}` }, rawBody: '', now: T0 });
const rotateOver = (token: string) => withToken(token, 'POST', '/me/referral/rotate');
const stateRows = (partyId: string) => rows('select generation, revoked_at from identity.referral_code_state where party_id = $1 order by generation', [partyId]);
const allCodeRows = (partyId: string) => rows('select code, generation, replaces_generation from identity.referral_code where party_id = $1 order by generation', [partyId]);

describe('T-1137: a member rotates their code', () => {
  it('revokes the active code and answers a new one in one call, leaving the old row on record', async () => {
    const m = await newMember();
    const first = ((await withToken(m.token, 'POST', '/me/referral/code')).body as { code: string }).code;
    const r = await rotateOver(m.token);
    expect(r.status).toBe(200);
    const second = (r.body as { code: string }).code;
    expect(second).toMatch(/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/);
    expect(second).not.toBe(first);
    expect(r.body).toEqual({ code: second, signUps: 0, verified: 0, firstTransfer: 0 });
    expect(((await withToken(m.token, 'GET', '/me/referral')).body as { code: string }).code).toBe(second);
    // get-or-create now answers the new code, and makes nothing more
    expect(((await withToken(m.token, 'POST', '/me/referral/code')).body as { code: string }).code).toBe(second);
    expect(await allCodeRows(m.partyId)).toEqual([
      { code: first, generation: 1, replaces_generation: null },
      { code: second, generation: 2, replaces_generation: 1 },
    ]);
    expect(await stateRows(m.partyId)).toHaveLength(1);
    expect((await stateRows(m.partyId))[0]).toMatchObject({ generation: 1 });
  });

  it('allows one rotation in any 24 hours, counted from the state history, and then another', async () => {
    const m = await newMember();
    const svc = app.services.referral;
    const c1 = await svc.getOrCreate(m.partyId, T0);
    const c2 = await svc.rotate(m.partyId, T0);
    for (const ms of [0, 1, 60_000, DAY - 1]) {
      await expect(svc.rotate(m.partyId, later(ms))).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED' });
    }
    expect(await stateRows(m.partyId)).toHaveLength(1);
    expect((await svc.mine(m.partyId)).code).toBe(c2);
    const c3 = await svc.rotate(m.partyId, later(DAY));
    expect(new Set([c1, c2, c3]).size).toBe(3);
    await expect(svc.rotate(m.partyId, later(DAY + 3_600_000))).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED' });
    expect(await svc.rotate(m.partyId, later(2 * DAY))).toMatch(/^[A-Z2-9]{8}$/);
    expect(await allCodeRows(m.partyId)).toHaveLength(4);
    expect(await stateRows(m.partyId)).toHaveLength(3);
  });

  it('answers 422 LIMIT_EXCEEDED over HTTP for a second rotation the same day, and changes nothing', async () => {
    const m = await newMember();
    await withToken(m.token, 'POST', '/me/referral/code');
    const ok = ((await rotateOver(m.token)).body as { code: string }).code;
    const again = await rotateOver(m.token);
    expect(again).toMatchObject({ status: 422, body: { code: 'LIMIT_EXCEEDED' } });
    expect(((await withToken(m.token, 'GET', '/me/referral')).body as { code: string }).code).toBe(ok);
    expect(await allCodeRows(m.partyId)).toHaveLength(2);
  });

  it('two simultaneous rotations end with one revocation and one new code', async () => {
    const m = await newMember();
    const svc = app.services.referral;
    await svc.getOrCreate(m.partyId, T0);
    const results = await Promise.allSettled([svc.rotate(m.partyId, T0), svc.rotate(m.partyId, T0), svc.rotate(m.partyId, T0)]);
    expect(results.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    for (const x of results) if (x.status === 'rejected') expect(x.reason).toMatchObject({ code: 'LIMIT_EXCEEDED' });
    expect(await allCodeRows(m.partyId)).toHaveLength(2);
    expect(await stateRows(m.partyId)).toHaveLength(1);
  });

  it('a first call racing a rotation still ends with exactly one active code', async () => {
    const m = await newMember();
    const svc = app.services.referral;
    await svc.getOrCreate(m.partyId, T0);
    await Promise.allSettled([svc.rotate(m.partyId, T0), svc.getOrCreate(m.partyId, T0), svc.getOrCreate(m.partyId, T0)]);
    const active = await rows('select c.code from identity.referral_code c where c.party_id = $1 and not exists (select 1 from identity.referral_code_state s where s.party_id = c.party_id and s.generation = c.generation)', [m.partyId]);
    expect(active).toHaveLength(1);
  });

  it('rolls the revocation back when the new code cannot be made, so the member keeps their active code', async () => {
    const m = await newMember();
    const other = await newMember();
    const fixed = (...bytes: number[]) => () => Uint8Array.from(bytes);
    const holder = new ReferralService({ db, identity: app.services.identity, flags: app.services.flags, random: fixed(4, 5, 6, 7, 8, 9, 10, 11) });
    const taken = await holder.getOrCreate(other.partyId, T0);
    const svc = new ReferralService({ db, identity: app.services.identity, flags: app.services.flags });
    const first = await svc.getOrCreate(m.partyId, T0);
    const stuck = new ReferralService({ db, identity: app.services.identity, flags: app.services.flags, random: fixed(4, 5, 6, 7, 8, 9, 10, 11) });
    expect(taken).toBe(newReferralCode(fixed(4, 5, 6, 7, 8, 9, 10, 11)));
    await expect(stuck.rotate(m.partyId, T0)).rejects.toThrow();
    expect(await stateRows(m.partyId)).toEqual([]);
    expect(await allCodeRows(m.partyId)).toEqual([{ code: first, generation: 1, replaces_generation: null }]);
    expect((await svc.mine(m.partyId)).code).toBe(first);
    // and the failure did not use up the day: a normal rotation works now
    expect(await svc.rotate(m.partyId, T0)).not.toBe(first);
  });

  it('has nothing to rotate before a code exists (409), and refuses an inactive member (403)', async () => {
    const m = await newMember();
    expect(await rotateOver(m.token)).toMatchObject({ status: 409, body: { code: 'IDEMPOTENCY_CONFLICT' } });
    expect(await allCodeRows(m.partyId)).toEqual([]);
    expect(await stateRows(m.partyId)).toEqual([]);
    const partyId = uuidv7(T0);
    await app.services.identity.createUser({ partyId, phone: nextPhone(), status: 'restricted', roles: ['member'], createdAt: T0.toISOString() });
    const token = (await app.services.tokens.issue({ partyId, deviceId: 'x', roles: ['member'] })).accessToken;
    expect((await rotateOver(token)).status).toBe(403);
  });

  it('needs a bearer, refuses a staff token, and answers FEATURE_OFF (404) after the bearer while the flag is off', async () => {
    expect((await call(undefined, 'POST', '/me/referral/rotate')).status).toBe(401);
    expect((await withToken(staff, 'POST', '/me/referral/rotate')).status).toBe(403);
    expect((await call(undefined, 'POST', '/me/referral/rotate', undefined, T0, appOff)).status).toBe(401);
    expect(await call('noa', 'POST', '/me/referral/rotate', undefined, T0, appOff)).toMatchObject({ status: 404, body: { code: 'FEATURE_OFF' } });
    expect(await allCodeRows(ids.noa!)).toHaveLength(1);
  });

  it('keeps the old code out of logs and errors, and writes no audit entry', async () => {
    const spies = [vi.spyOn(console, 'log'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'error'), vi.spyOn(process.stdout, 'write'), vi.spyOn(process.stderr, 'write')];
    const m = await newMember();
    const auditBefore = ((await rows('select count(*)::int as n from audit.entry'))[0] as { n: number }).n;
    const old = ((await withToken(m.token, 'POST', '/me/referral/code')).body as { code: string }).code;
    const fresh = ((await rotateOver(m.token)).body as { code: string }).code;
    const refused = await rotateOver(m.token);
    expect(JSON.stringify(refused.body)).not.toContain(old);
    expect(JSON.stringify(refused.body)).not.toContain(fresh);
    expect(spies.flatMap((x) => x.mock.calls.map((c) => String(c[0]))).filter((l) => l.includes(old) || l.includes(fresh))).toEqual([]);
    expect(((await rows('select count(*)::int as n from audit.entry'))[0] as { n: number }).n).toBe(auditBefore);
  });
});

describe('T-1137: a revoked code attributes nothing new, and what it already credited stands', () => {
  it('treats a revoked code exactly like an unknown one: the same answer, nothing recorded, sign-up never affected', async () => {
    const m = await newMember();
    const old = ((await withToken(m.token, 'POST', '/me/referral/code')).body as { code: string }).code;
    const live = ((await rotateOver(m.token)).body as { code: string }).code;
    const outcomes = [];
    for (const carried of [live, old, 'ZZZZZZZZ']) {
      const s = await signUp(app, carried);
      outcomes.push({ status: s.res.status, keys: Object.keys(s.res.body as object).sort(), tokenKeys: Object.keys((s.res.body as { tokens: object }).tokens).sort(), headers: Object.keys(s.res.headers ?? {}).sort(), partyId: s.partyId });
    }
    const [liveOutcome, revoked, unknown] = outcomes;
    expect(revoked).toEqual({ ...unknown, partyId: revoked!.partyId });
    expect({ ...revoked, partyId: 0 }).toEqual({ ...liveOutcome, partyId: 0 });
    expect(revoked!.status).toBe(200);
    expect(await attributions(liveOutcome!.partyId)).toEqual([{ ambassador_party_id: m.partyId }]);
    expect(await attributions(revoked!.partyId)).toEqual([]);
    expect(await attributions(unknown!.partyId)).toEqual([]);
    // the service call itself returns nothing in either case, and does not throw
    await expect(app.services.referral.attribute(uuidv7(T0), old, T0)).resolves.toBeUndefined();
    // typed in lower case with a hyphen, a revoked code is still ignored
    const typed = await signUp(app, `${old.slice(0, 4).toLowerCase()}-${old.slice(4)}`);
    expect(typed.res.status).toBe(200);
    expect(await attributions(typed.partyId)).toEqual([]);
  });

  it('keeps every attribution already made, untouched, and counts them for the member after the rotation', async () => {
    const m = await newMember();
    const svc = app.services.referral;
    const old = await svc.getOrCreate(m.partyId, T0);
    const [a, b] = [await signUp(app, old), await signUp(app, old)];
    const before = await rows('select id, referred_party_id, ambassador_party_id, recorded_at from identity.referral_attribution where ambassador_party_id = $1 order by referred_party_id', [m.partyId]);
    expect(before).toHaveLength(2);
    const live = await svc.rotate(m.partyId, T0);
    expect(await rows('select id, referred_party_id, ambassador_party_id, recorded_at from identity.referral_attribution where ambassador_party_id = $1 order by referred_party_id', [m.partyId])).toEqual(before);
    await approveKyc(a.partyId!, 'T1');
    await transfer(b.partyId!, 'settled');
    expect(await svc.mine(m.partyId)).toEqual({ code: live, signUps: 2, verified: 1, firstTransfer: 1 });
    // a sign-up with the new code adds to the same totals
    const c = await signUp(app, live);
    await approveKyc(c.partyId!, 'T2');
    await transfer(c.partyId!, 'settled');
    expect(await svc.mine(m.partyId)).toEqual({ code: live, signUps: 3, verified: 2, firstTransfer: 2 });
    // and a sign-up with the old code adds nothing
    await signUp(app, old);
    expect((await svc.mine(m.partyId)).signUps).toBe(3);
  });

  it('counts across codes after more than one rotation, for the one member only', async () => {
    const m = await newMember();
    const other = await newMember();
    const svc = app.services.referral;
    const c1 = await svc.getOrCreate(m.partyId, T0);
    const oc = await svc.getOrCreate(other.partyId, T0);
    await signUp(app, c1);
    await signUp(app, oc);
    const c2 = await svc.rotate(m.partyId, T0);
    await signUp(app, c2);
    const c3 = await svc.rotate(m.partyId, later(DAY));
    await signUp(app, c3);
    await signUp(app, c1);
    await signUp(app, c2);
    expect(await svc.mine(m.partyId)).toMatchObject({ code: c3, signUps: 3 });
    expect(await svc.mine(other.partyId)).toMatchObject({ code: oc, signUps: 1 });
  });

  it('never lets a member credit themselves with a new code either', async () => {
    const m = await newMember();
    const svc = app.services.referral;
    await svc.getOrCreate(m.partyId, T0);
    const live = await svc.rotate(m.partyId, T0);
    await svc.attribute(m.partyId, live, T0);
    expect(await attributions(m.partyId)).toEqual([]);
  });
});

describe('T-1137: the database holds the one-active-code rule', () => {
  const as = (sql: string, params: unknown[] = []) => db.asRole('club_app', (c) => c.query(sql, params));
  /** A code of the right shape that no test above draws: seven Q and one more symbol. */
  const fake = (n: number) => `QQQQQQ${REFERRAL_ALPHABET[Math.floor(n / 32) % 32]}${REFERRAL_ALPHABET[n % 32]}`;
  const insertCode = (party: string, code: string, generation: number, replaces: number | null) =>
    as('insert into identity.referral_code (party_id, code, created_at, generation, replaces_generation) values ($1, $2, now(), $3, $4)', [party, code, generation, replaces]);
  const revoke = (party: string, generation: number) => as('insert into identity.referral_code_state (id, party_id, generation, revoked_at) values ($1, $2, $3, now())', [uuidv7(T0), party, generation]);

  it('refuses a second active code however it is inserted, and accepts the next generation only after a revocation', async () => {
    const p = uuidv7(T0);
    await insertCode(p, fake(1), 1, null);
    await expect(insertCode(p, fake(2), 1, null)).rejects.toThrow(/referral_code_party_generation_idx/);
    await expect(insertCode(p, fake(3), 2, 1)).rejects.toThrow(/referral_code_replaces_fkey/);
    await expect(insertCode(p, fake(4), 2, null)).rejects.toThrow(/referral_code_generation_check/);
    await expect(insertCode(p, fake(5), 3, 1)).rejects.toThrow(/referral_code_generation_check/);
    await expect(insertCode(p, fake(6), 0, null)).rejects.toThrow(/referral_code_generation_check/);
    expect(await allCodeRows(p)).toHaveLength(1);
    await revoke(p, 1);
    await insertCode(p, fake(7), 2, 1);
    await expect(insertCode(p, fake(8), 2, 1)).rejects.toThrow(/referral_code_party_generation_idx/);
    await expect(insertCode(p, fake(9), 3, 2)).rejects.toThrow(/referral_code_replaces_fkey/);
    expect(await allCodeRows(p)).toHaveLength(2);
  });

  it('refuses a second revocation of a generation, a revocation of a code that does not exist, and a code whose number is taken', async () => {
    const p = uuidv7(T0);
    await insertCode(p, fake(10), 1, null);
    await revoke(p, 1);
    await expect(revoke(p, 1)).rejects.toThrow(/referral_code_state_party_generation_idx/);
    await expect(revoke(p, 2)).rejects.toThrow(/referral_code_state_party_id_generation_fkey/);
    await expect(revoke(uuidv7(T0), 1)).rejects.toThrow(/referral_code_state_party_id_generation_fkey/);
    await expect(insertCode(uuidv7(T0), fake(10), 1, null)).rejects.toThrow(/referral_code_code_idx/);
  });

  it('keeps party_id required after the primary key went, and the old code unique', async () => {
    await expect(as('insert into identity.referral_code (party_id, code, created_at) values (null, $1, now())', [fake(11)])).rejects.toThrow(/not-null|null value/);
  });

  it('refuses update, delete and truncate on the state history for the app role while select and insert work', async () => {
    const p = uuidv7(T0);
    await insertCode(p, fake(12), 1, null);
    await revoke(p, 1);
    for (const sql of ['update identity.referral_code_state set revoked_at = now()', 'delete from identity.referral_code_state', 'truncate identity.referral_code_state', "update identity.referral_code set generation = 9", 'delete from identity.referral_code']) {
      await expect(as(sql)).rejects.toThrow(/permission denied/);
    }
    expect((await as('select count(*)::int as n from identity.referral_code_state where party_id = $1', [p])).rows).toEqual([{ n: 1 }]);
  });
});

describe('T-1137: the staff list picks the page of codes first and counts only those ambassadors', () => {
  type Item = { code: string; ambassadorPartyId: string; signUps: number; verified: number; firstTransfer: number; createdAt: string; status: string; revokedAt?: string };
  const spyDb = () => {
    const seen: { sql: string; params: readonly unknown[] | undefined }[] = [];
    const wrapped: Database = { query: ((sql: string, params?: readonly unknown[]) => (seen.push({ sql, params }), db.query(sql, params))) as Database['query'], transaction: db.transaction.bind(db) };
    return { seen, svc: new ReferralService({ db: wrapped, identity: app.services.identity, flags: app.services.flags }) };
  };
  /** The old way, as an oracle: every ambassador's counts grouped over all attributions. */
  const oracle = async () => {
    const r = await rows(
      `select c.party_id, count(x.referred_party_id)::int as sign_ups,
         count(x.referred_party_id) filter (where exists (select 1 from identity.kyc_session k where k.party_id = x.referred_party_id and k.status = 'approved'))::int as verified,
         count(x.referred_party_id) filter (where exists (select 1 from ops.transfer t join ops.transfer_event e on e.transfer_id = t.id where t.kind = 'p2p' and t.from_party_id = x.referred_party_id and e.to_state = 'settled'))::int as first_transfer
       from (select distinct party_id from identity.referral_code) c left join identity.referral_attribution x on x.ambassador_party_id = c.party_id group by c.party_id`,
    );
    return new Map(r.map((x) => [x.party_id as string, { signUps: x.sign_ups, verified: x.verified, firstTransfer: x.first_transfer }]));
  };

  it('with more codes than the page, runs the counts for the page\'s ambassadors alone, and answers what grouping over everything would', async () => {
    // a member with a revoked and an active code, so the same ambassador may sit on a page twice
    const m = await newMember();
    const old = await app.services.referral.getOrCreate(m.partyId, T0);
    await signUp(app, old);
    await app.services.referral.rotate(m.partyId, T0);
    const total = ((await rows('select count(*)::int as n from identity.referral_code'))[0] as { n: number }).n;
    const limit = 3;
    expect(total).toBeGreaterThan(limit * 3);
    const expected = await oracle();
    const { seen, svc } = spyDb();
    const items: Item[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      seen.length = 0;
      const page = await svc.list(cursor, limit);
      pages++;
      const touching = seen.filter((q) => q.sql.includes('referral_attribution'));
      expect(touching).toHaveLength(1);
      expect(touching[0]!.sql).not.toMatch(/referral_code\b/);
      const asked = JSON.parse(String(touching[0]!.params![0])) as string[];
      expect(asked.length).toBeLessThanOrEqual(limit);
      expect([...asked].sort()).toEqual([...new Set(page.items.map((i) => i.ambassadorPartyId))].sort());
      // the code query is bounded by the page too (one extra row to learn whether there is a next page)
      expect(seen.find((q) => q.sql.includes('identity.referral_code c'))!.params![2]).toBe(limit + 1);
      expect(page.items.length).toBeLessThanOrEqual(limit);
      items.push(...(page.items as Item[]));
      cursor = page.nextCursor;
    } while (cursor && pages < 100);
    expect(items).toHaveLength(total);
    expect(new Set(items.map((i) => i.code)).size).toBe(total);
    for (const i of items) expect({ signUps: i.signUps, verified: i.verified, firstTransfer: i.firstTransfer }).toEqual(expected.get(i.ambassadorPartyId));
    const times = items.map((i) => [Date.parse(i.createdAt), i.code] as const);
    expect(times).toEqual([...times].sort((a, b) => b[0] - a[0] || (a[1] < b[1] ? 1 : -1)));
  });

  it('shows active and revoked on the list, with the revocation time, and the member\'s totals on both rows', async () => {
    const m = await newMember();
    const svc = app.services.referral;
    const old = await svc.getOrCreate(m.partyId, T0);
    await signUp(app, old);
    const live = await svc.rotate(m.partyId, later(60_000));
    const all: Item[] = [];
    let cursor: string | undefined;
    do {
      const r = await asStaff(`/admin/referrals?limit=4${cursor ? `&cursor=${cursor}` : ''}`);
      expect(r.status).toBe(200);
      all.push(...(r.body as { items: Item[] }).items);
      cursor = (r.body as { nextCursor?: string }).nextCursor;
    } while (cursor);
    const oldRow = all.find((i) => i.code === old)!;
    const liveRow = all.find((i) => i.code === live)!;
    expect(oldRow).toMatchObject({ status: 'revoked', signUps: 1, ambassadorPartyId: m.partyId });
    expect(oldRow.revokedAt).toBe(later(60_000).toISOString());
    expect(liveRow).toMatchObject({ status: 'active', signUps: 1, ambassadorPartyId: m.partyId });
    expect(liveRow).not.toHaveProperty('revokedAt');
    for (const i of all) expect(Object.keys(i).sort()).toEqual(i.status === 'revoked' ? ['ambassadorPartyId', 'code', 'createdAt', 'firstTransfer', 'revokedAt', 'signUps', 'status', 'verified'] : ['ambassadorPartyId', 'code', 'createdAt', 'firstTransfer', 'signUps', 'status', 'verified']);
    expect(all.filter((i) => i.ambassadorPartyId === m.partyId && i.status === 'active')).toHaveLength(1);
  });

  it('orders by creation time then code, so codes made in the same instant never reorder or repeat across pages', async () => {
    const svc = app.services.referral;
    const tied = await Promise.all([newMember(), newMember(), newMember(), newMember(), newMember()]);
    // Far enough ahead that rows an earlier test stamps with the real now() never sort above these (a fixed T0 + 7 days stopped being ahead on 2026-12-06).
    const tieAt = new Date('2099-01-01T00:00:00Z');
    for (const t of tied) await svc.getOrCreate(t.partyId, tieAt);
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await svc.list(cursor, 2);
      seen.push(...page.items.map((i) => i.code));
      cursor = page.nextCursor;
    } while (cursor);
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen.slice(0, 5)).toEqual([...seen.slice(0, 5)].sort().reverse());
  });

  it('still refuses a cursor it did not give out and caps the limit, and an empty database page makes no count query', async () => {
    expect((await asStaff('/admin/referrals?cursor=garbage')).status).toBe(422);
    expect((await asStaff('/admin/referrals?limit=101')).status).toBe(422);
    const { seen, svc } = spyDb();
    const past = Buffer.from(JSON.stringify({ at: '2000-01-01T00:00:00.000Z', code: 'AAAAAAAA' })).toString('base64url');
    expect(await svc.list(past, 5)).toEqual({ items: [] });
    expect(seen.filter((q) => q.sql.includes('referral_attribution'))).toEqual([]);
  });
});

describe('T-2127: a code for a member whose account was recovered (REQ-AUTH-003)', () => {
  it('T-2127 (TST-AUTH-003): a member gets and replaces a code from the end of a recovery hold, not during it, and not once closed', async () => {
    const m = await signUp(app);
    const partyId = m.partyId!;
    const end = new Date(T0.getTime() + RECOVERY_HOLD_MS);
    await app.services.identity.setRestriction(partyId, end.toISOString(), 'otp_recovery');
    await app.services.identity.setUserStatus(partyId, 'restricted');
    const svc = app.services.referral;
    await expect(svc.getOrCreate(partyId, T0)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await codeRows(partyId)).toHaveLength(0);
    const after = new Date(end.getTime() + 1000);
    const code = await svc.getOrCreate(partyId, after);
    await expect(svc.rotate(partyId, T0)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await svc.rotate(partyId, after)).not.toBe(code);
    await app.services.identity.setUserStatus(partyId, 'closed');
    await expect(svc.getOrCreate(partyId, after)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(svc.rotate(partyId, after)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});
