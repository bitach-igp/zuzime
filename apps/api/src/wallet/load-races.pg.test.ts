// T-1996 on real Postgres (REQ-WAL-002, REQ-WAL-003, REQ-LED-001): the settle, hold, release and failure of one load, on two connections as
// `club_app`, end it once, with its journals and its state agreeing. PGlite is one connection and cannot overlap them. One side is parked either just
// before the transaction of its journal or of its state, while the other runs to its end or stops after its journal, or right after it locked
// the load's row, until the other is seen waiting for that row in its own guard (bounded, never slept for). The vendor credit of a settle or a
// release takes the same turn before the vendor is asked, so a failure either stops it or leaves one case for it.
// Runs only when TEST_PG_URL (owner: seeds, the wait, the reads) and TEST_PG_URL_APP (`club_app`: the services under test) both name a
// migrated Postgres 16. Every party and key is random per run.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import { BillingSimulator, type FundingCreditPort, type FundingPort, type Load as VendorLoad } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { StaticFlags } from '../billing/capabilities.ts';
import { MembershipService } from '../billing/memberships.ts';
import { PlanService } from '../billing/plans.ts';
import type { Database, QueryResult, SqlClient } from '../db.ts';
import { AccountService } from '../ledger/accounts.ts';
import { PostgresLedger } from '../ledger/post.ts';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import { roundNames, tagTransaction, waitForLockWait } from '../test-pg-wait.ts';
import { freshSimulatorIds } from '../test-sim-ids.ts';
import { TransferService } from '../transfers/service.ts';
import { holdKey, LoadService, releaseKey, runLoad, settleKey, type LoadInput } from './loads.ts';

const ownerUrl = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = ownerUrl && appUrl ? describe : describe.skip;
const NOW = new Date('2026-11-09T09:00:00Z');
const DUE = new Date('2026-11-12T09:00:00Z');
/** Above the waits of a test and its seeding. */
const TEST_MS = 40_000;
const rnd = () => randomBytes(6).toString('hex');
const ROW_LOCK = /^select (\*|state, failure_code) from ops\.transfer where id = \$1 for update$/;

/** Parks the first statement that `at` matches, before it is sent or after it answered, until `release`. */
function park(when: 'before' | 'after', at: (sql: string) => boolean) {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let enter!: () => void;
  const entered = new Promise<void>((r) => (enter = r));
  let held = false;
  const stop = async (now: 'before' | 'after', sql: string): Promise<void> => {
    if (held || now !== when || !at(sql)) return;
    held = true;
    enter();
    await gate;
  };
  return { entered, release, stop, held: () => held };
}
/** The pool as one process sees it: each transaction carries its name and parks where `stops` say; after the journal `endsAt` commits, the process is over. */
const side = (base: Database, name: string, o: { stops?: readonly ((now: 'before' | 'after', sql: string) => Promise<void>)[]; endsAt?: string } = {}): Database => {
  let over = false;
  const alive = (): void => {
    if (over) throw new Error('process stopped');
  };
  return {
    query: async (t, p) => {
      alive();
      // Tagged too, so whatever a side waits in is seen under its name.
      return base.transaction(async (raw) => {
        await tagTransaction(raw, name);
        return raw.query(t, p);
      });
    },
    transaction: async <T,>(fn: (tx: SqlClient) => Promise<T>): Promise<T> => {
      alive();
      let last = false;
      const out = await base.transaction(async (raw) => {
        await tagTransaction(raw, name);
        return fn({
          query: async <R,>(t: string, p?: readonly unknown[]): Promise<QueryResult<R>> => {
            for (const stop of o.stops ?? []) await stop('before', t);
            if (o.endsAt && t.startsWith('insert into ledger.journal ') && p?.[1] === o.endsAt) last = true;
            const r = await raw.query<R>(t, p);
            for (const stop of o.stops ?? []) await stop('after', t);
            return r;
          },
        });
      });
      over ||= last;
      alive();
      return out;
    },
  };
};

run('the journals and the end of one load take turns on real Postgres', { timeout: TEST_MS }, () => {
  let owner: PgDatabase;
  let appDb: PgDatabase;
  let sim: FundingPort;
  let rateId: string;

  beforeAll(async () => {
    owner = createPgDatabase(ownerUrl!, { max: 4 });
    appDb = createPgDatabase(appUrl!, { max: 8, statementTimeoutMs: 20_000 });
    expect((await appDb.query<{ u: string }>('select current_user as u')).rows[0]!.u).toBe('club_app');
    const host = new SimulatorHost();
    freshSimulatorIds([host]);
    sim = host.simulators.funding;
    // The rate the converted loads are priced at: a past one of this run, so the pair's rate in force is left as the other suites have it.
    rateId = uuidv7();
    await owner.query(`insert into ops.fx_rate (id, pair, version, mid_scaled, source, status, proposed_by) values ($1, 'USD/ILS', $2, 3700000, 'port', 'superseded', 'worker')`, [rateId, 1_000_000 + Math.floor(Math.random() * 1e9)]);
  }, 90_000);
  afterAll(async () => { await owner.close(); await appDb.close(); });

  const KINDS = {
    'same-currency': { purse: 'USD', booked: { 'partner_settlement USD': 5_000n, 'wallet USD': -5_000n } },
    converted: { purse: 'ILS', booked: { 'fee_income ILS': -139n, 'fx_position ILS': 18_500n, 'fx_position USD': -5_000n, 'partner_settlement USD': 5_000n, 'wallet ILS': -18_361n } },
  } as const;
  type Kind = keyof typeof KINDS;
  type Act = 'settle' | 'hold' | 'release' | 'fail';
  const READS: Record<Act, VendorLoad['status']> = { settle: 'succeeded', hold: 'on_hold', release: 'succeeded', fail: 'failed' };
  const JOURNAL = { settle: settleKey, hold: holdKey, release: releaseKey } as const;

  const service = (db: Database, status: VendorLoad['status'], credit?: FundingCreditPort): LoadService => {
    const answer = (l: VendorLoad): VendorLoad => {
      const { holdUntil: _h, failureCode: _f, ...rest } = l;
      return { ...rest, status, ...(status === 'on_hold' ? { holdUntil: DUE.toISOString() } : {}), ...(status === 'failed' ? { failureCode: 'RETURNED' } : {}) };
    };
    const port: FundingPort = { createLoad: async (i, k) => answer(await sim.createLoad(i, k)), getLoad: async (id) => answer(await sim.getLoad(id)), refund: (i, k) => sim.refund(i, k), getRefund: (id) => sim.getRefund(id), parseWebhook: (h, b) => sim.parseWebhook(h, b) };
    const ledger = new PostgresLedger(db);
    return new LoadService({
      db, port, ledger, accounts: new AccountService(db, ledger), transfers: new TransferService(db, 'US'), memberships: new MembershipService(db, new PlanService(db), new BillingSimulator()),
      flags: new StaticFlags(undefined, { 'wallet.enabled': true, 'funding.ach': true }), provider: 'simulator',
      rates: { rateFor: async () => ({ rateId, version: 1, rateScaled: 3_700_000n }) } as unknown as NonNullable<ConstructorParameters<typeof LoadService>[0]['rates']>, markups: { markupFor: async () => 75n }, ...(credit ? { credit } : {}),
    });
  };

  /** One active member's load, linked at the vendor: `submitted` with nothing posted, or held with its date come. */
  async function make(kind: Kind, from: 'submitted' | 'held') {
    const party = uuidv7();
    const key = `t1996-${rnd()}`;
    await owner.query(`insert into identity.user_account (party_id, phone_index, phone_sealed, status, created_at) values ($1, $2, $2, 'active', $3)`, [party, randomBytes(16), NOW]);
    const { purse, booked } = KINDS[kind];
    const input: LoadInput = { payerPartyId: party, memberPartyId: party, method: 'ach', amount: money(5_000n, 'USD'), paymentMethodId: 'pm_bank', purse };
    const { transfer } = await runLoad(service(owner, from === 'held' ? 'on_hold' : 'processing'), input, key, NOW);
    expect(transfer.state).toBe(from === 'held' ? 'pending_hold' : 'submitted');
    const loadId = (await service(owner, 'processing').vendorLoadOf(transfer.id))!;
    /** What one process does for the load: a vendor read applied, or the release job's step. */
    const act = async (what: Act, db: Database, credit?: FundingCreditPort): Promise<unknown> => {
      const svc = service(db, READS[what], credit);
      return what === 'release' ? svc.release((await svc.closedRefundDeps.transfers.get(transfer.id))!, DUE) : svc.applyVendorLoad(loadId, DUE);
    };
    const expectEnd = async (end: 'settled' | 'failed', posted: readonly ('settle' | 'hold' | 'release')[]): Promise<void> => {
      const id = transfer.id;
      const js = (await owner.query<{ k: string; id: string }>('select substr(idempotency_key, length($1) + 2) as k, id from ledger.journal where transfer_id = $2', [key, id])).rows;
      expect(js.map((j) => j.k).sort()).toEqual(posted.flatMap((k) => (end === 'failed' ? [k, `${k}:reversal`] : [k])).sort());
      const net = (await owner.query<{ k: string; n: string }>(`select a.type::text || ' ' || p.currency::text as k, sum(p.amount_minor)::text as n from ledger.posting p join ledger.account a on a.id = p.account_id join ledger.journal j on j.id = p.journal_id where j.transfer_id = $1 group by 1 having sum(p.amount_minor) <> 0`, [id])).rows;
      expect(Object.fromEntries(net.map((r) => [r.k, BigInt(r.n)]))).toEqual(end === 'settled' ? booked : {});
      const p = (await service(owner, 'processing').closedRefundDeps.accounts.purses(party)).find((x) => x.currency === purse)!;
      expect({ available: p.available.minor, holds: p.holds.minor }).toEqual({ available: end === 'settled' ? (kind === 'converted' ? 18_361n : 5_000n) : 0n, holds: 0n });
      const t = (await service(owner, 'processing').closedRefundDeps.transfers.get(id))!;
      expect(t).toMatchObject(end === 'settled' ? { state: 'settled', journalId: js.find((j) => j.k === posted.at(-1))!.id } : { state: 'failed', failureCode: 'RETURNED' });
      expect((await owner.query<{ n: number }>('select count(*)::int as n from ops.transfer_event where transfer_id = $1 and to_state = $2', [id, end])).rows[0]!.n).toBe(1);
    };
    const close = () => owner.query(`update identity.user_account set status = 'closed' where party_id = $1`, [party]);
    return { id: transfer.id, party, key, act, expectEnd, close };
  }
  const REFUSED = { status: 'rejected', reason: { code: 'IDEMPOTENCY_CONFLICT' } };
  const DONE = { status: 'fulfilled' };
  const STOPPED = { status: 'rejected', reason: { message: 'process stopped' } };

  /**
   * `parked` is held just before the transaction of its journal, or of its state; `other` meanwhile runs to its end, or `stops` after its journal.
   * What the parked side is told, the end, and the journals posted for it (each reversed when it failed).
   */
  const PARKED: readonly { from: 'submitted' | 'held'; parked: Act; at: 'journal' | 'state'; other: Act; stops?: true; told: 'done' | 'refused'; end: 'settled' | 'failed'; posted: readonly ('settle' | 'hold' | 'release')[] }[] = [
    { from: 'submitted', parked: 'fail', at: 'state', other: 'hold', told: 'done', end: 'failed', posted: ['hold'] },
    { from: 'submitted', parked: 'fail', at: 'state', other: 'hold', stops: true, told: 'done', end: 'failed', posted: ['hold'] },
    { from: 'submitted', parked: 'fail', at: 'state', other: 'settle', stops: true, told: 'done', end: 'failed', posted: ['settle'] },
    { from: 'submitted', parked: 'fail', at: 'state', other: 'settle', told: 'refused', end: 'settled', posted: ['settle'] },
    { from: 'submitted', parked: 'hold', at: 'journal', other: 'fail', told: 'refused', end: 'failed', posted: [] },
    { from: 'submitted', parked: 'hold', at: 'state', other: 'fail', told: 'refused', end: 'failed', posted: ['hold'] },
    { from: 'submitted', parked: 'settle', at: 'journal', other: 'fail', told: 'refused', end: 'failed', posted: [] },
    { from: 'submitted', parked: 'settle', at: 'state', other: 'fail', told: 'refused', end: 'failed', posted: ['settle'] },
    { from: 'held', parked: 'fail', at: 'journal', other: 'release', told: 'refused', end: 'settled', posted: ['hold', 'release'] },
    { from: 'held', parked: 'fail', at: 'journal', other: 'release', stops: true, told: 'done', end: 'failed', posted: ['hold', 'release'] },
    { from: 'held', parked: 'release', at: 'journal', other: 'fail', told: 'refused', end: 'failed', posted: ['hold'] },
    { from: 'held', parked: 'release', at: 'state', other: 'fail', told: 'refused', end: 'failed', posted: ['hold', 'release'] },
    { from: 'held', parked: 'fail', at: 'journal', other: 'fail', told: 'refused', end: 'failed', posted: ['hold'] },
    { from: 'held', parked: 'fail', at: 'state', other: 'fail', told: 'refused', end: 'failed', posted: ['hold'] },
  ];
  /** `second` has read all it reads before its own lock of the load's row; `first` then holds that row, in the transaction of its journal, and `second` waits for it there. */
  const WAITS: readonly { from: 'submitted' | 'held'; first: Act; second: Act }[] = [
    { from: 'submitted', first: 'hold', second: 'fail' },
    { from: 'submitted', first: 'settle', second: 'fail' },
    { from: 'submitted', first: 'fail', second: 'hold' },
    { from: 'submitted', first: 'fail', second: 'settle' },
    { from: 'submitted', first: 'settle', second: 'hold' },
    { from: 'submitted', first: 'hold', second: 'settle' },
    { from: 'held', first: 'release', second: 'fail' },
    { from: 'held', first: 'fail', second: 'release' },
    { from: 'held', first: 'fail', second: 'fail' },
  ];

  describe.each(['same-currency', 'converted'] as const)('a %s load', (kind) => {
    it.each(PARKED)('$from: a $parked parked before its $at while a $other runs (stops: $stops) ends $end', async (c) => {
      const l = await make(kind, c.from);
      const names = roundNames('t1996', 'parked', 'other');
      const p = park('before', (sql) => (c.at === 'journal' ? sql.includes('ledger.journal') : sql.startsWith('select * from ops.transfer')));
      const late = l.act(c.parked, side(appDb, names.parked, { stops: [p.stop] }));
      late.catch(() => undefined);
      let done: PromiseSettledResult<unknown>;
      try {
        await Promise.race([p.entered, late.catch(() => undefined)]);
        expect(p.held()).toBe(true);
        [done] = (await Promise.allSettled([l.act(c.other, side(appDb, names.other, c.stops ? { endsAt: JOURNAL[c.other as 'settle' | 'hold' | 'release'](l.key) } : {}))])) as [PromiseSettledResult<unknown>];
      } finally {
        p.release();
      }
      const [told] = await Promise.allSettled([late]);
      expect(done).toMatchObject(c.stops ? STOPPED : DONE);
      expect(told).toMatchObject(c.told === 'done' ? DONE : REFUSED);
      await l.expectEnd(c.end, c.posted);
    });

    it.each(WAITS)('$from: a $first holding the row makes the $second wait, and the load ends once', async ({ from, first, second }) => {
      const l = await make(kind, from);
      const names = roundNames('t1996', 'first', 'second');
      const ready = park('before', (sql) => ROW_LOCK.test(sql));
      const p = park('after', (sql) => ROW_LOCK.test(sql));
      const two = l.act(second, side(appDb, names.second, { stops: [ready.stop] }));
      two.catch(() => undefined);
      let one: Promise<unknown> | undefined;
      try {
        await Promise.race([ready.entered, two.catch(() => undefined)]);
        expect(ready.held()).toBe(true);
        one = l.act(first, side(appDb, names.first, { stops: [p.stop] }));
        one.catch(() => undefined);
        await Promise.race([p.entered, one.catch(() => undefined)]);
        expect(p.held()).toBe(true);
        ready.release();
        // The guard's own lock statement, not a wait before it (the note that the vendor was asked refers to the same row).
        await waitForLockWait(owner, { like: '%from ops.transfer where id = $1 for update', waiter: names.second, holder: names.first });
      } finally {
        ready.release();
        p.release();
        await Promise.allSettled([one, two]);
      }
      const both = await Promise.allSettled([one, two]);
      // A deadlock or a lock timeout is no answer: whoever is refused is refused for the load's state.
      for (const r of both) if (r.status === 'rejected') expect(r).toMatchObject(REFUSED);
      expect(both.some((r) => r.status === 'fulfilled')).toBe(true);
      const id = (await owner.query<{ state: string; id: string }>('select id, state from ops.transfer where idempotency_key = $1', [l.key])).rows[0]!;
      const posted = (await owner.query<{ k: 'settle' | 'hold' | 'release' }>(`select substr(idempotency_key, length($1) + 2) as k from ledger.journal where transfer_id = $2 and reverses_id is null order by k`, [l.key, id.id])).rows.map((r) => r.k);
      if (first === 'fail' || second === 'fail') {
        expect(['settled', 'failed']).toContain(id.state);
        await l.expectEnd(id.state as 'settled' | 'failed', posted);
      } else {
        // A settle and a hold: the first one's journal is the only one, and the load is where that journal leads.
        expect(posted).toEqual([first]);
        expect(id.state).toBe(first === 'settle' ? 'settled' : 'pending_hold');
        if (first === 'hold') await l.act('release', appDb);
        await l.expectEnd('settled', first === 'settle' ? ['settle'] : ['hold', 'release']);
      }
    });

    it.each([['submitted', 'settle'], ['held', 'release']] as const)('%s: a %s whose guard finds the member closed finishes the journal another run posted before the closure', async (from, what) => {
      const l = await make(kind, from);
      const names = roundNames('t1996', 'late', 'other');
      // Past the look at the journal's own key, before the lock of the member's row.
      const p = park('after', (sql) => sql.includes('from ledger.journal where idempotency_key = $1'));
      const late = l.act(what, side(appDb, names.late, { stops: [p.stop] }));
      late.catch(() => undefined);
      try {
        await Promise.race([p.entered, late.catch(() => undefined)]);
        expect(p.held()).toBe(true);
        await expect(l.act(what, side(appDb, names.other, { endsAt: JOURNAL[what](l.key) }))).rejects.toThrow('process stopped');
        await l.close();
      } finally {
        p.release();
      }
      await late;
      await l.expectEnd('settled', what === 'settle' ? ['settle'] : ['hold', 'release']);
    });

    describe.each([['settle', 'submitted'], ['release', 'held']] as const)('the vendor credit of a %s', (what, from) => {
      const credited = async () => {
        const l = await make(kind, from);
        await owner.query(`insert into ops.external_ref (entity_type, entity_id, provider, external_id) values ('funding_account', $1, 'simulator', $2)`, [l.party, `a:${l.party}`]);
        const c = { asked: 0 };
        const vendor: FundingCreditPort = { creditWallet: async () => { c.asked += 1; return { status: 'credited' }; } };
        const returned = async () => (await owner.query<{ payload: { stage: string } }>('select payload from ops.case where dedupe_key = $1', [`load-returned:${l.id}`])).rows.map((r) => r.payload.stage);
        const began = async () => (await owner.query(`select 1 from ops.workflow_marker where kind = 'credit_began' and subject_id = $1`, [l.id])).rows.length;
        return Object.assign(c, { l, vendor, returned, began });
      };
      const posted = from === 'held' ? (['hold'] as const) : [];

      it('that has its turn first makes the failure wait, is asked once, and leaves one case', async () => {
        const c = await credited();
        const names = roundNames('t1996', 'credit', 'fail');
        const ready = park('before', (sql) => ROW_LOCK.test(sql));
        const p = park('after', (sql) => ROW_LOCK.test(sql));
        const fail = c.l.act('fail', side(appDb, names.fail, { stops: [ready.stop] }), c.vendor);
        fail.catch(() => undefined);
        // The vendor answers only when the failure is recorded: the journal comes after it.
        const slow: FundingCreditPort = { creditWallet: async (i, k) => { const r = await c.vendor.creditWallet(i, k); await fail; return r; } };
        let credit: Promise<unknown> | undefined;
        try {
          await Promise.race([ready.entered, fail.catch(() => undefined)]);
          expect(ready.held()).toBe(true);
          credit = c.l.act(what, side(appDb, names.credit, { stops: [p.stop] }), slow);
          credit.catch(() => undefined);
          await Promise.race([p.entered, credit.catch(() => undefined)]);
          expect(p.held()).toBe(true);
          ready.release();
          await waitForLockWait(owner, { like: '%from ops.transfer where id = $1 for update', waiter: names.fail, holder: names.credit });
        } finally {
          ready.release();
          p.release();
          await Promise.allSettled([credit, fail]);
        }
        const [told, failed] = await Promise.allSettled([credit, fail]);
        expect(failed).toMatchObject(DONE);
        expect(told).toMatchObject(REFUSED);
        expect(c.asked).toBe(1);
        expect(await c.returned()).toEqual(['before_journal']);
        await c.l.expectEnd('failed', posted);
      });

      it('that waits for a failure holding the row is refused: no attempt is recorded, the vendor is not asked, no case', async () => {
        const c = await credited();
        const names = roundNames('t1996', 'credit', 'fail');
        const ready = park('before', (sql) => ROW_LOCK.test(sql));
        const p = park('after', (sql) => ROW_LOCK.test(sql));
        const credit = c.l.act(what, side(appDb, names.credit, { stops: [ready.stop] }), c.vendor);
        credit.catch(() => undefined);
        let fail: Promise<unknown> | undefined;
        try {
          await Promise.race([ready.entered, credit.catch(() => undefined)]);
          expect(ready.held()).toBe(true);
          fail = c.l.act('fail', side(appDb, names.fail, { stops: [p.stop] }), c.vendor);
          fail.catch(() => undefined);
          await Promise.race([p.entered, fail.catch(() => undefined)]);
          expect(p.held()).toBe(true);
          ready.release();
          await waitForLockWait(owner, { like: '%from ops.transfer where id = $1 for update', waiter: names.credit, holder: names.fail });
        } finally {
          ready.release();
          p.release();
          await Promise.allSettled([credit, fail]);
        }
        const [told, failed] = await Promise.allSettled([credit, fail]);
        expect(failed).toMatchObject(DONE);
        expect(told).toMatchObject(REFUSED);
        expect(await c.began()).toBe(0);
        expect(c.asked).toBe(0);
        expect(await c.returned()).toEqual([]);
        await c.l.expectEnd('failed', posted);
      });

      it('and a failure at once, neither parked: a failed load has one case if a credit of it began, and if none began the vendor was not asked', async () => {
        for (let i = 0; i < 6; i += 1) {
          const c = await credited();
          const all = await Promise.allSettled([c.l.act(what, appDb, c.vendor), c.l.act('fail', appDb, c.vendor)]);
          for (const r of all) if (r.status === 'rejected') expect(r).toMatchObject(REFUSED);
          const state = (await owner.query<{ state: string }>('select state from ops.transfer where id = $1', [c.l.id])).rows[0]!.state;
          if (state === 'settled') await c.l.expectEnd('settled', [...posted, what]);
          else {
            const js = (await owner.query<{ k: 'settle' | 'hold' | 'release' }>(`select substr(idempotency_key, length($1) + 2) as k from ledger.journal where transfer_id = $2 and reverses_id is null order by k`, [c.l.key, c.l.id])).rows.map((r) => r.k);
            await c.l.expectEnd('failed', js);
            expect(await c.returned()).toEqual((await c.began()) ? ['before_journal'] : []);
            if (c.asked > 0) expect(await c.began()).toBe(1);
          }
        }
      });
    });

    it('two failures, a hold and a settle at once, or a release beside them, none of them parked, end it once', async () => {
      for (let i = 0; i < 4; i += 1) {
        for (const [from, acts] of [['submitted', ['fail', 'hold', 'settle', 'fail']], ['held', ['release', 'fail', 'fail', 'release']]] as const) {
          const l = await make(kind, from);
          const all = await Promise.allSettled(acts.map((a) => l.act(a, appDb)));
          for (const r of all) if (r.status === 'rejected') expect(r).toMatchObject(REFUSED);
          const id = (await owner.query<{ state: string; id: string }>('select id, state from ops.transfer where idempotency_key = $1', [l.key])).rows[0]!;
          const posted = (await owner.query<{ k: 'settle' | 'hold' | 'release' }>(`select substr(idempotency_key, length($1) + 2) as k from ledger.journal where transfer_id = $2 and reverses_id is null order by k`, [l.key, id.id])).rows.map((r) => r.k);
          await l.expectEnd(id.state as 'settled' | 'failed', posted);
        }
      }
    });
  });
});
