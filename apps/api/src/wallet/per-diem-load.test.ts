// TST-WAL-016, TST-WAL-003 (T-2087): a hosted load on the per-diem rail is collected, held, topped up once and settled, with no Zuz journal. The real
// `createApp` over simulators in PGlite: the request and the webhooks through `dispatch`, the per-diem read at the bank as bigint. The worker's sweep
// and release job are played by `sweep` and `releaseJob` (the same calls on LoadService). The row locks are proven in per-diem-load.pg.test.ts.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Secret, uuidv7 } from '@zuz/domain';
import { FundingError, FundingSimulator, fixedClock, InstitutionBankingSimulator, MemberAccountError, MemberAccountSimulator, SIM_OTP_CODE, SimPasskeyDevice, type AdvanceableClock, type Load, type MoveInput, type MoveResult, type MoveStatusView } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { PostgresIdentityRepository } from '../auth/pg-repository.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags, type FeatureFlags } from '../billing/capabilities.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import type { Database, SqlClient } from '../db.ts';
import { linkRef } from '../ops/external-ref.ts';
import { getMarker } from '../ops/workflow-marker.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { decideKyb } from '../test-institution.ts';
import { returnedCaseKey } from './load-cases.ts';
import { applyVendorState, HELD_RECHECK_MS } from './loads.ts';
import { PERDIEM_ACCOUNT_REF, PERDIEM_OWNER_REF } from './member-accounts.ts';
import { arrived, FEE_CASE_AFTER_MS, RAIL_RECHECK_MS } from './per-diem-load.ts';
import { ENROLMENT_MARKER, isPerDiemRail, mayHaveToppedUp, RETRY_AFTER_MS, RETURNED_MARKER, SEND_MARKER, topUpCaseKey, topUpKey } from './per-diem-topup.ts';

const T = new Date('2026-12-28T10:00:00Z');
const MIN = 60_000;
const DAY = 86_400_000;
const later = (ms: number) => new Date(T.getTime() + ms);
/** Past the simulator's bank hold: three business days. */
const DUE = later(4 * DAY);
const PROVIDER = 'simulator';
const RAIL_FLAGS = ['wallet.perDiemLoads', 'wallet.perDiem'];

/** The funding provider: what it reads of one load can be scripted, and it reports a fee as the payment does. */
class Funding extends FundingSimulator {
  reads: string[] = [];
  down = false;
  readonly says = new Map<string, Partial<Load>>();
  override async getLoad(loadId: string): Promise<Load> {
    this.reads.push(loadId);
    if (this.down) throw new FundingError('PROVIDER_UNAVAILABLE', 'no answer');
    return { ...(await super.getLoad(loadId)), ...this.says.get(loadId) };
  }
}
class Bank extends MemberAccountSimulator {
  moves: string[] = [];
  /** Runs before the bank answers the next payment; a throw is an outage. */
  during: (() => Promise<void>) | undefined;
  /** The next payment is made and its answer never arrives. */
  answerLost = false;
  /** What a payment pending at the bank turns out to be, instead of `sent`. */
  ends: MoveStatusView | undefined;
  override async moveStatus(paymentRef: string): Promise<MoveStatusView> {
    return this.ends ?? super.moveStatus(paymentRef);
  }
  override async move(input: MoveInput, key: string): Promise<MoveResult> {
    this.moves.push(key);
    const f = this.during;
    this.during = undefined;
    await f?.();
    const r = await super.move(input, key);
    if (this.answerLost) {
      this.answerLost = false;
      throw new MemberAccountError('PROVIDER_UNAVAILABLE', 'no answer');
    }
    return r;
  }
}
/** Stops the process at the k-th statement or commit from `arm`. */
class Crash extends Error {}
class Stoppable implements Database {
  private left = 0;
  /** Stops once the transaction that ran such a statement has committed. */
  after: ((sql: string, p?: readonly unknown[]) => boolean) | undefined;
  readonly base: Database;
  constructor(base: Database) {
    this.base = base;
  }
  arm(k: number): void {
    this.left = k;
  }
  private tick(): void {
    if (this.left > 0 && --this.left === 0) throw new Crash('stopped');
  }
  private wrap(c: SqlClient): SqlClient {
    return { query: (t, p) => (this.tick(), c.query(t, p)) };
  }
  query: Database['query'] = async (t, p) => (this.tick(), this.base.query(t, p));
  transaction: Database['transaction'] = async (fn) => {
    let last = false;
    const r = await this.base.transaction((tx) => fn(this.wrap({ query: (t, p) => ((last ||= this.after?.(t, p) ?? false), tx.query(t, p)) })));
    if (last) {
      this.after = undefined;
      throw new Crash('stopped');
    }
    this.tick();
    return r;
  };
}

let db: TestDatabase;
let stops: Stoppable;
let app: App;
const banking = new InstitutionBankingSimulator(fixedClock(T.toISOString()));
const funding = new Funding(fixedClock(T.toISOString()));
const bank = new Bank();
const on = new Set<string>();
const defaults = new StaticFlags();
const flags: FeatureFlags = { isOn: (k) => on.has(k), keys: () => defaults.keys() };
let seq = 0;

beforeAll(async () => {
  db = await createTestDatabase();
  stops = new Stoppable(db);
  const host = new SimulatorHost(fixedClock(T.toISOString()) as AdvanceableClock);
  host.registry.register('institution-banking', PROVIDER, () => banking);
  host.registry.register('funding', PROVIDER, () => funding);
  host.registry.register('member-account', PROVIDER, () => bank);
  host.registry.bind({ capability: 'member-account', market: 'US', provider: PROVIDER, mode: 'sim' });
  const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
  app = createApp({ db: stops, registry: host.registry, market: 'US', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => T, flags, pii, identity: new PostgresIdentityRepository(db, pii) });
}, 60_000);
afterAll(() => db.close());
beforeEach(() => {
  bank.during = undefined;
  on.clear();
  for (const f of ['wallet.enabled', 'funding.ach', 'institutions.usBanking', ...RAIL_FLAGS]) on.add(f);
});
const railOff = () => RAIL_FLAGS.forEach((f) => on.delete(f));

// ---- a member, their home and their load ----

interface Member { party: string; headers: Record<string, string>; enrolment: string; home: string; account: string }
async function member(): Promise<Member> {
  const s = app.services;
  const n = ++seq;
  const phone = `+1212555${String(7000 + n)}`;
  const { otpId } = await s.otp.start({ phone, locale: 'en' });
  const { otpSessionToken } = await s.otp.verify({ otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const device = new SimPasskeyDevice();
  const id = { otpSessionToken: otpSessionToken!, deviceId: `dev-r-${n}`, deviceName: 'Noa' };
  const { options } = await s.passkeys.register(id);
  const { tokens } = await s.passkeys.register({ ...id, response: await device.register(options!) });
  const principal = await s.tokens.verifyAccess(tokens!.accessToken);
  const su = await s.stepUp.start(principal);
  const { stepUpToken } = await s.stepUp.complete(principal, await device.authenticate(su.options));

  const [inst, enrolment] = [uuidv7(T), uuidv7(T)];
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'US')`, [inst]);
  await decideKyb(db, inst);
  await s.usBanking.link(inst, uuidv7(T), { holder: 'institution', usEntity: { legalName: `ent_ok Friends ${n}`, ein: '12-3456789' } }, `own-link-${n}-0001`, '198.51.100.4', T);
  const ref = (await s.usBanking.account(inst))!.ref!;
  await s.usBanking.onProviderApplication(ref, banking.decide(ref), T);
  const home = `h:${ref}`;
  const opened = await bank.openAccount({ subjectId: enrolment, homeRef: home, owner: { firstName: 'Noa', lastName: 'Example', email: 'noa@example.test', mobile: '+14155550100' } }, `open-${enrolment}`);
  if (!('accountRef' in opened)) throw new Error('no account');
  await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, 'active')`, [enrolment, inst, principal.partyId]);
  await linkRef(db, { entityType: PERDIEM_OWNER_REF, entityId: enrolment, provider: PROVIDER, externalId: opened.ownerRef });
  await linkRef(db, { entityType: PERDIEM_ACCOUNT_REF, entityId: enrolment, provider: PROVIDER, externalId: opened.accountRef });
  bank.fundHome(home, { minor: 100_000n, currency: 'USD' });
  return { party: principal.partyId, headers: { authorization: `Bearer ${tokens!.accessToken}`, 'x-step-up': stepUpToken, 'x-forwarded-for': '203.0.113.7' }, enrolment, home, account: opened.accountRef };
}
const body = (m: Member, o: Record<string, unknown> = {}) => ({ memberPartyId: m.party, amount: { minor: '2500', currency: 'USD' }, method: 'hosted', consent: true, ...o });
const post = (m: Member, key: string, o: Record<string, unknown> = {}) => dispatch(app, { method: 'POST', url: '/v1/loads', headers: { ...m.headers, 'idempotency-key': key }, rawBody: JSON.stringify(body(m, o)), now: T });

interface World extends Member { id: string; key: string; loadId: string }
const COVERED = { feeMinor: '100', feeCovered: 'true' };
/** A load begun through POST /loads that waits for its payer. */
async function world(o: { fee?: Record<string, string> } = {}): Promise<World> {
  const m = await member();
  const key = `rail-load-${uuidv7()}`;
  const r = await post(m, key);
  expect(r).toMatchObject({ status: 201, body: { state: 'requires_action' } });
  const { id } = r.body as { id: string };
  const w = { ...m, id, key, loadId: (await app.services.loads.vendorLoadOf(id))! };
  funding.says.set(w.loadId, { metadata: o.fee ?? COVERED });
  return w;
}
const set = (w: World, l: Partial<Load>) => void funding.says.set(w.loadId, { ...funding.says.get(w.loadId), ...l });
const returned = (w: World) => set(w, { status: 'failed', failureCode: 'RETURNED' });
/** Paid by bank transfer: held for the hold days, then `succeeded`. */
const paidByBank = (w: World) => (funding.payHosted(w.loadId, 'ach'), funding.settle(w.loadId));
const cleared = (w: World) => funding.settle(w.loadId);

// ---- what moves it ----

const hook = (w: World, status: 'succeeded' | 'failed') => {
  const h = funding.webhookFor(w.loadId, status);
  return dispatch(app, { method: 'POST', url: '/v1/hooks/funding', headers: h.headers, rawBody: h.rawBody, now: T });
};
const read = (w: World, at = T) => app.services.loads.applyVendorLoad(w.loadId, at);
/** The worker's sweep for this load: taken when `stale` returns it, marked, read once and applied. True when it was taken. */
async function sweep(w: World, at: Date): Promise<boolean> {
  const { loads } = app.services;
  const t = (await loads.stale(at, 10 * MIN, 1_000)).find((x) => x.id === w.id);
  if (!t) return false;
  await loads.recordAsked(t.id, at);
  await applyVendorState(loads, t, await funding.getLoad(w.loadId), t.idempotencyKey, at);
  return true;
}
async function releaseJob(w: World, at: Date): Promise<void> {
  const t = (await app.services.transfers.expiredHolds(at)).find((x) => x.id === w.id);
  if (t) await app.services.loads.release(t, at);
}

// ---- what is there after ----

const rows = async <R>(sql: string, args: unknown[] = []) => (await db.query<R>(sql, args)).rows;
const load = async (w: { id: string }) => (await app.services.transfers.get(w.id))!;
const state = async (w: { id: string }) => (await load(w)).state;
const moves = (w: World) => bank.moves.filter((k) => k.startsWith(`topup:${w.id}:`)).length;
const attempt = (w: World) => app.services.transfers.byKey(topUpKey(w.id, 1));
/** Runs the paid load up to the stored `topup_send` marker of its first attempt, and stops there. */
async function beginOnly(w: World): Promise<void> {
  stops.after = (sql, p) => sql.startsWith('insert into ops.workflow_marker') && p?.[0] === SEND_MARKER;
  await expect(read(w)).rejects.toBeInstanceOf(Crash);
  expect([await getMarker(db, SEND_MARKER, w.id, 1), await attempt(w)]).toEqual([expect.any(String), undefined]);
}
const inPerDiem = async (w: World) => (await bank.account(w.account)).balance.minor;
const caseOf = async (key: string) => (await rows<{ kind: string; status: string; payload: Record<string, unknown> }>('select kind, status, payload from ops.case where dedupe_key = $1', [key]))[0];
const cases = async (w: World) => (await rows<{ kind: string }>(`select kind from ops.case where payload->>'transferId' = $1 or payload->>'loadId' in ($1, $2) order by kind`, [w.id, w.loadId])).map((c) => c.kind);
/** The money Zuz books for this member, and the journals that name the load or its top-ups. */
const booked = async (w: World) => {
  const keys = [w.key, topUpKey(w.id, 1), topUpKey(w.id, 2)];
  const journals = await rows(`select 1 from ledger.journal j left join ops.transfer t on t.id = j.transfer_id where t.id = $1 or t.idempotency_key = any($2::text[]) or split_part(j.idempotency_key, ':', 1) = $3`, [w.id, keys, w.key]);
  // Their purses and their pending balances, read from the postings: a liability is a credit.
  const own = await rows<{ s: string }>(`select coalesce(-sum(p.amount_minor), 0)::text as s from ledger.posting p join ledger.account a on a.id = p.account_id where a.owner_party_id = $1`, [w.party]);
  return { journals: journals.length, money: BigInt(own[0]!.s) };
};
const partnerSettlement = async () => (await rows<{ s: string }>(`select coalesce(sum(p.amount_minor), 0)::text as s from ledger.posting p join ledger.account a on a.id = p.account_id where a.type::text = 'partner_settlement'`))[0]!.s;
const NOTHING = { journals: 0, money: 0n };
/** L1's end: settled, topped up once with `net`, and nothing booked. */
const expectDone = async (w: World, net = 2_500n, why = '') => {
  expect([await state(w), await inPerDiem(w), await booked(w), await cases(w)], why).toEqual(['settled', net, NOTHING, []]);
  expect(await rows('select 1 from ops.transfer where idempotency_key like $1', [`topup:${w.id}:%`]), why).toHaveLength(1);
};

describe('a hosted load on the per-diem rail (T-2087, TST-WAL-016, TST-WAL-003)', () => {
  it('L1: a card load is topped up once and settles, with no journal and no purse credit', async () => {
    const w = await world();
    const before = await partnerSettlement();
    expect([await isPerDiemRail(db, w.id), await getMarker(db, ENROLMENT_MARKER, w.id)]).toEqual([true, w.enrolment]);
    funding.payHosted(w.loadId, 'card');
    expect((await post(w, w.key)).body).toMatchObject({ id: w.id, state: 'settled' });
    await expectDone(w);
    expect(moves(w)).toBe(1);
    expect((await app.services.transfers.history(w.id)).map((e) => e.to)).toEqual(['created', 'submitted', 'pending_hold', 'pending', 'settled']);
    for (const again of [() => post(w, w.key), () => hook(w, 'succeeded'), () => read(w), () => sweep(w, later(DAY)), () => releaseJob(w, later(DAY))]) await again();
    await expectDone(w);
    expect([moves(w), await partnerSettlement()]).toEqual([1, before]);
  });

  it('L2: a bank load is held until its date with no payment, then topped up once, whoever comes and how often', async () => {
    const w = await world();
    paidByBank(w);
    await read(w);
    const held = await load(w);
    expect(held).toMatchObject({ state: 'pending_hold', holdReleasesAt: (await funding.getLoad(w.loadId)).holdUntil });
    expect((await post(w, w.key)).body).toMatchObject({ state: 'on_hold', holdUntil: held.holdReleasesAt!.slice(0, 10) });
    cleared(w);
    const justBefore = new Date(Date.parse(held.holdReleasesAt!) - 1);
    for (const early of [() => hook(w, 'succeeded'), () => sweep(w, justBefore), () => releaseJob(w, justBefore), () => app.services.loads.release(held, justBefore)]) await early();
    expect([await state(w), moves(w)]).toEqual(['pending_hold', 0]);
    // The date came and the provider still holds the money: it waits.
    set(w, { status: 'on_hold' });
    await releaseJob(w, DUE);
    expect([await state(w), moves(w)]).toEqual(['pending_hold', 0]);
    set(w, { status: 'succeeded' });
    await releaseJob(w, DUE);
    await expectDone(w);
    await Promise.all([hook(w, 'succeeded'), hook(w, 'succeeded'), sweep(w, DUE), releaseJob(w, DUE)]);
    await expectDone(w);
    expect(moves(w)).toBe(1);
  });

  it('L2: a provider that does not answer after the payment leaves the load held, and the release job goes on', async () => {
    const w = await world();
    const paid = funding.payHosted(w.loadId, 'card');
    funding.down = true;
    const t = await app.services.loads.settle(await load(w), paid, w.key, T).finally(() => (funding.down = false));
    expect([t.state, moves(w)]).toEqual(['pending_hold', 0]);
    await releaseJob(w, T);
    await expectDone(w);
  });

  it('L3: a payment that comes back during the hold fails the load, and nothing is ever sent', async () => {
    for (const by of ['webhook', 'release', 'sweep']) {
      const w = await world();
      paidByBank(w);
      await read(w);
      const held = await load(w);
      returned(w);
      if (by === 'webhook') await hook(w, 'failed');
      else if (by === 'release') await releaseJob(w, DUE);
      else expect(await sweep(w, later(HELD_RECHECK_MS))).toBe(true);
      expect(await load(w), by).toMatchObject({ state: 'failed', failureCode: 'RETURNED' });
      // A release that read the load before it failed, and a payment read as good again, start nothing.
      set(w, { status: 'succeeded' });
      await app.services.loads.release(held, DUE);
      await read(w, DUE);
      expect([await state(w), moves(w), await inPerDiem(w), await booked(w), await cases(w)], by).toEqual(['failed', 0, 0n, NOTHING, []]);
    }
  });

  it('L3: a repeated `succeeded` event of a payment that came back since fails the load', async () => {
    const w = await world();
    funding.payHosted(w.loadId, 'card');
    returned(w);
    await hook(w, 'succeeded');
    expect([await state(w), moves(w)]).toEqual(['failed', 0]);
  });

  it('L4: a payment that comes back while the top-up is unanswered opens one case, and the bank is not asked for it again (T-2270)', async () => {
    // No answer, whether the bank paid it or not: Zuz cannot tell, so it sends nothing more and does not call it unsent.
    for (const paidAtBank of [false, true]) {
      const w = await world();
      funding.payHosted(w.loadId, 'card');
      if (paidAtBank) bank.answerLost = true;
      else bank.during = async () => { throw new MemberAccountError('PROVIDER_UNAVAILABLE', 'no answer'); };
      await read(w);
      const got = await inPerDiem(w);
      expect([await state(w), moves(w), got]).toEqual(['pending', 1, paidAtBank ? 2_500n : 0n]);
      returned(w);
      await read(w);
      expect([await state(w), await caseOf(returnedCaseKey(w.id))]).toMatchObject(['pending', { kind: 'load_returned_after_release', status: 'open', payload: { stage: 'after_topup', failureCode: 'RETURNED', loadId: w.loadId, transferId: w.id } }]);
      // Decided by staff, read again days later, and read as good again: no call, no second case, and that decision stands.
      await db.query(`update ops.case set status = 'resolved' where dedupe_key = $1`, [returnedCaseKey(w.id)]);
      await read(w, later(2 * DAY));
      set(w, { status: 'succeeded' });
      for (const at of [T, later(3 * DAY)]) await read(w, at);
      expect([await state(w), moves(w), await inPerDiem(w), await cases(w), (await caseOf(returnedCaseKey(w.id)))!.status, await booked(w)]).toEqual(['pending', 1, got, ['load_returned_after_release'], 'resolved', NOTHING]);
      expect([(await attempt(w))!.state, await mayHaveToppedUp(db, w.id)]).toEqual(['submitted', true]);
    }
  });

  it('L4: a payment that comes back while the top-up is pending at the bank opens one case, and the load ends as that payment ends (T-2270)', async () => {
    const slow = async () => {
      const w = await world();
      funding.payHosted(w.loadId, 'card');
      bank.pendingPayment(topUpKey(w.id, 1));
      await read(w);
      expect([await state(w), moves(w)]).toEqual(['pending', 1]);
      returned(w);
      return w;
    };
    const paid = await slow();
    railOff();
    await read(paid);
    expect([await state(paid), moves(paid), await inPerDiem(paid), await cases(paid), await booked(paid)]).toEqual(['settled', 1, 2_500n, ['load_returned_after_release'], NOTHING]);
    for (const f of RAIL_FLAGS) on.add(f);
    const refused = await slow();
    bank.ends = { status: 'rejected', reason: 'ACCOUNT_FROZEN' };
    await read(refused);
    bank.ends = undefined;
    set(refused, { status: 'succeeded' });
    await read(refused, later(2 * RETRY_AFTER_MS));
    expect([await load(refused), moves(refused), await cases(refused), await mayHaveToppedUp(db, refused.id)]).toMatchObject([{ state: 'failed', failureCode: 'RETURNED' }, 1, ['load_returned_after_release'], false]);
  });

  it('L11: stopped at any step from the payment on, then the payment comes back: no payment is asked for that was not asked for before (T-2270)', async () => {
    const ends = new Set<string>();
    for (let k = 1, stopped = true; stopped; k++) {
      const w = await world();
      funding.payHosted(w.loadId, 'card');
      stops.arm(k);
      stopped = await read(w).then(() => false, (e: unknown) => { if (!(e instanceof Crash)) throw e; return true; });
      stops.arm(0);
      const before = [moves(w), await inPerDiem(w)];
      const marked = (await getMarker(db, SEND_MARKER, w.id, 1)) !== undefined;
      const was = (await attempt(w))?.state ?? (marked ? 'marked' : 'none');
      returned(w);
      for (const at of [T, later(DAY)]) await read(w, at);
      expect([moves(w), await inPerDiem(w)], `step ${k}`).toEqual(before);
      const [end, may, seen] = [await state(w), await mayHaveToppedUp(db, w.id), await cases(w)];
      // The load fails only when no payment was asked for, and an attempt that may have been is never called unsent.
      expect(end === 'failed', `step ${k}`).toBe(!may);
      if (before[0] === 1) expect(may, `step ${k}`).toBe(true);
      expect(seen, `step ${k}`).toEqual(end === 'failed' ? [] : ['load_returned_after_release']);
      ends.add(`${was}: ${end}`);
    }
    expect([...ends].sort()).toEqual(['created: failed', 'marked: failed', 'none: failed', 'settled: settled', 'submitted: pending', 'submitted: settled']);
  }, 120_000);

  it('L11: the return itself stopped at any step, and the payment then read as good: the load still fails and nothing is sent (T-2270)', async () => {
    const seen = new Set<string>();
    for (let k = 1, stopped = true; stopped; k++) {
      const w = await world();
      funding.payHosted(w.loadId, 'card');
      await beginOnly(w);
      returned(w);
      stops.arm(k);
      stopped = await read(w).then(() => false, (e: unknown) => { if (!(e instanceof Crash)) throw e; return true; });
      stops.arm(0);
      const known = (await getMarker(db, RETURNED_MARKER, w.id)) !== undefined;
      seen.add(`${known ? 'known' : 'not known'}, ${await state(w)}`);
      if (known) set(w, { status: 'succeeded' });
      await read(w, later(DAY));
      expect([await load(w), moves(w), await inPerDiem(w), await cases(w), await mayHaveToppedUp(db, w.id)], `step ${k}`).toMatchObject([{ state: 'failed', failureCode: 'RETURNED' }, 0, 0n, [], false]);
    }
    expect([...seen].sort()).toEqual(['known, failed', 'known, pending', 'not known, pending']);
  }, 120_000);

  it('L4: a payment that comes back after an attempt was refused, with the next one not due, fails the load', async () => {
    const w = await world();
    funding.payHosted(w.loadId, 'card');
    bank.setStatus(w.account, 'frozen');
    await read(w);
    expect([await state(w), await caseOf(topUpCaseKey(w.id))]).toMatchObject(['pending', { payload: { why: 'ACCOUNT_FROZEN' } }]);
    returned(w);
    await read(w);
    expect([await state(w), moves(w), await cases(w)]).toEqual(['failed', 1, ['per_diem_topup_stuck']]);
  });

  it('L5: a payment that comes back after the load settled opens one case and moves nothing', async () => {
    const w = await world();
    funding.payHosted(w.loadId, 'card');
    await read(w);
    const settled = await load(w);
    returned(w);
    await read(w);
    await hook(w, 'failed');
    expect([await load(w), moves(w), await inPerDiem(w), await cases(w), await booked(w)]).toEqual([settled, 1, 2_500n, ['load_returned_after_release'], NOTHING]);
    expect((await caseOf(returnedCaseKey(w.id)))!.payload['stage']).toBe('after_release');
    // A failure decided on an older read of the row meets the settled load.
    const raced = await world();
    funding.payHosted(raced.loadId, 'card');
    await read(raced);
    expect((await app.services.loads.fail({ ...(await load(raced)), state: 'pending' }, 'RETURNED', T)).state).toBe('settled');
    expect([moves(raced), await cases(raced), (await caseOf(returnedCaseKey(raced.id)))!.payload['stage']]).toEqual([1, ['load_returned_after_release'], 'after_release']);
  });

  it('L6: the rail is the one the load was begun on, whatever the flags say later', async () => {
    // Any one of the three flags off: the purse rail. (`wallet.enabled` off refuses the request.)
    for (const off of RAIL_FLAGS) {
      on.delete(off);
      const purse = await world();
      on.add(off);
      expect(await isPerDiemRail(db, purse.id)).toBe(false);
      expect((await post(purse, purse.key)).body).toMatchObject({ state: 'requires_action' });
      funding.payHosted(purse.loadId, 'card');
      await read(purse);
      expect([await isPerDiemRail(db, purse.id), await state(purse), await booked(purse), moves(purse), await inPerDiem(purse)]).toEqual([false, 'settled', { journals: 1, money: 2_500n }, 0, 0n]);
    }
    // Begun on the rail and collected with the flags off: it waits, held by nobody's purse, and goes on when they are on again.
    const rail = await world();
    railOff();
    funding.payHosted(rail.loadId, 'card');
    await read(rail);
    expect([await state(rail), moves(rail), await booked(rail), await cases(rail)]).toEqual(['pending', 0, NOTHING, []]);
    expect((await post(rail, rail.key)).body).toMatchObject({ state: 'on_hold' });
    for (const f of RAIL_FLAGS) on.add(f);
    await read(rail);
    await expectDone(rail);
  });

  it('L6: a purse load that was created and stopped before its markers were chosen keeps its rail once it was submitted', async () => {
    const m = await member();
    const key = `rail-load-${uuidv7()}`;
    const { transfers, loads } = app.services;
    const t = await transfers.create({ idempotencyKey: key, kind: 'load', fromPartyId: m.party, toPartyId: m.party, amount: { minor: 2_500n, currency: 'USD' } }, T);
    await transfers.apply(t.id, 'submit', T);
    await loads.begin({ payerPartyId: m.party, memberPartyId: m.party, method: 'hosted', amount: t.amount, hostedEnrolment: m.enrolment }, key, T);
    expect(await isPerDiemRail(db, t.id)).toBe(false);
  });

  it('L7: stopped at any step of the request, a rerun with the flags off keeps the rail that was stored', async () => {
    const m = await member();
    const seen = { rail: 0, purse: 0, between: 0 };
    for (let k = 1, stopped = true; stopped; k++) {
      for (const f of RAIL_FLAGS) on.add(f);
      const key = `rail-load-${uuidv7()}`;
      const ask = () => app.services.loads.request(m.party, body(m), key, T, { payerIp: '203.0.113.7' });
      stops.arm(k);
      stopped = await ask().then(() => false, (e: unknown) => { if (!(e instanceof Crash)) throw e; return true; });
      stops.arm(0);
      const t = await app.services.transfers.byKey(key);
      const rail = t !== undefined && (await isPerDiemRail(db, t.id));
      const pinned = t !== undefined && (await getMarker(db, ENROLMENT_MARKER, t.id)) !== undefined;
      if (pinned) expect(rail, `step ${k}`).toBe(true);
      if (rail && !pinned) seen.between += 1;
      seen[rail ? 'rail' : 'purse'] += 1;
      railOff();
      const { id } = await ask();
      expect([await isPerDiemRail(db, id), await getMarker(db, ENROLMENT_MARKER, id)], `step ${k}`).toEqual([rail, m.enrolment]);
    }
    expect(seen.between).toBeGreaterThan(0);
    expect(seen.purse).toBeGreaterThan(3);
    expect(seen.rail).toBeGreaterThan(5);
  }, 60_000);

  it('L7: stopped at any step from the payment to `settled`, a rerun ends as L1', async () => {
    const at = new Set<string>();
    for (let k = 1, stopped = true; stopped; k++) {
      const w = await world();
      funding.payHosted(w.loadId, 'card');
      stops.arm(k);
      stopped = await read(w).then(() => false, (e: unknown) => { if (!(e instanceof Crash)) throw e; return true; });
      stops.arm(0);
      at.add(`${await state(w)}, ${await inPerDiem(w)}`);
      await releaseJob(w, T);
      await read(w);
      await expectDone(w, 2_500n, `step ${k}`);
    }
    expect([...at].sort()).toEqual(['pending, 0', 'pending, 2500', 'pending_hold, 0', 'settled, 2500', 'submitted, 0']);
  }, 120_000);

  it('L8: the sweep takes a pending rail load once in 10 minutes with one read, and a pending purse load on every cycle', async () => {
    const w = await world();
    funding.payHosted(w.loadId, 'card');
    bank.setStatus(w.account, 'frozen');
    await read(w);
    expect(await state(w)).toBe('pending');
    const taken = async (x: World) => {
      const before = funding.reads.length;
      const out: number[] = [];
      for (let m = 10; m <= 30; m++) if (await sweep(x, later(m * MIN))) out.push(m);
      return [out, funding.reads.length - before];
    };
    expect([await taken(w), RAIL_RECHECK_MS]).toEqual([[[10, 20, 30], 3], 10 * MIN]);
    railOff();
    const purse = await world();
    await db.query(`update ops.transfer set state = 'pending' where id = $1`, [purse.id]);
    const { loads } = app.services;
    for (let m = 10; m <= 12; m++) {
      expect((await loads.stale(later(m * MIN), 10 * MIN, 1_000)).map((t) => t.id)).toContain(purse.id);
      await loads.recordAsked(purse.id, later(m * MIN));
    }
  });

  it('L9: another purse, a quote or another currency is refused before a transfer exists', async () => {
    const m = await member();
    for (const [i, bad] of [{ purseCurrency: 'ILS' }, { quoteId: uuidv7() }, { amount: { minor: '2500', currency: 'ILS' } }].entries()) {
      const key = `rail-refused-${seq}-${i}`;
      expect(await post(m, key, bad)).toMatchObject({ status: 422, body: { code: 'VALIDATION_FAILED' } });
      expect(await app.services.transfers.byKey(key)).toBeUndefined();
    }
    expect((await post(m, `rail-usd-purse-${seq}`, { purseCurrency: 'USD' })).status).toBe(201);
  });

  it('L9: a member who closed after paying is not topped up: one case, no journal and no refund', async () => {
    for (const how of ['card', 'ach'] as const) {
      const w = await world();
      if (how === 'card') funding.payHosted(w.loadId, 'card');
      else paidByBank(w);
      await db.query(`update identity.user_account set status = 'closed' where party_id = $1`, [w.party]);
      await read(w);
      if (how === 'ach') {
        cleared(w);
        await releaseJob(w, DUE);
      }
      await read(w, later(5 * DAY));
      expect([await state(w), moves(w), await booked(w), await cases(w), funding.refundCount(w.loadId)], how).toEqual(['pending', 0, NOTHING, ['per_diem_topup_stuck'], 0]);
      expect((await caseOf(topUpCaseKey(w.id)))!.payload['why']).toBe('member_closed');
    }
  });

  it('L10: the top-up is what arrived: the whole load when the payer covered the fee, else the load less the fee', async () => {
    for (const [fee, net] of [[COVERED, 2_500n], [{ feeMinor: '100', feeCovered: 'false' }, 2_400n]] as const) {
      const w = await world({ fee });
      funding.payHosted(w.loadId, 'card');
      await read(w);
      await expectDone(w, net);
    }
    const of = (metadata?: Record<string, string>) => arrived({ loadId: 'l', method: 'card', status: 'succeeded', amount: { minor: 2_500n, currency: 'USD' }, ...(metadata ? { metadata } : {}) })?.minor;
    expect([undefined, {}, { feeCovered: 'false' }, { feeMinor: '100' }, { feeMinor: '-1', feeCovered: 'false' }, { feeMinor: '2500', feeCovered: 'false' }].map((x) => of(x as Record<string, string> | undefined))).toEqual(Array(6).fill(undefined));
    expect(of({ feeMinor: '0', feeCovered: 'false' })).toBe(2_500n);
  });

  it('L10: a paid load whose fee is not reported sends nothing and opens one case after 24 hours', async () => {
    const w = await world({ fee: {} });
    funding.payHosted(w.loadId, 'card');
    await read(w);
    await read(w, later(FEE_CASE_AFTER_MS - 1));
    expect([await state(w), moves(w), await cases(w)]).toEqual(['pending', 0, []]);
    for (const ms of [FEE_CASE_AFTER_MS, 2 * FEE_CASE_AFTER_MS]) await read(w, later(ms));
    expect([await state(w), moves(w), await cases(w), await caseOf(topUpCaseKey(w.id))]).toMatchObject(['pending', 0, ['per_diem_topup_stuck'], { status: 'open', payload: { why: 'fee_not_reported', attempt: 1, loadId: w.id, amount: { minor: '2500', currency: 'USD' } } }]);
    // An attempt that has begun is finished when a later read has no fee.
    const begun = await world();
    funding.payHosted(begun.loadId, 'card');
    bank.during = async () => { throw new MemberAccountError('PROVIDER_UNAVAILABLE', 'no answer'); };
    await read(begun);
    set(begun, { metadata: {} });
    await read(begun);
    await expectDone(begun);
  });

  it('a payment on a load that ended unpaid opens its case and moves nothing', async () => {
    const w = await world();
    const t = await load(w);
    await app.services.transfers.apply(w.id, 'fail', T, { failureCode: 'PAGE_EXPIRED' });
    funding.payHosted(w.loadId, 'card');
    await app.services.loads.settle(t, await funding.getLoad(w.loadId), w.key, T);
    await app.services.loads.hold(t, DUE.toISOString(), T);
    expect([await state(w), moves(w), await cases(w)]).toEqual(['failed', 0, ['load_paid_after_expiry']]);
  });

  it('a read whose amount is not the load’s moves nothing', async () => {
    const w = await world();
    paidByBank(w);
    await read(w);
    set(w, { status: 'succeeded', amount: { minor: 2_600n, currency: 'USD' } });
    await expect(app.services.loads.release(await load(w), DUE)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expect([await state(w), moves(w)]).toEqual(['pending_hold', 0]);
  });
});
