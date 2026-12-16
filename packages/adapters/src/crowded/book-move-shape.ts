// The shape of one booked move in a chapter's transaction listing (T-1448, REQ-LED-003). Between ZuZ members a send is a book move through the
// institution's home account, and Crowded lists one booked payment as TWO rows (one per account): a Debit and a Credit that share one bank
// transaction id, each carrying our reference text (the memo of the booking). A pure function over listing rows, so the fake, the sandbox block and
// a test fixture are judged by the same rules. An originated ACH lists differently (one row of another type, no shared id, a separate fee row) and
// is refused. Listed text is untrusted data: it is compared, never put in an error.

/** One listing row, reduced to what the shape needs. `transactionId` is the bank's id shared by both sides of a book payment. */
export interface ListingRow {
  direction: string;
  transactionId?: string | undefined;
  title: string;
}

/** Throws unless `rows` are exactly one booked move: two rows, one Debit and one Credit, one shared transaction id, `reference` in both titles. */
export function assertBookMoveShape(rows: readonly ListingRow[], opts: { reference: string }): void {
  if (rows.length !== 2) throw new Error(`A book move lists as two rows, not ${rows.length}`);
  const ds = rows.map((r) => r.direction);
  if (ds.some((d) => d !== 'Debit' && d !== 'Credit') || new Set(ds).size !== ds.length) throw new Error('A book move lists as a debit and a credit');
  const id = rows[0]?.transactionId;
  if (id === undefined || id === '' || rows.some((r) => r.transactionId !== id)) throw new Error('The rows of a book move share one bank transaction id');
  if (opts.reference === '' || rows.some((r) => !r.title.includes(opts.reference))) throw new Error('Both rows of a book move carry the reference text');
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
    const tid = r['transactionId'];
    out.push({ direction: String(r['direction']), ...(typeof tid === 'string' || typeof tid === 'number' ? { transactionId: String(tid) } : {}), title: typeof r['title'] === 'string' ? r['title'] : '' });
  }
  return out;
}
