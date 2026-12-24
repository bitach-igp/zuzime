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
