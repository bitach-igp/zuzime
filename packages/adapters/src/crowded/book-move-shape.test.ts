// T-1448 K1, K1a to K1d, K4 (TST-LED-003, REQ-LED-003): the shape of one booked move in a chapter's transaction listing, asserted by one helper that the
// sandbox block (K2) uses too. One booked payment lists as exactly two rows, a Debit and a Credit, that share one bank transaction id and carry our
// reference text. T-1672 (observed on the sandbox 2026-12-17): the shared id is the row's `id` (a list row has no `transactionId` key) and our reference
// text is in the row's `summary` (the `title` does not carry it). T-1631 (K4): an originated ACH lists as the sandbox does, two debits of other types and no shared id. T-1632 (K5): the checking account's own feed lists those two rows with their own types too. The refusal fixtures K1a to K1d are what keep the helper honest: each breaks exactly one rule. The fake is read once after the
// booking answer (it lists synchronously). All people are made up (example.test, 555 numbers).
import { describe, expect, it } from 'vitest';
import { assertBookMoveShape, bookMoveRows, type ListingRow } from './book-move-shape.ts';
import { bookWireKey, type WireCents } from './book.ts';
import { CrowdedClient } from './client.ts';
import { FAKE_ACH_FEE, FakeCrowded } from './fake-crowded.ts';

const TOKEN = 'crowded_test_token_not_a_secret';
const BASE = 'https://sandbox.fake.invalid/api/v1';
const REF = 'ZUZ-k1-book-move';
/** Crowded's wire amount is integer cents as a JSON number (see `WireCents`). */
const ONE: WireCents = 1;
const FIVE_DOLLARS: WireCents = 500;
const row = (direction: string, id: string | undefined, summary = REF): ListingRow => ({ direction, ...(id !== undefined ? { id } : {}), summary });
/** A list row with exactly the key set observed on the sandbox 2026-12-17 (made-up values), the listing of `GET .../transactions` as the sandbox answers it. */
const observed = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'tx-1', accountId: 'acct-a', type: 'bookTransaction', direction: 'Debit', amount: ONE, title: 'Book transfer', summary: REF, createdAt: '2026-12-17T12:00:00.000Z', transactionTags: [],
  counterparty: { accountId: 'acct-b' }, ...over,
});

describe('assertBookMoveShape refusal fixtures (T-1448 K1a to K1d)', () => {
  it('accepts a debit and a credit that share a transaction id and carry the reference', () => {
    expect(() => assertBookMoveShape([row('Debit', 'tx-1'), row('Credit', 'tx-1')], { reference: REF })).not.toThrow();
    expect(() => assertBookMoveShape([row('Credit', 'tx-1', `${REF} extra`), row('Debit', 'tx-1')], { reference: REF })).not.toThrow();
  });

  it('K1a refuses one row only (a debit with no credit), and no rows, and three', () => {
    expect(() => assertBookMoveShape([row('Debit', 'tx-1')], { reference: REF })).toThrow(/two rows/);
    expect(() => assertBookMoveShape([row('Credit', 'tx-1')], { reference: REF })).toThrow(/two rows/);
    expect(() => assertBookMoveShape([], { reference: REF })).toThrow(/two rows/);
    expect(() => assertBookMoveShape([row('Debit', 'tx-1'), row('Credit', 'tx-1'), row('Credit', 'tx-1')], { reference: REF })).toThrow(/two rows/);
  });

  it('K1b refuses two rows with different bank transaction ids, and rows with none', () => {
    expect(() => assertBookMoveShape([row('Debit', 'tx-1'), row('Credit', 'tx-2')], { reference: REF })).toThrow(/transaction id/);
    expect(() => assertBookMoveShape([row('Debit', undefined), row('Credit', undefined)], { reference: REF })).toThrow(/transaction id/);
    expect(() => assertBookMoveShape([row('Debit', 'tx-1'), row('Credit', undefined)], { reference: REF })).toThrow(/transaction id/);
  });

  it('K1c refuses two rows with the same id but no reference text (on either row, or on one of them)', () => {
    expect(() => assertBookMoveShape([row('Debit', 'tx-1', 'ACH payment'), row('Credit', 'tx-1', 'ACH payment')], { reference: REF })).toThrow(/reference/);
    expect(() => assertBookMoveShape([row('Debit', 'tx-1'), row('Credit', 'tx-1', 'ACH payment')], { reference: REF })).toThrow(/reference/);
    expect(() => assertBookMoveShape([row('Debit', 'tx-1', 'ACH payment'), row('Credit', 'tx-1')], { reference: REF })).toThrow(/reference/);
    // An empty reference would match every title: it is refused, not accepted.
    expect(() => assertBookMoveShape([row('Debit', 'tx-1'), row('Credit', 'tx-1')], { reference: '' })).toThrow(/reference/);
  });

  it('K1d refuses two credits (a credit without a debit), two debits, and a direction that is neither', () => {
    expect(() => assertBookMoveShape([row('Credit', 'tx-1'), row('Credit', 'tx-1')], { reference: REF })).toThrow(/debit and a credit/);
    expect(() => assertBookMoveShape([row('Debit', 'tx-1'), row('Debit', 'tx-1')], { reference: REF })).toThrow(/debit and a credit/);
    expect(() => assertBookMoveShape([row('Debit', 'tx-1'), row('Hold', 'tx-1')], { reference: REF })).toThrow(/debit and a credit/);
  });

  it('puts no listed text in its error (and does throw)', () => {
    const secret = 'Noa Example secret memo';
    let thrown: unknown;
    try {
      assertBookMoveShape([row('Debit', 'tx-1', secret), row('Credit', 'tx-1', secret)], { reference: REF });
    } catch (e) {
      thrown = e;
    }
    // The titles lack the reference, so the helper refuses on that rule; a helper that did not throw leaves `thrown` unset and fails here.
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toMatch(/reference/);
    expect((thrown as Error).message).not.toContain(secret);
  });
});

describe('bookMoveRows and assertBookMoveShape read the rows as the sandbox lists them (T-1672 K6; keys observed on the sandbox 2026-12-17, values made up)', () => {
  const debit = observed();
  const credit = observed({ accountId: 'acct-b', direction: 'Credit', counterparty: { accountId: 'acct-a' } });

  it('K6a reads the shared id from `id` and our reference from `summary`: the two rows of a book move are accepted', () => {
    const rows = bookMoveRows([debit, credit], 'acct-b');
    expect(rows).toEqual([{ direction: 'Debit', id: 'tx-1', summary: REF }, { direction: 'Credit', id: 'tx-1', summary: REF }]);
    expect(() => assertBookMoveShape(rows, { reference: REF })).not.toThrow();
    // `title` is whatever the bank calls the booking: equal in both rows and not our text. It is never read.
    expect(debit['title']).toBe(credit['title']);
    expect(String(debit['title']).includes(REF)).toBe(false);
  });

  it('K6b refuses a reference that is only in `title`, or on one row only; a summary that contains it among other text is accepted', () => {
    const inTitle = [observed({ title: REF, summary: 'Book transfer' }), observed({ title: REF, summary: 'Book transfer', accountId: 'acct-b', direction: 'Credit', counterparty: { accountId: 'acct-a' } })];
    expect(() => assertBookMoveShape(bookMoveRows(inTitle, 'acct-b'), { reference: REF })).toThrow(/reference/);
    const oneSide = [debit, observed({ accountId: 'acct-b', direction: 'Credit', summary: 'Book transfer', counterparty: { accountId: 'acct-a' } })];
    expect(() => assertBookMoveShape(bookMoveRows(oneSide, 'acct-b'), { reference: REF })).toThrow(/reference/);
    const longer = [observed({ summary: `${REF} extra` }), observed({ accountId: 'acct-b', direction: 'Credit', summary: `memo ${REF}`, counterparty: { accountId: 'acct-a' } })];
    expect(() => assertBookMoveShape(bookMoveRows(longer, 'acct-b'), { reference: REF })).not.toThrow();
  });

  it('K6c refuses two rows with different `id`s, whatever a `transactionId` key says (a list row has none, so it is not read)', () => {
    const apart = [observed({ id: 'tx-1', transactionId: 'same' }), observed({ id: 'tx-2', transactionId: 'same', accountId: 'acct-b', direction: 'Credit', counterparty: { accountId: 'acct-a' } })];
    expect(() => assertBookMoveShape(bookMoveRows(apart, 'acct-b'), { reference: REF })).toThrow(/transaction id/);
    const together = [observed({ id: 'tx-1', transactionId: 'a' }), observed({ id: 'tx-1', transactionId: 'b', accountId: 'acct-b', direction: 'Credit', counterparty: { accountId: 'acct-a' } })];
    expect(() => assertBookMoveShape(bookMoveRows(together, 'acct-b'), { reference: REF })).not.toThrow();
    // Only a `transactionId`, no `id`: there is no shared id to read.
    const { id: _a, ...noId } = debit;
    const { id: _b, ...noIdCredit } = credit;
    expect(bookMoveRows([{ ...noId, transactionId: 'x' }, { ...noIdCredit, transactionId: 'x' }], 'acct-b')).toEqual([{ direction: 'Debit', summary: REF }, { direction: 'Credit', summary: REF }]);
    expect(() => assertBookMoveShape(bookMoveRows([{ ...noId, transactionId: 'x' }, { ...noIdCredit, transactionId: 'x' }], 'acct-b'), { reference: REF })).toThrow(/transaction id/);
  });

  it('K6d reads a numeric `id` as its string, and a `summary` that is not text as no text', () => {
    expect(bookMoveRows([observed({ id: 42 }), observed({ id: 42, accountId: 'acct-b', direction: 'Credit', counterparty: { accountId: 'acct-a' } })], 'acct-b').map((r) => r.id)).toEqual(['42', '42']);
    const odd = bookMoveRows([observed({ summary: null }), observed({ summary: 7, accountId: 'acct-b', direction: 'Credit', counterparty: { accountId: 'acct-a' } })], 'acct-b');
    expect(odd.map((r) => r.summary)).toEqual(['', '']);
    expect(() => assertBookMoveShape(odd, { reference: REF })).toThrow(/reference/);
  });

  it('K6e the originated ACH debit row (type `bookTransaction`, no counterparty, our addenda in no key) is one row on checking and none on the wallet: refused', () => {
    const { counterparty: _c, ...ach } = observed({ summary: 'ACH payment' });
    expect(bookMoveRows([ach], 'acct-b')).toEqual([]);
    const own = bookMoveRows([ach], 'acct-a');
    expect(own).toHaveLength(1);
    expect(() => assertBookMoveShape(own, { reference: REF })).toThrow(/two rows/);
  });
});

async function world(funded = 10_000n) {
  const fake = new FakeCrowded({ token: TOKEN, pageSize: 2 });
  const chapter = fake.seedChapter();
  const client = new CrowdedClient({ baseUrl: BASE, token: TOKEN, fetch: fake.fetch });
  fake.fund(chapter, funded);
  const c = await client.post(`/chapters/${chapter}/contacts`, [{ firstName: 'Dovid', lastName: 'Levi', mobile: '+14155552001', email: 'dovid@example.test' }]);
  const contactId = (c.data as { id: number }[])[0]!.id;
  const a = await client.post(`/chapters/${chapter}/accounts`, { items: [{ contactId, product: 'wallet' }], idempotencyKey: bookWireKey('t-1448:acct:', chapter) });
  const walletId = String((a.data as { results: { accountId: number }[] }).results[0]!.accountId);
  const feed = async (): Promise<unknown[]> => {
    const out: unknown[] = [];
    for await (const t of client.list(`/chapters/${chapter}/transactions`)) out.push(t);
    return out;
  };
  /** One account's own feed, `GET .../accounts/{id}/transactions` (T-1632). */
  const accountFeed = async (accountId: string): Promise<Record<string, unknown>[]> => {
    const out: Record<string, unknown>[] = [];
    for await (const t of client.list(`/chapters/${chapter}/accounts/${accountId}/transactions`)) out.push(t as Record<string, unknown>);
    return out;
  };
  return { fake, chapter, client, walletId, feed, accountFeed, checkingId: fake.checkingId(chapter) };
}

describe('the Crowded fake lists a book move in that shape (T-1448 K1)', () => {
  it('K1 one booked payment is two rows, a debit on checking and a credit on the wallet, with one transaction id and our reference', async () => {
    const w = await world();
    const r = await w.client.post(`/chapters/${w.chapter}/payments`, { type: 'book', payments: [{ sourceAccountId: w.checkingId, destinationAccountId: w.walletId, amount: ONE, description: REF, idempotencyKey: bookWireKey('t-1448:pay:', w.chapter) }] });
    const item = (r.data as { results: Record<string, unknown>[] }).results[0]!;
    expect(item).toMatchObject({ status: 'success', paymentStatus: 'Sent' });
    // Read once, straight after the answer: the fake lists synchronously.
    const raw = await w.feed();
    const rows = bookMoveRows(raw, w.walletId);
    assertBookMoveShape(rows, { reference: REF });
    expect(rows.map((x) => x.direction).sort()).toEqual(['Credit', 'Debit']);
    // The shared id is the rows' `id` (T-1672, observed on the sandbox 2026-12-17); the fake makes it the payment's id.
    expect(rows[0]!.id).toBe(String(item['paymentId']));
    // The debit is on the checking account and the credit on the wallet, each naming the other as counterparty.
    // The chapter feed's row type comes from the row: a book row is `bookTransaction` (T-1631). Our reference is in `summary`, not in `title`.
    const ours = raw.map((x) => x as Record<string, unknown>).filter((x) => x['summary'] === REF);
    expect(ours.map((x) => x['type'])).toEqual(['bookTransaction', 'bookTransaction']);
    expect(ours.map((x) => String(x['title']).includes(REF))).toEqual([false, false]);
    expect(ours[0]!['title']).toBe(ours[1]!['title']);
    const sides = ours.map((x) => [x['direction'], String(x['accountId']), (x['counterparty'] as { accountId: string }).accountId]);
    expect(sides).toEqual(expect.arrayContaining([['Debit', w.checkingId, w.walletId], ['Credit', w.walletId, w.checkingId]]));
    expect(sides).toHaveLength(2);
  });

  it('K6f the fake lists every row with exactly the keys observed on the sandbox 2026-12-17 (id, accountId, type, direction, amount, title, summary, createdAt, transactionTags, plus counterparty on a book row), and no `transactionId` on the chapter feed', async () => {
    const w = await world();
    await w.client.post(`/chapters/${w.chapter}/payments`, { type: 'book', payments: [{ sourceAccountId: w.checkingId, destinationAccountId: w.walletId, amount: ONE, description: REF, idempotencyKey: bookWireKey('t-1672:pay:', w.chapter) }] });
    await w.client.post(`/chapters/${w.chapter}/payments`, ACH_BODY(KEY_A));
    w.fake.creditWallet(Number(w.walletId), 700n, { title: 'Wallet top-up' });
    const KEYS = ['accountId', 'amount', 'createdAt', 'direction', 'id', 'summary', 'title', 'transactionTags', 'type'];
    const chapter = (await w.feed()).map((x) => x as Record<string, unknown>);
    expect(chapter.length).toBeGreaterThanOrEqual(5);
    for (const x of chapter) {
      expect(Object.keys(x).filter((k) => k !== 'counterparty').sort()).toEqual(KEYS);
      expect('counterparty' in x).toBe(x['summary'] === REF);
    }
    // The two rows of the book move share `id` and `title`; no other pair of rows shares an id.
    const book = chapter.filter((x) => x['summary'] === REF);
    expect(book).toHaveLength(2);
    expect(book[0]!['id']).toBe(book[1]!['id']);
    expect(book[0]!['title']).toBe(book[1]!['title']);
    expect(new Set(chapter.map((x) => x['id'])).size).toBe(chapter.length - 1);
    // The ACH debit's text is in `title` and `summary` as the fake writes it; it carries no `counterparty`.
    expect(chapter.filter((x) => x['type'] === 'achTransaction' && x['direction'] === 'Debit').every((x) => !('counterparty' in x))).toBe(true);
    // An account's feed lists the same keys; its one known deviation (a `transactionId` on a book row, for the per-diem reader) is pinned here so that its follow-up card must remove it.
    for (const id of [w.checkingId, w.walletId]) {
      for (const x of await w.accountFeed(id)) {
        const keys = Object.keys(x).filter((k) => k !== 'counterparty' && k !== 'collectPaymentId' && k !== 'transactionId').sort();
        expect(keys).toEqual(KEYS);
        expect('transactionId' in x).toBe(x['summary'] === REF);
      }
    }
  });

  it('K1 a move whose rows are listed with another payment in the chapter still selects exactly its own two', async () => {
    const w = await world();
    const book = (n: number, description: string) => w.client.post(`/chapters/${w.chapter}/payments`, { type: 'book', payments: [{ sourceAccountId: w.checkingId, destinationAccountId: w.walletId, amount: ONE + n, description, idempotencyKey: bookWireKey('t-1448:pay2:', `${w.chapter}${n}`) }] });
    await book(0, 'ZUZ-k1-first');
    await book(1, REF);
    const rows = bookMoveRows(await w.feed(), w.walletId);
    // Both payments touch the wallet, so a selector by account alone sees four rows: the shape refuses it (two payments are not one move).
    expect(rows).toHaveLength(4);
    expect(() => assertBookMoveShape(rows, { reference: REF })).toThrow(/two rows/);
    // Selected by the payment's own reference (as a caller that knows it does), the pair is accepted.
    assertBookMoveShape(rows.filter((x) => x.summary === REF), { reference: REF });
  });
});

// The chapter feed's Debit rows only (every Credit is dropped). In these tests the only debits are an ACH's two rows: no book move is made in them.
const achRows = (feed: unknown[]): Record<string, unknown>[] => feed.map((x) => x as Record<string, unknown>).filter((x) => x['direction'] === 'Debit');
const ACH_BODY = (key: string, counterpartyId = 'cp_1') => ({ type: 'achCounterparty', payments: [{ counterpartyId, amount: FIVE_DOLLARS, addenda: REF, idempotencyKey: key }] });
const KEY_A = '3f1b8f2e-6d0a-4c43-9a57-2f6a3c1d9e11';

describe('an originated ACH from the home is not a book move (T-1448 K4, T-1631; fake only)', () => {
  it('K4 the fake lists it as two debits, an achTransaction and a feeTransaction, neither with a transaction id or a counterparty; the helper refuses them (two debits)', async () => {
    const w = await world();
    const r = await w.client.post(`/chapters/${w.chapter}/payments`, ACH_BODY(KEY_A));
    const paymentId = String((r.data as { id: string }).id);
    const listed = achRows(await w.feed());
    expect(listed.map((x) => [x['type'], x['direction'], x['accountId']])).toEqual([
      ['achTransaction', 'Debit', w.checkingId],
      ['feeTransaction', 'Debit', w.checkingId],
    ]);
    expect(listed[0]!['title']).toBe(`ACH ${paymentId}`);
    expect(listed[0]!['amount']).toBe(Number(FIVE_DOLLARS));
    expect(listed[1]!['amount']).toBe(Number(FAKE_ACH_FEE));
    for (const x of listed) {
      expect(x).not.toHaveProperty('transactionId');
      expect(x).not.toHaveProperty('counterparty');
    }
    const rows: ListingRow[] = listed.map((x) => ({ direction: String(x['direction']), summary: String(x['summary']) }));
    expect(rows).toHaveLength(2);
    // Two debits and no credit: refused on the debit/credit rule (the rows share no id and carry no reference either, but that rule comes first).
    expect(() => assertBookMoveShape(rows, { reference: REF })).toThrow(/debit and a credit/);
    // The ACH debit alone is one row: refused too.
    expect(() => assertBookMoveShape(rows.slice(0, 1), { reference: REF })).toThrow(/two rows/);
    // Even with a shared id and our reference on both, two debits are not a book move.
    expect(() => assertBookMoveShape(rows.map((x) => ({ ...x, id: 'tx-1', summary: REF })), { reference: REF })).toThrow(/debit and a credit/);
  });

  it('K4 the checking balance falls by the amount plus the fee, and the answer\'s totalDebit is that sum', async () => {
    const w = await world();
    const before = w.fake.checkingBalance(w.chapter);
    const r = await w.client.post(`/chapters/${w.chapter}/payments`, ACH_BODY(KEY_A));
    const body = r.data as { amount: WireCents; totalDebit: WireCents };
    expect(BigInt(body.amount)).toBe(BigInt(FIVE_DOLLARS));
    expect(BigInt(body.totalDebit)).toBe(BigInt(FIVE_DOLLARS) + FAKE_ACH_FEE);
    expect(before - w.fake.checkingBalance(w.chapter)).toBe(BigInt(FIVE_DOLLARS) + FAKE_ACH_FEE);
    // The two rows add up to the fall in the balance.
    expect(achRows(await w.feed()).reduce((n, x) => n + BigInt(x['amount'] as number), 0n)).toBe(before - w.fake.checkingBalance(w.chapter));
    // A repeat of the key answers the first payment and debits nothing more.
    await w.client.post(`/chapters/${w.chapter}/payments`, ACH_BODY(KEY_A));
    expect(before - w.fake.checkingBalance(w.chapter)).toBe(BigInt(FIVE_DOLLARS) + FAKE_ACH_FEE);
    expect(achRows(await w.feed())).toHaveLength(2);
    // The quote answers the same fee as the send charges.
    const q = await w.client.post(`/chapters/${w.chapter}/payments/quotes/ach`, { amount: FIVE_DOLLARS });
    expect(BigInt((q.data as { totalDebit: number }).totalDebit)).toBe(BigInt(body.totalDebit));
  });

  it('K4 a send the balance covers only without the fee is refused, and debits nothing', async () => {
    // Exactly the amount in checking: enough for the amount, not for the amount plus the fee.
    const cover = BigInt(FIVE_DOLLARS);
    const w = await world(cover);
    expect(w.fake.checkingBalance(w.chapter)).toBe(cover);
    await expect(w.client.post(`/chapters/${w.chapter}/payments`, ACH_BODY(KEY_A))).rejects.toMatchObject({ status: 400, code: 'PAYMENT_FAILED' });
    expect(w.fake.checkingBalance(w.chapter)).toBe(cover);
    expect(achRows(await w.feed())).toEqual([]);
  });

  it('K4 the boundary: checking holding exactly the amount plus the fee sends, and is left at zero', async () => {
    const w = await world(BigInt(FIVE_DOLLARS) + FAKE_ACH_FEE);
    const r = await w.client.post(`/chapters/${w.chapter}/payments`, ACH_BODY(KEY_A));
    expect(r.status).toBe(201);
    expect(w.fake.checkingBalance(w.chapter)).toBe(0n);
    expect(achRows(await w.feed()).map((x) => x['type'])).toEqual(['achTransaction', 'feeTransaction']);
  });

  it('K4 a rejected ACH debits nothing and lists no row; a cancelled ACH returns the amount only, not the fee', async () => {
    const w = await world();
    const start = w.fake.checkingBalance(w.chapter);
    const rej = await w.client.post(`/chapters/${w.chapter}/payments`, ACH_BODY(KEY_A, 'ach_rejected_201_x'));
    expect(rej.data).toMatchObject({ status: 'Rejected' });
    expect(w.fake.checkingBalance(w.chapter)).toBe(start);
    expect(achRows(await w.feed())).toEqual([]);

    const ok = await w.client.post(`/chapters/${w.chapter}/payments`, ACH_BODY('3f1b8f2e-6d0a-4c43-9a57-2f6a3c1d9e12'));
    const id = String((ok.data as { id: string }).id);
    await w.client.post(`/chapters/${w.chapter}/payments/${id}/cancel`, {});
    // The fee is not returned (the vendor notes do not say the sandbox returns it; the fake's header says so).
    expect(start - w.fake.checkingBalance(w.chapter)).toBe(FAKE_ACH_FEE);
    const all = (await w.feed()).map((x) => x as Record<string, unknown>);
    expect(all.filter((x) => x['type'] === 'feeTransaction')).toHaveLength(1);
    expect(all.filter((x) => String(x['title']) === `ACH ${id} cancelled`).map((x) => x['direction'])).toEqual(['Credit']);
  });

  it('K4 the feed row type comes from the row: a wire-in is an achTransaction credit, as before', async () => {
    const w = await world();
    const types = (await w.feed()).map((x) => x as Record<string, unknown>).filter((x) => x['title'] === 'Wire in').map((x) => [x['type'], x['direction']]);
    expect(types).toEqual([['achTransaction', 'Credit']]);
  });
});

// T-1632 (K5): the per-account feed (`GET .../accounts/{id}/transactions`) answers `bookTransaction` for every row EXCEPT the two rows an originated ACH writes. Each test
// pairs the per-account answer with the chapter feed's, which reads the stored type.
const typesOf = (rows: Record<string, unknown>[], title: string | RegExp): unknown[] => rows.filter((x) => (typeof title === 'string' ? x['title'] === title : title.test(String(x['title'])))).map((x) => x['type']);

describe('the per-account feed lists an originated ACH\'s two rows with their own types (T-1632 K5; fake only)', () => {
  it('K5 changes: the checking account lists the ACH debit as achTransaction and the fee row as feeTransaction, neither with a transaction id', async () => {
    const w = await world();
    const r = await w.client.post(`/chapters/${w.chapter}/payments`, ACH_BODY(KEY_A));
    const paymentId = String((r.data as { id: string }).id);
    const own = (await w.accountFeed(w.checkingId)).filter((x) => x['direction'] === 'Debit');
    expect(own.map((x) => [x['type'], x['title'], x['accountId']])).toEqual([
      ['achTransaction', `ACH ${paymentId}`, w.checkingId],
      ['feeTransaction', 'originatedACH fee', w.checkingId],
    ]);
    for (const x of own) {
      expect(x).not.toHaveProperty('transactionId');
      expect(x).not.toHaveProperty('counterparty');
    }
    // The chapter feed is not touched: it answers the same two types.
    expect(achRows(await w.feed()).map((x) => x['type'])).toEqual(['achTransaction', 'feeTransaction']);
  });

  it('K5 unchanged, a wallet row: creditWallet lists as bookTransaction on the wallet\'s feed and as achTransaction on the chapter feed', async () => {
    const w = await world();
    w.fake.creditWallet(Number(w.walletId), 700n, { title: 'Wallet top-up' });
    expect(typesOf(await w.accountFeed(w.walletId), 'Wallet top-up')).toEqual(['bookTransaction']);
    expect(typesOf((await w.feed()).map((x) => x as Record<string, unknown>), 'Wallet top-up')).toEqual(['achTransaction']);
  });

  it('K5 unchanged, a checking credit: Wire in, and the credit a cancelled ACH returns, list as bookTransaction on checking\'s feed and achTransaction on the chapter feed', async () => {
    const w = await world();
    const ok = await w.client.post(`/chapters/${w.chapter}/payments`, ACH_BODY(KEY_A));
    const id = String((ok.data as { id: string }).id);
    await w.client.post(`/chapters/${w.chapter}/payments/${id}/cancel`, {});
    const own = await w.accountFeed(w.checkingId);
    const chapter = (await w.feed()).map((x) => x as Record<string, unknown>);
    for (const title of ['Wire in', `ACH ${id} cancelled`]) {
      expect(typesOf(own, title)).toEqual(['bookTransaction']);
      expect(typesOf(chapter, title)).toEqual(['achTransaction']);
    }
  });

  it('K5 unchanged, the other checking debits: Set balance lists as bookTransaction on checking\'s feed and achTransaction on the chapter feed', async () => {
    const w = await world();
    w.fake.setChecking(w.chapter, 1_000n);
    expect(typesOf(await w.accountFeed(w.checkingId), 'Set balance')).toEqual(['bookTransaction']);
    expect(typesOf((await w.feed()).map((x) => x as Record<string, unknown>), 'Set balance')).toEqual(['achTransaction']);
  });

  it('K5 unchanged, a book leg: a booked move lists as bookTransaction on the checking account\'s and on the wallet\'s feed', async () => {
    const w = await world();
    await w.client.post(`/chapters/${w.chapter}/payments`, { type: 'book', payments: [{ sourceAccountId: w.checkingId, destinationAccountId: w.walletId, amount: ONE, description: REF, idempotencyKey: bookWireKey('t-1632:pay:', w.chapter) }] });
    // Our reference is in `summary` (T-1672), the `title` being the bank's own label.
    const bySummary = (rows: Record<string, unknown>[]) => rows.filter((x) => x['summary'] === REF).map((x) => x['type']);
    expect(bySummary(await w.accountFeed(w.checkingId))).toEqual(['bookTransaction']);
    expect(bySummary(await w.accountFeed(w.walletId))).toEqual(['bookTransaction']);
  });
});
