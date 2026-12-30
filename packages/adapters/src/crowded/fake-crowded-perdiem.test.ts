// FakeCrowded per-diem product (T-1167, for T-1161): the account create takes `perdiem` beside `wallet`, a book payment moves money between
// a chapter's checking account and a per-diem account of the SAME chapter in both directions, a frozen or closed per-diem side says which, and the
// two rows of one booked payment share a `transactionId`. Wallet behaviour is unchanged. All people are made up (example.test, 555 numbers).
import { describe, expect, it } from 'vitest';
import { bookWireKey, type WireCents } from './book.ts';
import { CrowdedApiError, CrowdedClient } from './client.ts';
import { FakeCrowded } from './fake-crowded.ts';

const TOKEN = 'crowded_test_token_not_a_secret';
const BASE = 'https://sandbox.fake.invalid/api/v1';
const KEY = (n: number) => bookWireKey('t-1167:', `key-${n}`);

function setup() {
  const fake = new FakeCrowded({ token: TOKEN, pageSize: 2 });
  const chapter = fake.seedChapter();
  const client = new CrowdedClient({ baseUrl: BASE, token: TOKEN, fetch: fake.fetch });
  return { fake, chapter, client };
}
type Setup = ReturnType<typeof setup>;

async function contact(s: Setup, n: number, email = `person${n}@example.test`, chapter = s.chapter): Promise<number> {
  const r = await s.client.post(`/chapters/${chapter}/contacts`, [{ firstName: 'Dovid', lastName: 'Levi', mobile: `+1415555${String(2000 + n)}`, email }]);
  return (r.data as { id: number }[])[0]!.id;
}
async function open(s: Setup, contactId: number, product: string, chapter = s.chapter, key = bookWireKey('t-1167:acct:', `${chapter}:${contactId}:${product}`)) {
  const r = await s.client.post(`/chapters/${chapter}/accounts`, { items: [{ contactId, product, withDigitalCard: false }], idempotencyKey: key });
  return (r.data as { results: Record<string, unknown>[] }).results[0]!;
}
async function book(s: Setup, source: string | number, destination: string | number, cents: WireCents, n: number, chapter = s.chapter) {
  const r = await s.client.post(`/chapters/${chapter}/payments`, { type: 'book', payments: [{ sourceAccountId: String(source), destinationAccountId: String(destination), amount: cents, description: 'per diem', idempotencyKey: KEY(n) }] });
  return (r.data as { results: Record<string, unknown>[] }).results[0]!;
}
async function perDiem(s: Setup, n: number, chapter = s.chapter): Promise<number> {
  const id = (await open(s, await contact(s, n, undefined, chapter), 'perdiem', chapter))['accountId'];
  return id as number;
}

describe('FakeCrowded per-diem accounts (T-1167)', () => {
  it('creates a per-diem account beside a wallet for one contact, each idempotent per product and counted apart', async () => {
    const s = setup();
    const c = await contact(s, 1);
    const wallet = await open(s, c, 'wallet');
    const diem = await open(s, c, 'perdiem');
    expect(diem).toMatchObject({ error: false, product: 'perdiem', accountCreated: true });
    expect(wallet['accountId']).not.toBe(diem['accountId']);
    expect(await open(s, c, 'perdiem', s.chapter, 'a'.repeat(8) + '-0000-4000-8000-000000000000')).toMatchObject({ accountId: diem['accountId'], accountCreated: false });
    expect(s.fake.count('accounts')).toBe(1);
    expect(s.fake.count('perdiem')).toBe(1);
    expect(s.fake.walletId(c)).toBe(wallet['accountId']);
    expect(s.fake.walletId(c, 'perdiem')).toBe(diem['accountId']);
    // an unknown product is a per-item failure, as before
    expect(await open(s, c, 'savings')).toMatchObject({ error: true, errorCode: 'PROVISION_FAILED' });
  });

  it('shows the product, a status, a balance, a hold and the unmasked numbers on the list and on the read', async () => {
    const s = setup();
    const id = await perDiem(s, 1);
    s.fake.creditWallet(id, 5_000n);
    s.fake.holdWallet(id, 1_200n);
    const read = (await s.client.get(`/chapters/${s.chapter}/accounts/${id}`)).data as Record<string, unknown>;
    expect(read).toMatchObject({ id, product: 'perdiem', status: 'Open', currency: 'USD' });
    expect([read['balance'], read['hold'], read['available']]).toEqual([5_000, 1_200, 3_800]);
    expect(read['accountNumber']).toBe(s.fake.walletNumber(id));
    expect(typeof read['routingNumber']).toBe('string');
    const listed: Record<string, unknown>[] = [];
    for await (const a of s.client.list(`/chapters/${s.chapter}/accounts`)) listed.push(a as Record<string, unknown>);
    expect(listed.map((a) => a['product']).sort()).toEqual(['checking', 'perdiem']);
  });

  it('keeps the fixtures: ownerfail@ is a Failed contact with an id and no account, frozen@ a Frozen account, outage@ a 503', async () => {
    const s = setup();
    const failed = await contact(s, 1, 'ownerfail@example.test');
    expect(((await s.client.get(`/chapters/${s.chapter}/contacts/${failed}`)).data as { status: string }).status).toBe('Failed');
    expect(await open(s, failed, 'perdiem')).toMatchObject({ error: true, errorCode: 'PROVISION_FAILED' });
    const frozen = await open(s, await contact(s, 2, 'frozen@example.test'), 'perdiem');
    expect(((await s.client.get(`/chapters/${s.chapter}/accounts/${frozen['accountId']}`)).data as { status: string }).status).toBe('Frozen');
    await expect(contact(s, 3, 'outage@example.test')).rejects.toMatchObject({ status: 503 });
    expect(s.fake.count('contacts')).toBe(2);
  });

  it('books between the checking account and a per-diem account in both directions, and the two rows of a payment share a transactionId', async () => {
    const s = setup();
    s.fake.fund(s.chapter, 10_000n);
    const id = await perDiem(s, 1);
    const checking = s.fake.checkingId(s.chapter);
    const out = await book(s, checking, id, 3_000, 1);
    expect(out).toMatchObject({ status: 'success', paymentStatus: 'Sent' });
    expect(await book(s, id, checking, 1_000, 2)).toMatchObject({ paymentStatus: 'Sent' });
    expect(s.fake.checkingBalance(s.chapter)).toBe(8_000n);
    expect(((await s.client.get(`/chapters/${s.chapter}/accounts/${id}`)).data as { balance: unknown }).balance).toBe(2_000);
    const rows: Record<string, unknown>[] = [];
    for await (const t of s.client.list(`/chapters/${s.chapter}/accounts/${id}/transactions`)) rows.push(t as Record<string, unknown>);
    expect(rows.map((t) => [t['direction'], t['amount'], t['transactionId']])).toEqual([['Credit', 3_000, out['paymentId']], ['Debit', 1_000, expect.any(String)]]);
    // the checking side carries the same transactionId, so the two rows of one payment pair up
    const home = s.fake.accountRows(checking).filter((r) => r.paymentId === out['paymentId']);
    expect(home).toHaveLength(1);
    expect(home[0]).toMatchObject({ direction: 'Debit', amount: 3_000n });
    // a credit that is not a payment has no transactionId
    s.fake.creditWallet(id, 7n);
    const last: Record<string, unknown>[] = [];
    for await (const t of s.client.list(`/chapters/${s.chapter}/accounts/${id}/transactions`)) last.push(t as Record<string, unknown>);
    expect(last.at(-1)).not.toHaveProperty('transactionId');
  });

  it('fails every other pairing: per-diem to wallet, per-diem to per-diem, checking to checking, another chapter, an unknown account', async () => {
    const s = setup();
    const other = s.fake.seedChapter('Other');
    s.fake.fund(s.chapter, 10_000n);
    s.fake.fund(other, 10_000n);
    const a = await perDiem(s, 1);
    const b = await perDiem(s, 2);
    const wallet = (await open(s, await contact(s, 3), 'wallet'))['accountId'] as number;
    const away = await perDiem(s, 4, other);
    s.fake.creditWallet(a, 1_000n);
    const checking = s.fake.checkingId(s.chapter);
    const failed = (r: Record<string, unknown>) => [r['status'], r['errorCode']];
    expect(failed(await book(s, a, wallet, 100, 1))).toEqual(['failed', 'VALIDATION_ERROR']);
    expect(failed(await book(s, a, b, 100, 2))).toEqual(['failed', 'VALIDATION_ERROR']);
    expect(failed(await book(s, checking, checking, 100, 3))).toEqual(['failed', 'VALIDATION_ERROR']);
    expect(failed(await book(s, checking, away, 100, 4))).toEqual(['failed', 'VALIDATION_ERROR']);
    expect(failed(await book(s, away, checking, 100, 5))).toEqual(['failed', 'VALIDATION_ERROR']);
    expect(failed(await book(s, checking, 'no-such-account', 100, 6))).toEqual(['failed', 'NOT_FOUND']);
    expect(s.fake.bookPaymentIds(s.chapter)).toEqual([]);
    expect(s.fake.checkingBalance(s.chapter)).toBe(10_000n);
  });

  it('says ACCOUNT_FROZEN or ACCOUNT_CLOSED for a per-diem side and keeps ACCOUNT_UNAVAILABLE for a wallet; an overdraw is a persisted Rejected', async () => {
    const s = setup();
    s.fake.fund(s.chapter, 10_000n);
    const id = await perDiem(s, 1);
    const wallet = (await open(s, await contact(s, 2), 'wallet'))['accountId'] as number;
    const checking = s.fake.checkingId(s.chapter);
    s.fake.setAccountStatus(id, 'Frozen');
    expect(await book(s, checking, id, 100, 1)).toMatchObject({ status: 'failed', errorCode: 'ACCOUNT_FROZEN' });
    expect(await book(s, id, checking, 100, 2)).toMatchObject({ status: 'failed', errorCode: 'ACCOUNT_FROZEN' });
    s.fake.setAccountStatus(id, 'Closed');
    expect(await book(s, checking, id, 100, 3)).toMatchObject({ status: 'failed', errorCode: 'ACCOUNT_CLOSED' });
    s.fake.setAccountStatus(wallet, 'Frozen');
    expect(await book(s, checking, wallet, 100, 4)).toMatchObject({ status: 'failed', errorCode: 'ACCOUNT_UNAVAILABLE' });
    s.fake.setAccountStatus(id, 'Open');
    expect(await book(s, id, checking, 100, 5)).toMatchObject({ status: 'success', paymentStatus: 'Rejected', reasonCode: 'InsufficientFunds' });
    expect(s.fake.bookPaymentIds(s.chapter).map((p) => p.status)).toEqual(['failed']);
  });

  it('answers a replayed wire key with the first payment, loses an answer on request, and a Pending payment settles when asked', async () => {
    const s = setup();
    s.fake.fund(s.chapter, 10_000n);
    s.fake.autoSettlePendingBook = true;
    const id = await perDiem(s, 1);
    const checking = s.fake.checkingId(s.chapter);
    const first = await book(s, checking, id, 400, 1);
    expect(await book(s, checking, id, 900, 1)).toMatchObject({ paymentId: first['paymentId'], paymentStatus: 'Sent' });
    expect(s.fake.checkingBalance(s.chapter)).toBe(9_600n);
    s.fake.loseBookAnswer(KEY(2));
    expect(await book(s, checking, id, 100, 2)).toEqual({ index: 0, status: 'success' });
    s.fake.bookStatus(KEY(3), 'Pending', { settleIn: 0 });
    const pending = await book(s, checking, id, 100, 3);
    expect(pending).toMatchObject({ paymentStatus: 'Pending' });
    const row = (await s.client.get(`/chapters/${s.chapter}/payments/${pending['paymentId']}`)).data as { status: string };
    expect(row.status).toBe('sent');
    expect(s.fake.checkingBalance(s.chapter)).toBe(9_400n);
  });

  it('leaves the default Pending timing alone: the read right after the create still sees Pending', async () => {
    const s = setup();
    s.fake.fund(s.chapter, 10_000n);
    s.fake.autoSettlePendingBook = true;
    const id = await perDiem(s, 1);
    s.fake.bookStatus(KEY(1), 'Pending');
    const pending = await book(s, s.fake.checkingId(s.chapter), id, 100, 1);
    expect(((await s.client.get(`/chapters/${s.chapter}/payments/${pending['paymentId']}`)).data as { status: string }).status).toBe('pending');
    expect(((await s.client.get(`/chapters/${s.chapter}/payments/${pending['paymentId']}`)).data as { status: string }).status).toBe('sent');
  });

  it('a wallet still shows product wallet, and its book payment is unchanged', async () => {
    const s = setup();
    s.fake.fund(s.chapter, 1_000n);
    const wallet = (await open(s, await contact(s, 1), 'wallet'))['accountId'] as number;
    expect(((await s.client.get(`/chapters/${s.chapter}/accounts/${wallet}`)).data as { product: string }).product).toBe('wallet');
    expect(await book(s, s.fake.checkingId(s.chapter), wallet, 100, 1)).toMatchObject({ paymentStatus: 'Sent' });
    await expect(s.client.get(`/chapters/${s.chapter}/accounts/99999`)).rejects.toBeInstanceOf(CrowdedApiError);
  });
});

describe('FakeCrowded digital card with an account (T-2279, the per diem and card probe of 2026-12-06)', () => {
  const openWith = async (s: Setup, contactId: number, withDigitalCard: boolean, key: string) =>
    ((await s.client.post(`/chapters/${s.chapter}/accounts`, { items: [{ contactId, product: 'perdiem', withDigitalCard }], idempotencyKey: bookWireKey('t-2279:', key) })).data as { results: Record<string, unknown>[] }).results[0]!;
  const cards = async (s: Setup, query: Record<string, string> = {}) => {
    const out: Record<string, unknown>[] = [];
    for await (const c of s.client.list(`/chapters/${s.chapter}/cards`, query)) out.push(c as Record<string, unknown>);
    return out;
  };
  const PERDIEM = { 'filter[depositProduct][]': 'perdiem' };

  it('issues one card with the account, listed only under the product filter, and a repeat of the key issues no second one', async () => {
    const s = setup();
    const c = await contact(s, 1);
    const made = await openWith(s, c, true, 'a');
    expect(made).toMatchObject({ error: false, accountCreated: true, cardCreated: true });
    await openWith(s, c, true, 'a');
    expect(await cards(s)).toEqual([]);
    const listed = await cards(s, PERDIEM);
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ accountId: String(made['accountId']), contactId: String(c), depositProduct: 'perdiem', type: 'digital', status: 'Active' });
  });

  it('issues none unless asked, and none for an account that is already there', async () => {
    const s = setup();
    const c = await contact(s, 1);
    const plain = await openWith(s, c, false, 'a');
    expect(plain).toMatchObject({ accountCreated: true, cardCreated: false });
    expect(await openWith(s, c, true, 'b')).toMatchObject({ accountId: plain['accountId'], accountCreated: false, cardCreated: false });
    expect(await cards(s, PERDIEM)).toEqual([]);
  });
});
