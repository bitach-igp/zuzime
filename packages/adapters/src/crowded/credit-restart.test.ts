// The Crowded wallet credit over a store that never changes a written key (T-2006, REQ-WAL-003, TST-WAL-003). A "process" is a new
// `CrowdedFunding` over one shared ledger and one fake vendor; it can die, or wait, right after any write or vendor call. Made-up data
// only. T-2111: an attempt that recorded neither a send nor a refusal is closed by the next key, the load is read before a send, and a
// load has one release in all: only the key that claimed it sends it, under the one wire key the claim names.
import { describe, expect, it } from 'vitest';
import { money } from '@zuz/domain';
import { InstitutionBankingError, type CreditResult } from '@zuz/ports';
import { bookWireKey } from './book.ts';
import { CrowdedClient } from './client.ts';
import { FakeCrowded } from './fake-crowded.ts';
import { CrowdedFunding } from './funding.ts';
import { InMemoryKeyLedger, type KeyLedger } from './institution-banking.ts';
import { CrowdedMemberAccounts } from './member-accounts.ts';
import { CrowdedMirror } from './mirror.ts';

const TOKEN = 'crowded_test_token_not_a_secret';
const BASE = 'https://sandbox.fake.invalid/api/v1';
const MAC_KEY = 'test-only-mac-key-not-a-secret-0123456789';
const KEY = 'wf-restart-0001:credit:1';
const KEY2 = 'wf-restart-0001:credit:2';
const amount = money(10_000n, 'USD');
type Entry = { body: string; result: unknown };

/** The Postgres store's rule: a written key is never changed, another body under it is a conflict. Values are copies. */
class FirstWriteLedger implements KeyLedger {
  private readonly m = new Map<string, Entry>();
  async get(key: string) {
    return structuredClone(this.m.get(key));
  }
  async putIfAbsent(key: string, entry: Entry) {
    if (this.m.has(key)) return false;
    this.m.set(key, structuredClone(entry));
    return true;
  }
  async put(key: string, entry: Entry) {
    if (!(await this.putIfAbsent(key, entry)) && this.m.get(key)!.body !== entry.body) throw new InstitutionBankingError('IDEMPOTENCY_CONFLICT', 'Idempotency key reused with a different body');
  }
}

interface Hooks {
  /** Dies right after the step for which this answers true: a ledger write (`write <key>`) or a vendor call (`call <method> <path>`). */
  dieAfter?: (step: string, n: number) => boolean;
  /** Runs before the ledger write of `key`. */
  before?: (key: string) => Promise<void>;
  /** Runs right after a step, before the process goes on. */
  after?: (step: string, n: number) => Promise<void>;
  /** Runs when a vendor call leaves the process and has not reached the vendor. */
  inFlight?: (method: string, path: string) => Promise<void>;
}

/** Rewrites what the vendor answers to every process: a read or an answer that is behind what the vendor did. */
type Rewrite = (method: string, path: string, body: Json) => unknown;
type Json = { data: unknown };

/** `older`: an earlier load of the chapter is paid and still held, so a release covers it before the load under test. */
async function world(fundHolding: boolean, shared: KeyLedger = new FirstWriteLedger(), older = false) {
  const clock = { t: new Date('2026-11-03T09:00:00Z') };
  const fake = new FakeCrowded({ token: TOKEN, pageSize: 2, now: () => clock.t });
  const chapterId = fake.seedChapter();
  fake.fundHolding = fundHolding;
  if (!fundHolding) fake.setChecking(chapterId, 1_000_000n);
  const members = new CrowdedMemberAccounts({ client: new CrowdedClient({ baseUrl: BASE, token: TOKEN, fetch: fake.fetch }), chapterId, hmacKey: MAC_KEY, ledger: new InMemoryKeyLedger(), now: () => clock.t });
  const contactOf = async (partyId: string) => (await members.ensureAccount({ partyId, firstName: 'Payer', lastName: 'Test', email: `${partyId}@example.test`, mobile: '+14155551000' }, `ensure-${partyId}`)).contactRef;

  const vendor: { rewrite?: Rewrite | undefined } = {};
  const process = (hooks: Hooks = {}) => {
    const steps: string[] = [];
    let dead = false;
    const alive = () => {
      if (dead) throw new Error('the process is dead');
    };
    const step = async (name: string) => {
      const n = steps.push(name);
      if (hooks.dieAfter?.(name, n)) {
        dead = true;
        alive();
      }
      await hooks.after?.(name, n);
    };
    const write = async <T>(key: string, fn: () => Promise<T>): Promise<T> => {
      await hooks.before?.(key);
      alive();
      const out = await fn();
      await step(`write ${key}`);
      return out;
    };
    const ledger: KeyLedger = {
      get: async (k) => (alive(), shared.get(k)),
      put: (k, e) => write(k, () => shared.put(k, e)),
      ...(shared.putIfAbsent ? { putIfAbsent: (k: string, e: Entry) => write(k, () => shared.putIfAbsent!(k, e)) } : {}),
    };
    const fetch: typeof globalThis.fetch = async (url, init) => {
      alive();
      const method = init?.method ?? 'GET';
      const path = new URL(String(url)).pathname;
      await hooks.inFlight?.(method, path);
      let res = await fake.fetch(url, init);
      if (vendor.rewrite && res.ok) res = new Response(JSON.stringify(vendor.rewrite(method, path, (await res.json()) as Json)), { status: res.status, headers: { 'content-type': 'application/json' } });
      await step(`call ${method} ${path}`);
      return res;
    };
    const client = new CrowdedClient({ baseUrl: BASE, token: TOKEN, fetch });
    const adapter = new CrowdedFunding({ client, chapterId, hmacKey: MAC_KEY, ledger, achHoldDays: 3, redirectHosts: ['app.example'], contactOf, now: () => clock.t, credit: { mirror: new CrowdedMirror({ client, chapterId }), fundHolding } });
    return { adapter, steps };
  };

  const m = await members.ensureAccount({ partyId: 'm1', firstName: 'Member', lastName: 'Test', email: 'm1@example.test', mobile: '+14155561001', dateOfBirth: '1990-01-01' }, 'ensure-member-1');
  if (!('accountRef' in m)) throw new Error('no account');
  const setup = process().adapter;
  if (older) {
    const first = await setup.createLoad({ customerId: 'c1', method: 'hosted', amount, hosted: { payerIp: '203.0.113.7', userConsented: true } }, 'restart-load-0');
    fake.payIntent(`${chapterId}:-:${first.loadId.split(':')[2]!}`, 'card');
  }
  const load = await setup.createLoad({ customerId: 'c1', method: 'hosted', amount, hosted: { payerIp: '203.0.113.7', userConsented: true } }, 'restart-load-1');
  const paymentId = fake.payIntent(`${chapterId}:-:${load.loadId.split(':')[2]!}`, 'card');
  const input = { loadId: load.loadId, accountRef: m.accountRef, amount };
  const credit = (key = KEY, p = process()) => p.adapter.creditWallet!(input, key);
  const bookPosts = () => fake.calls.filter((c) => c.method === 'POST' && c.path === `/chapters/${chapterId}/payments`).length;
  const freeze = (status: 'Frozen' | 'Open') => fake.setAccountStatus(fake.walletId(fake.contactId('+14155561001')), status);
  return { fake, chapterId, process, credit, input, bookPosts, freeze, paymentId, vendor };
}
type World = Awaited<ReturnType<typeof world>>;

const answer = (p: Promise<CreditResult>) => p.then((v) => v, () => 'threw' as const);
/** The same key asked by fresh processes until it has a final answer. */
async function settled(w: World, key = KEY): Promise<CreditResult> {
  let r: CreditResult = { status: 'pending' };
  for (let i = 0; i < 3 && r.status === 'pending'; i++) r = await w.credit(key);
  return r;
}

/** Runs `scenario` once per step of a clean call, the first process dying after that step; the next ones finish. */
async function everyRestart(make: () => Promise<World>, check: (w: World, final: CreditResult, at: string) => Promise<void> | void) {
  const clean = await make();
  const p = clean.process();
  await clean.credit(KEY, p);
  expect(p.steps.length).toBeGreaterThan(3);
  for (let k = 1; k <= p.steps.length; k++) {
    const w = await make();
    const dying = w.process({ dieAfter: (_s, n) => n === k });
    await answer(w.credit(KEY, dying));
    const at = `died after step ${k}: ${dying.steps.at(-1)}`;
    await check(w, await settled(w), at);
  }
}

describe('CrowdedFunding wallet credit over a first-write-wins ledger (T-2006, TST-WAL-003)', () => {
  it.each([true, false])('fundHolding %s: a restart after any write or vendor call ends credited, with one release and one book payment in all', async (holding) => {
    await everyRestart(
      () => world(holding),
      async (w, final, at) => {
        expect(final, at).toEqual({ status: 'credited' });
        expect(w.fake.releaseRequests, at).toBe(holding ? 1 : 0);
        expect(w.bookPosts(), at).toBe(1);
        const calls = w.fake.calls.length;
        expect(await w.credit(KEY), at).toEqual({ status: 'credited' });
        expect(w.fake.calls.length, at).toBe(calls);
        expect(await w.credit('wf-restart-other:credit:1'), at).toEqual({ status: 'credited' });
        expect(w.bookPosts(), at).toBe(1);
      },
    );
  });

  it('a refused account: a restart at any step ends with the same refusal, and it stays after the account opens again', async () => {
    await everyRestart(
      async () => {
        const w = await world(true);
        w.freeze('Frozen');
        return w;
      },
      async (w, final, at) => {
        expect(final, at).toEqual({ status: 'refused', reasonCode: 'ACCOUNT_UNAVAILABLE' });
        w.freeze('Open');
        expect(await w.credit(KEY), at).toEqual(final);
        expect(w.fake.releaseRequests, at).toBe(0);
        expect(w.bookPosts(), at).toBe(0);
      },
    );
  });

  it('a refused book payment: a restart at any step ends with the same refusal, one payment, and the next key credits', async () => {
    await everyRestart(
      async () => {
        const w = await world(false);
        w.fake.setChecking(w.chapterId, 0n);
        return w;
      },
      async (w, final, at) => {
        expect(final, at).toEqual({ status: 'refused', reasonCode: 'INSUFFICIENT_FUNDS' });
        expect(w.bookPosts(), at).toBe(1);
        w.fake.setChecking(w.chapterId, 50_000n);
        expect(await w.credit(KEY2), at).toEqual({ status: 'credited' });
        expect(await w.credit(KEY), at).toEqual(final);
        expect(w.bookPosts(), at).toBe(2);
      },
    );
  });

  it('a release refusal that was recorded before the process died is given again, with no second release', async () => {
    const w = await world(true);
    w.fake.rejectNextRelease('AccountFrozen');
    await answer(w.credit(KEY, w.process({ dieAfter: (s) => s.startsWith('write credit:book:') })));
    expect(await w.credit(KEY)).toEqual({ status: 'refused', reasonCode: 'ACCOUNT_UNAVAILABLE' });
    expect(w.fake.releaseRequests).toBe(1);
    expect(w.bookPosts()).toBe(0);
  });

  it('another key takes a recorded refusal as the earlier attempt\'s answer and credits', async () => {
    const w = await world(true);
    w.fake.rejectNextRelease('AccountFrozen');
    await answer(w.credit(KEY, w.process({ dieAfter: (s) => s.startsWith('write credit:book:') })));
    expect(await w.credit(KEY2)).toEqual({ status: 'credited' });
    expect(await w.credit(KEY)).toEqual({ status: 'refused', reasonCode: 'ACCOUNT_UNAVAILABLE' });
    expect(w.bookPosts()).toBe(1);
  });

  it('a release recorded as done is not looked for or sent again', async () => {
    const w = await world(true);
    expect(await answer(w.credit(KEY, w.process({ dieAfter: (s) => s.startsWith('write credit:released:') })))).toBe('threw');
    const next = w.process();
    expect(await w.credit(KEY, next)).toEqual({ status: 'credited' });
    expect(next.steps.filter((s) => /release-funds|collect-payments/.test(s))).toEqual([]);
  });

  it('a key that died before its attempt was claimed looks at the load again: a returned load is refused with no money call', async () => {
    const w = await world(true);
    await answer(w.credit(KEY, w.process({ dieAfter: (s) => s.startsWith('write credit:key:') })));
    w.fake.returnPayment(w.paymentId);
    expect(await w.credit(KEY)).toEqual({ status: 'refused', reasonCode: 'NOT_SUCCEEDED' });
    expect(w.fake.releaseRequests).toBe(0);
    expect(w.bookPosts()).toBe(0);
  });

  it('a credited load answers credited for a new key, also once its payment reads returned', async () => {
    const w = await world(true);
    expect(await w.credit(KEY)).toEqual({ status: 'credited' });
    w.fake.returnPayment(w.paymentId);
    expect(await w.credit(KEY2)).toEqual({ status: 'credited' });
    expect(w.bookPosts()).toBe(1);
  });

  it('another key reads the earlier payment back by its memo and records what became of it', async () => {
    const w = await world(false);
    w.fake.loseNextResponse();
    expect(await w.credit(KEY)).toEqual({ status: 'pending' });
    expect(await w.credit(KEY2)).toEqual({ status: 'credited' });
    expect(await w.credit(KEY)).toEqual({ status: 'credited' });
    expect(w.bookPosts()).toBe(1);
  });

  it('a new key on a returned load is refused NOT_SUCCEEDED while an earlier attempt is still open', async () => {
    const w = await world(false);
    w.fake.loseNextResponse();
    expect(await w.credit(KEY)).toEqual({ status: 'pending' });
    w.fake.returnPayment(w.paymentId);
    expect(await w.credit(KEY2)).toEqual({ status: 'refused', reasonCode: 'NOT_SUCCEEDED' });
    expect(w.bookPosts()).toBe(1);
  });

  it('a key stays bound to its first call in another process', async () => {
    const w = await world(false);
    w.fake.loseNextResponse();
    expect(await w.credit(KEY)).toEqual({ status: 'pending' });
    expect(await w.process().adapter.creditWallet!({ ...w.input, accountRef: 'a:999999' }, KEY)).toEqual({ status: 'credited' });
    expect(w.bookPosts()).toBe(1);
  });

  it.each([true, false])('fundHolding %s: two adapters over one ledger, one load, two keys at once: one book payment', async (holding) => {
    const w = await world(holding);
    const both = await Promise.all([w.credit(KEY), w.credit(KEY2)]);
    expect(w.bookPosts()).toBe(1);
    expect(w.fake.releaseRequests).toBe(holding ? 1 : 0);
    expect(both.map((r) => r.status)).toContain('credited');
    // The key that claimed first is credited, or was closed by the other before it could send (T-2111).
    const finals = [await settled(w, KEY), await settled(w, KEY2)];
    expect(finals).toContainEqual({ status: 'credited' });
    for (const f of finals) expect([{ status: 'credited' }, { status: 'refused', reasonCode: 'NOT_SENT' }]).toContainEqual(f);
    expect(w.bookPosts()).toBe(1);
  });

  it('a key that lost the claim to another one takes its turn once that one is refused', async () => {
    const w = await world(false);
    w.freeze('Frozen');
    let first: Promise<CreditResult> | undefined;
    // The first key claims the attempt between the second key's look at the free place and its claim.
    const second = w.process({
      before: async (k) => {
        if (k.startsWith('credit:slot:') && !first) await (first = w.credit(KEY));
      },
    });
    expect(await w.credit(KEY2, second)).toEqual({ status: 'refused', reasonCode: 'ACCOUNT_UNAVAILABLE' });
    expect(await first).toEqual({ status: 'refused', reasonCode: 'ACCOUNT_UNAVAILABLE' });
    expect(w.bookPosts()).toBe(0);
  });

  it('one key in two processes: a refusal recorded first stops the other one from booking', async () => {
    const w = await world(false);
    let refusal: CreditResult | undefined;
    const sender = w.process({
      before: async (k) => {
        if (!k.startsWith('credit:book:') || refusal) return;
        w.freeze('Frozen');
        refusal = await w.credit(KEY);
        w.freeze('Open');
      },
    });
    expect(await w.credit(KEY, sender)).toEqual({ status: 'refused', reasonCode: 'ACCOUNT_UNAVAILABLE' });
    expect(refusal).toEqual({ status: 'refused', reasonCode: 'ACCOUNT_UNAVAILABLE' });
    expect(w.bookPosts()).toBe(0);
  });

  it('one key in two processes: the one that did not record the send reads the payment back and posts nothing', async () => {
    const w = await world(false);
    let other: CreditResult | undefined;
    const second = w.process({
      before: async (k) => {
        if (k.startsWith('credit:book:') && !other) other = await w.credit(KEY);
      },
    });
    expect(await w.credit(KEY, second)).toEqual({ status: 'credited' });
    expect(other).toEqual({ status: 'credited' });
    expect(w.bookPosts()).toBe(1);
  });

  it('one key in two processes: once one may send the book payment, the other cannot refuse the key', async () => {
    const w = await world(false);
    let other: CreditResult | undefined;
    // The second process reads the account before the first records that it sends, and answers after.
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let reached!: () => void;
    const atRefusal = new Promise<void>((r) => (reached = r));
    const late = w.process({
      before: async (k) => {
        if (!k.startsWith('credit:book:')) return;
        reached();
        await held;
      },
    });
    w.freeze('Frozen');
    const lateAnswer = w.credit(KEY, late);
    await atRefusal;
    w.freeze('Open');
    const sender = w.process({
      before: async (k) => {
        // Right after the send is recorded and the payment made, before the answer is written.
        if (k.startsWith('credit:credited:') && other === undefined) {
          release();
          other = await lateAnswer;
        }
      },
    });
    expect(await w.credit(KEY, sender)).toEqual({ status: 'credited' });
    expect(other).toEqual({ status: 'pending' });
    expect(await w.credit(KEY)).toEqual({ status: 'credited' });
    expect(w.bookPosts()).toBe(1);
  });

  it('a ledger with no putIfAbsent still credits once', async () => {
    const inner = new InMemoryKeyLedger();
    const w = await world(true, { get: (k) => inner.get(k), put: (k, e) => inner.put(k, e) });
    expect(await w.credit(KEY)).toEqual({ status: 'credited' });
    expect(await w.credit(KEY2)).toEqual({ status: 'credited' });
    expect(w.bookPosts()).toBe(1);
  });
});

const KEY3 = 'wf-restart-0001:credit:3';
const NOT_SENT: CreditResult = { status: 'refused', reasonCode: 'NOT_SENT' };
const NOT_SUCCEEDED: CreditResult = { status: 'refused', reasonCode: 'NOT_SUCCEEDED' };
const CREDITED: CreditResult = { status: 'credited' };

/** The steps of a clean call, with the places (counted from 1) of its claim and of its gate. */
async function places(holding: boolean) {
  const w = await world(holding);
  const p = w.process();
  await w.credit(KEY, p);
  const at = (prefix: string) => p.steps.findIndex((s) => s.startsWith(prefix)) + 1;
  const claim = at('write credit:slot:');
  const gate = at('write credit:book:');
  expect(claim).toBeGreaterThan(0);
  expect(gate).toBeGreaterThan(claim);
  const sent = p.steps.findIndex((s) => s.endsWith('/release-funds')) + 1;
  return { claim, gate, releaseClaimed: at('write credit:release:'), sent, released: at('write credit:released:'), steps: p.steps };
}

/** A process that runs `then` once, right after the first step that `when` names. */
function interrupted(w: World, when: (step: string, n: number) => boolean, then: () => Promise<void> | void) {
  let done = false;
  return w.process({
    after: async (s, n) => {
      if (done || !when(s, n)) return;
      done = true;
      await then();
    },
  });
}

/** The distinct wire keys `release-funds` was asked under, in the order first used. */
const wireKeys = (w: World) => [...new Set(w.fake.calls.filter((c) => c.method === 'POST' && c.path.endsWith('/release-funds')).map((c) => (c.body as { data: { idempotencyKey: string } }).data.idempotencyKey))];
const wireOf = (key: string) => bookWireKey('credit:release:', key);
const releases = (w: World) => w.fake.releaseCount(w.chapterId);

/** One release of held money under one wire key (none with fund holding off), and one book payment. */
function onceInAll(w: World, holding: boolean, at = '') {
  expect(releases(w), at).toBe(holding ? 1 : 0);
  expect(wireKeys(w), at).toHaveLength(holding ? 1 : 0);
  expect(w.bookPosts(), at).toBe(1);
}

const posts = (steps: string[]) => steps.filter((s) => s.startsWith('call POST'));
const PENDING: CreditResult = { status: 'pending' };
/** The payments read shows every payment released, or none. */
const shown =
  (isReleased: boolean): Rewrite =>
  (_m, path, body) =>
    path.endsWith('/collect-payments') ? { ...body, data: (body.data as object[]).map((row) => ({ ...row, isReleased })) } : body;

/** The vendor releases what it still holds, by no request of ours under any wire key of the credit. */
async function vendorReleases(w: World) {
  const held = w.fake.heldPool(w.chapterId);
  if (held <= 0n) return;
  await w.fake.fetch(`${BASE}/chapters/${w.chapterId}/payments/release-funds`, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ data: { amount: Number(held), idempotencyKey: crypto.randomUUID() } }) });
}

/**
 * A key waiting on a release another key claimed: it stays pending, sends and books nothing, and credits once the payment reads
 * released. The claim is `KEY`'s; `sent`: whether its one request had been made.
 */
async function waitsForRelease(w: World, key: string, sent: boolean, at = '') {
  const requests = sent ? 1 : 0;
  expect(await w.credit(key), at).toEqual(PENDING);
  expect(w.fake.releaseRequests, at).toBe(requests);
  expect(releases(w), at).toBe(requests);
  expect(wireKeys(w), at).toEqual(sent ? [wireOf(KEY)] : []);
  expect(w.bookPosts(), at).toBe(0);
  w.vendor.rewrite = undefined;
  await vendorReleases(w);
  const after = w.fake.releaseRequests;
  expect(await w.credit(key), at).toEqual(CREDITED);
  expect(w.fake.releaseRequests, at).toBe(after);
  expect(w.bookPosts(), at).toBe(1);
}
const MODES = [
  { holding: true, older: false },
  { holding: true, older: true },
  { holding: false, older: false },
];

describe('CrowdedFunding wallet credit: an earlier attempt of the load (T-2111, TST-WAL-003)', () => {
  it.each(MODES)('fundHolding $holding, older held load $older: an attempt that stopped at any step before its gate is closed by the next key, which credits once or waits for its release', async ({ holding, older }) => {
    const { claim, gate, releaseClaimed, sent, released } = await places(holding);
    for (let k = claim; k < gate; k++) {
      const w = await world(holding, new FirstWriteLedger(), older);
      const dying = w.process({ dieAfter: (_s, n) => n === k });
      await answer(w.credit(KEY, dying));
      const at = `died after step ${k}: ${dying.steps.at(-1)}`;
      const unrecorded = holding && k >= releaseClaimed && k < released;
      // The payment itself reads released once the request went out, unless the older load takes the release.
      const waits = unrecorded && (older || k < sent);
      if (waits) {
        expect(await w.credit(KEY2), at).toEqual(PENDING);
        expect(await w.credit(KEY), at).toEqual(NOT_SENT);
        await waitsForRelease(w, KEY2, k >= sent, at);
        continue;
      }
      expect(await w.credit(KEY2), at).toEqual(CREDITED);
      const calls = w.fake.calls.length;
      expect(await w.credit(KEY), at).toEqual(NOT_SENT);
      expect(w.fake.calls.length, at).toBe(calls);
      onceInAll(w, holding, at);
    }
  });

  it.each(MODES)('fundHolding $holding, older held load $older: an attempt still running at any step before its gate sends nothing once the next key has closed it', async ({ holding, older }) => {
    const { claim, gate, releaseClaimed, sent, released } = await places(holding);
    for (let k = claim; k < gate; k++) {
      const w = await world(holding, new FirstWriteLedger(), older);
      let later: CreditResult | undefined;
      let sentBefore = 0;
      const running: ReturnType<World['process']> = interrupted(w, (_s, n) => n === k, async () => {
        sentBefore = posts(running.steps).length;
        later = await w.credit(KEY2);
      });
      const earlier = await w.credit(KEY, running);
      const at = `waited after step ${k}: ${running.steps[k - 1]}`;
      expect(earlier, at).toEqual(NOT_SENT);
      expect(posts(running.steps), at).toHaveLength(sentBefore);
      expect(await w.credit(KEY), at).toEqual(NOT_SENT);
      const waits = holding && k >= releaseClaimed && k < released && (older || k < sent);
      expect(later, at).toEqual(waits ? PENDING : CREDITED);
      if (!waits) onceInAll(w, holding, at);
      // The earlier attempt's request went out and it recorded the release before it ended.
      else if (k >= sent) {
        expect(await w.credit(KEY2), at).toEqual(CREDITED);
        onceInAll(w, holding, at);
      } else await waitsForRelease(w, KEY2, false, at);
    }
  });

  it.each([true, false])('fundHolding %s: the next key comes between the last read of an attempt and its gate, and writes the gate first', async (holding) => {
    const w = await world(holding);
    let later: CreditResult | undefined;
    const running = w.process({
      before: async (k) => {
        if (k === `credit:book:${KEY}` && !later) later = await w.credit(KEY2);
      },
    });
    expect(await w.credit(KEY, running)).toEqual(NOT_SENT);
    expect(later).toEqual(CREDITED);
    onceInAll(w, holding);
  });

  it.each([true, false])('fundHolding %s: an attempt that writes its gate first is read back by the next key, which moves nothing', async (holding) => {
    const w = await world(holding);
    let earlier: CreditResult | undefined;
    // The next key is about to close the first one when the first one, waiting at its gate, goes on to the end.
    let goOn!: () => void;
    const held = new Promise<void>((r) => (goOn = r));
    let reached!: () => void;
    const atGate = new Promise<void>((r) => (reached = r));
    const first = w.credit(
      KEY,
      w.process({
        before: async (k) => {
          if (k !== `credit:book:${KEY}`) return;
          reached();
          await held;
        },
      }),
    );
    await atGate;
    const next = w.process({
      before: async (k) => {
        if (k !== `credit:book:${KEY}`) return;
        goOn();
        earlier = await first;
      },
    });
    expect(await w.credit(KEY2, next)).toEqual(CREDITED);
    expect(earlier).toEqual(CREDITED);
    expect(next.steps.filter((s) => /^call POST/.test(s))).toEqual([]);
    onceInAll(w, holding);
  });

  it.each([true, false])('fundHolding %s: an attempt that stopped after its gate is never paid beside', async (holding) => {
    const { gate, steps } = await places(holding);
    for (let k = gate; k < steps.length; k++) {
      const w = await world(holding);
      const dying = w.process({ dieAfter: (_s, n) => n === k });
      await answer(w.credit(KEY, dying));
      const at = `died after step ${k}: ${dying.steps.at(-1)}`;
      const next = w.process();
      expect(['pending', 'credited'], at).toContain((await w.credit(KEY2, next)).status);
      expect(next.steps.filter((s) => /^call POST/.test(s)), at).toEqual([]);
      expect(await settled(w), at).toEqual(CREDITED);
      expect(await settled(w, KEY2), at).toEqual(CREDITED);
      onceInAll(w, holding, at);
    }
  });

  it.each([true, false])('fundHolding %s: three keys in a row, the first two stopping at their claim: one release and one book payment', async (holding) => {
    const w = await world(holding);
    const stopping = () => w.process({ dieAfter: (s) => s.startsWith('write credit:slot:') });
    await answer(w.credit(KEY, stopping()));
    await answer(w.credit(KEY2, stopping()));
    expect(await w.credit(KEY3)).toEqual(CREDITED);
    expect(await w.credit(KEY)).toEqual(NOT_SENT);
    expect(await w.credit(KEY2)).toEqual(NOT_SENT);
    onceInAll(w, holding);
  });

  it('with an older held load, a release recorded as done is reused by the next key, which neither reads nor sends it', async () => {
    const w = await world(true, new FirstWriteLedger(), true);
    await answer(w.credit(KEY, w.process({ dieAfter: (s) => s.startsWith('write credit:released:') })));
    const next = w.process();
    expect(await w.credit(KEY2, next)).toEqual(CREDITED);
    expect(next.steps.filter((s) => /release-funds|collect-payments/.test(s))).toEqual([]);
    onceInAll(w, true);
    expect(wireKeys(w)).toEqual([wireOf(KEY)]);
  });

  it('a claimed release that was never sent is not sent by another key, which waits until the payment reads released', async () => {
    const w = await world(true, new FirstWriteLedger(), true);
    await answer(w.credit(KEY, w.process({ dieAfter: (s) => s.startsWith('write credit:release:') })));
    await waitsForRelease(w, KEY2, false);
  });

  it('an attempt closed before it claimed a release claims none: the key that closed it claims and sends its own', async () => {
    const w = await world(true, new FirstWriteLedger(), true);
    const running = interrupted(w, (s) => s.endsWith('/collect-payments'), async () => {
      await answer(w.credit(KEY2, w.process({ dieAfter: (s) => s.startsWith('write credit:slot:') })));
    });
    expect(await w.credit(KEY, running)).toEqual(NOT_SENT);
    expect(await w.credit(KEY2)).toEqual(CREDITED);
    onceInAll(w, true);
    expect(wireKeys(w)).toEqual([wireOf(KEY2)]);
  });

  it('the key that claimed a release sends it under its own wire key when it is asked again', async () => {
    const w = await world(true, new FirstWriteLedger(), true);
    await answer(w.credit(KEY, w.process({ dieAfter: (s) => s.startsWith('write credit:release:') })));
    expect(await w.credit(KEY)).toEqual(CREDITED);
    onceInAll(w, true);
    expect(wireKeys(w)).toEqual([wireOf(KEY)]);
  });

  /** A vendor that takes a reused release key as a new request. */
  async function noReplayWorld(older: boolean) {
    const w = await world(true, new FirstWriteLedger(), older);
    w.fake.replaysReleaseKeys = false;
    return w;
  }

  it.each([false, true])('a vendor that does not replay, older held load %s: a next key that runs while a release is being sent sends none', async (older) => {
    const w = await noReplayWorld(older);
    let later: CreditResult | undefined;
    const running = w.process({
      inFlight: async (_m, path) => {
        if (path.endsWith('/release-funds') && !later) later = await w.credit(KEY2);
      },
    });
    expect(await w.credit(KEY, running)).toEqual(NOT_SENT);
    expect(later).toEqual(PENDING);
    expect(await w.credit(KEY2)).toEqual(CREDITED);
    expect(w.fake.releaseRequests).toBe(1);
    onceInAll(w, true);
    expect(wireKeys(w)).toEqual([wireOf(KEY)]);
  });

  it('a vendor that does not replay: after a lost release answer, a next key whose payment reads released credits without a release', async () => {
    const w = await noReplayWorld(false);
    w.fake.loseNextResponse();
    expect(await w.credit(KEY)).toEqual(PENDING);
    expect(await w.credit(KEY2)).toEqual(CREDITED);
    expect(await w.credit(KEY)).toEqual(NOT_SENT);
    expect(w.fake.releaseRequests).toBe(1);
    onceInAll(w, true);
  });

  it('a vendor that does not replay: after a lost release answer, a next key whose payment does not read released sends none', async () => {
    const w = await noReplayWorld(true);
    w.fake.loseNextResponse();
    expect(await w.credit(KEY)).toEqual(PENDING);
    expect(await w.credit(KEY2)).toEqual(PENDING);
    expect(await w.credit(KEY)).toEqual(NOT_SENT);
    await waitsForRelease(w, KEY2, true);
  });

  it('a release the vendor accepted and the read does not show yet: the next key sends none', async () => {
    const w = await world(true);
    w.fake.replaysReleaseKeys = false;
    w.vendor.rewrite = shown(false);
    await answer(w.credit(KEY, w.process({ dieAfter: (s) => s.endsWith('/release-funds') })));
    await waitsForRelease(w, KEY2, true);
  });

  it('a release answered neither sent nor rejected: the next key sends none', async () => {
    const w = await world(true);
    w.fake.replaysReleaseKeys = false;
    w.vendor.rewrite = (m, path, body) => (path.endsWith('/release-funds') ? { ...body, data: { ...(body.data as object), status: 'Pending' } } : shown(false)(m, path, body));
    expect(await w.credit(KEY)).toEqual(PENDING);
    await waitsForRelease(w, KEY2, true);
  });

  it.each([false, true])('older held load %s: after a rejected release, the next key releases once under a wire key of its own', async (older) => {
    const w = await world(true, new FirstWriteLedger(), older);
    w.fake.rejectNextRelease('AccountFrozen');
    expect(await w.credit(KEY)).toEqual({ status: 'refused', reasonCode: 'ACCOUNT_UNAVAILABLE' });
    expect(releases(w)).toBe(0);
    expect(await w.credit(KEY2)).toEqual(CREDITED);
    expect(releases(w)).toBe(1);
    expect(wireKeys(w)).toEqual([wireOf(KEY), wireOf(KEY2)]);
    expect(w.bookPosts()).toBe(1);
  });

  it('a recorded release rejection is the answer of the key that claimed it, also when its process stopped before the gate', async () => {
    const w = await world(true, new FirstWriteLedger(), true);
    w.fake.rejectNextRelease('AccountFrozen');
    await answer(w.credit(KEY, w.process({ dieAfter: (s) => s.startsWith('write credit:release-rejected:') })));
    expect(await w.credit(KEY)).toEqual({ status: 'refused', reasonCode: 'ACCOUNT_UNAVAILABLE' });
    expect(releases(w)).toBe(0);
    expect(w.fake.releaseRequests).toBe(1);
    expect(wireKeys(w)).toEqual([wireOf(KEY)]);
  });

  it('after a rejected release, the second claim stands for every later key', async () => {
    const w = await world(true, new FirstWriteLedger(), true);
    w.fake.rejectNextRelease('AccountFrozen');
    await answer(w.credit(KEY));
    await answer(w.credit(KEY2, w.process({ dieAfter: (s) => s.endsWith('/release-funds') })));
    expect(await w.credit(KEY3)).toEqual(PENDING);
    expect(w.fake.releaseRequests).toBe(2);
    expect(releases(w)).toBe(1);
    expect(wireKeys(w)).toEqual([wireOf(KEY), wireOf(KEY2)]);
    expect(w.bookPosts()).toBe(0);
  });

  it.each([true, false])('fundHolding %s: a load returned after the claim is refused NOT_SUCCEEDED by the same call, with no release and no payment', async (holding) => {
    const w = await world(holding);
    const running = interrupted(w, (s) => s.startsWith('write credit:slot:'), () => w.fake.returnPayment(w.paymentId));
    expect(await w.credit(KEY, running)).toEqual(NOT_SUCCEEDED);
    expect(await w.credit(KEY)).toEqual(NOT_SUCCEEDED);
    expect(w.fake.releaseRequests).toBe(0);
    expect(w.bookPosts()).toBe(0);
  });

  it.each([true, false])('fundHolding %s: a load returned after the claim is refused NOT_SUCCEEDED by a repeat of the key', async (holding) => {
    const w = await world(holding);
    await answer(w.credit(KEY, w.process({ dieAfter: (s) => s.startsWith('write credit:slot:') })));
    w.fake.returnPayment(w.paymentId);
    expect(await w.credit(KEY)).toEqual(NOT_SUCCEEDED);
    expect(w.fake.releaseRequests).toBe(0);
    expect(w.bookPosts()).toBe(0);
  });

  it('a load returned after its funds were released is refused NOT_SUCCEEDED and nothing is booked', async () => {
    const w = await world(true);
    const running = interrupted(w, (s) => s.startsWith('write credit:released:'), () => w.fake.returnPayment(w.paymentId));
    expect(await w.credit(KEY, running)).toEqual(NOT_SUCCEEDED);
    expect(w.bookPosts()).toBe(0);
  });

  it.each([true, false])('fundHolding %s: a load read that gets no answer before the gate sends and records nothing, and a repeat goes on', async (holding) => {
    const shared = new FirstWriteLedger();
    const w = await world(holding, shared);
    const { gate, steps } = await places(holding);
    // The step before the last load read: the vendor stops answering there.
    const running = interrupted(w, (_s, n) => n === gate - 2, () => {
      w.fake.outageRequests = 100;
    });
    await expect(w.credit(KEY, running)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(steps[gate - 2]).toMatch(/^call GET .*\/intents\//);
    expect(await shared.get(`credit:book:${KEY}`)).toBeUndefined();
    expect(await shared.get(`credit:final:${KEY}`)).toBeUndefined();
    expect(w.bookPosts()).toBe(0);
    w.fake.outageRequests = 0;
    expect(await w.credit(KEY)).toEqual(CREDITED);
    onceInAll(w, holding);
  });
});
