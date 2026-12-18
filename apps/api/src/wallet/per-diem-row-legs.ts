// Which rows of a per-diem report are OUR OWN legs (T-1686, REQ-WAL-008, REQ-WAL-009). The text the bank lists for a leg we sent is the text WE sent: the
// leg's workflow key, or its digest (`legMemo`), and a key can end in a party id. That is neither readable nor ours to show, so the report never shows the
// bank's text for such a row: it shows what our booking says (`legOf`). The bank text is used here only to FIND the booking; it is never returned.
//
// `ownMemos(db, partyId, memos)` answers, for the texts that are ours, what the booking is:
//  1. a text equal to the idempotency key of any `ops.transfer` (a key of at most 80 characters is its own memo);
//  2. a text shaped like a digest memo (`pd-` and 16 or more hex digits) whose long key is one of this member's p2p or allowance transfers (legMemo of the key
//     equals the text);
//  3. a digest-shaped text no booking of ours explains is still ours: it is hidden and names no leg (fail closed). A card merchant's text never has that shape.
// A text that is neither (a merchant, an instruction, anything else of the bank's) is not in the answer and stays the bank's untrusted data, as before.
// Only a p2p or allowance transfer that names this member (`from_party_id` or `to_party_id`) gives a leg; a key of anyone else's, or of another kind, is hidden
// with no leg. Reads `ops.transfer` only (the unique key index and the two party indexes); writes nothing; nothing here logs.
import type { SqlClient } from '../db.ts';
import { legMemo } from './per-diem-leg.ts';

/** What the member sees for one of our legs: the keys of the mobile copy `member.tx.p2p.out`, `.p2p.in`, `.allowance` and `.reversal`. */
export type RowLeg = 'p2p_out' | 'p2p_in' | 'allowance' | 'reversal';

/** One text of the bank that is ours. `leg` is set only when the booking is one of this member's own p2p or allowance legs. */
export interface OwnMemo {
  leg?: 'p2p' | 'p2p_undo' | 'allowance';
  /** The member's role in the booking: the sender (`from_party_id`) or the receiver (`to_party_id`). A debit row needs the first, a credit row the second. */
  from?: boolean;
  to?: boolean;
}

/** A digest memo (`legMemo` of a key over 80 characters): `pd-`, at least 16 hex digits, then the key's own tail. */
const DIGEST = /^pd-[0-9a-f]{16,}/;
/**
 * The shapes of our keys, for text that matches no booking exactly (the bank may pad, cut or re-case what we sent). Read from the key builders: a p2p leg is
 * `{workflow id}:out|:in|:undo` (per-diem-move.ts, the id caller-chosen), an allowance key `allowance:{schedule}:{date}:{party id}` (allowance/workflow.ts), a
 * load credit `load-credit:...`, and ours elsewhere carry a uuid. Compared on the trimmed text, in any case, with a suffix cut short still counting.
 */
const KEY_SUFFIX = /:(?:o|ou|out|i|in|u|un|und|undo)$/i;
const KEY_PREFIX = /^(?:allowance[:-]|load-credit:|per-diem-|perdiem-|pdm1:|pda1:|pd-[0-9a-f]{8})/i;
const UUID_START = /[0-9a-f]{8}-[0-9a-f]{4}-/i;

/** True for a text shaped like one of our keys or digest memos: padded, cut or re-cased copies included. An ordinary text (a merchant, a sentence) is false. */
export function looksLikeKey(text: string): boolean {
  const t = text.split('\u0000').join(' ').trim();
  return KEY_PREFIX.test(t) || KEY_SUFFIX.test(t) || UUID_START.test(t);
}
/** The most long keys of one member read to explain digests: the member's own p2p and allowance legs, newest first. */
const LONG_KEYS = 2000;

interface Booked {
  idempotency_key: string;
  kind: string;
  from_party_id: string | null;
  to_party_id: string | null;
}

const own = (t: Booked, partyId: string): OwnMemo => {
  const mine = t.from_party_id === partyId || t.to_party_id === partyId;
  if (!mine) return {};
  const role = { from: t.from_party_id === partyId, to: t.to_party_id === partyId };
  if (t.kind === 'allowance') return { leg: 'allowance', ...role };
  if (t.kind === 'p2p') return { leg: t.idempotency_key.endsWith(':undo') ? 'p2p_undo' : 'p2p', ...role };
  return {};
};

export async function ownMemos(db: SqlClient, partyId: string, memos: readonly string[]): Promise<Map<string, OwnMemo>> {
  const out = new Map<string, OwnMemo>();
  const texts = [...new Set(memos.filter((m) => typeof m === 'string' && m !== ''))];
  if (texts.length === 0) return out;
  // A NUL cannot be a Postgres text and no key holds one: such a text is shape-checked below but never sent to the database (it would fail the whole report).
  const byKey = await db.query<Booked>('select idempotency_key, kind, from_party_id, to_party_id from ops.transfer where idempotency_key = any($1::text[])', [texts.filter((m) => !m.includes('\u0000'))]);
  for (const t of byKey.rows) out.set(t.idempotency_key, own(t, partyId));
  // Key-shaped text no booking matches exactly is ours all the same (hidden, no leg); a digest shape may still be explained below.
  for (const m of texts) if (!out.has(m) && looksLikeKey(m)) out.set(m, {});
  const digests = texts.filter((m) => !byKey.rows.some((t) => t.idempotency_key === m) && DIGEST.test(m));
  if (digests.length === 0) return out;
  const long = await db.query<Booked>(
    `select idempotency_key, kind, from_party_id, to_party_id from ops.transfer
      where kind in ('p2p', 'allowance') and length(idempotency_key) > 80 and (from_party_id = $1 or to_party_id = $1)
      order by created_at desc limit ${LONG_KEYS}`,
    [partyId],
  );
  const byMemo = new Map(long.rows.map((t) => [legMemo(t.idempotency_key), t]));
  for (const m of digests) {
    const t = byMemo.get(m);
    out.set(m, t ? own(t, partyId) : {});
  }
  return out;
}

/** The leg the member sees for a row whose text is ours, from the booking's kind and the row's direction; `undefined` when the booking is not the member's own. */
export function legOf(o: OwnMemo, kind: 'credit' | 'debit'): RowLeg | undefined {
  if (!(kind === 'debit' ? o.from : o.to)) return undefined; // the booking must put the member on this side of the row
  if (o.leg === 'allowance') return 'allowance';
  if (o.leg === 'p2p_undo') return 'reversal';
  if (o.leg === 'p2p') return kind === 'debit' ? 'p2p_out' : 'p2p_in';
  return undefined;
}
