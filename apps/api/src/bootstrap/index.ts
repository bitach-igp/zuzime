// One-off production bootstrap (T-0046):
//   node --experimental-strip-types apps/api/src/bootstrap/index.ts --admin-email <addr> [--admin-email <addr> ...]
//   pnpm --filter @zuz/api bootstrap --admin-email <addr>
// Reads APP_ENV, DATABASE_URL (PGPASSWORD when the URL carries no password), PII_DATA_KEY and PII_INDEX_KEY like the API and crashes
// when one is missing. Prints what it created and what already existed, one JSON line per fact; never a secret, never an unmasked
// address, and never an argument's value (a stray address on the command line must not reach the log). The one exception is the
// founding window (T-1486): each `founding_invite` line carries a single-use 24-hour code, the only place a code is ever written.
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import { Secret } from '@zuz/domain';
import { createPiiCipher, type PiiCipher } from '../crypto/pii.ts';
import { assertBootstrapEnv, BootstrapError, normaliseAdminEmails, run } from './bootstrap.ts';

export function parseArgs(argv: readonly string[]): { adminEmails: string[] } {
  const given: string[] = [];
  // pnpm 10 forwards the `--` that separates its own flags from the script's; node never sees one otherwise.
  const args = argv[0] === '--' ? argv.slice(1) : argv;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const flag = a === '--admin-email' || a.startsWith('--admin-email=');
    if (!flag) throw new BootstrapError(`unknown argument ${i + 1}${a.startsWith('--') ? ` (${a.split('=')[0]})` : ''}`);
    const value = a === '--admin-email' ? args[++i] : a.slice('--admin-email='.length);
    if (!value) throw new BootstrapError('--admin-email needs an address');
    given.push(value);
  }
  return { adminEmails: normaliseAdminEmails(given) };
}

/** The API's two PII keys, from the environment; a missing or unusable one names the variable and never a value. */
export function piiCipherFrom(env: Record<string, string | undefined>): PiiCipher {
  for (const name of ['PII_DATA_KEY', 'PII_INDEX_KEY'] as const) if (!env[name]) throw new BootstrapError(`${name} is required`);
  try {
    return createPiiCipher({ dataKey: new Secret(env['PII_DATA_KEY']!), indexKey: new Secret(env['PII_INDEX_KEY']!) });
  } catch {
    throw new BootstrapError('PII_DATA_KEY and PII_INDEX_KEY must be distinct 32-byte base64 keys');
  }
}

export interface MainDeps {
  /** Opens the database; injected so a test can prove nothing is opened for a refused run. */
  connect?: (url: string) => PgDatabase;
  out?: (line: string) => void;
  now?: () => Date;
}

export async function main(argv: readonly string[], env: Record<string, string | undefined>, deps: MainDeps = {}): Promise<void> {
  const out = deps.out ?? console.log;
  const connect = deps.connect ?? ((url: string) => createPgDatabase(url, { max: 2 }));
  assertBootstrapEnv(env['APP_ENV']); // before the arguments are read and before any connection opens
  const args = parseArgs(argv);
  const url = env['DATABASE_URL'];
  if (!url) throw new BootstrapError('DATABASE_URL is required');
  const cipher = piiCipherFrom(env);
  const db = connect(url);
  try {
    const report = await run(db, { appEnv: env['APP_ENV'], adminEmails: args.adminEmails, cipher, ...(deps.now ? { now: deps.now() } : {}) });
    for (const what of report.created) out(JSON.stringify({ service: 'bootstrap', event: 'created', what }));
    for (const what of report.existing) out(JSON.stringify({ service: 'bootstrap', event: 'existing', what }));
    for (const note of report.notes) out(JSON.stringify({ service: 'bootstrap', event: 'note', note }));
    // The one line a code is written to (ADR-020 section 6): masked address, code, expiry.
    for (const f of report.founding) out(JSON.stringify({ service: 'bootstrap', event: 'founding_invite', email: f.email, code: f.code, expiresAt: f.expiresAt }));
    out(JSON.stringify({ service: 'bootstrap', event: 'done', created: report.created.length, existing: report.existing.length }));
  } finally {
    await db.close();
  }
}

/** What a failure may say: our own messages are safe by construction; anything else is its class and its code (a SQLSTATE or ECONNREFUSED), never its text (a driver error can quote a URL). */
export function describeFailure(e: unknown): { error: string; code?: string; message?: string } {
  if (e instanceof BootstrapError) return { error: e.name, message: e.message };
  const code = typeof e === 'object' && e !== null ? (e as { code?: unknown }).code : undefined;
  return { error: e instanceof Error ? e.name : 'Error', ...(typeof code === 'string' && /^[A-Z0-9_]{1,40}$/.test(code) ? { code } : {}) };
}

/** True when this file is the process entry point; a symlinked path counts, and when it cannot be decided the answer is yes. */
export function isEntryPoint(argv1: string | undefined, moduleUrl: string): boolean {
  if (!argv1) return false;
  try {
    return realpathSync(argv1) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return true;
  }
}

// Run only as the entry point: the strip-only load test imports every module and must not start a bootstrap.
if (isEntryPoint(process.argv[1], import.meta.url)) {
  main(process.argv.slice(2), process.env).catch((e: unknown) => {
    console.error(JSON.stringify({ service: 'bootstrap', event: 'failed', ...describeFailure(e) }));
    process.exitCode = 1;
  });
}
