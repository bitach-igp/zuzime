// T-1857 on real Postgres (REQ-MKT-001): two `open` calls on two connections make one case, on one key and at the limit. PGlite is one connection
// and cannot overlap them. An owner transaction holds the member's lock, both calls are parked behind it, then released. Runs only when TEST_PG_URL
// (owner: the held lock, `pg_stat_activity`, the reads) and TEST_PG_URL_APP (`club_app`: the service under test) both name a migrated Postgres 16.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Secret, uuidv7 } from '@zuz/domain';
import type { ConciergeCase } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { StaticFlags } from '../billing/capabilities.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import { freshSimulatorIds } from '../test-sim-ids.ts';
import { HelpCases, type HelpCasesDeps } from './cases.ts';

const ownerUrl = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = ownerUrl && appUrl ? describe : describe.skip;
const WAIT_MS = 10_000;

run('help cases opened at once on real Postgres', () => {
  let owner: PgDatabase;
  let appDb: PgDatabase;
  let host: SimulatorHost;
  let cases: HelpCases;
  let deps: HelpCasesDeps;

  beforeAll(async () => {
    owner = createPgDatabase(ownerUrl!, { max: 4 });
    appDb = createPgDatabase(appUrl!, { max: 4, statementTimeoutMs: 20_000 });
    expect((await appDb.query<{ u: string }>('select current_user as u')).rows[0]!.u).toBe('club_app');
    host = new SimulatorHost();
    freshSimulatorIds([host]);
    deps = { db: appDb, port: host.simulators.concierge, provider: 'simulator', market: 'IL', flags: new StaticFlags(undefined, { 'concierge.partner': true }), clock: () => new Date(), pii: createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) }) };
    cases = new HelpCases(deps);
  }, 60_000);
  afterAll(async () => { await owner.close(); await appDb.close(); });

  const partnerCases = (member: string): number => [...(host.simulators.concierge as unknown as { cases: Map<string, { memberId: string }> }).cases.values()].filter((c) => c.memberId === member).length;
  const rows = async (member: string): Promise<number> => (await owner.query('select 1 from ops.help_case where member_party_id = $1', [member])).rows.length;

  /** Parks both calls behind the member's held lock, releases it and returns both results. */
  async function overlap(member: string, a: () => Promise<unknown>, b: () => Promise<unknown>): Promise<PromiseSettledResult<unknown>[]> {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const got = new Promise<void>((r) => (locked = r));
    const holder = owner.transaction(async (tx) => {
      await tx.query(`select pg_advisory_xact_lock(hashtextextended('help-case:' || $1::text, 0))`, [member]);
      locked();
      await gate;
    });
    await got;
    const both = Promise.allSettled([a(), b()]);
    const deadline = Date.now() + WAIT_MS;
    try {
      for (;;) {
        const r = await owner.query<{ c: string }>(`select count(*)::text as c from pg_stat_activity where datname = current_database() and usename = 'club_app' and wait_event_type = 'Lock'`);
        if (Number(r.rows[0]!.c) >= 2) break;
        if (Date.now() > deadline) throw new Error(`fewer than 2 calls waiting after ${WAIT_MS} ms`);
        await new Promise((res) => setTimeout(res, 25));
      }
    } finally {
      release();
      await holder;
    }
    return both;
  }
  const open = (member: string, key: string) => () => cases.open(member, { kind: 'help', message: 'Where is my card?' }, key);

  it('the state on our row follows each answer that names the member, and no other (T-2179)', async () => {
    const m = uuidv7();
    const real = host.simulators.concierge;
    let answer: Partial<ConciergeCase> = {};
    const scripted = new HelpCases({ ...deps, port: { openCase: (i, k) => real.openCase(i, k), addMessage: (c, t, k) => real.addMessage(c, t, k), getCase: async (id) => ({ ...(await real.getCase(id)), ...answer }) } });
    const state = async (id: string): Promise<string> => (await owner.query<{ state: string }>('select state from ops.help_case where id = $1', [id])).rows[0]!.state;
    const { caseId } = await scripted.open(m, { kind: 'help', message: 'Where is my card?' }, 'key-state-1');
    for (const [next, after] of [
      [{ status: 'in_progress' }, 'in_progress'],
      [{ memberId: '', status: 'closed' }, 'in_progress'],
      [{ memberId: '', status: 'resolved' }, 'in_progress'],
      [{ status: 'resolved' }, 'resolved'],
      [{ memberId: '', status: 'open' }, 'resolved'],
      [{ status: 'closed' }, 'closed'],
    ] as const) {
      answer = next;
      await scripted.get(m, caseId);
      expect(await state(caseId), JSON.stringify(next)).toBe(after);
    }
    const other = await scripted.open(m, { kind: 'help', message: 'Where is my card?' }, 'key-state-2');
    answer = { memberId: uuidv7(), status: 'resolved' };
    expect((await scripted.get(m, other.caseId)).messages).toEqual([]);
    expect(await state(other.caseId)).toBe('closed');
  }, 30_000);

  it('two opens at once on one key make one partner case', async () => {
    const m = uuidv7();
    const [a, b] = await overlap(m, open(m, 'key-same-1'), open(m, 'key-same-1'));
    if (a!.status !== 'fulfilled' || b!.status !== 'fulfilled') throw new Error('both calls answer');
    expect((a!.value as { caseId: string }).caseId).toBe((b!.value as { caseId: string }).caseId);
    expect(await rows(m)).toBe(1);
    expect(partnerCases(m)).toBe(1);
  }, 30_000);

  it('two opens at once at the limit make one case', async () => {
    const m = uuidv7();
    await open(m, 'key-pre-1')();
    await open(m, 'key-pre-2')();
    const results = await overlap(m, open(m, 'key-race-a'), open(m, 'key-race-b'));
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(results.find((r) => r.status === 'rejected')).toMatchObject({ reason: { code: 'LIMIT_EXCEEDED' } });
    expect(await rows(m)).toBe(3);
    expect(partnerCases(m)).toBe(3);
  }, 30_000);
});
