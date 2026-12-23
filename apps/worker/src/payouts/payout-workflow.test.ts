// PayoutWorkflow (T-0510, REQ-PO-001/002): the sweep resumes a payout whose 24 h cooling-off ended, or
// whose second approval landed, exactly once; what is still waiting stays; reruns are replays.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { uuidv7 } from '@zuz/domain';
import { fixedClock, NotifySimulator, PayoutError, PayoutSimulator, type AdvanceableClock, type PayoutPort } from '@zuz/ports';
import { ApprovalService } from '@zuz/api/approvals/service';
import { AuditService } from '@zuz/api/audit/service';
import { InstitutionKyb } from '@zuz/api/institutions/kyb';
import { KybGate } from '@zuz/api/institutions/kyb-gate';
import { PayoutAccounts } from '@zuz/api/institutions/payout-account';
import { InMemoryIdentityRepository } from '@zuz/api/auth/repository';
import { StaticFlags } from '@zuz/api/billing/capabilities';
import { AccountService } from '@zuz/api/ledger/accounts';
import { PostgresLedger } from '@zuz/api/ledger/post';
import { COOL_OFF_MS, PayoutService, settleKey } from '@zuz/api/payouts/service';
import { TransferService } from '@zuz/api/transfers/service';
import { createTestDatabase, type TestDatabase } from '@zuz/api/test-db';
import { NoticeGate } from '@zuz/api/notify/gate';
import { PostgresPreferenceStore } from '@zuz/api/notify/preferences';
import { PayoutWorkflow } from './payout-workflow.ts';

let db: TestDatabase;
const NOW = new Date('2026-11-10T09:00:00Z');
const clock = fixedClock(NOW.toISOString()) as AdvanceableClock;
let accounts: AccountService;
let ledger: PostgresLedger;
let transfers: TransferService;
let approvals: ApprovalService;
let payouts: PayoutService;
let wf: PayoutWorkflow;
const identity = new InMemoryIdentityRepository();
const IL = 'IL620108000000099999999';

async function member(phone: string, minor: bigint): Promise<string> {
  const partyId = uuidv7(NOW);
  await identity.createUser({ partyId, phone, status: 'active', roles: ['member'], createdAt: NOW.toISOString() });
  const wallet = await accounts.memberAccount(partyId, 'wallet', 'ILS');
  const partner = await accounts.systemAccount('partner_settlement', 'ILS');
  await ledger.post({ idempotencyKey: `credit-${partyId}`, kind: 'load', postings: [{ accountId: partner, currency: 'ILS', amountMinor: minor }, { accountId: wallet, currency: 'ILS', amountMinor: -minor }] });
  return partyId;
}
const available = async (partyId: string) => (await accounts.purses(partyId)).find((p) => p.currency === 'ILS')!.available.minor;
const journals = async (key: string) => (await db.query<{ n: number }>(`select count(*)::int as n from ledger.journal where idempotency_key = $1`, [key])).rows[0]!.n;

beforeAll(async () => {
  db = await createTestDatabase();
  ledger = new PostgresLedger(db);
  accounts = new AccountService(db, ledger);
  transfers = new TransferService(db);
  approvals = new ApprovalService(db);
  payouts = new PayoutService({ db, port: new PayoutSimulator(clock), ledger, accounts, transfers, approvals, noticeGate: new NoticeGate({ db, identity, port: new NotifySimulator(), optOuts: { isOptedOut: async () => false }, clock: () => clock.now() }), flags: new StaticFlags(undefined, { 'payouts.nium': true }), provider: 'simulator', kyb: new KybGate(new InstitutionKyb(db, approvals, new AuditService(db))), payoutAccounts: new PayoutAccounts(db, new AuditService(db)), identity, staffOf: async () => undefined });
  wf = new PayoutWorkflow(payouts, () => clock.now());
  // The sweep tests need a member payout that waits for a second approver, which a request no longer lets in (T-0545): they skip that one refusal.
  vi.spyOn(payouts as unknown as { refuseUnapprovable: () => void }, 'refuseUnapprovable').mockImplementation(() => undefined);
}, 60_000);
afterAll(async () => db.close());

describe('the sweep', () => {
  it('submits a payout once its cooling-off ends and once its approval lands; leaves the rest; every rerun is a replay', async () => {
    const a = await member('+972508000001', 2_000_000n);
    const cool = await payouts.request(a, { payee: { iban: IL, name: 'Yeshivat Example' }, amount: { minor: '300000', currency: 'ILS' }, reference: 'tuition' }, `po-cool-${a}`, clock.now());
    const big = await payouts.request(a, { payee: { iban: IL, name: 'Yeshivat Example' }, amount: { minor: '700000', currency: 'ILS' }, reference: 'building' }, `po-big-${a}`, clock.now());
    const small = await payouts.request(a, { payee: { iban: IL, name: 'Yeshivat Example' }, amount: { minor: '50000', currency: 'ILS' }, reference: 'books' }, `po-small-${a}`, clock.now());
    expect(cool.state).toBe('cooling_off');
    expect(big.state).toBe('cooling_off'); // new payee and over the threshold: the cooling-off comes first, the approval after
    expect(small.state).toBe('processing');
    // T-0540: the 300,000 in cool-off and the 700,000 that will wait for an approver are reserved; only the 50,000 left the wallet for the rail.
    expect(await available(a)).toBe(950_000n);

    expect(await wf.sweep()).toMatchObject({ attempted: 0 });
    clock.advance(COOL_OFF_MS);
    const first = await wf.sweep();
    expect(first).toMatchObject({ attempted: 2, submitted: 1, stillWaiting: 1, errors: [] });
    expect((await transfers.get(cool.id))!).toMatchObject({ state: 'pending', journalId: expect.any(String) }); // past the hold and at the rail
    expect((await payouts.view((await transfers.get(cool.id))!)).state).toBe('processing');
    expect((await transfers.get(big.id))!.state).toBe('pending'); // released from the hold, waiting on the second approver
    expect((await transfers.get(big.id))!.journalId).toBeUndefined();
    expect((await payouts.view((await transfers.get(big.id))!)).state).toBe('awaiting_second_approval');
    expect(await available(a)).toBe(950_000n); // unchanged by the cool-off ending: it was reserved from the start
    expect(await journals(settleKey(`po-cool-${a}`))).toBe(1);
    expect(await journals(settleKey(`po-big-${a}`))).toBe(0);

    // Nothing to do until finance approves; then the big one goes.
    expect(await wf.sweep()).toMatchObject({ attempted: 0 });
    const req = (await approvals.find('payout', big.id))!;
    await approvals.decide(req.id, { partyId: uuidv7(NOW), role: 'finance' }, 'approve', clock.now(), { expectedKind: 'payout', reason: 'ok' });
    const second = await wf.sweep();
    expect(second).toMatchObject({ attempted: 1, submitted: 1, stillWaiting: 0, errors: [] });
    expect((await transfers.get(big.id))!).toMatchObject({ state: 'pending', journalId: expect.any(String) });
    expect(await available(a)).toBe(950_000n);
    expect(await journals(settleKey(`po-big-${a}`))).toBe(1);
    for (let i = 0; i < 3; i += 1) expect(await wf.sweep()).toMatchObject({ attempted: 0 });
    expect(await wf.run(await payouts.inputFor((await transfers.get(big.id))!), `po-big-${a}`)).toMatchObject({ replayed: true, transfer: { state: 'pending' } });
    expect(await journals(settleKey(`po-big-${a}`))).toBe(1);
  });

  it('a payout whose member is under a recovery hold when its cool-off ends waits, and goes once when the hold is over (T-2026)', async () => {
    const a = await member('+972508000004', 1_000_000n);
    const p = await payouts.request(a, { payee: { iban: IL, name: 'Yeshivat Example' }, amount: { minor: '300000', currency: 'ILS' }, reference: 'held' }, `po-held-${a}`, clock.now());
    await identity.setRestriction(a, new Date(clock.now().getTime() + COOL_OFF_MS + 60 * 60_000).toISOString(), 'otp_recovery');
    clock.advance(COOL_OFF_MS);
    expect(await wf.sweep()).toMatchObject({ attempted: 1, submitted: 0, stillWaiting: 1, errors: [] });
    expect([(await transfers.get(p.id))!.state, await journals(settleKey(`po-held-${a}`))]).toEqual(['pending_hold', 0]);
    clock.advance(60 * 60_000);
    expect(await wf.sweep()).toMatchObject({ attempted: 1, submitted: 1, stillWaiting: 0, errors: [] });
    expect(await journals(settleKey(`po-held-${a}`))).toBe(1);
    expect(await wf.sweep()).toMatchObject({ attempted: 0 });
  });

  it('a failing resume is reported and does not stop the others', async () => {
    const a = await member('+972508000002', 1_000_000n);
    const b = await member('+972508000003', 1_000_000n);
    const pa = await payouts.request(a, { payee: { iban: IL, name: 'Yeshivat Example' }, amount: { minor: '300000', currency: 'ILS' }, reference: 'a' }, `po-a-${a}`, clock.now());
    const pb = await payouts.request(b, { payee: { iban: IL, name: 'Yeshivat Example' }, amount: { minor: '300000', currency: 'ILS' }, reference: 'b' }, `po-b-${b}`, clock.now());
    const original = payouts.submit.bind(payouts);
    let once = true;
    payouts.submit = async (t, i, w, n) => {
      if (t.id === pa.id && once) {
        once = false;
        throw new Error('rail unreachable');
      }
      return original(t, i, w, n);
    };
    clock.advance(COOL_OFF_MS);
    const r = await wf.sweep();
    expect(r).toMatchObject({ attempted: 2, submitted: 1, errors: [{ transferId: pa.id, error: 'rail unreachable' }] });
    expect((await transfers.get(pb.id))!).toMatchObject({ state: 'pending', journalId: expect.any(String) });
    expect((await transfers.get(pa.id))!.journalId).toBeUndefined();
    const again = await wf.sweep();
    expect(again.errors).toEqual([]);
    expect((await transfers.get(pa.id))!).toMatchObject({ state: 'pending', journalId: expect.any(String) });
    payouts.submit = original;
  });
});

describe('T-0541: a payout hit by a rail outage is retried, not stranded (F10)', () => {
  let db2: TestDatabase;
  let sim: PayoutSimulator;
  let wf2: PayoutWorkflow;
  let p2: PayoutService;
  let t2: TransferService;
  let l2: PostgresLedger;
  let a2: AccountService;
  const pushes = new NotifySimulator();
  const rail = { down: false, calls: 0, acceptThenTimeout: false };
  const T = new Date('2026-11-12T09:00:00Z');
  const c2 = fixedClock(T.toISOString()) as AdvanceableClock;
  const vendorRef = async (id: string) => (await db2.query<{ n: number }>(`select count(*)::int as n from ops.external_ref where entity_type = 'transfer' and entity_id = $1 and provider = 'simulator'`, [id])).rows[0]!.n;
  const jr = async (key: string) => (await db2.query<{ n: number }>(`select count(*)::int as n from ledger.journal where idempotency_key = $1`, [key])).rows[0]!.n;
  async function funded(minor: bigint): Promise<string> {
    const partyId = uuidv7(T);
    await identity.createUser({ partyId, phone: `+97250900${Math.floor(Math.random() * 9000 + 1000)}`, status: 'active', roles: ['member'], createdAt: T.toISOString() });
    const wallet = await a2.memberAccount(partyId, 'wallet', 'ILS');
    const partner = await a2.systemAccount('partner_settlement', 'ILS');
    await l2.post({ idempotencyKey: `credit-${partyId}`, kind: 'load', postings: [{ accountId: partner, currency: 'ILS', amountMinor: minor }, { accountId: wallet, currency: 'ILS', amountMinor: -minor }] });
    return partyId;
  }
  const ask = (party: string, key: string, minor: bigint) => p2.request(party, { payee: { iban: IL, name: 'Yeshivat Example' }, amount: { minor: minor.toString(), currency: 'ILS' }, reference: 'tuition' }, key, c2.now());
  const avail = async (party: string) => (await a2.purses(party)).find((p) => p.currency === 'ILS')!.available.minor;

  beforeAll(async () => {
    db2 = await createTestDatabase();
    sim = new PayoutSimulator(c2);
    const port: PayoutPort = {
      validatePayee: (x) => sim.validatePayee(x),
      createPayout: async (x, k) => {
        rail.calls += 1;
        if (rail.down) throw new PayoutError('PROVIDER_UNAVAILABLE', 'rail down');
        // The vendor takes the payout and our answer is lost (a timeout after acceptance): it will hand the same payout back for the same key.
        if (rail.acceptThenTimeout) {
          rail.acceptThenTimeout = false;
          await sim.createPayout(x, k);
          throw new PayoutError('PROVIDER_UNAVAILABLE', 'timeout after the vendor accepted');
        }
        return sim.createPayout(x, k);
      },
      getPayout: (x) => sim.getPayout(x),
      parseWebhook: (h, b) => sim.parseWebhook(h, b),
    };
    l2 = new PostgresLedger(db2);
    a2 = new AccountService(db2, l2);
    t2 = new TransferService(db2);
    const ap = new ApprovalService(db2);
    p2 = new PayoutService({ db: db2, port, ledger: l2, accounts: a2, transfers: t2, approvals: ap, noticeGate: new NoticeGate({ db: db2, identity, port: pushes, optOuts: { isOptedOut: async () => false }, clock: () => clock.now() }), flags: new StaticFlags(undefined, { 'payouts.nium': true }), provider: 'simulator', kyb: new KybGate(new InstitutionKyb(db2, ap, new AuditService(db2))), payoutAccounts: new PayoutAccounts(db2, new AuditService(db2)), identity, staffOf: async () => undefined });
    wf2 = new PayoutWorkflow(p2, () => c2.now());
  }, 60_000);
  afterAll(async () => db2.close());

  it('outage then recovery: the sweep retries with the same key and exactly one vendor payout is made', async () => {
    const a = await funded(100_000n);
    const key = `po-out-${a}`;
    rail.down = true;
    await expect(ask(a, key, 50_000n)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    const t = (await t2.byKey(key))!;
    expect(t.state).toBe('submitted');
    expect(await vendorRef(t.id)).toBe(0);
    expect(await jr(settleKey(key))).toBe(1);
    // Too young for the sweep.
    expect(await wf2.sweep()).toMatchObject({ attempted: 0 });
    c2.advance(6 * 60_000);
    // Still down: the sweep tries, it fails quietly (reported), nothing doubles.
    const down = await wf2.sweep();
    expect(down.attempted).toBe(1);
    expect(down.errors).toHaveLength(1);
    expect((await t2.get(t.id))!.state).toBe('submitted');
    expect(await jr(settleKey(key))).toBe(1);
    // The rail is back: the next sweep sends it once.
    rail.down = false;
    const callsBefore = rail.calls;
    const ok = await wf2.sweep();
    expect(ok).toMatchObject({ attempted: 1, errors: [] });
    expect(rail.calls - callsBefore).toBe(1);
    expect(await vendorRef(t.id)).toBe(1);
    expect(await jr(settleKey(key))).toBe(1);
    expect(await avail(a)).toBe(50_000n);
    // Nothing more to do; a client replay of the request changes nothing.
    expect(await wf2.sweep()).toMatchObject({ attempted: 0 });
    await ask(a, key, 50_000n);
    expect(rail.calls - callsBefore).toBe(1);
  });

  it('a persistent outage holds the payout after 30 minutes: the money stays reserved, ops get one case and the sweep leaves it (T-1907)', async () => {
    const a = await funded(100_000n);
    const key = `po-dead-${a}`;
    rail.down = true;
    await expect(ask(a, key, 40_000n)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    const t = (await t2.byKey(key))!;
    expect(await avail(a)).toBe(60_000n);
    c2.advance(10 * 60_000);
    expect((await wf2.sweep()).attempted).toBe(1);
    expect((await t2.get(t.id))!.state).toBe('submitted'); // ten minutes in: still retrying
    c2.advance(25 * 60_000);
    expect(await wf2.sweep()).toMatchObject({ attempted: 1, submitted: 0, stillWaiting: 1, errors: [] });
    expect((await t2.get(t.id))!.state).toBe('submitted');
    expect(await avail(a)).toBe(60_000n);
    expect(await jr(`${settleKey(key)}:reversal`)).toBe(0);
    expect((await db2.query<{ n: number }>(`select count(*)::int as n from ops.case where kind = 'payout_outcome_unknown' and payload->>'transferId' = $1`, [t.id])).rows[0]!.n).toBe(1);
    // Held: further sweeps, and the rail's recovery, neither send it again nor return the money.
    rail.down = false;
    const calls = rail.calls;
    expect(await wf2.sweep()).toMatchObject({ attempted: 0 });
    expect(rail.calls).toBe(calls);
    expect(await avail(a)).toBe(60_000n);
  });

  it('a payout under the approval threshold that cooled off is resumed by the sweep (no approver is needed)', async () => {
    rail.down = false;
    const a = await funded(500_000n);
    const key = `po-cool-${a}`;
    expect((await ask(a, key, 300_000n)).state).toBe('cooling_off');
    c2.advance(COOL_OFF_MS);
    expect(await wf2.sweep()).toMatchObject({ attempted: 1, submitted: 1, errors: [] });
    expect((await t2.byKey(key))!).toMatchObject({ state: 'pending', journalId: expect.any(String) });
    expect(await vendorRef((await t2.byKey(key))!.id)).toBe(1);
  });

  it('the vendor took the payout but its answer was lost: thirty-one minutes on, the retry gets the same payout back and nothing is refunded', async () => {
    const a = await funded(100_000n);
    const key = `po-lost-${a}`;
    rail.down = false;
    rail.acceptThenTimeout = true;
    await expect(ask(a, key, 30_000n)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    const t = (await t2.byKey(key))!;
    expect(t.state).toBe('submitted');
    expect(await vendorRef(t.id)).toBe(0);
    expect(await avail(a)).toBe(70_000n);
    c2.advance(31 * 60_000);
    // Past the thirty minutes, the vendor is asked once more first; it answers, so the payout is not given up on.
    expect(await wf2.sweep()).toMatchObject({ attempted: 1, errors: [] });
    expect(await vendorRef(t.id)).toBe(1);
    expect((await t2.get(t.id))!.state).toBe('submitted');
    expect(await jr(`${settleKey(key)}:reversal`)).toBe(0);
    expect(await avail(a)).toBe(70_000n);
    expect((await db2.query<{ n: number }>(`select count(*)::int as n from ops.case where kind = 'payout_outcome_unknown' and payload->>'transferId' = $1`, [t.id])).rows[0]!.n).toBe(0);
  });

  it('a payout that cooled off and then met a persistent outage is held too, measured from its first attempt (not from the cool-off)', async () => {
    const a = await funded(500_000n);
    const key = `po-cooldead-${a}`;
    rail.down = false;
    expect((await ask(a, key, 300_000n)).state).toBe('cooling_off');
    expect(await avail(a)).toBe(200_000n); // reserved while it cools off
    c2.advance(COOL_OFF_MS);
    rail.down = true;
    // First attempt after the cool-off: the outage. Despite the day it waited, it is not given up on yet.
    const first = await wf2.sweep();
    expect(first.errors).toHaveLength(1);
    const t = (await t2.byKey(key))!;
    expect(t.state).toBe('pending');
    expect(t.journalId).toBeUndefined();
    expect(await jr(settleKey(key))).toBe(1);
    c2.advance(35 * 60_000);
    await wf2.sweep();
    expect(await t2.get(t.id)).toMatchObject({ state: 'pending' });
    expect((await t2.get(t.id))!.journalId).toBeUndefined();
    expect(await avail(a)).toBe(200_000n);
    expect(await jr(`${settleKey(key)}:reversal`)).toBe(0);
    expect(await jr(`${key}:unreserve`)).toBe(0);
    rail.down = false;
    expect(await wf2.sweep()).toMatchObject({ attempted: 0 });
  });

  describe('the sweep finishes a hold that stopped before its payer was told (T-2007)', () => {
    /** A payout whose run stopped between the marker of its hold and the claim of the notice. */
    async function untold(): Promise<{ id: string; party: string }> {
      const party = await funded(100_000n);
      const key = `po-untold-${party}`;
      await identity.upsertDevice({ partyId: party, deviceId: 'd1', firstSeenAt: T.toISOString(), lastSeenAt: T.toISOString(), pushToken: `ExponentPushToken[${party}]` });
      rail.down = true;
      await expect(ask(party, key, 20_000n)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
      c2.advance(35 * 60_000);
      const stop = vi.spyOn(p2, 'tellHeld').mockRejectedValueOnce(new Error('stopped'));
      await ask(party, key, 20_000n);
      stop.mockRestore();
      const t = (await t2.byKey(key))!;
      expect(await p2.isHeld(t)).toBe(true);
      expect(toldTo(party)).toEqual([]);
      return { id: t.id, party };
    }
    const toldTo = (party: string) => pushes.sent.filter((m) => m.to === `ExponentPushToken[${party}]`).map((m) => m.template);

    it('the payer is told by the next sweep and by no later one, and the rail is not asked', async () => {
      const { party } = await untold();
      const calls = rail.calls;
      expect(await wf2.sweep()).toMatchObject({ attempted: 0, notices: 1, errors: [] });
      expect(toldTo(party)).toEqual(['money.payout_checking']);
      expect(await wf2.sweep()).toMatchObject({ attempted: 0, notices: 0, errors: [] });
      expect(toldTo(party)).toHaveLength(1);
      expect(rail.calls).toBe(calls);
    });

    it('a payer who turned money messages off gets none and is not looked for again', async () => {
      const { party } = await untold();
      await new PostgresPreferenceStore(db2).set(party, { optOut: ['money'] }, c2.now());
      expect(await wf2.sweep()).toMatchObject({ notices: 1, errors: [] });
      expect(await wf2.sweep()).toMatchObject({ notices: 0, errors: [] });
      expect(toldTo(party)).toEqual([]);
    });

    it('one that cannot be finished is reported, does not stop the others and is taken up by the next sweep', async () => {
      const [x, y] = [await untold(), await untold()];
      const tell = p2.tellHeld.bind(p2);
      const stop = vi.spyOn(p2, 'tellHeld').mockImplementation((t, at) => (t.id === x.id ? Promise.reject(new Error('down')) : tell(t, at)));
      expect(await wf2.sweep()).toMatchObject({ notices: 1, errors: [{ transferId: x.id, error: 'down' }] });
      stop.mockRestore();
      expect([toldTo(x.party), toldTo(y.party)]).toEqual([[], ['money.payout_checking']]);
      expect(await wf2.sweep()).toMatchObject({ notices: 1, errors: [] });
      expect(toldTo(x.party)).toEqual(['money.payout_checking']);
    });
  });
});

describe('T-2005: the order of a sweep, and what stops it (TST-PO-002)', () => {
  let db3: TestDatabase;
  let p3: PayoutService;
  let t3: TransferService;
  let a3: AccountService;
  let l3: PostgresLedger;
  let wf3: PayoutWorkflow;
  let elsewhere: PayoutWorkflow;
  let n = 0;
  const pushes = new NotifySimulator();
  const c3 = fixedClock('2026-12-10T09:00:00Z') as AdvanceableClock;
  const rail = { down: false, refuses: '', asked: [] as string[] };
  /** A payout whose run stopped before its journal. */
  async function stopped(): Promise<{ id: string; key: string; party: string }> {
    const party = uuidv7(c3.now());
    const key = `po-t2005-${++n}`;
    await identity.createUser({ partyId: party, phone: `+97250300${1000 + n}`, status: 'active', roles: ['member'], createdAt: c3.now().toISOString() });
    await identity.upsertDevice({ partyId: party, deviceId: 'd1', firstSeenAt: c3.now().toISOString(), lastSeenAt: c3.now().toISOString(), pushToken: `ExponentPushToken[${party}]` });
    const [wallet, partner] = [await a3.memberAccount(party, 'wallet', 'ILS'), await a3.systemAccount('partner_settlement', 'ILS')];
    await l3.post({ idempotencyKey: `credit-${party}`, kind: 'load', postings: [{ accountId: partner, currency: 'ILS', amountMinor: 100_000n }, { accountId: wallet, currency: 'ILS', amountMinor: -100_000n }] });
    const stop = vi.spyOn(l3, 'postNoOverdraft').mockRejectedValueOnce(new Error('stopped'));
    await expect(p3.request(party, { payee: { iban: IL, name: 'Yeshivat Example' }, amount: { minor: '50000', currency: 'ILS' }, reference: 'tuition' }, key, c3.now())).rejects.toThrow('stopped');
    stop.mockRestore();
    // Made a second apart, so the oldest is known.
    c3.advance(1_000);
    return { id: (await t3.byKey(key))!.id, key, party };
  }
  /** `resume` throws for these payouts when it may ask the rail, and says for which it might. */
  function throwing(ids: () => readonly string[], error: (id: string) => Error = () => new Error('broken')) {
    const resume = p3.resume.bind(p3);
    const tried: string[] = [];
    vi.spyOn(p3, 'resume').mockImplementation(async (t, at, askRail = true) => {
      if (!askRail) return resume(t, at, askRail);
      tried.push(t.id);
      if (!ids().includes(t.id)) return resume(t, at);
      await db3.query('insert into ops.load_check (transfer_id, last_asked_at) values ($1, $2) on conflict (transfer_id) do update set last_asked_at = excluded.last_asked_at', [t.id, at]);
      throw error(t.id);
    });
    return tried;
  }

  beforeAll(async () => {
    db3 = await createTestDatabase();
    const sim = new PayoutSimulator(c3);
    const port: PayoutPort = {
      validatePayee: (x) => sim.validatePayee(x),
      createPayout: async (x, k) => {
        rail.asked.push(k);
        if (rail.refuses === k) throw new PayoutError('INVALID_PAYEE', 'NAME_MISMATCH');
        if (rail.down) throw new PayoutError('PROVIDER_UNAVAILABLE', 'rail down');
        return sim.createPayout(x, k);
      },
      getPayout: (x) => sim.getPayout(x),
      parseWebhook: (h, b) => sim.parseWebhook(h, b),
    };
    l3 = new PostgresLedger(db3);
    a3 = new AccountService(db3, l3);
    t3 = new TransferService(db3);
    const ap = new ApprovalService(db3);
    const deps = { db: db3, port, ledger: l3, accounts: a3, transfers: t3, approvals: ap, noticeGate: new NoticeGate({ db: db3, identity, port: pushes, optOuts: { isOptedOut: async () => false }, clock: () => c3.now() }), flags: new StaticFlags(undefined, { 'payouts.nium': true }), provider: 'simulator', kyb: new KybGate(new InstitutionKyb(db3, ap, new AuditService(db3))), payoutAccounts: new PayoutAccounts(db3, new AuditService(db3)), identity, staffOf: async () => undefined };
    p3 = new PayoutService(deps);
    wf3 = new PayoutWorkflow(p3, () => c3.now());
    elsewhere = new PayoutWorkflow(new PayoutService({ ...deps, transfers: new TransferService(db3, 'US') }), () => c3.now());
  }, 60_000);
  afterEach(() => vi.restoreAllMocks());
  afterAll(async () => db3.close());

  it('least recently tried first: with a limit of 2 and three payouts that throw, the third is tried next', async () => {
    const all = [await stopped(), await stopped(), await stopped()];
    const ids = all.map((x) => x.id);
    c3.advance(5 * 60_000);
    let broken = ids;
    const tried = throwing(() => broken);
    expect(await wf3.sweep(2)).toMatchObject({ attempted: 2, errors: [{ transferId: ids[0] }, { transferId: ids[1] }] });
    c3.advance(60_000);
    await wf3.sweep(2);
    expect(tried).toEqual([ids[0], ids[1], ids[2], ids[0]]);
    // One that throws does not stop the next.
    broken = [ids[1]!];
    c3.advance(60_000);
    expect(await wf3.sweep()).toMatchObject({ attempted: 3, submitted: 2, errors: [{ transferId: ids[1], error: 'broken' }] });
    broken = [];
    expect(await wf3.sweep()).toMatchObject({ attempted: 1, submitted: 1, errors: [] });
  });

  it('a try is marked before it is made, so one that stops the run goes behind the others', async () => {
    const [x, y] = [await stopped(), await stopped()];
    c3.advance(5 * 60_000);
    vi.spyOn(p3, 'inputFor').mockRejectedValueOnce(new Error('stopped'));
    await wf3.sweep(1);
    c3.advance(60_000);
    expect((await p3.resumable(c3.now())).map((t) => t.id)).toEqual([y.id, x.id]);
    expect(await wf3.sweep()).toMatchObject({ submitted: 2, errors: [] });
  });

  it('after three outages in a row the rail is asked for nothing more, and the notices still go', async () => {
    const told = await stopped();
    vi.spyOn(p3, 'tellFailed').mockRejectedValueOnce(new Error('stopped'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await p3.fail((await t3.get(told.id))!, 'PAYOUT_FAILED', c3.now());
    const all = [await stopped(), await stopped(), await stopped(), await stopped(), await stopped()];
    c3.advance(5 * 60_000);
    rail.down = true;
    rail.asked.length = 0;
    expect(await wf3.sweep()).toMatchObject({ attempted: 5, submitted: 0, stillWaiting: 2, notices: 1, errors: [{}, {}, {}] });
    expect(rail.asked).toEqual(all.slice(0, 3).map((x) => x.key));
    expect(pushes.sent.filter((m) => m.to === `ExponentPushToken[${told.party}]`).map((m) => m.template)).toEqual(['money.payout_failed']);
    // The next sweep starts with those not tried yet.
    c3.advance(60_000);
    rail.asked.length = 0;
    await wf3.sweep();
    expect(rail.asked.slice(0, 2)).toEqual(all.slice(3).map((x) => x.key));
    // An error that is not the rail's changes nothing; a payout that was sent starts the count again.
    rail.down = false;
    c3.advance(6 * 60_000);
    const down = () => Object.assign(new Error('down'), { code: 'PROVIDER_UNAVAILABLE', rail: 'unavailable' });
    const order = (await p3.resumable(c3.now())).map((t) => t.id);
    expect(order).toHaveLength(5);
    const tried = throwing(() => order, (id) => (id === order[2] ? new Error('broken') : down()));
    expect(await wf3.sweep()).toMatchObject({ attempted: 5, submitted: 0 });
    expect(tried).toEqual(order.slice(0, 4));
    vi.restoreAllMocks();
    c3.advance(60_000);
    const [first, second, between, ...rest] = (await p3.resumable(c3.now())).map((t) => t.id);
    throwing(() => [first!, second!, ...rest], down);
    expect(await wf3.sweep()).toMatchObject({ attempted: 5, submitted: 1 });
    expect((await t3.get(between!))!.state).toBe('submitted');
    vi.restoreAllMocks();
    expect(await wf3.sweep()).toMatchObject({ attempted: 4, submitted: 4, errors: [], notices: 0 });
  });

  it('a payout held in the run because the rail did not answer counts as an outage: the third in a row ends the asking', async () => {
    const all: { id: string; key: string }[] = [];
    for (let i = 0; i < 5; i += 1) all.push(await stopped());
    c3.advance(5 * 60_000);
    rail.down = true;
    for (let i = 0; i < 2; i += 1) {
      await wf3.sweep();
      c3.advance(1_000);
    }
    // Every journal is posted, and more than 30 minutes old.
    c3.advance(31 * 60_000);
    rail.asked.length = 0;
    expect(await wf3.sweep()).toMatchObject({ attempted: 5, submitted: 0, stillWaiting: 5, errors: [] });
    expect(rail.asked).toHaveLength(3);
    c3.advance(60_000);
    expect(await wf3.sweep()).toMatchObject({ attempted: 2, stillWaiting: 2, errors: [] });
    expect(new Set(rail.asked)).toEqual(new Set(all.map((x) => x.key)));
    expect(await wf3.sweep()).toMatchObject({ attempted: 0 });
    rail.down = false;
  });

  it('after the third outage an ending that is due is still recorded, and one that needs the rail comes first next time', async () => {
    const old = await stopped();
    c3.advance(25 * 60 * 60_000);
    const [, , , next] = [await stopped(), await stopped(), await stopped(), await stopped()];
    c3.advance(5 * 60_000);
    // Tried before the others, so its turn comes last.
    await db3.query('insert into ops.load_check (transfer_id, last_asked_at) values ($1, $2)', [old.id, c3.now()]);
    rail.down = true;
    rail.asked.length = 0;
    expect(await wf3.sweep()).toMatchObject({ attempted: 5, submitted: 1, stillWaiting: 1, errors: [{}, {}, {}] });
    expect(rail.asked).toHaveLength(3);
    expect((await t3.get(old.id))!.state).toBe('failed');
    expect(pushes.sent.filter((m) => m.to === `ExponentPushToken[${old.party}]`).map((m) => m.template)).toEqual(['money.payout_failed']);
    rail.down = false;
    c3.advance(6 * 60_000);
    expect((await p3.resumable(c3.now()))[0]!.id).toBe(next.id);
    expect(await wf3.sweep()).toMatchObject({ attempted: 4, submitted: 4, errors: [] });
  });

  /** Tries them in this order in the next sweep. */
  const inOrder = async (ids: readonly string[]) => {
    for (const [i, id] of ids.entries()) await db3.query('insert into ops.load_check (transfer_id, last_asked_at) values ($1, $2) on conflict (transfer_id) do update set last_asked_at = excluded.last_asked_at', [id, new Date(c3.now().getTime() - 60_000 + i)]);
  };

  it('a rail that is down, with endings and errors of ours in between, is asked three times and no more', async () => {
    const old = [await stopped(), await stopped(), await stopped()];
    c3.advance(25 * 60 * 60_000);
    const fresh = [await stopped(), await stopped(), await stopped(), await stopped(), await stopped()];
    c3.advance(5 * 60_000);
    await inOrder([fresh[0]!, old[0]!, fresh[1]!, old[1]!, fresh[2]!, old[2]!, fresh[3]!, fresh[4]!].map((x) => x.id));
    rail.down = true;
    rail.asked.length = 0;
    // The second one's turn fails before the rail is asked.
    const input = p3.inputFor.bind(p3);
    vi.spyOn(p3, 'inputFor').mockImplementation((t) => (t.id === fresh[1]!.id ? Promise.reject(new Error('broken')) : input(t)));
    expect(await wf3.sweep()).toMatchObject({ attempted: 8, submitted: 3, stillWaiting: 1, errors: [{}, { error: 'broken' }, {}, {}] });
    expect(rail.asked).toEqual([fresh[0]!, fresh[2]!, fresh[3]!].map((x) => x.key));
    for (const x of old) expect((await t3.get(x.id))!.state).toBe('failed');
    vi.restoreAllMocks();
    rail.down = false;
    c3.advance(6 * 60_000);
    expect(await wf3.sweep()).toMatchObject({ attempted: 5, submitted: 5, errors: [] });
  });

  it('a refusal is an answer: the count of outages starts again after it', async () => {
    const all = [await stopped(), await stopped(), await stopped(), await stopped(), await stopped()];
    c3.advance(5 * 60_000);
    await inOrder(all.map((x) => x.id));
    rail.down = true;
    rail.refuses = all[2]!.key;
    rail.asked.length = 0;
    await wf3.sweep();
    expect(rail.asked).toEqual(all.map((x) => x.key));
    expect((await t3.get(all[2]!.id))!.state).toBe('failed');
    rail.down = false;
    c3.advance(6 * 60_000);
    expect(await wf3.sweep()).toMatchObject({ attempted: 4, submitted: 4, errors: [] });
  });

  it('a payout of another market is not taken, nor its notice', async () => {
    const [x, y] = [await stopped(), await stopped()];
    vi.spyOn(p3, 'tellFailed').mockRejectedValueOnce(new Error('stopped'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await p3.fail((await t3.get(y.id))!, 'PAYOUT_FAILED', c3.now());
    c3.advance(6 * 60_000);
    expect(await elsewhere.sweep()).toMatchObject({ attempted: 0, notices: 0 });
    expect((await t3.get(x.id))!.state).toBe('created');
    expect(await wf3.sweep()).toMatchObject({ attempted: 1, submitted: 1, notices: 1 });
  });
});

describe('T-2020: the sweep reads the payouts the bank has (TST-PO-002)', () => {
  let db4: TestDatabase;
  let p4: PayoutService;
  let t4: TransferService;
  let a4: AccountService;
  let l4: PostgresLedger;
  let wf4: PayoutWorkflow;
  let n = 0;
  const pushes = new NotifySimulator();
  const c4 = fixedClock('2026-12-15T09:00:00Z') as AdvanceableClock;
  /** What a read answers for a payout, by the payee's reference of the request; `processing` until then. */
  const rail = { down: false, failed: new Set<string>(), made: new Map<string, string>(), calls: [] as string[] };

  async function member(): Promise<{ party: string; key: string; ask: () => Promise<unknown>; told: () => string[] }> {
    const party = uuidv7(c4.now());
    const key = `po-t2020-${++n}`;
    await identity.createUser({ partyId: party, phone: `+97250400${1000 + n}`, status: 'active', roles: ['member'], createdAt: c4.now().toISOString() });
    await identity.upsertDevice({ partyId: party, deviceId: 'd1', firstSeenAt: c4.now().toISOString(), lastSeenAt: c4.now().toISOString(), pushToken: `ExponentPushToken[${party}]` });
    const [wallet, partner] = [await a4.memberAccount(party, 'wallet', 'ILS'), await a4.systemAccount('partner_settlement', 'ILS')];
    await l4.post({ idempotencyKey: `credit-${party}`, kind: 'load', postings: [{ accountId: partner, currency: 'ILS', amountMinor: 100_000n }, { accountId: wallet, currency: 'ILS', amountMinor: -100_000n }] });
    return {
      party,
      key,
      ask: () => p4.request(party, { payee: { iban: IL, name: 'Yeshivat Example' }, amount: { minor: '50000', currency: 'ILS' }, reference: 'tuition' }, key, c4.now()),
      told: () => pushes.sent.filter((m) => m.to === `ExponentPushToken[${party}]`).map((m) => m.template),
    };
  }

  beforeAll(async () => {
    db4 = await createTestDatabase();
    const sim = new PayoutSimulator(c4);
    const port: PayoutPort = {
      validatePayee: (x) => sim.validatePayee(x),
      createPayout: async (x, k) => {
        rail.calls.push(`send ${k}`);
        if (rail.down) throw new PayoutError('PROVIDER_UNAVAILABLE', 'rail down');
        const made = await sim.createPayout(x, k);
        rail.made.set(made.payoutId, k);
        return made;
      },
      getPayout: async (id) => {
        const key = rail.made.get(id)!;
        rail.calls.push(`read ${key}`);
        if (rail.down) throw new PayoutError('PROVIDER_UNAVAILABLE', 'rail down');
        const p = await sim.getPayout(id);
        return rail.failed.has(key) ? { ...p, status: 'failed', failureReason: 'ACCOUNT_CLOSED' } : p;
      },
      parseWebhook: (h, b) => sim.parseWebhook(h, b),
    };
    l4 = new PostgresLedger(db4);
    a4 = new AccountService(db4, l4);
    t4 = new TransferService(db4);
    const ap = new ApprovalService(db4);
    p4 = new PayoutService({ db: db4, port, ledger: l4, accounts: a4, transfers: t4, approvals: ap, noticeGate: new NoticeGate({ db: db4, identity, port: pushes, optOuts: { isOptedOut: async () => false }, clock: () => c4.now() }), flags: new StaticFlags(undefined, { 'payouts.nium': true }), provider: 'simulator', kyb: new KybGate(new InstitutionKyb(db4, ap, new AuditService(db4))), payoutAccounts: new PayoutAccounts(db4, new AuditService(db4)), identity, staffOf: async () => undefined });
    wf4 = new PayoutWorkflow(p4, () => c4.now());
  }, 60_000);
  afterEach(() => vi.restoreAllMocks());
  afterAll(async () => db4.close());

  it('resumes what stopped, then reads, then tells: a failure found by a read is told of in that run, once, and the report carries the counts', async () => {
    const [sent, stopped] = [await member(), await member()];
    await sent.ask();
    const stop = vi.spyOn(l4, 'postNoOverdraft').mockRejectedValueOnce(new Error('stopped'));
    await expect(stopped.ask()).rejects.toThrow('stopped');
    stop.mockRestore();
    rail.failed.add(sent.key);
    c4.advance(10 * 60_000);
    rail.calls.length = 0;
    const order: string[] = [];
    const [resume, tell] = [p4.resume.bind(p4), p4.failedToBeTold.bind(p4)];
    vi.spyOn(p4, 'resume').mockImplementation((...a) => (order.push('resume'), resume(...a)));
    vi.spyOn(p4, 'failedToBeTold').mockImplementation((...a) => (order.push(`notices after ${rail.calls.length} calls`), tell(...a)));
    expect(await wf4.sweep()).toMatchObject({ attempted: 1, submitted: 1, read: 1, ended: 1, cases: 0, errors: [] });
    expect([order, rail.calls]).toEqual([['resume', 'notices after 2 calls'], [`send ${stopped.key}`, `read ${sent.key}`]]);
    expect((await t4.byKey(sent.key))!.state).toBe('failed');
    expect(sent.told()).toEqual(['money.payout_failed']);
    c4.advance(6 * 60_000);
    await wf4.sweep();
    expect(sent.told()).toEqual(['money.payout_failed']);
    // The other, sent by the first run, is read once it has been 10 minutes; end it so that it is not read by the next test.
    rail.failed.add(stopped.key);
    c4.advance(10 * 60_000);
    expect(await wf4.sweep()).toMatchObject({ read: 1, ended: 1 });
  });

  it('a notice the run of the read did not take goes with the next run, once', async () => {
    const x = await member();
    await x.ask();
    rail.failed.add(x.key);
    c4.advance(10 * 60_000);
    vi.spyOn(p4, 'tellFailed').mockRejectedValueOnce(new Error('stopped'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(await wf4.sweep()).toMatchObject({ read: 1, ended: 1 });
    expect(x.told()).toEqual([]);
    c4.advance(6 * 60_000);
    expect(await wf4.sweep()).toMatchObject({ notices: 1, errors: [] });
    expect(await wf4.sweep()).toMatchObject({ notices: 0 });
    expect(x.told()).toEqual(['money.payout_failed']);
  });

  it('outages of the sends count with those of the reads: after three in a row the rail is not read', async () => {
    const sent = await member();
    await sent.ask();
    c4.advance(10 * 60_000);
    const waiting = [await member(), await member(), await member()];
    rail.down = true;
    for (const w of waiting) await expect(w.ask()).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    c4.advance(6 * 60_000);
    rail.calls.length = 0;
    expect(await wf4.sweep()).toMatchObject({ attempted: 3, read: 0, ended: 0 });
    expect(rail.calls).toEqual(waiting.map((w) => `send ${w.key}`));
    rail.down = false;
    c4.advance(6 * 60_000);
    rail.calls.length = 0;
    expect(await wf4.sweep()).toMatchObject({ attempted: 3, submitted: 3, read: 1, errors: [] });
    expect(rail.calls.at(-1)).toBe(`read ${sent.key}`);
  });
});
