// CrowdedMemberAccounts on a key ledger where the first write of a key wins (T-2044, REQ-INS-022): the fundingAccountContract, and what a
// later call reads back. The ledger here behaves as the database one does: nothing is updated, a second put of another body hash is refused,
// and every read is a fresh copy. All names are made up; nothing here calls Crowded.
import { describe, expect, it } from 'vitest';
import { InstitutionBankingError, type EnsureAccountInput, type FundingAccountPort } from '@zuz/ports';
import { fundingAccountContract } from '@zuz/ports/contracts';
import { CrowdedClient } from './client.ts';
import { FakeCrowded } from './fake-crowded.ts';
import type { KeyLedger } from './institution-banking.ts';
import { CrowdedMemberAccounts } from './member-accounts.ts';

const TOKEN = 'crowded_test_token_not_a_secret';
const BASE = 'https://sandbox.fake.invalid/api/v1';
const MAC_KEY = 'test-only-mac-key-not-a-secret-0123456789';

function firstWrite() {
  const rows = new Map<string, { body: string; result: string }>();
  const putIfAbsent: NonNullable<KeyLedger['putIfAbsent']> = async (k, e) => {
    if (rows.has(k)) return false;
    rows.set(k, { body: e.body, result: JSON.stringify(e.result) });
    return true;
  };
  const ledger: KeyLedger = {
    get: async (k) => {
      const row = rows.get(k);
      return row ? { body: row.body, result: JSON.parse(row.result) as unknown } : undefined;
    },
    put: async (k, e) => {
      if (await putIfAbsent(k, e)) return;
      if (rows.get(k)!.body !== e.body) throw new InstitutionBankingError('IDEMPOTENCY_CONFLICT', 'Idempotency key reused with a different body');
    },
    putIfAbsent,
  };
  return { ledger, rows };
}

function harness(ledger: KeyLedger = firstWrite().ledger, pageSize = 2) {
  const clock = { t: new Date('2026-11-03T09:00:00Z') };
  const fake = new FakeCrowded({ token: TOKEN, pageSize, now: () => clock.t });
  const chapterId = fake.seedChapter();
  const make = () => new CrowdedMemberAccounts({ client: new CrowdedClient({ baseUrl: BASE, token: TOKEN, fetch: fake.fetch }), chapterId, hmacKey: MAC_KEY, ledger, now: () => clock.t });
  return { fake, chapterId, clock, make };
}

const world = new WeakMap<object, ReturnType<typeof harness>>();
const of = (p: object) => world.get(p)!;
const walletOf = (ref: string): number => Number(ref.replace(/^a:/, ''));

fundingAccountContract(
  'crowded member accounts (fake), first write wins',
  (): FundingAccountPort => {
    const h = harness();
    const adapter = h.make();
    world.set(adapter, h);
    return adapter;
  },
  {
    rejectedEmail: 'rejected@example.test',
    frozenEmail: 'frozen@example.test',
    outageEmail: 'outage@example.test',
    controls: {
      credit: (p, ref, amount) => of(p).fake.creditWallet(walletOf(ref), amount.minor),
      debit: (p, ref, amount) => of(p).fake.debitWallet(walletOf(ref), amount.minor),
      hold: (p, ref, amount) => of(p).fake.holdWallet(walletOf(ref), amount.minor),
      setStatus: (p, ref, status) => of(p).fake.setAccountStatus(walletOf(ref), status === 'open' ? 'Open' : status === 'frozen' ? 'Frozen' : 'Closed'),
      setChecking: (p, amount) => of(p).fake.setChecking(of(p).chapterId, amount.minor),
      advance: (p, ms) => void (of(p).clock.t = new Date(of(p).clock.t.getTime() + ms)),
      now: (p) => of(p).clock.t,
    },
  },
);

const SARAH: EnsureAccountInput = { partyId: 'p-1', firstName: 'Sarah', lastName: 'Cohen', email: 'sarah.cohen@example.test', mobile: '+14155550123' };

describe('CrowdedMemberAccounts where the first write wins (T-2044)', () => {
  it('a later call and a new process read the account id from the ledger, with no create and no account list', async () => {
    const store = firstWrite();
    const h = harness(store.ledger);
    const first = await h.make().ensureAccount(SARAH, 'ensure-key-0001');
    const before = h.fake.calls.length;
    expect(await h.make().ensureAccount(SARAH, 'ensure-key-0001')).toEqual(first);
    expect(await h.make().ensureAccount(SARAH, 'ensure-key-0002')).toEqual(first);
    expect(h.fake.calls.slice(before).filter((c) => c.method !== 'GET')).toEqual([]);
    expect(store.rows.has('member:account:p-1')).toBe(true);
  });

  it('a binding that already holds the account id is still read', async () => {
    const store = firstWrite();
    const h = harness(store.ledger);
    const first = await h.make().ensureAccount(SARAH, 'ensure-key-0001');
    if (!('accountRef' in first)) throw new Error('no account');
    const party = store.rows.get('member:party:p-1')!;
    party.result = JSON.stringify({ ...(JSON.parse(party.result) as object), accountId: String(walletOf(first.accountRef)) });
    store.rows.delete('member:account:p-1');
    const before = h.fake.calls.length;
    expect(await h.make().ensureAccount(SARAH, 'ensure-key-0002')).toEqual(first);
    expect(h.fake.calls.slice(before).filter((c) => c.method !== 'GET')).toEqual([]);
  });
});

// ---- the mobile of a party (T-2050) ----------------------------------------------------------------------------

type Fetch = typeof globalThis.fetch;

/** The store, dead from its `n`th write on (0 is the first): that write and every later one throws, as for a process that stopped there. */
function diesAtWrite(inner: KeyLedger, n: number) {
  const state = { writes: 0 };
  const live = () => {
    if (state.writes++ >= n) throw new Error('stopped');
  };
  const ledger: KeyLedger = {
    get: (k) => inner.get(k),
    put: async (k, e) => (live(), inner.put(k, e)),
    putIfAbsent: async (k, e) => (live(), inner.putIfAbsent!(k, e)),
  };
  return { ledger, state };
}

describe('CrowdedMemberAccounts, the mobile of a party where the first write wins (T-2050)', () => {
  function chapter() {
    const fake = new FakeCrowded({ token: TOKEN });
    const chapterId = fake.seedChapter();
    const store = firstWrite();
    const adapter = (ledger: KeyLedger = store.ledger, fetch: Fetch = fake.fetch) => new CrowdedMemberAccounts({ client: new CrowdedClient({ baseUrl: BASE, token: TOKEN, fetch }), chapterId, hmacKey: MAC_KEY, ledger });
    const person = (n: number): EnsureAccountInput => ({ ...SARAH, partyId: `p-${n}`, lastName: `Cohen${n}`, email: `p${n}@example.test` });
    const ensure = (a: CrowdedMemberAccounts, n: number, key = `ensure-key-000${n}`) => a.ensureAccount(person(n), key);
    const parties = () => [...store.rows.keys()].filter((k) => k.startsWith('member:party:')).length;
    const mobileKey = () => [...store.rows.keys()].find((k) => k.startsWith('member:mobile:'));
    const made = () => [fake.count('contacts'), fake.count('accounts'), parties()];
    return { fake, store, adapter, person, ensure, parties, mobileKey, made };
  }
  const code = (p: Promise<unknown>) =>
    p.then(
      () => 'opened',
      (e: unknown) => (e as { code?: string }).code,
    );

  it('M1 two processes, two parties, one mobile at once: one gets the account, the other DUPLICATE_MOBILE', async () => {
    const h = chapter();
    const got = await Promise.allSettled([h.ensure(h.adapter(), 1), h.ensure(h.adapter(), 2)]);
    expect(got.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(got.find((r) => r.status === 'rejected')).toMatchObject({ reason: { code: 'DUPLICATE_MOBILE' } });
    expect(h.made()).toEqual([1, 1, 1]);
  });

  it('M2 one party asked for twice at once under two keys answers both with the same account', async () => {
    const h = chapter();
    const [a, b] = await Promise.all([h.ensure(h.adapter(), 1, 'ensure-key-000a'), h.ensure(h.adapter(), 1, 'ensure-key-000b')]);
    expect(a).toEqual(b);
    expect(h.made()).toEqual([1, 1, 1]);
  });

  it('M3 a call that stops at any ledger write leaves the mobile with at most one party', async () => {
    const clean = chapter();
    const counted = diesAtWrite(clean.store.ledger, Number.MAX_SAFE_INTEGER);
    await clean.ensure(clean.adapter(counted.ledger), 1);
    expect(counted.state.writes).toBeGreaterThan(2);
    for (let n = 0; n < counted.state.writes; n++) {
      const h = chapter();
      await expect(h.ensure(h.adapter(diesAtWrite(h.store.ledger, n).ledger), 1), `write ${n}`).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
      const reached = h.fake.count('contacts') > 0;
      const calls = h.fake.calls.length;
      const other = await code(h.ensure(h.adapter(), 2));
      // Once the vendor holds a contact for the first party, no other party takes its mobile, and none is asked about it.
      if (reached) expect([other, h.fake.calls.length], `write ${n}`).toEqual(['DUPLICATE_MOBILE', calls]);
      const first = await code(h.ensure(h.adapter(), 1));
      expect([first, other].sort(), `write ${n}`).toEqual(['DUPLICATE_MOBILE', 'opened']);
      expect(h.made(), `write ${n}`).toEqual([1, 1, 1]);
    }
  });

  it('M4 the mobile stays with the party that asked first when the vendor did not answer', async () => {
    const h = chapter();
    const down: Fetch = async () => {
      throw new TypeError('network');
    };
    expect(await code(h.ensure(h.adapter(h.store.ledger, down), 1))).toBe('PROVIDER_UNAVAILABLE');
    expect(await code(h.ensure(h.adapter(), 2))).toBe('DUPLICATE_MOBILE');
    expect(await h.ensure(h.adapter(), 1)).toMatchObject({ status: 'open' });
  });

  it('M5 the mobile stays with a party whose details the vendor refused with a 422, and that party may ask again', async () => {
    const h = chapter();
    const refusing: Fetch = async (input, init) => (init?.method === 'POST' && String(input).endsWith('/contacts') ? new Response('{"message":"Refused"}', { status: 422 }) : h.fake.fetch(input, init));
    expect(await code(h.ensure(h.adapter(h.store.ledger, refusing), 1))).toBe('VALIDATION_FAILED');
    expect(h.made()).toEqual([0, 0, 0]);
    const calls = h.fake.calls.length;
    expect([await code(h.ensure(h.adapter(), 2)), h.fake.calls.length]).toEqual(['DUPLICATE_MOBILE', calls]);
    expect(await h.adapter().ensureAccount({ ...h.person(1), lastName: 'Levi' }, 'ensure-key-000c')).toMatchObject({ status: 'open' });
  });

  it('M6 a party already bound with no claim on its mobile claims it on its next call, before any request', async () => {
    for (const key of ['ensure-key-0001', 'ensure-key-000d']) {
      const h = chapter();
      await h.ensure(h.adapter(), 1);
      h.store.rows.delete(h.mobileKey()!);
      const down: Fetch = async () => {
        throw new TypeError('network');
      };
      expect(await code(h.ensure(h.adapter(h.store.ledger, down), 1, key))).toBe('PROVIDER_UNAVAILABLE');
      const calls = h.fake.calls.length;
      expect([await code(h.ensure(h.adapter(), 2)), h.fake.calls.length], key).toEqual(['DUPLICATE_MOBILE', calls]);
    }
  });
});
