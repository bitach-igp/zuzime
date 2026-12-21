// The balance proof as a one-off command (T-1727), for the restore drill (RUN-08, "Ledger first") and any read of a
// copy of the ledger:
//   node --experimental-strip-types --disable-warning=ExperimentalWarning src/ledger/balance-proof-cli.ts
// Reads DATABASE_URL (PGPASSWORD when the URL carries no password) and nothing else. It runs the same three queries as the
// nightly job (`readBalanceProof`) inside one READ ONLY, REPEATABLE READ transaction and refuses to run if Postgres does not
// report that transaction as read only. It never opens an ops case and never writes. It prints names, booleans and counts
// only: no account id, no journal id, no amount. Exit 0 only when the proof passed; 1 for a failed proof or any error.
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Database, SqlClient } from '@zuz/api/db';
import { createPgDatabase } from '@zuz/api/pg';
import { type ProofFacts, readBalanceProof } from './balance-proof.ts';

/** The transaction could not be made read only, so nothing ran. */
export class ReadOnlyRefused extends Error {
  constructor() {
    super('the transaction is not read only');
    this.name = 'ReadOnlyRefused';
  }
}

/** Runs `fn` in a read only snapshot; throws `ReadOnlyRefused` before `fn` if the session does not say it is read only. */
export async function inReadOnlyTransaction<T>(db: Database, fn: (tx: SqlClient) => Promise<T>): Promise<T> {
  return db.transaction(async (tx) => {
    // The first statement of the transaction: the mode cannot be changed after a query has run.
    await tx.query('set transaction isolation level repeatable read, read only');
    const r = await tx.query<{ transaction_read_only: string }>(`select current_setting('transaction_read_only') as transaction_read_only`);
    if (r.rows[0]?.transaction_read_only !== 'on') throw new ReadOnlyRefused();
    return fn(tx);
  });
}

/** The printed lines: a verdict, then counts. A break is a number here, never an account or a journal. */
export function formatProof(f: ProofFacts): string[] {
  const systemTotalBreaks = [...f.systemTotals.values()].filter((t) => t !== 0n).length;
  return [
    f.ok ? 'balance proof: passed' : 'balance proof: FAILED',
    `accounts checked: ${f.accountsChecked}`,
    `postings: ${f.postings}`,
    `currencies: ${f.systemTotals.size}`,
    `drift breaks: ${f.breaks.length}`,
    `unbalanced journals: ${f.unbalancedJournals.length}`,
    `system total breaks: ${systemTotalBreaks}`,
    ...(f.postings === 0 ? ['vacuous: ledger has no postings'] : []),
  ];
}

export interface MainDeps {
  /** Opens the database; a test injects one so nothing connects. */
  connect?: (url: string) => Database & { close(): Promise<void> };
  out?: (line: string) => void;
}

/** An error says its class and its code (a SQLSTATE or ECONNREFUSED), never its text: a driver message can quote the URL. */
function describeFailure(e: unknown): string {
  if (e instanceof ReadOnlyRefused) return e.name;
  const code = typeof e === 'object' && e !== null ? (e as { code?: unknown }).code : undefined;
  return `${e instanceof Error ? e.name : 'Error'}${typeof code === 'string' && /^[A-Z0-9_]{1,40}$/.test(code) ? ` ${code}` : ''}`;
}

/** Returns the exit code. */
export async function main(env: Record<string, string | undefined>, deps: MainDeps = {}): Promise<number> {
  const out = deps.out ?? console.log;
  const url = env['DATABASE_URL'];
  if (!url) {
    out('balance proof: error: DATABASE_URL is not set');
    return 1;
  }
  let db: (Database & { close(): Promise<void> }) | undefined;
  try {
    // Inside the try: opening the pool can throw at once (a malformed URL), and its text can quote the URL.
    // 5 minutes: a restored ledger can be larger than the 30 s the services allow a query.
    db = (deps.connect ?? ((u: string) => createPgDatabase(u, { max: 1, statementTimeoutMs: 300_000 })))(url);
    const facts = await inReadOnlyTransaction(db, readBalanceProof);
    for (const line of formatProof(facts)) out(line);
    return facts.ok ? 0 : 1;
  } catch (e) {
    out(`balance proof: error: ${describeFailure(e)}`);
    return 1;
  } finally {
    await db?.close().catch(() => undefined);
  }
}

/** True when this file is the process entry point (a symlinked path counts); the strip-only load test imports it and must not run it. */
function isEntryPoint(argv1: string | undefined, moduleUrl: string): boolean {
  if (!argv1) return false;
  try {
    return realpathSync(argv1) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return true;
  }
}

if (isEntryPoint(process.argv[1], import.meta.url)) {
  process.exitCode = await main(process.env);
}
