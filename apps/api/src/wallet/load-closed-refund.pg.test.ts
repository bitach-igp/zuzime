// T-1395 (TST-WAL-005; REQ-WAL-005): the 24-hour `REFUND_UNCONFIRMED` case against the vendor's refusal of the same closed-load refund, on two real
// Postgres connections as `club_app`. PGlite runs one transaction at a time, so `load-closed-refund.test.ts` can only run the two sides one after the
// other. P1: the refusal's `fail` transition is held after `escalateOn`'s `update ops.case` (it holds the refund row's `for update`); the sweep's
// `openUnconfirmedRefundCase` must wait on that row, then see `failed` and open nothing. P2 (pin): the unconfirmed case is opened and held under the same
// lock; the refusal waits, then brings the case to the vendor's code and keeps the old one as `was`. P3: five rounds of each order, no deadlock and no
// lock timeout. Row locks only: no advisory lock is added (P8 in `identity/phase1-races.pg.test.ts` reads the sources).
// Runs only when TEST_PG_URL (owner: seeds, `pg_stat_activity`) and TEST_PG_URL_APP (`club_app`: the services under test) name a migrated Postgres 16.
// The side that is held runs on its OWN wrapped `Database` (same pool), so a barrier pauses only its transaction. "Waiting" is observed in
// `pg_stat_activity` (bounded 5 s), never slept for: the waiting side's own backend (its per-round `application_name`), blocked by the holding side's (T-1433, `test-pg-wait.ts`). Every transaction sets a 15 s `lock_timeout`. Every party and key is fresh per run.
// T-1999 (below): the vendor credit of a load and the refusal of the same load for a closed member, in both orders, as `load-races.pg.test.ts` parks them.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import { BillingSimulator, type CreditResult, type FundingCreditPort, type FundingPort, type Refund } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { StaticFlags } from '../billing/capabilities.ts';
import { MembershipService } from '../billing/memberships.ts';
import { PlanService } from '../billing/plans.ts';
import type { Database, SqlClient } from '../db.ts';
import { AccountService } from '../ledger/accounts.ts';
import { PostgresLedger } from '../ledger/post.ts';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import { PG_WAIT_MS, roundNames, tagTransaction, waitForLockWait } from '../test-pg-wait.ts';
import { freshSimulatorIds } from '../test-sim-ids.ts';
import { TransferService } from '../transfers/service.ts';
import { applyClosedRefund, closedRefundKey, openUnconfirmedRefundCase, REFUND_UNCONFIRMED_AFTER_MS, type ClosedRefundDeps } from './load-closed.ts';
import { recordCreditBegan, recordCreditOutcome } from './load-credit.ts';
import { LoadService, type LoadInput } from './loads.ts';

const url = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = url && appUrl ? describe : describe.skip;

const NOW = new Date('2026-12-10T09:00:00Z');
const LATE = new Date(NOW.getTime() + REFUND_UNCONFIRMED_AFTER_MS + 60_000);
const PROVIDER = 'sim-t1395';
const WAIT_MS = PG_WAIT_MS;
const ROUND_MS = 20_000;

const deferred = () => {
  let release!: () => void;
  const p = new Promise<void>((r) => (release = r));
  return { p, release };
};
/** A barrier: `hold()` signals `entered` and waits until `release()`. Every probe releases its barriers in a `finally`, so nothing stays blocked. */
const barrier = () => {
  const entered = deferred();
  const gate = deferred();
  const b = { held: false, entered: entered.p, release: gate.release, hold: async (): Promise<void> => ((b.held = true), entered.release(), gate.p) };
  return b;
};
/** A barrier held after the transaction statement whose text matches `marker`. */
const holdAfter = (marker: RegExp) => {
  const b = barrier();
  return { ...b, held: () => b.held, hook: async (text: string): Promise<void> => (marker.test(text) ? b.hold() : undefined) };
};
type Held = ReturnType<typeof holdAfter>;
const quiet = <T,>(p: Promise<T>): Promise<T> => (p.catch(() => undefined), p);
const within = async <T,>(p: Promise<T>, ms: number, what: string): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([p, new Promise<never>((_, rej) => (timer = setTimeout(() => rej(new Error(`${what}: no answer in ${ms} ms`)), ms)))]);
  } finally {
    clearTimeout(timer);
  }
};

/**
 * The pool with a 15 s `lock_timeout` on every transaction, tagged with the side's `application_name` (T-1433: so `waitForLockWait` counts this side's own backend and
 * no other file's), and, optionally, a hook run after each statement inside it (the barrier) and one run before it is sent.
 */
const wrap = (base: Database, name: string, after?: (text: string) => Promise<void>, before?: (text: string) => Promise<void>): Database => ({
  query: (t, p) => base.query(t, p),
  transaction: <T,>(fn: (tx: SqlClient) => Promise<T>): Promise<T> =>
    base.transaction(async (raw) => {
      await raw.query(`set local lock_timeout = '15s'`);
      await tagTransaction(raw, name);
      return fn({
        query: async <R,>(t: string, p?: readonly unknown[]) => {
          if (before) await before(t);
          const r = await raw.query<R>(t, p);
          if (after) await after(t);
          return r;
        },
      });
    }),
});

run('T-1395 the 24-hour unconfirmed case against a refusal on real Postgres (two connections as club_app)', () => {
  let app: PgDatabase;
  let admin: PgDatabase;

  /**
   * Starts `first` (the side named `holder`) and waits until it holds its barrier, then starts `second` (the side named `waiter`) and waits until that side's own
   * backend is blocked by the holder's on a lock in a statement matching `like` (T-1433: `waitForLockWait`); the barrier is opened in `finally` whatever happens, and both outcomes are returned settled.
   */
  const race = async <A, B>(h: Held, first: () => Promise<A>, second: () => Promise<B>, like: string, holder: string, waiter: string): Promise<[PromiseSettledResult<A>, PromiseSettledResult<B>]> => {
    const a = quiet(first());
    let s: Promise<B> | undefined;
    try {
      await within(Promise.race([h.entered, a]), WAIT_MS, 'the first call at its barrier');
      if (!h.held()) {
        await a;
        throw new Error('the first call settled without reaching its barrier');
      }
      s = quiet(second());
      await waitForLockWait(admin, { like, waiter, holder });
    } finally {
      h.release();
    }
    return within(Promise.allSettled([a, s!]), ROUND_MS, 'both calls') as Promise<[PromiseSettledResult<A>, PromiseSettledResult<B>]>;
  };

  const deps = (db: Database): ClosedRefundDeps => {
    const ledger = new PostgresLedger(db);
    return { db, ledger, accounts: new AccountService(db, ledger), transfers: new TransferService(db, 'US'), provider: PROVIDER };
  };
  /** A `submitted` closed-load refund transfer, created as `club_app`, for a fresh load id. */
  const submittedRefund = async () => {
    const t = new TransferService(app, 'US');
    const member = uuidv7(NOW);
    // The load the refund belongs to: refused (MEMBER_CLOSED) loads stay `submitted` until the refund is settled or failed.
    const load = await t.apply((await t.create({ idempotencyKey: `t1395-load-${uuidv7(NOW)}`, kind: 'load', toPartyId: member, amount: money(5_000n, 'USD') }, NOW)).id, 'submit', NOW);
    const loadId = load.id;
    const made = await t.create({ idempotencyKey: closedRefundKey(loadId), kind: 'refund', fromPartyId: member, amount: money(5_000n, 'USD') }, NOW);
    const rt = await t.apply(made.id, 'submit', NOW, { reason: 'closed member load refund' });
    expect(rt.state).toBe('submitted');
    return { loadId, rt };
  };
  const refused = (loadId: string): Refund => ({ refundId: `re_${loadId.slice(-12)}`, loadId: `ld_${loadId.slice(-12)}`, amount: money(5_000n, 'USD'), status: 'failed', failureCode: 'REFUND_REFUSED' });
  const casesOf = async (loadId: string) => (await admin.query<{ payload: Record<string, unknown> }>(`select payload from ops.case where dedupe_key = $1`, [`load-member-closed-refund:${loadId}`])).rows;
  const stateOf = async (id: string) => (await admin.query<{ state: string }>('select state from ops.transfer where id = $1', [id])).rows[0]!.state;

  const AFTER_ESCALATE_UPDATE = /update ops\.case set payload/;
  const AFTER_UNCONFIRMED_LOCK = /select state, created_at from ops\.transfer where id = \$1 for update/;
  const S_WAITS = '%select state, created_at from ops.transfer%for update%';
  const W_WAITS = '%from ops.transfer where id%for update%';

  /** P1: W (the refusal) is held after `escalateOn`'s update; S (the 24-hour case) must wait on the refund row. */
  const refusalFirst = async (): Promise<void> => {
    const { loadId, rt } = await submittedRefund();
    const h = holdAfter(AFTER_ESCALATE_UPDATE);
    const side = roundNames('t1395', 'refusal', 'sweep');
    const [w, s] = await race(h, () => applyClosedRefund(deps(wrap(app, side.refusal, h.hook)), rt, refused(loadId), LATE), () => openUnconfirmedRefundCase(deps(wrap(app, side.sweep)), rt, LATE), S_WAITS, side.refusal, side.sweep);
    expect(w.status).toBe('fulfilled');
    expect((w as PromiseFulfilledResult<{ state: string }>).value.state).toBe('failed');
    expect(s.status).toBe('fulfilled');
    expect((s as PromiseFulfilledResult<boolean>).value).toBe(false);
    expect(await stateOf(rt.id)).toBe('failed');
    const cs = await casesOf(loadId);
    expect(cs).toHaveLength(1);
    expect(cs[0]!.payload).toMatchObject({ loadTransferId: loadId, refundTransferId: rt.id, failureCode: 'REFUND_REFUSED' });
    expect(cs[0]!.payload).not.toHaveProperty('was');
  };
  /** P2 (pin): S (the 24-hour case) is held after its `for update`; W (the refusal) must wait on the refund row. */
  const unconfirmedFirst = async (): Promise<void> => {
    const { loadId, rt } = await submittedRefund();
    const h = holdAfter(AFTER_UNCONFIRMED_LOCK);
    const side = roundNames('t1395', 'refusal', 'sweep');
    const [s, w] = await race(h, () => openUnconfirmedRefundCase(deps(wrap(app, side.sweep, h.hook)), rt, LATE), () => applyClosedRefund(deps(wrap(app, side.refusal)), rt, refused(loadId), LATE), W_WAITS, side.sweep, side.refusal);
    expect(s.status).toBe('fulfilled');
    expect((s as PromiseFulfilledResult<boolean>).value).toBe(true);
    expect(w.status).toBe('fulfilled');
    expect((w as PromiseFulfilledResult<{ state: string }>).value.state).toBe('failed');
    expect(await stateOf(rt.id)).toBe('failed');
    const cs = await casesOf(loadId);
    expect(cs).toHaveLength(1);
    expect(cs[0]!.payload).toMatchObject({ loadTransferId: loadId, refundTransferId: rt.id, failureCode: 'REFUND_REFUSED', was: 'REFUND_UNCONFIRMED' });
  };

  beforeAll(async () => {
    app = createPgDatabase(appUrl!, { max: 8 });
    admin = createPgDatabase(url!, { max: 2 });
    expect((await app.query<{ u: string }>('select current_user as u')).rows[0]!.u).toBe('club_app');
  }, 60_000);
  afterAll(async () => {
    await app.close();
    await admin.close();
  });

  it('P1 refusal first: the refusal is held after its case update; the 24-hour call waits on the refund row, then answers false; one case, REFUND_REFUSED, the refund failed', refusalFirst, 60_000);
  it('P2 unconfirmed first (pin): the 24-hour call is held after its `for update`; the refusal waits; released: one case, REFUND_REFUSED with `was` REFUND_UNCONFIRMED', unconfirmedFirst, 60_000);
  it('P3 five rounds of each order: no deadlock (40P01) and no lock timeout', async () => {
    for (let i = 0; i < 5; i += 1) {
      await refusalFirst();
      await unconfirmedFirst();
    }
  }, 240_000);
});

run('T-1999 the vendor credit of a load and its refusal for a closed member on real Postgres (two connections as club_app)', { timeout: 60_000 }, () => {
  let app: PgDatabase;
  let admin: PgDatabase;
  let sim: FundingPort;
  /** The first lock of the load's own row each side takes: the credit's turn, or the guard of the suspense booking. */
  const LOAD_ROW = /^select state(, failure_code)? from ops\.transfer where id = \$1 for update$/;
  const LOAD_WAITS = '%from ops.transfer where id = $1 for update';
  type Answer = 'credited' | 'refused' | 'nothing';

  beforeAll(async () => {
    app = createPgDatabase(appUrl!, { max: 8 });
    admin = createPgDatabase(url!, { max: 4 });
    expect((await app.query<{ u: string }>('select current_user as u')).rows[0]!.u).toBe('club_app');
    const host = new SimulatorHost();
    freshSimulatorIds([host]);
    sim = host.simulators.funding;
  }, 60_000);
  afterAll(async () => {
    await app.close();
    await admin.close();
  });

  /** A member's card load the vendor reads `succeeded` and nobody has applied yet, with every credit and refund call counted. */
  const make = async () => {
    const party = uuidv7();
    const key = `t1999-${randomBytes(6).toString('hex')}`;
    await admin.query(`insert into identity.user_account (party_id, phone_index, phone_sealed, status, created_at) values ($1, $2, $2, 'active', $3)`, [party, randomBytes(16), NOW]);
    await admin.query(`insert into ops.external_ref (entity_type, entity_id, provider, external_id) values ('funding_account', $1, 'simulator', $2)`, [party, `a:${party}`]);
    const calls = { credit: 0, refund: [] as string[] };
    const port: FundingPort = {
      createLoad: (i, k) => sim.createLoad(i, k), getLoad: (id) => sim.getLoad(id), getRefund: (id) => sim.getRefund(id), parseWebhook: (h, b) => sim.parseWebhook(h, b),
      refund: (i, k) => (calls.refund.push(k), sim.refund(i, k)),
    };
    const service = (db: Database, answer: () => Promise<CreditResult>): LoadService => {
      const ledger = new PostgresLedger(db);
      const credit: FundingCreditPort = { creditWallet: () => ((calls.credit += 1), answer()) };
      return new LoadService({ db, port, credit, ledger, accounts: new AccountService(db, ledger), transfers: new TransferService(db, 'US'), memberships: new MembershipService(db, new PlanService(db), new BillingSimulator()), flags: new StaticFlags(undefined, { 'wallet.enabled': true }), provider: 'simulator' });
    };
    const never = async (): Promise<CreditResult> => { throw new Error('the refusal asks for no credit'); };
    const seed = service(app, never);
    const input: LoadInput = { payerPartyId: party, memberPartyId: party, method: 'card', amount: money(5_000n, 'USD'), paymentMethodId: 'pm_ok' };
    const load = await seed.submit(await seed.begin(input, key, NOW), NOW);
    const vendor = await seed.pull(input, key);
    await seed.link(load, vendor);
    const close = () => admin.query(`update identity.user_account set status = 'closed' where party_id = $1`, [party]);
    const apply = (db: Database, answer = never) => service(db, answer).applyVendorLoad(vendor.loadId, NOW);
    const began = async () => (await admin.query(`select 1 from ops.workflow_marker where kind = 'credit_began' and subject_id = $1`, [load.id])).rows.length;
    /** One end: left with the credit (one case, no refund), or refunded once with no credit asked for. The load's and the refund's postings sum to zero, and `suspense` holds what is not refunded. */
    const expectEnd = async (end: 'after_credit' | 'refund'): Promise<void> => {
      const refund = (await admin.query<{ id: string; state: string }>('select id, state from ops.transfer where idempotency_key = $1', [closedRefundKey(load.id)])).rows;
      expect((await admin.query<{ state: string; failure_code: string }>('select state, failure_code from ops.transfer where id = $1', [load.id])).rows).toEqual([{ state: 'failed', failure_code: 'MEMBER_CLOSED' }]);
      const cases = (await admin.query<{ payload: { stage: string } }>('select payload from ops.case where dedupe_key = $1', [`load-member-closed:${load.id}`])).rows;
      expect(cases.map((c) => c.payload.stage)).toEqual([end]);
      expect(refund.map((r) => r.state)).toEqual(end === 'refund' ? ['settled'] : []);
      expect(calls.refund).toEqual(end === 'refund' ? [closedRefundKey(load.id)] : []);
      if (end === 'refund') expect({ asked: calls.credit, began: await began() }).toEqual({ asked: 0, began: 0 });
      const net = (await admin.query<{ type: string; n: string }>(`select a.type::text as type, sum(p.amount_minor)::text as n from ledger.posting p join ledger.account a on a.id = p.account_id join ledger.journal j on j.id = p.journal_id where j.transfer_id = any($1::uuid[]) group by 1`, [[load.id, ...refund.map((r) => r.id)]])).rows;
      expect(net.reduce((sum, r) => sum + BigInt(r.n), 0n)).toBe(0n);
      expect(Object.fromEntries(net.map((r) => [r.type, BigInt(r.n)]))).toEqual(end === 'refund' ? { partner_settlement: 0n, suspense: 0n } : { partner_settlement: 5_000n, suspense: -5_000n });
      expect((await admin.query('select 1 from ledger.journal where idempotency_key = $1', [`${key}:closed`])).rows).toHaveLength(1);
    };
    return { id: load.id, key, calls, close, apply, began, expectEnd };
  };
  const ANSWERS: Record<Answer, () => Promise<CreditResult>> = {
    credited: async () => ({ status: 'credited' }),
    refused: async () => ({ status: 'refused', reasonCode: 'REFUSED' }),
    nothing: async () => { throw new Error('no answer'); },
  };

  /** Both sides are brought up to their own lock of the load's row; `first` takes it and is parked there, and `second` must be seen waiting for it. */
  const inOrder = async (l: Awaited<ReturnType<typeof make>>, first: 'credit' | 'refusal', answer: (refused: Promise<unknown>) => Promise<CreditResult>) => {
    const names = roundNames('t1999', 'credit', 'refusal');
    const ready = { credit: holdAfter(LOAD_ROW), refusal: holdAfter(LOAD_ROW) };
    const locked = { credit: holdAfter(LOAD_ROW), refusal: holdAfter(LOAD_ROW) };
    const second = first === 'credit' ? 'refusal' : 'credit';
    locked[second].release();
    const side = (who: 'credit' | 'refusal') => wrap(app, names[who], locked[who].hook, ready[who].hook);
    let credit: Promise<unknown> | undefined;
    let refusal: Promise<unknown> | undefined;
    try {
      // The credit read the member active; the refusal reads the member closed.
      credit = quiet(l.apply(side('credit'), () => answer(refusal!)));
      await within(Promise.race([ready.credit.entered, credit]), WAIT_MS, 'the credit at its lock');
      expect(ready.credit.held()).toBe(true);
      await l.close();
      refusal = quiet(l.apply(side('refusal')));
      await within(Promise.race([ready.refusal.entered, refusal]), WAIT_MS, 'the refusal at its lock');
      expect(ready.refusal.held()).toBe(true);
      ready[first].release();
      await within(Promise.race([locked[first].entered, first === 'credit' ? credit : refusal]), WAIT_MS, `the ${first} holding the row`);
      expect(locked[first].held()).toBe(true);
      ready[second].release();
      await waitForLockWait(admin, { like: LOAD_WAITS, waiter: names[second], holder: names[first] });
    } finally {
      for (const h of [ready.credit, ready.refusal, locked.credit, locked.refusal]) h.release();
      await Promise.allSettled([credit, refusal]);
    }
    return within(Promise.allSettled([credit, refusal]), ROUND_MS, 'both sides') as Promise<[PromiseSettledResult<unknown>, PromiseSettledResult<unknown>]>;
  };

  it.each(['credited', 'refused', 'nothing'] as const)('the credit has its turn first and is answered %s once the refusal has ended: the load is left with the credit, one case, no refund', async (answer) => {
    const l = await make();
    const [, refusal] = await inOrder(l, 'credit', async (refused) => {
      await refused;
      return ANSWERS[answer]();
    });
    expect(refusal).toMatchObject({ status: 'fulfilled', value: { state: 'failed', failureCode: 'MEMBER_CLOSED' } });
    expect(l.calls.credit).toBe(1);
    expect(await l.began()).toBe(1);
    await l.expectEnd('after_credit');
  });

  it('the refusal has its turn first: the credit waits and is refused, the vendor is asked for one refund and no credit', async () => {
    const l = await make();
    const [credit, refusal] = await inOrder(l, 'refusal', () => ANSWERS.credited());
    expect(refusal).toMatchObject({ status: 'fulfilled', value: { state: 'failed', failureCode: 'MEMBER_CLOSED' } });
    expect(credit).toMatchObject({ status: 'rejected', reason: { code: 'IDEMPOTENCY_CONFLICT' } });
    await l.expectEnd('refund');
  });

  it('two refusals: the one that decided on the credit holds the row while its case is not committed; the other, which reads the answer refused, waits and ends there too', async () => {
    const l = await make();
    const attempt = { transferId: l.id, workflowId: l.key, provider: 'simulator', attempt: 1 };
    await recordCreditBegan(app, attempt);
    await l.close();
    const names = roundNames('t1999', 'one', 'two');
    const opened = holdAfter(/^insert into ops\.case /);
    const one = quiet(l.apply(wrap(app, names.one, opened.hook)));
    let two: Promise<unknown> | undefined;
    try {
      await within(Promise.race([opened.entered, one]), WAIT_MS, 'the first refusal after its case');
      expect(opened.held()).toBe(true);
      await recordCreditOutcome(app, { ...attempt, outcome: 'refused' });
      two = quiet(l.apply(wrap(app, names.two)));
      await waitForLockWait(admin, { like: LOAD_WAITS, waiter: names.two, holder: names.one });
    } finally {
      opened.release();
      await Promise.allSettled([one, two]);
    }
    const both = await Promise.allSettled([one, two]);
    expect(both.some((r) => r.status === 'fulfilled')).toBe(true);
    for (const r of both) if (r.status === 'rejected') expect(r).toMatchObject({ reason: { code: 'IDEMPOTENCY_CONFLICT' } });
    await l.expectEnd('after_credit');
  });

  it('both at once, neither parked: never a refund call and a credit call for one load', async () => {
    for (let i = 0; i < 8; i += 1) {
      const l = await make();
      const at = holdAfter(LOAD_ROW);
      const credit = quiet(l.apply(wrap(app, 't1999-credit', undefined, at.hook), ANSWERS.credited));
      try {
        await within(Promise.race([at.entered, credit]), WAIT_MS, 'the credit at its lock');
        await l.close();
      } finally {
        at.release();
      }
      const all = await Promise.allSettled([credit, l.apply(app)]);
      for (const r of all) if (r.status === 'rejected') expect(r).toMatchObject({ reason: { code: 'IDEMPOTENCY_CONFLICT' } });
      expect(l.calls.credit === 0 || l.calls.refund.length === 0).toBe(true);
      await l.expectEnd(l.calls.credit > 0 ? 'after_credit' : 'refund');
    }
  });
});
