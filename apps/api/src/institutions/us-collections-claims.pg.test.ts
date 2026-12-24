// T-2002, T-2105 (TST-INS-023, REQ-INS-023) on real Postgres, as `club_app` over separate connections: overlapping requests for one US fee and for one batch
// reach the provider once for each fee's collection and page, no transaction or lock is held while it is asked, and of many requests that find one stopped claim a single one resolves it.
// T-2015: two payments of one fee recorded at the same moment take turns on the fee's row, so one counts and the other opens its case.
// Runs only when TEST_PG_URL (owner) and TEST_PG_URL_APP name a migrated Postgres 16; CI's `postgres` job runs it.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import { InstitutionBankingSimulator, type InstitutionBankingPort, type ProviderRegistry } from '@zuz/ports';
import { AuditService } from '../audit/service.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import type { Database, SqlClient } from '../db.ts';
import { createPgDatabase, type PooledPgDatabase } from '../pg.ts';
import { freshSimulatorIds } from '../test-sim-ids.ts';
import { UsCollections } from './us-collections.ts';

const url = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = url && appUrl ? describe : describe.skip;
const NOW = new Date();
const PROVIDER = 'crowded';
const INST = uuidv7();
const STAFF = uuidv7();

const deferred = () => {
  let release!: () => void;
  const wait = new Promise<void>((r) => (release = r));
  return { wait, release };
};

run('T-2002 one payment page for one US fee on real Postgres', () => {
  let admin: PooledPgDatabase;
  const open: PooledPgDatabase[] = [];
  /** A provider that takes no key and an adapter that remembers none: every create makes a new page or collection. */
  class Keyless extends InstitutionBankingSimulator {
    creates = 0;
    collections_ = 0;
    gate: { method: 'page' | 'collection'; entered: () => void; wait: Promise<void> } | undefined;
    private async held(method: 'page' | 'collection'): Promise<void> {
      if (this.gate?.method !== method) return void (await new Promise((r) => setTimeout(r, 20)));
      const g = this.gate;
      this.gate = undefined;
      g.entered();
      await g.wait;
    }
    override async createPaymentPage(input: Parameters<InstitutionBankingPort['createPaymentPage']>[0]) {
      this.creates += 1;
      await this.held('page');
      return super.createPaymentPage({ ...input, idempotencyKey: uuidv7() });
    }
    override async createCollection(input: Parameters<InstitutionBankingPort['createCollection']>[0]) {
      this.collections_ += 1;
      await this.held('collection');
      return super.createCollection({ ...input, idempotencyKey: uuidv7() });
    }
  }
  const sim = new Keyless();
  freshSimulatorIds([sim]);
  let entityRef = '';

  /** One "process": its own connections. */
  function processOf(wrap: (db: PooledPgDatabase) => Database = (d) => d): UsCollections {
    const pool = createPgDatabase(appUrl!, { max: 3 });
    open.push(pool);
    const db = wrap(pool);
    return new UsCollections({
      db,
      flags: new StaticFlags(undefined, { 'institutions.usBanking': true }),
      audit: new AuditService(db),
      kyb: { require: async () => undefined } as never,
      registry: { resolve: () => sim } as unknown as ProviderRegistry,
      usBanking: { account: async () => ({ status: 'approved', ref: entityRef, provider: PROVIDER, market: 'IL' }) } as never,
    });
  }
  async function batchOf(count: number) {
    const batch = uuidv7();
    const ids = Array.from({ length: count }, () => uuidv7());
    await admin.query(`insert into org.fee_batch (id, idempotency_key, institution_id, description, amount_minor, currency, due_at, member_count, request_hash, created_by, created_at) values ($1, $2, $3, 'Trip', 25000, 'USD', '2026-12-20', $4, 'h', $5, $6)`, [batch, `batch-${batch}`, INST, count, STAFF, NOW]);
    for (const id of ids) await admin.query(`insert into org.fee_item (id, institution_id, member_party_id, description, amount_minor, currency, status, due_at, created_at, batch_id) values ($1, $2, $3, 'Trip', 25000, 'USD', 'due', '2026-12-20', $4, $5)`, [id, INST, STAFF, NOW, batch]);
    return { batch, fees: ids, funders: ids.map((id, i) => ({ feeItemId: id, name: `Payer ${i}`, email: `t2002-${i}@example.test`, mobile: `+1415555${1000 + i}` })) };
  }
  const collect = (svc: UsCollections, batch: string, funders: object[]) => svc.collect(INST, batch, { funders }, STAFF, NOW);
  const links = async (type: string, id: string) => (await admin.query('select 1 from ops.external_ref where entity_type = $1 and entity_id = $2', [type, id])).rows.length;
  const hold = (method: 'page' | 'collection') => {
    const [entered, go] = [deferred(), deferred()];
    sim.gate = { method, entered: entered.release, wait: go.wait };
    return { entered: entered.wait, release: go.release };
  };
  const reset = () => {
    sim.creates = 0;
    sim.collections_ = 0;
  };

  beforeAll(async () => {
    admin = createPgDatabase(url!, { max: 2 });
    await admin.query(`insert into org.institution (id, name, market) values ($1, 'T-2002 School', 'IL')`, [INST]);
    entityRef = (await sim.createEntity({ holder: 'institution', institutionId: INST, legalName: 'Friends', ein: '12-3456789', idempotencyKey: 'key-entity-0001' })).entityRef;
    sim.decide(entityRef);
  });
  afterAll(async () => {
    await Promise.all(open.map((d) => d.close()));
    await admin.close();
  });

  it('one fee, the first request held at the provider: no lock is held, the second makes no call, then both answer one page', async () => {
    const [a, b] = [processOf(), processOf()];
    const { batch, fees, funders } = await batchOf(1);
    reset();
    const gate = hold('page');
    const first = collect(a, batch, funders);
    await gate.entered;
    await admin.transaction(async (tx) => {
      await tx.query('select 1 from org.fee_item where id = $1 for update nowait', [fees[0]]);
      await tx.query('select 1 from org.fee_batch where id = $1 for update nowait', [batch]);
    });
    await expect(collect(b, batch, funders)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    gate.release();
    const page = (await first).items[0]!;
    expect(sim.creates).toBe(1);
    expect(await links('fee_item_us_intent', fees[0]!)).toBe(1);
    expect(page.paymentUrl).toMatch(/^https:/);
  }, 30_000);

  it('the first request held at a fee\'s collection: a second makes no call for that fee, and another fee of the batch goes through', async () => {
    const [a, b] = [processOf(), processOf()];
    const { batch, fees, funders } = await batchOf(2);
    reset();
    const gate = hold('collection');
    const first = collect(a, batch, [funders[0]!]);
    await gate.entered;
    await expect(collect(b, batch, [funders[0]!])).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    await collect(b, batch, [funders[1]!]);
    gate.release();
    await first;
    expect(sim.collections_).toBe(2);
    expect(sim.creates).toBe(2);
    for (const f of fees) expect(await links('fee_item_us_collection', f)).toBe(1);
  }, 30_000);

  it('eight requests at once for one batch, over and over: one collection and one page for each fee', async () => {
    const svcs = Array.from({ length: 8 }, () => processOf());
    for (let round = 0; round < 5; round++) {
      const { batch, fees, funders } = await batchOf(3);
      reset();
      const urls = new Set<string>();
      for (let n = 0, done = 0; n < 40 && done < svcs.length; n++) {
        const out = await Promise.allSettled(svcs.map((s) => collect(s, batch, funders)));
        for (const o of out) {
          if (o.status === 'rejected') expect(o.reason).toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
          else for (const i of o.value.items) urls.add(i.paymentUrl);
        }
        done = out.filter((o) => o.status === 'fulfilled').length;
      }
      expect(urls.size).toBe(3);
      expect(sim.collections_).toBe(3);
      expect(sim.creates).toBe(3);
      for (const f of fees) expect([await links('fee_item_us_collection', f), await links('fee_item_us_intent', f)]).toEqual([1, 1]);
    }
  }, 60_000);

  it('one claim stopped long ago, eight requests at once: one of them reads and makes the page', async () => {
    const svcs = Array.from({ length: 8 }, () => processOf());
    const { batch, fees, funders } = await batchOf(1);
    await admin.query(`insert into ops.workflow_marker (kind, subject_id, seq, value, created_at) values ('us_fee_page_claim', $1, 1, 'asked', now() - interval '10 minutes')`, [fees[0]]);
    reset();
    const gate = hold('page');
    const all = svcs.map((s) => collect(s, batch, funders));
    const settled = Promise.allSettled(all);
    await gate.entered;
    gate.release();
    await settled;
    expect(sim.creates).toBe(1);
    expect(await links('fee_item_us_intent', fees[0]!)).toBe(1);
    expect((await admin.query(`select 1 from ops.workflow_marker where kind = 'us_fee_page_claim' and subject_id = $1`, [fees[0]])).rows).toHaveLength(2);
  }, 30_000);

  it('two payments of one fee at the same moment: the second waits for the fee\'s row, then one counts, one case is opened and both rows are written (T-2015)', async () => {
    const { fees } = await batchOf(1);
    const fee = fees[0]!;
    const page = `page_${fee}`;
    await admin.query(`insert into ops.external_ref (entity_type, entity_id, provider, external_id) values ('fee_item_us_intent', $1, $2, $3)`, [fee, PROVIDER, page]);
    const [parked, go, pid] = [deferred(), deferred(), { of: 0 }];
    // The first process stops in its transaction: it has read the fee and written its payment row, and marks the fee only when told to go on.
    const a = processOf((d) => ({ query: d.query, transaction: (fn) => d.transaction(async (tx) => {
      pid.of = (await tx.query<{ pid: number }>('select pg_backend_pid() as pid')).rows[0]!.pid;
      const slow: SqlClient = { query: async (text, params) => {
        if (/^\s*update org\.fee_item/.test(text)) {
          parked.release();
          await go.wait;
        }
        return tx.query(text, params);
      } };
      return fn(slow);
    }) }));
    const b = processOf();
    const payment = (n: number) => ({ paymentRef: `pay_${fee}_${n}`, intentRef: page, amount: money(25_000n, 'USD'), status: 'paid' as const });
    const first = a.applyPayment(payment(1), PROVIDER, NOW);
    await Promise.race([parked.wait, first]);
    let done = false;
    const second = b.applyPayment(payment(2), PROVIDER, NOW).finally(() => (done = true));
    let waiting = false;
    for (const end = Date.now() + 5_000; !waiting && !done && Date.now() < end; await new Promise((r) => setTimeout(r, 20)))
      waiting = (await admin.query(`select 1 from pg_stat_activity where wait_event_type = 'Lock' and query like '%from org.fee_item%' and $1 = any(pg_blocking_pids(pid))`, [pid.of])).rows.length === 1;
    go.release();
    const got = await Promise.all([first, second]);
    expect({ waiting, got }).toEqual({ waiting: true, got: [{ marked: 1, cases: 0 }, { marked: 0, cases: 1 }] });
    expect((await admin.query(`select kind, provider_payment_ref as ref from org.fee_external_payment where fee_item_id = $1 order by seq`, [fee])).rows).toEqual([1, 2].map((n) => ({ kind: 'payment', ref: payment(n).paymentRef })));
    expect((await admin.query(`select payload->>'reason' as reason, payload->>'paymentRef' as ref from ops.case where kind = 'us_fee_collection' and payload->>'feeItemId' = $1`, [fee])).rows).toEqual([{ reason: 'paid_twice', ref: payment(2).paymentRef }]);
    expect((await admin.query('select status from org.fee_item where id = $1', [fee])).rows).toEqual([{ status: 'paid' }]);
  }, 30_000);
});
