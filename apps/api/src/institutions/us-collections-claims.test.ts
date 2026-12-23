// T-2002 (TST-INS-022, TST-INS-023, REQ-INS-022, REQ-INS-023): one payment page for one US fee. At most one request at a time asks the provider for a
// fee's page or a batch's collection; a request that stopped is resolved by reading the provider's own list, never by a blind second create; every page is
// linked to its fee before its address is answered. The same cases run through the simulator and through the Crowded adapter with the database key ledger.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CrowdedClient, CrowdedInstitutionBankingAdapter, FakeCrowded } from '@zuz/adapters';
import { uuidv7 } from '@zuz/domain';
import { InstitutionBankingError, InstitutionBankingSimulator, type InstitutionBankingPort, type ProviderRegistry } from '@zuz/ports';
import { AuditService } from '../audit/service.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { freshSimulatorIds } from '../test-sim-ids.ts';
import { PostgresVendorKeyLedger } from './crowded-keys.ts';
import { UsCollections } from './us-collections.ts';

const NOW = new Date('2026-12-01T09:00:00Z');
const INST = uuidv7(NOW);
const STAFF = uuidv7(NOW);
const PROVIDER = 'crowded';
let db: TestDatabase;

type Method = 'createCollection' | 'createPaymentPage' | 'findPaymentPage';
/** Runs around the next call of one port method, once. */
interface Hook {
  before?: () => Promise<void> | void;
  /** Answers in the provider's place; it may still ask it. */
  instead?: (ask: (input: Record<string, unknown>) => Promise<unknown>, input: Record<string, unknown>) => Promise<unknown>;
  after?: () => Promise<void> | void;
}
interface World {
  svc: UsCollections;
  calls: Record<Method, number>;
  hook(m: Method, h: Hook): void;
  /** The next page is made at the provider and its answer never arrives. */
  loseNextPage(): void;
  /** The pages the provider holds. */
  pages(): number;
  fake?: FakeCrowded;
  intentStatus: { next?: number };
  /** Crowded only: runs once when the next page's POST is about to leave, after the adapter found no remembered key. */
  onPost(h: () => Promise<void>): void;
  /** The funder pays a page, and the provider's payments are read again. */
  pay(intentRef: string): Promise<{ marked: number; cases: number }>;
}

const deferred = () => {
  let release!: () => void;
  const wait = new Promise<void>((r) => (release = r));
  return { wait, release };
};

async function world(kind: 'simulator' | 'crowded'): Promise<World> {
  const calls: World['calls'] = { createCollection: 0, createPaymentPage: 0, findPaymentPage: 0 };
  const hooks = new Map<Method, Hook>();
  let lose = false;
  let onPost: (() => Promise<void>) | undefined;
  let pay: (intentRef: string) => unknown;
  let loseNextPage = (): void => {
    lose = true;
  };
  const intentStatus: World['intentStatus'] = {};
  let inner: InstitutionBankingPort;
  let entityRef: string;
  let pages: () => number;
  let fake: FakeCrowded | undefined;
  if (kind === 'simulator') {
    const sim = new InstitutionBankingSimulator();
    freshSimulatorIds([sim]);
    loseNextPage = () => sim.loseNextPage();
    entityRef = (await sim.createEntity({ holder: 'institution', institutionId: INST, legalName: 'Friends', ein: '12-3456789', idempotencyKey: 'key-entity-0001' })).entityRef;
    sim.decide(entityRef);
    inner = sim;
    pay = (r) => sim.pay(r);
    pages = () => (Reflect.get(sim, 'intents') as Map<string, unknown>).size;
  } else {
    const f = new FakeCrowded({ token: 'crowded_test_token_not_a_secret', pageSize: 2 });
    Reflect.set(f, 'n', (seed += 1_000));
    entityRef = f.seedChapter();
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const post = init?.method === 'POST' && new URL(String(input)).pathname.endsWith('/intents');
      if (post && intentStatus.next !== undefined) {
        const status = intentStatus.next;
        delete intentStatus.next;
        return new Response(JSON.stringify({ message: 'Conflict' }), { status });
      }
      if (post && onPost) {
        const h = onPost;
        onPost = undefined;
        await h();
      }
      const res = await f.fetch(input, init);
      if (post && lose) {
        lose = false;
        throw new TypeError('fetch failed');
      }
      return res;
    };
    inner = new CrowdedInstitutionBankingAdapter({ client: new CrowdedClient({ baseUrl: 'https://sandbox.fake.invalid/api/v1', token: 'crowded_test_token_not_a_secret', fetch }), ledger: new PostgresVendorKeyLedger(db, PROVIDER), payer: { ip: '203.0.113.9', consented: true } });
    pages = () => f.count('intents');
    fake = f;
    pay = (r) => f.pay(r);
  }
  const port = new Proxy(inner, {
    get(target, name) {
      const v = Reflect.get(target, name) as unknown;
      if (typeof v !== 'function') return v;
      if (!(String(name) in calls)) return v.bind(target) as unknown;
      return async (input: Record<string, unknown>) => {
        const m = name as Method;
        calls[m] += 1;
        const h = hooks.get(m);
        hooks.delete(m);
        await h?.before?.();
        const ask = async (i: Record<string, unknown>): Promise<unknown> => (v as (i: unknown) => unknown).call(target, i);
        const out = await (h?.instead ? h.instead(ask, input) : ask(input));
        await h?.after?.();
        return out;
      };
    },
  });
  const registry = { resolve: () => port } as unknown as ProviderRegistry;
  const svc = new UsCollections({
    db,
    flags: new StaticFlags(undefined, { 'institutions.usBanking': true }),
    audit: new AuditService(db),
    kyb: { require: async () => undefined } as never,
    registry,
    usBanking: { account: async () => ({ status: 'approved', ref: entityRef, provider: PROVIDER, market: 'IL' }) } as never,
  });
  return { svc, calls, hook: (m, h) => void hooks.set(m, h), loseNextPage: () => loseNextPage(), pages, ...(fake ? { fake } : {}), intentStatus,
    onPost: (h) => {
      onPost = h;
    },
    pay: async (r) => {
      pay(r);
      return svc.reconcileEntity(inner, entityRef, new Date(0), NOW, PROVIDER);
    },
  };
}
let seed = 0;

let phones = 0;
const contact = (name = 'Dana Levi') => ({ name, email: `${name.toLowerCase().replace(/\W+/g, '.')}@example.org`, mobile: `+1415555${String(1000 + ++phones)}` });
async function batchOf(count: number): Promise<{ batch: string; fees: string[] }> {
  const batch = uuidv7();
  const ids = Array.from({ length: count }, () => uuidv7());
  await db.query(`insert into org.fee_batch (id, idempotency_key, institution_id, description, amount_minor, currency, due_at, member_count, request_hash, created_by, created_at) values ($1, $2, $3, 'Trip', 25000, 'USD', '2026-12-20', $4, 'h', $5, $6)`, [batch, `batch-${batch}`, INST, count, STAFF, NOW]);
  for (const id of ids) await db.query(`insert into org.fee_item (id, institution_id, member_party_id, description, amount_minor, currency, status, due_at, created_at, batch_id) values ($1, $2, $3, 'Trip', 25000, 'USD', 'due', '2026-12-20', $4, $5)`, [id, INST, uuidv7(), NOW, batch]);
  return { batch, fees: ids };
}
const collect = (w: World, batch: string, funders: object[]) => w.svc.collect(INST, batch, { funders }, STAFF, NOW);
const links = async (fee: string) => (await db.query<{ external_id: string }>(`select external_id from ops.external_ref where entity_type = 'fee_item_us_intent' and entity_id = $1`, [fee])).rows.map((r) => r.external_id);
const cases = async (fee: string) => (await db.query<{ payload: Record<string, unknown> }>(`select payload from ops.case where kind = 'us_fee_collection' and payload->>'feeItemId' = $1`, [fee])).rows.map((r) => r.payload);
/** The claims of these subjects were made longer ago than any request takes. */
const age = (...subjects: string[]) => db.query(`update ops.workflow_marker set created_at = created_at - interval '10 minutes' where subject_id = any($1::uuid[])`, [subjects]);
const audits = async (batch: string) => (await db.query<{ payload: Record<string, unknown> }>(`select payload from audit.entry where action = 'institution.us_fee_collection.create' and payload->>'batchId' = $1 order by seq`, [batch])).rows.map((r) => r.payload);
const feeStatus = async (fee: string) => (await db.query<{ status: string }>('select status from org.fee_item where id = $1', [fee])).rows[0]!.status;
const stop = () => {
  throw new Error('stopped');
};
const BUSY = { code: 'PROVIDER_UNAVAILABLE' };

beforeAll(async () => {
  db = await createTestDatabase();
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Collecting School', 'IL')`, [INST]);
}, 300_000);
afterAll(async () => db.close());

describe.each(['simulator', 'crowded'] as const)('T-2002 one payment page for one fee, through the %s', (kind) => {
  let w: World;
  beforeEach(async () => {
    w = await world(kind);
  });

  it('two overlapping requests for one fee: one create call, one linked page; the second is told to come back and then gets the same page', async () => {
    const { batch, fees } = await batchOf(1);
    const f = { feeItemId: fees[0]!, ...contact() };
    const [at, go] = [deferred(), deferred()];
    w.hook('createPaymentPage', { before: () => (at.release(), go.wait) });
    const first = collect(w, batch, [f]);
    await at.wait;
    // No transaction is open while the provider is asked: this database runs one at a time, so another one finishing proves it.
    await db.transaction((tx) => tx.query('select 1 from org.fee_item where id = $1 for update', [fees[0]]));
    await expect(collect(w, batch, [f])).rejects.toMatchObject({ ...BUSY, extra: { feeItemId: fees[0] } });
    await expect(collect(w, batch, [{ ...f, ...contact('Another Payer') }])).rejects.toMatchObject(BUSY);
    go.release();
    const page = (await first).items[0]!.paymentUrl;
    expect((await collect(w, batch, [f])).items[0]!.paymentUrl).toBe(page);
    expect(w.calls.createPaymentPage).toBe(1);
    expect(w.pages()).toBe(1);
    expect(await links(fees[0]!)).toHaveLength(1);
    expect(await cases(fees[0]!)).toEqual([]);
  });

  it('two overlapping requests for one batch: one collection; the second is told to come back', async () => {
    const { batch, fees } = await batchOf(2);
    const [at, go] = [deferred(), deferred()];
    w.hook('createCollection', { before: () => (at.release(), go.wait) });
    const a = { feeItemId: fees[0]!, ...contact('Payer One') };
    const b = { feeItemId: fees[1]!, ...contact('Payer Two') };
    const first = collect(w, batch, [a]);
    await at.wait;
    await db.transaction((tx) => tx.query('select 1 from org.fee_batch where id = $1 for update', [batch]));
    await expect(collect(w, batch, [b])).rejects.toMatchObject(BUSY);
    expect(w.calls.createCollection).toBe(1);
    go.release();
    await first;
    await collect(w, batch, [b]);
    expect(w.calls.createCollection).toBe(1);
    expect(w.pages()).toBe(2);
  });

  it('a request that stopped while it made the collection: the batch waits, then a repeat finds or makes the one collection', async () => {
    const { batch, fees } = await batchOf(1);
    const f = { feeItemId: fees[0]!, ...contact() };
    w.hook('createCollection', { after: stop });
    await expect(collect(w, batch, [f])).rejects.toThrow('stopped');
    await expect(collect(w, batch, [f])).rejects.toMatchObject(BUSY);
    expect(w.calls.createCollection).toBe(1);
    await age(batch);
    await collect(w, batch, [f]);
    expect(kind === 'crowded' ? w.fake!.count('collections') : 1).toBe(1);
    expect(w.pages()).toBe(1);
  });

  const stops: [string, (x: World) => void, { creates: number }][] = [
    ['after the claim, before the provider is asked', (x) => x.hook('createPaymentPage', { before: stop }), { creates: 2 }],
    ['after the provider made the page, its answer lost', (x) => x.loseNextPage(), { creates: 1 }],
    ['after the page was recorded, before it was linked', (x) => x.hook('createPaymentPage', { after: stop }), { creates: 1 }],
  ];
  it.each(stops)('a stop %s: a repeat waits, then one page, linked', async (_name, arrange, want) => {
    const { batch, fees } = await batchOf(1);
    const f = { feeItemId: fees[0]!, ...contact() };
    arrange(w);
    await expect(collect(w, batch, [f])).rejects.toThrow();
    expect(await links(fees[0]!)).toEqual([]);
    await expect(collect(w, batch, [f])).rejects.toMatchObject(BUSY);
    expect(w.calls.createPaymentPage).toBe(1);
    await age(fees[0]!);
    const page = (await collect(w, batch, [f])).items[0]!.paymentUrl;
    expect(w.calls.createPaymentPage).toBe(want.creates);
    expect(w.pages()).toBe(1);
    expect(await links(fees[0]!)).toHaveLength(1);
    expect((await collect(w, batch, [f])).items[0]!.paymentUrl).toBe(page);
    expect(w.pages()).toBe(1);
    expect(await cases(fees[0]!)).toEqual([]);
  });

  it('a stop after the link: the repeat answers the linked page and asks for none', async () => {
    const { batch, fees } = await batchOf(1);
    const f = { feeItemId: fees[0]!, ...contact() };
    const audit = Reflect.get(w.svc, 'd') as { audit: unknown };
    const real = audit.audit;
    audit.audit = { record: async () => stop() };
    await expect(collect(w, batch, [f])).rejects.toThrow('stopped');
    audit.audit = real;
    expect((await collect(w, batch, [f])).items).toHaveLength(1);
    expect(w.pages()).toBe(1);
  });

  it('a lost page and another contact: no second page, one case with ids only, however often it is repeated; the first contact then gets the page', async () => {
    const { batch, fees } = await batchOf(1);
    const f = { feeItemId: fees[0]!, ...contact('Miriam Katz') };
    const other = { feeItemId: fees[0]!, ...contact('Another Payer') };
    w.loseNextPage();
    await expect(collect(w, batch, [f])).rejects.toMatchObject(BUSY);
    await age(fees[0]!);
    for (let n = 0; n < 3; n++) await expect(collect(w, batch, [other])).rejects.toMatchObject({ ...BUSY, extra: { feeItemId: fees[0] } });
    expect(w.calls.createPaymentPage).toBe(1);
    expect(w.pages()).toBe(1);
    expect(await links(fees[0]!)).toEqual([]);
    const open = await cases(fees[0]!);
    expect(open).toEqual([{ feeItemId: fees[0], institutionId: INST, reason: 'page_unclear', intentRefs: [expect.any(String)] }]);
    const stored = JSON.stringify([(await db.query('select * from ops.workflow_marker')).rows, (await db.query('select * from ops.case')).rows]);
    expect(stored).not.toMatch(/example\.org|Miriam|Katz|Another|415555/i);
    await collect(w, batch, [f]);
    expect(await links(fees[0]!)).toEqual(open[0]!['intentRefs']);
    expect(w.pages()).toBe(1);
  });

  it('a stop before the provider was asked: another contact may get the page once the list shows none', async () => {
    const { batch, fees } = await batchOf(1);
    w.hook('createPaymentPage', { before: stop });
    await expect(collect(w, batch, [{ feeItemId: fees[0]!, ...contact() }])).rejects.toThrow('stopped');
    await age(fees[0]!);
    await collect(w, batch, [{ feeItemId: fees[0]!, ...contact('Another Payer') }]);
    expect(w.calls.findPaymentPage).toBe(1);
    expect(w.pages()).toBe(1);
    expect(await cases(fees[0]!)).toEqual([]);
  });

  it('a list that cannot be read makes no page and no case, and the next repeat reads it again at once', async () => {
    const { batch, fees } = await batchOf(1);
    const f = { feeItemId: fees[0]!, ...contact() };
    w.loseNextPage();
    await expect(collect(w, batch, [f])).rejects.toMatchObject(BUSY);
    await age(fees[0]!);
    w.hook('findPaymentPage', { before: () => Promise.reject(new InstitutionBankingError('PROVIDER_UNAVAILABLE', 'down')) });
    await expect(collect(w, batch, [f])).rejects.toMatchObject(BUSY);
    expect(w.calls.createPaymentPage).toBe(1);
    expect(await cases(fees[0]!)).toEqual([]);
    await collect(w, batch, [f]);
    expect(w.pages()).toBe(1);
  });

  it('a refusal by the provider ends the claim: a corrected contact gets its page at once', async () => {
    const { batch, fees } = await batchOf(1);
    w.hook('createPaymentPage', { before: () => Promise.reject(new InstitutionBankingError('VALIDATION_FAILED', 'not a mobile')) });
    await expect(collect(w, batch, [{ feeItemId: fees[0]!, ...contact() }])).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await collect(w, batch, [{ feeItemId: fees[0]!, ...contact() }]);
    expect(w.calls.findPaymentPage).toBe(0);
    expect(w.pages()).toBe(1);
  });

  it('several fees where one is claimed: the others get their linked pages, the answer is 503 naming the one, and a repeat finishes', async () => {
    const { batch, fees } = await batchOf(4);
    const all = fees.map((id, i) => ({ feeItemId: id, ...contact(`Payer ${i}`) }));
    w.hook('createPaymentPage', { before: stop });
    await expect(collect(w, batch, [all[1]!])).rejects.toThrow('stopped');
    await expect(collect(w, batch, all)).rejects.toMatchObject({ ...BUSY, extra: { feeItemId: fees[1] } });
    expect(await Promise.all(fees.map(async (x) => (await links(x)).length))).toEqual([1, 0, 1, 1]);
    await age(fees[1]!);
    expect((await collect(w, batch, all)).items).toHaveLength(4);
    expect(w.pages()).toBe(4);
  });

  it('while another fee of the batch is out at the provider, a stopped fee is not resolved: that page may be the other one\'s', async () => {
    const { batch, fees } = await batchOf(2);
    const f = { feeItemId: fees[0]!, ...contact() };
    w.hook('createPaymentPage', { before: stop });
    await expect(collect(w, batch, [f])).rejects.toThrow('stopped');
    await age(fees[0]!);
    const [at, go] = [deferred(), deferred()];
    w.hook('createPaymentPage', { after: () => (at.release(), go.wait) });
    const second = collect(w, batch, [{ feeItemId: fees[1]!, ...contact('Payer Two') }]);
    await at.wait;
    await expect(collect(w, batch, [f])).rejects.toMatchObject(BUSY);
    expect(w.calls.findPaymentPage).toBe(0);
    expect(await cases(fees[0]!)).toEqual([]);
    go.release();
    await second;
    await collect(w, batch, [f]);
    expect(w.pages()).toBe(2);
  });

  it('a page linked to one fee is never answered for another: a case, and no address', async () => {
    const { batch, fees } = await batchOf(2);
    const c = contact();
    const page = (await collect(w, batch, [{ feeItemId: fees[0]!, ...c }])).items[0]!.paymentUrl;
    // The provider answers one page for one contact of a collection, so two fees of one funder come back with the same page.
    const port = (Reflect.get(w.svc, 'd') as { registry: { resolve: () => InstitutionBankingPort } }).registry.resolve();
    const intentRef = (await links(fees[0]!))[0]!;
    const same = new Proxy(port, { get: (t, n) => (n === 'createPaymentPage' && kind === 'simulator' ? async () => ({ intentRef, paymentUrl: page }) : (Reflect.get(t, n) as unknown)) });
    const svc = new UsCollections({ ...(Reflect.get(w.svc, 'd') as ConstructorParameters<typeof UsCollections>[0]), registry: { resolve: () => same } as unknown as ProviderRegistry });
    for (let n = 0; n < 2; n++) await expect(svc.collect(INST, batch, { funders: [{ feeItemId: fees[1]!, ...c }] }, STAFF, NOW)).rejects.toMatchObject({ ...BUSY, extra: { feeItemId: fees[1] } });
    expect(await links(fees[1]!)).toEqual([]);
    expect(await cases(fees[1]!)).toEqual([{ feeItemId: fees[1], institutionId: INST, reason: 'page_not_linked', intentRefs: [intentRef] }]);
  });

  it('a list that is not whole is never read as "none": no page is made, one case however often it is repeated, and a whole list then settles it', async () => {
    const { batch, fees } = await batchOf(1);
    const f = { feeItemId: fees[0]!, ...contact() };
    w.hook('createPaymentPage', { before: stop });
    await expect(collect(w, batch, [f])).rejects.toThrow('stopped');
    await age(fees[0]!);
    for (let n = 0; n < 2; n++) {
      w.hook('findPaymentPage', { instead: async () => ({ strays: [], incomplete: true }) });
      await expect(collect(w, batch, [f])).rejects.toMatchObject({ ...BUSY, extra: { feeItemId: fees[0] } });
    }
    expect(w.calls.createPaymentPage).toBe(1);
    expect(await cases(fees[0]!)).toEqual([{ feeItemId: fees[0], institutionId: INST, reason: 'page_unclear', intentRefs: [] }]);
    await collect(w, batch, [f]);
    expect(w.pages()).toBe(1);
  });

  it('a linked page the provider no longer lists: 503, no new page, and one case that names it, however often it is repeated', async () => {
    const { batch, fees } = await batchOf(1);
    const f = { feeItemId: fees[0]!, ...contact() };
    await collect(w, batch, [f]);
    const [own] = await links(fees[0]!);
    for (let n = 0; n < 3; n++) {
      w.hook('findPaymentPage', {
        instead: async (_ask, input) => {
          expect(input['own']).toBe(own); // only the linked page is asked for, also when the funder has another one
          return { strays: [] };
        },
      });
      await expect(collect(w, batch, [f])).rejects.toMatchObject({ ...BUSY, extra: { feeItemId: fees[0] } });
    }
    expect(w.calls.createPaymentPage).toBe(1);
    expect(await cases(fees[0]!)).toEqual([{ feeItemId: fees[0], institutionId: INST, reason: 'page_unclear', intentRefs: await links(fees[0]!) }]);
  });

  describe('another fee is claimed after the other fees\' pages were read and before the provider\'s list is', () => {
    /** The first fee's claim aged out with nothing made; `during` runs when its repeat is about to read the list. */
    async function between(during: (batch: string, other: string) => Promise<void> | void) {
      const { batch, fees } = await batchOf(2);
      const f = { feeItemId: fees[0]!, ...contact() };
      w.hook('createPaymentPage', { before: stop });
      await expect(collect(w, batch, [f])).rejects.toThrow('stopped');
      await age(fees[0]!);
      w.hook('findPaymentPage', { before: () => during(batch, fees[1]!) });
      return { batch, a: fees[0]!, b: fees[1]!, f };
    }

    it('and linked: its page is no stray, so there is no case and the first fee gets a page of its own', async () => {
      const s = await between(async (batch, other) => void (await collect(w, batch, [{ feeItemId: other, ...contact('Payer Two') }])));
      await collect(w, s.batch, [s.f]);
      expect(await cases(s.a)).toEqual([]);
      expect(w.pages()).toBe(2);
      expect(await links(s.a)).not.toEqual(await links(s.b));
    });

    it('and linked, with the same name and email: its page is not taken for the first fee', async () => {
      const s = await between(async (batch, other) => void (await collect(w, batch, [{ feeItemId: other, ...contact() }])));
      await expect(collect(w, s.batch, [s.f])).rejects.toMatchObject({ ...BUSY, extra: { feeItemId: s.a } });
      expect(await links(s.a)).toEqual([]);
      expect(await links(s.b)).toHaveLength(1);
      expect(await cases(s.a)).toEqual([]);
      // The provider that keeps one page per contact answers the other fee's page again, whatever is asked here (its own card).
      if (kind === 'crowded') return;
      await collect(w, s.batch, [s.f]);
      expect(w.pages()).toBe(2);
      expect(await links(s.a)).not.toEqual(await links(s.b));
    });

    it.each([['the same name and email', 'Dana Levi'], ['another contact', 'Payer Two']])('and its page is made but not linked yet, with %s: nothing is taken and no case is opened', async (_name, name) => {
      const go = deferred();
      let other: Promise<unknown> | undefined;
      const s = await between(async (batch, b) => {
        const at = deferred();
        w.hook('createPaymentPage', { after: () => (at.release(), go.wait) });
        other = collect(w, batch, [{ feeItemId: b, ...contact(name) }]);
        await at.wait;
      });
      await expect(collect(w, s.batch, [s.f])).rejects.toMatchObject(BUSY);
      expect(await cases(s.a)).toEqual([]);
      expect(await links(s.a)).toEqual([]);
      go.release();
      await other;
      expect(await links(s.b)).toHaveLength(1);
      expect(await cases(s.b)).toEqual([]);
      expect(w.pages()).toBe(1);
    });
  });

  it('a request that comes back after its claim aged out while a second one finished: one address is shown, its own page is not, and a payment on that page marks nothing', async () => {
    const { batch, fees } = await batchOf(1);
    const [at, go] = [deferred(), deferred()];
    let late: { intentRef: string; paymentUrl: string } | undefined;
    // The provider makes the late request's page as one that never heard of the second: under no key they share.
    w.hook('createPaymentPage', {
      instead: async (ask, input) => {
        at.release();
        await go.wait;
        late = (await ask({ ...input, idempotencyKey: `late-${fees[0]}` })) as typeof late;
        return late;
      },
    });
    const first = collect(w, batch, [{ feeItemId: fees[0]!, ...contact('Payer One') }]);
    await at.wait;
    await age(fees[0]!);
    const shown = (await collect(w, batch, [{ feeItemId: fees[0]!, ...contact('Payer Two') }])).items[0]!.paymentUrl;
    const [linked] = await links(fees[0]!);
    go.release();
    const e = await first.catch((x: unknown) => x);
    expect(e).toMatchObject({ ...BUSY, extra: { feeItemId: fees[0] } });
    expect(late!.paymentUrl).not.toBe(shown);
    expect(JSON.stringify(e)).not.toContain(late!.paymentUrl);
    expect(await links(fees[0]!)).toEqual([linked]);
    expect(await cases(fees[0]!)).toEqual([{ feeItemId: fees[0], institutionId: INST, reason: 'page_not_linked', intentRefs: [late!.intentRef] }]);
    // Nothing here knows that page, so a payment on it marks no fee paid; the nightly reconciliation opens `payment_without_page` for it (apps/worker).
    expect(await w.pay(late!.intentRef)).toEqual({ marked: 0, cases: 0 });
    expect(await feeStatus(fees[0]!)).toBe('due');
    expect(await w.pay(linked!)).toEqual({ marked: 1, cases: 0 });
    expect(await feeStatus(fees[0]!)).toBe('paid');
  });

  it.runIf(kind === 'crowded')('the same, held on the wire after the key was looked up: the late request answers no address', async () => {
    const { batch, fees } = await batchOf(1);
    const [at, go] = [deferred(), deferred()];
    w.onPost(() => (at.release(), go.wait));
    const first = collect(w, batch, [{ feeItemId: fees[0]!, ...contact('Payer One') }]);
    await at.wait;
    await age(fees[0]!);
    const f = { feeItemId: fees[0]!, ...contact('Payer Two') };
    const shown = (await collect(w, batch, [f])).items[0]!.paymentUrl;
    go.release();
    await expect(first).rejects.toMatchObject(BUSY);
    expect(w.pages()).toBe(2);
    expect(await links(fees[0]!)).toHaveLength(1);
    expect((await collect(w, batch, [f])).items[0]!.paymentUrl).toBe(shown);
  });

  it('a request that answers 503 after pages were linked writes one audit row that says how many, and says so in the answer; one that linked none writes no row', async () => {
    const { batch, fees } = await batchOf(3);
    const all = fees.map((id, i) => ({ feeItemId: id, ...contact(`Payer ${i}`) }));
    w.hook('createPaymentPage', { before: stop });
    await expect(collect(w, batch, [all[2]!])).rejects.toThrow('stopped');
    await expect(collect(w, batch, [all[2]!])).rejects.toMatchObject({ ...BUSY, extra: { feeItemId: fees[2], linked: 0 } });
    expect(await audits(batch)).toEqual([]);
    await expect(collect(w, batch, all)).rejects.toMatchObject({ ...BUSY, extra: { feeItemId: fees[2], linked: 2 } });
    expect(await audits(batch)).toEqual([{ batchId: batch, items: 3, linked: 2 }]);
    // The provider stops answering part of the way through: the pages made before that are in the audit too.
    const second = await batchOf(2);
    w.hook('createPaymentPage', { after: () => w.hook('createPaymentPage', { before: () => Promise.reject(new InstitutionBankingError('PROVIDER_UNAVAILABLE', 'down')) }) });
    await expect(collect(w, second.batch, second.fees.map((id, i) => ({ feeItemId: id, ...contact(`Payer ${i}`) })))).rejects.toMatchObject(BUSY);
    expect(await audits(second.batch)).toEqual([{ batchId: second.batch, items: 2, linked: 1 }]);
  });

  it.runIf(kind === 'crowded')('a linked fee whose remembered key is gone: the page is read from the list, another contact is refused, and nothing is made', async () => {
    const { batch, fees } = await batchOf(2);
    const f = { feeItemId: fees[0]!, ...contact() };
    const page = (await collect(w, batch, [f, { feeItemId: fees[1]!, ...contact('Payer Two') }])).items[0]!.paymentUrl;
    await db.query('delete from ops.vendor_idempotency where key = $1', [`intent:us-fee-item:${fees[0]}`]);
    await expect(collect(w, batch, [{ ...f, ...contact('Another Payer') }])).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', extra: { reason: 'other_contact' } });
    expect((await collect(w, batch, [f])).items[0]!.paymentUrl).toBe(page);
    expect(w.calls.createPaymentPage).toBe(2);
    expect(w.pages()).toBe(2);
  });

  it.runIf(kind === 'crowded')('a conflict the provider answers is not a page made for another contact: 503, and the claim stays until the list is read', async () => {
    const { batch, fees } = await batchOf(1);
    const f = { feeItemId: fees[0]!, ...contact() };
    w.intentStatus.next = 409;
    await expect(collect(w, batch, [f])).rejects.toMatchObject(BUSY);
    await expect(collect(w, batch, [f])).rejects.toMatchObject(BUSY);
    expect(w.calls.createPaymentPage).toBe(1);
    await age(fees[0]!);
    await collect(w, batch, [f]);
    expect(w.calls.findPaymentPage).toBe(1);
    // The page that exists for another contact keeps its own answer (T-1813).
    await expect(collect(w, batch, [{ ...f, ...contact('Another Payer') }])).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', extra: { reason: 'other_contact' } });
    expect(w.pages()).toBe(1);
  });
});
