// TST-WAL-002, TST-WAL-003 (T-1450, REQ-WAL-002, REQ-WAL-003): the app's hosted loads take the payer from the per-diem owner (`admit` once, then
// the enrolment is pinned to the transfer by a `load_hosted_enrolment` marker, and `pull` reads only the pinned owner ref), and a funding binding
// named `crowded` is hosted only, refused in `begin` before any transfer on POST /loads, auto-reload and the institution ACH pull.
// Real `createApp` over simulators in PGlite; the per-diem binding is a test one (`MemberAccountSimulator` under `simulator`).
import { randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { money, Secret, uuidv7 } from '@zuz/domain';
import { FundingError, FundingSimulator, fixedClock, InstitutionBankingSimulator, isFundingAccountPort, MemberAccountSimulator, PORTS, SIM_OTP_CODE, SimPasskeyDevice, type AdvanceableClock } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { PostgresIdentityRepository } from '../auth/pg-repository.ts';
import { generateSigningKey, type SigningKey } from '../auth/tokens.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { InstitutionAch } from '../institutions/ach.ts';
import { linkRef } from '../ops/external-ref.ts';
import { getMarker } from '../ops/workflow-marker.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { decideKyb } from '../test-institution.ts';
import { PERDIEM_ACCOUNT_REF, PERDIEM_OWNER_REF } from './member-accounts.ts';
import { parse } from './load-pricing.ts';
import { settleKey } from './loads.ts';

const T = new Date('2026-11-03T10:00:00Z');
const USD_100 = { minor: '10000', currency: 'USD' };
const XFF = '198.51.100.20, 203.0.113.7';
const MARKER = 'load_hosted_enrolment';
const PROVIDER = 'simulator';
let db: TestDatabase;
let signingKey: SigningKey;
const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
let seq = 0;
// One bank simulator for every rig: its entity refs stay unique across apps that share one database (ops.external_ref is keyed on them).
const bank = new InstitutionBankingSimulator(fixedClock(T.toISOString()));
// Likewise one funding simulator: a vendor load id is linked once per provider in ops.external_ref.
const funding = new FundingSimulator(fixedClock(T.toISOString()));

interface Member {
  partyId: string;
  access: string;
  stepUp: string;
}
interface Rig {
  app: App;
  host: SimulatorHost;
}

async function build(o: { crowded?: boolean; perDiem?: boolean; flags?: Record<string, boolean> } = {}): Promise<Rig> {
  const host = new SimulatorHost(fixedClock(T.toISOString()) as AdvanceableClock);
  host.registry.register('institution-banking', PROVIDER, () => bank);
  host.registry.register('funding', PROVIDER, () => funding);
  if (o.perDiem !== false) {
    host.registry.register('member-account', PROVIDER, () => new MemberAccountSimulator());
    host.registry.bind({ capability: 'member-account', market: 'US', provider: PROVIDER, mode: 'sim' });
  }
  if (o.crowded) {
    host.registry.register('funding', 'crowded', () => funding);
    host.registry.bind({ capability: 'funding', market: 'US', provider: 'crowded', mode: 'sim' });
  }
  const flags = { 'wallet.enabled': true, 'funding.ach': true, 'institutions.usBanking': true, 'institutions.deposits': true, ...o.flags };
  const app = createApp({ db, registry: host.registry, market: 'US', signingKey, issuer: 'https://api.zuz.example', clock: () => T, flags: new StaticFlags(undefined, flags), pii, identity: new PostgresIdentityRepository(db, pii) });
  return { app, host };
}

async function register(r: Rig): Promise<Member> {
  const s = r.app.services;
  const n = seq++;
  const started = await s.otp.start({ phone: `+1212555${String(6000 + n)}`, locale: 'en' });
  const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const device = new SimPasskeyDevice();
  const r1 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: `dev-w-${n}`, deviceName: 'Dana' });
  const r2 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: `dev-w-${n}`, deviceName: 'Dana', response: await device.register(r1.options!) });
  const access = r2.tokens!.accessToken;
  const principal = await s.tokens.verifyAccess(access);
  const su = await s.stepUp.start(principal);
  return { partyId: principal.partyId, access, stepUp: (await s.stepUp.complete(principal, await device.authenticate(su.options))).stepUpToken };
}

const post = (r: Rig, m: Member, body: Record<string, unknown>, key: string) =>
  dispatch(r.app, {
    method: 'POST',
    url: '/v1/loads',
    headers: { authorization: `Bearer ${m.access}`, 'idempotency-key': key, 'x-step-up': m.stepUp, 'x-forwarded-for': XFF },
    rawBody: JSON.stringify({ memberPartyId: m.partyId, amount: USD_100, method: 'hosted', consent: true, ...body }),
    now: T,
  });
const hosted = (r: Rig, m: Member, key: string, body: Record<string, unknown> = {}) => post(r, m, body, key);

/** An institution whose own US entity is approved with KYB open, so `perDiemHome` resolves (as per-diem-home.test.ts sets it up). */
async function institution(r: Rig): Promise<string> {
  const id = uuidv7(T);
  const n = seq++;
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'US')`, [id]);
  await decideKyb(db, id);
  const banking = r.app.services.usBanking;
  await banking.link(id, uuidv7(T), { holder: 'institution', usEntity: { legalName: `ent_ok Friends ${n}`, ein: '12-3456789' } }, `own-link-${n}-0001`, '198.51.100.4', T);
  const ref = (await banking.account(id))!.ref!;
  await banking.onProviderApplication(ref, bank.decide(ref), T);
  return id;
}

/** An enrolment of the payer with its stored per-diem refs; `owner` is the ref `pull` must hand the vendor. */
async function enrol(r: Rig, partyId: string, inst: string, o: { owner?: boolean; account?: boolean } = {}): Promise<{ id: string; owner: string }> {
  const id = uuidv7(T);
  const n = seq++;
  const owner = `o:chap${n}:ct_${n}`;
  await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, 'active')`, [id, inst, partyId]);
  if (o.owner !== false) await linkRef(db, { entityType: PERDIEM_OWNER_REF, entityId: id, provider: PROVIDER, externalId: owner });
  if (o.account !== false) await linkRef(db, { entityType: PERDIEM_ACCOUNT_REF, entityId: id, provider: PROVIDER, externalId: `d:chap${n}:ac_${n}` });
  return { id, owner };
}

const transferOf = async (r: Rig, key: string) => r.app.services.transfers.byKey(key);
const count = async (sql: string, args: unknown[]) => Number((await db.query<{ n: string }>(sql, args)).rows[0]!.n);
const transfersOf = (party: string) => count(`select count(*) as n from ops.transfer where from_party_id = $1`, [party]);
const markersOf = (transferId: string) => count(`select count(*) as n from ops.workflow_marker where kind = $1 and subject_id = $2`, [MARKER, transferId]);
const vendorLoadOf = async (transferId: string) => (await db.query<{ external_id: string }>(`select external_id from ops.external_ref where entity_type = 'transfer' and entity_id = $1`, [transferId])).rows[0]?.external_id;
const available = async (r: Rig, party: string) => (await r.app.services.accounts.purses(party)).find((p) => p.currency === 'USD')!.available.minor;
const journals = (key: string) => count(`select count(*) as n from ledger.journal where idempotency_key = $1`, [settleKey(key)]);
const anyTransferFor = (key: string) => count(`select count(*) as n from ops.transfer where idempotency_key = $1`, [key]);

beforeAll(async () => {
  db = await createTestDatabase();
  signingKey = await generateSigningKey();
}, 60_000);
afterAll(async () => db.close());
// A spy never outlives its test: one funding simulator serves every rig.
afterEach(() => {
  vi.restoreAllMocks();
});

describe('W1 the simulator app takes a hosted load (T-1450)', () => {
  it('201 requires_action with the page; the vendor saw the stored owner ref and the connection IP; submitted, linked, no journal, marker holds the enrolment', async () => {
    const r = await build();
    const m = await register(r);
    const e = await enrol(r, m.partyId, await institution(r));
    const create = vi.spyOn(funding, 'createLoad');
    const res = await hosted(r, m, 'w1-hosted-0001');
    expect(res.status).toBe(201);
    const view = res.body as { id: string; state: string; action: { url: string } };
    expect(view).toMatchObject({ state: 'requires_action', action: { type: 'payment_page', url: `https://pay.simulator.invalid/${(await vendorLoadOf(view.id))!}` } });
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0]![0]).toMatchObject({ customerId: e.owner, method: 'hosted', hosted: { payerIp: '203.0.113.7' } });
    const t = (await transferOf(r, 'w1-hosted-0001'))!;
    expect(t.state).toBe('submitted');
    expect(await vendorLoadOf(t.id)).toBeDefined();
    expect(await journals('w1-hosted-0001')).toBe(0);
    expect(await getMarker(db, MARKER, t.id)).toBe(e.id);
  });
});

describe('W2 refusals before anything is made (T-1450)', () => {
  let r: Rig;
  let create: ReturnType<typeof vi.spyOn>;
  beforeAll(async () => {
    r = await build();
  }, 60_000);
  beforeEach(() => {
    create = vi.spyOn(funding, 'createLoad');
  });
  const refused = async (m: Member, key: string, code: string, message?: string, extra?: Record<string, unknown>) => {
    const res = await hosted(r, m, key);
    expect(res.body).toMatchObject({ code, ...(message ? { detail: message } : {}), ...extra });
    expect(await transfersOf(m.partyId)).toBe(0);
    expect(await anyTransferFor(key)).toBe(0);
    expect(create).not.toHaveBeenCalled();
  };

  it('no per-diem refs, and an owner ref with no account ref: FEATURE_OFF', async () => {
    const none = await register(r);
    await refused(none, 'w2-none-0001', 'FEATURE_OFF', 'Your per-diem account is not set up');
    await enrol(r, none.partyId, await institution(r), { owner: false, account: false });
    await refused(none, 'w2-none-0002', 'FEATURE_OFF', 'Your per-diem account is not set up');
    const refusedOwner = await register(r);
    await enrol(r, refusedOwner.partyId, await institution(r), { account: false });
    await refused(refusedOwner, 'w2-owner-0001', 'FEATURE_OFF', 'Your per-diem account is not set up');
  });

  it('two enrolments with accounts: 422 with enrolmentRequired', async () => {
    const m = await register(r);
    await enrol(r, m.partyId, await institution(r));
    await enrol(r, m.partyId, await institution(r));
    const res = await hosted(r, m, 'w2-two-0001');
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ code: 'VALIDATION_FAILED', detail: 'Choose the institution to pay into', enrolmentRequired: true });
    expect(await transfersOf(m.partyId)).toBe(0);
    expect(create).not.toHaveBeenCalled();
  });

  it('the institution\'s KYB no longer open: FEATURE_OFF naming no institution', async () => {
    const m = await register(r);
    const inst = await institution(r);
    await enrol(r, m.partyId, inst);
    await decideKyb(db, inst, 'rejected');
    await refused(m, 'w2-kyb-0001', 'FEATURE_OFF', 'Per-diem accounts are not available for this institution');
    expect(JSON.stringify((await hosted(r, m, 'w2-kyb-0002')).body)).not.toContain(inst);
  });

  it('a closed member is FORBIDDEN, unchanged', async () => {
    const m = await register(r);
    await enrol(r, m.partyId, await institution(r));
    expect((await db.query(`update identity.user_account set status = 'closed' where party_id = $1`, [m.partyId])).rowCount).toBe(1);
    await refused(m, 'w2-closed-0001', 'FORBIDDEN');
  });
});

describe('W3 a begun load is not re-admitted (T-1450)', () => {
  let r: Rig;
  beforeAll(async () => {
    r = await build();
  }, 60_000);

  it('a linked load replays and settles after a second enrolment and a KYB closure, with admit never called again', async () => {
    const m = await register(r);
    const first = await institution(r);
    await enrol(r, m.partyId, first);
    const key = 'w3-linked-0001';
    const view = (await hosted(r, m, key)).body as { id: string; action: { url: string } };
    const loadId = (await vendorLoadOf((await transferOf(r, key))!.id))!;
    await enrol(r, m.partyId, await institution(r));
    await decideKyb(db, first, 'rejected');
    const admit = vi.spyOn((r.app.services.loads as unknown as { d: { hostedPayer: { admit(p: string): Promise<string> } } }).d.hostedPayer, 'admit');
    const replay = await hosted(r, m, key);
    expect(replay.status).toBe(201);
    expect(replay.body).toMatchObject({ id: view.id, state: 'requires_action', action: { url: view.action.url } });
    expect(admit).not.toHaveBeenCalled();
    funding.payHosted(loadId, 'card');
    expect((await hosted(r, m, key)).body).toMatchObject({ state: 'settled' });
    expect(await journals(key)).toBe(1);
    expect(await available(r, m.partyId)).toBe(10_000n);
    expect(admit).not.toHaveBeenCalled();
    // A new key after the closure and the second enrolment is refused as W2 says (two enrolments with accounts).
    expect((await hosted(r, m, 'w3-linked-0002')).status).toBe(422);
  });

  it('an unlinked load pulls again with the SAME pinned owner ref after the KYB closed; a new key is refused', async () => {
    const m = await register(r);
    const inst = await institution(r);
    const e = await enrol(r, m.partyId, inst);
    const key = 'w3-unlinked-0001';
    const create = vi.spyOn(funding, 'createLoad');
    create.mockRejectedValueOnce(new FundingError('PROVIDER_UNAVAILABLE', 'down'));
    expect((await hosted(r, m, key)).body).toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    const t = (await transferOf(r, key))!;
    expect(t.state).toBe('submitted');
    expect(await vendorLoadOf(t.id)).toBeUndefined();
    expect(await getMarker(db, MARKER, t.id)).toBe(e.id);
    await decideKyb(db, inst, 'rejected');
    const replay = await hosted(r, m, key);
    expect(replay.status).toBe(201);
    expect(replay.body).toMatchObject({ state: 'requires_action' });
    expect(create.mock.calls.at(-1)![0]).toMatchObject({ customerId: e.owner });
    expect(await vendorLoadOf(t.id)).toBeDefined();
    expect((await hosted(r, m, 'w3-unlinked-0002')).body).toMatchObject({ code: 'FEATURE_OFF' });
  });

  it('a mismatched request pins nothing; the matching one pins its own enrolment', async () => {
    const m = await register(r);
    const other = await register(r);
    const mine = await enrol(r, m.partyId, await institution(r));
    await enrol(r, other.partyId, await institution(r));
    const key = 'w3-mismatch-0001';
    // A run that stopped after the create: a transfer for the payer at $100 with no family or enrolment marker.
    const seeded = await r.app.services.transfers.create({ idempotencyKey: key, kind: 'load', fromPartyId: m.partyId, toPartyId: m.partyId, amount: money(10_000n, 'USD') }, T);
    expect((await hosted(r, m, key, { amount: { minor: '5000', currency: 'USD' } })).status).toBe(409);
    expect((await hosted(r, other, key)).status).toBe(409);
    expect(await markersOf(seeded.id)).toBe(0);
    const ok = await hosted(r, m, key);
    expect(ok.status).toBe(201);
    expect(ok.body).toMatchObject({ state: 'requires_action' });
    expect(await getMarker(db, MARKER, seeded.id)).toBe(mine.id);
  });
});

describe('W4 hosted only, before any transfer, on all three paths (T-1450)', () => {
  let r: Rig;
  let create: ReturnType<typeof vi.spyOn>;
  const NOT_SUPPORTED = { code: 'VALIDATION_FAILED', detail: 'This funding method is not supported' };
  beforeAll(async () => {
    r = await build({ crowded: true });
  }, 60_000);
  beforeEach(() => {
    create = vi.spyOn(funding, 'createLoad');
  });

  it('POST /loads with card is refused with no transfer and no createLoad; hosted still goes', async () => {
    const m = await register(r);
    await enrol(r, m.partyId, await institution(r));
    const res = await post(r, m, { method: 'card', paymentMethodId: 'pm_ok' }, 'w4-card-0001');
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject(NOT_SUPPORTED);
    expect(await anyTransferFor('w4-card-0001')).toBe(0);
    expect(create).not.toHaveBeenCalled();
    const ok = await hosted(r, m, 'w4-hosted-0001');
    expect(ok.status).toBe(201);
    expect(ok.body).toMatchObject({ state: 'requires_action' });
  });

  it('auto-reload on a due card rule is refused before a transfer; its window still advances', async () => {
    const m = await register(r);
    const wallet = (await r.app.services.accounts.purses(m.partyId)).find((p) => p.currency === 'USD')!.id;
    await r.app.services.autoReload.set(m.partyId, wallet, { threshold: { minor: '5000', currency: 'USD' }, target: { minor: '20000', currency: 'USD' }, method: 'card', paymentMethodId: 'pm_saved_1' }, T);
    const rule = (await r.app.services.autoReload.byAccount(wallet))!;
    await expect(r.app.services.autoReload.attempt(rule, T)).rejects.toMatchObject({ code: 'VALIDATION_FAILED', message: 'This funding method is not supported' });
    expect(await transfersOf(m.partyId)).toBe(0);
    expect(create).not.toHaveBeenCalled();
    expect((await r.app.services.autoReload.byAccount(wallet))!.lastAttemptAt).toBeDefined();
  });

  it('the institution ACH pull is refused before a transfer; its audit row is written (accepted, AMENDED 12)', async () => {
    const inst = await institution(r);
    const ach = new InstitutionAch({ db, loads: r.app.services.loads, transfers: r.app.services.transfers, accounts: r.app.services.accounts, flags: r.app.services.flags, kyb: r.app.services.kybGate, audit: r.app.services.audit });
    const staff = await register(r);
    await expect(ach.pull(inst, { partyId: staff.partyId }, { amount: USD_100, paymentMethodId: 'pm_bank' }, 'w4-ach-0001', T)).rejects.toMatchObject({ code: 'VALIDATION_FAILED', message: 'This funding method is not supported' });
    expect(await anyTransferFor(`ach-pull:${inst}:w4-ach-0001`)).toBe(0);
    expect(create).not.toHaveBeenCalled();
    expect(await count(`select count(*) as n from audit.entry where action = 'institution.ach_pull' and subject = $1`, [`institution:${inst}`])).toBe(1);
  });

  it('a transfer begun before hostedOnly replays without the refusal', async () => {
    const m = await register(r);
    const key = 'w4-seeded-0001';
    await r.app.services.transfers.create({ idempotencyKey: key, kind: 'load', fromPartyId: m.partyId, toPartyId: m.partyId, amount: money(10_000n, 'USD') }, T);
    const res = await post(r, m, { method: 'card', paymentMethodId: 'pm_ok' }, key);
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ state: 'settled' });
    expect(await anyTransferFor(key)).toBe(1);
  });
});

describe('W5 pins (T-1450)', () => {
  it('funding.ach off: hosted is FEATURE_OFF "Payment-page loads are not enabled"', async () => {
    const r = await build({ flags: { 'funding.ach': false } });
    const m = await register(r);
    await enrol(r, m.partyId, await institution(r));
    expect((await hosted(r, m, 'w5-ach-off-0001')).body).toMatchObject({ code: 'FEATURE_OFF', detail: 'Payment-page loads are not enabled' });
  });

  it('wallet.enabled off: every load is "The wallet is not enabled"', async () => {
    const r = await build({ flags: { 'wallet.enabled': false } });
    const m = await register(r);
    expect((await hosted(r, m, 'w5-wallet-off-1')).body).toMatchObject({ code: 'FEATURE_OFF', detail: 'The wallet is not enabled' });
    expect((await post(r, m, { method: 'card', paymentMethodId: 'pm_ok' }, 'w5-wallet-off-2')).body).toMatchObject({ code: 'FEATURE_OFF', detail: 'The wallet is not enabled' });
  });

  it('no member-account binding: hosted is FEATURE_OFF "Hosted loads are not enabled" (T-1430 H8)', async () => {
    const r = await build({ perDiem: false });
    const m = await register(r);
    expect((await hosted(r, m, 'w5-nobinding-01')).body).toMatchObject({ code: 'FEATURE_OFF', detail: 'Hosted loads are not enabled' });
  });

  it('the plain simulator app answers a card load, an auto-reload and an ACH pull as today', async () => {
    const r = await build();
    const m = await register(r);
    expect(await post(r, m, { method: 'card', paymentMethodId: 'pm_ok' }, 'w5-card-0001')).toMatchObject({ status: 201, body: { state: 'settled' } });
    const wallet = (await r.app.services.accounts.purses(m.partyId)).find((p) => p.currency === 'USD')!.id;
    await r.app.services.autoReload.set(m.partyId, wallet, { threshold: { minor: '50000', currency: 'USD' }, target: { minor: '60000', currency: 'USD' }, method: 'card', paymentMethodId: 'pm_ok' }, T);
    const attempt = await r.app.services.autoReload.attempt((await r.app.services.autoReload.byAccount(wallet))!, T);
    expect(attempt.outcome).toBe('loaded');
    const inst = await institution(r);
    const ach = new InstitutionAch({ db, loads: r.app.services.loads, transfers: r.app.services.transfers, accounts: r.app.services.accounts, flags: r.app.services.flags, kyb: r.app.services.kybGate, audit: r.app.services.audit });
    expect(await ach.pull(inst, { partyId: m.partyId }, { amount: USD_100, paymentMethodId: 'pm_bank' }, 'w5-ach-0001', T)).toMatchObject({ state: 'on_hold' });
  });

  it('no binding in the test registries is a FundingAccountPort', async () => {
    for (const r of [await build(), await build({ crowded: true })]) {
      for (const capability of [...PORTS.map((p) => p.capability), 'member-account', 'member-card']) {
        if (!r.host.registry.bindingFor(capability, 'US')) continue;
        expect(isFundingAccountPort(r.host.registry.resolve<unknown>(capability, 'US')), capability).toBe(false);
      }
    }
  });
});

describe('choose the enrolment (T-1780): TST-WAL-002 a payment-page load goes through the enrolment the payer names', () => {
  const UNKNOWN = '00000000-0000-4000-8000-000000000001';
  let r: Rig;
  let create: ReturnType<typeof vi.spyOn>;
  beforeAll(async () => {
    r = await build();
  }, 60_000);
  beforeEach(() => {
    create = vi.spyOn(funding, 'createLoad');
  });
  /** A refusal leaves nothing: no transfer (of the payer, or under the key), no marker and no provider call. */
  const refused = async (m: Member, key: string, body: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const markers = () => count('select count(*) as n from ops.workflow_marker', []);
    const [before, transfers] = [await markers(), await transfersOf(m.partyId)];
    const res = await post(r, m, body, key);
    expect(res.status).toBe(422);
    expect(await transfersOf(m.partyId)).toBe(transfers);
    expect(await anyTransferFor(key)).toBe(0);
    expect(await markers()).toBe(before);
    expect(create).not.toHaveBeenCalled();
    // The trace id is random per request; the rest is the answer.
    const { traceId, ...answer } = res.body as Record<string, unknown>;
    expect(traceId).toBeTypeOf('string');
    return answer;
  };

  it('two enrolments: each id loads through its own owner and is pinned; no id is refused as before', async () => {
    const m = await register(r);
    const a = await enrol(r, m.partyId, await institution(r));
    const b = await enrol(r, m.partyId, await institution(r));
    expect(await refused(m, 't1780-none-0001', {})).toMatchObject({ code: 'VALIDATION_FAILED', detail: 'Choose the institution to pay into', enrolmentRequired: true });
    for (const [e, key] of [[a, 't1780-two-a-01'], [b, 't1780-two-b-01']] as const) {
      create.mockClear();
      const res = await hosted(r, m, key, { enrolmentId: e.id });
      expect(res).toMatchObject({ status: 201, body: { state: 'requires_action' } });
      expect(create).toHaveBeenCalledTimes(1);
      expect(create.mock.calls[0]![0]).toMatchObject({ customerId: e.owner, method: 'hosted' });
      expect(await getMarker(db, MARKER, (await transferOf(r, key))!.id)).toBe(e.id);
    }
  });

  it('one enrolment: no id, its own id and the same id in capitals all load through it; the capitals replay', async () => {
    const m = await register(r);
    const e = await enrol(r, m.partyId, await institution(r));
    const upper = { enrolmentId: e.id.toUpperCase() };
    for (const [body, key] of [[{}, 't1780-one-00001'], [{ enrolmentId: e.id }, 't1780-one-00002'], [upper, 't1780-one-00003']] as const) {
      expect((await hosted(r, m, key, body)).status).toBe(201);
      expect(create.mock.calls.at(-1)![0]).toMatchObject({ customerId: e.owner });
    }
    expect(await hosted(r, m, 't1780-one-00003', upper)).toMatchObject({ status: 201, body: { id: (await transferOf(r, 't1780-one-00003'))!.id } });
    expect(create).toHaveBeenCalledTimes(3);
  });

  it('every id that is not a usable enrolment of the payer answers one and the same problem body', async () => {
    const m = await register(r);
    const other = await register(r);
    const inst = await institution(r);
    await enrol(r, m.partyId, inst);
    const theirs = await enrol(r, other.partyId, inst);
    const inStatus = async (status: 'invited' | 'declined' | 'removed') => {
      const e = await enrol(r, m.partyId, await institution(r));
      await db.query(`update org.member set status = $2 where id = $1`, [e.id, status]);
      return e.id;
    };
    const [invited, declined, removed] = [await inStatus('invited'), await inStatus('declined'), await inStatus('removed')];
    const noAccount = await enrol(r, m.partyId, await institution(r), { account: false });
    const noOwner = await enrol(r, m.partyId, await institution(r), { owner: false });
    const ids = { unknown: UNKNOWN, theirs: theirs.id, invited, declined, removed, noAccount: noAccount.id, noOwner: noOwner.id };
    const bodies: Record<string, unknown>[] = [];
    for (const [name, id] of Object.entries(ids)) bodies.push(await refused(m, `t1780-same-${name}`, { enrolmentId: id }));
    expect(bodies[0]).toMatchObject({ code: 'VALIDATION_FAILED', field: 'enrolmentId' });
    expect(bodies[0]).not.toHaveProperty('enrolmentRequired');
    for (const b of bodies) expect(b).toStrictEqual(bodies[0]);
    // A payer with no usable enrolment at all is answered the same.
    expect(await refused(await register(r), 't1780-same-nobody', { enrolmentId: theirs.id })).toStrictEqual(bodies[0]);
  });

  it('the institution check still follows for the payer\'s own enrolment', async () => {
    const m = await register(r);
    const inst = await institution(r);
    const closed = await enrol(r, m.partyId, inst);
    const open = await enrol(r, m.partyId, await institution(r));
    await decideKyb(db, inst, 'rejected');
    expect((await hosted(r, m, 't1780-kyb-00001', { enrolmentId: closed.id })).body).toMatchObject({ code: 'FEATURE_OFF', detail: 'Per-diem accounts are not available for this institution' });
    expect(await transfersOf(m.partyId)).toBe(0);
    expect(create).not.toHaveBeenCalled();
    expect((await hosted(r, m, 't1780-kyb-00002', { enrolmentId: open.id })).status).toBe(201);
  });

  it('an id with any other method, and a value that is not a uuid, are 422 on the field', async () => {
    const m = await register(r);
    const e = await enrol(r, m.partyId, await institution(r));
    for (const method of ['card', 'apple_pay', 'google_pay', 'ach']) expect(await refused(m, `t1780-${method}-1`, { method, paymentMethodId: 'pm_ok', enrolmentId: e.id })).toMatchObject({ code: 'VALIDATION_FAILED', field: 'enrolmentId' });
    let n = 0;
    for (const bad of ['', 'not-a-uuid', `${e.id}0`, ` ${e.id}`, 7, null, true, [e.id], { id: e.id }]) expect(await refused(m, `t1780-bad-${n++}-01`, { enrolmentId: bad }), JSON.stringify(bad)).toMatchObject({ code: 'VALIDATION_FAILED', field: 'enrolmentId' });
  });

  it('hosted loads that go through no enrolment refuse an id', async () => {
    const parsed = (enrolmentId?: string) =>
      parse({ flags: new StaticFlags(undefined, { 'funding.ach': true }), memberships: r.app.services.memberships, fundingAccounts: {} as never, details: { read: async () => undefined } }, UNKNOWN, { memberPartyId: UNKNOWN, amount: USD_100, method: 'hosted', consent: true, ...(enrolmentId ? { enrolmentId } : {}) });
    await expect(parsed()).resolves.toMatchObject({ method: 'hosted' });
    await expect(parsed(UNKNOWN)).rejects.toMatchObject({ code: 'VALIDATION_FAILED', extra: { field: 'enrolmentId' } });
  });
});
