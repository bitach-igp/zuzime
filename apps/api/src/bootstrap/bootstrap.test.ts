import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Secret, uuidv7 } from '@zuz/domain';
import { AuthSimulator, SimPasskeyDevice, fixedClock } from '@zuz/ports';
import { AuditService } from '../audit/service.ts';
import { PostgresIdentityRepository } from '../auth/pg-repository.ts';
import { CeremonyRateLimiter } from '../auth/rate-limit.ts';
import { StaffAuthService } from '../admin/staff-auth.ts';
import { inviteHash } from '../admin/staff-invites.ts';
import { StaffRepository } from '../admin/staff-repository.ts';
import { sha256Url } from '../crypto/hash.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import type { Database } from '../db.ts';
import { SYSTEM_OWNER } from '../ledger/accounts.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { BOOTSTRAP_SYSTEM_ACCOUNTS, BootstrapError, issueFoundingInvites, maskEmail, run } from './bootstrap.ts';
import type { PgDatabase } from '../pg.ts';
import { describeFailure, isEntryPoint, main, parseArgs } from './index.ts';

const KEYS = { PII_DATA_KEY: randomBytes(32).toString('base64'), PII_INDEX_KEY: randomBytes(32).toString('base64') };
const cipher = createPiiCipher({ dataKey: new Secret(KEYS.PII_DATA_KEY), indexKey: new Secret(KEYS.PII_INDEX_KEY) });
let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
});
afterAll(async () => db.close());

const count = async (sql: string): Promise<number> => Number((await db.query<{ n: string }>(`select count(*)::text as n from (${sql}) t`)).rows[0]!.n);
const snapshot = async () => ({
  accounts: await count('select 1 from ledger.account'),
  approvals: await count('select 1 from ops.approval_request'),
  staff: await count('select 1 from org.staff'),
  legal: await count('select 1 from legal.document_version'),
  plans: await count('select 1 from billing.plan'),
  journals: await count('select 1 from ledger.journal'),
});

describe('production bootstrap (T-0046)', () => {
  it('creates the system accounts once; a second run creates nothing', async () => {
    const first = await run(db, { appEnv: 'prod' });
    expect(first.created).toHaveLength(BOOTSTRAP_SYSTEM_ACCOUNTS.length * 2);
    expect(first.existing).toEqual([]);
    const after = await snapshot();
    const second = await run(db, { appEnv: 'prod' });
    expect(second.created).toEqual([]);
    expect(second.existing).toHaveLength(first.created.length);
    expect(await snapshot()).toEqual(after);
  });

  it('creates fx_position and fee_income in USD and ILS, and every kind the code reads, owned by the system', async () => {
    const rows = await db.query<{ type: string; currency: string; normal_side: string; owner_party_id: string }>('select type, currency, normal_side, owner_party_id from ledger.account');
    const have = new Set(rows.rows.map((r) => `${r.type}:${r.currency}`));
    for (const type of ['fx_position', 'fee_income', 'partner_settlement', 'addon_payable']) for (const c of ['USD', 'ILS']) expect(have.has(`${type}:${c}`), `${type} ${c}`).toBe(true);
    expect(rows.rows.every((r) => r.owner_party_id === SYSTEM_OWNER)).toBe(true);
    expect(rows.rows.find((r) => r.type === 'addon_payable')!.normal_side).toBe('C');
    expect(rows.rows.find((r) => r.type === 'fee_income')!.normal_side).toBe('D');
  });

  it('covers every system account kind the source asks for', () => {
    const src = new URL('../', import.meta.url);
    const kinds = new Set<string>();
    for (const f of readdirSync(src, { recursive: true, encoding: 'utf8' })) {
      if (!f.endsWith('.ts') || f.endsWith('.test.ts') || f.startsWith('bootstrap')) continue;
      for (const m of readFileSync(new URL(f, src), 'utf8').matchAll(/(?:findSystemAccount|systemAccount)\(\s*'([a-z_]+)'/g)) kinds.add(m[1]!);
    }
    expect([...kinds].sort()).toEqual([...BOOTSTRAP_SYSTEM_ACCOUNTS].sort());
  });

  it('creates no approval, no legal document and no plan; staff come only from the founding window', async () => {
    const s = await snapshot();
    expect(s).toMatchObject({ approvals: 0, staff: 0, legal: 0, plans: 0, journals: 0 });
    const report = await run(db, { appEnv: 'staging' });
    expect(report.founding).toEqual([]);
    expect(await snapshot()).toEqual(s);
  });

  it.each(['development', 'test', 'preview', 'production', '', undefined])('refuses APP_ENV=%s before touching the database', async (appEnv) => {
    const before = await snapshot();
    await expect(run(db, { appEnv })).rejects.toThrow(BootstrapError);
    expect(await snapshot()).toEqual(before);
  });

  it('refuses an address that is not one, and masks the ones it prints', async () => {
    await expect(run(db, { appEnv: 'prod', adminEmails: ['not-an-address'], cipher })).rejects.toThrow(/not an e-mail/);
    expect(maskEmail('zvi@zuz.co.il')).toBe('z***@z***.il');
  });

  it('inserts under club_app, the role the api task definition runs as', async () => {
    const fresh = await createTestDatabase();
    try {
      const asApp = await fresh.asRole('club_app', async (q) => run({ query: q.query, transaction: async (fn) => { await q.query('begin'); try { const out = await fn(q); await q.query('commit'); return out; } catch (e) { await q.query('rollback'); throw e; } } }, { appEnv: 'prod' }));
      expect(asApp.created).toHaveLength(BOOTSTRAP_SYSTEM_ACCOUNTS.length * 2);
    } finally {
      await fresh.close();
    }
  }, 60_000);
});

describe('command line', () => {
  it('requires --admin-email and has no default', () => {
    expect(() => parseArgs([])).toThrow(/--admin-email/);
    expect(() => parseArgs(['--admin-email'])).toThrow(/--admin-email/);
    expect(parseArgs(['--admin-email', 'a@b.co'])).toEqual({ adminEmails: ['a@b.co'] });
    expect(parseArgs(['--admin-email=a@b.co', '--admin-email', 'C@d.co'])).toEqual({ adminEmails: ['a@b.co', 'c@d.co'] });
  });

  it('accepts the literal -- that pnpm forwards', () => {
    expect(parseArgs(['--', '--admin-email', 'a@b.co'])).toEqual({ adminEmails: ['a@b.co'] });
    expect(() => parseArgs(['--'])).toThrow(/--admin-email/);
  });

  it('never echoes an argument value: a stray address, an unknown flag value, a repeated flag', () => {
    const msg = (argv: string[]): string => {
      try {
        parseArgs(argv);
      } catch (e) {
        return (e as Error).message;
      }
      return '';
    };
    expect(msg(['stray.person@example.org'])).toBe('unknown argument 1');
    expect(msg(['--admin-email', 'a@b.co', 'other.person@example.org'])).toBe('unknown argument 3');
    expect(msg(['--x=secret.person@example.org'])).toBe('unknown argument 1 (--x)');
    const four = msg(['--admin-email', 'a.person@example.org', '--admin-email', 'b.person@example.org', '--admin-email', 'c.person@example.org', '--admin-email', 'd.person@example.org']);
    expect(four).toMatch(/at most 3/);
    expect(four).not.toContain('person');
    const dup = msg(['--admin-email', 'first.person@example.org', '--admin-email=FIRST.person@example.org']);
    expect(dup).toMatch(/twice/);
    expect(dup).not.toContain('person');
    expect(msg(['--admin-email', 'not-an-address'])).not.toContain('not-an-address');
  });

  it('describes a driver failure by class and code only', () => {
    const e = Object.assign(new Error('connect ECONNREFUSED postgres://u:hunter2@10.0.0.1/db'), { code: 'ECONNREFUSED' });
    expect(describeFailure(e)).toEqual({ error: 'Error', code: 'ECONNREFUSED' });
    expect(describeFailure(Object.assign(new Error('password hunter2'), { code: '28P01' }))).toEqual({ error: 'Error', code: '28P01' });
    expect(describeFailure(Object.assign(new Error('x'), { code: 'has spaces and hunter2' }))).toEqual({ error: 'Error' });
    expect(JSON.stringify(describeFailure(e))).not.toMatch(/hunter2|10\.0\.0\.1/);
    expect(describeFailure(new BootstrapError('refused: x'))).toEqual({ error: 'BootstrapError', message: 'refused: x' });
  });

  it('refuses before any connection opens: a refused environment, a bad argument and a missing URL never call connect', async () => {
    let opened = 0;
    const deps = { connect: () => { opened++; throw new Error('must not open'); }, out: () => undefined };
    await expect(main(['--admin-email', 'a@b.co'], { APP_ENV: 'development', DATABASE_URL: 'postgres://u:secret@h/db', ...KEYS }, deps)).rejects.toThrow(/APP_ENV/);
    await expect(main(['stray@example.org'], { APP_ENV: 'prod', DATABASE_URL: 'postgres://u:secret@h/db', ...KEYS }, deps)).rejects.toThrow(/unknown argument/);
    await expect(main(['--admin-email', 'a@b.co'], { APP_ENV: 'prod', ...KEYS }, deps)).rejects.toThrow(/DATABASE_URL/);
    expect(opened).toBe(0);
  });

  it('opens the database for a permitted run and closes it', async () => {
    const lines: string[] = [];
    let closed = false;
    const fake: PgDatabase = { query: db.query, transaction: db.transaction, close: async () => { closed = true; } };
    await main(['--', '--admin-email', 'a.person@example.org'], { APP_ENV: 'staging', DATABASE_URL: 'postgres://u:secret@h/db', ...KEYS }, { connect: () => fake, out: (l) => lines.push(l) });
    expect(closed).toBe(true);
    expect(lines.at(-1)).toBe(JSON.stringify({ service: 'bootstrap', event: 'done', created: 0, existing: BOOTSTRAP_SYSTEM_ACCOUNTS.length * 2 }));
    expect(lines.join('\n')).not.toMatch(/a\.person|secret/);
    expect(lines.filter((l) => l.includes('founding_invite'))).toHaveLength(1);
  });

  it('decides the entry point by real path, and runs when it cannot decide', () => {
    const here = fileURLToPath(new URL('./index.ts', import.meta.url));
    const dir = mkdtempSync(join(tmpdir(), 'bootstrap-link-'));
    try {
      const link = join(dir, 'link.ts');
      symlinkSync(here, link);
      expect(isEntryPoint(link, import.meta.url.replace('bootstrap.test.ts', 'index.ts'))).toBe(true);
      expect(isEntryPoint(undefined, import.meta.url)).toBe(false);
      expect(isEntryPoint(join(dir, 'missing.ts'), import.meta.url)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('two racing runs report each account created exactly once', async () => {
    const fresh = await createTestDatabase();
    try {
      const [a, b] = await Promise.all([run(fresh, { appEnv: 'prod' }), run(fresh, { appEnv: 'prod' })]);
      expect(a.created.length + b.created.length).toBe(BOOTSTRAP_SYSTEM_ACCOUNTS.length * 2);
      expect(new Set([...a.created, ...b.created]).size).toBe(BOOTSTRAP_SYSTEM_ACCOUNTS.length * 2);
    } finally {
      await fresh.close();
    }
  }, 60_000);

  it('runs as a script under strip-types, exits 1 on a refused environment and prints no secret or address', () => {
    const r = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', fileURLToPath(new URL('./index.ts', import.meta.url)), '--admin-email', 'secret.person@example.org'], {
      encoding: 'utf8',
      env: { ...(process.env['PATH'] ? { PATH: process.env['PATH'] } : {}), ...KEYS, APP_ENV: 'development', DATABASE_URL: 'postgres://u:hunter2@localhost/db' },
    });
    expect(r.status).toBe(1);
    const line = JSON.parse(r.stderr.trim()) as { event: string; message: string };
    expect(line.event).toBe('failed');
    expect(r.stderr + r.stdout).not.toMatch(/hunter2|secret\.person/);
  });

  it('importing the module starts nothing', () => {
    const out = execFileSync(process.execPath, ['--experimental-strip-types', '--no-warnings', '--input-type=module', '-e', `await import(${JSON.stringify(new URL('./index.ts', import.meta.url).href)}); console.log('ok')`], { encoding: 'utf8' });
    expect(out.trim()).toBe('ok');
  });
});

// T-1486: the founding window. Each test gets its own database (staff-auth.pg.test.ts owns the shared Postgres's admin state; this is PGlite).
const START = '2026-12-14T09:00:00Z';
const NOW = new Date(START);
const CODE_SHAPE = /^[0-9A-HJKMNP-TV-Z]{5}(-[0-9A-HJKMNP-TV-Z]{5}){3}-[0-9A-HJKMNP-TV-Z]{6}$/;
const ENV = { APP_ENV: 'staging', DATABASE_URL: 'postgres://u:secret@h/db', ...KEYS };
const A = 'amir.cohen@example.org';
const B = 'bat.sheva@example.org';
const C = 'carmel.levi@example.org';

interface Line { service: string; event: string; email?: string; code?: string; expiresAt?: string; note?: string }
// T-1708: the hook below builds a real-schema database (PGlite plus every migration) before each test, which takes seconds, more on a slow runner,
// so it carries this explicit timeout instead of the package default. One constant so the value is stated in one place in this file.
const PG_BUILD_TIMEOUT_MS = 60_000;
describe('founding window (T-1486)', () => {
  let fdb: TestDatabase;
  let repo: StaffRepository;
  beforeEach(async () => {
    fdb = await createTestDatabase();
    repo = new StaffRepository(fdb, cipher);
  }, PG_BUILD_TIMEOUT_MS);
  afterEach(async () => fdb.close());

  const cnt = async (sql: string): Promise<number> => Number((await fdb.query<{ n: string }>(`select count(*)::text as n from (${sql}) t`)).rows[0]!.n);
  async function boot(argv: string[], env: Record<string, string | undefined> = ENV): Promise<string[]> {
    const lines: string[] = [];
    await main(argv, env, { connect: () => ({ query: fdb.query, transaction: fdb.transaction, close: async () => undefined }), out: (l) => lines.push(l), now: () => NOW });
    return lines;
  }
  const founding = (lines: string[]): Required<Pick<Line, 'email' | 'code' | 'expiresAt'>>[] =>
    lines.map((l) => JSON.parse(l) as Line).filter((l) => l.event === 'founding_invite') as Required<Pick<Line, 'email' | 'code' | 'expiresAt'>>[];
  const flags = (...emails: string[]): string[] => emails.flatMap((e) => ['--admin-email', e]);
  const clock = fixedClock(START);
  const svc = (): StaffAuthService =>
    new StaffAuthService({ repo, port: new AuthSimulator(clock), audit: new AuditService(fdb), clock, limiter: new CeremonyRateLimiter({ repo: new PostgresIdentityRepository(fdb, cipher), index: (v, c) => cipher.index(v, c), limitPerMinute: 1000, bucketContext: 'identity.auth_rate_bucket.staff' }) });
  const enrol = async (code: string): Promise<unknown> => {
    const s = svc();
    const { options } = await s.enrol({ code });
    return s.enrol({ code, response: await new SimPasskeyDevice().register(options!) });
  };
  async function seed(email: string, status: string, over: { admin?: boolean } = {}): Promise<string> {
    const id = await repo.createAccount({ displayName: 'Seed', email, status, createdVia: 'founding', now: NOW });
    if (over.admin !== false) await fdb.query(`insert into identity.staff_role (id, staff_id, role, granted_at) values ($1, $2, 'admin', $3)`, [uuidv7(), id, NOW]);
    return id;
  }

  it('(a) two addresses on an empty staff table: two invited admins, one founding invite each, and the codes enrol', async () => {
    const lines = await boot(flags(A, B));
    const issued = founding(lines);
    expect(issued).toHaveLength(2);
    const accounts = (await fdb.query<{ id: string; status: string; created_via: string; display_name: string }>(`select id, status, created_via, display_name from identity.staff_account order by display_name`)).rows;
    expect(accounts.map((x) => [x.status, x.created_via, x.display_name])).toEqual([['invited', 'founding', 'amir.cohen'], ['invited', 'founding', 'bat.sheva']]);
    for (const x of accounts) {
      const roles = (await fdb.query<{ role: string; approval_id: string | null }>(`select role, approval_id from identity.staff_role where staff_id = $1 and revoked_at is null`, [x.id])).rows;
      expect(roles).toEqual([{ role: 'admin', approval_id: null }]);
      expect(await cnt(`select 1 from identity.staff_invite where staff_id = '${x.id}' and kind = 'founding'`)).toBe(1);
    }
    const invites = (await fdb.query<{ issued_at: Date; expires_at: Date }>(`select issued_at, expires_at from identity.staff_invite`)).rows;
    for (const i of invites) expect(i.expires_at.getTime() - i.issued_at.getTime()).toBe(24 * 3_600_000);
    for (const i of issued) {
      expect(i.code).toMatch(CODE_SHAPE);
      expect(i.expiresAt).toBe('2026-12-15T09:00:00.000Z');
      expect(await enrol(i.code)).toMatchObject({ session: { roles: ['admin'] } });
    }
    expect(await cnt(`select 1 from identity.staff_account where status = 'active'`)).toBe(2);
  });

  it('(b) a re-run revokes the first codes and prints new ones; still two accounts', async () => {
    const first = founding(await boot(flags(A, B)));
    const second = founding(await boot(flags(A, B)));
    expect(await cnt('select 1 from identity.staff_account')).toBe(2);
    expect(await cnt(`select 1 from identity.staff_invite where revoked_at is not null`)).toBe(2);
    for (const f of first) await expect(enrol(f.code)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    expect(new Set([...first, ...second].map((x) => x.code)).size).toBe(4);
    await expect(enrol(second[0]!.code)).resolves.toBeDefined();
  });

  it('(c) two active admins: nothing issued, the closed-window note, ledger accounts still reported', async () => {
    await seed('one@example.org', 'active');
    await seed('two@example.org', 'active');
    const lines = await boot(flags(A, B));
    const parsed = lines.map((l) => JSON.parse(l) as Line);
    expect(parsed.some((l) => l.event === 'founding_invite')).toBe(false);
    expect(parsed.some((l) => l.note === 'founding window closed: add staff in the admin console')).toBe(true);
    expect(await cnt('select 1 from identity.staff_account')).toBe(2);
    expect(await cnt('select 1 from identity.staff_invite')).toBe(0);
    expect(await cnt('select 1 from audit.entry')).toBe(0);
    expect(parsed.filter((l) => l.event === 'created')).toHaveLength(BOOTSTRAP_SYSTEM_ACCOUNTS.length * 2);
  });

  it('(d) one active admin: the second address gets an invite, the active one is noted and gets none', async () => {
    const active = await seed(A, 'active');
    const lines = await boot(flags(A, B));
    expect(founding(lines)).toHaveLength(1);
    expect(lines.map((l) => JSON.parse(l) as Line).some((l) => l.note?.includes('already active') && l.note.includes(maskEmail(A)))).toBe(true);
    expect(await cnt(`select 1 from identity.staff_invite where staff_id = '${active}'`)).toBe(0);
    expect(await cnt(`select 1 from identity.staff_invite`)).toBe(1);
  });

  it('(e) four addresses, a case-insensitive duplicate and a malformed address are refused before any connection, quoting none', async () => {
    let opened = 0;
    const deps = { connect: () => { opened++; throw new Error('must not open'); }, out: () => undefined };
    const four = [A, B, C, 'dana.mizrahi@example.org'];
    for (const argv of [flags(...four), flags(A, A.toUpperCase()), flags(A, 'not-an-address'), flags('Bad Person@x.org')]) {
      const err = await main(argv, ENV, deps).then(() => undefined, (e: unknown) => e);
      expect(err).toBeInstanceOf(BootstrapError);
      expect((err as Error).message).not.toMatch(/amir|bat\.sheva|carmel|dana|not-an-address|Bad Person|example\.org/i);
    }
    expect(opened).toBe(0);
    await expect(issueFoundingInvites(fdb, cipher, four, NOW)).rejects.toBeInstanceOf(BootstrapError);
    expect(await cnt('select 1 from identity.staff_account')).toBe(0);
  });

  it('(f) no printed line but the founding_invite lines holds a code, and no line holds an unmasked address', async () => {
    const lines = await boot(flags(A, B));
    const issued = founding(lines);
    const codes = issued.map((i) => i.code);
    expect(lines.length).toBeGreaterThan(4);
    for (const l of lines) {
      for (const email of [A, B]) expect(l.toLowerCase()).not.toContain(email.split('@')[0]);
      const o = JSON.parse(l) as Line;
      if (o.event === 'founding_invite') {
        expect(Object.keys(o).sort()).toEqual(['code', 'email', 'event', 'expiresAt', 'service']);
        expect([maskEmail(A), maskEmail(B)]).toContain(o.email);
      } else {
        for (const c of codes) expect(l).not.toContain(c);
        expect(l).not.toMatch(/[0-9A-Z]{5}-[0-9A-Z]{5}-[0-9A-Z]{5}/);
      }
    }
  });

  it('(g) the database stores only the hash of each code', async () => {
    const issued = founding(await boot(flags(A, B)));
    const rows = (await fdb.query<{ code_hash: string }>(`select * from identity.staff_invite`)).rows;
    expect(rows.map((r) => r.code_hash).sort()).toEqual(issued.map((i) => sha256Url(i.code.replace(/-/g, ''))).sort());
    expect(rows.map((r) => r.code_hash).sort()).toEqual(issued.map((i) => inviteHash(i.code)).sort());
    const everything = JSON.stringify([rows, (await fdb.query(`select * from audit.entry`)).rows, (await fdb.query(`select * from identity.staff_account`)).rows]);
    for (const i of issued) expect(everything).not.toContain(i.code);
    expect(everything.toLowerCase()).not.toContain('amir.cohen@');
  });

  it('(h) a missing PII key is refused before connecting; so is a refused environment', async () => {
    let opened = 0;
    const deps = { connect: () => { opened++; throw new Error('must not open'); }, out: () => undefined };
    await expect(main(flags(A), { ...ENV, PII_INDEX_KEY: undefined }, deps)).rejects.toThrow(/PII_INDEX_KEY/);
    await expect(main(flags(A), { ...ENV, PII_DATA_KEY: undefined }, deps)).rejects.toThrow(/PII_DATA_KEY/);
    await expect(main(flags(A), { ...ENV, PII_DATA_KEY: KEYS.PII_INDEX_KEY }, deps)).rejects.toBeInstanceOf(BootstrapError);
    await expect(main(flags(A), { ...ENV, APP_ENV: 'development' }, deps)).rejects.toThrow(/APP_ENV/);
    expect(opened).toBe(0);
  });

  it('(i) the break-glass never reinstates a suspended person, nor touches an open invite or change; a fresh address gets a code', async () => {
    await seed('active.one@example.org', 'active');
    await seed(A, 'suspended');
    const pendingInvite = await seed(B, 'invited');
    await fdb.query(`insert into identity.staff_invite (id, staff_id, kind, code_hash, approval_id, issued_at, expires_at) values ($1, $2, 'invite', 'h-pending', $3, $4, $5)`, [uuidv7(), pendingInvite, uuidv7(), NOW, new Date(NOW.getTime() + 72 * 3_600_000)]);
    const lines = await boot(flags(A, B, C));
    const issued = founding(lines);
    expect(issued.map((i) => i.email)).toEqual([maskEmail(C)]);
    const notes = lines.map((l) => (JSON.parse(l) as Line).note ?? '');
    expect(notes.filter((n) => n.includes('refused: suspended or pending'))).toHaveLength(2);
    expect(await cnt(`select 1 from identity.staff_account where status = 'suspended'`)).toBe(1);
    expect(await cnt(`select 1 from identity.staff_invite where kind = 'founding'`)).toBe(1);

    const changing = await seed('dana.mizrahi@example.org', 'invited');
    await fdb.query(`insert into ops.approval_request (id, kind, subject, required, scope, requested_by, status, expires_at) values ($1, 'zuz_staff_change', $2, 2, 'platform', $3, 'pending', $4)`, [uuidv7(), `zuz_staff:${changing}:${uuidv7()}`, uuidv7(), new Date(NOW.getTime() + 72 * 3_600_000)]);
    const again = await boot(flags('dana.mizrahi@example.org'));
    expect(founding(again)).toEqual([]);
    expect(await cnt(`select 1 from identity.staff_invite where staff_id = '${changing}'`)).toBe(0);
  });

  it('refuses an invited account that has no admin role, and a non-founding invited one', async () => {
    await seed('active.one@example.org', 'active');
    await seed(A, 'invited', { admin: false });
    const viaInvite = await repo.createAccount({ displayName: 'Invitee', email: B, status: 'invited', createdVia: 'invite', now: NOW });
    await fdb.query(`insert into identity.staff_role (id, staff_id, role, granted_at) values ($1, $2, 'admin', $3)`, [uuidv7(), viaInvite, NOW]);
    const lines = await boot(flags(A, B, C));
    expect(founding(lines).map((i) => i.email)).toEqual([maskEmail(C)]);
    expect(lines.map((l) => (JSON.parse(l) as Line).note ?? '').filter((n) => n.includes('refused: suspended or pending'))).toHaveLength(2);
    expect(await cnt(`select 1 from identity.staff_invite where kind = 'founding'`)).toBe(1);
  });

  it('a failing legal or plan read leaves no invite, no audit row and nothing printed', async () => {
    for (const table of ['legal.document_version', 'billing.plan']) {
      const failing: Database = { query: async (t, p) => { if (t.includes(table)) throw new Error('injected'); return fdb.query(t, p); }, transaction: fdb.transaction };
      await expect(run(failing, { appEnv: 'staging', adminEmails: [A], cipher, now: NOW })).rejects.toThrow('injected');
      for (const t of ['identity.staff_invite', 'identity.staff_account', 'audit.entry']) expect(await cnt(`select 1 from ${t}`)).toBe(0);
    }
  });

  it('(j) every founding invite is unannounced, so the worker alerts it', async () => {
    await boot(flags(A, B));
    expect(await cnt(`select 1 from identity.staff_invite where kind = 'founding'`)).toBe(2);
    expect(await cnt(`select 1 from identity.staff_invite where announced_at is not null`)).toBe(0);
  });

  it('(k) one founding_issued audit row per invite, in the invite transaction, without code, hash or address; the ledger part writes none', async () => {
    await run(fdb, { appEnv: 'prod' });
    expect(await cnt('select 1 from audit.entry')).toBe(0);
    const issued = founding(await boot(flags(A, B)));
    const entries = (await fdb.query<{ actor_id: string; actor_role: string; action: string; subject: string; reason: string; payload: Record<string, unknown> }>(`select * from audit.entry order by seq`)).rows;
    expect(entries).toHaveLength(2);
    const invites = (await fdb.query<{ id: string; staff_id: string; expires_at: Date }>(`select id, staff_id, expires_at from identity.staff_invite`)).rows;
    for (const e of entries) {
      const inv = invites.find((i) => i.staff_id === e.subject)!;
      expect(e).toMatchObject({ actor_id: SYSTEM_OWNER, actor_role: 'bootstrap', action: 'zuz_staff.founding_issued', reason: 'bootstrap founding window' });
      expect(e.payload).toEqual({ inviteId: inv.id, expiresAt: inv.expires_at.toISOString() });
    }
    const text = JSON.stringify(entries);
    for (const i of issued) expect(text).not.toContain(i.code);
    for (const r of (await fdb.query<{ code_hash: string }>(`select code_hash from identity.staff_invite`)).rows) expect(text).not.toContain(r.code_hash);
    expect(text.toLowerCase()).not.toMatch(/amir|bat\.sheva|@example/);
    expect(await new AuditService(fdb).verify()).toMatchObject({ ok: true, entries: 2 });
  });

  it('(k) a failure after the audit insert leaves neither the invite nor the audit row', async () => {
    const failing: Database = {
      query: fdb.query,
      transaction: (fn) =>
        fdb.transaction((tx) =>
          fn({
            query: async (t, p) => {
              const r = await tx.query(t, p);
              if (t.includes('insert into audit.entry')) throw new Error('injected');
              return r as never;
            },
          }),
        ),
    };
    await expect(issueFoundingInvites(failing, cipher, [A], NOW)).rejects.toThrow('injected');
    for (const t of ['audit.entry', 'identity.staff_invite', 'identity.staff_account', 'identity.staff_role']) expect(await cnt(`select 1 from ${t}`)).toBe(0);
  });

  it('takes the founding lock before it counts admins and holds it through every insert (the lock, not luck, bounds the window)', async () => {
    const seen: string[] = [];
    const held: boolean[] = [];
    const watched: Database = {
      query: fdb.query,
      transaction: (fn) =>
        fdb.transaction((tx) =>
          fn({
            query: async (t, p) => {
              const r = await tx.query(t, p);
              const tag = t.includes('pg_advisory_xact_lock(0x5a555a') ? 'lock' : t.includes("status = 'active' and exists") ? 'count' : t.includes('insert into identity.staff_account') ? 'account' : t.includes('insert into identity.staff_invite') ? 'invite' : undefined;
              if (tag) {
                seen.push(tag);
                const l = await tx.query<{ n: string }>(`select count(*)::text as n from pg_locks where locktype = 'advisory' and classid = 5920090 and objid = 1508 and granted and pid = pg_backend_pid()`);
                held.push(l.rows[0]!.n === '1');
              }
              return r as never;
            },
          }),
        ),
    };
    await issueFoundingInvites(watched, cipher, [A], NOW);
    expect(seen).toEqual(['lock', 'count', 'account', 'invite']);
    expect(held).toEqual([true, true, true, true]);
  });

  it('runs as club_app, the role the api task definition uses', async () => {
    const asApp = await fdb.asRole('club_app', async (q) => issueFoundingInvites({ query: q.query, transaction: async (fn) => { await q.query('begin'); try { const out = await fn(q); await q.query('commit'); return out; } catch (e) { await q.query('rollback'); throw e; } } }, cipher, [A], NOW));
    expect(asApp.issued).toHaveLength(1);
    expect(await cnt('select 1 from audit.entry')).toBe(1);
  });
});
