// T-1458 (TST-WAL-002, TST-WAL-003; REQ-WAL-002, REQ-WAL-003) on real Postgres. R7: two processes (two `club_app` connection pools, so two
// transactions that really overlap) share one key. PGlite is one connection and cannot overlap them.
//   1. `PostgresVendorKeyLedger.putIfAbsent` is the claim: of two concurrent calls on a fresh key exactly one is true.
//   2. Two `CrowdedHostedFunding` routers, one per ledger, over one FakeCrowded: for one key and one owner, started together, the fake
//      holds one intent, every answer that is a load carries the same load id, any other answer is PROVIDER_UNAVAILABLE, and a retry replays.
// Runs only when TEST_PG_URL (owner: the schema check) and TEST_PG_URL_APP (`club_app`: the ledgers under test) name a migrated Postgres 16;
// see handoff/desktop/T-1458-funding-make-race.md. A skip is a failure there. Every key, and the ledger's provider name, is random per run, so
// a rerun on one database does not meet the last run's rows.
import { randomBytes } from 'node:crypto';
import { CrowdedClient, CrowdedHostedFunding, CrowdedMemberAccounts, CrowdedPerDiemAccounts, FakeCrowded, InMemoryKeyLedger } from '@zuz/adapters';
import { money } from '@zuz/domain';
import type { Load } from '@zuz/ports';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import { PostgresVendorKeyLedger } from './crowded-keys.ts';

const ownerUrl = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = ownerUrl && appUrl ? describe : describe.skip;
const TOKEN = 'crowded_test_token_not_a_secret';
const MAC_KEY = 'test-only-mac-key-not-a-secret-0123456789';
const rnd = () => randomBytes(6).toString('hex');
const PAIRS = 20;
const KEYS = 10;

run('one key, one Crowded intent, across two processes on real Postgres (T-1458)', () => {
  let ownerDb: PgDatabase;
  let dbA: PgDatabase;
  let dbB: PgDatabase;

  beforeAll(async () => {
    ownerDb = createPgDatabase(ownerUrl!, { max: 2 });
    dbA = createPgDatabase(appUrl!, { max: 4, statementTimeoutMs: 20_000 });
    dbB = createPgDatabase(appUrl!, { max: 4, statementTimeoutMs: 20_000 });
    for (const db of [dbA, dbB]) expect((await db.query<{ u: string }>('select current_user as u')).rows[0]!.u).toBe('club_app');
    expect((await ownerDb.query<{ n: string }>(`select count(*)::text as n from information_schema.tables where table_schema = 'ops' and table_name = 'vendor_idempotency'`)).rows[0]!.n).toBe('1');
  }, 60_000);
  afterAll(async () => {
    await ownerDb.close();
    await dbA.close();
    await dbB.close();
  });

  // A provider name of its own per run: FakeCrowded numbers its ids from 1 every run, so a persistent `load:claim:<collection id>` of an
  // earlier run would otherwise be read as another key's claim on this run's collection.
  const provider = `crowded-t1458-${rnd()}`;
  const ledgers = () => [new PostgresVendorKeyLedger(dbA, provider), new PostgresVendorKeyLedger(dbB, provider)] as const;

  it('R7a: of two concurrent putIfAbsent on a fresh key exactly one is true, in each of 20 pairs', async () => {
    const [a, b] = ledgers();
    const run1 = rnd();
    for (let i = 0; i < PAIRS; i++) {
      const key = `chapter:r7a:${run1}:${i}:load:make:k:0`;
      const won = await Promise.all([a.putIfAbsent(key, { body: 'a'.repeat(64), result: { at: 'x' } }), b.putIfAbsent(key, { body: 'a'.repeat(64), result: { at: 'y' } })]);
      expect(won.filter(Boolean), `pair ${i}`).toHaveLength(1);
    }
  });

  it('R7b: two routers on two ledgers, one fresh key and owner at a time: one intent, one load id, the loser retryable and then replayed', async () => {
    const fake = new FakeCrowded({ token: TOKEN, pageSize: 2 });
    const chapter = fake.seedChapter('Home A');
    const client = new CrowdedClient({ baseUrl: 'https://sandbox.fake.invalid/api/v1', token: TOKEN, fetch: fake.fetch });
    const perDiem = new CrowdedPerDiemAccounts({ client, hmacKey: MAC_KEY, ledger: new InMemoryKeyLedger() });
    const [la, lb] = ledgers();
    const base = { client, hmacKey: MAC_KEY, achHoldDays: 3, redirectHosts: ['app.example'] };
    const routers = [new CrowdedHostedFunding({ ...base, ledger: la }), new CrowdedHostedFunding({ ...base, ledger: lb })] as const;
    const amount = money(10_000n, 'USD');
    const hosted = { payerIp: '203.0.113.7', userConsented: true } as const;
    const run2 = rnd();
    for (let i = 0; i < KEYS; i++) {
      const o = await perDiem.openAccount(
        { subjectId: `enrol-${run2}-${i}`, homeRef: `h:${chapter}`, owner: { firstName: 'Dovid', lastName: 'Levi', email: `r7-${run2}-${i}@example.test`, mobile: `+1415555${String(1000 + i)}`, dateOfBirth: '2004-04-17' } },
        `open-key-${run2}-${i}`,
      );
      const key = `r7-${run2}-${i}`;
      const before = fake.count('intents');
      const start = (r: CrowdedHostedFunding) => r.createLoad({ customerId: o.ownerRef, method: 'hosted', amount, hosted }, key);
      const settled = await Promise.allSettled([start(routers[0]), start(routers[1])]);
      const loads: Load[] = [];
      for (const s of settled) if (s.status === 'fulfilled') loads.push(s.value);
      const refused: { code?: string }[] = [];
      for (const s of settled) if (s.status === 'rejected') refused.push(s.reason as { code?: string });
      expect(fake.count('intents') - before, `key ${i}: intents`).toBe(1);
      expect(loads.length, `key ${i}: at least one load`).toBeGreaterThanOrEqual(1);
      expect(new Set(loads.map((l) => l.loadId)).size, `key ${i}: one load id`).toBe(1);
      for (const r of refused) expect(r.code, `key ${i}: a refusal is retryable`).toBe('PROVIDER_UNAVAILABLE');
      // A retry of either router replays the winner.
      for (const r of routers) expect((await start(r)).loadId, `key ${i}: replay`).toBe(loads[0]!.loadId);
      expect(fake.count('intents') - before, `key ${i}: intents after the replays`).toBe(1);
    }
  });

  it('T-2050: two member adapters on two ledgers, two parties and one mobile at once: one contact and account, the other DUPLICATE_MOBILE', async () => {
    const fake = new FakeCrowded({ token: TOKEN });
    const chapterId = fake.seedChapter('Platform');
    const client = new CrowdedClient({ baseUrl: 'https://sandbox.fake.invalid/api/v1', token: TOKEN, fetch: fake.fetch });
    const adapters = ledgers().map((ledger) => new CrowdedMemberAccounts({ client, chapterId, hmacKey: MAC_KEY, ledger }));
    const run3 = rnd();
    for (let i = 0; i < KEYS; i++) {
      // The mobile and the parties are new on every run and pair: the ledger keeps its rows.
      const mobile = `+1${BigInt(`0x${run3}`).toString().slice(0, 9)}${i}`;
      const settled = await Promise.allSettled(adapters.map((a, n) => a.ensureAccount({ partyId: `p-${run3}-${i}-${n}`, firstName: 'Sarah', lastName: 'Cohen', email: `m${n}-${run3}-${i}@example.test`, mobile }, `ensure-${run3}-${i}-${n}`)));
      expect(settled.map((s) => s.status).sort(), `pair ${i}`).toEqual(['fulfilled', 'rejected']);
      expect(settled.find((s) => s.status === 'rejected'), `pair ${i}`).toMatchObject({ reason: { code: 'DUPLICATE_MOBILE' } });
      expect([fake.count('contacts'), fake.count('accounts')], `pair ${i}`).toEqual([i + 1, i + 1]);
    }
  });

  it('T-2051: a mobile released on one pool, then claimed by two parties on two pools at once: one is bound', async () => {
    const fake = new FakeCrowded({ token: TOKEN });
    const chapterId = fake.seedChapter('Platform');
    const refusing = (async (url: string, init?: RequestInit) => (init?.method === 'POST' && String(url).endsWith('/contacts') ? new Response('{}', { status: 422 }) : fake.fetch(url, init))) as typeof fake.fetch;
    const make = (ledger: PostgresVendorKeyLedger, fetch: typeof fake.fetch) => new CrowdedMemberAccounts({ client: new CrowdedClient({ baseUrl: 'https://sandbox.fake.invalid/api/v1', token: TOKEN, fetch }), chapterId, hmacKey: MAC_KEY, ledger });
    // A provider name of its own: this fake numbers its contacts from 1 again, and a contact has one owner in a ledger (T-2051).
    const [la, lb] = [new PostgresVendorKeyLedger(dbA, `${provider}-release`), new PostgresVendorKeyLedger(dbB, `${provider}-release`)];
    const run4 = rnd();
    for (let i = 0; i < KEYS; i++) {
      const mobile = `+2${BigInt(`0x${run4}`).toString().slice(0, 9)}${i}`;
      const who = (n: string) => ({ partyId: `p-${run4}-${i}-${n}`, firstName: 'Sarah', lastName: 'Cohen', email: `${n}-${run4}-${i}@example.test`, mobile });
      await expect(make(la, refusing).ensureAccount(who('a'), `ensure-${run4}-${i}-a`)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
      expect(await make(lb, fake.fetch).releaseMobile({ partyId: who('a').partyId, mobile }), `pair ${i}`).toEqual({ released: true });
      const settled = await Promise.allSettled([make(la, fake.fetch).ensureAccount(who('b'), `ensure-${run4}-${i}-b`), make(lb, fake.fetch).ensureAccount(who('c'), `ensure-${run4}-${i}-c`)]);
      expect(settled.map((s) => s.status).sort(), `pair ${i}`).toEqual(['fulfilled', 'rejected']);
      expect(settled.find((s) => s.status === 'rejected'), `pair ${i}`).toMatchObject({ reason: { code: 'DUPLICATE_MOBILE' } });
      expect(fake.count('contacts'), `pair ${i}`).toBe(i + 1);
    }
  });
});
