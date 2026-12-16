// TST-NOT-001 (T-1648, REQ-NOT-001): before `notify.projectionNotices` is turned on, the two queries of the projection notice sweep are explained on a real
// Postgres 16 with realistic row counts (the desktop handoff `T-1648-projection-notice-plan.md`). This test keeps that request from drifting from the code:
// the explained SQL of the request is exactly what `projectionAccountsSql` and `projectionEntriesSql` return with the request's literals, and the request's
// seed and both statements run on the migrated schema (PGlite), so a typo in a literal fails here and not on the PC. The plan itself, the timings and the
// Result come only from the desktop checker; PGlite's plan is not evidence for a money-notice query.
import { existsSync, readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { projectionAccountsSql, projectionEntriesSql } from './per-diem-notices.ts';

const REQUEST = 'T-1648-projection-notice-plan.md';
// The checker moves the request to handoff/done/ with its Result: read there first, then where it is committed (handoff/README.md).
const donePath = new URL(`../../../../handoff/done/${REQUEST}`, import.meta.url);
const desktopPath = new URL(`../../../../handoff/desktop/${REQUEST}`, import.meta.url);
const request = readFileSync(existsSync(donePath) ? donePath : desktopPath, 'utf8');

const fill = (sql: string, binds: string[]): string =>
  sql
    .replace(/\$(\d)/g, (_m, n: string) => binds[Number(n) - 1] ?? '')
    .replace(/\s+/g, ' ')
    .trim();

// The request's steps are `N. docker exec -i kesher-pg-1648 psql -U postgres -d club -c "<sql>"`.
const PSQL = 'docker exec -i kesher-pg-1648 psql -U postgres -d club -c';
const statements = [...request.matchAll(new RegExp(`^(\\d+)\\. ${PSQL} "(.*)"$`, 'gm'))].map((m) => ({ step: Number(m[1]), sql: m[2] ?? '' }));
const explained = statements.filter((s) => s.sql.startsWith('explain (analyze, buffers) ')).map((s) => s.sql.slice('explain (analyze, buffers) '.length));

const ACCOUNT_ONE = '00000000-0000-4000-8002-000000000001';
const NIL_UUID = '00000000-0000-0000-0000-000000000000';
const ACCOUNTS_BINDS = ["'projection_account'", "'bankplan'", `'${NIL_UUID}'`];
const ENTRIES_BINDS = [`'${ACCOUNT_ONE}'`, "'projection_entry'", "'bankplan'", "now() - interval '48 hours'", "'perdiem_notice_try'", "'perdiem_txn_notice'"];

describe('desktop handoff T-1648 (TST-NOT-001)', () => {
  it('explains exactly two statements: the account page, then the entry read', () => {
    expect(explained).toHaveLength(2);
  });

  it("the account page is projectionAccountsSql(200) whole (the sweep's PAGE)", () => {
    expect(explained[0]).toBe(fill(projectionAccountsSql(200), ACCOUNTS_BINDS));
  });

  it("the entry read is projectionEntriesSql(500) whole (the sweep's ENTRY_PAGE)", () => {
    expect(explained[1]).toBe(fill(projectionEntriesSql(500), ENTRIES_BINDS));
  });

  it('applies the migrations of the branch as they are, with the CONNECT grant right after the roles', () => {
    expect(request).toContain('node db/migrate.mjs --docker --url');
    expect(request).toMatch(/psql -U postgres -d club -c "grant connect on database club to club_app, club_jit"/);
    expect(request).not.toContain('merge-base HEAD');
  });

  it('names the indexes the plan must use', () => {
    for (const name of ['projection_entry_account_posted', 'workflow_marker_pkey', 'workflow_marker_kind_claim_key', 'external_ref_entity_type_entity_id_provider_key']) {
      expect(request).toContain(name);
    }
  });
});

// The request's seed and statements, run on the migrated schema.
describe('desktop handoff T-1648 seed and statements run on the schema (TST-NOT-001)', () => {
  let db: TestDatabase;
  beforeAll(async () => {
    db = await createTestDatabase();
    // Every `insert` step in order (they depend on each other), then `analyze`.
    for (const s of statements.filter((x) => x.sql.startsWith('insert into ') || x.sql === 'analyze')) await db.query(s.sql);
  }, 120_000);
  afterAll(() => db.close());

  const count = async (sql: string): Promise<number> => Number((await db.query<{ n: string }>(`select count(*) as n from ${sql}`)).rows[0]?.n);

  it('seeds the counts the request expects', async () => {
    expect(await count('ledger.projection_account')).toBe(200);
    expect(await count('ledger.projection_entry')).toBe(20_000);
    expect(await count("ledger.projection_entry where posted_at >= now() - interval '48 hours'")).toBeGreaterThanOrEqual(1_330);
    expect(await count("ledger.projection_entry where posted_at >= now() - interval '48 hours'")).toBeLessThanOrEqual(1_336);
    expect(await count('ops.workflow_marker')).toBe(49_484);
    expect(await count('ops.external_ref')).toBe(20_200);
  }, 60_000);

  it('the account page returns the 190 accounts whose member is verified or active', async () => {
    const r = await db.query(explained[0] ?? '');
    expect(r.rows).toHaveLength(190);
  });

  it('the entry read of the first account returns the 6 entries of its window that hold no claim, none malformed', async () => {
    // Account 1 holds the entries g = 200, 400, ..., 1200 of the window; the seed claims the odd g of the window, so all 6 (even) are read.
    const r = await db.query<{ id: string; malformed: boolean }>(explained[1] ?? '');
    expect(r.rows).toHaveLength(6);
    expect(r.rows.every((row) => !row.malformed)).toBe(true);
  });
});
