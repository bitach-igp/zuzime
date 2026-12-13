// T-1525 (ADR-019 decision 5, owner decision F8): GET/POST /per-diem/{id}/fee-authorization and POST .../revoke over dispatch(app), PGlite.
// Ids H1 to H11 are the card's; R1 and R2 are the T-1524 review's additions (the member revoke takes its reason and party from the session only,
// and the Idempotency-Key length is checked at the route), B1 covers the grant body.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '@zuz/domain';
import { SIM_OTP_CODE, SimPasskeyDevice } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { InMemoryIdentityRepository } from '../auth/repository.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { StaticFlags } from './capabilities.ts';
import { FEE_FLAG } from './fee-authorization.ts';

const NOW = new Date('2026-12-13T09:00:00Z');
const IP = '203.0.113.7';
const KEY = 'fee-key-00000001';
let db: TestDatabase;
let on: App;
let off: App;
let prod: App;
let inferredProd: App; // refuseFlagsOnSimulators and no appEnv: the path production runs
let institution: string;
let phones = 0;
interface Person {
  partyId: string;
  access: string;
  stepUp: string;
  deviceId: string;
}
const identity = new InMemoryIdentityRepository();

async function build(flagOn: boolean, appEnv: 'test' | 'prod' | undefined, signingKey: Awaited<ReturnType<typeof generateSigningKey>>): Promise<App> {
  const host = new SimulatorHost();
  return createApp({ db, registry: host.registry, market: 'US', identity, signingKey, issuer: 'https://api.zuz.example', clock: () => NOW, ...(appEnv ? { appEnv } : { refuseFlagsOnSimulators: true }), flags: new StaticFlags(undefined, { [FEE_FLAG]: flagOn }) });
}

async function person(): Promise<Person> {
  const phone = `+97250166${String(1000 + ++phones)}`;
  const s = on.services;
  const started = await s.otp.start({ phone, locale: 'en' });
  const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const device = new SimPasskeyDevice();
  const deviceId = `web-${phone}`;
  const r1 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId, deviceName: 'Phone' });
  const r2 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId, deviceName: 'Phone', response: await device.register(r1.options!) });
  const access = r2.tokens!.accessToken;
  const principal = await s.tokens.verifyAccess(access);
  const su = await s.stepUp.start(principal);
  return { partyId: principal.partyId, access, deviceId, stepUp: (await s.stepUp.complete(principal, await device.authenticate(su.options))).stepUpToken };
}

async function enrol(partyId: string, status = 'active'): Promise<string> {
  const id = uuidv7(NOW);
  await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Kid', $3, $4)`, [id, institution, partyId, status]);
  return id;
}

interface CallOpts {
  body?: unknown;
  key?: string | null;
  stepUp?: boolean;
  ip?: string | null;
}
const call = (app: App, who: Person, method: string, url: string, o: CallOpts = {}) =>
  dispatch(app, {
    method,
    url: `/v1${url}`,
    headers: {
      authorization: `Bearer ${who.access}`,
      ...(method === 'POST' && o.key !== null ? { 'idempotency-key': o.key ?? KEY } : {}),
      ...(o.stepUp !== false && method === 'POST' ? { 'x-step-up': who.stepUp } : {}),
      ...(o.ip === null ? {} : { 'x-forwarded-for': o.ip ?? IP }),
    },
    rawBody: o.body === undefined ? '' : JSON.stringify(o.body),
    now: NOW,
  });
const base = (e: string) => `/per-diem/${e}/fee-authorization`;
const read = (app: App, who: Person, e: string) => call(app, who, 'GET', base(e));
const grantBody = { agreementVersion: 1, agreementHash: '', locale: 'en' as const };
let hash = '';
const grant = (app: App, who: Person, e: string, o: CallOpts = {}) => call(app, who, 'POST', base(e), { body: { ...grantBody, agreementHash: hash }, ...o });
const revoke = (app: App, who: Person, e: string, o: CallOpts = {}) => call(app, who, 'POST', `${base(e)}/revoke`, o);
const code = (r: { body?: unknown }) => (r.body as { code?: string }).code;
type Out = { id: string; revokedAt?: string; revocationReason?: string; agreementVersion: number; fee: { minor: string; currency: string } };
const live = (r: { body?: unknown }) => (r.body as { live: Out | null }).live;
const rows = async (table = 'fee_authorization') => Number((await db.query<{ n: string }>(`select count(*) as n from billing.${table}`)).rows[0]!.n);

beforeAll(async () => {
  db = await createTestDatabase();
  const signingKey = await generateSigningKey();
  on = await build(true, 'test', signingKey);
  off = await build(false, 'test', signingKey);
  prod = await build(true, 'prod', signingKey);
  inferredProd = await build(true, undefined, signingKey);
  institution = uuidv7(NOW);
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Test school', 'US')`, [institution]);
  hash = (await db.query<{ hash: string }>(`select hash from billing.fee_agreement_version where version = 1`)).rows[0]!.hash;
}, 120_000);
afterAll(async () => db.close());

describe('fee authorization routes (T-1525)', () => {
  it('H1 flag off: the read and the grant answer 404 FEATURE_OFF (the grant even without a step-up), and nothing is written', async () => {
    const m = await person();
    const e = await enrol(m.partyId);
    const r = await read(off, m, e);
    expect([r.status, code(r)]).toEqual([404, 'FEATURE_OFF']);
    const g = await grant(off, m, e);
    expect([g.status, code(g)]).toEqual([404, 'FEATURE_OFF']);
    const g2 = await grant(off, m, e, { stepUp: false, key: null });
    expect([g2.status, code(g2)]).toEqual([404, 'FEATURE_OFF']);
    expect(await rows()).toBe(0);
  });

  it('H2 flag on: GET answers the placeholder agreement and live null', async () => {
    const m = await person();
    const e = await enrol(m.partyId);
    const r = await read(on, m, e);
    expect(r.status).toBe(200);
    const b = r.body as { agreement: { version: number; fee: { minor: string; currency: string }; placeholder: boolean; hash: string; title: { en: string; he: string } }; live: unknown };
    expect(b.agreement).toMatchObject({ version: 1, fee: { minor: '0', currency: 'USD' }, placeholder: true, hash });
    expect(b.live).toBeNull();
  });

  it('H3 grant without a step-up is 401 STEP_UP_REQUIRED; without a key, with a 7-character key or a 129-character key it is 422; no row', async () => {
    const m = await person();
    const e = await enrol(m.partyId);
    const a = await grant(on, m, e, { stepUp: false });
    expect([a.status, code(a)]).toEqual([401, 'STEP_UP_REQUIRED']);
    for (const key of [null, 'abcdefg', 'k'.repeat(129)]) {
      const r = await grant(on, m, e, { key });
      expect([r.status, code(r)]).toEqual([422, 'VALIDATION_FAILED']);
    }
    expect(await rows()).toBe(0);
  });

  it('H4 grant with a step-up and a public address: 201, GET shows it live, and the stored row has that address and the token device', async () => {
    const m = await person();
    const e = await enrol(m.partyId);
    const g = await grant(on, m, e);
    expect(g.status).toBe(201);
    const a = g.body as Out;
    expect(a).toMatchObject({ agreementVersion: 1, fee: { minor: '0', currency: 'USD' } });
    expect(live(await read(on, m, e))?.id).toBe(a.id);
    const row = (await db.query<{ ip: string; dev: string; party: string }>(`select host(ip) as ip, device_id as dev, signer_party_id as party from billing.fee_authorization where id = $1`, [a.id])).rows[0]!;
    expect(row).toEqual({ ip: IP, dev: m.deviceId, party: m.partyId });
  });

  it('H5 the same key again is 200 with the same id; the same key with another version is 409 IDEMPOTENCY_CONFLICT', async () => {
    const m = await person();
    const e = await enrol(m.partyId);
    const first = await grant(on, m, e, { key: 'fee-key-h5-0001' });
    const again = await grant(on, m, e, { key: 'fee-key-h5-0001' });
    expect(again.status).toBe(200);
    expect((again.body as Out).id).toBe((first.body as Out).id);
    const other = await call(on, m, 'POST', base(e), { key: 'fee-key-h5-0001', body: { agreementVersion: 2, agreementHash: hash, locale: 'en' } });
    expect([other.status, code(other)]).toEqual([409, 'IDEMPOTENCY_CONFLICT']);
  });

  it('H6 grant with no public address is 422 VALIDATION_FAILED and writes nothing', async () => {
    const m = await person();
    const e = await enrol(m.partyId);
    const before = await rows();
    const r = await grant(on, m, e, { ip: null });
    expect([r.status, code(r)]).toEqual([422, 'VALIDATION_FAILED']);
    expect(await rows()).toBe(before);
  });

  it("H7 another member's enrolment is 404 NOT_FOUND on all three", async () => {
    const a = await person();
    const b = await person();
    const e = await enrol(a.partyId);
    for (const r of [await read(on, b, e), await grant(on, b, e), await revoke(on, b, e)]) expect([r.status, code(r)]).toEqual([404, 'NOT_FOUND']);
    expect(live(await read(on, a, e))).toBeNull();
  });

  it('H8 an app built with appEnv prod: grant on the placeholder is 404 FEATURE_OFF and writes nothing', async () => {
    const m = await person();
    const e = await enrol(m.partyId);
    const before = await rows();
    const r = await grant(prod, m, e);
    expect([r.status, code(r)]).toEqual([404, 'FEATURE_OFF']);
    expect(await rows()).toBe(before);
  });

  it('H8b an app with refuseFlagsOnSimulators and no appEnv (the production path) infers prod: grant on the placeholder is 404 FEATURE_OFF and writes nothing', async () => {
    const m = await person();
    const e = await enrol(m.partyId);
    const before = await rows();
    const r = await grant(inferredProd, m, e);
    expect([r.status, code(r)]).toEqual([404, 'FEATURE_OFF']);
    expect(await rows()).toBe(before);
  });

  it('H9 revoke without a step-up is 200 with revokedAt; GET shows live null; the same key answers the same body; a new key is 404 NOT_FOUND', async () => {
    const m = await person();
    const e = await enrol(m.partyId);
    await grant(on, m, e);
    const r = await revoke(on, m, e, { stepUp: false, key: 'revoke-key-h9-1' });
    expect(r.status).toBe(200);
    expect((r.body as Out).revokedAt).toBeDefined();
    expect(live(await read(on, m, e))).toBeNull();
    const again = await revoke(on, m, e, { stepUp: false, key: 'revoke-key-h9-1' });
    expect([again.status, again.body]).toEqual([200, r.body]);
    const fresh = await revoke(on, m, e, { stepUp: false, key: 'revoke-key-h9-2' });
    expect([fresh.status, code(fresh)]).toEqual([404, 'NOT_FOUND']);
  });

  it("H10 member responses never contain the address, the device id or the signer's party id", async () => {
    const m = await person();
    const e = await enrol(m.partyId);
    const rs = [await grant(on, m, e), await read(on, m, e), await revoke(on, m, e, { key: 'revoke-key-h10-1' }), await read(on, m, e)];
    expect(rs.map((r) => r.status)).toEqual([201, 200, 200, 200]);
    const bodies = rs.map((r) => JSON.stringify(r.body));
    for (const s of bodies) for (const secret of [IP, m.deviceId, m.partyId, 'signer', 'ip"', 'deviceId']) expect(s).not.toContain(secret);
  });

  it('H11 withdrawal with the flag off: revoke is 200 with one member revocation row, replays, and with nothing live is 404 NOT_FOUND', async () => {
    const m = await person();
    const e = await enrol(m.partyId);
    const g = await grant(on, m, e);
    const r = await revoke(off, m, e, { key: 'revoke-key-h11-1' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ id: (g.body as Out).id, revocationReason: 'member' });
    expect((r.body as Out).revokedAt).toBeDefined();
    const n = await db.query(`select 1 from billing.fee_authorization_revocation where authorization_id = $1`, [(g.body as Out).id]);
    expect(n.rows).toHaveLength(1);
    const again = await revoke(off, m, e, { key: 'revoke-key-h11-1' });
    expect([again.status, again.body]).toEqual([200, r.body]);
    const none = await revoke(off, m, e, { key: 'revoke-key-h11-2' });
    expect([none.status, code(none)]).toEqual([404, 'NOT_FOUND']);
  });

  it("R1 a body reason or party id is ignored: the revoke is the caller's own, as 'member'; a member cannot revoke another's authorization", async () => {
    const a = await person();
    const b = await person();
    const ea = await enrol(a.partyId);
    const eb = await enrol(b.partyId);
    const ga = await grant(on, a, ea);
    const gb = await grant(on, b, eb);
    // B names A's party id and a staff reason in the body, and A's enrolment in the path: nothing of A's moves.
    const evil = await revoke(on, b, ea, { key: 'revoke-key-r1-b1', body: { reason: 'staff', partyId: a.partyId } });
    expect([evil.status, code(evil)]).toEqual([404, 'NOT_FOUND']);
    expect(live(await read(on, a, ea))?.id).toBe((ga.body as Out).id);
    // B on B's own enrolment with the same body: revokes B's own as 'member', signed by B, and A's stays live.
    const own = await revoke(on, b, eb, { key: 'revoke-key-r1-b2', body: { reason: 'staff', partyId: a.partyId } });
    expect(own.status).toBe(200);
    expect(own.body).toMatchObject({ id: (gb.body as Out).id, revocationReason: 'member' });
    const row = (await db.query<{ reason: string; by: string }>(`select reason, revoked_by_party_id as by from billing.fee_authorization_revocation where authorization_id = $1`, [(gb.body as Out).id])).rows;
    expect(row).toEqual([{ reason: 'member', by: b.partyId }]);
    expect(live(await read(on, a, ea))?.id).toBe((ga.body as Out).id);
    expect((await db.query(`select 1 from billing.fee_authorization_revocation where authorization_id = $1`, [(ga.body as Out).id])).rows).toHaveLength(0);
  });

  it('R2 an Idempotency-Key shorter than 8 or longer than 128 characters answers 422 VALIDATION_FAILED on revoke and grant, never a database error', async () => {
    const m = await person();
    const e = await enrol(m.partyId);
    await grant(on, m, e);
    for (const key of ['abcdefg', 'k'.repeat(129), '']) {
      for (const r of [await revoke(on, m, e, { key }), await grant(on, m, e, { key })]) expect([r.status, code(r)]).toEqual([422, 'VALIDATION_FAILED']);
    }
    expect(live(await read(on, m, e))).not.toBeNull();
  });

  it('B1 the grant body is checked: a missing field, a wrong type, an unknown locale or an extra property is 422 VALIDATION_FAILED and writes nothing', async () => {
    const m = await person();
    const e = await enrol(m.partyId);
    const before = await rows();
    const good = { agreementVersion: 1, agreementHash: hash, locale: 'en' };
    for (const body of [{}, { ...good, agreementVersion: '1' }, { ...good, agreementVersion: 1.5 }, { ...good, locale: 'fr' }, { ...good, agreementHash: 5 }, { ...good, agreementHash: 'a'.repeat(63) }, { ...good, agreementHash: hash.toUpperCase() }, { ...good, agreementHash: 'g'.repeat(64) }, { ...good, extra: true }, { agreementVersion: 1, locale: 'en' }]) {
      const r = await call(on, m, 'POST', base(e), { body });
      expect([r.status, code(r)]).toEqual([422, 'VALIDATION_FAILED']);
    }
    expect(await rows()).toBe(before);
  });
});
