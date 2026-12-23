// The Crowded wallet credit over a store that never changes a written key (T-2006, REQ-WAL-003, TST-WAL-003). A "process" is a new
// `CrowdedFunding` over one shared ledger and one fake vendor; it can die right after any write or vendor call. Made-up data only.
import { describe, expect, it } from 'vitest';
import { money } from '@zuz/domain';
import { InstitutionBankingError, type CreditResult } from '@zuz/ports';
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
}

async function world(fundHolding: boolean, shared: KeyLedger = new FirstWriteLedger()) {
  const clock = { t: new Date('2026-11-03T09:00:00Z') };
  const fake = new FakeCrowded({ token: TOKEN, pageSize: 2, now: () => clock.t });
  const chapterId = fake.seedChapter();
  fake.fundHolding = fundHolding;
  if (!fundHolding) fake.setChecking(chapterId, 1_000_000n);
  const members = new CrowdedMemberAccounts({ client: new CrowdedClient({ baseUrl: BASE, token: TOKEN, fetch: fake.fetch }), chapterId, hmacKey: MAC_KEY, ledger: new InMemoryKeyLedger(), now: () => clock.t });
  const contactOf = async (partyId: string) => (await members.ensureAccount({ partyId, firstName: 'Payer', lastName: 'Test', email: `${partyId}@example.test`, mobile: '+14155551000' }, `ensure-${partyId}`)).contactRef;

  const process = (hooks: Hooks = {}) => {
    const steps: string[] = [];
    let dead = false;
    const alive = () => {
      if (dead) throw new Error('the process is dead');
    };
    const step = (name: string) => {
      steps.push(name);
      if (hooks.dieAfter?.(name, steps.length)) {
        dead = true;
        alive();
      }
    };
    const write = async <T>(key: string, fn: () => Promise<T>): Promise<T> => {
      await hooks.before?.(key);
      alive();
      const out = await fn();
      step(`write ${key}`);
      return out;
    };
    const ledger: KeyLedger = {
      get: async (k) => (alive(), shared.get(k)),
      put: (k, e) => write(k, () => shared.put(k, e)),
      ...(shared.putIfAbsent ? { putIfAbsent: (k: string, e: Entry) => write(k, () => shared.putIfAbsent!(k, e)) } : {}),
    };
    const fetch: typeof globalThis.fetch = async (url, init) => {
      alive();
      const res = await fake.fetch(url, init);
      step(`call ${init?.method ?? 'GET'} ${new URL(String(url)).pathname}`);
      return res;
    };
    const client = new CrowdedClient({ baseUrl: BASE, token: TOKEN, fetch });
    const adapter = new CrowdedFunding({ client, chapterId, hmacKey: MAC_KEY, ledger, achHoldDays: 3, redirectHosts: ['app.example'], contactOf, now: () => clock.t, credit: { mirror: new CrowdedMirror({ client, chapterId }), fundHolding } });
    return { adapter, steps };
  };

  const m = await members.ensureAccount({ partyId: 'm1', firstName: 'Member', lastName: 'Test', email: 'm1@example.test', mobile: '+14155561001', dateOfBirth: '1990-01-01' }, 'ensure-member-1');
  if (!('accountRef' in m)) throw new Error('no account');
  const setup = process().adapter;
  const load = await setup.createLoad({ customerId: 'c1', method: 'hosted', amount, hosted: { payerIp: '203.0.113.7', userConsented: true } }, 'restart-load-1');
  const paymentId = fake.payIntent(`${chapterId}:-:${load.loadId.split(':')[2]!}`, 'card');
  const input = { loadId: load.loadId, accountRef: m.accountRef, amount };
  const credit = (key = KEY, p = process()) => p.adapter.creditWallet!(input, key);
  const bookPosts = () => fake.calls.filter((c) => c.method === 'POST' && c.path === `/chapters/${chapterId}/payments`).length;
  const freeze = (status: 'Frozen' | 'Open') => fake.setAccountStatus(fake.walletId(fake.contactId('+14155561001')), status);
  return { fake, chapterId, process, credit, input, bookPosts, freeze, paymentId };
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
    expect(await settled(w, KEY)).toEqual({ status: 'credited' });
    expect(await settled(w, KEY2)).toEqual({ status: 'credited' });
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
