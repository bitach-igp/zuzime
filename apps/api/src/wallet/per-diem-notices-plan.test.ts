// TST-NOT-001 (T-1648, REQ-NOT-001): before `notify.projectionNotices` is turned on, the two queries of the projection notice sweep are explained on a real
// Postgres 16 with realistic row counts (the desktop handoff `T-1648-projection-notice-plan.md`). This test keeps that request from drifting from the code:
// the explained SQL of the request is exactly what `projectionAccountsSql` and `projectionEntriesSql` return with the request's literals, and the request's
// seed and both statements run on the migrated schema (PGlite), so a typo in a literal fails here and not on the PC. The plan itself, the timings and the
// Result come only from the desktop checker; PGlite's plan is not evidence for a money-notice query.
import { existsSync, readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { PROJECTION_ACCOUNT_REF, PROJECTION_ENTRY_REF } from '../ledger/projection.ts';
import { ENTRY_PAGE, NOTICE_MARKER_KIND, PAGE, projectionAccountsSql, projectionEntriesSql, TRY_MARKER_KIND } from './per-diem-notices.ts';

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
const FORCED = 'set enable_seqscan = off; ';
const EXPLAIN = 'explain (analyze, buffers) ';
// Each explained step: the planner's own choice, or with sequential scans off (the same statement, prefixed in the same -c).
const explained = statements
  .filter((s) => s.sql.startsWith(EXPLAIN) || s.sql.startsWith(FORCED + EXPLAIN))
  .map((s) => ({ step: s.step, forced: s.sql.startsWith(FORCED), sql: s.sql.slice((s.sql.startsWith(FORCED) ? FORCED.length : 0) + EXPLAIN.length) }));
// A paragraph of the request that starts with `start` (the Expected, per-step and Outcome lines are one line each).
const paragraph = (start: string): string => request.split('\n').find((l) => l.startsWith(start)) ?? '';

const ACCOUNT_ONE = '00000000-0000-4000-8002-000000000001';
const NIL_UUID = '00000000-0000-0000-0000-000000000000';
const ACCOUNTS_BINDS = [`'${PROJECTION_ACCOUNT_REF}'`, "'bankplan'", `'${NIL_UUID}'`];
const ENTRIES_BINDS = [`'${ACCOUNT_ONE}'`, `'${PROJECTION_ENTRY_REF}'`, "'bankplan'", "now() - interval '48 hours'", `'${TRY_MARKER_KIND}'`, `'${NOTICE_MARKER_KIND}'`];
const ACCOUNTS_SQL = fill(projectionAccountsSql(PAGE), ACCOUNTS_BINDS);
const ENTRIES_SQL = fill(projectionEntriesSql(ENTRY_PAGE), ENTRIES_BINDS);
const INDEXES = ['projection_entry_account_posted', 'workflow_marker_pkey', 'workflow_marker_kind_claim_key', 'external_ref_entity_type_entity_id_provider_key'];

describe('desktop handoff T-1648 (TST-NOT-001)', () => {
  it('explains the account page and the entry read, each at the planner\'s choice (steps 21, 22) and with sequential scans off (23, 24)', () => {
    expect(explained.map((e) => [e.step, e.forced])).toEqual([
      [21, false],
      [22, false],
      [23, true],
      [24, true],
    ]);
  });

  it("the account page is projectionAccountsSql(PAGE) whole, both ways", () => {
    expect(explained[0]?.sql).toBe(ACCOUNTS_SQL);
    expect(explained[2]?.sql).toBe(ACCOUNTS_SQL);
  });

  it("the entry read is projectionEntriesSql(ENTRY_PAGE) whole, both ways", () => {
    expect(explained[1]?.sql).toBe(ENTRIES_SQL);
    expect(explained[3]?.sql).toBe(ENTRIES_SQL);
  });

  it('applies the migrations of the branch as they are, with the CONNECT grant right after the roles', () => {
    expect(request).toContain('node db/migrate.mjs --docker --url');
    expect(request).toMatch(/psql -U postgres -d club -c "grant connect on database club to club_app, club_jit"/);
    expect(request).not.toContain('merge-base HEAD');
  });

  it('step 9 checks the four indexes, and the expectations name each index where it is used', () => {
    const check = statements.find((x) => x.step === 9)?.sql ?? '';
    for (const name of INDEXES) expect(check).toContain(`'${name}'`);
    const expected = paragraph('Expected: step 7');
    for (const name of INDEXES) expect(expected).toContain(name);
    const account = paragraph('Step 21 (the account page)');
    for (const name of ['external_ref_entity_type_entity_id_provider_key', 'member_pkey']) expect(account).toContain(name);
    const entry = paragraph('Step 22 (the entry read)');
    for (const name of ['projection_entry_account_posted', 'workflow_marker_pkey', 'workflow_marker_kind_claim_key', 'external_ref_entity_type_entity_id_provider_key']) expect(entry).toContain(name);
    expect(entry).toContain('no `Seq Scan on projection_entry`');
    expect(entry).toContain('no `Seq Scan on workflow_marker`');
  });

  it('a Seq Scan on external_ref is accepted only when the sequential-scans-off rerun names the index; FAILED is for a missing index or a rerun that cannot use it', () => {
    expect(paragraph('Step 21 (the account page)')).toContain('a hash join with a Seq Scan on `external_ref` is accepted when step 23 names `external_ref_entity_type_entity_id_provider_key`');
    expect(paragraph('Step 22 (the entry read)')).toContain('the same acceptance as step 21 holds with step 24');
    const outcome = paragraph('Outcome, written in the Result');
    expect(outcome).toMatch(/PASSED when step 9 shows the four indexes valid/);
    expect(outcome).toMatch(/FAILED only when step 9 shows an index missing or not valid, or when step 23 or 24 \(sequential scans off\) still cannot name the index/);
    expect(outcome).toMatch(/PARTIAL for any other difference/);
    expect(outcome).toContain('PARTIAL is not a pass');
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

  it('step 9 finds the four indexes valid', async () => {
    const r = await db.query<{ idx: string; indisvalid: boolean }>(statements.find((x) => x.step === 9)?.sql ?? '');
    expect(r.rows.map((row) => row.idx).sort()).toEqual([...INDEXES].sort());
    expect(r.rows.every((row) => row.indisvalid)).toBe(true);
  });

  it('the account page returns the 190 accounts whose member is verified or active', async () => {
    const r = await db.query(explained[0]?.sql ?? '');
    expect(r.rows).toHaveLength(190);
  });

  it('the entry read of the first account returns the 6 entries of its window that hold no claim, none malformed', async () => {
    // Account 1 holds the entries g = 200, 400, ..., 1200 of the window; the seed claims the odd g of the window, so all 6 (even) are read.
    const r = await db.query<{ id: string; malformed: boolean }>(explained[1]?.sql ?? '');
    expect(r.rows).toHaveLength(6);
    expect(r.rows.every((row) => !row.malformed)).toBe(true);
  });
});
