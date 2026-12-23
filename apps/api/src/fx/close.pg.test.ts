// T-1965: the races between closing a conversion key and the conversion itself, on two connections (PGlite has one);
// T-1966: and between a close and the sweep's reserve repair.
// Runs only when TEST_PG_URL (owner) and TEST_PG_URL_APP (club_app) name a migrated Postgres 16 (CI's `postgres` job).
// Each round forces the order: the holder stops inside its transaction, the other side is seen waiting on its lock.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '@zuz/domain';
import { fixedClock, type AdvanceableClock } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import type { Database, QueryResult, SqlClient } from '../db.ts';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import { freshSimulatorIds } from '../test-sim-ids.ts';
import { roundNames, tagTransaction, waitForLockWait } from '../test-pg-wait.ts';
import { reserveKey, settleKey, unreserveKey } from './service.ts';

const url = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = url && appUrl ? describe : describe.skip;
const NOW = new Date();
/** This run's keys: the database outlives a run. */
const RUN = `t1965-${uuidv7()}`;

const gate = () => {
  let reach!: () => void;
  let open!: () => void;
  const entered = new Promise<void>((r) => (reach = r));
  const opened = new Promise<void>((r) => (open = r));
  return { entered, release: open, hold: async (): Promise<void> => (reach(), opened) };
};
const quiet = <T,>(p: Promise<T>) => p.then((v): unknown => v, (e: unknown): unknown => e);

interface Side {
  app: App;
  name: string;
  /** Run after each statement of this side's transactions. */
  after: (sql: string) => Promise<void>;
}

run('T-1965 close against convert on real Postgres (two connections as club_app)', () => {
  let pool: PgDatabase;
  let admin: PgDatabase;
  let host: SimulatorHost;
  let signingKey: Awaited<ReturnType<typeof generateSigningKey>>;
  let names = 0;

  const side = async (role: string): Promise<Side> => {
    const id = `${role}${String(++names)}`;
    const s: Side = { app: undefined as unknown as App, name: roundNames('t1965', id)[id]!, after: async () => undefined };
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
    s.app = createApp({ db, registry: host.registry, market: 'IL', signingKey, issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, { 'wallet.enabled': true, 'fx.enabled': true }) });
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
  /** Holds the side's next conversion between two transactions: before its transfer is inserted, before its submit, or after it. */
  const holdBetween = (s: Side, point: 'before-insert' | 'before-submit' | 'after-submit') => {
    const g = gate();
    const { transfers } = s.app.services;
    const create = transfers.create.bind(transfers);
    const apply = transfers.apply.bind(transfers);
    if (point === 'before-insert') transfers.create = async (input, when, guard) => (await g.hold(), create(input, when, guard));
    else
      transfers.apply = async (id, event, when, extra) => {
        if (event !== 'submit') return apply(id, event, when, extra);
        transfers.apply = apply;
        if (point === 'before-submit') await g.hold();
        const t = await apply(id, event, when, extra);
        if (point === 'after-submit') await g.hold();
        return t;
      };
    return g;
  };
  const waits = (waiter: Side, holder: Side, like: string, event?: string) => waitForLockWait(admin, { like: `%${like}%`, waiter: waiter.name, holder: holder.name, ...(event ? { event } : {}) });

  /** A funded member with a live quote for ten dollars, and the two sides. */
  const round = async () => {
    const converter = await side('convert');
    const closer = await side('close');
    const s = converter.app.services;
    const member = uuidv7();
    await s.accounts.provisionMember(member);
    await s.ledger.post({
      idempotencyKey: `fund:t1965:${member}`,
      kind: 'load',
      postings: [
        { accountId: await s.accounts.systemAccount('partner_settlement', 'USD'), currency: 'USD', amountMinor: 5_000n },
        { accountId: await s.accounts.memberAccount(member, 'wallet', 'USD'), currency: 'USD', amountMinor: -5_000n },
      ],
    });
    await s.rates.publishFromPort('USD/ILS', 3_710_000n, NOW);
    const key = `${RUN}-${String(++names)}`;
    const q = await s.fx.quote(member, { from: { minor: '1000', currency: 'USD' }, to: 'ILS' }, `${key}-q`, NOW);
    return {
      converter,
      closer,
      key,
      convert: () => quiet(s.fx.convert(member, { quoteId: q.quoteId }, key, NOW)),
      close: () => quiet(closer.app.services.fx.closeKey(member, key, NOW)),
      usd: async () => (await s.accounts.purses(member)).find((p) => p.currency === 'USD')!.available.minor,
    };
  };
  const journals = async (key: string) => (await admin.query<{ n: number }>('select count(*)::int as n from ledger.journal where idempotency_key = $1', [key])).rows[0]!.n;
  const states = async (key: string) => (await admin.query<{ state: string }>('select state from ops.transfer where idempotency_key = $1', [key])).rows.map((r) => r.state);
  const failed = { code: 'QUOTE_EXPIRED', extra: { transferId: expect.any(String) } };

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

  it('the close holds the key first: the insert waits for it and is refused', async () => {
    const r = await round();
    const before = holdBetween(r.converter, 'before-insert');
    const first = r.convert();
    await before.entered;
    const marked = holdAfter(r.closer, 'insert into ops.workflow_marker');
    const closing = r.close();
    try {
      await marked.entered;
      before.release();
      await waits(r.converter, r.closer, 'fx-claim', 'advisory');
    } finally {
      before.release();
      marked.release();
    }
    expect(await closing).toEqual({ closed: true });
    expect(await first).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', extra: { reason: 'start_new_conversion' } });
    expect([await states(r.key), await journals(reserveKey(r.key)), await r.usd()]).toEqual([[], 0, 5_000n]);
  }, 20_000);

  it('the insert holds the key first: the close waits for it, finds the transfer and fails it', async () => {
    const r = await round();
    const inserted = holdAfter(r.converter, 'insert into ops.transfer (');
    const submit = holdBetween(r.converter, 'before-submit');
    const first = r.convert();
    await inserted.entered;
    const closing = r.close();
    try {
      await waits(r.closer, r.converter, 'fx-claim', 'advisory');
      inserted.release();
      expect(await closing).toEqual({ closed: true });
    } finally {
      inserted.release();
      submit.release();
    }
    expect(await first).toMatchObject(failed);
    expect([await states(r.key), await journals(reserveKey(r.key)), await r.usd()]).toEqual([['failed'], 0, 5_000n]);
  }, 20_000);

  it('the submit holds the row first: the close waits, sees it submitted and leaves it, and it converts once', async () => {
    const r = await round();
    const submitting = holdAfter(r.converter, 'update ops.transfer set state');
    const first = r.convert();
    await submitting.entered;
    const closing = r.close();
    try {
      await waits(r.closer, r.converter, 'for update');
    } finally {
      submitting.release();
    }
    expect(await closing).toEqual({ closed: false });
    expect(await first).toMatchObject({ status: 'settled' });
    expect([await states(r.key), await journals(reserveKey(r.key)), await journals(settleKey(r.key)), await r.usd()]).toEqual([['settled'], 1, 1, 4_000n]);
  }, 20_000);

  it('the close fails the row first: the submit waits and answers that it did not go through', async () => {
    const r = await round();
    const submit = holdBetween(r.converter, 'before-submit');
    const first = r.convert();
    await submit.entered;
    const failing = holdAfter(r.closer, 'update ops.transfer set state');
    const closing = r.close();
    try {
      await failing.entered;
      submit.release();
      await waits(r.converter, r.closer, 'for update');
    } finally {
      submit.release();
      failing.release();
    }
    expect(await closing).toEqual({ closed: true });
    expect(await first).toMatchObject(failed);
    expect([await states(r.key), await journals(reserveKey(r.key)), await r.usd()]).toEqual([['failed'], 0, 5_000n]);
  }, 20_000);

  it('a fail (the sweep) holds the row first: the reserve waits for it and is not posted', async () => {
    const r = await round();
    const submitted = holdBetween(r.converter, 'after-submit');
    const first = r.convert();
    await submitted.entered;
    const failing = holdAfter(r.closer, 'update ops.transfer set state');
    const transfers = r.closer.app.services.transfers;
    const t = (await transfers.byKey(r.key))!;
    const sweep = quiet(transfers.apply(t.id, 'fail', NOW, { failureCode: 'QUOTE_EXPIRED', reason: 'stale' }));
    try {
      await failing.entered;
      submitted.release();
      await waits(r.converter, r.closer, 'select state from ops.transfer');
    } finally {
      submitted.release();
      failing.release();
    }
    await sweep;
    expect(await first).toMatchObject(failed);
    expect([await journals(reserveKey(r.key)), await journals(unreserveKey(r.key)), await r.usd()]).toEqual([0, 0, 5_000n]);
  }, 20_000);

  it('the reserve holds the row first: the fail waits for it, and the amount comes back once', async () => {
    const r = await round();
    const reserving = holdAfter(r.converter, 'select state from ops.transfer where id');
    const first = r.convert();
    await reserving.entered;
    const transfers = r.closer.app.services.transfers;
    const t = (await transfers.byKey(r.key))!;
    const sweep = quiet(transfers.apply(t.id, 'fail', NOW, { failureCode: 'QUOTE_EXPIRED', reason: 'stale' }));
    try {
      await waits(r.closer, r.converter, 'for update');
    } finally {
      reserving.release();
    }
    await sweep;
    expect(await first).toMatchObject(failed);
    expect([await states(r.key), await journals(reserveKey(r.key)), await journals(unreserveKey(r.key)), await journals(settleKey(r.key)), await r.usd()]).toEqual([['failed'], 1, 1, 0, 5_000n]);
  }, 20_000);

  // T-1966: a failed conversion whose reserve nobody returned (a stop between the two) is returned by whoever gets the row first:
  // the sweep's repair step or the close of its key.
  const stranded = async () => {
    const r = await round();
    const s = r.converter.app.services;
    const fx = s.fx as unknown as { hedge: () => Promise<never> };
    fx.hedge = async () => {
      throw new Error('the process stopped');
    };
    await r.convert();
    const t = (await s.transfers.byKey(r.key))!;
    await s.transfers.apply(t.id, 'fail', NOW, { failureCode: 'QUOTE_EXPIRED' });
    expect([await journals(reserveKey(r.key)), await journals(unreserveKey(r.key)), await r.usd()]).toEqual([1, 0, 4_000n]);
    return { ...r, repair: () => quiet(s.fx.voidStale(NOW)) };
  };
  const returnGuard = 'select state from ops.transfer where id';

  it('the repair holds the row first: the close waits for it, and the amount comes back once', async () => {
    const r = await stranded();
    const returning = holdAfter(r.converter, returnGuard);
    const sweep = r.repair();
    await returning.entered;
    const closing = r.close();
    try {
      await waits(r.closer, r.converter, 'for update');
    } finally {
      returning.release();
    }
    expect(await closing).toEqual({ closed: true });
    expect(await sweep).toEqual([]);
    expect([await journals(unreserveKey(r.key)), await r.usd()]).toEqual([1, 5_000n]);
  }, 20_000);

  it('the close holds the row first: the repair waits for it, and the amount comes back once', async () => {
    const r = await stranded();
    const returning = holdAfter(r.closer, returnGuard);
    const closing = r.close();
    await returning.entered;
    const sweep = r.repair();
    try {
      await waits(r.converter, r.closer, 'for update');
    } finally {
      returning.release();
    }
    expect(await closing).toEqual({ closed: true });
    expect(await sweep).toEqual([]);
    expect([await journals(unreserveKey(r.key)), await r.usd()]).toEqual([1, 5_000n]);
  }, 20_000);

  it('money conserved over the rounds: no conversion has both a settle and a returned reserve', async () => {
    const both = await admin.query<{ n: number }>(
      `select count(*)::int as n from ops.transfer t where t.idempotency_key like $1
          and exists (select 1 from ledger.journal j where j.idempotency_key = t.idempotency_key || ':settle')
          and exists (select 1 from ledger.journal j where j.idempotency_key = t.idempotency_key || ':unreserve')`,
      [`${RUN}-%`],
    );
    expect(both.rows[0]!.n).toBe(0);
  });
});
