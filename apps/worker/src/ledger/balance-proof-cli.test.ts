// T-1727: the balance proof as a one-off, read-only command. Real schema (PGlite), so the read-only
// transaction, the triggers and the ops.case table are the real ones.
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { uuidv7 } from '@zuz/domain';
import type { Database, SqlClient } from '@zuz/api/db';
import { AccountService } from '@zuz/api/ledger/accounts';
import { PostgresLedger } from '@zuz/api/ledger/post';
import { createMigratedPGlite, createTestDatabase, type TestDatabase } from '@zuz/api/test-db';
import { BalanceProof, readBalanceProof, rebuildBalanceCache } from './balance-proof.ts';
import { formatProof, inReadOnlyTransaction, main, ReadOnlyRefused } from './balance-proof-cli.ts';

let db: TestDatabase;
let ledger: PostgresLedger;
let accounts: AccountService;

beforeEach(async () => {
  db = await createTestDatabase();
  ledger = new PostgresLedger(db);
  accounts = new AccountService(db, ledger);
}, 60_000);
afterEach(async () => db.close());

async function seed() {
  const party = uuidv7();
  await accounts.provisionMember(party);
  const wallet = await accounts.memberAccount(party, 'wallet', 'USD');
  const partner = await accounts.systemAccount('partner_settlement', 'USD');
  await ledger.post({ idempotencyKey: `l:${party}`, kind: 'load', postings: [{ accountId: partner, currency: 'USD', amountMinor: 5_000n }, { accountId: wallet, currency: 'USD', amountMinor: -5_000n }] });
  return { party, wallet, partner };
}

/** A one-off run as the process would make it: the URL is set, the pool is the test database, close is a no-op. */
async function run(env: Record<string, string | undefined> = { DATABASE_URL: 'postgres://proof.invalid/db' }) {
  const lines: string[] = [];
  const code = await main(env, { out: (l) => lines.push(l), connect: () => ({ query: db.query, transaction: db.transaction, close: async () => undefined }) });
  return { code, lines, text: lines.join('\n') };
}

const ALLOWED = /^(balance proof: (passed|FAILED)|accounts checked: \d+|postings: \d+|currencies: \d+|drift breaks: \d+|unbalanced journals: \d+|system total breaks: \d+|vacuous: ledger has no postings)$/;
const caseCount = async () => (await db.query<{ n: number }>('select count(*)::int as n from ops.case')).rows[0]!.n;

async function unbalancedJournal(): Promise<string> {
  const stray = uuidv7();
  const partner = await accounts.systemAccount('partner_settlement', 'USD');
  await db.query(`alter table ledger.posting disable trigger posting_balanced`);
  await db.query(`insert into ledger.journal (id, idempotency_key, kind, effective_at) values ($1, 'stray', 'x', now())`, [stray]);
  await db.query(`insert into ledger.posting (journal_id, account_id, currency, amount_minor) values ($1, $2, 'USD', 7)`, [stray, partner]);
  await db.query(`alter table ledger.posting enable trigger posting_balanced`);
  await rebuildBalanceCache(db);
  return stray;
}

describe('balance proof command (T-1727)', () => {
  it('an empty ledger passes and says plainly that the check is vacuous', async () => {
    const r = await run();
    expect(r.code).toBe(0);
    expect(r.lines[0]).toBe('balance proof: passed');
    expect(r.lines).toContain('accounts checked: 0');
    expect(r.lines).toContain('postings: 0');
    expect(r.lines).toContain('currencies: 0');
    expect(r.lines).toContain('drift breaks: 0');
    expect(r.lines).toContain('unbalanced journals: 0');
    expect(r.lines).toContain('vacuous: ledger has no postings');
  });

  it('a seeded balanced ledger passes with the counts of the ledger and no vacuous line', async () => {
    await seed();
    const accountRows = (await db.query<{ n: number }>('select count(*)::int as n from ops.account_balance')).rows[0]!.n;
    const r = await run();
    expect(r.code).toBe(0);
    expect(r.lines[0]).toBe('balance proof: passed');
    expect(accountRows).toBeGreaterThanOrEqual(2);
    expect(r.lines).toContain(`accounts checked: ${accountRows}`);
    expect(r.lines).toContain('postings: 2');
    expect(r.lines).toContain('currencies: 1');
    expect(r.lines).toContain('drift breaks: 0');
    expect(r.lines).toContain('unbalanced journals: 0');
    expect(r.text).not.toMatch(/vacuous/);
  });

  it('a drifted cache fails with the number of breaks and prints no account id and no amount', async () => {
    const { wallet, partner, party } = await seed();
    await db.query('update ops.account_balance set balance_minor = balance_minor + 1 where account_id = $1', [wallet]);
    const r = await run();
    expect(r.code).toBe(1);
    expect(r.lines[0]).toBe('balance proof: FAILED');
    expect(r.lines).toContain('drift breaks: 1');
    expect(r.lines).toContain('unbalanced journals: 0');
    for (const secret of [wallet, partner, party, '4999', '5000']) expect(r.text).not.toContain(secret);
    for (const l of r.lines) expect(l).toMatch(ALLOWED);
  });

  it('an unbalanced journal fails, and the system total break is counted, with no journal id printed', async () => {
    await seed();
    const stray = await unbalancedJournal();
    const r = await run();
    expect(r.code).toBe(1);
    expect(r.lines[0]).toBe('balance proof: FAILED');
    expect(r.lines).toContain('unbalanced journals: 1');
    expect(r.lines).toContain('system total breaks: 1');
    expect(r.text).not.toContain(stray);
    for (const l of r.lines) expect(l).toMatch(ALLOWED);
  });

  it('writes nothing: a drifted and an unbalanced ledger open no ops case, where the nightly job opens them', async () => {
    const { wallet } = await seed();
    await db.query('update ops.account_balance set balance_minor = balance_minor + 1 where account_id = $1', [wallet]);
    await unbalancedJournal(); // rebuilds the cache, so put the drift back
    await db.query('update ops.account_balance set balance_minor = balance_minor + 1 where account_id = $1', [wallet]);
    const before = await caseCount();
    const r = await run();
    expect(r.code).toBe(1);
    expect(r.lines).toContain('drift breaks: 1');
    expect(await caseCount()).toBe(before);
    // The same facts through the nightly job do open cases: the count above is not zero for want of breaks.
    await new BalanceProof(db).run(new Date('2026-12-21T03:00:00Z'));
    expect(await caseCount()).toBeGreaterThan(before);
  });

  it('the transaction is read only: an insert in it is refused by Postgres (25006) and leaves no row', async () => {
    const before = await caseCount();
    await expect(
      inReadOnlyTransaction(db, (tx) => tx.query(`insert into ops.case (id, kind, dedupe_key, severity, status, payload, opened_at) values ($1, 'x', 'x', 'high', 'open', '{}', now())`, [uuidv7()])),
    ).rejects.toMatchObject({ code: '25006' });
    expect(await caseCount()).toBe(before);
  });

  it('refuses to run when the transaction is not read only, and never reaches the proof', async () => {
    let reached = false;
    const notReadOnly: Database = {
      query: db.query,
      transaction: (fn) => fn({ query: async () => ({ rows: [{ transaction_read_only: 'off' }] as never[], rowCount: 1 }) } as SqlClient),
    };
    await expect(inReadOnlyTransaction(notReadOnly, async () => { reached = true; })).rejects.toBeInstanceOf(ReadOnlyRefused);
    expect(reached).toBe(false);
    const lines: string[] = [];
    const code = await main({ DATABASE_URL: 'postgres://proof.invalid/db' }, { out: (l) => lines.push(l), connect: () => ({ ...notReadOnly, close: async () => undefined }) });
    expect(code).toBe(1);
    expect(lines).toEqual(['balance proof: error: ReadOnlyRefused']);
  });

  it('a missing DATABASE_URL and a failing connection exit 1 and print the error class only', async () => {
    const missing = await run({});
    expect(missing.code).toBe(1);
    expect(missing.lines).toEqual(['balance proof: error: DATABASE_URL is not set']);
    const lines: string[] = [];
    const code = await main({ DATABASE_URL: 'postgres://user:hunter2@secret-host.invalid/db' }, {
      out: (l) => lines.push(l),
      connect: () => ({ query: db.query, transaction: () => Promise.reject(Object.assign(new Error('connect ECONNREFUSED secret-host.invalid hunter2'), { code: 'ECONNREFUSED' })), close: async () => undefined }),
    });
    expect(code).toBe(1);
    expect(lines).toEqual(['balance proof: error: Error ECONNREFUSED']);
  });

  it('a connect that throws at once (a malformed URL) is reported by class only, never the text that quotes the URL', async () => {
    const lines: string[] = [];
    const code = await main({ DATABASE_URL: 'postgres://user:hunter2@secret-host.invalid/db' }, {
      out: (l) => lines.push(l),
      connect: () => {
        throw new Error('Invalid URL: postgres://user:hunter2@secret-host.invalid/db');
      },
    });
    expect(code).toBe(1);
    expect(lines).toEqual(['balance proof: error: Error']);
    for (const l of lines) expect(l).not.toMatch(/hunter2|secret-host/);
  });

  it('the command file never opens a case and does not use the nightly class', () => {
    const src = readFileSync(new URL('./balance-proof-cli.ts', import.meta.url), 'utf8');
    expect(src).not.toMatch(/openCase|ops\/cases|new BalanceProof|ops\.case/);
  });

  it('formats from facts alone: names, booleans and counts', () => {
    const lines = formatProof({ ok: true, accountsChecked: 3, postings: 0, breaks: [], systemTotals: new Map(), unbalancedJournals: [] });
    expect(lines).toEqual(['balance proof: passed', 'accounts checked: 3', 'postings: 0', 'currencies: 0', 'drift breaks: 0', 'unbalanced journals: 0', 'system total breaks: 0', 'vacuous: ledger has no postings']);
  });
});

describe('shared queries (T-1727)', () => {
  it('the nightly job and the command read the same facts from one function', async () => {
    const { wallet } = await seed();
    await db.query('update ops.account_balance set balance_minor = balance_minor + 1 where account_id = $1', [wallet]);
    const facts = await readBalanceProof(db);
    const report = await new BalanceProof(db).run(new Date('2026-12-21T03:00:00Z'));
    expect(report.ok).toBe(facts.ok);
    expect(report.accountsChecked).toBe(facts.accountsChecked);
    expect(report.breaks).toEqual(facts.breaks);
    expect(report.systemTotals).toEqual(facts.systemTotals);
    expect(report.unbalancedJournals).toEqual(facts.unbalancedJournals);
    expect(facts.postings).toBe(2);
  });
});

// The file as the image runs it: node with type stripping, the real node-postgres binding, a real socket, a real exit code.
describe('the command as a process (T-1727)', () => {
  let lite: PGlite;
  let server: PGLiteSocketServer;
  beforeAll(async () => {
    lite = await createMigratedPGlite();
    server = new PGLiteSocketServer({ db: lite, host: '127.0.0.1', port: 0, maxConnections: 4 });
    await server.start();
  }, 60_000);
  afterAll(async () => {
    await server.stop();
    await lite.close();
  });

  const exec = promisify(execFile);
  const spawnProof = async (env: Record<string, string>) => {
    const file = fileURLToPath(new URL('./balance-proof-cli.ts', import.meta.url));
    try {
      const r = await exec(process.execPath, ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', file], { env, encoding: 'utf8' });
      return { code: 0, stdout: r.stdout, stderr: r.stderr };
    } catch (e) {
      const x = e as { code?: number; stdout?: string; stderr?: string };
      return { code: x.code ?? -1, stdout: x.stdout ?? '', stderr: x.stderr ?? '' };
    }
  };

  it('exits 0 on an empty ledger (vacuous), then 1 once a cached balance has no postings behind it, and never writes', async () => {
    const env = { DATABASE_URL: `postgres://postgres@${server.getServerConn()}/postgres?sslmode=disable` };
    const empty = await spawnProof(env);
    expect(empty.code).toBe(0);
    expect(empty.stdout.split('\n')).toContain('balance proof: passed');
    expect(empty.stdout).toContain('vacuous: ledger has no postings');

    const account = uuidv7();
    await lite.query(`insert into ledger.account (id, type, currency, normal_side) values ($1, 'fee_income', 'USD', 'C')`, [account]);
    await lite.query(`insert into ops.account_balance (account_id, balance_minor, last_posting_id, version) values ($1, 5, 0, 1)`, [account]);
    const cases = async () => (await lite.query<{ n: number }>('select count(*)::int as n from ops.case')).rows[0]!.n;
    const before = await cases();
    const drifted = await spawnProof(env);
    expect(drifted.code).toBe(1);
    expect(drifted.stdout.split('\n')).toContain('balance proof: FAILED');
    expect(drifted.stdout).toContain('drift breaks: 1');
    expect(drifted.stdout).not.toContain(account);
    expect(await cases()).toBe(before);
  }, 60_000);

  it('exits 1 without DATABASE_URL', async () => {
    const r = await spawnProof({});
    expect(r.code).toBe(1);
    expect(r.stdout.trim()).toBe('balance proof: error: DATABASE_URL is not set');
  });
});
