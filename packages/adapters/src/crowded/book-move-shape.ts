// The shape of one booked move in a chapter's transaction listing (T-1448, REQ-LED-003; the field names corrected by T-1672). Between ZuZ members a send
// is a book move through the institution's home account, and Crowded lists one booked payment as TWO rows (one per account): a Debit and a Credit that
// share one bank transaction id, each carrying our reference text (the memo of the booking). Observed on the sandbox 2026-12-17: a LIST row has the keys
// `id, accountId, type, direction, amount, title, summary, createdAt, transactionTags` (and `counterparty` on a book row); the shared bank transaction id
// is the rows' `id`, our reference text is in `summary` (the `title` does not carry it), and there is no `transactionId` key on a list row (the webhook
// payload is another shape, not read here). A pure function over listing rows, so the fake, the sandbox block and a test fixture are judged by the same
// rules. An originated ACH lists differently (one row, no shared id, our text in no key) and is refused. Listed text is untrusted data: it is compared,
// never put in an error.

/** One listing row, reduced to what the shape needs. `id` is the bank transaction id shared by both sides of a book payment; `summary` carries our reference. */
export interface ListingRow {
  direction: string;
  id?: string | undefined;
  summary: string;
}

/** Throws unless `rows` are exactly one booked move: two rows, one Debit and one Credit, one shared transaction id (`id`), `reference` in both summaries. */
export function assertBookMoveShape(rows: readonly ListingRow[], opts: { reference: string }): void {
  if (rows.length !== 2) throw new Error(`A book move lists as two rows, not ${rows.length}`);
  const ds = rows.map((r) => r.direction);
  if (ds.some((d) => d !== 'Debit' && d !== 'Credit') || new Set(ds).size !== ds.length) throw new Error('A book move lists as a debit and a credit');
  const id = rows[0]?.id;
  if (id === undefined || id === '' || rows.some((r) => r.id !== id)) throw new Error('The rows of a book move share one bank transaction id (the rows\' `id`)');
  if (opts.reference === '' || rows.some((r) => !r.summary.includes(opts.reference))) throw new Error('Both rows of a book move carry the reference text in their `summary`');
}

/**
 * The rows of the chapter listing (`GET .../transactions`, as read) that touch `accountId`: its own rows and the rows that name it as counterparty,
 * which for a payment between the checking account and one wallet are both sides of that payment. A row that cannot be read is skipped.
 */
export function bookMoveRows(listing: readonly unknown[], accountId: string): ListingRow[] {
  const out: ListingRow[] = [];
  for (const x of listing) {
    if (typeof x !== 'object' || x === null) continue;
    const r = x as Record<string, unknown>;
    const cp = typeof r['counterparty'] === 'object' && r['counterparty'] !== null ? (r['counterparty'] as Record<string, unknown>)['accountId'] : undefined;
    if (String(r['accountId']) !== accountId && (cp === undefined || String(cp) !== accountId)) continue;
    const id = r['id'];
    out.push({ direction: String(r['direction']), ...(typeof id === 'string' || typeof id === 'number' ? { id: String(id) } : {}), summary: typeof r['summary'] === 'string' ? r['summary'] : '' });
  }
  return out;
}
