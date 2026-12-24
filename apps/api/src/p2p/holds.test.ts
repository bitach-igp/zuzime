// New-pair holds (T-0506, REQ-PAY-003) at the service and through the workflow body. TST-PAY-003: a new
// pair at ₪600 lands in pending_hold with holdReleasesAt +2 h and the money reserved; a cancel reverses
// the hold once; the release settles an expired hold once; a second send to the same pair does not hold;
// ₪500 exactly, or a pair that already settled, goes straight through.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import { BillingSimulator, KycSimulator, NotifySimulator, fixedClock } from '@zuz/ports';
import { InMemoryIdentityRepository } from '../auth/repository.ts';
import { ApprovalService } from '../approvals/service.ts';
import { AuditService } from '../audit/service.ts';
import { DEFAULT_FX_MARKUP_BPS } from '../billing/plans.ts';
import { RateService } from '../fx/rates.ts';
import { PreferenceService } from '../me/preferences.ts';
import { EntitlementService } from '../billing/entitlements.ts';
import { MembershipService } from '../billing/memberships.ts';
import { PlanService } from '../billing/plans.ts';
import { KycService } from '../kyc/service.ts';
import { AccountService } from '../ledger/accounts.ts';
import { PostgresLedger } from '../ledger/post.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { TransferService } from '../transfers/service.ts';
import { NoticeGate } from '../notify/gate.ts';
import { HOLD_MS, holdKey, P2pHoldService, releaseKey } from './holds.ts';
import { P2pLimitService } from './limits.ts';
import { PaymentRequestService, payKey } from './requests.ts';
import { P2pSendService, runSend, settleKey } from './send.ts';

let db: TestDatabase;
const NOW = new Date('2026-11-10T09:00:00Z');
let accounts: AccountService;
let ledger: PostgresLedger;
let transfers: TransferService;
let holds: P2pHoldService;
let send: P2pSendService;
let notify: NotifySimulator;
let limits: P2pLimitService;
let requests: PaymentRequestService;
const identity = new InMemoryIdentityRepository();

async function member(phone: string): Promise<string> {
  const partyId = uuidv7(NOW);
  await identity.createUser({ partyId, phone, status: 'active', roles: ['member'], createdAt: NOW.toISOString() });
  return partyId;
}
const credit = async (partyId: string, minor: bigint) => {
  const wallet = await accounts.memberAccount(partyId, 'wallet', 'ILS');
  const partner = await accounts.systemAccount('partner_settlement', 'ILS');
  await ledger.post({ idempotencyKey: `credit-${partyId}-${minor}`, kind: 'load', postings: [{ accountId: partner, currency: 'ILS', amountMinor: minor }, { accountId: wallet, currency: 'ILS', amountMinor: -minor }] });
};
const purse = async (partyId: string) => {
  const p = (await accounts.purses(partyId)).find((x) => x.currency === 'ILS')!;
  return { available: p.available.minor, holds: p.holds.minor };
};
const journals = async (key: string) => (await db.query<{ n: number }>(`select count(*)::int as n from ledger.journal where idempotency_key = $1`, [key])).rows[0]!.n;
const told = (transferId: string) => notify.sent.filter((n) => n.data['transferId'] === transferId).length;

beforeAll(async () => {
  db = await createTestDatabase();
  ledger = new PostgresLedger(db);
  accounts = new AccountService(db, ledger);
  transfers = new TransferService(db);
  holds = new P2pHoldService(db, ledger, accounts, transfers);
  const plans = new PlanService(db);
  notify = new NotifySimulator();
  limits = new P2pLimitService(db, new MembershipService(db, plans, new BillingSimulator()), new EntitlementService(db, plans), plans);
  send = new P2pSendService({ db, ledger, accounts, transfers, limits, holds, kyc: new KycService(db, new KycSimulator(fixedClock(NOW.toISOString())), 'IL'), identity, noticeGate: new NoticeGate({ db, identity, port: notify, optOuts: { isOptedOut: async () => false }, clock: () => NOW }), preferences: new PreferenceService(db), rates: new RateService(db, new ApprovalService(db), new AuditService(db)), markups: { markupFor: async () => DEFAULT_FX_MARKUP_BPS } });
  requests = new PaymentRequestService(db, send, identity, { getMany: async () => new Map() }, { received: async () => undefined, declined: async () => undefined });
  // Trusted tier so the ₪1,000 monthly cap does not get in the way of the hold cases.
}, 60_000);
afterAll(async () => db.close());

describe('TST-PAY-003', () => {
  it('a first send of ₪600 to a new counterparty holds for 2 h with the money reserved; the sender cancels and the hold is reversed once', async () => {
    const a = await member('+972502000001');
    const b = await member('+972502000002');
    await credit(a, 100_000n);
    expect(await holds.shouldHold(a, b, money(60_000n, 'ILS'))).toBe(true);
    expect(await holds.shouldHold(a, b, money(50_000n, 'ILS'))).toBe(false);
    const key = `hold-${a}`;
    const r = await runSend(send, { fromPartyId: a, toPartyId: b, amount: money(60_000n, 'ILS') }, key, NOW);
    expect(r).toMatchObject({ held: true, notified: false, replayed: false, transfer: { state: 'pending_hold', holdReleasesAt: new Date(NOW.getTime() + HOLD_MS).toISOString() } });
    expect(await purse(a)).toEqual({ available: 40_000n, holds: 60_000n });
    expect(await purse(b)).toEqual({ available: 0n, holds: 0n });
    expect(await journals(holdKey(key))).toBe(1);
    expect(await journals(settleKey(key))).toBe(0);
    expect(told(r.transfer.id)).toBe(0);
    // A rerun before the time passes changes nothing.
    expect(await runSend(send, { fromPartyId: a, toPartyId: b, amount: money(60_000n, 'ILS') }, key, new Date(NOW.getTime() + HOLD_MS - 1))).toMatchObject({ held: false, notified: false, replayed: true, transfer: { state: 'pending_hold' } });
    expect(await purse(a)).toEqual({ available: 40_000n, holds: 60_000n });

    await expect(holds.cancel(r.transfer.id, b, NOW)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const c = await holds.cancel(r.transfer.id, a, new Date(NOW.getTime() + 60_000));
    expect(c.state).toBe('cancelled');
    expect(await purse(a)).toEqual({ available: 100_000n, holds: 0n });
    expect((await db.query<{ kind: string }>(`select kind from ledger.journal where idempotency_key = $1`, [`${holdKey(key)}:reversal`])).rows[0]).toEqual({ kind: 'reversal' });
    expect((await holds.cancel(r.transfer.id, a, NOW)).state).toBe('cancelled');
    expect(await journals(`${holdKey(key)}:reversal`)).toBe(1);
    expect((await transfers.history(r.transfer.id)).map((e) => e.to)).toEqual(['created', 'submitted', 'pending_hold', 'cancelled']);
    // Cancelled is final: the workflow finds it finished; a new send to the same pair still holds (nothing settled yet).
    expect(await runSend(send, { fromPartyId: a, toPartyId: b, amount: money(60_000n, 'ILS') }, key, new Date(NOW.getTime() + HOLD_MS + 1))).toMatchObject({ replayed: true, transfer: { state: 'cancelled' } });
    expect(await holds.shouldHold(a, b, money(60_000n, 'ILS'))).toBe(true);
  });

  it('the release settles an expired hold once: pending → the recipient, usage and the notification follow; the pair is then known', async () => {
    const a = await member('+972502000003');
    const b = await member('+972502000004');
    await credit(a, 100_000n);
    const key = `hold-rel-${a}`;
    const r = await runSend(send, { fromPartyId: a, toPartyId: b, amount: money(70_000n, 'ILS') }, key, NOW);
    expect(r.transfer.state).toBe('pending_hold');
    await expect(holds.release(r.transfer.id ? (await transfers.get(r.transfer.id))! : r.transfer, key, NOW)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });

    const later = new Date(NOW.getTime() + HOLD_MS);
    const done = await runSend(send, { fromPartyId: a, toPartyId: b, amount: money(70_000n, 'ILS') }, key, later);
    expect(done).toMatchObject({ replayed: true, notified: true, held: false, transfer: { state: 'settled' } });
    expect(await purse(a)).toEqual({ available: 30_000n, holds: 0n });
    expect(await purse(b)).toEqual({ available: 70_000n, holds: 0n });
    expect(await journals(releaseKey(key))).toBe(1);
    expect(await journals(settleKey(key))).toBe(0);
    expect(done.transfer.journalId).toBe((await db.query<{ id: string }>(`select id from ledger.journal where idempotency_key = $1`, [releaseKey(key)])).rows[0]!.id);
    expect(told(r.transfer.id)).toBe(1);
    expect((await transfers.history(r.transfer.id)).map((e) => e.to)).toEqual(['created', 'submitted', 'pending_hold', 'pending', 'settled']);
    // Again: nothing more.
    expect(await runSend(send, { fromPartyId: a, toPartyId: b, amount: money(70_000n, 'ILS') }, key, later)).toMatchObject({ replayed: true, notified: false, transfer: { state: 'settled' } });
    await expect(holds.cancel(r.transfer.id, a, later)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(await journals(releaseKey(key))).toBe(1);
    expect(told(r.transfer.id)).toBe(1);

    // The second send to the same pair does not hold, whatever the amount.
    expect(await holds.shouldHold(a, b, money(60_000n, 'ILS'))).toBe(false);
    const second = await runSend(send, { fromPartyId: a, toPartyId: b, amount: money(20_000n, 'ILS') }, `hold-second-${a}`, later);
    expect(second).toMatchObject({ held: false, notified: true, transfer: { state: 'settled' } });
    expect(await purse(a)).toEqual({ available: 10_000n, holds: 0n });
    // The other direction is a new pair of its own.
    expect(await holds.shouldHold(b, a, money(60_000n, 'ILS'))).toBe(true);
  });

  it('₪500 exactly, or any dollar amount under $150, is not held; a dollar send over the threshold is', async () => {
    const a = await member('+972502000005');
    const b = await member('+972502000006');
    expect(await holds.shouldHold(a, b, money(50_000n, 'ILS'))).toBe(false);
    expect(await holds.shouldHold(a, b, money(50_001n, 'ILS'))).toBe(true);
    expect(await holds.shouldHold(a, b, money(15_000n, 'USD'))).toBe(false);
    expect(await holds.shouldHold(a, b, money(15_001n, 'USD'))).toBe(true);
  });
});

describe('one outcome per request: the held send (T-1885, REQ-PAY-003, REQ-PAY-004)', () => {
  let n = 100;
  const HELD = 60_000n;
  async function open() {
    const [a, b] = [await member(`+972502000${++n}`), await member(`+972502000${++n}`)];
    await credit(b, 100_000n);
    const req = await requests.create(a, { payerPartyId: b, amount: { minor: HELD.toString(), currency: 'ILS' } }, `t1885-held-${a}`, NOW);
    const key = payKey(req.id);
    const input = { fromPartyId: b, toPartyId: a, amount: money(HELD, 'ILS') };
    return { a, b, req, key, input };
  }
  const rowOf = async (id: string) => (await requests.get(id))!;
  /** The row the claim wrote; what the request reads as goes by the transfer's state (T-2101). */
  const storedOf = async (id: string) => (await db.query<{ status: string; transfer_id: string | null }>('select status, transfer_id from ops.payment_request where id = $1', [id])).rows[0]!;

  it('a held send claims its request in the transaction that places the hold', async () => {
    const { b, req, key, input } = await open();
    const run = await runSend(send, input, key, NOW);
    expect(run).toMatchObject({ held: true, transfer: { state: 'pending_hold' } });
    expect(await storedOf(req.id)).toEqual({ status: 'paid', transfer_id: run.transfer.id });
    expect(await rowOf(req.id)).toMatchObject({ status: 'open', transferId: run.transfer.id });
    expect(await purse(b)).toEqual({ available: 40_000n, holds: HELD });
  });

  it('a failure after the request update rolls back the request and the hold together', async () => {
    const { b, req, key, input } = await open();
    const spy = vi.spyOn(limits, 'recheck').mockRejectedValueOnce(new Error('injected'));
    await expect(runSend(send, input, key, NOW)).rejects.toThrow('injected');
    spy.mockRestore();
    expect(await rowOf(req.id)).toMatchObject({ status: 'open' });
    expect(await journals(holdKey(key))).toBe(0);
    expect(await purse(b)).toEqual({ available: 100_000n, holds: 0n });
  });

  it('a held send interrupted before the hold and resumed after a cancel places nothing', async () => {
    const { a, b, req, key, input } = await open();
    const spy = vi.spyOn(send, 'hold').mockRejectedValueOnce(new Error('process died'));
    await expect(runSend(send, input, key, NOW)).rejects.toThrow('process died');
    spy.mockRestore();
    await requests.cancel(a, req.id, NOW);
    await expect(runSend(send, input, key, NOW)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(await transfers.byKey(key)).toMatchObject({ state: 'failed', failureCode: 'REQUEST_CLOSED' });
    expect(await journals(holdKey(key))).toBe(0);
    expect(await purse(b)).toEqual({ available: 100_000n, holds: 0n });
  });

  /** The hold journal commits and the process dies before the transfer is parked; then the pair stops being new. */
  async function interruptedAfterHold() {
    const o = await open();
    const apply = transfers.apply.bind(transfers);
    const spy = vi.spyOn(transfers, 'apply').mockImplementation(async (id, event, ...rest) => {
      if (event === 'hold') throw new Error('process died');
      return apply(id, event, ...rest);
    });
    await expect(runSend(send, o.input, o.key, NOW)).rejects.toThrow('process died');
    spy.mockRestore();
    await runSend(send, { ...o.input, amount: money(1_000n, 'ILS') }, `small-${o.b}`, NOW);
    expect(await holds.shouldHold(o.b, o.a, o.input.amount)).toBe(false);
    return o;
  }

  it('a send interrupted after the hold journal and resumed when the pair is no longer new continues from that journal', async () => {
    const { b, req, key, input } = await interruptedAfterHold();
    const run = await runSend(send, input, key, NOW);
    expect(run.transfer.state).toBe('pending_hold');
    expect(await journals(holdKey(key))).toBe(1);
    expect(await journals(settleKey(key))).toBe(0);
    expect(await purse(b)).toEqual({ available: 39_000n, holds: HELD });
    expect(await storedOf(req.id)).toEqual({ status: 'paid', transfer_id: run.transfer.id });
    expect(await rowOf(req.id)).toMatchObject({ status: 'open', transferId: run.transfer.id });
  });

  it('a send with a hold journal is never also posted, and is not failed by a refusal', async () => {
    const { b, key } = await interruptedAfterHold();
    const t = (await transfers.byKey(key))!;
    // The wallet now holds less than the amount: the refusal leaves a transfer that has its journal as it is.
    await expect(send.post(t, key, NOW)).rejects.toMatchObject({ code: 'INSUFFICIENT_FUNDS' });
    expect((await transfers.byKey(key))!.state).toBe('submitted');
    await credit(b, 70_000n);
    await expect(send.post(t, key, NOW)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(await journals(settleKey(key))).toBe(0);
  });

  it('a send with a settle journal is never also held', async () => {
    const { a, b, input } = await open();
    await runSend(send, { ...input, amount: money(1_000n, 'ILS') }, `small-${b}`, NOW);
    const spy = vi.spyOn(send, 'settle').mockRejectedValueOnce(new Error('process died'));
    const k = `posted-${a}`;
    await expect(runSend(send, input, k, NOW)).rejects.toThrow('process died');
    spy.mockRestore();
    expect(await send.shouldHold((await transfers.byKey(k))!)).toBe(false);
    await credit(b, 70_000n);
    await expect(send.hold((await transfers.byKey(k))!, k, NOW)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(await journals(holdKey(k))).toBe(0);
  });
});

describe('a held send ends once: released or cancelled (T-1994, REQ-PAY-003, REQ-LED-001)', () => {
  let n = 500;
  const HELD = 60_000n;
  const LATER = new Date(NOW.getTime() + HOLD_MS);
  const returnKey = (key: string) => `${holdKey(key)}:reversal`;
  const CONFLICT = { code: 'IDEMPOTENCY_CONFLICT' };
  /** A held send of the whole wallet. */
  async function held() {
    const [a, b] = [await member(`+972502000${n++}`), await member(`+972502000${n++}`)];
    await credit(a, HELD);
    const key = `one-end-${a}`;
    const resume = (svc: P2pSendService = send) => runSend(svc, { fromPartyId: a, toPartyId: b, amount: money(HELD, 'ILS') }, key, LATER);
    const { transfer } = await runSend(send, { fromPartyId: a, toPartyId: b, amount: money(HELD, 'ILS') }, key, NOW);
    expect(transfer.state).toBe('pending_hold');
    return { a, b, key, id: transfer.id, transfer, resume };
  }
  type Held = Awaited<ReturnType<typeof held>>;
  const journalId = async (key: string) => (await db.query<{ id: string }>('select id from ledger.journal where idempotency_key = $1', [key])).rows[0]?.id;
  const statesOf = async (h: Held) => (await transfers.history(h.id)).map((e) => e.to);
  /** The recipient has the money, once; the row carries the release. */
  async function expectReleased(h: Held) {
    expect(await transfers.get(h.id)).toMatchObject({ state: 'settled', journalId: await journalId(releaseKey(h.key)) });
    expect((await transfers.get(h.id))!.reversalJournalId).toBeUndefined();
    expect([await journals(releaseKey(h.key)), await journals(returnKey(h.key))]).toEqual([1, 0]);
    expect(await purse(h.a)).toEqual({ available: 0n, holds: 0n });
    expect(await purse(h.b)).toEqual({ available: HELD, holds: 0n });
    expect(await statesOf(h)).toEqual(['created', 'submitted', 'pending_hold', 'pending', 'settled']);
    expect(told(h.id)).toBe(1);
  }
  /** The sender has the money back, once; the row carries the hold and the journal that returned it. */
  async function expectCancelled(h: Held) {
    expect(await transfers.get(h.id)).toMatchObject({ state: 'cancelled', journalId: await journalId(holdKey(h.key)), reversalJournalId: await journalId(returnKey(h.key)) });
    expect([await journals(releaseKey(h.key)), await journals(returnKey(h.key))]).toEqual([0, 1]);
    expect(await purse(h.a)).toEqual({ available: HELD, holds: 0n });
    expect(await purse(h.b)).toEqual({ available: 0n, holds: 0n });
    expect(await statesOf(h)).toEqual(['created', 'submitted', 'pending_hold', 'cancelled']);
    expect(told(h.id)).toBe(0);
  }
  /** `during` runs once, right before the first call of `event` is applied. */
  function beforeApply(event: string, during: () => Promise<unknown>) {
    const real = transfers.apply.bind(transfers);
    let done = false;
    return vi.spyOn(transfers, 'apply').mockImplementation(async (id, e, at, extra) => {
      if (e === event && !done) {
        done = true;
        await during();
      }
      return real(id, e, at, extra);
    });
  }
  const stopsBefore = async (event: string, call: () => Promise<unknown>) => {
    const spy = beforeApply(event, () => Promise.reject(new Error('stopped')));
    await expect(call()).rejects.toThrow('stopped');
    spy.mockRestore();
  };
  afterEach(() => vi.restoreAllMocks());

  it('a release that stopped after its journal is finished by the next release; a cancel in between is refused and moves nothing', async () => {
    const h = await held();
    await stopsBefore('release_hold', () => h.resume());
    expect((await transfers.get(h.id))!.state).toBe('pending_hold');
    for (let i = 0; i < 2; i += 1) await expect(holds.cancel(h.id, h.a, LATER)).rejects.toMatchObject(CONFLICT);
    expect(await journals(returnKey(h.key))).toBe(0);
    expect((await h.resume()).transfer.state).toBe('settled');
    await expectReleased(h);
    await expect(holds.cancel(h.id, h.a, LATER)).rejects.toMatchObject(CONFLICT);
    expect(await h.resume()).toMatchObject({ replayed: true, notified: false, transfer: { state: 'settled' } });
    await expectReleased(h);
  });

  it('a cancel that stopped after its journal is recorded by the next cancel', async () => {
    const h = await held();
    await stopsBefore('cancel', () => holds.cancel(h.id, h.a, NOW));
    expect((await transfers.get(h.id))!.state).toBe('pending_hold');
    for (let i = 0; i < 2; i += 1) expect((await holds.cancel(h.id, h.a, NOW)).state).toBe('cancelled');
    await expectCancelled(h);
  });

  it('a cancel that stopped after its journal is recorded by the release run, which pays and tells nobody', async () => {
    const h = await held();
    await stopsBefore('cancel', () => holds.cancel(h.id, h.a, NOW));
    expect(await h.resume()).toMatchObject({ notified: false, held: false, transfer: { state: 'cancelled' } });
    await expectCancelled(h);
    expect(await h.resume()).toMatchObject({ replayed: true, notified: false, transfer: { state: 'cancelled' } });
    expect((await holds.cancel(h.id, h.a, LATER)).state).toBe('cancelled');
    await expectCancelled(h);
  });

  it('a cancel that finds its own cancel already recorded answers it', async () => {
    const h = await held();
    const spy = beforeApply('cancel', () => h.resume());
    expect((await holds.cancel(h.id, h.a, LATER)).state).toBe('cancelled');
    spy.mockRestore();
    await expectCancelled(h);
  });

  it('a release about to post when the sender cancels is refused and pays nobody', async () => {
    const h = await held();
    const real = ledger.post.bind(ledger);
    vi.spyOn(ledger, 'post').mockImplementation(async (input, guard) => {
      if (input.idempotencyKey === releaseKey(h.key)) await holds.cancel(h.id, h.a, LATER);
      return real(input, guard);
    });
    await expect(h.resume()).rejects.toMatchObject({ ...CONFLICT, message: 'The hold was already returned to the sender' });
    vi.restoreAllMocks();
    await expectCancelled(h);
  });

  it('a cancel about to return the hold when the release posts is refused and returns nothing', async () => {
    const h = await held();
    const real = ledger.reverse.bind(ledger);
    vi.spyOn(ledger, 'reverse').mockImplementation(async (id, key, opts) => {
      await stopsBefore('release_hold', () => h.resume());
      return real(id, key, opts);
    });
    await expect(holds.cancel(h.id, h.a, LATER)).rejects.toMatchObject({ ...CONFLICT, message: 'The hold was already released to the recipient' });
    vi.restoreAllMocks();
    await h.resume();
    await expectReleased(h);
  });

  it('neither journal is posted for a send whose state no longer waits for it', async () => {
    const h = await held();
    await transfers.apply(h.id, 'cancel', LATER);
    await expect(holds.release(h.transfer, h.key, LATER)).rejects.toMatchObject(CONFLICT);
    expect(await journals(releaseKey(h.key))).toBe(0);

    const k = await held();
    const real = ledger.reverse.bind(ledger);
    vi.spyOn(ledger, 'reverse').mockImplementation(async (id, key, opts) => {
      await transfers.apply(k.id, 'release_hold', LATER);
      return real(id, key, opts);
    });
    await expect(holds.cancel(k.id, k.a, LATER)).rejects.toMatchObject(CONFLICT);
    expect(await journals(returnKey(k.key))).toBe(0);
    expect(await purse(k.a)).toEqual({ available: 0n, holds: HELD });
  });

  it('a send with a release journal is never recorded as cancelled', async () => {
    const h = await held();
    await stopsBefore('release_hold', () => h.resume());
    await ledger.reverse(h.transfer.journalId!, returnKey(h.key));
    await expect(holds.cancel(h.id, h.a, LATER)).rejects.toMatchObject(CONFLICT);
    await expect(h.resume()).rejects.toMatchObject(CONFLICT);
    expect((await transfers.get(h.id))!.state).toBe('pending_hold');
  });

  describe('a hold corrected under another key (T-1998)', () => {
    /** The sender has the money back by the correction alone. */
    async function expectCorrected(h: Held, correction: string) {
      expect(await transfers.get(h.id)).toMatchObject({ state: 'cancelled', reversalJournalId: correction });
      expect([await journals(releaseKey(h.key)), await journals(returnKey(h.key))]).toEqual([0, 0]);
      expect(await purse(h.a)).toEqual({ available: HELD, holds: 0n });
      expect(await purse(h.b)).toEqual({ available: 0n, holds: 0n });
      expect(told(h.id)).toBe(0);
    }
    const corrected = async (h: Held) => (await ledger.reverse(h.transfer.journalId!, `approval-${h.key}:reverse`)).id;

    it('a cancel records the send as cancelled with the correction, and returns nothing more', async () => {
      const h = await held();
      const correction = await corrected(h);
      for (let i = 0; i < 2; i += 1) expect((await holds.cancel(h.id, h.a, NOW)).state).toBe('cancelled');
      await expectCorrected(h, correction);
    });

    it('a release run pays nobody and records the same end', async () => {
      const h = await held();
      const correction = await corrected(h);
      await expect(holds.release(h.transfer, h.key, LATER)).rejects.toMatchObject({ ...CONFLICT, message: 'The hold was already returned to the sender' });
      expect(await h.resume()).toMatchObject({ notified: false, transfer: { state: 'cancelled' } });
      await expectCorrected(h, correction);
    });

    it('a release about to post finds it under the lock of the row', async () => {
      const h = await held();
      const real = ledger.post.bind(ledger);
      vi.spyOn(ledger, 'post').mockImplementation(async (input, guard) => {
        if (input.idempotencyKey === releaseKey(h.key)) await corrected(h);
        return real(input, guard);
      });
      await expect(holds.release(h.transfer, h.key, LATER)).rejects.toMatchObject({ ...CONFLICT, message: 'The hold was already returned to the sender' });
      expect(await journals(releaseKey(h.key))).toBe(0);
      expect(await purse(h.a)).toEqual({ available: HELD, holds: 0n });
    });

    it('neither step posts for a send that has ended, whichever of its journals is corrected', async () => {
      const paid = await held();
      await paid.resume();
      await ledger.reverse((await transfers.get(paid.id))!.journalId!, `approval-${paid.key}:reverse`);
      const back = await held();
      await holds.cancel(back.id, back.a, NOW);
      const count = async () => (await db.query<{ n: number }>('select count(*)::int as n from ledger.journal')).rows[0]!.n;
      const before = await count();
      for (const h of [paid, back]) {
        await h.resume();
        await expect(holds.release((await transfers.get(h.id))!, h.key, LATER)).rejects.toMatchObject(CONFLICT);
        await holds.cancel(h.id, h.a, LATER).catch((e: unknown) => expect(e).toMatchObject(CONFLICT));
      }
      expect(await count()).toBe(before);
    });
  });
});
