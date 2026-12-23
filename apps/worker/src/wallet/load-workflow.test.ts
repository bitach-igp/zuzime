// LoadWorkflow (T-0501, REQ-WAL-002, SEQ-02): the run's id is the Idempotency-Key, the vendor pull
// carries it, one journal partner_settlement → wallet lands on success and never a second one however
// often the run repeats; a decline fails once; an outage leaves the run resumable; the sweep finishes
// loads whose webhook never came. Over the API's LoadService, the funding simulator and PGlite.
import { randomBytes } from 'node:crypto';
import fc from 'fast-check';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { money, Secret, uuidv7 } from '@zuz/domain';
import { BillingSimulator, FundingError, FundingSimulator, fixedClock, SIM_OTP_CODE, SimPasskeyDevice, type AdvanceableClock, type FundingCreditPort, type FundingPort, type Load, type Refund } from '@zuz/ports';
import { createRegistry } from '@zuz/api/registry';
import { createPiiCipher } from '@zuz/api/crypto/pii';
import { PostgresIdentityRepository } from '@zuz/api/auth/pg-repository';
import { generateSigningKey } from '@zuz/api/auth/tokens';
import { createApp, type App } from '@zuz/api/app';
import { closedKey, closedRefundKey } from '@zuz/api/wallet/load-closed';
import { StaticFlags } from '@zuz/api/billing/capabilities';
import { MembershipService } from '@zuz/api/billing/memberships';
import { PlanService } from '@zuz/api/billing/plans';
import { AccountService } from '@zuz/api/ledger/accounts';
import { PostgresLedger } from '@zuz/api/ledger/post';
import { TransferService } from '@zuz/api/transfers/service';
import { AutoReloadService } from '@zuz/api/wallet/auto-reload';
import { EXPIRY_GRACE_MS, HELD_RECHECK_MS, LATE_PAYMENT_WATCH_MS, LoadService, SEND_SETTLED_MS, UNANSWERED_CASE_AFTER_MS, holdKey, runLoad, settleKey, type LoadInput } from '@zuz/api/wallet/loads';
import { createTestDatabase, type TestDatabase } from '@zuz/api/test-db';
import { CLOSED_REFUND_LIMIT, LoadWorkflow, STALE_AFTER_MS } from './load-workflow.ts';

let db: TestDatabase;
/** Loads in their bank hold that the sweep now asks about; earlier tests in this file leave some. */
const heldCount = async (): Promise<number> => (await db.query<{ n: number }>(`select count(*)::int as n from ops.transfer where state = 'pending_hold' and kind in ('load', 'deposit')`)).rows[0]!.n;
const NOW = new Date('2026-11-01T09:00:00Z');
let now = NOW;
const clock = () => now;
let accounts: AccountService;
let transfers: TransferService;
const keysSeen: string[] = [];

/** The vendor as a script: each load id answers with the statuses listed, the last one repeating. */
class ScriptedVendor implements FundingPort {
  readonly byKey = new Map<string, Load>();
  readonly script = new Map<string, Load['status'][]>();
  /** Fields merged into every read of a load id: a hosted payment page (`action`), or a `clientSecret` (T-1460). */
  readonly extra = new Map<string, Partial<Load>>();
  private readonly first: Load['status'];
  constructor(first: Load['status'] = 'processing') {
    this.first = first;
  }
  async createLoad(input: Parameters<FundingPort['createLoad']>[0], key: string): Promise<Load> {
    keysSeen.push(key);
    if (input.paymentMethodId === 'pm_outage') throw new FundingError('PROVIDER_UNAVAILABLE', 'down');
    const found = this.byKey.get(key);
    if (found) return { ...found };
    const l: Load = { loadId: `sv_${this.byKey.size + 1}`, method: input.method, amount: input.amount, status: this.first };
    this.byKey.set(key, l);
    return { ...l };
  }
  async getLoad(loadId: string): Promise<Load> {
    const l = [...this.byKey.values()].find((x) => x.loadId === loadId);
    if (!l) throw new FundingError('UNKNOWN_LOAD', loadId);
    const steps = this.script.get(loadId) ?? [];
    const status = steps.length > 1 ? steps.shift()! : (steps[0] ?? l.status);
    return { ...l, status, ...(status === 'failed' ? { failureCode: 'CARD_EXPIRED' } : {}), ...this.extra.get(loadId) };
  }
  async parseWebhook(): Promise<{ eventId: string; load: Load }> {
    throw new FundingError('BAD_SIGNATURE', 'not used here');
  }
  async refund(): Promise<never> {
    throw new FundingError('VALIDATION_FAILED', 'not used here');
  }
  async getRefund(id: string): Promise<never> {
    throw new FundingError('UNKNOWN_REFUND', id);
  }
}

function service(port: FundingPort, provider: string): LoadService {
  const ledger = new PostgresLedger(db);
  const plans = new PlanService(db);
  return new LoadService({ db, port, ledger, accounts, transfers, memberships: new MembershipService(db, plans, new BillingSimulator()), flags: new StaticFlags(undefined, { 'wallet.enabled': true }), provider });
}

const input = (party: string, amountMinor = 10_000n, extra: Partial<LoadInput> = {}): LoadInput => ({ payerPartyId: party, memberPartyId: party, method: 'apple_pay', amount: money(amountMinor, 'USD'), ...extra });
const available = async (party: string) => (await accounts.purses(party)).find((p) => p.currency === 'USD')!.available.minor;
const journals = async (key: string) => (await db.query<{ n: number }>(`select count(*)::int as n from ledger.journal where idempotency_key = $1`, [settleKey(key)])).rows[0]!.n;

beforeAll(async () => {
  db = await createTestDatabase();
  const ledger = new PostgresLedger(db);
  accounts = new AccountService(db, ledger);
  transfers = new TransferService(db);
}, 60_000);
afterAll(async () => db.close());

describe('the run (TST-WAL-002)', () => {
  it('settles a $100 Apple Pay load with one journal, the vendor pull keyed by the workflow id; every rerun is a replay', async () => {
    const sim = new FundingSimulator(fixedClock(NOW.toISOString()));
    const recording: FundingPort = { createLoad: (i, k) => (keysSeen.push(k), sim.createLoad(i, k)), getLoad: (id) => sim.getLoad(id), parseWebhook: (h, b) => sim.parseWebhook(h, b), refund: (i, k) => sim.refund(i, k), getRefund: (id) => sim.getRefund(id) };
    const wf = new LoadWorkflow(service(recording, 'simulator'), recording, clock);
    const party = uuidv7(NOW);
    const key = `load-${party}`;

    const r = await wf.run(input(party, 10_000n, { paymentMethodId: 'pm_ok' }), key);
    expect(r).toMatchObject({ workflowId: key, replayed: false, transfer: { idempotencyKey: key, kind: 'load', state: 'settled', toPartyId: party } });
    expect(r.awaiting).toBeUndefined();
    expect(r.clientSecret).toBeUndefined();
    expect(keysSeen.filter((k) => k === key)).toEqual([key]);
    expect(await available(party)).toBe(10_000n);
    expect(await journals(key)).toBe(1);
    const posted = (await db.query<{ type: string; amount_minor: string }>(`select a.type::text as type, p.amount_minor::text from ledger.posting p join ledger.account a on a.id = p.account_id join ledger.journal j on j.id = p.journal_id where j.idempotency_key = $1 order by a.type::text`, [settleKey(key)])).rows;
    expect(posted).toEqual([
      { type: 'partner_settlement', amount_minor: '10000' },
      { type: 'wallet', amount_minor: '-10000' },
    ]);

    for (let i = 0; i < 3; i += 1) {
      const again = await wf.run(input(party, 10_000n, { paymentMethodId: 'pm_ok' }), key);
      expect(again).toMatchObject({ replayed: true, transfer: { id: r.transfer.id, state: 'settled' } });
    }
    expect(keysSeen.filter((k) => k === key)).toEqual([key]);
    expect(await available(party)).toBe(10_000n);
    expect(await journals(key)).toBe(1);
    expect((await transfers.history(r.transfer.id)).map((e) => e.to)).toEqual(['created', 'submitted', 'settled']);
  });

  it('a decline fails the transfer once with the vendor code; an outage leaves it submitted and the next run with the same key finishes', async () => {
    const sim = new FundingSimulator(fixedClock(NOW.toISOString()));
    const wf = new LoadWorkflow(service(sim, 'simulator'), sim, clock);
    const party = uuidv7(NOW);

    const declined = await wf.run(input(party, 2_500n, { paymentMethodId: 'pm_declined' }), `decl-${party}`);
    expect(declined.transfer).toMatchObject({ state: 'failed', failureCode: 'DECLINED' });
    expect(await wf.run(input(party, 2_500n, { paymentMethodId: 'pm_declined' }), `decl-${party}`)).toMatchObject({ replayed: true, transfer: { state: 'failed' } });
    expect((await transfers.history(declined.transfer.id)).filter((e) => e.to === 'failed')).toHaveLength(1);
    expect(await available(party)).toBe(0n);

    const key = `out-${party}`;
    await expect(wf.run(input(party, 4_000n, { paymentMethodId: 'pm_outage' }), key)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    const stuck = (await transfers.byKey(key))!;
    expect(stuck.state).toBe('submitted');
    const done = await wf.run(input(party, 4_000n, { paymentMethodId: 'pm_ok' }), key);
    expect(done).toMatchObject({ replayed: true, transfer: { id: stuck.id, state: 'settled' } });
    expect(await available(party)).toBe(4_000n);
    expect((await transfers.history(stuck.id)).map((e) => e.to)).toEqual(['created', 'submitted', 'settled']);
  });

  it('an ACH load the vendor holds goes to pending_hold with the release date and the money in pending; a rerun leaves it there', async () => {
    const sim = new FundingSimulator(fixedClock(NOW.toISOString()));
    const wf = new LoadWorkflow(service(sim, 'simulator'), sim, clock);
    const party = uuidv7(NOW);
    const r = await wf.run(input(party, 9_000n, { method: 'ach' }), `ach-${party}`);
    expect(r.transfer).toMatchObject({ state: 'pending_hold', holdReleasesAt: '2026-11-04T09:00:00.000Z' });
    expect(await wf.run(input(party, 9_000n, { method: 'ach' }), `ach-${party}`)).toMatchObject({ replayed: true, transfer: { state: 'pending_hold' } });
    expect(await available(party)).toBe(0n);
    // The hold is in the member's pending purse (REQ-WAL-003); the release job (release-holds.ts) moves it on the date.
    expect((await accounts.purses(party)).find((p) => p.currency === 'USD')!.holds.minor).toBe(9_000n);
    expect(await journals(`ach-${party}`)).toBe(0);
  });
});

describe('the sweep', () => {
  it('asks the vendor about loads submitted past the stale window and applies the answer once; younger or unresolved ones wait', async () => {
    const vendor = new ScriptedVendor('processing');
    const wf = new LoadWorkflow(service(vendor, 'scripted'), vendor, clock);
    const a = uuidv7(NOW);
    const b = uuidv7(NOW);
    const c = uuidv7(NOW);
    const d = uuidv7(NOW);
    now = NOW;
    const ra = await wf.run(input(a, 1_000n), `sw-a-${a}`);
    const rb = await wf.run(input(b, 2_000n), `sw-b-${b}`);
    const rc = await wf.run(input(c, 3_000n), `sw-c-${c}`);
    await expect(wf.run(input(d, 4_000n, { paymentMethodId: 'pm_outage' }), `sw-d-${d}`)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    for (const r of [ra, rb, rc]) expect(r).toMatchObject({ awaiting: 'vendor', transfer: { state: 'submitted' } });
    vendor.script.set('sv_1', ['succeeded']);
    vendor.script.set('sv_2', ['failed']);
    vendor.script.set('sv_3', ['processing', 'succeeded']);

    // Too young: nothing is asked.
    const baseHeld = await heldCount();
    now = new Date(NOW.getTime() + STALE_AFTER_MS - 1);
    expect(await wf.sweep()).toMatchObject({ attempted: 0 });

    now = new Date(NOW.getTime() + STALE_AFTER_MS + 1);
    const first = await wf.sweep();
    // T-0539: the sweep also asks about loads in their hold (a return can come during it), so loads an earlier test left held are counted.
    expect(first).toMatchObject({ attempted: 4 + baseHeld, settled: 1, failed: 1, open: 2, held: baseHeld, errors: [] });
    expect(await transfers.get(ra.transfer.id)).toMatchObject({ state: 'settled' });
    expect(await transfers.get(rb.transfer.id)).toMatchObject({ state: 'failed', failureCode: 'CARD_EXPIRED' });
    expect(await transfers.get(rc.transfer.id)).toMatchObject({ state: 'submitted' });
    expect(await available(a)).toBe(1_000n);
    expect(await available(b)).toBe(0n);

    // The next cycle: c is now confirmed; d, which the vendor never heard of, stays for the member's rerun.
    now = new Date(now.getTime() + 60_000);
    const second = await wf.sweep();
    expect(second).toMatchObject({ attempted: 2 + baseHeld, settled: 1, open: 1, held: baseHeld, errors: [] }); // c, d and the held loads
    expect(await transfers.get(rc.transfer.id)).toMatchObject({ state: 'settled' });
    expect(await available(c)).toBe(3_000n);
    expect(await journals(`sw-a-${a}`)).toBe(1);
    expect(await journals(`sw-c-${c}`)).toBe(1);
    expect((await transfers.byKey(`sw-d-${d}`))!.state).toBe('submitted');

    // Settled and failed loads are out of the sweep's reach; a third pass finds only d and the held ACH load.
    now = new Date(now.getTime() + 60_000);
    expect(await wf.sweep()).toMatchObject({ attempted: 1 + baseHeld, open: 1, held: baseHeld }); // d, and the loads still in their hold
    expect(await wf.run(input(d, 4_000n), `sw-d-${d}`)).toMatchObject({ replayed: true, awaiting: 'vendor' });
  });

  it('a vendor error on one load is reported and does not stop the others', async () => {
    const vendor = new ScriptedVendor('processing');
    const wf = new LoadWorkflow(service(vendor, 'scripted-2'), vendor, clock);
    const a = uuidv7(NOW);
    const b = uuidv7(NOW);
    now = new Date(NOW.getTime() + 3 * STALE_AFTER_MS);
    const start = now;
    const ra = await wf.run(input(a, 500n), `err-a-${a}`);
    const rb = await wf.run(input(b, 600n), `err-b-${b}`);
    vendor.getLoad = async (id) => {
      if (id === 'sv_1') throw new FundingError('PROVIDER_UNAVAILABLE', 'flaky');
      return { loadId: id, method: 'apple_pay', amount: money(600n, 'USD'), status: 'succeeded' };
    };
    const baseHeld = await heldCount();
    now = new Date(start.getTime() + STALE_AFTER_MS + 1);
    const report = await wf.sweep(); // the previous test's unresolved load is still waiting, and counted open
    expect(report).toMatchObject({ attempted: 3 + baseHeld, settled: 1, failed: 0, open: 1, errors: [{ transferId: ra.transfer.id, error: 'flaky' }] });
    expect(await transfers.get(rb.transfer.id)).toMatchObject({ state: 'settled' });
    expect(await transfers.get(ra.transfer.id)).toMatchObject({ state: 'submitted' });
  });
});

describe('a held load is asked about once per interval (T-0558, TST-WAL-003)', () => {
  /** The funding simulator with every read of a load counted, and a return that can be switched on. */
  const counting = () => {
    const sim = new FundingSimulator(fixedClock(NOW.toISOString()));
    const state = { reads: 0, returned: false };
    const port: FundingPort = {
      createLoad: (i, k) => sim.createLoad(i, k),
      getLoad: async (id) => {
        state.reads += 1;
        const l = await sim.getLoad(id);
        return state.returned ? { ...l, status: 'failed', failureCode: 'R01' } : l;
      },
      parseWebhook: (h, b) => sim.parseWebhook(h, b),
      refund: (i, k) => sim.refund(i, k),
      getRefund: (id) => sim.getRefund(id),
    };
    return { port, state };
  };
  const heldRun = async (provider: string) => {
    const v = counting();
    now = NOW;
    const svc = service(v.port, provider);
    const wf = new LoadWorkflow(svc, v.port, clock);
    const party = uuidv7(NOW);
    const r = await wf.run(input(party, 7_000n, { method: 'ach' }), `held-${provider}-${party}`);
    expect(r.transfer).toMatchObject({ state: 'pending_hold', holdReleasesAt: '2026-11-04T09:00:00.000Z' });
    return { ...v, wf, svc, party, transfer: r.transfer };
  };
  const sweepAt = (wf: LoadWorkflow, at: Date) => {
    now = at;
    return wf.sweep();
  };

  it('a hold whose release is days away is swept three times in an hour and the vendor is read once', async () => {
    const h = await heldRun('held-once');
    const first = await sweepAt(h.wf, new Date(NOW.getTime() + 11 * 60_000));
    expect(first).toMatchObject({ settled: 0, failed: 0, errors: [] });
    expect(first.vendorReads).toBe(1);
    const second = await sweepAt(h.wf, new Date(NOW.getTime() + 30 * 60_000));
    const third = await sweepAt(h.wf, new Date(NOW.getTime() + 50 * 60_000));
    expect(h.state.reads).toBe(1);
    expect(second.vendorReads).toBe(0);
    expect(third.vendorReads).toBe(0);
    expect(await available(h.party)).toBe(0n);
  });

  it('after the interval it is read again; a return found then fails the load with the hold reversed once', async () => {
    const h = await heldRun('held-return');
    await sweepAt(h.wf, new Date(NOW.getTime() + 11 * 60_000));
    expect(h.state.reads).toBe(1);
    h.state.returned = true; // the bank returned the debit; no webhook announced it
    expect((await sweepAt(h.wf, new Date(NOW.getTime() + 11 * 60_000 + HELD_RECHECK_MS - 1))).failed).toBe(0);
    expect(h.state.reads).toBe(1);
    const found = await sweepAt(h.wf, new Date(NOW.getTime() + 11 * 60_000 + HELD_RECHECK_MS));
    expect(found).toMatchObject({ failed: 1, errors: [] });
    expect(h.state.reads).toBe(2);
    expect(await transfers.get(h.transfer.id)).toMatchObject({ state: 'failed', failureCode: 'R01' });
    expect((await accounts.purses(h.party)).find((p) => p.currency === 'USD')!.holds.minor).toBe(0n);
    await sweepAt(h.wf, new Date(NOW.getTime() + 2 * HELD_RECHECK_MS));
    expect(h.state.reads).toBe(2); // a failed load is out of the sweep
  });

  it('a due hold is read every cycle', async () => {
    const h = await heldRun('held-due');
    await sweepAt(h.wf, new Date(NOW.getTime() + 11 * 60_000));
    const due = new Date('2026-11-04T09:01:00Z');
    await sweepAt(h.wf, due);
    await sweepAt(h.wf, new Date(due.getTime() + 60_000));
    await sweepAt(h.wf, new Date(due.getTime() + 120_000));
    expect(h.state.reads).toBe(4);
  });

  it('a return whose fail() throws once is not hidden: the load is asked again on the next sweep and then failed (S1)', async () => {
    const h = await heldRun('held-failthrow');
    h.state.returned = true;
    const spy = vi.spyOn(h.svc, 'fail').mockRejectedValueOnce(new Error('transient'));
    const first = await sweepAt(h.wf, new Date(NOW.getTime() + 11 * 60_000));
    expect(first.errors).toHaveLength(1);
    expect((await db.query(`select 1 from ops.load_check where transfer_id = $1`, [h.transfer.id])).rows).toHaveLength(0);
    const second = await sweepAt(h.wf, new Date(NOW.getTime() + 12 * 60_000));
    spy.mockRestore();
    expect(h.state.reads).toBe(2);
    expect(second).toMatchObject({ failed: 1, errors: [] });
    expect(await transfers.get(h.transfer.id)).toMatchObject({ state: 'failed' });
  });

  it('a held load the vendor does not know opens one case, records its marker and is not read again inside the interval (G1)', async () => {
    const h = await heldRun('held-unknown');
    const real = h.port.getLoad;
    let reads = 0;
    h.port.getLoad = async (id) => {
      reads += 1;
      throw new FundingError('UNKNOWN_LOAD', id);
    };
    const first = await sweepAt(h.wf, new Date(NOW.getTime() + 11 * 60_000));
    expect(first).toMatchObject({ errors: [], held: expect.any(Number) });
    await sweepAt(h.wf, new Date(NOW.getTime() + 30 * 60_000));
    expect(reads).toBe(1);
    expect((await db.query(`select 1 from ops.case where kind = 'load_unknown' and dedupe_key = $1`, [`load-unknown:${h.transfer.id}`])).rows).toHaveLength(1);
    expect((await db.query(`select 1 from ops.load_check where transfer_id = $1`, [h.transfer.id])).rows).toHaveLength(1);
    h.port.getLoad = real;
  });
});

/** T-1352 (REQ-WAL-005): the sweep follows a closed member's refund the vendor answered `pending` to the end. */
describe('the sweep follows a closed load\'s refund (T-1352, TST-WAL-005)', () => {
  const T0 = new Date('2026-11-02T09:00:00Z');
  const MIN = 60_000;
  const HOUR = 3_600_000;
  let cdb: TestDatabase;
  let app: App;
  let funding: FundingSimulator;
  let at = T0;
  let seq = 0;
  const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
  const count = async (sql: string, args: unknown[]) => (await cdb.query<{ n: number }>(sql, args)).rows[0]!.n;
  const refundCases = async (loadId: string) => (await cdb.query<{ payload: Record<string, unknown> }>(`select payload from ops.case where kind = 'load_member_closed_refund_failed' and dedupe_key = $1`, [`load-member-closed-refund:${loadId}`])).rows;
  const suspenseNet = async (...ids: string[]) => BigInt((await cdb.query<{ s: string | null }>(`select coalesce(sum(p.amount_minor), 0)::text as s from ledger.journal j join ledger.posting p on p.journal_id = j.id join ledger.account a on a.id = p.account_id where a.type::text = 'suspense' and j.transfer_id = any($1::uuid[])`, [ids])).rows[0]!.s ?? '0');

  async function register(phone: string): Promise<string> {
    const s = app.services;
    const started = await s.otp.start({ phone, locale: 'en' });
    const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
    const device = new SimPasskeyDevice();
    const r1 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: `dev-${phone}`, deviceName: 'Dana' });
    const r2 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: `dev-${phone}`, deviceName: 'Dana', response: await device.register(r1.options!) });
    return (await s.tokens.verifyAccess(r2.tokens!.accessToken)).partyId;
  }

  /** A closed member's card load refused with a refund the vendor answers `pending` (made at T0). */
  async function pendingRefund(phone: string) {
    const partyId = await register(phone);
    seq += 1;
    const input: LoadInput = { payerPartyId: partyId, memberPartyId: partyId, method: 'card', amount: money(5_000n, 'USD'), paymentMethodId: 'pm_slowrefund' };
    const loads = app.services.loads;
    const begun = await loads.begin(input, `sweep-refund-${seq}-${partyId.slice(-6)}`, T0);
    const transfer = await loads.submit(begun, T0);
    const vendor = await loads.pull(input, begun.idempotencyKey);
    await loads.link(transfer, vendor);
    expect((await app.services.closure.close(partyId, T0)).state).toBe('closed');
    await loads.applyVendorLoad(vendor.loadId, T0);
    const rt = (await app.services.transfers.byKey(closedRefundKey(transfer.id)))!;
    const refundId = (await cdb.query<{ external_id: string }>(`select external_id from ops.external_ref where entity_type = 'refund' and entity_id = $1`, [rt.id])).rows[0]!.external_id;
    return { partyId, load: transfer, rt, refundId };
  }
  const sweeper = (port: FundingPort = funding) => new LoadWorkflow(app.services.loads, port, () => at);
  const stateOf = async (id: string) => (await app.services.transfers.get(id))!.state;

  beforeAll(async () => {
    cdb = await createTestDatabase();
    const made = createRegistry('sim', fixedClock(T0.toISOString()) as AdvanceableClock);
    funding = made.simulators.simulators.funding;
    app = createApp({ db: cdb, registry: made.registry, market: 'US', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => T0, flags: new StaticFlags(undefined, { 'wallet.enabled': true }), pii, identity: new PostgresIdentityRepository(cdb, pii) });
  }, 60_000);
  afterAll(async () => cdb.close());

  it('a refund still pending is read each cycle once it is 10 minutes old and left alone; once confirmed, one sweep settles it with the release journal and suspense is back to zero', async () => {
    const m = await pendingRefund('+12125550901');
    const getRefund = vi.spyOn(funding, 'getRefund');
    at = new Date(T0.getTime() + 9 * MIN);
    expect((await sweeper().sweep()).refunds).toEqual({ read: 0, settled: 0, failed: 0 });
    at = new Date(T0.getTime() + 10 * MIN);
    expect((await sweeper().sweep()).refunds).toEqual({ read: 1, settled: 0, failed: 0 });
    at = new Date(T0.getTime() + 11 * MIN);
    expect((await sweeper().sweep()).refunds).toEqual({ read: 1, settled: 0, failed: 0 });
    expect(getRefund).toHaveBeenCalledTimes(2);
    expect(await stateOf(m.rt.id)).toBe('submitted');

    funding.settleRefund(m.refundId, 'succeeded');
    at = new Date(T0.getTime() + 12 * MIN);
    const report = await sweeper().sweep();
    expect(report.refunds).toEqual({ read: 1, settled: 1, failed: 0 });
    expect(report.errors).toEqual([]);
    expect(await stateOf(m.rt.id)).toBe('settled');
    expect(await count(`select count(*)::int as n from ledger.journal where idempotency_key = $1`, [`${closedRefundKey(m.load.id)}:settle`])).toBe(1);
    expect(await suspenseNet(m.load.id, m.rt.id)).toBe(0n);
    expect((await app.services.transfers.get(m.load.id))!).toMatchObject({ state: 'failed', failureCode: 'MEMBER_CLOSED' });
    expect(await refundCases(m.load.id)).toHaveLength(0);
    // The next sweep reads nothing for it.
    at = new Date(T0.getTime() + 13 * MIN);
    expect((await sweeper().sweep()).refunds.read).toBe(0);
    getRefund.mockRestore();
  });

  it('pending, then failed: the refund fails with the vendor\'s code, one case, the amount still in suspense, and a further sweep reads nothing for it', async () => {
    const m = await pendingRefund('+12125550902');
    funding.settleRefund(m.refundId, 'failed');
    at = new Date(T0.getTime() + 11 * MIN);
    expect((await sweeper().sweep()).refunds).toMatchObject({ settled: 0, failed: 1 });
    expect((await app.services.transfers.get(m.rt.id))!).toMatchObject({ state: 'failed', failureCode: 'REFUND_REFUSED' });
    const cs = await refundCases(m.load.id);
    expect(cs).toHaveLength(1);
    expect(cs[0]!.payload).toMatchObject({ loadTransferId: m.load.id, refundTransferId: m.rt.id, failureCode: 'REFUND_REFUSED' });
    expect(await suspenseNet(m.load.id, m.rt.id)).toBe(-5_000n);
    at = new Date(T0.getTime() + 12 * MIN);
    const again = await sweeper().sweep();
    expect(again.refunds.read).toBe(0);
    expect(await refundCases(m.load.id)).toHaveLength(1);
  });

  it('a getRefund that throws is recorded and the next refund is still read; unconfirmed after 24 hours opens one REFUND_UNCONFIRMED case, and at 23 hours none', async () => {
    const a = await pendingRefund('+12125550903');
    const b = await pendingRefund('+12125550904');
    const real = funding.getRefund.bind(funding);
    const down: FundingPort = { ...funding, createLoad: (i, k) => funding.createLoad(i, k), getLoad: (id) => funding.getLoad(id), parseWebhook: (h, x) => funding.parseWebhook(h, x), refund: (i, k) => funding.refund(i, k),
      getRefund: async (id: string): Promise<Refund> => {
        if (id === a.refundId) throw new FundingError('PROVIDER_UNAVAILABLE', 'down');
        return real(id);
      } };
    funding.settleRefund(b.refundId, 'succeeded');
    at = new Date(T0.getTime() + 23 * HOUR);
    const first = await sweeper(down).sweep();
    expect(first.errors.map((e) => e.transferId)).toEqual([a.rt.id]);
    expect(first.refunds).toEqual({ read: 2, settled: 1, failed: 0 });
    expect(await stateOf(b.rt.id)).toBe('settled');
    expect(await stateOf(a.rt.id)).toBe('submitted');
    expect(await refundCases(a.load.id)).toHaveLength(0);

    at = new Date(T0.getTime() + 24 * HOUR);
    await sweeper(down).sweep();
    await sweeper(down).sweep();
    const cs = await refundCases(a.load.id);
    expect(cs).toHaveLength(1);
    expect(cs[0]!.payload).toMatchObject({ loadTransferId: a.load.id, refundTransferId: a.rt.id, failureCode: 'REFUND_UNCONFIRMED' });
    expect(await stateOf(a.rt.id)).toBe('submitted');
    expect(await suspenseNet(a.load.id, a.rt.id)).toBe(-5_000n);
  });

  /** Three escalated pending refunds A, B, C (created in that order), each with a `REFUND_UNCONFIRMED` case. */
  async function threeEscalated(base: string) {
    // Earlier tests leave refunds pending: settle them at the vendor and sweep, so the limit below counts only these three.
    const rest = (await cdb.query<{ external_id: string }>(`select r.external_id from ops.transfer t join ops.external_ref r on r.entity_type = 'refund' and r.entity_id = t.id where t.kind = 'refund' and t.state = 'submitted' and t.idempotency_key like 'closed-load:%'`)).rows;
    for (const r of rest) funding.settleRefund(r.external_id, 'succeeded');
    at = new Date(Math.max(at.getTime(), T0.getTime() + 60 * HOUR));
    await sweeper().sweep();
    const a = await pendingRefund(`${base}1`);
    const b = await pendingRefund(`${base}2`);
    const c = await pendingRefund(`${base}3`);
    for (const m of [a, b, c]) {
      await cdb.query(`insert into ops.case (id, kind, dedupe_key, severity, status, payload, opened_at) values ($1, 'load_member_closed_refund_failed', $2, 'high', 'open', $3, $4)`, [uuidv7(T0), `load-member-closed-refund:${m.load.id}`, { failureCode: 'REFUND_UNCONFIRMED' }, T0]);
    }
    return { a, b, c };
  }

  // The three refunds are made at the same instant, so which of them the first sweep picks is the tie-break's business; the tests name them by when they were read.
  it('S1 rotation: sweep(…, 2) reads two of three escalated refunds; the vendor then settles the third; the next sweep reads that one first and settles it with its release journal', async () => {
    const all = await threeEscalated('+1212555110');
    const byVendor = new Map(Object.values(all).map((m) => [m.refundId, m]));
    const read: string[] = [];
    const spy = vi.spyOn(funding, 'getRefund').mockImplementation(async (id: string) => (read.push(id), FundingSimulator.prototype.getRefund.call(funding, id)));
    at = new Date(T0.getTime() + 61 * HOUR);
    const first = await sweeper().sweep(STALE_AFTER_MS, 100, 2);
    expect(first.refunds.read).toBe(2);
    const third = Object.values(all).find((m) => !read.includes(m.refundId))!;
    funding.settleRefund(third.refundId, 'succeeded');
    read.length = 0;
    at = new Date(T0.getTime() + 61 * HOUR + MIN);
    const second = await sweeper().sweep(STALE_AFTER_MS, 100, 2);
    expect(read[0]).toBe(third.refundId);
    expect(second.refunds.settled).toBe(1);
    expect(await stateOf(third.rt.id)).toBe('settled');
    expect(await count(`select count(*)::int as n from ledger.journal where idempotency_key = $1`, [`${closedRefundKey(third.load.id)}:settle`])).toBe(1);
    spy.mockRestore();
    for (const id of byVendor.keys()) if (id !== third.refundId) funding.settleRefund(id, 'succeeded');
    at = new Date(T0.getTime() + 61 * HOUR + 2 * MIN);
    await sweeper().sweep();
  });

  it('S2 a failing read rotates too: getRefund throws for the first refund read in sweep 1 (recorded), and sweep 2 reads the other two before it', async () => {
    const all = Object.values(await threeEscalated('+1212555120'));
    const read: string[] = [];
    let failing: string | undefined;
    const real = funding.getRefund.bind(funding);
    const flaky: FundingPort = { ...funding, createLoad: (i, k) => funding.createLoad(i, k), getLoad: (id) => funding.getLoad(id), parseWebhook: (h, x) => funding.parseWebhook(h, x), refund: (i, k) => funding.refund(i, k),
      getRefund: async (id: string): Promise<Refund> => {
        read.push(id);
        failing ??= id;
        if (id === failing) throw new FundingError('PROVIDER_UNAVAILABLE', 'down');
        return real(id);
      } };
    at = new Date(T0.getTime() + 62 * HOUR);
    const first = await sweeper(flaky).sweep(STALE_AFTER_MS, 100, 1);
    expect(read).toEqual([failing]);
    const bad = all.find((m) => m.refundId === failing)!;
    expect(first.errors.map((e) => e.transferId)).toContain(bad.rt.id);
    read.length = 0;
    at = new Date(T0.getTime() + 62 * HOUR + MIN);
    await sweeper(flaky).sweep(STALE_AFTER_MS, 100, 2);
    expect(read).toHaveLength(2);
    expect(read).not.toContain(failing);
    for (const m of all) funding.settleRefund(m.refundId, 'succeeded');
    at = new Date(T0.getTime() + 62 * HOUR + 2 * MIN);
    await sweeper().sweep();
  });

  it('CLOSED_REFUND_LIMIT is 50 and is what sweep() passes by default', async () => {
    expect(CLOSED_REFUND_LIMIT).toBe(50);
    const pending = vi.spyOn(await import('@zuz/api/wallet/load-closed'), 'pendingClosedRefunds');
    at = new Date(T0.getTime() + 63 * HOUR);
    await sweeper().sweep();
    expect(pending).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.anything(), expect.anything(), 50, expect.anything());
    pending.mockRestore();
  });
});

/**
 * T-1461 (REQ-WAL-003, TST-WAL-003): the sweep takes loads least recently asked first, and marks each before it acts, so stuck loads
 * rotate. Its own database, accounts and transfers (never the module-level ones): no load from another describe can take a slot.
 */
describe('the sweep takes the least recently asked first (T-1461, TST-WAL-003)', () => {
  let fdb: TestDatabase;
  let faccounts: AccountService;
  let ftransfers: TransferService;
  const T0 = new Date('2026-12-01T09:00:00Z');
  let fnow = T0;
  const fclock = () => fnow;
  const made: string[] = [];

  /** The scripted vendor with every read recorded, a set of load ids that throw, and a hold date for `on_hold`. */
  class Recording extends ScriptedVendor {
    readonly reads: string[] = [];
    readonly broken = new Set<string>();
    override async getLoad(loadId: string): Promise<Load> {
      this.reads.push(loadId);
      if (this.broken.has(loadId)) throw new FundingError('PROVIDER_UNAVAILABLE', 'flaky');
      const l = await super.getLoad(loadId);
      return l.status === 'on_hold' ? { ...l, holdUntil: '2026-12-20T00:00:00.000Z' } : l;
    }
  }
  const fservice = (port: FundingPort, provider: string): LoadService =>
    new LoadService({ db: fdb, port, ledger: new PostgresLedger(fdb), accounts: faccounts, transfers: ftransfers, memberships: new MembershipService(fdb, new PlanService(fdb), new BillingSimulator()), flags: new StaticFlags(undefined, { 'wallet.enabled': true }), provider });
  const favailable = async (party: string) => (await faccounts.purses(party)).find((p) => p.currency === 'USD')!.available.minor;
  const fjournals = async (key: string) => (await fdb.query<{ n: number }>(`select count(*)::int as n from ledger.journal where idempotency_key = $1`, [settleKey(key)])).rows[0]!.n;
  const askedAt = async (id: string) => (await fdb.query<{ t: Date }>(`select last_asked_at as t from ops.load_check where transfer_id = $1`, [id])).rows[0]?.t;

  const rig = (first: Load['status'] = 'requires_action') => {
    const vendor = new Recording(first);
    const svc = fservice(vendor, `f-${made.length}-${randomBytes(3).toString('hex')}`);
    const wf = new LoadWorkflow(svc, vendor, fclock);
    /** A load made at `at`; the transfer id, its vendor load id (unlinked: undefined) and its party. */
    const make = async (at: Date, extra: Partial<LoadInput> = {}) => {
      fnow = at;
      const party = uuidv7(at);
      const key = `f-${party}`;
      try {
        await wf.run(input(party, 10_000n, extra), key);
      } catch (e) {
        if ((e as { code?: string }).code !== 'PROVIDER_UNAVAILABLE') throw e; // the pull never returned: the load stays submitted and unlinked
      }
      const t = (await ftransfers.byKey(key))!;
      made.push(t.id);
      return { id: t.id, key, party, loadId: await svc.vendorLoadOf(t.id) };
    };
    const sweep = async (at: Date, limit: number) => {
      vendor.reads.length = 0;
      fnow = at;
      const report = await wf.sweep(STALE_AFTER_MS, limit);
      return { report, reads: [...vendor.reads] };
    };
    return { vendor, svc, wf, make, sweep };
  };
  const LATE = (ms: number) => new Date(T0.getTime() + 3 * STALE_AFTER_MS + ms);

  beforeAll(async () => {
    fdb = await createTestDatabase();
    faccounts = new AccountService(fdb, new PostgresLedger(fdb));
    ftransfers = new TransferService(fdb);
  }, 60_000);
  afterAll(async () => fdb.close());
  // What one test leaves open must not fill the next one's slots.
  afterEach(async () => {
    await fdb.query(`update ops.transfer set state = 'cancelled' where id = any($1::uuid[])`, [made.splice(0)]);
  });

  it('F1: three loads that need the payer rotate through two slots; a newer paid load is settled within two sweeps', async () => {
    const r = rig();
    const [a, b, c] = [await r.make(T0), await r.make(new Date(T0.getTime() + 1_000)), await r.make(new Date(T0.getTime() + 2_000))];
    const d = await r.make(new Date(T0.getTime() + 3_000));
    r.vendor.script.set(d.loadId!, ['succeeded']);
    const one = await r.sweep(LATE(0), 2);
    expect(one.reads).toEqual([a.loadId, b.loadId]);
    const two = await r.sweep(LATE(60_000), 2);
    expect(two.reads).toEqual([c.loadId, d.loadId]);
    expect(two.report).toMatchObject({ settled: 1, errors: [] });
    expect(await ftransfers.get(d.id)).toMatchObject({ state: 'settled' });
    expect(await favailable(d.party)).toBe(10_000n);
    expect(await fjournals(d.key)).toBe(1);
    // And the rotation goes on: the two oldest are asked again before anyone is asked twice in a row.
    expect((await r.sweep(LATE(120_000), 2)).reads).toEqual([a.loadId, b.loadId]);
  });

  it('F2: a read that throws still goes to the back of the queue', async () => {
    const r = rig();
    const y = await r.make(T0);
    const x = await r.make(new Date(T0.getTime() + 1_000));
    const z = await r.make(new Date(T0.getTime() + 2_000));
    r.vendor.broken.add(x.loadId!);
    const one = await r.sweep(LATE(0), 2);
    expect(one.reads).toEqual([y.loadId, x.loadId]);
    expect(one.report.errors).toEqual([{ transferId: x.id, error: 'flaky' }]);
    const two = await r.sweep(LATE(60_000), 2);
    expect(two.reads).toEqual([z.loadId, y.loadId]);
    expect(two.reads).not.toContain(x.loadId);
  });

  it('F3: a submitted load whose pull never returned is taken, not read, and goes to the back', async () => {
    const r = rig();
    const u = await r.make(T0, { paymentMethodId: 'pm_outage' });
    const v = await r.make(new Date(T0.getTime() + 1_000));
    expect(u.loadId).toBeUndefined();
    const at = LATE(0);
    const one = await r.sweep(at, 1);
    expect(one.report).toMatchObject({ attempted: 1, errors: [] });
    expect(one.reads).toEqual([]);
    expect(await ftransfers.get(u.id)).toMatchObject({ state: 'submitted' });
    expect(await askedAt(u.id)).toEqual(at);
    const two = await r.sweep(LATE(60_000), 1);
    expect(two.reads).toEqual([v.loadId]);
  });

  it('F4: a held load whose fail throws is not marked by the sweep; a load read on_hold is held once and read again only after HELD_RECHECK_MS', async () => {
    const r = rig('processing');
    const h = await r.make(T0);
    r.vendor.script.set(h.loadId!, ['on_hold']);
    const at = LATE(0);
    expect((await r.sweep(at, 5)).reads).toEqual([h.loadId]);
    expect(await ftransfers.get(h.id)).toMatchObject({ state: 'pending_hold' });
    // Marked before its read (Rule 4): not read again until the interval has passed.
    // Also met by the 10-minute stale window (updated_at moved at `at`); the HELD_RECHECK_MS - 1 read below is the real pin.
    expect((await r.sweep(new Date(at.getTime() + 60_000), 5)).reads).toEqual([]);
    expect((await r.sweep(new Date(at.getTime() + HELD_RECHECK_MS - 1), 5)).reads).toEqual([]);
    const due = new Date(at.getTime() + HELD_RECHECK_MS);
    // The bank returned the debit, and failing the load throws once: the sweep does not mark the row, so the next cycle asks again.
    r.vendor.script.set(h.loadId!, ['failed']);
    const spy = vi.spyOn(r.svc, 'fail').mockRejectedValueOnce(new Error('transient'));
    const first = await r.sweep(due, 5);
    expect(first.reads).toEqual([h.loadId]);
    expect(first.report.errors).toHaveLength(1);
    expect(await askedAt(h.id)).toEqual(at);
    const second = await r.sweep(new Date(due.getTime() + 60_000), 5);
    spy.mockRestore();
    expect(second.reads).toEqual([h.loadId]);
    expect(second.report).toMatchObject({ failed: 1, errors: [] });
    expect(await ftransfers.get(h.id)).toMatchObject({ state: 'failed' });
  });

  describe('a lapsed hosted load is failed PAGE_EXPIRED, and a payment after that opens a case (T-1460, TST-WAL-003)', () => {
    const PAGE = (expiresAt?: Date): Partial<Load> => ({ action: { type: 'payment_page', url: 'https://pay.example/x', ...(expiresAt ? { expiresAt: expiresAt.toISOString() } : {}) } });
    const EXPIRES = new Date(T0.getTime() + 3_600_000);
    const LAPSED = new Date(EXPIRES.getTime() + EXPIRY_GRACE_MS);
    const keyJournals = async (key: string) => (await fdb.query<{ n: number }>(`select count(*)::int as n from ledger.journal where idempotency_key = any($1::text[])`, [[settleKey(key), holdKey(key), closedKey(key)]])).rows[0]!.n;
    const lateCases = async (id: string) => (await fdb.query<{ status: string; payload: Record<string, unknown> }>(`select status, payload from ops.case where kind = 'load_paid_after_expiry' and dedupe_key = $1`, [`load-paid-after-expiry:${id}`])).rows;
    const read = (l: { loadId: string | undefined }, status: Load['status'], page: Partial<Load> = PAGE(EXPIRES)): Load => ({ loadId: l.loadId!, method: 'apple_pay', amount: money(10_000n, 'USD'), status, ...page });
    const paged = async (r: ReturnType<typeof rig>, at = T0) => {
      const l = await r.make(at);
      r.vendor.extra.set(l.loadId!, PAGE(EXPIRES));
      return l;
    };

    it('E1: expires on our clock only after the grace; no journal, no purse change; a replay, the event path and a runLoad rerun leave it failed', async () => {
      const r = rig();
      const a = await paged(r);
      const early = await r.sweep(new Date(LAPSED.getTime() - 1), 5);
      expect(early.report).toMatchObject({ open: 1, expired: 0, failed: 0 });
      expect(await ftransfers.get(a.id)).toMatchObject({ state: 'submitted' });
      const due = await r.sweep(LAPSED, 5);
      expect(due.report).toMatchObject({ expired: 1, failed: 0, open: 0, errors: [] });
      expect(await ftransfers.get(a.id)).toMatchObject({ state: 'failed', failureCode: 'PAGE_EXPIRED' });
      expect((await ftransfers.history(a.id)).at(-1)).toMatchObject({ to: 'failed', reason: 'payment page expired' });
      expect(await keyJournals(a.key)).toBe(0);
      expect(await favailable(a.party)).toBe(0n);
      const again = await r.sweep(new Date(LAPSED.getTime() + 60_000), 5);
      expect(again.reads).toEqual([]);
      const created = r.vendor.byKey.size;
      expect(await r.svc.applyVendorLoad(a.loadId!, LAPSED)).toMatchObject({ state: 'failed', failureCode: 'PAGE_EXPIRED' });
      fnow = LAPSED;
      const rerun = await r.wf.run(input(a.party, 10_000n), a.key);
      expect(rerun).toMatchObject({ replayed: true, transfer: { id: a.id, state: 'failed' } });
      expect(r.vendor.byKey.size).toBe(created);
      expect(await keyJournals(a.key)).toBe(0);
      expect(await lateCases(a.id)).toHaveLength(0);
    });

    it('E2: no expiresAt, a clientSecret without a page, a processing read, a credit port: nothing expires; a database error is reported, not swallowed', async () => {
      const r = rig();
      const none = await r.make(T0);
      r.vendor.extra.set(none.loadId!, PAGE());
      const secret = await r.make(new Date(T0.getTime() + 1_000));
      r.vendor.extra.set(secret.loadId!, { clientSecret: 'cs_x' });
      const proc = await paged(r, new Date(T0.getTime() + 2_000));
      r.vendor.script.set(proc.loadId!, ['processing']);
      const boom = await paged(r, new Date(T0.getTime() + 3_000));
      const far = new Date(T0.getTime() + 30 * 86_400_000);
      const spy = vi.spyOn(ftransfers, 'apply').mockRejectedValueOnce(new Error('db down'));
      const one = await r.sweep(far, 10);
      spy.mockRestore();
      expect(one.report).toMatchObject({ expired: 0, errors: [{ transferId: boom.id, error: 'db down' }] });
      for (const l of [none, secret, proc, boom]) expect(await ftransfers.get(l.id)).toMatchObject({ state: 'submitted' });
      const two = await r.sweep(new Date(far.getTime() + 60_000), 10);
      expect(two.report).toMatchObject({ expired: 1, errors: [] });
      expect(await ftransfers.get(boom.id)).toMatchObject({ state: 'failed', failureCode: 'PAGE_EXPIRED' });
      for (const l of [none, secret, proc]) expect(await ftransfers.get(l.id)).toMatchObject({ state: 'submitted' });
      const withCredit = new LoadService({ db: fdb, port: r.vendor, ledger: new PostgresLedger(fdb), accounts: faccounts, transfers: ftransfers, memberships: new MembershipService(fdb, new PlanService(fdb), new BillingSimulator()), flags: new StaticFlags(undefined, { 'wallet.enabled': true }), provider: 'x', credit: {} as unknown as FundingCreditPort });
      expect(await withCredit.expireLapsed((await ftransfers.get(none.id))!, read(none, 'requires_action', PAGE(EXPIRES)), far)).toBeUndefined();
    });

    it('E3: expire and settle or hold take turns on the load row: whichever commits first wins, the loser posts nothing', async () => {
      const r = rig();
      const a = await paged(r);
      const staleA = (await ftransfers.get(a.id))!;
      // A settle that raced ahead: its journal is posted, the row has not moved yet.
      const partner = await faccounts.systemAccount('partner_settlement', 'USD');
      const wallet = await faccounts.memberAccount(a.party, 'wallet', 'USD');
      await new PostgresLedger(fdb).post({ idempotencyKey: settleKey(a.key), kind: 'load', postings: [{ accountId: partner, currency: 'USD', amountMinor: 10_000n }, { accountId: wallet, currency: 'USD', amountMinor: -10_000n }] });
      expect(await r.svc.expireLapsed(staleA, read(a, 'requires_action'), LAPSED)).toBeUndefined();
      expect(await ftransfers.get(a.id)).toMatchObject({ state: 'submitted' });

      const b = await paged(r);
      const staleB = (await ftransfers.get(b.id))!;
      expect(await r.svc.expireLapsed(staleB, read(b, 'requires_action'), LAPSED)).toMatchObject({ state: 'failed', failureCode: 'PAGE_EXPIRED' });
      const settled = await r.svc.settle(staleB, read(b, 'succeeded'), b.key, LAPSED);
      expect(settled).toMatchObject({ state: 'failed', failureCode: 'PAGE_EXPIRED' });
      expect(await keyJournals(b.key)).toBe(0);
      const cs = await lateCases(b.id);
      expect(cs).toHaveLength(1);
      expect(BigInt((cs[0]!.payload['amount'] as { minor: string }).minor)).toBe(10_000n);
      expect(cs[0]!.payload).toMatchObject({ vendorStatus: 'succeeded', failureCode: 'PAGE_EXPIRED' });

      const c = await paged(r);
      const staleC = (await ftransfers.get(c.id))!;
      await r.svc.expireLapsed(staleC, read(c, 'requires_action'), LAPSED);
      expect(await r.svc.hold(staleC, '2026-12-20T00:00:00.000Z', LAPSED)).toMatchObject({ state: 'failed', failureCode: 'PAGE_EXPIRED' });
      expect(await keyJournals(c.key)).toBe(0);
      expect((await lateCases(c.id)).map((x) => x.payload['vendorStatus'])).toEqual(['on_hold']);
    });

    it('a settle or hold on a row that is neither submitted nor expired (settled here) throws IDEMPOTENCY_CONFLICT and posts no journal', async () => {
      const r = rig();
      const a = await r.make(T0);
      const stale = (await ftransfers.get(a.id))!;
      await fdb.query(`update ops.transfer set state = 'settled' where id = $1`, [a.id]);
      await expect(r.svc.settle(stale, read(a, 'succeeded', {}), a.key, LAPSED)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
      await expect(r.svc.hold(stale, '2026-12-20T00:00:00.000Z', LAPSED)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
      expect(await keyJournals(a.key)).toBe(0);
    });

    it('E4: the watch re-reads an expired load every HELD_RECHECK_MS for 7 days, opens one case, posts nothing and counts watched', async () => {
      const r = rig();
      const w = await paged(r);
      expect((await r.sweep(LAPSED, 5)).report).toMatchObject({ expired: 1 });
      r.vendor.script.set(w.loadId!, ['succeeded']);
      const before = await r.sweep(new Date(LAPSED.getTime() + HELD_RECHECK_MS - 1), 5);
      expect(before.reads).toEqual([]);
      const at = new Date(LAPSED.getTime() + HELD_RECHECK_MS);
      const one = await r.sweep(at, 5);
      expect(one.reads).toEqual([w.loadId]);
      expect(one.report).toMatchObject({ watched: 1, failed: 0, settled: 0, open: 0, expired: 0, errors: [] });
      expect(await lateCases(w.id)).toHaveLength(1);
      expect(await keyJournals(w.key)).toBe(0);
      expect(await ftransfers.get(w.id)).toMatchObject({ state: 'failed', failureCode: 'PAGE_EXPIRED' });
      const two = await r.sweep(new Date(at.getTime() + HELD_RECHECK_MS), 5);
      expect(two.reads).toEqual([w.loadId]);
      expect(two.report).toMatchObject({ watched: 1, failed: 0 });
      expect(await lateCases(w.id)).toHaveLength(1);
      // People decide the case: an unchanged read leaves it resolved; a changed status reopens it.
      await fdb.query(`update ops.case set status = 'resolved' where dedupe_key = $1`, [`load-paid-after-expiry:${w.id}`]);
      await r.sweep(new Date(at.getTime() + 2 * HELD_RECHECK_MS), 5);
      expect((await lateCases(w.id)).map((c) => c.status)).toEqual(['resolved']);
      r.vendor.script.set(w.loadId!, ['processing']);
      await r.sweep(new Date(at.getTime() + 3 * HELD_RECHECK_MS), 5);
      expect((await lateCases(w.id)).map((c) => c.status)).toEqual(['open']);
      expect((await r.sweep(new Date(LAPSED.getTime() + LATE_PAYMENT_WATCH_MS + 86_400_000), 5)).reads).toEqual([]);
    });

    it('E5: the event path (applyVendorLoad) on an expired load read on_hold opens the case once and returns the failed transfer', async () => {
      const r = rig();
      const a = await paged(r);
      await r.sweep(LAPSED, 5);
      r.vendor.script.set(a.loadId!, ['on_hold']);
      for (let i = 0; i < 2; i += 1) expect(await r.svc.applyVendorLoad(a.loadId!, LAPSED)).toMatchObject({ id: a.id, state: 'failed', failureCode: 'PAGE_EXPIRED' });
      expect(await lateCases(a.id)).toHaveLength(1);
      expect(await keyJournals(a.key)).toBe(0);
    });

    const twiceCases = async (id: string) => (await fdb.query<{ status: string; payload: Record<string, unknown> }>(`select status, payload from ops.case where kind = 'load_paid_twice' and dedupe_key = $1`, [`load-paid-twice:${id}`])).rows;

    it('D4 (T-1467): a held load whose read shows two live payments opens one load_paid_twice case; the transfer and journals stay as they were', async () => {
      const r = rig('processing');
      const h = await r.make(T0);
      r.vendor.script.set(h.loadId!, ['on_hold']);
      const at = LATE(0);
      await r.sweep(at, 5);
      expect(await ftransfers.get(h.id)).toMatchObject({ state: 'pending_hold' });
      expect(await twiceCases(h.id)).toHaveLength(0);
      const journalsBefore = await keyJournals(h.key);
      r.vendor.extra.set(h.loadId!, { metadata: { livePaymentIds: 'v:1:p1,v:1:p2' } });
      const due = new Date(at.getTime() + HELD_RECHECK_MS);
      const out = await r.sweep(due, 5);
      expect(out.report).toMatchObject({ failed: 0, errors: [] });
      expect(await ftransfers.get(h.id)).toMatchObject({ state: 'pending_hold' });
      expect(await keyJournals(h.key)).toBe(journalsBefore);
      const rows = await twiceCases(h.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.payload.paymentIds).toEqual(['v:1:p1', 'v:1:p2']);
      await r.sweep(new Date(due.getTime() + HELD_RECHECK_MS), 5);
      expect(await twiceCases(h.id)).toHaveLength(1);
    });

    it('D5 (T-1467): the watch of an expired load reopens a resolved case when a second payment id appears', async () => {
      const r = rig();
      const w = await paged(r);
      expect((await r.sweep(LAPSED, 5)).report).toMatchObject({ expired: 1 });
      r.vendor.script.set(w.loadId!, ['succeeded']);
      r.vendor.extra.set(w.loadId!, { ...PAGE(EXPIRES), metadata: { livePaymentIds: 'v:1:p1' } });
      const at = new Date(LAPSED.getTime() + HELD_RECHECK_MS);
      await r.sweep(at, 5);
      expect((await lateCases(w.id)).map((c) => c.payload.paymentIds)).toEqual([['v:1:p1']]);
      await fdb.query(`update ops.case set status = 'resolved' where dedupe_key = $1`, [`load-paid-after-expiry:${w.id}`]);
      r.vendor.extra.set(w.loadId!, { ...PAGE(EXPIRES), metadata: { livePaymentIds: 'v:1:p1,v:1:p2' } });
      const next = await r.sweep(new Date(at.getTime() + HELD_RECHECK_MS), 5);
      expect(next.report).toMatchObject({ watched: 1, failed: 0, errors: [] });
      const rows = await lateCases(w.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.status).toBe('open');
      expect(rows[0]!.payload.paymentIds).toEqual(['v:1:p1', 'v:1:p2']);
      expect(await keyJournals(w.key)).toBe(0);
    });

    it('H1 (T-1461 review): a held load whose read keeps throwing is marked, so it does not sit first every cycle', async () => {
      const r = rig('processing');
      const h = await r.make(T0);
      r.vendor.script.set(h.loadId!, ['on_hold']);
      const at = LATE(0);
      await r.sweep(at, 5);
      expect(await ftransfers.get(h.id)).toMatchObject({ state: 'pending_hold' });
      r.vendor.broken.add(h.loadId!);
      const due = new Date(at.getTime() + HELD_RECHECK_MS);
      const one = await r.sweep(due, 5);
      expect(one.report.errors).toEqual([{ transferId: h.id, error: 'flaky' }]);
      expect(await askedAt(h.id)).toEqual(due);
      expect((await r.sweep(new Date(due.getTime() + 60_000), 5)).reads).toEqual([]);
    });
  });
});

describe('a load whose request got no answer (T-2024, TST-WAL-001, TST-WAL-002)', () => {
  const T0 = new Date('2026-12-01T09:00:00Z');
  const MIN = 60_000;
  let qdb: TestDatabase;
  let qaccounts: AccountService;
  let qtransfers: TransferService;
  let at = T0;
  const flags = new StaticFlags(undefined, { 'wallet.enabled': true });

  /** The simulator behind a line that can lose a request before the charge or the answer after it, with a hook at each point where two runs can cross. */
  class Line implements FundingPort {
    readonly sim = new FundingSimulator(fixedClock(at.toISOString()));
    /** Every key a load was asked for, and the key of every charge made. */
    readonly asked: string[] = [];
    readonly charged = new Map<string, Load>();
    lose: 'request' | 'answer' | undefined;
    beforeCharge: (() => Promise<unknown>) | undefined;
    afterFind: (() => Promise<unknown>) | undefined;
    async createLoad(input: Parameters<FundingPort['createLoad']>[0], key: string): Promise<Load> {
      this.asked.push(key);
      const [lose, hook] = [this.lose, this.beforeCharge];
      this.lose = this.beforeCharge = undefined;
      await hook?.();
      if (lose === 'request') throw new FundingError('PROVIDER_UNAVAILABLE', 'lost');
      const l = await this.sim.createLoad(input, key);
      this.charged.set(key, l);
      if (lose === 'answer') throw new FundingError('PROVIDER_UNAVAILABLE', 'lost');
      return l;
    }
    async findLoad(customerId: string, key: string): Promise<Load | undefined> {
      const found = await this.sim.findLoad!(customerId, key);
      const hook = this.afterFind;
      this.afterFind = undefined;
      await hook?.();
      return found;
    }
    getLoad = (id: string) => this.sim.getLoad(id);
    refund = (i: Parameters<FundingPort['refund']>[0], k: string) => this.sim.refund(i, k);
    getRefund = (id: string) => this.sim.getRefund(id);
    parseWebhook = (h: Record<string, string>, b: string) => this.sim.parseWebhook(h, b);
  }

  const rig = (port: FundingPort = new Line(), provider = `q-${randomBytes(3).toString('hex')}`) => {
    const svc = new LoadService({ db: qdb, port, ledger: new PostgresLedger(qdb), accounts: qaccounts, transfers: qtransfers, memberships: new MembershipService(qdb, new PlanService(qdb), new BillingSimulator()), flags, provider });
    return { line: port as Line, provider, svc, wf: new LoadWorkflow(svc, port, () => at) };
  };
  type Rig = ReturnType<typeof rig>;
  /** Time goes on for the service and for the database's record of the requests. */
  const pass = async (ms: number): Promise<void> => {
    at = new Date(at.getTime() + ms);
    await qdb.query(`update ops.workflow_marker set created_at = created_at - make_interval(secs => $1) where kind = 'load_sent'`, [ms / 1000]);
  };
  const lost = async (r: Rig, lose: 'request' | 'answer' | undefined, extra: Partial<LoadInput> = {}, named?: string) => {
    const party = uuidv7(at);
    const key = named ?? `q-${party}`;
    const again = () => r.wf.run(input(party, 10_000n, { paymentMethodId: 'pm_ok', ...extra }), key);
    r.line.lose = lose;
    if (lose) await expect(again()).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    else await again();
    return { party, key, again, id: (await qtransfers.byKey(key))!.id };
  };
  const get = (id: string) => qtransfers.get(id);
  const wallet = async (party: string) => (await qaccounts.purses(party)).find((p) => p.currency === 'USD')!.available.minor;
  const booked = async (key: string) => (await qdb.query<{ n: number }>(`select count(*)::int as n from ledger.journal where idempotency_key like $1 || ':%'`, [key])).rows[0]!.n;
  const cases = async (id: string) => (await qdb.query<{ kind: string; status: string; payload: Record<string, unknown> }>(`select kind, status, payload from ops.case where payload->>'transferId' = $1`, [id])).rows;
  const notify = async (r: Rig, load: Load) => {
    const hook = r.line.sim.webhookFor(load.loadId, 'succeeded');
    const v = await r.svc.webhookVerifier().verify(hook.headers, hook.rawBody, at);
    return r.svc.applyWebhook({ provider: 'funding', eventId: v.eventId, receivedAt: at.toISOString(), signatureOk: true, payload: v.payload }, at);
  };

  beforeAll(async () => {
    qdb = await createTestDatabase();
    qaccounts = new AccountService(qdb, new PostgresLedger(qdb));
    qtransfers = new TransferService(qdb);
  }, 60_000);
  afterAll(async () => qdb.close());
  afterEach(async () => {
    await qdb.query(`update ops.transfer set state = 'cancelled' where state in ('submitted', 'pending_hold', 'failed')`);
    await qdb.query(`update ops.auto_reload set enabled = false`);
  });

  it('U1: the answer lost after the charge: the sweep finds the load by its key, links it and settles it once, and asks for no load', async () => {
    const r = rig();
    const a = await lost(r, 'answer');
    expect(await get(a.id)).toMatchObject({ state: 'submitted' });
    // The event of a load nobody has linked yet is no load of ours.
    expect(await notify(r, r.line.charged.get(a.key)!)).toBeUndefined();
    await pass(STALE_AFTER_MS);
    expect(await r.wf.sweep()).toMatchObject({ attempted: 1, settled: 1, vendorReads: 1, errors: [] });
    expect(await get(a.id)).toMatchObject({ state: 'settled' });
    expect(await r.svc.vendorLoadOf(a.id)).toBe(r.line.charged.get(a.key)!.loadId);
    expect(await notify(r, r.line.charged.get(a.key)!)).toMatchObject({ id: a.id, state: 'settled' });
    await pass(STALE_AFTER_MS);
    expect(await r.wf.sweep()).toMatchObject({ attempted: 0 });
    expect(await a.again()).toMatchObject({ replayed: true, transfer: { state: 'settled' } });
    expect(r.line.asked).toEqual([a.key]);
    expect(await booked(a.key)).toBe(1);
    expect(await wallet(a.party)).toBe(10_000n);
  });

  it('U2: lost before the charge: nothing is decided until the request is SEND_SETTLED_MS old, then the load fails with no journal and is never sent again', async () => {
    const r = rig();
    const a = await lost(r, 'request');
    await pass(SEND_SETTLED_MS - MIN);
    expect(await r.wf.sweep()).toMatchObject({ attempted: 1, open: 1, failed: 0, errors: [] });
    expect(await get(a.id)).toMatchObject({ state: 'submitted' });
    await pass(MIN);
    expect(await r.wf.sweep()).toMatchObject({ attempted: 1, open: 0, failed: 1, errors: [] });
    expect(await get(a.id)).toMatchObject({ state: 'failed', failureCode: 'NO_CHARGE_FOUND' });
    expect(await a.again()).toMatchObject({ replayed: true, transfer: { id: a.id, state: 'failed' } });
    expect(r.line.asked).toEqual([a.key]);
    expect(r.line.charged.size).toBe(0);
    expect(await booked(a.key)).toBe(0);
    expect(await wallet(a.party)).toBe(0n);
    expect(await cases(a.id)).toEqual([]);
  });

  it('U3: a repeat of the request starts the wait again', async () => {
    const r = rig();
    const a = await lost(r, 'request');
    await pass(SEND_SETTLED_MS - MIN);
    r.line.lose = 'request';
    await expect(a.again()).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    await pass(2 * MIN);
    expect(await r.wf.sweep()).toMatchObject({ open: 1, failed: 0 });
    await pass(SEND_SETTLED_MS - 2 * MIN);
    expect(await r.wf.sweep()).toMatchObject({ open: 0, failed: 1 });
  });

  it('U4: a repeat that is sent while the sweep reads "none" keeps the load: the sweep decides nothing and the charge is booked once', async () => {
    const r = rig();
    const a = await lost(r, 'request');
    await pass(SEND_SETTLED_MS);
    // The request is noted and on its way to the charge when the sweep comes to its decision.
    let repeat: Promise<unknown> = Promise.resolve();
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    r.line.afterFind = () => new Promise<void>((sent) => {
      r.line.beforeCharge = async () => (sent(), held);
      repeat = a.again();
    });
    expect(await r.wf.sweep()).toMatchObject({ attempted: 1, open: 1, failed: 0, errors: [] });
    expect(await get(a.id)).toMatchObject({ state: 'submitted' });
    release();
    expect(await repeat).toMatchObject({ transfer: { state: 'settled' } });
    expect(await wallet(a.party)).toBe(10_000n);
    expect(await booked(a.key)).toBe(1);
  });

  it('U5: a repeat that finds its load ended between its look and its request charges nothing and answers with the load as it is', async () => {
    const r = rig();
    const a = await lost(r, 'request');
    await pass(SEND_SETTLED_MS);
    const linked = vi.spyOn(r.svc, 'linkedLoad').mockImplementationOnce(async () => {
      expect(await r.wf.sweep()).toMatchObject({ failed: 1 });
      return undefined;
    });
    expect(await a.again()).toMatchObject({ replayed: true, transfer: { id: a.id, state: 'failed', failureCode: 'NO_CHARGE_FOUND' } });
    linked.mockRestore();
    expect(r.line.asked).toEqual([a.key]);
    expect(r.line.charged.size).toBe(0);
  });

  it('U6: an outage of the read decides nothing, and one case opens when it lasts UNANSWERED_CASE_AFTER_MS', async () => {
    const r = rig();
    const a = await lost(r, 'request');
    r.line.findLoad = async () => { throw new FundingError('PROVIDER_UNAVAILABLE', 'down'); };
    await pass(UNANSWERED_CASE_AFTER_MS - 1);
    expect(await r.wf.sweep()).toMatchObject({ failed: 0, errors: [{ transferId: a.id, error: 'down' }] });
    expect(await cases(a.id)).toEqual([]);
    await pass(1);
    for (let i = 0; i < 2; i += 1) expect(await r.wf.sweep()).toMatchObject({ failed: 0, errors: [{ transferId: a.id }] });
    expect(await get(a.id)).toMatchObject({ state: 'submitted' });
    expect(await cases(a.id)).toMatchObject([{ kind: 'recon_break', payload: { reason: 'load_unanswered', idempotencyKey: a.key, provider: r.provider } }]);
  });

  it('U7: with a provider that has no findLoad the load stays as it is; one case opens after a day and stays decided', async () => {
    const vendor = new ScriptedVendor('succeeded');
    const r = rig(vendor);
    const party = uuidv7(at);
    await expect(r.wf.run(input(party, 10_000n, { paymentMethodId: 'pm_outage' }), `q-${party}`)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    const t = (await qtransfers.byKey(`q-${party}`))!;
    await pass(UNANSWERED_CASE_AFTER_MS - 1);
    expect(await r.wf.sweep()).toMatchObject({ open: 1, vendorReads: 0, errors: [] });
    expect(await cases(t.id)).toEqual([]);
    await pass(1);
    expect(await r.wf.sweep()).toMatchObject({ open: 1, errors: [] });
    const [opened] = await cases(t.id);
    expect(opened).toMatchObject({ kind: 'recon_break', status: 'open', payload: { reason: 'load_unanswered', amount: { minor: '10000', currency: 'USD' } } });
    await qdb.query(`update ops.case set status = 'resolved' where payload->>'transferId' = $1`, [t.id]);
    await r.wf.sweep();
    expect(await cases(t.id)).toMatchObject([{ status: 'resolved' }]);
    expect(await get(t.id)).toMatchObject({ state: 'submitted' });
    // The member's repeat still completes it.
    expect(await r.wf.run(input(party, 10_000n), `q-${party}`)).toMatchObject({ transfer: { id: t.id, state: 'settled' } });
  });

  it('U8: a load asked of one provider is not decided by another, which is not asked for it either', async () => {
    const [first, second] = [rig(), rig()];
    const a = await lost(first, 'answer');
    await pass(UNANSWERED_CASE_AFTER_MS);
    expect(await second.wf.sweep()).toMatchObject({ open: 1, failed: 0, vendorReads: 0, errors: [] });
    expect(await cases(a.id)).toMatchObject([{ payload: { reason: 'load_unanswered' } }]);
    await expect(second.wf.run(input(a.party, 10_000n), a.key)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(second.line.asked).toEqual([]);
    expect(await first.wf.sweep()).toMatchObject({ settled: 1 });
    expect(await wallet(a.party)).toBe(10_000n);

    // One linked to the first provider before its requests were noted.
    const b = await lost(first, 'answer');
    await qdb.query(`set session_replication_role = replica`);
    await qdb.query(`delete from ops.workflow_marker where kind = 'load_sent' and subject_id = $1`, [b.id]);
    await qdb.query(`set session_replication_role = origin`);
    await first.svc.link((await get(b.id))!, first.line.charged.get(b.key)!);
    await pass(SEND_SETTLED_MS);
    expect(await second.wf.sweep()).toMatchObject({ open: 1, failed: 0, vendorReads: 0 });
    await expect(second.wf.run(input(b.party, 10_000n), b.key)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(second.line.asked).toEqual([]);
  });

  it('U9: a load our records name no request for is settled when it is found and never failed when it is not', async () => {
    const r = rig();
    const [a, b] = [await lost(r, 'answer'), await lost(r, 'request')];
    await qdb.query(`set session_replication_role = replica`);
    await qdb.query(`delete from ops.workflow_marker where kind = 'load_sent'`);
    await qdb.query(`set session_replication_role = origin`);
    await pass(UNANSWERED_CASE_AFTER_MS);
    expect(await r.wf.sweep()).toMatchObject({ settled: 1, open: 1, failed: 0, errors: [] });
    expect(await get(a.id)).toMatchObject({ state: 'settled' });
    expect(await get(b.id)).toMatchObject({ state: 'submitted' });
    expect(await cases(b.id)).toMatchObject([{ payload: { reason: 'load_unanswered' } }]);
  });

  it('U10: a payment that turns up after the load ended opens one case, posts no journal and leaves the load failed', async () => {
    const r = rig();
    const a = await lost(r, 'request');
    await pass(SEND_SETTLED_MS);
    const stale = (await get(a.id))!;
    expect(await r.wf.sweep()).toMatchObject({ failed: 1 });
    const late = await r.line.sim.createLoad({ customerId: a.party, method: 'apple_pay', amount: money(10_000n, 'USD'), paymentMethodId: 'pm_ok' }, a.key);
    // Watched like an expired page: once per HELD_RECHECK_MS, for LATE_PAYMENT_WATCH_MS.
    await pass(HELD_RECHECK_MS - 1);
    expect(await r.wf.sweep()).toMatchObject({ attempted: 0 });
    await pass(1);
    expect(await r.wf.sweep()).toMatchObject({ attempted: 1, watched: 1, failed: 0, settled: 0, errors: [] });
    expect(await cases(a.id)).toMatchObject([{ kind: 'load_paid_after_failure', payload: { loadId: late.loadId, failureCode: 'NO_CHARGE_FOUND', vendorStatus: 'succeeded', paymentIds: [late.loadId] } }]);
    // Its event, the next watch and a run that still holds the load as submitted all end there.
    expect(await notify(r, late)).toMatchObject({ state: 'failed' });
    expect(await r.svc.settle(stale, late, a.key, at)).toMatchObject({ state: 'failed' });
    await pass(HELD_RECHECK_MS);
    expect(await r.wf.sweep()).toMatchObject({ watched: 1 });
    expect(await cases(a.id)).toHaveLength(1);
    expect(await booked(a.key)).toBe(0);
    expect(await wallet(a.party)).toBe(0n);
    await pass(LATE_PAYMENT_WATCH_MS);
    expect(await r.wf.sweep()).toMatchObject({ attempted: 0 });
  });

  it('U11: a journal already posted, or a load of another amount, is never failed or booked as this one', async () => {
    const r = rig();
    const a = await lost(r, 'request');
    const [partner, purse] = [await qaccounts.systemAccount('partner_settlement', 'USD'), await qaccounts.memberAccount(a.party, 'wallet', 'USD')];
    await new PostgresLedger(qdb).post({ idempotencyKey: settleKey(a.key), kind: 'load', postings: [{ accountId: partner, currency: 'USD', amountMinor: 10_000n }, { accountId: purse, currency: 'USD', amountMinor: -10_000n }] });
    const b = await lost(r, 'request');
    await r.line.sim.createLoad({ customerId: b.party, method: 'apple_pay', amount: money(9_000n, 'USD'), paymentMethodId: 'pm_ok' }, b.key);
    await pass(SEND_SETTLED_MS);
    expect(await r.wf.sweep()).toMatchObject({ failed: 0, settled: 0, open: 1, errors: [{ transferId: b.id }] });
    expect(await r.svc.vendorLoadOf(b.id)).toBeUndefined();
    expect(await booked(b.key)).toBe(0);
    // A vendor load that already belongs to another transfer is not booked twice.
    const c = await lost(r, 'answer');
    await r.svc.link((await get(a.id))!, r.line.charged.get(c.key)!);
    await pass(SEND_SETTLED_MS);
    expect((await r.wf.sweep()).errors).toContainEqual({ transferId: c.id, error: 'The vendor load is linked to another transfer' });
    expect(await booked(c.key)).toBe(0);
  });

  it('U11b: a link written while the sweep looks keeps the load', async () => {
    const r = rig();
    const a = await lost(r, 'request');
    await pass(SEND_SETTLED_MS);
    r.line.afterFind = async () => r.svc.link((await get(a.id))!, { loadId: 'load_other', method: 'card', amount: money(10_000n, 'USD'), status: 'processing' });
    expect(await r.wf.sweep()).toMatchObject({ failed: 0, open: 1, errors: [] });
    expect(await get(a.id)).toMatchObject({ state: 'submitted' });
  });

  it('U11c: a run that stops between the submit and its request leaves a load the sweep can end', async () => {
    const r = rig();
    const pull = vi.spyOn(r.svc, 'pull').mockRejectedValueOnce(new FundingError('PROVIDER_UNAVAILABLE', 'stopped'));
    const a = await lost(r, 'request');
    pull.mockRestore();
    expect(r.line.asked).toEqual([]);
    await pass(SEND_SETTLED_MS);
    expect(await r.wf.sweep()).toMatchObject({ failed: 1, errors: [] });
    expect(await get(a.id)).toMatchObject({ state: 'failed', failureCode: 'NO_CHARGE_FOUND' });
  });

  it('U11d: a hosted load is looked up under the payer it was made for at the vendor, and goes on as a page the payer has not paid', async () => {
    const r = rig();
    const party = uuidv7(at);
    const key = `q-${party}`;
    await qdb.query(`insert into ops.external_ref (entity_type, entity_id, provider, external_id) values ('funding_contact', $1, $2, $3)`, [party, r.provider, `c:${party}`]);
    r.line.lose = 'answer';
    await expect(r.wf.run(input(party, 10_000n, { method: 'hosted', hosted: { payerIp: '203.0.113.7', userConsented: true } }), key)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    const id = (await qtransfers.byKey(key))!.id;
    await pass(STALE_AFTER_MS);
    expect(await r.wf.sweep()).toMatchObject({ open: 1, errors: [] });
    const loadId = r.line.charged.get(key)!.loadId;
    expect(await r.svc.vendorLoadOf(id)).toBe(loadId);
    r.line.sim.payHosted(loadId, 'card');
    expect(await r.wf.sweep()).toMatchObject({ settled: 1 });
    expect(await wallet(party)).toBe(10_000n);
  });

  it('U12: an institution\'s bank pull is followed the same way; a deposit recorded off a statement is not a pull', async () => {
    const r = rig();
    const pull: Partial<LoadInput> = { kind: 'deposit', method: 'ach', paymentMethodId: 'pm_bank' };
    const [a, b] = [await lost(r, 'answer', pull), await lost(r, 'request', pull)];
    const recorded = await qtransfers.create({ idempotencyKey: `deposit:${uuidv7(at)}`, kind: 'deposit', toPartyId: uuidv7(at), amount: money(500n, 'USD') }, at);
    await qtransfers.apply(recorded.id, 'submit', at);
    await pass(SEND_SETTLED_MS);
    expect(await r.wf.sweep()).toMatchObject({ attempted: 2, held: 1, failed: 1, errors: [] });
    expect(await get(a.id)).toMatchObject({ kind: 'deposit', state: 'pending_hold' });
    expect(await get(b.id)).toMatchObject({ kind: 'deposit', state: 'failed', failureCode: 'NO_CHARGE_FOUND' });
    expect(await get(recorded.id)).toMatchObject({ state: 'submitted' });
  });

  /** Members with an auto-reload rule, each with the run of its next attempt. */
  const ruledBy = (r: Rig) => {
    const rules = new AutoReloadService(qdb, qaccounts, r.svc, flags);
    const usd = (minor: string) => ({ minor, currency: 'USD' });
    return async () => {
      const party = uuidv7(at);
      const account = (await qaccounts.purses(party)).find((p) => p.currency === 'USD')!.id;
      await rules.set(party, account, { threshold: usd('5000'), target: usd('20000'), method: 'card', paymentMethodId: 'pm_saved' }, at);
      return { party, attempt: async () => rules.attempt((await rules.byAccount(account))!, at) };
    };
  };

  it('U13: auto-reload, the answer lost: 25 hours later there is one charge in all and the wallet holds it; one that was never made lets the next start', async () => {
    const r = rig();
    const ruled = ruledBy(r);
    const a = await ruled();
    r.line.lose = 'answer';
    await expect(a.attempt()).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    await pass(25 * 60 * MIN);
    // Before the sweep has been: the load has no end, so no other is made.
    expect(await a.attempt()).toMatchObject({ outcome: 'in_window' });
    expect(await r.wf.sweep()).toMatchObject({ settled: 1 });
    expect(await a.attempt()).toMatchObject({ outcome: 'above_threshold' });
    expect(r.line.asked).toHaveLength(1);
    expect(await wallet(a.party)).toBe(20_000n);

    const b = await ruled();
    r.line.lose = 'request';
    await expect(b.attempt()).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    await pass(25 * 60 * MIN);
    expect(await b.attempt()).toMatchObject({ outcome: 'in_window' });
    expect(await r.wf.sweep()).toMatchObject({ failed: 1 });
    expect(await b.attempt()).toMatchObject({ outcome: 'loaded' });
    expect(r.line.charged.size).toBe(2);
    expect(await wallet(b.party)).toBe(20_000n);
  });

  it('U15: an auto-reload load whose decline was not heard waits at the provider: one case after a day, and its end there lets the next attempt start', async () => {
    const r = rig();
    const a = await ruledBy(r)();
    /** Where the provider has the load now. */
    const stands = async (key: string, status: Load['status']) => {
      const hook = r.line.sim.webhookFor(r.line.charged.get(key)!.loadId, 'failed');
      await r.line.sim.parseWebhook(hook.headers, JSON.stringify({ ...JSON.parse(hook.rawBody), status }));
    };
    r.line.lose = 'answer';
    await expect(a.attempt()).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    const key = r.line.asked[0]!;
    const { id } = (await qtransfers.byKey(key))!;
    // A member's own load waits for the member, whatever its key.
    const own = [await lost(r, 'answer'), await lost(r, 'answer', {}, `${key}1`)];
    for (const k of [key, ...own.map((o) => o.key)]) await stands(k, 'requires_action');

    await pass(UNANSWERED_CASE_AFTER_MS - 1);
    expect(await r.wf.sweep()).toMatchObject({ attempted: 3, open: 3, errors: [] });
    expect(await cases(id)).toEqual([]);
    await pass(1);
    // One the provider is still working on waits for nobody.
    await stands(key, 'processing');
    expect(await r.wf.sweep()).toMatchObject({ open: 3, errors: [] });
    expect(await cases(id)).toEqual([]);
    await stands(key, 'requires_action');
    for (let i = 0; i < 2; i += 1) expect(await r.wf.sweep()).toMatchObject({ open: 3, failed: 0, errors: [] });
    const loadId = r.line.charged.get(key)!.loadId;
    expect(await cases(id)).toMatchObject([{ kind: 'recon_break', status: 'open', payload: { reason: 'auto_reload_waiting', provider: r.provider, loadId, idempotencyKey: key, state: 'submitted', amount: { minor: '20000', currency: 'USD' } } }]);
    for (const o of own) expect(await cases(o.id)).toEqual([]);
    expect(await a.attempt()).toMatchObject({ outcome: 'in_window' });
    await qdb.query(`update ops.case set status = 'resolved' where payload->>'transferId' = $1`, [id]);
    await r.wf.sweep();
    expect(await cases(id)).toMatchObject([{ status: 'resolved' }]);
    expect(await get(id)).toMatchObject({ state: 'submitted' });

    await stands(key, 'failed');
    expect(await r.wf.sweep()).toMatchObject({ failed: 1, errors: [] });
    expect(await a.attempt()).toMatchObject({ outcome: 'loaded' });
    expect(await booked(key)).toBe(0);
    expect(await wallet(a.party)).toBe(20_000n);
  });

  it('U14: over any order of lost requests and answers, repeats, sweeps, events and crossings, a key is charged once at most and the wallet holds what was charged', async () => {
    const SETTLED = 'Cannot settle a transfer that is settled';
    // Mostly one load, so the steps meet on it.
    const load = fc.constantFrom(0, 0, 0, 1);
    const step = fc.record({
      minutes: fc.constantFrom(0, 11, 31),
      op: fc.constantFrom('send', 'send in find', 'sweep in send', 'sweep in look', 'sweep', 'event'),
      load,
      lose: fc.constantFrom('request' as const, 'request' as const, 'answer' as const, undefined),
    });
    let ended = 0;
    await fc.assert(fc.asyncProperty(fc.array(step, { minLength: 3, maxLength: 7, size: 'max' }), async (steps) => {
      const r = rig();
      const loads = [0, 1].map(() => uuidv7(at)).map((party) => ({ party, key: `p-${party}` }));
      const send = async (i: number, lose?: 'request' | 'answer') => {
        r.line.lose = lose;
        try {
          await runLoad(r.svc, input(loads[i]!.party, 10_000n, { paymentMethodId: 'pm_ok' }), loads[i]!.key, at);
        } catch (e) {
          // Of two runs that settle one load the later is told that it is settled; what is booked is checked below.
          if ((e as { code?: string }).code !== 'PROVIDER_UNAVAILABLE' && (e as Error).message !== SETTLED) throw e;
        } finally {
          r.line.lose = undefined;
        }
      };
      const sweep = async () => expect((await r.wf.sweep()).errors.filter((e) => e.error !== SETTLED)).toEqual([]);
      for (const { minutes, op, load, lose } of steps) {
        await pass(minutes * MIN);
        const made = r.line.charged.get(loads[load]!.key);
        if (op === 'sweep') await sweep();
        else if (op === 'event') {
          if (made) await notify(r, made);
        } else if (op === 'send in find') {
          r.line.afterFind = () => send(load, lose);
          await sweep();
          r.line.afterFind = undefined;
        } else if (op === 'sweep in send') {
          r.line.beforeCharge = sweep;
          await send(load, lose);
          r.line.beforeCharge = undefined;
        } else if (op === 'sweep in look') {
          const spy = vi.spyOn(r.svc, 'linkedLoad').mockImplementationOnce(async (t) => (await sweep(), r.svc.vendorLoadOf(t.id)));
          await send(load, lose);
          spy.mockRestore();
        } else await send(load, lose);
      }
      await pass(SEND_SETTLED_MS);
      await sweep();
      for (const { party, key } of loads) {
        const t = await qtransfers.byKey(key);
        const charge = r.line.charged.get(key);
        if (t?.state === 'failed') ended += 1;
        expect(t?.state).toBe(charge ? 'settled' : t && 'failed');
        expect(await wallet(party)).toBe(charge ? 10_000n : 0n);
        expect(await booked(key)).toBe(charge ? 1 : 0);
        expect((await r.line.sim.listSettled({ from: T0.toISOString(), to: at.toISOString() })).entries).toHaveLength(r.line.charged.size);
      }
    }), { numRuns: 60, seed: 2024 });
    expect(ended).toBeGreaterThan(5);
  }, 60_000);
});
