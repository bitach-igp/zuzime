// node-postgres binding for `Database` (T-0020). Production and staging run on it; tests keep PGlite
// (test-db.ts), and this binding's own tests reach PGlite over the wire protocol, so both clients see the
// same migrations, triggers and grants. Results keep the contract db.ts sets: bigint and numeric columns
// stay strings (node-postgres never parses int8 to a JS number unless told to, and nothing here tells it),
// errors keep their Postgres `code`, and `rowCount` is a number, never null.
import pg from 'pg';
import { DomainError } from '@zuz/domain';
import type { Database, QueryResult, SqlClient } from './db.ts';

/** How long a query or transaction waits for a connection before it fails. */
export const CONNECT_TIMEOUT_MS = 30_000;
/** The connections a process keeps for its vendor key ledgers, apart from the ones a claim can hold. */
export const VENDOR_KEY_POOL_MAX = 2;
export const VENDOR_KEY_CONNECT_TIMEOUT_MS = 5_000;

export interface PgDatabase extends Database {
  /** Ends every pooled connection; in-flight queries finish first. */
  close(): Promise<void>;
}

export interface PgOptions {
  /** Pool size per process (default 10). */
  max?: number;
  /** Abandon a query after this long, server side (default 30 s): a stuck statement must not pin a connection. */
  statementTimeoutMs?: number;
  /** Close a connection idle this long (default 10 s); 0 keeps it. A pool holding session state, such as
   * the worker's advisory locks, needs 0: reaping the connection would let the locks go. */
  idleTimeoutMs?: number;
  /** Fail a wait for a connection after this long (default 30 s). */
  connectTimeoutMs?: number;
  /** Size of the vendor key pool (default 2), in addition to `max`; it opens no connection until used. */
  vendorKeyMax?: number;
  /** As `connectTimeoutMs`, for the vendor key pool (default 5 s). */
  vendorKeyConnectTimeoutMs?: number;
}

/**
 * A service process's pools inside its DATABASE_POOL_MAX: the vendor key connections are carved out of it, not added to it.
 * The `jit` role calls no adapter that keeps keys, so its pool keeps the whole size.
 */
export const servicePoolOptions = (poolMax: number, role?: 'api' | 'jit'): PgOptions =>
  role === 'jit' ? { max: poolMax } : { max: Math.max(1, poolMax - VENDOR_KEY_POOL_MAX), vendorKeyMax: VENDOR_KEY_POOL_MAX };

/** No connection in time, or the transaction's connection was lost: retryable. The cause stays off the problem body. */
const unavailable = (cause: unknown): DomainError =>
  Object.assign(new DomainError('PROVIDER_UNAVAILABLE', 'The service is busy right now. Please try again.'), { cause });

/** node-postgres has no code for these two; pg.test.ts and leg-claim.pg.test.ts hold the texts. */
const POOL_TIMEOUT = /^(timeout exceeded when trying to connect|Connection terminated due to connection timeout)$/;
const orUnavailable = (e: unknown): never => {
  throw e instanceof Error && POOL_TIMEOUT.test(e.message) ? unavailable(e) : e;
};

const wrap = (q: pg.Pool | pg.PoolClient): SqlClient => ({
  async query<R>(text: string, params?: readonly unknown[]): Promise<QueryResult<R>> {
    const r = await q.query(text, params ? [...params] : undefined);
    return { rows: r.rows as R[], rowCount: r.rowCount ?? 0 };
  },
});

export interface PooledPgDatabase extends PgDatabase {
  /**
   * The vendor key ledgers' own bounded connections (T-1905). A ledger is read and written while a claim transaction holds a
   * connection of the main pool, so it never waits for one of those. Autocommit statements only.
   */
  vendorKeys: SqlClient;
}

export function createPgDatabase(url: string, opts: PgOptions = {}): PooledPgDatabase {
  const open = (max: number, connectionTimeoutMillis: number): pg.Pool => {
    const pool = new pg.Pool({
      connectionString: url,
      max,
      connectionTimeoutMillis,
      statement_timeout: opts.statementTimeoutMs ?? 30_000,
      idleTimeoutMillis: opts.idleTimeoutMs ?? 10_000,
    });
    // An idle client that loses its connection emits here; without a listener Node would crash the process.
    // The pool drops the client and opens a fresh one on the next query.
    pool.on('error', () => undefined);
    return pool;
  };
  const pool = open(opts.max ?? 10, opts.connectTimeoutMs ?? CONNECT_TIMEOUT_MS);
  const keys = open(opts.vendorKeyMax ?? VENDOR_KEY_POOL_MAX, opts.vendorKeyConnectTimeoutMs ?? VENDOR_KEY_CONNECT_TIMEOUT_MS);
  const bounded = (p: pg.Pool): SqlClient => {
    const base = wrap(p);
    return { query: <R>(text: string, params?: readonly unknown[]) => base.query<R>(text, params).catch(orUnavailable) };
  };
  return {
    query: bounded(pool).query,
    vendorKeys: bounded(keys),
    async transaction<T>(fn: (tx: SqlClient) => Promise<T>): Promise<T> {
      const client = await pool.connect().catch(orUnavailable);
      // The pool listens only while a client is idle. A checked-out client that loses its connection (a restart, a failover, a
      // server-side timeout) emits here while `fn` may be waiting on something else; unheard, that ends the process.
      let lost: Error | undefined;
      const onError = (e: Error): void => void (lost ??= e);
      client.on('error', onError);
      const release = (destroy?: Error | true): void => {
        client.off('error', onError);
        client.release(destroy);
      };
      try {
        await client.query('begin');
        const out = await fn(wrap(client));
        // Never report work as done on a connection that is gone: nothing of it was committed.
        if (lost) throw lost;
        await client.query('commit');
        release(lost);
        return out;
      } catch (e) {
        // A failed rollback means the connection is in an unknown state: destroy it rather than return it.
        const broken = await client.query('rollback').then(
          () => lost,
          (rollbackError: unknown) => lost ?? (rollbackError instanceof Error ? rollbackError : true),
        );
        release(broken);
        throw broken ? unavailable(e) : e;
      }
    },
    close: async () => {
      await Promise.all([pool.end(), keys.end()]);
    },
  };
}
