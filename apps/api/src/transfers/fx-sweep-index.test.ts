// TST-FX-001 (T-1236, REQ-FX-001): the partial index that serves the FX sweep and repair scans exists, is valid, and the sweep's
// query can use it. The realistic plan on Postgres 16 with data comes from handoff/done/T-1236-fx-sweep-index.md.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import type { Database } from '../db.ts';
import { FxService } from '../fx/service.ts';

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
});
afterAll(async () => {
  await db.close();
});

describe('transfer_fx_sweep_idx (TST-FX-001)', () => {
  it('is a valid partial btree on (state, updated_at) for fx rows in submitted and failed', async () => {
    const r = await db.query<{ indexdef: string; indisvalid: boolean }>(
      `select i.indexdef, x.indisvalid
         from pg_indexes i
         join pg_index x on x.indexrelid = (i.schemaname || '.' || i.indexname)::regclass
        where i.schemaname = 'ops' and i.tablename = 'transfer' and i.indexname = 'transfer_fx_sweep_idx'`,
    );
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0]?.indexdef).toContain('USING btree (state, updated_at)');
    expect(r.rows[0]?.indexdef).toContain(
      "WHERE ((kind = 'fx'::text) AND (state = ANY (ARRAY['submitted'::text, 'failed'::text])))",
    );
    expect(r.rows[0]?.indisvalid).toBe(true);
  });

  it("is named by the plan of voidStale's query exactly as on main after T-1233 (the hedged-row clause included)", async () => {
    await db.query('set enable_seqscan = off');
    try {
      const r = await db.query<Record<string, string>>(
        `explain select t.id from ops.transfer t where t.kind = 'fx' and t.state = 'submitted' and t.updated_at <= now() - interval '330 seconds' and (not exists (select 1 from ops.fx_hedge_attempt a where a.transfer_id = t.id) or exists (select 1 from ledger.journal j where j.idempotency_key = t.idempotency_key || ':settle')) order by t.updated_at limit 100`,
      );
      const plan = r.rows.map((row) => Object.values(row).join(' ')).join('\n');
      expect(plan).toContain('transfer_fx_sweep_idx');
    } finally {
      await db.query('reset enable_seqscan');
    }
  });

  it("is named by the plan of the pre-T-1233 voidStale query when sequential scans are off", async () => {
    await db.query('set enable_seqscan = off');
    try {
      const r = await db.query<Record<string, string>>(
        `explain select id from ops.transfer where kind = 'fx' and state = 'submitted' and updated_at <= now() - interval '330 seconds' order by updated_at limit 100`,
      );
      const plan = r.rows.map((row) => Object.values(row).join(' ')).join('\n');
      expect(plan).toContain('transfer_fx_sweep_idx');
    } finally {
      await db.query('reset enable_seqscan');
    }
  });
});

describe('transfer_fx_created_idx (T-1966, TST-FX-001)', () => {
  it('is a valid partial btree on (updated_at) for fx rows still created', async () => {
    const r = await db.query<{ indexdef: string; indisvalid: boolean }>(
      `select i.indexdef, x.indisvalid
         from pg_indexes i
         join pg_index x on x.indexrelid = (i.schemaname || '.' || i.indexname)::regclass
        where i.schemaname = 'ops' and i.tablename = 'transfer' and i.indexname = 'transfer_fx_created_idx'`,
    );
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0]?.indexdef).toContain('USING btree (updated_at)');
    expect(r.rows[0]?.indexdef).toContain("WHERE ((kind = 'fx'::text) AND (state = 'created'::text))");
    expect(r.rows[0]?.indisvalid).toBe(true);
  });

  it("is named by the plan of the sweep's created query, as voidStale sends it", async () => {
    let sql = '';
    const spy: Database = { query: async (text, params) => ((sql ||= text.includes("t.state = 'created'") ? text : ''), db.query(text, params)), transaction: (fn) => db.transaction(fn) };
    const none = async () => undefined;
    await new FxService({ db: spy, transfers: { get: none } } as never).voidStale(new Date('2026-11-10T09:00:00Z'));
    expect(sql).not.toBe('');
    await db.query('set enable_seqscan = off');
    try {
      const r = await db.query<Record<string, string>>(`explain ${sql.replace('$1', "now() - interval '330 seconds'").replace('$2', '100')}`);
      expect(r.rows.map((row) => Object.values(row).join(' ')).join('\n')).toContain('transfer_fx_created_idx');
    } finally {
      await db.query('reset enable_seqscan');
    }
  });
});
