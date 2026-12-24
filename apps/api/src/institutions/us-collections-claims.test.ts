// T-2002, T-2105 (TST-INS-022, TST-INS-023, REQ-INS-022, REQ-INS-023): one payment page for one US fee. Each fee has a provider collection of its own, so
// two fees of one payer have two pages. At most one request at a time asks the provider for a fee's collection or page; a request that stopped is resolved by
// reading the provider's own list, never by a blind second create; every page is linked to its fee before its address is answered; a long request stops
// between two fees. The same cases run through the simulator and through the Crowded adapter (one intent per contact and collection) with the database key ledger.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CrowdedClient, CrowdedInstitutionBankingAdapter, FakeCrowded } from '@zuz/adapters';
import { money, uuidv7 } from '@zuz/domain';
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
  /** The same for the next collection. */
  loseNextCollection(): void;
  /** The pages and the collections the provider holds. */
  pages(): number;
  collections(): number;
  /** The provider's port, past the call counts and hooks, and the entity it knows us by. */
  port: InstitutionBankingPort;
  entityRef: string;
  /** The service's clock (ms): `account` passes before the first fee, `page` with each page made, `read` with each page read. */
  time: { now: number; account: number; page: number; read: number };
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
  let loseCollection = false;
  let onPost: (() => Promise<void>) | undefined;
  let pay: (intentRef: string) => unknown;
  let loseNextPage = (): void => {
    lose = true;
  };
  const intentStatus: World['intentStatus'] = {};
  let inner: InstitutionBankingPort;
  let entityRef: string;
  let pages: () => number;
  let collections: () => number;
  let loseNextCollection = (): void => {
    loseCollection = true;
  };
  const time: World['time'] = { now: 0, account: 0, page: 0, read: 0 };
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
    collections = () => (Reflect.get(sim, 'collections') as Map<string, unknown>).size;
    loseNextCollection = () =>
      void hooks.set('createCollection', {
        instead: async (ask, input) => {
          await ask(input);
          throw new InstitutionBankingError('PROVIDER_UNAVAILABLE', 'Simulated lost answer');
        },
      });
  } else {
    const f = new FakeCrowded({ token: 'crowded_test_token_not_a_secret', pageSize: 2 });
    Reflect.set(f, 'n', (seed += 1_000));
    entityRef = f.seedChapter();
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const post = init?.method === 'POST' && new URL(String(input)).pathname.endsWith('/intents');
      const newCollection = init?.method === 'POST' && new URL(String(input)).pathname.endsWith('/collections');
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
      if (newCollection && loseCollection) {
        loseCollection = false;
        throw new TypeError('fetch failed');
      }
      return res;
    };
    inner = new CrowdedInstitutionBankingAdapter({ client: new CrowdedClient({ baseUrl: 'https://sandbox.fake.invalid/api/v1', token: 'crowded_test_token_not_a_secret', fetch }), ledger: new PostgresVendorKeyLedger(db, PROVIDER), payer: { ip: '203.0.113.9', consented: true } });
    pages = () => f.count('intents');
    collections = () => f.count('collections');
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
        time.now += m === 'createPaymentPage' ? time.page : m === 'findPaymentPage' ? time.read : 0;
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
    usBanking: { account: async () => ((time.now += time.account), { status: 'approved', ref: entityRef, provider: PROVIDER, market: 'IL' }) } as never,
    elapsedMs: () => time.now,
  });
  return { collections: () => collections(), loseNextCollection: () => loseNextCollection(), port: inner, entityRef, time, svc, calls, hook: (m, h) => void hooks.set(m, h), loseNextPage: () => loseNextPage(), pages, ...(fake ? { fake } : {}), intentStatus,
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
const collectionsOf = async (fee: string) => (await db.query<{ external_id: string }>(`select external_id from ops.external_ref where entity_type = 'fee_item_us_collection' and entity_id = $1`, [fee])).rows.map((r) => r.external_id);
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

  it('two overlapping requests at a fee\'s collection: one collection; the second is told to come back, and another fee of the batch goes through at once', async () => {
    const { batch, fees } = await batchOf(2);
    const [at, go] = [deferred(), deferred()];
    w.hook('createCollection', { before: () => (at.release(), go.wait) });
    const a = { feeItemId: fees[0]!, ...contact('Payer One') };
    const b = { feeItemId: fees[1]!, ...contact('Payer Two') };
    const first = collect(w, batch, [a]);
    await at.wait;
    await db.transaction((tx) => tx.query('select 1 from org.fee_batch where id = $1 for update', [batch]));
    await expect(collect(w, batch, [a])).rejects.toMatchObject({ ...BUSY, extra: { feeItemId: fees[0], linked: 0 } });
    expect(w.calls.createCollection).toBe(1);
    expect((await collect(w, batch, [b])).items).toHaveLength(1);
    go.release();
    await first;
    expect(w.calls.createCollection).toBe(2);
    expect(w.collections()).toBe(2);
    expect(w.pages()).toBe(2);
  });

  const collectionStops: [string, (x: World) => void, { creates: number }][] = [
    ['after the claim, before the provider is asked', (x) => x.hook('createCollection', { before: stop }), { creates: 2 }],
    ['after the provider made it, its answer lost', (x) => x.loseNextCollection(), { creates: 2 }],
    ['after it was recorded, before it was linked', (x) => x.hook('createCollection', { after: stop }), { creates: 2 }],
  ];
  it.each(collectionStops)('a stop at the collection %s: a repeat waits, then one collection and one page', async (_name, arrange, want) => {
    const { batch, fees } = await batchOf(1);
    const f = { feeItemId: fees[0]!, ...contact() };
    arrange(w);
    await expect(collect(w, batch, [f])).rejects.toThrow();
    expect(await collectionsOf(fees[0]!)).toEqual([]);
    await expect(collect(w, batch, [f])).rejects.toMatchObject({ ...BUSY, extra: { feeItemId: fees[0] } });
    expect(w.calls.createCollection).toBe(1);
    await age(fees[0]!);
    expect((await collect(w, batch, [f])).items).toHaveLength(1);
    expect(w.calls.createCollection).toBe(want.creates);
    expect(w.collections()).toBe(1);
    expect(await collectionsOf(fees[0]!)).toHaveLength(1);
    expect(w.pages()).toBe(1);
  });

  it('a refusal of the collection by the provider ends the claim: a repeat asks again at once', async () => {
    const { batch, fees } = await batchOf(1);
    const f = { feeItemId: fees[0]!, ...contact() };
    w.hook('createCollection', { before: () => Promise.reject(new InstitutionBankingError('VALIDATION_FAILED', 'refused')) });
    await expect(collect(w, batch, [f])).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expect((await collect(w, batch, [f])).items).toHaveLength(1);
    expect(w.collections()).toBe(1);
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

  it('while another fee of the batch is out at the provider, a stopped fee is resolved and gets its page at once', async () => {
    const { batch, fees } = await batchOf(2);
    const f = { feeItemId: fees[0]!, ...contact() };
    w.hook('createPaymentPage', { before: stop });
    await expect(collect(w, batch, [f])).rejects.toThrow('stopped');
    await age(fees[0]!);
    const [at, go] = [deferred(), deferred()];
    w.hook('createPaymentPage', { after: () => (at.release(), go.wait) });
    const second = collect(w, batch, [{ feeItemId: fees[1]!, ...contact('Payer Two') }]);
    await at.wait;
    expect((await collect(w, batch, [f])).items).toHaveLength(1);
    expect(w.calls.findPaymentPage).toBe(1);
    expect(await cases(fees[0]!)).toEqual([]);
    go.release();
    expect((await second).items).toHaveLength(1);
    expect(w.pages()).toBe(2);
  });

  it('a page linked to one fee is never answered for another: a case, and no address', async () => {
    const { batch, fees } = await batchOf(2);
    const c = contact();
    const page = (await collect(w, batch, [{ feeItemId: fees[0]!, ...c }])).items[0]!.paymentUrl;
    // A provider that answers the first fee's page again for the second.
    const port = (Reflect.get(w.svc, 'd') as { registry: { resolve: () => InstitutionBankingPort } }).registry.resolve();
    const intentRef = (await links(fees[0]!))[0]!;
    const same = new Proxy(port, { get: (t, n) => (n === 'createPaymentPage' ? async () => ({ intentRef, paymentUrl: page }) : (Reflect.get(t, n) as unknown)) });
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

  describe('another fee is claimed while this fee\'s list is about to be read', () => {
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

    it.each([['the same name and email', 'Dana Levi'], ['another contact', 'Payer Two']])('and linked, with %s: each fee gets a page of its own and there is no case', async (_name, name) => {
      const s = await between(async (batch, other) => void (await collect(w, batch, [{ feeItemId: other, ...contact(name) }])));
      expect((await collect(w, s.batch, [s.f])).items).toHaveLength(1);
      expect(await cases(s.a)).toEqual([]);
      expect(w.pages()).toBe(2);
      expect(await links(s.a)).not.toEqual(await links(s.b));
    });

    it.each([['the same name and email', 'Dana Levi'], ['another contact', 'Payer Two']])('and its page is made but not linked yet, with %s: both fees go through at once', async (_name, name) => {
      const go = deferred();
      let other: Promise<unknown> | undefined;
      const s = await between(async (batch, b) => {
        const at = deferred();
        w.hook('createPaymentPage', { after: () => (at.release(), go.wait) });
        other = collect(w, batch, [{ feeItemId: b, ...contact(name) }]);
        await at.wait;
      });
      expect((await collect(w, s.batch, [s.f])).items).toHaveLength(1);
      expect(await cases(s.a)).toEqual([]);
      expect(await links(s.a)).toHaveLength(1);
      go.release();
      await other;
      expect(await links(s.b)).toHaveLength(1);
      expect(await links(s.a)).not.toEqual(await links(s.b));
      expect(await cases(s.b)).toEqual([]);
      expect(w.pages()).toBe(2);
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

  it.each([['one request', false], ['two requests', true]])('two fees of one batch with one payer, in %s: two collections, two addresses and no case; each payment marks its own fee', async (_name, apart) => {
    const { batch, fees } = await batchOf(2);
    const c = contact();
    const [a, b] = [{ feeItemId: fees[0]!, ...c }, { feeItemId: fees[1]!, ...c }];
    const items = apart ? [...(await collect(w, batch, [a])).items, ...(await collect(w, batch, [b])).items] : (await collect(w, batch, [a, b])).items;
    expect(items.map((i) => i.feeItemId)).toEqual(fees);
    expect(items[0]!.paymentUrl).not.toBe(items[1]!.paymentUrl);
    expect(w.collections()).toBe(2);
    expect(w.pages()).toBe(2);
    expect((await collectionsOf(fees[0]!))[0]).not.toBe((await collectionsOf(fees[1]!))[0]);
    expect([...(await cases(fees[0]!)), ...(await cases(fees[1]!))]).toEqual([]);
    expect(await w.pay((await links(fees[0]!))[0]!)).toEqual({ marked: 1, cases: 0 });
    expect([await feeStatus(fees[0]!), await feeStatus(fees[1]!)]).toEqual(['paid', 'due']);
    expect(await w.pay((await links(fees[1]!))[0]!)).toEqual({ marked: 1, cases: 0 });
    expect([await feeStatus(fees[0]!), await feeStatus(fees[1]!)]).toEqual(['paid', 'paid']);
    expect([...(await cases(fees[0]!)), ...(await cases(fees[1]!))]).toEqual([]);
  });

  it('one payer in two batches: a page for each fee', async () => {
    const [one, two] = [await batchOf(1), await batchOf(1)];
    const c = contact();
    const first = (await collect(w, one.batch, [{ feeItemId: one.fees[0]!, ...c }])).items[0]!.paymentUrl;
    expect((await collect(w, two.batch, [{ feeItemId: two.fees[0]!, ...c }])).items[0]!.paymentUrl).not.toBe(first);
    expect(w.collections()).toBe(2);
    expect(w.pages()).toBe(2);
  });

  it('a fee linked in its batch\'s collection keeps that page and is read there, with no collection of its own; a new fee of the batch gets its own', async () => {
    const { batch, fees } = await batchOf(2);
    const c = contact();
    const { collectionRef } = await w.port.createCollection({ entityRef: w.entityRef, title: `Trip (${batch.slice(-8)})`, amount: money(25_000n, 'USD'), idempotencyKey: `us-fee-batch:${batch}` });
    const page = await w.port.createPaymentPage({ collectionRef, funder: c, idempotencyKey: `us-fee-item:${fees[0]}` });
    for (const [type, id, external] of [['fee_batch_us_collection', batch, collectionRef], ['fee_item_us_intent', fees[0], page.intentRef]]) await db.query('insert into ops.external_ref (entity_type, entity_id, provider, external_id) values ($1, $2, $3, $4)', [type, id, PROVIDER, external]);
    const out = await collect(w, batch, [{ feeItemId: fees[0]!, ...c }, { feeItemId: fees[1]!, ...c }]);
    expect(out.items[0]!.paymentUrl).toBe(page.paymentUrl);
    expect(out.items[1]!.paymentUrl).not.toBe(page.paymentUrl);
    expect(await collectionsOf(fees[0]!)).toEqual([]);
    expect(w.calls.createCollection).toBe(1);
    expect(w.calls.createPaymentPage).toBe(1);
    // The adapter that remembers no key reads the page from the batch collection's list, among the pages of other fees.
    if (kind === 'crowded') await db.query('delete from ops.vendor_idempotency where key = $1', [`intent:us-fee-item:${fees[0]}`]);
    expect((await collect(w, batch, [{ feeItemId: fees[0]!, ...c }])).items[0]!.paymentUrl).toBe(page.paymentUrl);
    await expect(collect(w, batch, [{ feeItemId: fees[0]!, ...contact('Another Payer') }])).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', extra: { reason: 'other_contact' } });
    expect(w.calls.createCollection).toBe(1);
    expect(w.pages()).toBe(2);
    expect(await cases(fees[0]!)).toEqual([]);
  });

  describe('a request starts no further fee once 20 seconds have passed', () => {
    const payers = (fees: string[]) => fees.map((id, i) => ({ feeItemId: id, ...contact(`Payer ${i}`) }));

    it('answers 503 naming the first fee without a page, with `linked` and one audit row; a repeat finishes with one page a fee', async () => {
      const { batch, fees } = await batchOf(4);
      const all = payers(fees);
      w.time.page = 10_000;
      await expect(collect(w, batch, all)).rejects.toMatchObject({ ...BUSY, extra: { feeItemId: fees[2], linked: 2 } });
      expect(await audits(batch)).toEqual([{ batchId: batch, items: 4, linked: 2 }]);
      expect(await Promise.all(fees.map(async (x) => (await links(x)).length))).toEqual([1, 1, 0, 0]);
      expect(w.collections()).toBe(2);
      expect((await collect(w, batch, all)).items).toHaveLength(4);
      expect(w.pages()).toBe(4);
      expect(w.collections()).toBe(4);
      expect(await Promise.all(fees.map(async (x) => (await links(x)).length))).toEqual([1, 1, 1, 1]);
    });

    it('still reads a linked fee listed before the next one without a page, so the 503 never names a fee that has one', async () => {
      const { batch, fees } = await batchOf(3);
      const all = payers(fees);
      await collect(w, batch, [all[1]!]);
      w.time.page = 30_000;
      await expect(collect(w, batch, all)).rejects.toMatchObject({ ...BUSY, extra: { feeItemId: fees[2], linked: 2 } });
    });

    it('goes on while less than that has passed', async () => {
      const { batch, fees } = await batchOf(4);
      w.time.page = 6_000; // the fourth fee starts after 18 seconds
      expect((await collect(w, batch, payers(fees))).items).toHaveLength(4);
    });

    it('still gives one more fee its page, also when the time is gone before the first: every repeat moves on', async () => {
      const { batch, fees } = await batchOf(3);
      const all = payers(fees);
      w.time.account = 60_000;
      await expect(collect(w, batch, all)).rejects.toMatchObject({ ...BUSY, extra: { feeItemId: fees[1], linked: 1 } });
      await expect(collect(w, batch, all)).rejects.toMatchObject({ ...BUSY, extra: { feeItemId: fees[2], linked: 2 } });
      expect((await collect(w, batch, all)).items).toHaveLength(3);
      expect(w.pages()).toBe(3);
    });
  });
});
