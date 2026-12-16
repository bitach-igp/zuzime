// T-1448 K1, K1a to K1d, K4 (TST-LED-003, REQ-LED-003): the shape of one booked move in a chapter's transaction listing, asserted by one helper that the
// sandbox block (K2) uses too. One booked payment lists as exactly two rows, a Debit and a Credit, that share one bank transaction id and carry our
// reference text. The refusal fixtures K1a to K1d are what keep the helper honest: each breaks exactly one rule. The fake is read once after the
// booking answer (it lists synchronously). All people are made up (example.test, 555 numbers).
import { describe, expect, it } from 'vitest';
import { assertBookMoveShape, bookMoveRows, type ListingRow } from './book-move-shape.ts';
import { bookWireKey, type WireCents } from './book.ts';
import { CrowdedClient } from './client.ts';
import { FakeCrowded } from './fake-crowded.ts';

const TOKEN = 'crowded_test_token_not_a_secret';
const BASE = 'https://sandbox.fake.invalid/api/v1';
const REF = 'ZUZ-k1-book-move';
/** Crowded's wire amount is integer cents as a JSON number (see `WireCents`). */
const ONE: WireCents = 1;
const FIVE_DOLLARS: WireCents = 500;
const row = (direction: string, transactionId: string | undefined, title = REF): ListingRow => ({ direction, ...(transactionId !== undefined ? { transactionId } : {}), title });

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

async function world() {
  const fake = new FakeCrowded({ token: TOKEN, pageSize: 2 });
  const chapter = fake.seedChapter();
  const client = new CrowdedClient({ baseUrl: BASE, token: TOKEN, fetch: fake.fetch });
  fake.fund(chapter, 10_000n);
  const c = await client.post(`/chapters/${chapter}/contacts`, [{ firstName: 'Dovid', lastName: 'Levi', mobile: '+14155552001', email: 'dovid@example.test' }]);
  const contactId = (c.data as { id: number }[])[0]!.id;
  const a = await client.post(`/chapters/${chapter}/accounts`, { items: [{ contactId, product: 'wallet' }], idempotencyKey: bookWireKey('t-1448:acct:', chapter) });
  const walletId = String((a.data as { results: { accountId: number }[] }).results[0]!.accountId);
  const feed = async (): Promise<unknown[]> => {
    const out: unknown[] = [];
    for await (const t of client.list(`/chapters/${chapter}/transactions`)) out.push(t);
    return out;
  };
  return { fake, chapter, client, walletId, feed, checkingId: fake.checkingId(chapter) };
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
    expect(rows[0]!.transactionId).toBe(String(item['paymentId']));
    // The debit is on the checking account and the credit on the wallet, each naming the other as counterparty.
    const sides = raw.map((x) => x as Record<string, unknown>).filter((x) => x['title'] === REF).map((x) => [x['direction'], String(x['accountId']), (x['counterparty'] as { accountId: string }).accountId]);
    expect(sides).toEqual(expect.arrayContaining([['Debit', w.checkingId, w.walletId], ['Credit', w.walletId, w.checkingId]]));
    expect(sides).toHaveLength(2);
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
    assertBookMoveShape(rows.filter((x) => x.title === REF), { reference: REF });
  });
});

describe('an originated ACH from the home is not a book move (T-1448 K4, fake only)', () => {
  it('K4 the fake lists it as one row of another type with no transaction id; the helper refuses it, and so it does an ACH with a separate fee row', async () => {
    const w = await world();
    const r = await w.client.post(`/chapters/${w.chapter}/payments`, { type: 'achCounterparty', payments: [{ counterpartyId: 'cp_1', amount: FIVE_DOLLARS, addenda: REF, idempotencyKey: bookWireKey('t-1448:ach:', w.chapter) }] });
    const paymentId = String((r.data as { id: string }).id);
    const listed = (await w.feed()).map((x) => x as Record<string, unknown>).filter((x) => String(x['title']).includes(paymentId));
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ type: 'achTransaction', direction: 'Debit' });
    expect(listed[0]).not.toHaveProperty('transactionId');
    const rows: ListingRow[] = listed.map((x) => ({ direction: String(x['direction']), title: String(x['title']) }));
    expect(() => assertBookMoveShape(rows, { reference: REF })).toThrow(/two rows/);
    // As the live sandbox lists an originated ACH (the vendor README, webhook probe): the debit and a separate fee debit, neither with a shared id.
    expect(() => assertBookMoveShape([...rows, { direction: 'Debit', title: 'originatedACH fee' }], { reference: REF })).toThrow(/debit and a credit/);
    expect(() => assertBookMoveShape([{ direction: 'Debit', transactionId: 'tx-1', title: REF }, { direction: 'Debit', transactionId: 'tx-1', title: REF }], { reference: REF })).toThrow(/debit and a credit/);
  });
});
