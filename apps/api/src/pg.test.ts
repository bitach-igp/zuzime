// T-0020: the node-postgres binding against a real wire-protocol server. PGlite serves the migrated
// schema over its socket server, so the driver, the protocol and the ledger's triggers are all real.
// The socket server multiplexes clients over PGlite's one session, so the pool is one connection wide:
// that keeps commit and rollback unambiguous.
import type { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { DomainError, uuidv7 } from '@zuz/domain';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Secret } from '@zuz/domain';
import { DatabaseUnavailableError, isPgError, PG, type SqlClient } from './db.ts';
import { toProblem } from './http.ts';
import { createPgDatabase, servicePoolOptions, type PgDatabase } from './pg.ts';
import { overridesFromConfig } from './registry.ts';
import { createMigratedPGlite } from './test-db.ts';

/** Migrating a fresh PGlite takes seconds, and well over vitest's 10 s hook default when every package tests at once. */
const MIGRATED_PGLITE_MS = 60_000;
let lite: PGlite;
let server: PGLiteSocketServer;
let db: PgDatabase;

beforeAll(async () => {
  lite = await createMigratedPGlite();
  // Room beyond the shared pool for the idle-timeout test's pools: the server frees a closed client's slot
  // a tick late, so a pool that connects right after another closes would be refused at a tight limit.
  server = new PGLiteSocketServer({ db: lite, host: '127.0.0.1', port: 0, maxConnections: 4 });
  await server.start();
  db = createPgDatabase(`postgres://postgres@${server.getServerConn()}/postgres?sslmode=disable`, { max: 1 });
}, MIGRATED_PGLITE_MS);

afterAll(async () => {
  await db.close();
  await server.stop();
  await lite.close();
});

const account = async (currency: 'USD' | 'ILS'): Promise<string> => {
  const id = uuidv7();
  await db.query(`insert into ledger.account (id, type, currency, normal_side) values ($1, 'fee_income', $2, 'C')`, [id, currency]);
  return id;
};

describe('createPgDatabase (T-0020)', () => {
  it('binds parameters and keeps bigint columns as strings, never JS numbers', async () => {
    const r = await db.query<{ big: string; n: number; t: Date }>(`select $1::bigint as big, 7::int as n, now() as t`, [9_007_199_254_740_993n]);
    expect(r.rows).toEqual([{ big: '9007199254740993', n: 7, t: expect.any(Date) }]);
    expect(r.rowCount).toBe(1);
  });

  it('commits a transaction on return and reports write counts', async () => {
    const id = uuidv7();
    await db.transaction(async (tx) => {
      const w = await tx.query(`insert into ledger.account (id, type, currency, normal_side) values ($1, 'fee_income', 'USD', 'C')`, [id]);
      expect(w.rowCount).toBe(1);
    });
    expect((await db.query(`select 1 from ledger.account where id = $1`, [id])).rowCount).toBe(1);
  });

  it('rolls back on a throw and re-throws the error with its Postgres code intact', async () => {
    const a = await account('ILS');
    const id = uuidv7();
    const err = await db
      .transaction(async (tx) => {
        await tx.query(`insert into ledger.account (id, type, currency, normal_side) values ($1, 'fee_income', 'ILS', 'C')`, [id]);
        await tx.query(`insert into ledger.account (id, type, currency, normal_side) values ($1, 'fee_income', 'ILS', 'C')`, [a]);
      })
      .catch((e: unknown) => e);
    expect(isPgError(err, PG.UNIQUE_VIOLATION)).toBe(true);
    expect((await db.query(`select 1 from ledger.account where id = $1`, [id])).rowCount).toBe(0);
  });

  it('rolls back writes that succeeded when the code throws afterwards: nothing half-done survives', async () => {
    const id = uuidv7();
    const err = await db
      .transaction(async (tx) => {
        await tx.query(`insert into ledger.account (id, type, currency, normal_side) values ($1, 'fee_income', 'USD', 'C')`, [id]);
        throw new Error('vendor said no after the write');
      })
      .catch((e: unknown) => e);
    expect(err).toEqual(new Error('vendor said no after the write'));
    expect((await db.query(`select 1 from ledger.account where id = $1`, [id])).rowCount).toBe(0);
  });

  it('surfaces the ledger trigger as P0001, even when it fires at commit: an unbalanced journal writes nothing', async () => {
    const [a, b] = [await account('USD'), await account('USD')];
    const journal = uuidv7();
    const err = await db
      .transaction(async (tx) => {
        await tx.query(`insert into ledger.journal (id, idempotency_key, kind, effective_at) values ($1, $2, 'test', now())`, [journal, `pg-test:${journal}`]);
        await tx.query(`insert into ledger.posting (journal_id, account_id, currency, amount_minor) values ($1, $2, 'USD', 100), ($1, $3, 'USD', -99)`, [journal, a, b]);
      })
      .catch((e: unknown) => e);
    expect(isPgError(err, PG.RAISE_EXCEPTION)).toBe(true);
    expect((await db.query(`select 1 from ledger.journal where id = $1`, [journal])).rowCount).toBe(0);
  });

  it('keeps working after a failed transaction: the connection went back clean', async () => {
    await db.transaction(async () => Promise.reject(new Error('boom'))).catch(() => undefined);
    expect((await db.query<{ ok: number }>(`select 1 as ok`)).rows).toEqual([{ ok: 1 }]);
  });

  it('reaps an idle connection after idleTimeoutMs, and with 0 keeps it, so session state such as an advisory lock survives', async () => {
    const url = `postgres://postgres@${server.getServerConn()}/postgres?sslmode=disable`;
    const opened = async (idleTimeoutMs: number): Promise<number> => {
      let n = 0;
      const count = (): void => void (n += 1);
      server.addEventListener('connection', count);
      const pool = createPgDatabase(url, { max: 1, idleTimeoutMs });
      await pool.query('select 1');
      await new Promise((r) => setTimeout(r, 150));
      await pool.query('select 1');
      await pool.close();
      server.removeEventListener('connection', count);
      return n;
    };
    expect(await opened(20)).toBe(2);
    expect(await opened(0)).toBe(1);
  });
});

// T-1905: what of the claim's connection handling one wire connection can show; leg-claim.pg.test.ts holds the rest on real Postgres.
describe('createPgDatabase under a claim (T-1905)', () => {
  const url = () => `postgres://postgres@${server.getServerConn()}/postgres?sslmode=disable`;
  /** The pooled clients the next transactions check out. */
  const checkouts = () => {
    const seen: pg.PoolClient[] = [];
    type Connect = (this: pg.Pool, ...args: unknown[]) => Promise<pg.PoolClient>;
    const original = pg.Pool.prototype.connect as unknown as Connect;
    const spy = vi.spyOn(pg.Pool.prototype, 'connect').mockImplementation(function (this: pg.Pool, ...args: unknown[]) {
      // `pool.query` checks out with a callback; a transaction awaits the promise.
      if (args.length) return original.apply(this, args) as never;
      return original.call(this).then((c) => (seen.push(c), c)) as never;
    } as never);
    return { seen, restore: () => spy.mockRestore() };
  };

  it('listens for errors on a checked-out client only while it is out, on success and on failure', async () => {
    const pool = createPgDatabase(url(), { max: 1 });
    const { seen, restore } = checkouts();
    const during: number[] = [];
    try {
      for (let i = 0; i < 12; i += 1) {
        await pool
          .transaction(async () => {
            during.push(seen.at(-1)!.listenerCount('error'));
            if (i % 2) throw new Error('boom');
          })
          .catch(() => undefined);
      }
    } finally {
      restore();
    }
    expect(new Set(seen).size).toBe(1);
    expect(new Set(during)).toEqual(new Set([1]));
    // Back in the pool it has the pool's own idle listener and no other.
    expect(seen[0]!.listenerCount('error')).toBe(1);
    await pool.close();
  });

  it('rejects the work of a client that reported an error, even when nothing else failed, and drops that client', async () => {
    const pool = createPgDatabase(url(), { max: 1 });
    const { seen, restore } = checkouts();
    try {
      const err = await pool.transaction(async () => void seen.at(-1)!.emit('error', new Error('server closed the connection'))).catch((e: unknown) => e);
      expect(err).toMatchObject({ name: 'DatabaseUnavailableError', code: 'DATABASE_UNAVAILABLE' });
      await pool.transaction(async (tx) => tx.query('select 1'));
      expect(seen[1]).not.toBe(seen[0]);
    } finally {
      restore();
    }
    await pool.close();
  });

  it('fails a wait for a connection as a database error, for a query and for a transaction', async () => {
    const pool = createPgDatabase(url(), { max: 1, connectTimeoutMs: 100 });
    let free!: () => void;
    const held = pool.transaction(() => new Promise<void>((r) => (free = r)));
    await new Promise((r) => setTimeout(r, 50));
    await expect(pool.query('select 1')).rejects.toMatchObject({ code: 'DATABASE_UNAVAILABLE' });
    await expect(pool.transaction(async () => undefined)).rejects.toMatchObject({ code: 'DATABASE_UNAVAILABLE' });
    free();
    await held;
    await pool.close();
  });

  it('is never an error of the domain or of a provider, and clients are told to retry (503)', () => {
    const e = new DatabaseUnavailableError(new Error('the cause stays off the problem body'));
    expect(e).not.toBeInstanceOf(DomainError);
    expect(e.code).not.toBe('PROVIDER_UNAVAILABLE');
    expect(toProblem(e, 'trace-1')).toMatchObject({ status: 503, body: { status: 503, code: 'PROVIDER_UNAVAILABLE', detail: e.message, traceId: 'trace-1' } });
    expect(JSON.stringify(toProblem(e, 'trace-1'))).not.toContain('the cause stays off');
  });

  it('keeps the vendor key connections inside the service pool size', () => {
    expect(servicePoolOptions(10)).toEqual({ max: 8, vendorKeyMax: 2 });
    expect(servicePoolOptions(1)).toEqual({ max: 1, vendorKeyMax: 2 });
    expect(servicePoolOptions(10, 'jit')).toEqual({ max: 10 });
  });

  it('builds every Crowded key ledger on the vendor key connections, never the main pool', async () => {
    const asked: string[] = [];
    const client = (name: string): SqlClient => ({ query: async () => (asked.push(name), { rows: [], rowCount: 0 }) });
    const main = { ...client('main'), vendorKeys: client('vendorKeys') };
    const secret = new Secret('t1905-test-value-of-at-least-32-characters');
    const out = overridesFromConfig(
      { PROVIDER_INSTITUTION_BANKING: 'crowded', PROVIDER_MEMBER_ACCOUNT: 'crowded', PROVIDER_FUNDING: 'crowded', CROWDED_BASE_URL: 'https://sandbox.fake.invalid/api/v1', CROWDED_API_TOKEN: secret, CROWDED_WEBHOOK_SECRETS: [secret], CROWDED_MEMBER_HMAC_KEY: secret, CROWDED_FUNDING_HMAC_KEY: secret, CROWDED_ACH_HOLD_DAYS: 3, CROWDED_REDIRECT_HOSTS: ['app.example.test'] },
      main,
    );
    const funding = out.funding?.provider === 'crowded' ? out.funding : undefined;
    for (const keys of [out.institutionBanking?.keys, out.memberAccount?.keys, funding?.keys]) await keys!(() => new Date()).get('a-key');
    expect(asked).toEqual(['vendorKeys', 'vendorKeys', 'vendorKeys']);
  });
});
