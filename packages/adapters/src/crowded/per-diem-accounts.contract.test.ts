// CrowdedPerDiemAccounts passes memberAccountContract against FakeCrowded unchanged, and pins what Crowded adds (T-1161, TST-WAL-002, REQ-INS-022):
// refs of four kinds with the chapter inside, strict parsers and no request for a bad ref, one book item per move with a strict v4 wire key,
// rejections mapped by the vendor's code, an unknown outcome read back by description and never sent twice, keys bound to a keyed hash with no
// personal data in the ledger, fixed error text, and a binding that the T-1149 guard does not refuse. All names, emails and mobiles are made up
// (example.test, 555 numbers). The vendor facts behind the fake are UNCONFIRMED in writing (ADR-019); nothing here calls Crowded.
import { describe, expect, it } from 'vitest';
import { money } from '@zuz/domain';
import {
  MemberAccountError,
  isFundingAccountPort,
  isMemberAccountPort,
  isMemberSubAccountPort,
  isMirrorPort,
  type MemberAccountOwner,
  type MemberAccountPort,
  type MemberAccountTransaction,
  type MoveResult,
} from '@zuz/ports';
import { memberAccountContract } from '@zuz/ports/contracts';
import { bookWireKey, type BookItem, type WireCents } from './book.ts';
import { CrowdedClient } from './client.ts';
import { FakeCrowded } from './fake-crowded.ts';
import { CrowdedMemberCards } from './member-cards.ts';
import { CrowdedMemberAccounts } from './member-accounts.ts';
import { CrowdedMemberSubAccounts } from './member-sub-accounts.ts';
import { CrowdedMirror } from './mirror.ts';
import { CrowdedPerDiemAccounts } from './per-diem-accounts.ts';
import { InMemoryKeyLedger, type KeyLedger } from './institution-banking.ts';
import { parseHomeRef, parsePerDiemRef, uuidFromKey } from './map.ts';

const TOKEN = 'crowded_test_token_not_a_secret';
const BASE = 'https://sandbox.fake.invalid/api/v1';
const MAC_KEY = 'test-only-mac-key-not-a-secret-0123456789';
const UNAVAILABLE = 'The funding provider is not available';
const V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const USD = (minor: bigint) => money(minor, 'USD');
const wire = (key: string) => bookWireKey('perdiem:move:', key);

interface Over {
  ledger?: KeyLedger;
  fake?: FakeCrowded;
  clock?: { t: Date };
  hmacKey?: string;
  /** Wraps the fake's fetch (to cut, rewrite or fail an answer). */
  wrap?: (real: typeof globalThis.fetch) => typeof globalThis.fetch;
}

function harness(over: Over = {}) {
  const clock = over.clock ?? { t: new Date('2026-11-03T09:00:00Z') };
  const fake = over.fake ?? new FakeCrowded({ token: TOKEN, pageSize: 2, now: () => clock.t });
  fake.autoSettlePendingBook = true;
  // Two homes; a fresh fake numbers its chapters the same way every time, so the refs are constant (checked in `make`).
  const chapters = over.fake ? FIXED_CHAPTERS : [fake.seedChapter('Home one'), fake.seedChapter('Home two')];
  const client = new CrowdedClient({ baseUrl: BASE, token: TOKEN, fetch: over.wrap ? over.wrap(fake.fetch) : fake.fetch });
  const ledger = over.ledger ?? new InMemoryKeyLedger();
  const adapter = new CrowdedPerDiemAccounts({ client, hmacKey: over.hmacKey ?? MAC_KEY, ledger, now: () => clock.t });
  return { fake, adapter, clock, ledger, client, chapters, homes: chapters.map((c) => `h:${c}`) as [string, string] };
}
type Harness = ReturnType<typeof harness>;

const probe = new FakeCrowded({ token: TOKEN });
const FIXED_CHAPTERS = [probe.seedChapter('Home one'), probe.seedChapter('Home two')] as const;
const HOMES: [string, string] = [`h:${FIXED_CHAPTERS[0]}`, `h:${FIXED_CHAPTERS[1]}`];

const world = new WeakMap<object, Harness>();
const make = (): MemberAccountPort => {
  const h = harness();
  expect(h.homes).toEqual(HOMES);
  world.set(h.adapter, h);
  return h.adapter;
};
const w = (p: object) => world.get(p)!;
const chapterOf = (ref: string): string => ref.split(':')[1]!;
const accountIdOf = (ref: string): number => Number(ref.split(':')[2]);

/** By adapter: the cards of the one account a case calls `listCards` for, its own digital one first. */
const ownCards = new WeakMap<object, string[]>();

memberAccountContract('crowded per-diem accounts (fake)', make, {
  ownerFailEmail: 'ownerfail@example.test',
  frozenEmail: 'frozen@example.test',
  outageEmail: 'outage@example.test',
  homes: HOMES,
  listCards: async (p, ref, cards) => {
    const { fake, client } = w(p);
    const [chapter, account] = [chapterOf(ref), accountIdOf(ref)];
    const NOWHERE = 0; // no account has it: the bank lists the card with no account
    const own = ownCards.get(p) ?? [];
    if (own.length === 0) for await (const c of client.list(`/chapters/${chapter}/cards`, { 'filter[depositProduct][]': 'perdiem' })) if ((c as { accountId?: string }).accountId === String(account)) own.push((c as { cardId: string }).cardId);
    ownCards.set(p, own);
    for (const id of own) fake.putCardOn(id, NOWHERE);
    if (cards === 'one' || cards === 'two') fake.putCardOn(own[0]!, account);
    if (cards === 'two' || cards === 'physical') {
      const extra = fake.addCard(chapter, cards === 'physical' ? { type: 'physical' } : {});
      fake.putCardOn(extra, account);
      own.push(extra);
    }
  },
  controls: {
    fundHome: (p, home, amount) => w(p).fake.fund(chapterOf(home), amount.minor),
    credit: (p, ref, amount) => w(p).fake.creditWallet(accountIdOf(ref), amount.minor),
    setStatus: (p, ref, status) => w(p).fake.setAccountStatus(accountIdOf(ref), status === 'open' ? 'Open' : status === 'frozen' ? 'Frozen' : 'Closed'),
    losePaymentAnswer: (p, key) => w(p).fake.loseBookAnswer(wire(key)),
    // Settles at the very next request, so the first `moveStatus` read sees it Sent.
    pendingPayment: (p, key) => w(p).fake.bookStatus(wire(key), 'Pending', { settleIn: 0 }),
    homeBalance: (p, home) => USD(w(p).fake.checkingBalance(chapterOf(home))),
    homeRows: (p, home): MemberAccountTransaction[] =>
      w(p)
        .fake.accountRows(w(p).fake.checkingId(chapterOf(home)))
        .map((r, i) => ({
          transactionRef: `home-${i}`,
          ...(r.paymentId ? { paymentRef: `p:${chapterOf(home)}:${r.paymentId}` } : {}),
          kind: r.direction === 'Credit' ? ('credit' as const) : ('debit' as const),
          amount: USD(r.amount),
          postedAt: r.at.toISOString(),
          memo: r.title,
        })),
    advance: (p, ms) => void (w(p).clock.t = new Date(w(p).clock.t.getTime() + ms)),
  },
});

// ---- the adapter's own cases ------------------------------------------------------------------------------------

const owner = (n: number, over: Partial<MemberAccountOwner> = {}): MemberAccountOwner => ({ firstName: 'Dovid', lastName: 'Levi', email: `s${n}@example.test`, mobile: `+1415555${1000 + n}`, dateOfBirth: '2004-04-17', ...over });
const keyOf = (n: number) => `open-key-${String(n).padStart(4, '0')}`;
async function openIn(h: Harness, n = 1, home = h.homes[0]) {
  const r = await h.adapter.openAccount({ subjectId: `enrol-${n}`, homeRef: home, owner: owner(n) }, keyOf(n));
  if (!('accountRef' in r)) throw new Error('expected an account');
  return r;
}
const paymentOf = (r: MoveResult): string => {
  if (!('paymentRef' in r)) throw new Error('expected a payment');
  return r.paymentRef;
};
const collect = async (it: AsyncIterable<MemberAccountTransaction>) => {
  const out: MemberAccountTransaction[] = [];
  for await (const r of it) out.push(r);
  return out;
};
const posts = (fake: FakeCrowded, suffix: string) => fake.calls.filter((c) => c.method === 'POST' && c.path.endsWith(suffix));
const bookPosts = (fake: FakeCrowded) => posts(fake, '/payments');
const move = (from: string, to: string, minor: bigint, memo = 'per diem') => ({ fromRef: from, toRef: to, amount: USD(minor), memo });
/** The one item a move should send (the wire amount is a JSON number of cents). */
const item = (sourceAccountId: string, destinationAccountId: string, cents: WireCents, description: string, idempotencyKey: string): BookItem => ({ sourceAccountId, destinationAccountId, amount: cents, description, idempotencyKey });
const window = { from: '2000-01-01T00:00:00Z', to: '2100-01-01T00:00:00Z' };

describe('CrowdedPerDiemAccounts over the fake (T-1161)', () => {
  it('has four self-describing ref kinds with the chapter inside, and nothing to change an owner or close an account', async () => {
    const h = harness();
    const r = await openIn(h);
    const chapter = h.chapters[0];
    expect(r.ownerRef).toMatch(new RegExp(`^o:${chapter}:\\d+$`));
    expect(r.accountRef).toMatch(new RegExp(`^d:${chapter}:\\d+$`));
    // contact 1 and account 1 both exist, in separate id spaces: the kind decides which is read
    expect(r.ownerRef.split(':')[2]).toBe(r.accountRef.split(':')[2]);
    h.fake.fund(chapter, 1_000n);
    const m = await h.adapter.move(move(h.homes[0], r.accountRef, 100n), 'move-key-0001');
    expect(paymentOf(m)).toMatch(new RegExp(`^p:${chapter}:[A-Za-z0-9_-]+$`));
    for (const gone of ['changeOwner', 'closeAccount']) expect(gone in h.adapter).toBe(false);
  });

  it('parses each kind strictly: another kind, a missing, empty, long or odd part is not a ref', () => {
    expect(parseHomeRef('h:ch_1-A')).toBe('ch_1-A');
    expect(parsePerDiemRef('d', 'd:ch1:77')).toEqual({ chapterId: 'ch1', id: '77' });
    expect(parsePerDiemRef('o', 'o:ch1:77')).toEqual({ chapterId: 'ch1', id: '77' });
    expect(parsePerDiemRef('p', 'p:ch1:bp000001')).toEqual({ chapterId: 'ch1', id: 'bp000001' });
    const x64 = 'x'.repeat(64);
    expect(parsePerDiemRef('d', `d:${x64}:${x64}`)).toBeDefined();
    for (const bad of ['', 'd', 'd:', 'd:ch1', 'd:ch1:', 'd::7', 'd:ch1:7:', 'd:ch1:7:8', 'D:ch1:7', 'o:ch1:7', 'h:ch1', ' d:ch1:7', 'd:ch1:7 ', 'd:ch1:7\n', 'd:ch1:../7', 'd:ch1:7/x', 'd:c h:7', 'd:ch1:%2e', `d:ch1:${'x'.repeat(65)}`, 'd:ch1:é']) expect(parsePerDiemRef('d', bad), bad).toBeUndefined();
    for (const bad of ['', 'h', 'h:', 'h:ch1:2', 'd:ch1', 'H:ch1', 'h:ch1\n', 'h:../x', `h:${'x'.repeat(65)}`, ' h:ch1']) expect(parseHomeRef(bad), bad).toBeUndefined();
    for (const notText of [undefined, null, 7, {}, ['d:ch1:7']]) expect(parsePerDiemRef('d', notText)).toBeUndefined();
  });

  it('reads a ref of the wrong kind, an owner, a payment, a home or another chapter with NO request', async () => {
    const h = harness();
    const a = await openIn(h);
    h.fake.fund(h.chapters[0], 1_000n);
    const p = paymentOf(await h.adapter.move(move(h.homes[0], a.accountRef, 100n), 'move-key-0001'));
    const before = h.fake.calls.length;
    for (const ref of [a.ownerRef, p, h.homes[0], 'd:ch', a.accountRef.replace(/^d/, 'o')]) {
      await expect(h.adapter.account(ref)).rejects.toMatchObject({ code: 'UNKNOWN_ACCOUNT' });
      await expect(collect(h.adapter.transactions({ accountRef: ref, ...window }))).rejects.toMatchObject({ code: 'UNKNOWN_ACCOUNT' });
    }
    for (const ref of [a.accountRef, a.ownerRef, h.homes[0], 'p:']) await expect(h.adapter.moveStatus(ref)).rejects.toMatchObject({ code: 'UNKNOWN_ACCOUNT' });
    // a per-diem of one chapter named with the home of another: the account is unknown to that home, and nothing is sent
    await expect(h.adapter.move(move(h.homes[1], a.accountRef, 100n), 'move-key-0002')).rejects.toMatchObject({ code: 'UNKNOWN_ACCOUNT' });
    await expect(h.adapter.move(move(a.accountRef, h.homes[1], 100n), 'move-key-0002')).rejects.toMatchObject({ code: 'UNKNOWN_ACCOUNT' });
    // the shape of a leg is VALIDATION_FAILED, also with no request
    await expect(h.adapter.move(move(h.homes[0], h.homes[1], 100n), 'move-key-0002')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await expect(h.adapter.move(move(a.accountRef, a.accountRef, 100n), 'move-key-0002')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(h.fake.calls.length - before).toBe(h.fake.calls.slice(before).filter((c) => c.path.endsWith('/payments/' + p.split(':')[2])).length);
  });

  it('finds a contact the vendor already holds under the mobile (a lost answer) and does not create it again', async () => {
    const h = harness();
    const o = owner(1);
    await h.client.post(`/chapters/${h.chapters[0]}/contacts`, [{ firstName: 'Dovid', lastName: 'Levi', mobile: o.mobile, email: o.email }]);
    const r = await openIn(h);
    expect(h.fake.count('contacts')).toBe(1);
    expect(posts(h.fake, '/contacts')).toHaveLength(1); // only the test's own create
    expect(r.ownerRef).toBe(`o:${h.chapters[0]}:${h.fake.contactId(o.mobile)}`);
    expect(h.fake.count('perdiem')).toBe(1);
  });

  it('with the ledger lost, the same enrolment finds its contact by mobile and its account answers accountCreated false: success, one of each', async () => {
    const h = harness();
    const a = await openIn(h);
    const fresh = harness({ fake: h.fake, clock: h.clock });
    expect(await fresh.adapter.openAccount({ subjectId: 'enrol-1', homeRef: h.homes[0], owner: owner(1) }, keyOf(1))).toEqual(a);
    expect(h.fake.count('contacts')).toBe(1);
    expect(h.fake.count('perdiem')).toBe(1);
    expect(h.fake.count('accounts')).toBe(0); // no wallet was made
  });

  it('a second adapter on the same ledger replays without any create', async () => {
    const h = harness();
    const a = await openIn(h);
    const again = harness({ fake: h.fake, clock: h.clock, ledger: h.ledger }).adapter;
    const creates = posts(h.fake, '/contacts').length + posts(h.fake, '/accounts').length;
    expect(await again.openAccount({ subjectId: 'enrol-1', homeRef: h.homes[0], owner: owner(1) }, keyOf(9))).toEqual(a);
    expect(posts(h.fake, '/contacts').length + posts(h.fake, '/accounts').length).toBe(creates);
  });

  it('answers a per-item error: true on the account create as PROVIDER_UNAVAILABLE, and the key is not bound', async () => {
    const h = harness();
    h.fake.accountProvisionError = 'PROVISION_FAILED';
    await expect(h.adapter.openAccount({ subjectId: 'enrol-1', homeRef: h.homes[0], owner: owner(1) }, keyOf(1))).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE', message: UNAVAILABLE.replace('is not available', 'could not provision the account') });
    h.fake.accountProvisionError = undefined;
    expect((await openIn(h)).status).toBe('open');
    expect(h.fake.count('contacts')).toBe(1);
    expect(h.fake.count('perdiem')).toBe(1);
  });

  it('keeps a wallet apart: a wallet account is not a per-diem for account, move or moveStatus, and nothing moves', async () => {
    const h = harness();
    h.fake.fund(h.chapters[0], 1_000n);
    const o = owner(5);
    const c = (await h.client.post(`/chapters/${h.chapters[0]}/contacts`, [{ firstName: 'Dovid', lastName: 'Levi', mobile: o.mobile, email: o.email }])).data as { id: number }[];
    await h.client.post(`/chapters/${h.chapters[0]}/accounts`, { items: [{ contactId: c[0]!.id, product: 'wallet', withDigitalCard: false }], idempotencyKey: bookWireKey('t:', 'w') });
    const walletRef = `d:${h.chapters[0]}:${h.fake.walletId(c[0]!.id)}`;
    await expect(h.adapter.account(walletRef)).rejects.toMatchObject({ code: 'UNKNOWN_ACCOUNT' });
    await expect(h.adapter.move(move(h.homes[0], walletRef, 100n), 'move-key-0001')).rejects.toMatchObject({ code: 'UNKNOWN_ACCOUNT' });
    expect(bookPosts(h.fake)).toHaveLength(0);
    // a wallet credit (T-0741) is a payment between checking and a wallet: not a per-diem payment
    const booked = await h.client.post(`/chapters/${h.chapters[0]}/payments`, { type: 'book', payments: [item(h.fake.checkingId(h.chapters[0]), String(h.fake.walletId(c[0]!.id)), 100, 'wallet credit', bookWireKey('t:', 'c'))] });
    const walletPayment = ((booked.data as { results: { paymentId: string }[] }).results[0]!).paymentId;
    await expect(h.adapter.moveStatus(`p:${h.chapters[0]}:${walletPayment}`)).rejects.toMatchObject({ code: 'UNKNOWN_ACCOUNT' });
  });

  it('posts ONE book item per move, checking to the account or back, with a strict v4 wire key derived from our key and the memo as description', async () => {
    const h = harness();
    const a = await openIn(h);
    h.fake.fund(h.chapters[0], 10_000n);
    await h.adapter.move(move(h.homes[0], a.accountRef, 3_000n, 'week 1'), 'move-key-0001');
    await h.adapter.move(move(a.accountRef, h.homes[0], 1_000n, 'week 2'), 'move-key-0002');
    const sent = bookPosts(h.fake);
    expect(sent).toHaveLength(2);
    const checking = h.fake.checkingId(h.chapters[0]);
    const id = String(accountIdOf(a.accountRef));
    const items = sent.map((s) => (s.body as { data: { type: string; payments: Record<string, unknown>[] } }).data);
    for (const d of items) {
      expect(d.type).toBe('book');
      expect(d.payments).toHaveLength(1);
      expect(d.payments[0]!['idempotencyKey']).toMatch(V4);
    }
    expect(items[0]!.payments[0]).toEqual(item(checking, id, 3_000, 'week 1', wire('move-key-0001')));
    expect(items[1]!.payments[0]).toEqual(item(id, checking, 1_000, 'week 2', wire('move-key-0002')));
    expect(sent.every((s) => s.path === `/chapters/${h.chapters[0]}/payments`)).toBe(true);
    // another key derives another wire key; the same key always the same one
    expect(wire('move-key-0001')).toBe(wire('move-key-0001'));
    expect(wire('move-key-0001')).not.toBe(wire('move-key-0002'));
  });

  it('uses the chapter open checking account as the home side, and a chapter with none is PROVIDER_UNAVAILABLE with nothing posted or bound', async () => {
    const h = harness();
    const a = await openIn(h);
    h.fake.fund(h.chapters[0], 1_000n);
    h.fake.setSubAccountStatus(h.chapters[0], 'Closed'); // the chapter's checking account is no longer open
    await expect(h.adapter.move(move(h.homes[0], a.accountRef, 100n), 'move-key-0001')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE', message: UNAVAILABLE });
    expect(bookPosts(h.fake)).toHaveLength(0);
    h.fake.setSubAccountStatus(h.chapters[0], 'Open');
    expect(await h.adapter.move(move(h.homes[0], a.accountRef, 100n), 'move-key-0001')).toMatchObject({ status: 'sent' });
  });

  it('maps a rejected item by its code: InsufficientFunds, ACCOUNT_FROZEN and ACCOUNT_CLOSED; an unknown code is PROVIDER_UNAVAILABLE, never guessed', async () => {
    const h = harness();
    const a = await openIn(h);
    h.fake.fund(h.chapters[0], 10_000n);
    h.fake.refuseBook(wire('move-key-0001'), 'ACCOUNT_FROZEN');
    h.fake.refuseBook(wire('move-key-0002'), 'ACCOUNT_CLOSED');
    h.fake.refuseBook(wire('move-key-0003'), 'INSUFFICIENT_FUNDS');
    h.fake.refuseBook(wire('move-key-0004'), 'SOMETHING_NEW');
    const rejected = (reason: string) => ({ status: 'rejected', reason });
    expect(await h.adapter.move(move(h.homes[0], a.accountRef, 100n), 'move-key-0001')).toEqual(rejected('ACCOUNT_FROZEN'));
    expect(await h.adapter.move(move(h.homes[0], a.accountRef, 100n), 'move-key-0002')).toEqual(rejected('ACCOUNT_CLOSED'));
    expect(await h.adapter.move(move(h.homes[0], a.accountRef, 100n), 'move-key-0003')).toEqual(rejected('INSUFFICIENT_FUNDS'));
    await expect(h.adapter.move(move(h.homes[0], a.accountRef, 100n), 'move-key-0004')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE', message: UNAVAILABLE });
    // a rejection is the answer for its key; the unmapped refusal bound nothing, so the same key goes through once the vendor is itself again
    expect(await h.adapter.move(move(h.homes[0], a.accountRef, 100n), 'move-key-0001')).toEqual(rejected('ACCOUNT_FROZEN'));
    expect(bookPosts(h.fake)).toHaveLength(4);
    expect(await h.adapter.move(move(h.homes[0], a.accountRef, 100n), 'move-key-0004')).toMatchObject({ status: 'sent' });
    expect(h.fake.checkingBalance(h.chapters[0])).toBe(9_900n);
  });

  it('answers Pending as pending, and moveStatus reads it: pending, then sent, then the rejection if the vendor fails it', async () => {
    const h = harness();
    const a = await openIn(h);
    h.fake.fund(h.chapters[0], 10_000n);
    h.fake.bookStatus(wire('move-key-0001'), 'Pending');
    const first = await h.adapter.move(move(h.homes[0], a.accountRef, 1_000n), 'move-key-0001');
    expect(first).toMatchObject({ status: 'pending' });
    expect(await h.adapter.moveStatus(paymentOf(first))).toEqual({ status: 'pending' }); // the read right after the create
    expect(await h.adapter.moveStatus(paymentOf(first))).toEqual({ status: 'sent' });
    expect(await h.adapter.move(move(h.homes[0], a.accountRef, 1_000n), 'move-key-0001')).toEqual({ paymentRef: paymentOf(first), status: 'sent' });
    expect(bookPosts(h.fake)).toHaveLength(1);
    // a Pending payment the vendor fails: the status read says rejected with the reason it gave
    h.fake.autoSettlePendingBook = false;
    h.fake.bookStatus(wire('move-key-0002'), 'Pending');
    const second = await h.adapter.move(move(h.homes[0], a.accountRef, 100n), 'move-key-0002');
    h.fake.setChecking(h.chapters[0], 0n);
    h.fake.settleBook(paymentOf(second).split(':')[2]!);
    expect(await h.adapter.moveStatus(paymentOf(second))).toEqual({ status: 'rejected', reason: 'INSUFFICIENT_FUNDS' });
    expect(await h.adapter.move(move(h.homes[0], a.accountRef, 100n), 'move-key-0002')).toEqual({ status: 'rejected', reason: 'INSUFFICIENT_FUNDS' });
  });

  it('reads a transport error after the post back by description: pending with the found paymentRef and NO second post; the same key then answers sent', async () => {
    const h = harness();
    const a = await openIn(h);
    h.fake.fund(h.chapters[0], 10_000n);
    h.fake.loseNextResponse();
    const first = await h.adapter.move(move(h.homes[0], a.accountRef, 2_000n, 'lost answer'), 'move-key-0001');
    expect(first).toMatchObject({ status: 'pending' });
    expect(bookPosts(h.fake)).toHaveLength(1);
    expect(h.fake.bookPaymentIds(h.chapters[0]).map((p) => p.id)).toEqual([paymentOf(first).split(':')[2]]);
    expect(h.fake.calls.filter((c) => c.method === 'GET' && c.path.endsWith('/payments')).length).toBeGreaterThan(0); // the read-back
    expect(await h.adapter.move(move(h.homes[0], a.accountRef, 2_000n, 'lost answer'), 'move-key-0001')).toEqual({ paymentRef: paymentOf(first), status: 'sent' });
    expect(bookPosts(h.fake)).toHaveLength(1);
    expect(h.fake.checkingBalance(h.chapters[0])).toBe(8_000n);
  });

  it('treats an item with no payment id (a lost item) and DUPLICATE_PAYMENT the same way: read back, never a new key', async () => {
    const h = harness();
    const a = await openIn(h);
    h.fake.fund(h.chapters[0], 10_000n);
    h.fake.loseBookAnswer(wire('move-key-0001'));
    const lost = await h.adapter.move(move(h.homes[0], a.accountRef, 500n), 'move-key-0001');
    expect(lost).toMatchObject({ status: 'pending' });
    // a vendor that answers DUPLICATE_PAYMENT to a repeat: a fresh adapter (no ledger) re-sends the SAME wire key and reads the first payment back
    h.fake.duplicateKeys = 'error';
    const fresh = harness({ fake: h.fake, clock: h.clock }).adapter;
    expect(await fresh.move(move(h.homes[0], a.accountRef, 500n), 'move-key-0001')).toMatchObject({ status: 'pending', paymentRef: paymentOf(lost) });
    expect(bookPosts(h.fake).map((s) => ((s.body as { data: { payments: { idempotencyKey: string }[] } }).data).payments[0]!.idempotencyKey)).toEqual([wire('move-key-0001'), wire('move-key-0001')]);
    expect(h.fake.bookPaymentIds(h.chapters[0])).toHaveLength(1);
    expect(h.fake.checkingBalance(h.chapters[0])).toBe(9_500n);
  });

  it('reads back only payments from this key onward: an earlier identical payment is not ours, and two matches are PROVIDER_UNAVAILABLE with no second post', async () => {
    const h = harness();
    const a = await openIn(h);
    h.fake.fund(h.chapters[0], 10_000n);
    const earlier = paymentOf(await h.adapter.move(move(h.homes[0], a.accountRef, 700n), 'move-key-0001'));
    h.clock.t = new Date(h.clock.t.getTime() + 600_000);
    h.fake.loseNextResponse();
    const later = await h.adapter.move(move(h.homes[0], a.accountRef, 700n), 'move-key-0002');
    expect(later).toMatchObject({ status: 'pending' });
    expect(paymentOf(later)).not.toBe(earlier);
    // now an identical payment inside the window: the read-back cannot tell them apart and says so
    h.fake.loseNextResponse();
    await expect(h.adapter.move(move(h.homes[0], a.accountRef, 700n), 'move-key-0003')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE', message: UNAVAILABLE });
    expect(bookPosts(h.fake)).toHaveLength(3);
    // called again with the same key: still two hits, still unavailable, and still no post
    await expect(h.adapter.move(move(h.homes[0], a.accountRef, 700n), 'move-key-0003')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE', message: UNAVAILABLE });
    expect(bookPosts(h.fake)).toHaveLength(3);
  });

  it('sends the same wire key again only after a read-back that found nothing (a request that never landed)', async () => {
    let drop = true;
    const attempts: string[] = [];
    const h = harness({
      wrap: (real) => (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (init?.method === 'POST' && url.endsWith('/payments')) {
          attempts.push((JSON.parse(init.body as string) as { data: { payments: { idempotencyKey: string }[] } }).data.payments[0]!.idempotencyKey);
          // the first request never reaches the vendor
          if (drop) {
            drop = false;
            return Promise.reject(new TypeError('connect ECONNRESET'));
          }
        }
        return real(input, init);
      },
    });
    const a = await openIn(h);
    h.fake.fund(h.chapters[0], 10_000n);
    await expect(h.adapter.move(move(h.homes[0], a.accountRef, 300n), 'move-key-0001')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE', message: UNAVAILABLE });
    expect(h.fake.bookPaymentIds(h.chapters[0])).toHaveLength(0);
    const again = await h.adapter.move(move(h.homes[0], a.accountRef, 300n), 'move-key-0001');
    expect(again).toMatchObject({ status: 'sent' });
    expect(h.fake.bookPaymentIds(h.chapters[0])).toHaveLength(1);
    // two attempts, one wire key: the second is the first one's key, sent again only after the read-back found nothing
    expect(attempts).toEqual([wire('move-key-0001'), wire('move-key-0001')]);
    expect(h.fake.calls.filter((c) => c.method === 'GET' && c.path.endsWith('/payments')).length).toBeGreaterThan(0);
  });

  it('a 5xx on the post where the payment LANDED is read back: pending with its paymentRef, and the payment is never posted again', async () => {
    const h = harness();
    const a = await openIn(h);
    h.fake.fund(h.chapters[0], 10_000n);
    h.fake.loseNextResponse(503); // the payment is booked, the gateway answers 503
    const first = await h.adapter.move(move(h.homes[0], a.accountRef, 800n, 'landed then 503'), 'move-key-0001');
    expect(first).toMatchObject({ status: 'pending' });
    expect(h.fake.bookPaymentIds(h.chapters[0]).map((p) => p.id)).toEqual([paymentOf(first).split(':')[2]]);
    expect(bookPosts(h.fake)).toHaveLength(1);
    expect(await h.adapter.move(move(h.homes[0], a.accountRef, 800n, 'landed then 503'), 'move-key-0001')).toEqual({ paymentRef: paymentOf(first), status: 'sent' });
    expect(bookPosts(h.fake)).toHaveLength(1);
    expect(h.fake.checkingBalance(h.chapters[0])).toBe(9_200n);
  });

  // The read-back itself can fail after the post landed: the key keeps its `at` record and the NEXT call must read back before it sends anything.
  const failFirstList = () => {
    let failed = false;
    return (real: typeof globalThis.fetch): typeof globalThis.fetch => async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (!failed && (init?.method ?? 'GET') === 'GET' && /\/payments\?/.test(url)) {
        failed = true;
        return new Response(JSON.stringify({ message: 'Unavailable' }), { status: 503, headers: { 'content-type': 'application/json' } });
      }
      return real(input, init);
    };
  };

  it('a call that left a record and got an unknown outcome: the next call on the key reads back FIRST and does not post when the payment landed', async () => {
    const h = harness({ wrap: failFirstList() });
    const a = await openIn(h);
    h.fake.fund(h.chapters[0], 10_000n);
    h.fake.loseNextResponse(); // landed, answer lost, and the read-back in the same call fails (503)
    await expect(h.adapter.move(move(h.homes[0], a.accountRef, 600n), 'move-key-0001')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE', message: UNAVAILABLE });
    expect(bookPosts(h.fake)).toHaveLength(1);
    expect(h.fake.bookPaymentIds(h.chapters[0])).toHaveLength(1);
    const again = await h.adapter.move(move(h.homes[0], a.accountRef, 600n), 'move-key-0001');
    expect(again).toMatchObject({ status: 'pending', paymentRef: `p:${h.chapters[0]}:${h.fake.bookPaymentIds(h.chapters[0])[0]!.id}` });
    expect(bookPosts(h.fake)).toHaveLength(1); // read back, not re-sent
    expect(h.fake.checkingBalance(h.chapters[0])).toBe(9_400n);
  });

  it('a read-back cut short by the page cap (the payment is beyond 20 pages) is PROVIDER_UNAVAILABLE on every call and never posts again', async () => {
    const h = harness({ wrap: failFirstList() });
    const a = await openIn(h);
    h.fake.fund(h.chapters[0], 100_000n);
    h.fake.loseNextResponse();
    await expect(h.adapter.move(move(h.homes[0], a.accountRef, 600n, 'target'), 'move-key-0001')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    // 45 newer payments push the target past the 20 pages (of 2) the read-back walks
    const filler = (n: number) => item(h.fake.checkingId(h.chapters[0]), String(accountIdOf(a.accountRef)), 1, 'filler', bookWireKey('filler:', String(n)));
    for (let n = 0; n < 45; n += 9) await h.client.post(`/chapters/${h.chapters[0]}/payments`, { type: 'book', payments: Array.from({ length: 9 }, (_, i) => filler(n + i)) });
    const posted = bookPosts(h.fake).length;
    for (let i = 0; i < 2; i++) {
      await expect(h.adapter.move(move(h.homes[0], a.accountRef, 600n, 'target'), 'move-key-0001')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE', message: UNAVAILABLE });
      expect(bookPosts(h.fake)).toHaveLength(posted);
    }
    expect(h.fake.bookPaymentIds(h.chapters[0]).filter((p) => p.id).length).toBe(46);
  });

  it('a vendor that ignores the page offset (a list that never advances) is a cut list: PROVIDER_UNAVAILABLE, no second post', async () => {
    const h = harness();
    const a = await openIn(h);
    h.fake.fund(h.chapters[0], 10_000n);
    for (const n of [1, 2, 3]) await h.adapter.move(move(h.homes[0], a.accountRef, 10n, 'earlier'), `earlier-key-000${n}`);
    h.fake.bookListOrder = 'oldest';
    h.fake.ignoreOffset = true;
    h.fake.loseNextResponse();
    await expect(h.adapter.move(move(h.homes[0], a.accountRef, 600n, 'target'), 'move-key-0001')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    await expect(h.adapter.move(move(h.homes[0], a.accountRef, 600n, 'target'), 'move-key-0001')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(bookPosts(h.fake)).toHaveLength(4);
  });

  it('a vendor id that is not a safe path segment is refused as UNKNOWN_ACCOUNT before it reaches a URL, a ref or the ledger', async () => {
    const rewrite = (path: RegExp, from: string, to: string) => (real: typeof globalThis.fetch): typeof globalThis.fetch => async (input, init) => {
      const res = await real(input, init);
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      return path.test(new URL(url).pathname) && (init?.method ?? 'GET') === 'POST' ? new Response((await res.text()).replace(from, to), { status: res.status, headers: { 'content-type': 'application/json' } }) : res;
    };
    const contact = harness({ wrap: rewrite(/\/contacts$/, '"id":1,', '"id":"../1",') });
    await expect(contact.adapter.openAccount({ subjectId: 'enrol-1', homeRef: contact.homes[0], owner: owner(1) }, keyOf(1))).rejects.toMatchObject({ code: 'UNKNOWN_ACCOUNT' });
    expect(contact.fake.calls.filter((c) => c.path.includes('..'))).toHaveLength(0);
    const pay = harness({ wrap: rewrite(/\/payments$/, '"paymentId":"', '"paymentId":"../') });
    const a = await openIn(pay);
    pay.fake.fund(pay.chapters[0], 1_000n);
    await expect(pay.adapter.move(move(pay.homes[0], a.accountRef, 100n), 'move-key-0001')).rejects.toMatchObject({ code: 'UNKNOWN_ACCOUNT' });
    expect(pay.fake.calls.filter((c) => c.path.includes('..'))).toHaveLength(0);
  });

  it('transactions pages the account feed with the window, repeats the lower bound, drops the upper bound and lists each row once', async () => {
    // a vendor that repeats the first row of the previous page at the top of the next one (a row made while we page)
    let previous: unknown;
    const dup = (real: typeof globalThis.fetch): typeof globalThis.fetch => async (input, init) => {
      const res = await real(input, init);
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (!url.includes('/transactions')) return res;
      const body = (await res.json()) as { data: unknown[]; meta?: unknown };
      const repeated = url.includes('pagination[offset]=0') ? body.data : previous === undefined ? body.data : [previous, ...body.data];
      previous = body.data[0];
      return new Response(JSON.stringify({ ...body, data: repeated }), { status: res.status, headers: { 'content-type': 'application/json' } });
    };
    const h = harness({ wrap: dup });
    const a = await openIn(h);
    h.fake.fund(h.chapters[0], 100_000n);
    const stamps: string[] = [];
    for (const n of [1, 2, 3, 4]) {
      await h.adapter.move(move(h.homes[0], a.accountRef, BigInt(n) * 100n, `m${n}`), `move-key-000${n}`);
      stamps.push(h.clock.t.toISOString());
      h.clock.t = new Date(h.clock.t.getTime() + 1_000);
    }
    const rows = await collect(h.adapter.transactions({ accountRef: a.accountRef, from: stamps[1]!, to: stamps[3]! }));
    // m2 and m3: from inclusive, to (m4's instant, inclusive at the vendor) dropped, the repeated row once
    expect(rows.map((r) => r.memo)).toEqual(['m2', 'm3']);
    expect(new Set(rows.map((r) => r.transactionRef)).size).toBe(2);
    const feed = h.fake.calls.filter((c) => c.path.endsWith(`/accounts/${accountIdOf(a.accountRef)}/transactions`));
    expect(feed.length).toBeGreaterThan(1); // paged (page size 2 against 4 rows)
    expect(feed.every((c) => c.query['filter[createdAt][min]'] === stamps[1] && c.query['filter[createdAt][max]'] === stamps[3])).toBe(true);
  });

  it('gives the two rows of one booked payment (one per account) the same paymentRef, and a credit the vendor posts none', async () => {
    const h = harness();
    const a = await openIn(h);
    h.fake.fund(h.chapters[0], 5_000n);
    h.fake.creditWallet(accountIdOf(a.accountRef), 10n);
    const p = paymentOf(await h.adapter.move(move(h.homes[0], a.accountRef, 900n, 'x'), 'move-key-0001'));
    const rows = await collect(h.adapter.transactions({ accountRef: a.accountRef, ...window }));
    expect(rows.map((r) => r.paymentRef)).toEqual([undefined, p]);
    const home = h.fake.accountRows(h.fake.checkingId(h.chapters[0])).filter((r) => r.paymentId !== undefined);
    expect(`p:${h.chapters[0]}:${home[0]!.paymentId}`).toBe(p);
  });

  it('reads a list row as the sandbox lists it: the memo from `summary` (the `title` is the bank\'s label), the row\'s own `id` as the transaction ref, and no paymentRef from a row with no `transactionId` (T-1672; keys observed on the sandbox 2026-12-17)', async () => {
    let rowsOf: (accountId: string) => unknown[] = () => [];
    const h = harness({ wrap: (real) => async (input, init) => {
      const m = /\/accounts\/(\d+)\/transactions$/.exec(new URL(String(input)).pathname);
      return m && (init?.method ?? 'GET') === 'GET' ? new Response(JSON.stringify({ data: rowsOf(m[1]!), meta: { pagination: { total: rowsOf(m[1]!).length } } }), { status: 200, headers: { 'content-type': 'application/json' } }) : real(input, init);
    } });
    const a = await openIn(h);
    const id = String(accountIdOf(a.accountRef));
    const at = '2026-11-03T09:00:00.000Z';
    const c900: WireCents = 900;
    // The key set observed: id, accountId, type, direction, amount, title, summary, createdAt, transactionTags (+ counterparty on a book row). Made-up values.
    rowsOf = (accountId) => [{ id: '9001', accountId, type: 'bookTransaction', direction: 'Credit', amount: c900, title: 'Book payment', summary: 'ZUZ-per-diem-memo', createdAt: at, transactionTags: [], counterparty: { accountId: '3001' } }];
    const rows = await collect(h.adapter.transactions({ accountRef: a.accountRef, ...window }));
    expect(rows).toEqual([{ transactionRef: `t:${h.chapters[0]}:9001`, kind: 'credit', amount: USD(900n), postedAt: at, memo: 'ZUZ-per-diem-memo' }]);
    expect(id).toMatch(/^\d+$/);
  });

  it('answers a 429, a 5xx, a transport error, an unreadable body and an unknown status as PROVIDER_UNAVAILABLE with fixed text, never the vendor message', async () => {
    const echo = 'ECHO-Dovid-Levi-+14155551001-s1@example.test';
    const mode: { v: 'ok' | 'echo500' | 'reset' | 'html' | 'weird' } = { v: 'ok' };
    const h = harness({
      wrap: (real) => async (input, init) => {
        if (mode.v === 'echo500') return new Response(JSON.stringify({ message: echo, statusCode: 500 }), { status: 500, headers: { 'content-type': 'application/json' } });
        if (mode.v === 'reset') throw new TypeError(echo);
        if (mode.v === 'html') return new Response(`<html>${echo}</html>`, { status: 200, headers: { 'content-type': 'text/html' } });
        const res = await real(input, init);
        if (mode.v === 'weird') return new Response((await res.text()).replace('"status":"Open"', `"status":"Weird ${echo}"`), { status: res.status, headers: { 'content-type': 'application/json' } });
        return res;
      },
    });
    const a = await openIn(h);
    const failures: unknown[] = [];
    const attempt = async (fn: () => Promise<unknown>) => {
      try {
        await fn();
        failures.push(undefined);
      } catch (e) {
        failures.push(e);
      }
    };
    h.fake.rateLimited = true;
    await attempt(() => h.adapter.account(a.accountRef));
    h.fake.rateLimited = false;
    for (const m of ['echo500', 'reset', 'html', 'weird'] as const) {
      mode.v = m;
      await attempt(() => h.adapter.account(a.accountRef));
      await attempt(() => collect(h.adapter.transactions({ accountRef: a.accountRef, ...window })));
      // (an unknown status is only ever read from an account; a payment read has none)
      if (m !== 'weird') await attempt(() => h.adapter.moveStatus(`p:${h.chapters[0]}:bp000001`));
      await attempt(() => h.adapter.openAccount({ subjectId: 'enrol-9', homeRef: h.homes[0], owner: owner(9) }, keyOf(9)));
    }
    expect(failures).toHaveLength(16);
    for (const f of failures) {
      expect(f).toBeInstanceOf(MemberAccountError);
      expect(f).toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
      const e = f as Error;
      expect(`${e.message} ${e.stack ?? ''} ${JSON.stringify(e)} ${String(e)}`).not.toMatch(/ECHO|Dovid|Levi|14155551001|example\.test|Weird/);
    }
  });

  it('never returns or stores an account number, a routing number or personal data: the ledger holds keyed hashes and vendor ids only', async () => {
    const entries = new Map<string, { body: string; result: unknown }>();
    const ledger: KeyLedger = { get: async (k) => entries.get(k), put: async (k, v) => void entries.set(k, v), putIfAbsent: async (k, v) => (entries.has(k) ? false : (entries.set(k, v), true)) };
    const h = harness({ ledger });
    const secretOwner = owner(1, { firstName: 'Zelig', lastName: 'Perlmutter', dateOfBirth: '2003-03-03' });
    const r = await h.adapter.openAccount({ subjectId: 'enrol-secret', homeRef: h.homes[0], owner: secretOwner }, keyOf(1));
    if (!('accountRef' in r)) throw new Error('expected an account');
    h.fake.fund(h.chapters[0], 10_000n);
    const m = await h.adapter.move(move(h.homes[0], r.accountRef, 1_234n, 'MEMO-SECRET'), 'move-key-0001');
    const view = await h.adapter.account(r.accountRef);
    const rows = await collect(h.adapter.transactions({ accountRef: r.accountRef, ...window }));
    const status = await h.adapter.moveStatus(paymentOf(m));
    const json = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? String(x) : x));
    // the rows carry the vendor's memo by design (untrusted text for the caller); nothing else repeats it
    const out = json([r, m, view, status, [...entries]]);
    expect(Object.keys(view).sort()).toEqual(['available', 'balance', 'hold', 'status']);
    // the vendor shows the numbers unmasked on its own account read and list; they stop at the adapter
    const number = h.fake.walletNumber(accountIdOf(r.accountRef));
    expect(((await h.client.get(`/chapters/${h.chapters[0]}/accounts/${accountIdOf(r.accountRef)}`)).data as { accountNumber: string }).accountNumber).toBe(number);
    for (const secret of [number, '084106768', 'Zelig', 'Perlmutter', secretOwner.email, secretOwner.mobile, '2003', 'enrol-secret', 'MEMO-SECRET']) expect(out, secret).not.toContain(secret);
    expect(json(rows)).not.toMatch(/accountNumber|routingNumber|084106768/);
    expect(json([...entries])).not.toContain('1234');
    // what is stored are keyed hashes (hex) and the vendor's ids
    for (const [k, v] of entries) {
      expect(k, k).toMatch(/^perdiem:(key|subject|mobile|move|send|answered|used|sent|rejected|payment|found|account|contact):/);
      expect(v.body).toMatch(/^([0-9a-f]{64})?$/);
      // an enrolment's entries are named by a keyed hash, never by the enrolment
      if (/^perdiem:(subject|account|mobile):/.test(k)) expect(k).toMatch(/^perdiem:\w+:[0-9a-f]{64}$/);
    }
  });

  it('binds keys to a keyed hash per instance: another hmacKey on the same ledger does not recognise a key as its own input', async () => {
    const h = harness();
    await openIn(h);
    const other = harness({ fake: h.fake, clock: h.clock, ledger: h.ledger, hmacKey: 'a-different-mac-key-for-this-instance-0123' });
    await expect(other.adapter.openAccount({ subjectId: 'enrol-1', homeRef: h.homes[0], owner: owner(1) }, keyOf(1))).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(() => new CrowdedPerDiemAccounts({ client: h.client, hmacKey: 'short' })).toThrow(/hmacKey/);
    expect(() => new CrowdedPerDiemAccounts({ client: h.client } as never)).toThrow(/hmacKey/);
  });

  it('is a MemberAccountPort that the T-1149 guard does not refuse: not a funding, sub-account or mirror port, and none of the three retired classes', async () => {
    const h = harness();
    expect(isMemberAccountPort(h.adapter)).toBe(true);
    expect(isFundingAccountPort(h.adapter)).toBe(false);
    expect(isMemberSubAccountPort(h.adapter)).toBe(false);
    expect(isMirrorPort(h.adapter)).toBe(false);
    for (const retired of [CrowdedMirror, CrowdedMemberAccounts, CrowdedMemberSubAccounts]) expect(h.adapter instanceof retired).toBe(false);
  });
});

describe('the digital card made with a per-diem (T-2279)', () => {
  const PERDIEM = { 'filter[depositProduct][]': 'perdiem' };
  const listed = async (h: Harness, query: Record<string, string> = PERDIEM) => {
    const out: { cardId: string; accountId: string }[] = [];
    for await (const c of h.client.list(`/chapters/${h.chapters[0]}/cards`, query)) out.push(c as { cardId: string; accountId: string });
    return out;
  };
  const accountPosts = (h: Harness) => posts(h.fake, '/accounts').map((c) => (c.body as { data: { items: Record<string, unknown>[]; idempotencyKey: string } }).data);
  const again = (h: Harness, n = 1) => h.adapter.openAccount({ subjectId: `enrol-${n}`, homeRef: h.homes[0], owner: owner(n) }, keyOf(n));
  const isCards = (input: unknown) => /\/cards\?/.test(String(input));

  it('asks for the card in the one account create, and the card port reads the card it names', async () => {
    const h = harness();
    const r = await openIn(h);
    const sent = accountPosts(h);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.items).toEqual([{ contactId: r.ownerRef.split(':')[2], product: 'perdiem', withDigitalCard: true }]);
    const cards = await listed(h);
    expect(cards.map((c) => c.accountId)).toEqual([String(accountIdOf(r.accountRef))]);
    expect(await listed(h, {})).toEqual([]); // hidden without the filter
    expect(r.cardRef).toBe(`k:${h.chapters[0]}:${cards[0]!.cardId}`);
    expect(await new CrowdedMemberCards({ client: h.client, hmacKey: MAC_KEY }).cardStatus(r.cardRef!)).toEqual({ status: 'active' });
  });

  it('names each account its own card past the first page of the list, and a repeat makes neither a second account nor a second card', async () => {
    const h = harness();
    const all = [await openIn(h, 1), await openIn(h, 2), await openIn(h, 3)];
    expect(new Set(all.map((r) => r.cardRef)).size).toBe(3);
    for (const [i, r] of all.entries()) expect(await again(h, i + 1)).toEqual(r);
    expect(h.fake.count('perdiem')).toBe(3);
    expect(await listed(h)).toHaveLength(3);
  });

  it('a lost answer to the create: the repeat sends the same body and key, and finds the one account and its card', async () => {
    let lose = true;
    const h = harness({
      wrap: (real) => async (input, init) => {
        const res = await real(input, init);
        if (lose && init?.method === 'POST' && String(input).endsWith('/accounts')) {
          lose = false;
          throw new Error('cut');
        }
        return res;
      },
    });
    await expect(again(h)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    const r = await again(h);
    const sent = accountPosts(h);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);
    const cards = await listed(h);
    expect(cards).toHaveLength(1);
    expect(r).toMatchObject({ status: 'open', cardRef: `k:${h.chapters[0]}:${cards[0]!.cardId}` });
  });

  it('an account already there with no card (accountCreated false) opens with no card named and no other call for one', async () => {
    const h = harness();
    const o = owner(1);
    const c = (await h.client.post(`/chapters/${h.chapters[0]}/contacts`, [{ firstName: 'Dovid', lastName: 'Levi', mobile: o.mobile, email: o.email }])).data as { id: number }[];
    // The create this adapter sent before it asked for a card: same contact, another body, so it must be another key.
    await h.client.post(`/chapters/${h.chapters[0]}/accounts`, { items: [{ contactId: String(c[0]!.id), product: 'perdiem', withDigitalCard: false }], idempotencyKey: uuidFromKey(`funding-perdiem:${c[0]!.id}`) });
    const r = await openIn(h);
    expect(r).toMatchObject({ status: 'open', accountRef: `d:${h.chapters[0]}:${h.fake.walletId(c[0]!.id, 'perdiem')}` });
    expect('cardRef' in r).toBe(false);
    expect(h.fake.count('perdiem')).toBe(1);
    expect(await listed(h)).toEqual([]);
    expect(posts(h.fake, '/cards')).toHaveLength(0);
  });

  it('a card list that fails, cannot be read or shows two digital cards on the account names none, and the account is still open', async () => {
    const answers: Record<string, (real: () => Promise<Response>) => Promise<Response>> = {
      'a 503': async () => new Response('{}', { status: 503 }),
      'no answer': async () => Promise.reject(new Error('cut')),
      'an odd card id': async (real) => new Response((await (await real()).text()).replace(/"cardId":"[^"]*"/g, '"cardId":"../1"'), { status: 200 }),
      'another account': async (real) => new Response((await (await real()).text()).replace(/"accountId":"[^"]*"/g, '"accountId":"999999"'), { status: 200 }),
      'another contact': async (real) => new Response((await (await real()).text()).replace(/"contactId":"[^"]*"/g, '"contactId":"999999"'), { status: 200 }),
    };
    for (const [what, answer] of Object.entries(answers)) {
      let bad = true;
      const h = harness({ wrap: (real) => (input, init) => (bad && isCards(input) ? answer(() => real(input, init)) : real(input, init)) });
      const r = await openIn(h);
      expect(r.status, what).toBe('open');
      expect('cardRef' in r, what).toBe(false);
      bad = false;
      expect(await again(h), what).toMatchObject({ accountRef: r.accountRef, cardRef: expect.stringMatching(/^k:/) as string });
    }
    const h = harness();
    const r = await openIn(h);
    h.fake.putCardOn(h.fake.addCard(h.chapters[0]!), accountIdOf(r.accountRef));
    expect('cardRef' in (await again(h))).toBe(false);
    // A physical card on the account is not the digital one.
    const k = harness();
    const one = await openIn(k);
    k.fake.putCardOn(k.fake.addCard(k.chapters[0]!, { type: 'physical' }), accountIdOf(one.accountRef));
    expect(await again(k)).toEqual(one);
  });

  it('a card row with no contact is matched by its account, product and type', async () => {
    const h = harness({ wrap: (real) => async (input, init) => (isCards(input) ? new Response((await (await real(input, init)).text()).replace(/"contactId":"[^"]*",/g, ''), { status: 200 }) : real(input, init)) });
    expect((await openIn(h)).cardRef).toMatch(/^k:/);
  });

  it('a card that two pages of a shifting list both show counts once', async () => {
    let shift = false;
    // Every page after the first starts one row early, so the last row of page one is also the first of page two.
    const h = harness({ wrap: (real) => (input, init) => real(shift && isCards(input) ? String(input).replace(/(pagination\[offset\]=)([1-9]\d*)/, (_m, k: string, n: string) => `${k}${Number(n) - 1}`) : input, init) });
    const all = [await openIn(h, 1), await openIn(h, 2), await openIn(h, 3)];
    shift = true;
    const before = h.fake.calls.length;
    expect(await again(h, 2)).toEqual(all[1]);
    expect(h.fake.calls.slice(before).filter((c) => c.path.endsWith('/cards'))).toHaveLength(2);
  });

  it('reads at most 20 pages of cards: a longer list names none, even with the card on its first page', async () => {
    const h = harness();
    const r = await openIn(h);
    for (let i = 0; i < 39; i++) h.fake.addCard(h.chapters[0]!);
    expect(await again(h)).toEqual(r); // 40 cards, two a page: the whole list
    h.fake.addCard(h.chapters[0]!);
    const before = h.fake.calls.length;
    const cut = await again(h);
    expect(cut).toMatchObject({ accountRef: r.accountRef, status: 'open' });
    expect('cardRef' in cut).toBe(false);
    expect(h.fake.calls.slice(before).filter((c) => c.path.endsWith('/cards'))).toHaveLength(20);
  });

  it('does not read the cards of an account that is frozen or closed', async () => {
    const h = harness();
    const cardReads = () => h.fake.calls.filter((c) => c.path.endsWith('/cards')).length;
    const frozen = await h.adapter.openAccount({ subjectId: 'enrol-9', homeRef: h.homes[0], owner: owner(9, { email: 'frozen@example.test' }) }, keyOf(9));
    expect([frozen.status, 'cardRef' in frozen, cardReads()]).toEqual(['frozen', false, 0]);
    const r = await openIn(h);
    const reads = cardReads();
    h.fake.setAccountStatus(accountIdOf(r.accountRef), 'Closed');
    const closed = await again(h);
    expect([closed.status, 'cardRef' in closed, cardReads()]).toEqual(['closed', false, reads]);
  });

  it('cardOf only reads: the account and the card list, and no request at all for a ref it does not know (T-2319)', async () => {
    const h = harness();
    const r = await openIn(h);
    const before = h.fake.calls.length;
    await expect(h.adapter.cardOf('d:ch', r.ownerRef)).rejects.toMatchObject({ code: 'UNKNOWN_ACCOUNT' });
    await expect(h.adapter.cardOf(r.accountRef, `o:${h.chapters[1]}:1`)).rejects.toMatchObject({ code: 'UNKNOWN_ACCOUNT' });
    expect(h.fake.calls).toHaveLength(before);
    expect(await h.adapter.cardOf(r.accountRef, r.ownerRef)).toBe(r.cardRef);
    const made = h.fake.calls.slice(before);
    expect(made.map((c) => c.method)).toEqual(['GET', 'GET']);
    expect(made[1]!.path).toBe(`/chapters/${h.chapters[0]}/cards`);
    h.fake.setAccountStatus(accountIdOf(r.accountRef), 'Frozen');
    expect(await h.adapter.cardOf(r.accountRef, r.ownerRef)).toBeUndefined();
    expect(h.fake.calls.filter((c) => c.path.endsWith('/cards'))).toHaveLength(2); // the open's and the first cardOf's
  });

  it('cardOf on a list that fails or is cut short after 20 pages is PROVIDER_UNAVAILABLE, not "no card" (T-2319)', async () => {
    let down = false;
    const h = harness({ wrap: (real) => (input, init) => (down && isCards(input) ? Promise.resolve(new Response('{"message":"Unavailable"}', { status: 503 })) : real(input, init)) });
    const r = await openIn(h);
    const unavailable = { code: 'PROVIDER_UNAVAILABLE', message: UNAVAILABLE };
    down = true;
    await expect(h.adapter.cardOf(r.accountRef, r.ownerRef)).rejects.toMatchObject(unavailable);
    down = false;
    for (let i = 0; i < 40; i++) h.fake.addCard(h.chapters[0]!);
    const before = h.fake.calls.length;
    await expect(h.adapter.cardOf(r.accountRef, r.ownerRef)).rejects.toMatchObject(unavailable);
    expect(h.fake.calls.slice(before).filter((c) => c.path.endsWith('/cards'))).toHaveLength(20);
  });

  it('cardOf takes a row with no contact by its account, and none whose contact is another (T-2319)', async () => {
    let contact: string | undefined;
    const h = harness({ wrap: (real) => async (input, init) => (contact !== undefined && isCards(input) ? new Response((await (await real(input, init)).text()).replace(/"contactId":"[^"]*",/g, contact), { status: 200 }) : real(input, init)) });
    const r = await openIn(h);
    contact = '';
    expect(await h.adapter.cardOf(r.accountRef, r.ownerRef)).toBe(r.cardRef);
    contact = '"contactId":"999999",';
    expect(await h.adapter.cardOf(r.accountRef, r.ownerRef)).toBeUndefined();
  });
});
