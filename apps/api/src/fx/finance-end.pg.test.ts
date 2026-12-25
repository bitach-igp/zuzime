// T-1970: the races of finance ending a conversion whose reserve was returned, on two connections (PGlite has one): two approvals at
// once, the vendor's late answer, the sweep's case, and a ledger correction. Runs only when TEST_PG_URL (owner) and TEST_PG_URL_APP
// (club_app) name a migrated Postgres 16 (CI's `postgres` job). Each round forces the order: the holder stops inside its transaction.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '@zuz/domain';
import { fixedClock, FxError, type AdvanceableClock } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { LedgerCorrections } from '../approvals/ledger-correction.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import type { Database, QueryResult, SqlClient } from '../db.ts';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import { freshSimulatorIds } from '../test-sim-ids.ts';
import { roundNames, tagTransaction, waitForLockWait } from '../test-pg-wait.ts';
import { FxConversionEnds } from './finance-end.ts';
import { reserveKey, settleKey } from './service.ts';
import { approvalsAsGiven } from '../test-approvals.ts';

const url = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = url && appUrl ? describe : describe.skip;
/** Read again for each round: another file publishes rates into the same database. */
let NOW = new Date();
/** This run's keys: the database outlives a run. */
const RUN = `t1970-${uuidv7()}`;

const gate = () => {
  let reach!: () => void;
  let open!: () => void;
  const entered = new Promise<void>((r) => (reach = r));
  const opened = new Promise<void>((r) => (open = r));
  return { entered, release: open, hold: async (): Promise<void> => (reach(), opened) };
};
const quiet = <T,>(p: Promise<T>) => p.then((v): unknown => v, (e: unknown): unknown => e);
const finance = () => ({ partyId: uuidv7(), role: 'finance' });

interface Side {
  app: App;
  ends: FxConversionEnds;
  db: Database;
  name: string;
  /** Run after each statement of this side's transactions. */
  after: (sql: string) => Promise<void>;
}

run('T-1970 finance ending a conversion on real Postgres (two connections as club_app)', () => {
  let pool: PgDatabase;
  let admin: PgDatabase;
  let host: SimulatorHost;
  let signingKey: Awaited<ReturnType<typeof generateSigningKey>>;
  let names = 0;

  const side = async (role: string): Promise<Side> => {
    const id = `${role}${String(++names)}`;
    const s = { name: roundNames('t1970', id)[id]!, after: async () => undefined } as Partial<Side> as Side;
    const db: Database = {
      query: (t, p) => pool.query(t, p),
      transaction: (fn) =>
        pool.transaction(async (raw) => {
          await tagTransaction(raw, s.name);
          const tx: SqlClient = {
            query: async <R,>(t: string, p?: readonly unknown[]): Promise<QueryResult<R>> => {
              const r = await raw.query<R>(t, p);
              await s.after(t);
              return r;
            },
          };
          return fn(tx);
        }),
    };
    s.db = db;
    s.app = approvalsAsGiven(createApp({ db, registry: host.registry, market: 'IL', signingKey, issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, { 'wallet.enabled': true, 'fx.enabled': true }) }));
    s.ends = new FxConversionEnds(db, s.app.services.approvals, s.app.services.audit, 'IL');
    return s;
  };
  /** Holds the side inside the first transaction that runs a statement containing `marker`, after that statement. */
  const holdAfter = (s: Side, marker: string) => {
    const g = gate();
    let held = false;
    s.after = async (sql) => {
      if (!held && sql.includes(marker)) {
        held = true;
        await g.hold();
      }
    };
    return g;
  };
  const waits = (waiter: Side, holder: Side, like: string) => waitForLockWait(admin, { like: `%${like}%`, waiter: waiter.name, holder: holder.name });

  /** Runs `body` with the vendor's convert replaced. */
  async function withConvert<T>(convert: SimulatorHost['simulators']['fx']['convert'], body: () => Promise<T>): Promise<T> {
    const fx = host.simulators.fx;
    const real = fx.convert;
    fx.convert = convert;
    try {
      return await body();
    } finally {
      fx.convert = real;
    }
  }

  /** A funded member and a conversion asked of the vendor that has not answered: submitted, its reserve held. */
  const conversion = async () => {
    const a = await side('a');
    const b = await side('b');
    const s = a.app.services;
    NOW = new Date();
    const member = uuidv7();
    await s.accounts.provisionMember(member);
    await s.ledger.post({
      idempotencyKey: `fund:t1970:${member}`,
      kind: 'load',
      postings: [
        { accountId: await s.accounts.systemAccount('partner_settlement', 'USD'), currency: 'USD', amountMinor: 5_000n },
        { accountId: await s.accounts.memberAccount(member, 'wallet', 'USD'), currency: 'USD', amountMinor: -5_000n },
      ],
    });
    // A rate another file left valid is used as it is: a later one would not be valid at that file's own clock.
    if (!(await s.rates.current('USD/ILS', NOW))) await s.rates.publishFromPort('USD/ILS', 3_710_000n, NOW);
    const key = `${RUN}-${String(++names)}`;
    const q = await s.fx.quote(member, { from: { minor: '1000', currency: 'USD' }, to: 'ILS' }, `${key}-q`, NOW);
    const convert = () => quiet(s.fx.convert(member, { quoteId: q.quoteId }, key, NOW));
    await withConvert(async () => {
      throw new FxError('PROVIDER_UNAVAILABLE', 'scripted outage');
    }, convert);
    const id = (await s.transfers.byKey(key))!.id;
    return { a, b, key, id, convert, usd: async () => (await s.accounts.purses(member)).find((p) => p.currency === 'USD')!.available.minor };
  };
  type Round = Awaited<ReturnType<typeof conversion>>;
  const jid = async (key: string) => (await admin.query<{ id: string }>('select id from ledger.journal where idempotency_key = $1', [key])).rows[0]?.id;
  /** The reserve returned past the rule that now refuses it, and the case the sweep opens for it. */
  const correctAndFlag = async (r: Round) => {
    const reversal = await r.a.app.services.ledger.reverse((await jid(reserveKey(r.key)))!, `${uuidv7()}:reverse`, { effectiveAt: NOW });
    await (r.a.app.services.fx as unknown as { flagUnclear: (id: string, reason: string, now: Date) => Promise<void> }).flagUnclear(r.id, 'reserve_returned', NOW);
    return reversal.id;
  };
  /** Proposed, with the first of its two approvals. */
  const asked = async (s: Side, r: Round, vendorFilled = false) => {
    const p = await s.ends.propose({ transferId: r.id, reason: 'the statement', vendorFilled, statementReference: 'ST-1', idempotencyKey: uuidv7() }, finance(), NOW);
    await s.ends.approve(p.id, finance(), NOW);
    return p.id;
  };
  /** What there is of one conversion: its state, its ends, its audit rows, its journals and its cases. */
  const facts = async (r: Round) => {
    const one = async (sql: string, args: unknown[]) => (await admin.query<{ v: unknown }>(sql, args)).rows.map((x) => x.v);
    return {
      state: (await one('select state as v from ops.transfer where id = $1', [r.id]))[0],
      ends: (await one(`select to_state as v from ops.transfer_event where transfer_id = $1 and to_state in ('failed', 'settled')`, [r.id])).length,
      audits: (await one(`select 1 as v from audit.entry where action = 'fx_conversion.end' and subject = $1`, [`transfer:${r.id}`])).length,
      settle: await jid(settleKey(r.key)),
      cases: await one(`select split_part(dedupe_key, ':', 3) || ' ' || status as v from ops.case where payload->>'transferId' = $1 order by 1`, [r.id]),
      usd: await r.usd(),
    };
  };
  const ended = { state: 'failed', ends: 1, audits: 1, settle: undefined, cases: ['reserve_returned resolved'], usd: 5_000n };

  beforeAll(async () => {
    pool = createPgDatabase(appUrl!, { max: 16 });
    admin = createPgDatabase(url!, { max: 2 });
    host = new SimulatorHost(fixedClock(NOW.toISOString()) as AdvanceableClock);
    signingKey = await generateSigningKey();
    freshSimulatorIds([host]);
  });
  afterAll(async () => {
    await pool.close();
    await admin.close();
  });

  it('two requests approved at once: the second waits for the row and changes nothing', async () => {
    const r = await conversion();
    await correctAndFlag(r);
    const [first, second] = [await asked(r.a, r), await asked(r.b, r)];
    const ending = holdAfter(r.a, 'update ops.transfer set state');
    const one = quiet(r.a.ends.approve(first, finance(), NOW));
    await ending.entered;
    const two = quiet(r.b.ends.approve(second, finance(), NOW));
    try {
      await waits(r.b, r.a, 'for update');
    } finally {
      ending.release();
    }
    expect(await one).toMatchObject({ ended: { state: 'failed' } });
    expect(await two).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(await facts(r)).toEqual(ended);
  }, 20_000);

  it('two second approvals of one request at once: it ends once', async () => {
    const r = await conversion();
    await correctAndFlag(r);
    const id = await asked(r.a, r);
    const deciding = holdAfter(r.a, 'insert into ops.approval_decision');
    const one = quiet(r.a.ends.approve(id, finance(), NOW));
    await deciding.entered;
    const two = quiet(r.b.ends.approve(id, finance(), NOW));
    try {
      await waits(r.b, r.a, 'ops.approval_request');
    } finally {
      deciding.release();
    }
    expect(await one).toMatchObject({ ended: { state: 'failed' } });
    expect(await two).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(await facts(r)).toEqual(ended);
  }, 20_000);

  it("the vendor's late fill waits for the end, posts nothing and opens one case", async () => {
    const r = await conversion();
    const atVendor = gate();
    const real = host.simulators.fx.convert.bind(host.simulators.fx);
    await withConvert(
      async (quoteId, key) => {
        const filled = await real(quoteId, key);
        await atVendor.hold();
        return filled;
      },
      async () => {
        const late = r.convert();
        await atVendor.entered;
        await correctAndFlag(r);
        const id = await asked(r.b, r);
        const ending = holdAfter(r.b, 'update ops.transfer set state');
        const end = quiet(r.b.ends.approve(id, finance(), NOW));
        await ending.entered;
        atVendor.release();
        try {
          await waits(r.a, r.b, 'select state from ops.transfer');
        } finally {
          ending.release();
        }
        expect(await end).toMatchObject({ ended: { state: 'failed' } });
        expect(await late).toMatchObject({ code: 'QUOTE_EXPIRED' });
      },
    );
    expect(await facts(r)).toEqual({ ...ended, cases: ['filled_after_end open', 'reserve_returned resolved'] });
  }, 20_000);

  it("the sweep's case, opened again while finance ends it, leaves it resolved", async () => {
    const r = await conversion();
    await correctAndFlag(r);
    const id = await asked(r.a, r, true);
    const ending = holdAfter(r.a, 'update ops.transfer set state');
    const end = quiet(r.a.ends.approve(id, finance(), NOW));
    await ending.entered;
    try {
      await (r.b.app.services.fx as unknown as { flagUnclear: (id: string, reason: string, now: Date) => Promise<void> }).flagUnclear(r.id, 'replay_failed', NOW);
    } finally {
      ending.release();
    }
    expect(await end).toMatchObject({ ended: { state: 'failed' } });
    expect(await facts(r)).toEqual({ ...ended, cases: ['filled_after_end open', 'reserve_returned resolved'] });
  }, 20_000);

  /** The vendor's fill is held until `release`: the member's retry is at the vendor meanwhile. */
  const atVendor = async (r: Round, body: (release: () => void, late: Promise<unknown>) => Promise<void>) => {
    const g = gate();
    const real = host.simulators.fx.convert.bind(host.simulators.fx);
    await withConvert(
      async (quoteId, key) => {
        const filled = await real(quoteId, key);
        await g.hold();
        return filled;
      },
      async () => {
        const late = r.convert();
        await g.entered;
        await body(g.release, late);
      },
    );
  };
  const kept = async (r: Round) => ({
    rows: (await admin.query<{ n: number }>(`select count(*)::int as n from ops.fx_hedge_fill f join ops.fx_hedge_attempt a on a.id = f.attempt_id join ops.external_ref x on x.entity_type = 'fx_hedge_fill' and x.entity_id = a.id where a.transfer_id = $1`, [r.id])).rows[0]!.n,
    onCases: (await admin.query<{ v: string }>(`select split_part(dedupe_key, ':', 3) as v from ops.case where payload->>'transferId' = $1 and payload ? 'vendorFill' order by 1`, [r.id])).rows.map((x) => x.v),
  });

  it('a fill before the end is kept on the case, and "no fill" is refused', async () => {
    const r = await conversion();
    await atVendor(r, async (release, late) => {
      await correctAndFlag(r);
      release();
      expect(await late).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    });
    expect(await kept(r)).toEqual({ rows: 1, onCases: ['reserve_returned'] });
    expect(await quiet(asked(r.b, r))).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', extra: { reason: 'fill_known' } });
    const id = await asked(r.b, r, true);
    expect(await r.b.ends.approve(id, finance(), NOW)).toMatchObject({ ended: { state: 'failed' } });
    expect(await facts(r)).toEqual({ ...ended, cases: ['filled_after_end open', 'reserve_returned resolved'] });
  }, 20_000);

  it('a fill being kept while finance ends it with "no fill": the end waits and is refused', async () => {
    const r = await conversion();
    await atVendor(r, async (release, late) => {
      await correctAndFlag(r);
      const id = await asked(r.b, r);
      const keeping = holdAfter(r.a, 'insert into ops.fx_hedge_fill');
      release();
      await keeping.entered;
      const end = quiet(r.b.ends.approve(id, finance(), NOW));
      try {
        await waits(r.b, r.a, 'for update');
      } finally {
        keeping.release();
      }
      expect(await end).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', extra: { reason: 'fill_known' } });
      expect(await late).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    });
    expect(await facts(r)).toMatchObject({ state: 'submitted', ends: 0, cases: ['reserve_returned open'] });
  }, 20_000);

  it('a fill being kept while the sweep opens the case is on the case', async () => {
    const r = await conversion();
    await atVendor(r, async (release, late) => {
      await r.a.app.services.ledger.reverse((await jid(reserveKey(r.key)))!, `${uuidv7()}:reverse`, { effectiveAt: NOW });
      const keeping = holdAfter(r.a, 'insert into ops.fx_hedge_fill');
      release();
      await keeping.entered;
      const flagged = (r.b.app.services.fx as unknown as { flagUnclear: (id: string, reason: string, now: Date) => Promise<void> }).flagUnclear(r.id, 'reserve_returned', NOW);
      try {
        await waits(r.b, r.a, 'pg_advisory_xact_lock');
      } finally {
        keeping.release();
      }
      await flagged;
      await late;
    });
    expect(await kept(r)).toEqual({ rows: 1, onCases: ['reserve_returned'] });
  }, 20_000);

  it('a fill after the end is kept and opens one case', async () => {
    const r = await conversion();
    await atVendor(r, async (release, late) => {
      await correctAndFlag(r);
      const id = await asked(r.b, r);
      expect(await r.b.ends.approve(id, finance(), NOW)).toMatchObject({ ended: { state: 'failed' } });
      release();
      expect(await late).toMatchObject({ code: 'QUOTE_EXPIRED' });
    });
    expect(await kept(r)).toEqual({ rows: 1, onCases: ['filled_after_end'] });
    expect(await facts(r)).toEqual({ ...ended, cases: ['filled_after_end open', 'reserve_returned resolved'] });
  }, 20_000);

  it('a kept fill is insert-only for club_app', async () => {
    for (const sql of ['update ops.fx_hedge_fill set total_minor = 1', 'delete from ops.fx_hedge_fill']) await expect(pool.query(sql), sql).rejects.toMatchObject({ code: '42501' });
  });

  /** A correction that would put the returned reserve back, approved past the proposal's own refusal. */
  const putBack = async (s: Side, reversal: string) => {
    const { approvals, ledger, audit } = s.app.services;
    const corrections = new LedgerCorrections(s.db, approvals, ledger, audit);
    const req = await approvals.request({ kind: 'ledger_correction', subject: `ledger-correction:${uuidv7()}`, scope: 'platform', requestedBy: finance(), payload: { journalId: reversal, reason: 'put it back' } }, NOW);
    await corrections.approve(req.id, finance(), NOW);
    return () => quiet(corrections.approve(req.id, finance(), NOW));
  };

  it.each(['finance', 'the correction'])('a correction of the reserve and the end at once, %s first: the correction is refused and the end stands', async (first) => {
    const r = await conversion();
    const reversal = await correctAndFlag(r);
    const id = await asked(r.a, r);
    const correct = await putBack(r.b, reversal);
    const financeFirst = first === 'finance';
    const holder = financeFirst ? r.a : r.b;
    const g = holdAfter(holder, financeFirst ? 'update ops.transfer set state' : 'select 1 from ops.transfer where id = $1 for update');
    const end = () => quiet(r.a.ends.approve(id, finance(), NOW));
    const held = financeFirst ? end() : correct();
    await g.entered;
    const other = financeFirst ? correct() : end();
    try {
      await waits(financeFirst ? r.b : r.a, holder, 'for update');
    } finally {
      g.release();
    }
    const [corrected, outcome] = financeFirst ? [await other, await held] : [await held, await other];
    expect(corrected).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(outcome).toMatchObject({ ended: { state: 'failed' } });
    expect(await facts(r)).toEqual(ended);
  }, 20_000);
});
