// TST-INS-022 US banking for an institution (T-0650, REQ-INS-022). Ohr, an Israeli institution, banks as its own US entity: the admin's
// POST makes one provider entity and opens the hosted application for her IP; the same key answers the same result, a new key while the
// application is open resumes it, the same key with another body is a conflict. GET follows the bank's decision and records it; the
// provider approving does not open money while KYB is pending. A rejection followed by a new application appends rows and updates none.
// A platform institution gets a sub-account (own number, or sharing a pooled account). Only admins link, finance and admins read; the
// flag off answers 404. The provider's own application event maps its id back to OUR institution and ignores one it does not know.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { uuidv7 } from '@zuz/domain';
import { InstitutionBankingError, SIM_OTP_CODE, SimPasskeyDevice } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { RECOVERY_HOLD_MS } from '../auth/recovery.ts';
import { AuditService } from '../audit/service.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { createApp, type App } from '../app.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import type { Database } from '../db.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { perDiemHome } from '../wallet/per-diem-home.ts';
import { clientIp } from '../client-ip.ts';
import type { HttpRequest } from '../http.ts';
import { InstitutionUsBanking } from './us-banking.ts';

let db: TestDatabase;
const NOW = new Date('2026-11-03T09:00:00Z');
const IP = '198.51.100.4';
const FLAG = 'institutions.usBanking';
const OHR = uuidv7(NOW);
const RJ = uuidv7(NOW);
const BETH = uuidv7(NOW);
const PLAT = uuidv7(NOW);
const POOL = uuidv7(NOW);
const NOREF = uuidv7(NOW);
const OFF = uuidv7(NOW);
const XT = uuidv7(NOW);
const TWIN = uuidv7(NOW);
const DUP = uuidv7(NOW);
type Who = { app: App; partyId: string; access: string; stepUp: string };
const people: Record<string, Who> = {};
const devices = new Map<string, SimPasskeyDevice>();
let main: App;
let host: SimulatorHost;
let pooled: App;
let pooledHost: SimulatorHost;
let dup: App;
let formOpened = false;
let ohrEntity = '';
const sim = (h: SimulatorHost) => h.simulators['institution-banking'];

const call = (who: string, method: string, url: string, body?: unknown, opts: { key?: string; stepUp?: boolean; ip?: boolean; at?: Date } = {}) =>
  dispatch(people[who]!.app, {
    method,
    url: `/v1${url}`,
    headers: { authorization: `Bearer ${people[who]!.access}`, ...(opts.key ? { 'idempotency-key': opts.key } : {}), ...(opts.stepUp === false ? {} : { 'x-step-up': people[who]!.stepUp }), ...(opts.ip === false ? {} : { 'x-forwarded-for': `203.0.113.99, ${IP}` }) },
    rawBody: body === undefined ? '' : JSON.stringify(body),
    now: opts.at ?? NOW,
  });
const link = (who: string, inst: string, body: unknown, key: string, opts: { stepUp?: boolean; ip?: boolean } = {}) => call(who, 'POST', `/institutions/${inst}/us-banking`, body, { key, ...opts });
const status = (who: string, inst: string) => call(who, 'GET', `/institutions/${inst}/us-banking`);
const OHR_ENTITY = { legalName: 'American Friends of Yeshivat Ohr', ein: '12-3456789' };

async function person(app: App, name: string, phone: string, roles: string[]): Promise<void> {
  const s = app.services;
  const started = await s.otp.start({ phone, locale: 'he' });
  const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const device = new SimPasskeyDevice();
  const r1 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: `web-${phone}`, deviceName: 'Console' });
  const r2 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: `web-${phone}`, deviceName: 'Console', response: await device.register(r1.options!) });
  const partyId = (await s.tokens.verifyAccess(r2.tokens!.accessToken)).partyId;
  await s.identity.setUserRoles(partyId, roles);
  const access = (await s.tokens.issue({ partyId, deviceId: `web-${phone}`, roles })).accessToken;
  const principal = await s.tokens.verifyAccess(access);
  devices.set(name, device);
  const su = await s.stepUp.start(principal);
  people[name] = { app, partyId, access, stepUp: (await s.stepUp.complete(principal, await device.authenticate(su.options))).stepUpToken };
}

async function platformEntity(h: SimulatorHost, legalName: string): Promise<string> {
  const { entityRef } = await sim(h).createEntity({ holder: 'platform', institutionId: uuidv7(NOW), legalName, ein: '98-7654321', idempotencyKey: 'platform-setup-0001' });
  sim(h).decide(entityRef);
  return entityRef;
}

beforeAll(async () => {
  db = await createTestDatabase();
  host = new SimulatorHost();
  pooledHost = new SimulatorHost();
  const base = { db, market: 'IL' as const, issuer: 'https://api.zuz.example', clock: () => NOW };
  const on = new StaticFlags(undefined, { [FLAG]: true });
  main = createApp({ ...base, registry: host.registry, signingKey: await generateSigningKey(), flags: on, usBankingPlatformEntityRef: await platformEntity(host, 'holder_platform_subaccounts Israel Global Pay, LLC') });
  const pooledPlatform = await platformEntity(pooledHost, 'holder_platform_pooled Israel Global Pay, LLC');
  // Two simulator hosts in one database would both mint `sub_000001`, which the provider-id ownership check rightly refuses: the pooled host starts later.
  for (let i = 0; i < 5; i++) await sim(pooledHost).createSubAccount({ entityRef: pooledPlatform, institutionId: uuidv7(NOW), idempotencyKey: `pad-${i}-0000` });
  pooled = createApp({ ...base, registry: pooledHost.registry, signingKey: await generateSigningKey(), flags: on, usBankingPlatformEntityRef: pooledPlatform });
  // A provider that matches organizations by name hands back an entity another institution already holds (here, Ohr's).
  const dupHost = new SimulatorHost();
  dupHost.registry.register('institution-banking', 'simulator', () => ({
    createEntity: async () => ({ entityRef: ohrEntity }),
    startApplication: async () => {
      formOpened = true;
      return { formUrl: 'https://apply.sim.invalid/other-institutions-form' };
    },
  }));
  dup = createApp({ ...base, registry: dupHost.registry, signingKey: await generateSigningKey(), flags: on });
  const noRef = createApp({ ...base, registry: new SimulatorHost().registry, signingKey: await generateSigningKey(), flags: on });
  const off = createApp({ ...base, registry: new SimulatorHost().registry, signingKey: await generateSigningKey(), flags: new StaticFlags() });
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Ohr', 'IL'), ($2, 'Rejected School', 'IL'), ($3, 'Beth Friends', 'US'), ($4, 'Platform School', 'IL'), ($5, 'Pooled School', 'IL'), ($6, 'No Ref School', 'IL'), ($7, 'Off School', 'IL'), ($8, 'Other School', 'IL'), ($9, 'Twin School', 'IL'), ($10, 'Dup School', 'IL')`, [OHR, RJ, BETH, PLAT, POOL, NOREF, OFF, XT, TWIN, DUP]);
  await db.query(`insert into org.institution_application (id, institution_id, applicant_party_id, idempotency_key, legal_name, registration_number, address, created_at) values ($1, $2, $3, 'beth-app-1', 'Beth Friends Inc.', '45-1234567', '{"line1":"1 Main St","city":"Teaneck","postalCode":"07666"}', $4)`, [uuidv7(NOW), BETH, uuidv7(NOW), NOW]);
  const staff = async (app: App, name: string, phone: string, inst: string, role: 'admin' | 'finance' | 'staff') => {
    await person(app, name, phone, ['member', `org_${role}`]);
    await db.query(`insert into org.staff (party_id, institution_id, role) values ($1, $2, $3)`, [people[name]!.partyId, inst, role]);
  };
  await staff(main, 'ohrAdmin', '+972501240001', OHR, 'admin');
  await staff(main, 'ohrFinance', '+972501240002', OHR, 'finance');
  await staff(main, 'ohrStaff', '+972501240003', OHR, 'staff');
  await staff(main, 'rjAdmin', '+972501240004', RJ, 'admin');
  await staff(main, 'bethAdmin', '+972501240005', BETH, 'admin');
  await staff(main, 'platAdmin', '+972501240006', PLAT, 'admin');
  await staff(pooled, 'poolAdmin', '+972501240007', POOL, 'admin');
  await staff(noRef, 'noRefAdmin', '+972501240008', NOREF, 'admin');
  await staff(off, 'offAdmin', '+972501240009', OFF, 'admin');
  await staff(main, 'xtAdmin', '+972501240010', XT, 'admin');
  await staff(main, 'twinAdmin', '+972501240011', TWIN, 'admin');
  await staff(dup, 'dupAdmin', '+972501240012', DUP, 'admin');
}, 240_000);
afterAll(async () => db.close());

const rows = async (inst: string) => (await db.query<{ status: string; holder: string }>(`select status, holder from org.institution_us_banking_event where institution_id = $1 order by seq`, [inst])).rows;
const refs = async (inst: string) => (await db.query<{ external_id: string }>(`select external_id from ops.external_ref where entity_type = 'institution_us_banking' and entity_id = $1`, [inst])).rows;

describe('US banking link (TST-INS-022, T-0650)', () => {
  it('with the flag off every call answers 404 FEATURE_OFF, even an admin\'s', async () => {
    for (const r of [await link('offAdmin', OFF, { holder: 'institution', usEntity: OHR_ENTITY }, 'off-key-0001'), await status('offAdmin', OFF)]) {
      expect(r.status).toBe(404);
      expect(JSON.stringify(r.body)).toContain('FEATURE_OFF');
    }
    expect(await rows(OFF)).toEqual([]);
  });

  it('only admins link (finance and staff 403), another institution\'s admin is 404, a step-up and a key are required', async () => {
    const body = { holder: 'institution', usEntity: OHR_ENTITY };
    expect((await link('ohrFinance', OHR, body, 'role-key-0001')).status).toBe(403);
    expect((await link('ohrStaff', OHR, body, 'role-key-0002')).status).toBe(403);
    expect((await link('rjAdmin', OHR, body, 'role-key-0003')).status).toBe(404);
    expect((await link('ohrAdmin', OHR, body, 'role-key-0004', { stepUp: false })).status).toBe(401);
    expect((await link('ohrAdmin', OHR, body, 'short')).status).toBe(422);
    expect((await link('ohrAdmin', OHR, { holder: 'neither' }, 'role-key-0005')).status).toBe(422);
    expect((await call('ohrStaff', 'GET', `/institutions/${OHR}/us-banking`)).status).toBe(403);
    expect(await rows(OHR)).toEqual([]);
  });

  it('an institution banking as its own US entity: one entity, the form for the admin\'s IP; a replay is the same; a new key resumes', async () => {
    const first = await link('ohrAdmin', OHR, { holder: 'institution', usEntity: OHR_ENTITY }, 'ohr-link-0001');
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({ status: 'pending', holder: 'institution', sharesPlatformAccount: false, formUrl: expect.stringMatching(/^https:\/\//) });
    expect(await refs(OHR)).toHaveLength(1);
    expect(await rows(OHR)).toEqual([{ status: 'pending', holder: 'institution' }]);

    const replay = await link('ohrAdmin', OHR, { holder: 'institution', usEntity: OHR_ENTITY }, 'ohr-link-0001');
    expect(replay.body).toEqual(first.body);
    const resumed = await link('ohrAdmin', OHR, { holder: 'institution', usEntity: OHR_ENTITY }, 'ohr-link-0002');
    expect(resumed.body).toMatchObject({ status: 'pending', formUrl: expect.any(String) });
    expect(await refs(OHR)).toHaveLength(1);
    expect(await rows(OHR)).toHaveLength(1);

    expect((await link('ohrAdmin', OHR, { holder: 'institution', usEntity: { ...OHR_ENTITY, ein: '12-3456780' } }, 'ohr-link-0001')).status).toBe(409);
    expect((await link('ohrAdmin', OHR, { holder: 'platform' }, 'ohr-link-0003')).status).toBe(409);
  });

  it('the application needs the requester\'s IP, and an IL institution needs a US entity named', async () => {
    expect((await link('rjAdmin', RJ, { holder: 'institution', usEntity: OHR_ENTITY }, 'rj-noip-0001', { ip: false })).status).toBe(422);
    expect((await link('rjAdmin', RJ, { holder: 'institution' }, 'rj-noent-0001')).status).toBe(422);
    expect(await rows(RJ)).toEqual([]);
  });

  it('GET follows the bank: pending, then approved once it decides; the provider approving does not open money while KYB is pending', async () => {
    const before = (await status('ohrFinance', OHR)).body;
    expect(before).toMatchObject({ status: 'pending', holder: 'institution', moneyOpen: false });
    const ref = (await refs(OHR))[0]!.external_id;
    sim(host).decide(ref);
    sim(host).post(ref, 'credit', { minor: 1_234_500n, currency: 'USD' }, 'Wire in');

    const after = (await status('ohrFinance', OHR)).body as { status: string; moneyOpen: boolean; last4: string; balance: { minor: string; currency: string } };
    expect(after).toMatchObject({ status: 'approved', moneyOpen: false, last4: '4821', balance: { minor: '1234500', currency: 'USD' } });
    expect(await rows(OHR)).toEqual([{ status: 'pending', holder: 'institution' }, { status: 'approved', holder: 'institution' }]);
    expect(JSON.stringify(after)).not.toMatch(/accountNumber|\d{9}/);

    await db.query(`insert into org.kyb_decision (id, institution_id, status, risk, decided_by, decided_at) values ($1, $2, 'approved', 'low', $3, $4)`, [uuidv7(NOW), OHR, uuidv7(NOW), NOW]);
    expect(((await status('ohrAdmin', OHR)).body as { moneyOpen: boolean }).moneyOpen).toBe(true);
    expect(((await status('ohrAdmin', OHR)).body as { status: string }).status).toBe('approved');
    expect(await rows(OHR)).toHaveLength(2);
  });

  it('a rejection then a new application appends rows and updates none', async () => {
    expect((await link('rjAdmin', RJ, { holder: 'institution', usEntity: { legalName: 'ent_rejected Friends of Rejected School', ein: '22-3333333' } }, 'rj-link-0001')).body).toMatchObject({ status: 'pending' });
    const ref = (await refs(RJ))[0]!.external_id;
    sim(host).decide(ref);
    expect(((await status('rjAdmin', RJ)).body as { status: string }).status).toBe('rejected');
    const again = await link('rjAdmin', RJ, { holder: 'institution' }, 'rj-link-0002');
    expect(again.body).toMatchObject({ status: 'pending', formUrl: expect.any(String) });
    expect((await rows(RJ)).map((r) => r.status)).toEqual(['pending', 'rejected', 'pending']);
    expect(await refs(RJ)).toHaveLength(1);
  });

  it('a US institution banks as the entity it applied as, with no entity in the request', async () => {
    const r = await link('bethAdmin', BETH, { holder: 'institution' }, 'beth-link-0001');
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ status: 'pending', holder: 'institution' });
    expect(await refs(BETH)).toHaveLength(1);
  });

  it('a platform institution is a sub-account: approved with no form, its own account to read', async () => {
    const r = await link('platAdmin', PLAT, { holder: 'platform' }, 'plat-link-0001');
    expect(r.status).toBe(201);
    expect(r.body).toEqual({ status: 'approved', holder: 'platform', sharesPlatformAccount: false });
    expect((await link('platAdmin', PLAT, { holder: 'platform' }, 'plat-link-0001')).body).toEqual(r.body);
    expect((await link('platAdmin', PLAT, { holder: 'platform' }, 'plat-link-0002')).body).toEqual(r.body);
    expect(await refs(PLAT)).toHaveLength(1);
    expect(await rows(PLAT)).toEqual([{ status: 'approved', holder: 'platform' }]);
    expect(await status('platAdmin', PLAT)).toMatchObject({ status: 200, body: { status: 'approved', holder: 'platform', sharesPlatformAccount: false, moneyOpen: false, last4: expect.stringMatching(/^\d{4}$/) } });
  });

  it('a pooled platform institution says it shares the platform account and shows no balance of its own', async () => {
    const r = await link('poolAdmin', POOL, { holder: 'platform' }, 'pool-link-0001');
    expect(r.body).toEqual({ status: 'approved', holder: 'platform', sharesPlatformAccount: true });
    const read = (await status('poolAdmin', POOL)).body as Record<string, unknown>;
    expect(read).toMatchObject({ status: 'approved', sharesPlatformAccount: true });
    expect(read['last4']).toBeUndefined();
    expect(read['balance']).toBeUndefined();
  });

  it('without a platform account set up, a platform link is refused', async () => {
    expect((await link('noRefAdmin', NOREF, { holder: 'platform' }, 'noref-link-0001')).status).toBe(422);
    expect(await rows(NOREF)).toEqual([]);
  });

  it('the provider\'s application event is mapped to OUR institution; an id we do not know, or a platform institution, is ignored', async () => {
    const s = main.services.usBanking;
    const bethRef = (await refs(BETH))[0]!.external_id;
    await s.onProviderApplication(bethRef, 'needs_info', NOW);
    await s.onProviderApplication(bethRef, 'needs_info', NOW); // a repeat changes nothing
    expect((await rows(BETH)).map((r) => r.status)).toEqual(['pending', 'needs_info']);
    await s.onProviderApplication('ent_999999', 'approved', NOW);
    const subRef = (await refs(PLAT))[0]!.external_id;
    await s.onProviderApplication(subRef, 'rejected', NOW);
    expect(await rows(PLAT)).toHaveLength(1);
    // GET re-reads the provider, whose answer wins over the event we stored: the simulator still has the application pending.
    expect(((await status('bethAdmin', BETH)).body as { status: string }).status).toBe('pending');
    expect((await rows(BETH)).map((r) => r.status)).toEqual(['pending', 'needs_info', 'pending']);
  });
});

describe('hardening (Opus review of T-0650)', () => {
  it('an entity another institution already banks is refused: no second mapping, no form, no row', async () => {
    ohrEntity = (await refs(OHR))[0]!.external_id;
    const r = await link('dupAdmin', DUP, { holder: 'institution', usEntity: OHR_ENTITY }, 'dup-link-0001');
    expect(r.status).toBe(409);
    expect(JSON.stringify(r.body)).not.toContain('other-institutions-form');
    expect(formOpened).toBe(false);
    expect(await rows(DUP)).toEqual([]);
    expect(await refs(DUP)).toEqual([]);
    // Ohr's own mapping and status are untouched.
    expect(await refs(OHR)).toHaveLength(1);
  });

  it('a key means nothing to another institution: the same key string links both', async () => {
    const a = await link('xtAdmin', XT, { holder: 'institution', usEntity: { legalName: 'Other School Friends', ein: '33-4444444' } }, 'shared-key-0001');
    const b = await link('twinAdmin', TWIN, { holder: 'institution', usEntity: { legalName: 'Twin School Friends', ein: '55-6666666' } }, 'shared-key-0001');
    expect([a.status, b.status]).toEqual([201, 201]);
    expect((await refs(XT))[0]!.external_id).not.toBe((await refs(TWIN))[0]!.external_id);
  });

  it('the hosted form\'s link is not kept: the ledger holds the status only, and a replay asks the bank for the link again', async () => {
    const stored = JSON.stringify((await db.query(`select result from org.us_banking_key where key like 'link:%'`)).rows);
    expect(stored).not.toContain('apply.sim.invalid');
    expect(stored).not.toContain('formUrl');
    const replay = await link('twinAdmin', TWIN, { holder: 'institution', usEntity: { legalName: 'Twin School Friends', ein: '55-6666666' } }, 'shared-key-0001');
    expect(replay.body).toMatchObject({ status: 'pending', formUrl: expect.stringMatching(/^https:\/\//) });
  });

  it('two requests with one key at once make one entity and one row; a poll and an event at once append one change', async () => {
    const body = { holder: 'institution', usEntity: { legalName: 'Concurrent Friends', ein: '77-8888888' } };
    const [a, b] = await Promise.all([link('rjAdmin', RJ, { holder: 'institution' }, 'conc-key-0001'), link('rjAdmin', RJ, { holder: 'institution' }, 'conc-key-0001')]);
    // They take turns: one links, the other answers that result or is told the link is under way. The same key then answers it.
    const [done, other] = a.status === 201 ? [a, b] : [b, a];
    expect(done.status).toBe(201);
    expect([201, 409]).toContain(other.status);
    expect((await link('rjAdmin', RJ, { holder: 'institution' }, 'conc-key-0001')).body).toEqual(done.body);
    expect(body.holder).toBe('institution');
    const before = (await rows(RJ)).length;
    expect(await refs(RJ)).toHaveLength(1);
    const ref = (await refs(RJ))[0]!.external_id;
    sim(host).decide(ref);
    await Promise.all([status('rjAdmin', RJ), status('rjAdmin', RJ), main.services.usBanking.onProviderApplication(ref, 'rejected', NOW)]);
    const after = (await rows(RJ)).map((r) => r.status);
    expect(after.length).toBeLessThanOrEqual(before + 1);
    for (let i = 1; i < after.length; i++) expect(after[i]).not.toBe(after[i - 1]);
  });
});

describe('the bank is asked with nothing held (T-2177, TST-INS-022)', () => {
  const svc = () => main.services.usBanking;
  const ACTOR = uuidv7(NOW);
  const PLATFORM = { holder: 'platform' };
  const ownBody = (legalName: string) => ({ holder: 'institution', usEntity: { legalName, ein: '12-3456789' } });
  async function school(): Promise<string> {
    const id = uuidv7(NOW);
    await db.query(`insert into org.institution (id, name, market) values ($1, 'Claim School', 'IL')`, [id]);
    return id;
  }
  const linkAs = (inst: string, body: unknown, key: string, s: InstitutionUsBanking = svc()) => s.link(inst, ACTOR, body, key, IP, NOW);
  const outcome = (p: Promise<unknown>) => p.then(() => 'linked', (e: { code?: string }) => e.code);
  /** What `p` answers, unless it is still waiting for something after 3 seconds. */
  const soon = <T,>(p: Promise<T>) => Promise.race([p, new Promise<'still waiting'>((r) => setTimeout(() => r('still waiting'), 3_000).unref())]);
  const lockRow = (inst: string) => db.transaction(async (tx) => (await tx.query('select 1 from org.institution where id = $1 for update', [inst])).rowCount);
  const keys = async (inst: string) => (await db.query<{ key: string }>('select key from org.us_banking_key where key like $1 order by key', [`link:${inst}:%`])).rows.map((r) => r.key);
  /** Moves the institution's claim into the past. */
  const age = (inst: string, seconds: number) => db.query(`update ops.workflow_marker set created_at = created_at - make_interval(secs => $2) where kind = 'us_banking_link' and subject_id = $1`, [inst, seconds]);

  /** The next call of `method` is answered by the bank and then held until `release`. */
  function held<M extends 'createEntity' | 'createSubAccount' | 'startApplication'>(method: M, then: () => void = () => undefined) {
    const real = (sim(host)[method] as (input: never) => Promise<never>).bind(sim(host));
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((r) => (enter = r));
    const released = new Promise<void>((r) => (release = r));
    const spy = vi.spyOn(sim(host), method as 'createEntity').mockImplementationOnce((async (input: never) => {
      const answer = await real(input);
      then();
      enter();
      await released;
      return answer;
    }) as never);
    return { entered, release, spy };
  }

  it('while a link is under way the institution is free, another request is 409, and afterwards the same key answers the first result', async () => {
    const inst = await school();
    const bank = held('createSubAccount');
    const first = linkAs(inst, PLATFORM, 'under-way-0001');
    try {
      await bank.entered;
      expect(await soon(lockRow(inst))).toBe(1);
      expect(await soon(outcome(linkAs(inst, PLATFORM, 'under-way-0001')))).toBe('IDEMPOTENCY_CONFLICT');
      expect(await soon(outcome(linkAs(inst, PLATFORM, 'under-way-0002')))).toBe('IDEMPOTENCY_CONFLICT');
    } finally {
      bank.release();
    }
    const done = await first;
    expect(await linkAs(inst, PLATFORM, 'under-way-0001')).toEqual(done);
    expect(await linkAs(inst, PLATFORM, 'under-way-0002')).toEqual(done);
    expect(bank.spy).toHaveBeenCalledTimes(1);
    expect(await rows(inst)).toEqual([{ status: 'approved', holder: 'platform' }]);
    bank.spy.mockRestore();
  });

  it('a replay asks the bank for the form with nothing held', async () => {
    const inst = await school();
    await linkAs(inst, ownBody('Replay Friends'), 'replay-form-0001');
    const bank = held('startApplication');
    const replay = linkAs(inst, ownBody('Replay Friends'), 'replay-form-0001');
    try {
      await bank.entered;
      expect(await soon(lockRow(inst))).toBe(1);
    } finally {
      bank.release();
    }
    expect(await replay).toMatchObject({ status: 'pending', formUrl: expect.any(String) });
    bank.spy.mockRestore();
  });

  it('when the bank fails the claim is let go and nothing is linked: the next try, at once, links', async () => {
    const inst = await school();
    const down = () => Promise.reject(new InstitutionBankingError('PROVIDER_UNAVAILABLE', 'down'));
    for (const method of ['createEntity', 'startApplication'] as const) {
      const spy = vi.spyOn(sim(host), method).mockImplementationOnce(down);
      expect(await outcome(linkAs(inst, ownBody('Failing Friends'), 'bank-fails-0001'))).toBe('PROVIDER_UNAVAILABLE');
      expect([await rows(inst), await refs(inst), await keys(inst)]).toEqual([[], [], []]);
      spy.mockRestore();
    }
    expect(await linkAs(inst, ownBody('Failing Friends'), 'bank-fails-0001')).toMatchObject({ status: 'pending' });
    expect(await refs(inst)).toHaveLength(1);
  });

  it('a process that stops after the bank answered leaves a claim that is free after 2 minutes, and the next try links the same account', async () => {
    const inst = await school();
    let stopped = false;
    const gone = () => Promise.reject(new Error('process stopped'));
    const its: Database = { query: (t, p) => (stopped ? gone() : db.query(t, p)), transaction: (fn) => (stopped ? gone() : db.transaction(fn)) };
    const stopping = new InstitutionUsBanking({ db: its, flags: new StaticFlags(undefined, { [FLAG]: true }), audit: new AuditService(its), kyb: main.services.kybGate, registry: host.registry, platformEntityRef: () => undefined });
    const made = vi.spyOn(sim(host), 'createEntity');
    const bank = held('startApplication', () => (stopped = true));
    bank.release();
    await expect(linkAs(inst, ownBody('Stopped Friends'), 'stopped-0001', stopping)).rejects.toThrow('process stopped');
    expect([await rows(inst), await refs(inst), await keys(inst)]).toEqual([[], [], []]);

    await age(inst, 110);
    expect(await outcome(linkAs(inst, ownBody('Stopped Friends'), 'stopped-0001'))).toBe('IDEMPOTENCY_CONFLICT');
    await age(inst, 15);
    expect(await linkAs(inst, ownBody('Stopped Friends'), 'stopped-0001')).toMatchObject({ status: 'pending', formUrl: expect.any(String) });
    // The entity was held before the process stopped: the next try goes on with it (T-2236).
    const answers = await Promise.all(made.mock.results.map((r) => r.value as Promise<{ entityRef: string }>));
    expect(answers).toHaveLength(1);
    expect(await refs(inst)).toEqual([{ external_id: answers[0]!.entityRef }]);
    expect(await rows(inst)).toEqual([{ status: 'pending', holder: 'institution' }]);
    made.mockRestore();
    bank.spy.mockRestore();
  });

  it('a request whose claim another has taken writes nothing, while the other is still under way', async () => {
    const inst = await school();
    const bank = held('createSubAccount');
    const slow = linkAs(inst, PLATFORM, 'taken-over-0001');
    let taker: ReturnType<typeof held> | undefined;
    let second: Promise<unknown> | undefined;
    try {
      await bank.entered;
      await age(inst, 125);
      taker = held('createSubAccount');
      second = linkAs(inst, PLATFORM, 'taken-over-0002');
      await soon(taker.entered);
      bank.release();
      expect(await soon(outcome(slow))).toBe('IDEMPOTENCY_CONFLICT');
      expect([await rows(inst), await refs(inst), await keys(inst)]).toEqual([[], [], []]);
      // The older request's end leaves the newer claim in place.
      expect(await soon(outcome(linkAs(inst, PLATFORM, 'taken-over-0003')))).toBe('IDEMPOTENCY_CONFLICT');
    } finally {
      bank.release();
      taker?.release();
    }
    expect(await second).toMatchObject({ status: 'approved' });
    expect(await keys(inst)).toEqual([`link:${inst}:taken-over-0002`]);
    expect(await rows(inst)).toHaveLength(1);
    bank.spy.mockRestore();
  });

  it('the write reads the institution again: a holder fixed during the call stands, and an approval during the call needs no form', async () => {
    const other = await school();
    const bank = held('createSubAccount');
    const first = linkAs(other, PLATFORM, 'read-again-0001');
    try {
      await bank.entered;
      // The ops action of a change of holder: a row appended.
      await soon(db.query(`insert into org.institution_us_banking_event (id, institution_id, holder, status, at) values ($1, $2, 'institution', 'pending', $3)`, [uuidv7(NOW), other, NOW]));
    } finally {
      bank.release();
    }
    expect(await outcome(first)).toBe('IDEMPOTENCY_CONFLICT');
    expect([await refs(other), await keys(other)]).toEqual([[], []]);
    expect(await rows(other)).toEqual([{ status: 'pending', holder: 'institution' }]);
    bank.spy.mockRestore();

    const inst = await school();
    await linkAs(inst, ownBody('Approved Meanwhile Friends'), 'read-again-0002');
    const form = held('startApplication');
    const resumed = linkAs(inst, ownBody('Approved Meanwhile Friends'), 'read-again-0003');
    try {
      await form.entered;
      const ref = (await refs(inst))[0]!.external_id;
      sim(host).decide(ref);
      await soon(svc().onProviderApplication(ref, 'approved', NOW));
    } finally {
      form.release();
    }
    expect(await resumed).toEqual({ status: 'approved', holder: 'institution', sharesPlatformAccount: false });
    expect((await rows(inst)).map((r) => r.status)).toEqual(['pending', 'approved']);
    form.spy.mockRestore();
  });

  it('a caller who loses the role while the bank is asked completes nothing and is given no form; a replay the same', async () => {
    const losses = [
      { sql: `update org.staff set role = 'finance' where party_id = $1`, back: `update org.staff set role = 'admin' where party_id = $1`, status: 403, code: 'FORBIDDEN' },
      { sql: `update org.staff set active = false where party_id = $1`, back: `update org.staff set active = true where party_id = $1`, status: 404, code: 'NOT_FOUND' },
    ];
    for (const [i, loss] of losses.entries()) {
      const inst = await school();
      const who = `losingAdmin${i}`;
      await person(main, who, `+97250124003${i}`, ['member', 'org_admin']);
      const party = people[who]!.partyId;
      await db.query(`insert into org.staff (party_id, institution_id, role) values ($1, $2, 'admin')`, [party, inst]);
      /** The request, with the role taken away while the bank has it. */
      const losing = async (method: 'createSubAccount' | 'startApplication', body: unknown, key: string) => {
        const bank = held(method);
        const answer = link(who, inst, body, key);
        try {
          await bank.entered;
          await soon(db.query(loss.sql, [party]));
        } finally {
          bank.release();
        }
        const r = await answer;
        bank.spy.mockRestore();
        await db.query(loss.back, [party]);
        expect(r).toMatchObject({ status: loss.status, body: { code: loss.code } });
        expect(JSON.stringify(r.body)).not.toMatch(/formUrl|https:\/\/apply/);
      };

      await losing('createSubAccount', PLATFORM, 'lost-role-0001');
      expect([await rows(inst), await refs(inst), await keys(inst)]).toEqual([[], [], []]);
      const body = ownBody(`Losing Role Friends ${i}`);
      await losing('startApplication', body, 'lost-role-0002');
      expect([await rows(inst), await refs(inst), await keys(inst)]).toEqual([[], [], []]);
      // The claim was let go: with the role again the same key links, and its replay is refused like the first request.
      expect(await link(who, inst, body, 'lost-role-0002')).toMatchObject({ status: 201, body: { formUrl: expect.any(String) } });
      await losing('startApplication', body, 'lost-role-0002');
      expect(await rows(inst)).toHaveLength(1);
    }
  }, 60_000);

  it('an entity is one institution\'s before the form opens: another handed the same one meanwhile is refused and gets no form', async () => {
    const [mine, theirs] = [await school(), await school()];
    const made = vi.spyOn(sim(host), 'createEntity');
    const bank = held('startApplication');
    const first = linkAs(mine, ownBody('Shared Name Friends'), 'same-entity-0001');
    try {
      await bank.entered;
      made.mockResolvedValueOnce((await (made.mock.results[0]!.value as Promise<{ entityRef: string }>)));
      expect(await soon(outcome(linkAs(theirs, ownBody('Shared Name Friends'), 'same-entity-0002')))).toBe('IDEMPOTENCY_CONFLICT');
      expect(bank.spy).toHaveBeenCalledTimes(1);
    } finally {
      bank.release();
    }
    expect(await first).toMatchObject({ status: 'pending' });
    expect([await rows(theirs), await refs(theirs)]).toEqual([[], []]);
    expect(await refs(mine)).toHaveLength(1);
    made.mockRestore();
    bank.spy.mockRestore();
  });

  it('an entity already linked to an institution is refused to another before the form opens', async () => {
    const [mine, theirs] = [await school(), await school()];
    await db.query(`insert into ops.external_ref (entity_type, entity_id, provider, external_id) values ('institution_us_banking', $1, 'simulator', 'ent_linked_earlier')`, [mine]);
    const made = vi.spyOn(sim(host), 'createEntity').mockResolvedValueOnce({ entityRef: 'ent_linked_earlier' });
    const form = vi.spyOn(sim(host), 'startApplication');
    expect(await outcome(linkAs(theirs, ownBody('Linked Earlier Friends'), 'linked-earlier-0001'))).toBe('IDEMPOTENCY_CONFLICT');
    expect(form).not.toHaveBeenCalled();
    expect([await rows(theirs), await refs(theirs)]).toEqual([[], []]);
    made.mockRestore();
    form.mockRestore();
  });

  /** A first link whose entity is made and whose form then fails; answers the entity. */
  async function formFails(inst: string, legalName: string, key: string): Promise<string> {
    const made = vi.spyOn(sim(host), 'createEntity');
    const form = vi.spyOn(sim(host), 'startApplication').mockImplementationOnce(() => Promise.reject(new InstitutionBankingError('PROVIDER_UNAVAILABLE', 'down')));
    expect(await outcome(linkAs(inst, ownBody(legalName), key))).toBe('PROVIDER_UNAVAILABLE');
    const { entityRef } = await (made.mock.results[0]!.value as Promise<{ entityRef: string }>);
    made.mockRestore();
    form.mockRestore();
    return entityRef;
  }
  const renamed = { holder: 'institution', usEntity: { legalName: 'Renamed Friends', ein: '66-7777777' } };

  it('a retry after the form failed makes no second entity, whatever name and EIN it gives: the form of the first opens and it is linked (T-2236)', async () => {
    for (const [i, retry] of [renamed, { holder: 'institution' }].entries()) {
      const [inst, other] = [await school(), await school()];
      const entity = await formFails(inst, `First Name Friends ${i}`, 'one-entity-0001');
      const made = vi.spyOn(sim(host), 'createEntity');
      const form = vi.spyOn(sim(host), 'startApplication');
      // What is held for one institution is not another's: it gets its own.
      expect(await linkAs(other, ownBody(`Neighbour Friends ${i}`), 'one-entity-0001')).toMatchObject({ status: 'pending' });
      expect((await refs(other))[0]!.external_id).not.toBe(entity);
      made.mockClear();
      form.mockClear();
      expect(await linkAs(inst, retry, 'one-entity-0002')).toMatchObject({ status: 'pending', formUrl: expect.any(String) });
      expect(made).not.toHaveBeenCalled();
      expect(form.mock.calls.map((c) => c[0].entityRef)).toEqual([entity]);
      expect(await refs(inst)).toEqual([{ external_id: entity }]);
      expect(await rows(inst)).toEqual([{ status: 'pending', holder: 'institution' }]);
      made.mockRestore();
      form.mockRestore();
    }
  });

  it('two such retries at once make no second entity and link the first (T-2236)', async () => {
    const inst = await school();
    const entity = await formFails(inst, 'Twice Retried Friends', 'two-retries-0001');
    const made = vi.spyOn(sim(host), 'createEntity');
    const answers = await Promise.all([linkAs(inst, renamed, 'two-retries-0002'), linkAs(inst, ownBody('Third Name Friends'), 'two-retries-0003')].map(outcome));
    expect(answers).toContain('linked');
    for (const a of answers) expect(['linked', 'IDEMPOTENCY_CONFLICT']).toContain(a);
    expect(made).not.toHaveBeenCalled();
    expect(await refs(inst)).toEqual([{ external_id: entity }]);
    expect(await rows(inst)).toHaveLength(1);
    made.mockRestore();
  });

  it('an entity held for an institution and linked to another is refused; a retry goes on only with one that is its own (T-2236)', async () => {
    const [theirs, mine] = [await school(), await school()];
    await db.query(`insert into ops.external_ref (entity_type, entity_id, provider, external_id) values ('institution_us_banking', $1, 'simulator', 'ent_linked_elsewhere')`, [theirs]);
    const made = vi.spyOn(sim(host), 'createEntity').mockResolvedValueOnce({ entityRef: 'ent_linked_elsewhere' });
    const form = vi.spyOn(sim(host), 'startApplication');
    expect(await outcome(linkAs(mine, ownBody('Elsewhere Friends'), 'elsewhere-0001'))).toBe('IDEMPOTENCY_CONFLICT');
    // The bank hands back the same one: refused again.
    made.mockResolvedValueOnce({ entityRef: 'ent_linked_elsewhere' });
    expect(await outcome(linkAs(mine, renamed, 'elsewhere-0002'))).toBe('IDEMPOTENCY_CONFLICT');
    expect(form).not.toHaveBeenCalled();
    expect([await rows(mine), await refs(mine)]).toEqual([[], []]);
    // An entity of its own links.
    expect(await linkAs(mine, renamed, 'elsewhere-0003')).toMatchObject({ status: 'pending' });
    expect((await refs(mine))[0]!.external_id).not.toBe('ent_linked_elsewhere');
    made.mockRestore();
    form.mockRestore();
  });

  it('an entity held at another provider is not asked of the bound one (T-2236)', async () => {
    const inst = await school();
    await db.query(`insert into ops.workflow_marker (kind, subject_id, seq, value, claim) values ('us_banking_entity', $1, 1000, 'held', 'elsewhere:ent_of_another_provider')`, [inst]);
    const made = vi.spyOn(sim(host), 'createEntity');
    expect(await linkAs(inst, ownBody('Another Provider Friends'), 'other-provider-0001')).toMatchObject({ status: 'pending' });
    expect(made).toHaveBeenCalledTimes(1);
    made.mockRestore();
  });
});

describe('an existing account as one institution\'s US account, outside production (T-2257, TST-INS-022)', () => {
  const SBX = uuidv7(NOW);
  let sbx: App;
  let named = '';
  const ACTOR = uuidv7(NOW);
  const OWN = { holder: 'institution' };
  const APPROVED = { status: 'approved', holder: 'institution', sharesPlatformAccount: false };

  async function school(id = uuidv7(NOW)): Promise<string> {
    await db.query(`insert into org.institution (id, name, market) values ($1, 'Sandbox School', 'IL')`, [id]);
    return id;
  }
  /** An entity of its own at the bank, decided unless `decided` is false. */
  async function atBank(decided = true): Promise<string> {
    const { entityRef } = await sim(host).createEntity({ holder: 'institution', institutionId: uuidv7(NOW), legalName: 'Existing Friends', ein: '12-3456789', idempotencyKey: `existing-${uuidv7(NOW)}` });
    if (decided) sim(host).decide(entityRef);
    return entityRef;
  }
  async function admin(app: App, who: string, phone: string, inst: string): Promise<void> {
    await person(app, who, phone, ['member', 'org_admin']);
    await db.query(`insert into org.staff (party_id, institution_id, role) values ($1, $2, 'admin')`, [people[who]!.partyId, inst]);
  }
  const svc = (inst: string, account: string) =>
    new InstitutionUsBanking({ db, flags: new StaticFlags(undefined, { [FLAG]: true }), audit: main.services.audit, kyb: main.services.kybGate, registry: host.registry, platformEntityRef: () => undefined, sandboxLink: { institutionId: inst, accountHolderId: account } });
  const linkAs = (s: InstitutionUsBanking, inst: string, body: unknown, key: string, ip?: string) => s.link(inst, ACTOR, body, key, ip, NOW);
  const outcome = (p: Promise<unknown>) => p.then(() => 'linked', (e: { code?: string }) => e.code);
  const banked = async (inst: string) => ({
    events: await rows(inst),
    refs: await refs(inst),
    keys: (await db.query('select key from org.us_banking_key where key like $1 order by key', [`link:${inst}:%`])).rows,
    markers: (await db.query('select kind, seq, claim from ops.workflow_marker where subject_id = $1 order by kind, seq', [inst])).rows,
  });
  const NOTHING = { events: [], refs: [], keys: [], markers: [] };
  const audited = async (inst: string) => (await db.query<{ reason: string; payload: Record<string, unknown> }>(`select reason, payload from audit.entry where subject = $1 and action = 'institution.us_banking.link' order by seq`, [inst])).rows;
  const opening = () => [vi.spyOn(sim(host), 'createEntity'), vi.spyOn(sim(host), 'createSubAccount'), vi.spyOn(sim(host), 'startApplication')];

  beforeAll(async () => {
    await school(SBX);
    named = await atBank();
    sim(host).post(named, 'credit', { minor: 250_000n, currency: 'USD' }, 'Wire in');
    sbx = createApp({ db, market: 'IL', issuer: 'https://api.zuz.example', clock: () => NOW, registry: host.registry, signingKey: await generateSigningKey(), flags: new StaticFlags(undefined, { [FLAG]: true }), usBankingSandboxLink: { institutionId: SBX, accountHolderId: named } });
    await admin(sbx, 'sbxAdmin', '+972501240041', SBX);
  }, 60_000);

  it('the named institution links it with no US entity, address, new entity or form; it is approved and read, and is a per-diem home', async () => {
    const calls = opening();
    const first = await link('sbxAdmin', SBX, OWN, 'sbx-link-0001', { ip: false });
    expect(first).toMatchObject({ status: 201 });
    expect(first.body).toEqual(APPROVED);
    for (const c of calls) expect(c).not.toHaveBeenCalled();
    expect(await refs(SBX)).toEqual([{ external_id: named }]);
    expect(await rows(SBX)).toEqual([{ status: 'approved', holder: 'institution' }]);
    const [entry] = await audited(SBX);
    expect(entry).toMatchObject({ reason: 'US banking: institution, an existing account attached', payload: { institutionId: SBX, holder: 'institution', status: 'approved', existingAccount: true } });
    expect(JSON.stringify(entry)).not.toContain(named);

    expect(await status('sbxAdmin', SBX)).toMatchObject({ status: 200, body: { ...APPROVED, moneyOpen: false, last4: '4821', balance: { minor: '250000', currency: 'USD' } } });
    const home = () => perDiemHome({ banking: sbx.services.usBanking, kyb: sbx.services.kybGate, provider: 'simulator' })(SBX);
    expect(await home()).toBeUndefined();
    await db.query(`insert into org.kyb_decision (id, institution_id, status, risk, decided_by, decided_at) values ($1, $2, 'approved', 'low', $3, $4)`, [uuidv7(NOW), SBX, uuidv7(NOW), NOW]);
    expect(await home()).toBe(`h:${named}`);
    for (const c of calls) c.mockRestore();
  });

  it('a later pending reading leaves an attached account approved; a rejection is still recorded', async () => {
    const inst = await school();
    const account = await atBank();
    const s = svc(inst, account);
    await linkAs(s, inst, OWN, 'attached-then-pending');
    await s.onProviderApplication(account, 'pending', NOW);
    expect((await rows(inst)).map((r) => r.status)).toEqual(['approved']);
    expect(await s.read(inst, NOW)).toMatchObject({ status: 'approved', holder: 'institution' });
    await s.onProviderApplication(account, 'rejected', NOW);
    expect((await rows(inst)).map((r) => r.status)).toEqual(['approved', 'rejected']);
  });

  it('a repeat of the request answers the same and writes nothing more to the link', async () => {
    const before = await banked(SBX);
    const read = vi.spyOn(sim(host), 'account');
    const replay = await link('sbxAdmin', SBX, OWN, 'sbx-link-0001', { ip: false });
    expect(replay).toMatchObject({ status: 201 });
    expect(replay.body).toEqual(APPROVED);
    expect(await banked(SBX)).toEqual(before);
    expect(read).not.toHaveBeenCalled();
    expect((await audited(SBX)).map((e) => e.reason)).toEqual(Array(2).fill('US banking: institution, an existing account attached'));
    read.mockRestore();
  });

  it('another institution goes the usual way', async () => {
    const other = await school();
    await admin(sbx, 'sbxOtherAdmin', '+972501240042', other);
    expect((await link('sbxOtherAdmin', other, OWN, 'sbx-other-0001')).status).toBe(422);
    const made = vi.spyOn(sim(host), 'createEntity');
    const r = await link('sbxOtherAdmin', other, { holder: 'institution', usEntity: OHR_ENTITY }, 'sbx-other-0002');
    expect(r).toMatchObject({ status: 201, body: { status: 'pending', formUrl: expect.any(String) } });
    expect(made).toHaveBeenCalledTimes(1);
    expect((await refs(other))[0]!.external_id).not.toBe(named);
    made.mockRestore();
  });

  it('without the setting nothing changes', async () => {
    const inst = await school();
    await admin(main, 'noSettingAdmin', '+972501240043', inst);
    const read = vi.spyOn(sim(host), 'account');
    expect((await link('noSettingAdmin', inst, OWN, 'no-setting-0001', { ip: false })).status).toBe(422);
    expect(read).not.toHaveBeenCalled();
    expect([await rows(inst), await refs(inst)]).toEqual([[], []]);
    read.mockRestore();
  });

  it('an account the bank does not answer for as open and its own writes nothing; once it does, the same key links', async () => {
    const { entityRef: pooledPlatform } = await sim(host).createEntity({ holder: 'platform', institutionId: uuidv7(NOW), legalName: 'holder_platform_pooled Sandbox Pay, LLC', ein: '98-7654321', idempotencyKey: `platform-${uuidv7(NOW)}` });
    sim(host).decide(pooledPlatform);
    const pooledUnit = (await sim(host).createSubAccount({ entityRef: pooledPlatform, institutionId: uuidv7(NOW), idempotencyKey: `pooled-${uuidv7(NOW)}` })).subAccountRef;
    const undecided = await atBank(false);
    const cases = [
      ['ent_unknown_to_the_bank', 'PROVIDER_UNAVAILABLE'],
      [undecided, 'VALIDATION_FAILED'],
      [pooledUnit, 'VALIDATION_FAILED'],
    ] as const;
    for (const [account, code] of cases) {
      const inst = await school();
      expect(await outcome(linkAs(svc(inst, account), inst, OWN, 'unread-0001'))).toBe(code);
      expect(await banked(inst)).toEqual(NOTHING);
      expect(await audited(inst)).toEqual([]);
    }
    const inst = await school();
    const late = await atBank(false);
    expect(await outcome(linkAs(svc(inst, late), inst, OWN, 'unread-0002'))).toBe('VALIDATION_FAILED');
    sim(host).decide(late);
    expect(await linkAs(svc(inst, late), inst, OWN, 'unread-0002')).toEqual(APPROVED);
  });

  it('an account another institution holds is refused with nothing written', async () => {
    const linkedElsewhere = await atBank();
    await db.query(`insert into ops.external_ref (entity_type, entity_id, provider, external_id) values ('institution_us_banking', $1, 'simulator', $2)`, [await school(), linkedElsewhere]);
    const heldElsewhere = await atBank();
    await db.query(`insert into ops.workflow_marker (kind, subject_id, seq, value, claim) values ('us_banking_entity', $1, 1, 'held', $2)`, [await school(), `simulator:${heldElsewhere}`]);
    for (const account of [linkedElsewhere, heldElsewhere]) {
      const inst = await school();
      expect(await outcome(linkAs(svc(inst, account), inst, OWN, 'taken-0001'))).toBe('IDEMPOTENCY_CONFLICT');
      expect(await banked(inst)).toEqual(NOTHING);
      expect(await audited(inst)).toEqual([]);
    }
  });

  it('the account is one institution\'s once linked: another handed it meanwhile is refused', async () => {
    const inst = await school();
    const account = await atBank();
    await linkAs(svc(inst, account), inst, OWN, 'mine-0001');
    const other = await school();
    expect(await outcome(linkAs(svc(other, account), other, OWN, 'mine-0002'))).toBe('IDEMPOTENCY_CONFLICT');
    expect(await banked(other)).toEqual(NOTHING);
  });

  it('an account another institution takes hold of while the bank is being read is not linked here', async () => {
    const [inst, other] = [await school(), await school()];
    const account = await atBank();
    const real = sim(host).account.bind(sim(host));
    const read = vi.spyOn(sim(host), 'account').mockImplementationOnce(async (ref) => {
      const answer = await real(ref);
      // Held after the account was read and before this link holds it.
      vi.spyOn(db, 'transaction').mockImplementationOnce(async (fn) => {
        vi.mocked(db.transaction).mockRestore();
        await db.query(`insert into ops.workflow_marker (kind, subject_id, seq, value, claim) values ('us_banking_entity', $1, 1, 'held', $2)`, [other, `simulator:${account}`]);
        return db.transaction(fn);
      });
      return answer;
    });
    expect(await outcome(linkAs(svc(inst, account), inst, OWN, 'taken-late-0001'))).toBe('IDEMPOTENCY_CONFLICT');
    expect([await rows(inst), await refs(inst)]).toEqual([[], []]);
    read.mockRestore();
  });

  it('an institution that already has an account linked is left as it is', async () => {
    const inst = await school();
    await linkAs(main.services.usBanking, inst, { holder: 'institution', usEntity: OHR_ENTITY }, 'already-0001', IP);
    const before = await refs(inst);
    const read = vi.spyOn(sim(host), 'account');
    const account = await atBank();
    const again = await linkAs(svc(inst, account), inst, OWN, 'already-0002', IP);
    expect(again).toMatchObject({ status: 'pending', formUrl: expect.any(String) });
    expect(read).not.toHaveBeenCalled();
    expect(await refs(inst)).toEqual(before);
    expect(await rows(inst)).toHaveLength(1);
    expect((await audited(inst)).at(-1)!.reason).toBe('US banking: institution');
    read.mockRestore();
  });

  it('an institution linked while the bank was being read behaves as any linked one', async () => {
    const inst = await school();
    const account = await atBank();
    const real = sim(host).account.bind(sim(host));
    const read = vi.spyOn(sim(host), 'account').mockImplementationOnce(async (ref) => {
      const answer = await real(ref);
      await linkAs(main.services.usBanking, inst, { holder: 'institution', usEntity: OHR_ENTITY }, 'meanwhile-0001', IP);
      return answer;
    });
    expect(await linkAs(svc(inst, account), inst, OWN, 'meanwhile-0002', IP)).toMatchObject({ status: 'pending', formUrl: expect.any(String) });
    expect((await refs(inst))[0]!.external_id).not.toBe(account);
    expect((await audited(inst)).at(-1)!.reason).toBe('US banking: institution');
    read.mockRestore();
  });

  it('a platform link of the named institution is the usual sub-account', async () => {
    const inst = await school();
    const account = await atBank();
    const read = vi.spyOn(sim(host), 'account');
    expect(await outcome(linkAs(svc(inst, account), inst, { holder: 'platform' }, 'as-platform-0001'))).toBe('VALIDATION_FAILED');
    expect(read).not.toHaveBeenCalled();
    expect([await rows(inst), await refs(inst)]).toEqual([[], []]);
    read.mockRestore();
  });
});

// T-0069: the address recorded for the bank application is the requester's, whichever ALB the request came through.
describe('the requester\'s address behind the load balancers (T-0069)', () => {
  const of = (xff: string | undefined) => clientIp({ headers: xff === undefined ? {} : { 'x-forwarded-for': xff } } as unknown as HttpRequest);

  it('a direct client is the last entry the internet-facing ALB appended; anything the client put before it is ignored', () => {
    expect(of('198.51.100.4')).toBe('198.51.100.4');
    expect(of('203.0.113.99, 198.51.100.4')).toBe('198.51.100.4');
    expect(of('2001:db8::7')).toBe('2001:db8::7');
  });

  it('a link relayed by the console records the staff member, not the NAT gateway or the console task', () => {
    // The console forwards the staff member's address, the internal ALB appends the console task's private one.
    expect(of('198.51.100.4, 10.20.3.7')).toBe('198.51.100.4');
    expect(of('2001:db8::7, fd00::17')).toBe('2001:db8::7');
  });

  it('a client cannot make the API skip its own address: a private entry anywhere but last is not a hop', () => {
    expect(of('10.0.0.5, 198.51.100.4')).toBe('198.51.100.4');
    expect(of('198.51.100.9, 10.0.0.5, 198.51.100.4')).toBe('198.51.100.4');
  });

  it('skips one internal hop only, and never records a private address', () => {
    expect(of('198.51.100.9, 10.0.0.5, 10.1.1.1')).toBeUndefined();
    expect(of('10.1.1.1')).toBeUndefined();
    expect(of('127.0.0.1')).toBeUndefined();
    expect(of('172.16.0.1, 172.31.255.255')).toBeUndefined();
    expect(of('::ffff:192.168.1.1')).toBeUndefined();
    expect(of('')).toBeUndefined();
    expect(of(undefined)).toBeUndefined();
    expect(of('not-an-ip')).toBeUndefined();
    expect(of('198.51.100.4, junk')).toBeUndefined();
  });
});

describe('TST-AUTH-003: the 24-hour recovery hold covers linking a US bank account (T-1887)', () => {
  // The last minute of a hold: it started RECOVERY_HOLD_MS before `until`.
  const started = NOW.getTime() + 60_000 - RECOVERY_HOLD_MS;
  const until = new Date(started + RECOVERY_HOLD_MS);
  const before = new Date(until.getTime() - 1);
  const HELD = uuidv7(NOW);
  beforeAll(async () => {
    const s = main.services;
    await db.query(`insert into org.institution (id, name, market) values ($1, 'Held School', 'IL')`, [HELD]);
    await person(main, 'heldAdmin', '+972501240021', ['member', 'org_admin']);
    const who = people['heldAdmin']!;
    await db.query(`insert into org.staff (party_id, institution_id, role) values ($1, $2, 'admin')`, [who.partyId, HELD]);
    await s.identity.setRestriction(who.partyId, until.toISOString(), 'otp_recovery');
    const access = (await s.tokens.issue({ partyId: who.partyId, deviceId: 'web-+972501240021', roles: ['member', 'org_admin'] })).accessToken;
    const principal = await s.tokens.verifyAccess(access);
    const su = await s.stepUp.start(principal);
    people['heldAdmin'] = { ...who, access, stepUp: (await s.stepUp.complete(principal, await devices.get('heldAdmin')!.authenticate(su.options))).stepUpToken };
  });
  const written = async () => ({
    events: await rows(HELD),
    refs: await refs(HELD),
    keys: (await db.query('select count(*)::int as n from org.us_banking_key')).rows[0],
    audit: (await db.query('select count(*)::int as n from audit.entry')).rows[0],
  });

  it('linking is refused to the last millisecond, writes nothing and calls no provider, and works when the hold ends; reading stays open', async () => {
    const attempt = (at: Date) => call('heldAdmin', 'POST', `/institutions/${HELD}/us-banking`, { holder: 'institution', usEntity: { legalName: 'Held School Friends', ein: '44-5555555' } }, { key: 'held-link-0001', at });
    const calls = [vi.spyOn(sim(host), 'createEntity'), vi.spyOn(sim(host), 'createSubAccount'), vi.spyOn(sim(host), 'startApplication')];
    const untouched = await written();
    for (const at of [NOW, before]) expect(await attempt(at)).toMatchObject({ status: 403, body: { code: 'RECOVERY_HOLD', restrictedUntil: until.toISOString() } });
    for (const c of calls) expect(c).not.toHaveBeenCalled();
    expect(await written()).toEqual(untouched);
    expect((await status('heldAdmin', HELD)).status).toBe(200);
    expect(await attempt(until)).toMatchObject({ status: 201, body: { status: 'pending' } });
    expect(calls[0]).toHaveBeenCalledTimes(1);
    for (const c of calls) c.mockRestore();
  });
});
