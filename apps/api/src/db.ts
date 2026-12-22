// Minimal SQL client contract shared by every module. Production binds node-postgres; tests and
// previews bind PGlite (in-process Postgres 16) with the real migrations, so SQL, triggers and
// grants are exercised, not mocked. Values go in as parameters; bigint columns come back as
// strings (never as JS numbers).
export interface QueryResult<R> {
  rows: R[];
  rowCount: number;
}

export interface SqlClient {
  query<R = Record<string, unknown>>(text: string, params?: readonly unknown[]): Promise<QueryResult<R>>;
}

export interface Database extends SqlClient {
  /** Runs `fn` in one transaction; a thrown error rolls back and is re-thrown. */
  transaction<T>(fn: (tx: SqlClient) => Promise<T>): Promise<T>;
}

/** The client a vendor key ledger writes through: the database's own bounded connections for it when it has them (pg.ts), else the database. */
export const vendorKeyClient = (db: SqlClient): SqlClient => (db as { vendorKeys?: SqlClient }).vendorKeys ?? db;

/** How long a transaction that holds a claim across a bank call may sit idle: many times the bank client's 15 s request timeout, and bounded. */
export const BANK_CALL_IDLE_LIMIT_MS = 300_000;

/** Sets that limit for this transaction only (`set local`): call it in a transaction before a bank call. The session keeps its own limit. */
export const allowBankCall = async (tx: SqlClient): Promise<void> => {
  await tx.query(`set local idle_in_transaction_session_timeout = ${BANK_CALL_IDLE_LIMIT_MS}`);
};

/**
 * The database could not serve a call: no connection in time, a connection lost, or a wait cut off. Retryable. It is not a
 * DomainError and never a port's error, so no caller reads it as a vendor's answer; clients get a 503 (http.ts). The cause
 * stays off the problem body.
 */
export class DatabaseUnavailableError extends Error {
  readonly code = 'DATABASE_UNAVAILABLE';
  constructor(cause: unknown) {
    super('The service is busy right now. Please try again.', { cause });
    this.name = 'DatabaseUnavailableError';
  }
}

/** Postgres error shape we care about (both node-postgres and PGlite expose these). */
export interface PgError extends Error {
  code?: string;
  constraint?: string;
  detail?: string;
}

export const PG = {
  UNIQUE_VIOLATION: '23505',
  INSUFFICIENT_PRIVILEGE: '42501',
  RAISE_EXCEPTION: 'P0001',
  SERIALIZATION_FAILURE: '40001',
  /** A statement cut off, by its timeout among others. */
  QUERY_CANCELED: '57014',
} as const;

export const isPgError = (e: unknown, code?: string): e is PgError =>
  typeof e === 'object' && e !== null && 'code' in e && (code === undefined || (e as PgError).code === code);
