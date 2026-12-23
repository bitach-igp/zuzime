// PayoutWorkflow (T-0510, REQ-PO-001/002): the sweep resumes a payout whose 24 h cooling-off ended, or
// whose second approval landed, exactly once; what is still waiting stays; reruns are replays.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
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
  payouts = new PayoutService({ db, port: new PayoutSimulator(clock), ledger, accounts, transfers, approvals, noticeGate: new NoticeGate({ db, identity, port: new NotifySimulator(), optOuts: { isOptedOut: async () => false }, clock: () => clock.now() }), flags: new StaticFlags(undefined, { 'payouts.nium': true }), provider: 'simulator', kyb: new KybGate(new InstitutionKyb(db, approvals, new AuditService(db))), payoutAccounts: new PayoutAccounts(db, new AuditService(db)) });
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
    p2 = new PayoutService({ db: db2, port, ledger: l2, accounts: a2, transfers: t2, approvals: ap, noticeGate: new NoticeGate({ db: db2, identity, port: pushes, optOuts: { isOptedOut: async () => false }, clock: () => clock.now() }), flags: new StaticFlags(undefined, { 'payouts.nium': true }), provider: 'simulator', kyb: new KybGate(new InstitutionKyb(db2, ap, new AuditService(db2))), payoutAccounts: new PayoutAccounts(db2, new AuditService(db2)) });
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
