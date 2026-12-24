// CrowdedPerDiemAccounts over the database key ledger (T-2040, REQ-INS-022, REQ-PAY-001): `PostgresVendorKeyLedger` on PGlite keeps the first
// write of a key, so the adapter's later state must be read back from it. FakeCrowded only; all names are made up.
import { bookWireKey, CrowdedClient, CrowdedPerDiemAccounts, FakeCrowded } from '@zuz/adapters';
import { money } from '@zuz/domain';
import type { MemberAccountPort, MemberAccountTransaction } from '@zuz/ports';
import { memberAccountContract } from '@zuz/ports/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { PostgresVendorKeyLedger } from './crowded-keys.ts';

const TOKEN = 'crowded_test_token_not_a_secret';
const BASE = 'https://sandbox.fake.invalid/api/v1';
const MAC_KEY = 'test-only-mac-key-not-a-secret-0123456789';
const USD = (minor: bigint) => money(minor, 'USD');

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
}, 60_000);
afterAll(async () => db.close());

let n = 0;
/** A provider name of its own for each world: its keys meet no other world's. */
function world(pageSize?: number) {
  const provider = `perdiem-keys-${++n}`;
  const clock = { t: new Date('2026-11-03T09:00:00Z') };
  const fake = new FakeCrowded({ token: TOKEN, ...(pageSize ? { pageSize } : {}), now: () => clock.t });
  const chapters = [fake.seedChapter('Home one'), fake.seedChapter('Home two')] as const;
  const adapter = () => new CrowdedPerDiemAccounts({ client: new CrowdedClient({ baseUrl: BASE, token: TOKEN, fetch: fake.fetch }), hmacKey: MAC_KEY, ledger: new PostgresVendorKeyLedger(db, provider, () => clock.t), now: () => clock.t });
  return { fake, clock, chapters, adapter };
}

const HOMES = world().chapters.map((c) => `h:${c}`) as [string, string];
const worlds = new WeakMap<object, ReturnType<typeof world>>();
const of = (p: object) => worlds.get(p)!;
const chapterOf = (ref: string): string => ref.split(':')[1]!;
const accountIdOf = (ref: string): number => Number(ref.split(':')[2]);

memberAccountContract(
  'crowded per-diem accounts (fake), database key ledger',
  (): MemberAccountPort => {
    const w = world(2);
    w.fake.autoSettlePendingBook = true;
    const adapter = w.adapter();
    worlds.set(adapter, w);
    return adapter;
  },
  {
    ownerFailEmail: 'ownerfail@example.test',
    frozenEmail: 'frozen@example.test',
    outageEmail: 'outage@example.test',
    homes: HOMES,
    controls: {
      fundHome: (p, home, amount) => of(p).fake.fund(chapterOf(home), amount.minor),
      credit: (p, ref, amount) => of(p).fake.creditWallet(accountIdOf(ref), amount.minor),
      setStatus: (p, ref, status) => of(p).fake.setAccountStatus(accountIdOf(ref), status === 'open' ? 'Open' : status === 'frozen' ? 'Frozen' : 'Closed'),
      losePaymentAnswer: (p, key) => of(p).fake.loseBookAnswer(bookWireKey('perdiem:move:', key)),
      pendingPayment: (p, key) => of(p).fake.bookStatus(bookWireKey('perdiem:move:', key), 'Pending', { settleIn: 0 }),
      homeBalance: (p, home) => USD(of(p).fake.checkingBalance(chapterOf(home))),
      homeRows: (p, home): MemberAccountTransaction[] =>
        of(p)
          .fake.accountRows(of(p).fake.checkingId(chapterOf(home)))
          .map((r, i) => ({
            transactionRef: `home-${i}`,
            ...(r.paymentId ? { paymentRef: `p:${chapterOf(home)}:${r.paymentId}` } : {}),
            kind: r.direction === 'Credit' ? ('credit' as const) : ('debit' as const),
            amount: USD(r.amount),
            postedAt: r.at.toISOString(),
            memo: r.title,
          })),
      advance: (p, ms) => void (of(p).clock.t = new Date(of(p).clock.t.getTime() + ms)),
    },
  },
);

describe('CrowdedPerDiemAccounts over the database key ledger (T-2040)', () => {
  it('a sent move answers sent again in a new process, with no request', async () => {
    const w = world();
    const chapter = w.chapters[0];
    const opened = await w.adapter().openAccount({ subjectId: 'enrol-1', homeRef: `h:${chapter}`, owner: { firstName: 'Dovid', lastName: 'Levi', email: 's1@example.test', mobile: '+14155551001' } }, 'open-key-0001');
    if (!('accountRef' in opened)) throw new Error('no account');
    w.fake.fund(chapter, 10_000n);
    const input = { fromRef: `h:${chapter}`, toRef: opened.accountRef, amount: USD(500n), memo: 'week 1' };
    const first = await w.adapter().move(input, 'move-key-0001');
    expect(first).toMatchObject({ status: 'sent' });
    const before = w.fake.calls.length;
    expect(await w.adapter().move(input, 'move-key-0001')).toEqual(first);
    expect(w.fake.calls.length).toBe(before);
    expect(w.fake.checkingBalance(chapter)).toBe(9_500n);
  });

  it('two processes opening two enrolments with one mobile at once: one account, and DUPLICATE_MOBILE for the other (T-2044)', async () => {
    const w = world();
    const open = (n: number) => w.adapter().openAccount({ subjectId: `enrol-${n}`, homeRef: `h:${w.chapters[0]}`, owner: { firstName: 'Dovid', lastName: 'Levi', email: `s${n}@example.test`, mobile: '+14155551001' } }, `open-key-000${n}`);
    const got = await Promise.allSettled([open(1), open(2)]);
    expect(got.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(got.find((r) => r.status === 'rejected')).toMatchObject({ reason: { code: 'DUPLICATE_MOBILE' } });
    expect([w.fake.count('contacts'), w.fake.count('perdiem')]).toEqual([1, 1]);
  });
});
