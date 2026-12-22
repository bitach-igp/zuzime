// A purse's transactions (T-0536, REQ-WAL-008): the member's own wallet account, read from the ledger's journals
// that post to it, newest first, 50 a page with a cursor. The ledger is the record, so there is no second table to
// drift from it. A journal that posts to this wallet is a row (T-1891): its kind in the contract's words, the direction
// from this purse's side (a credit-normal wallet: a positive posting is money out), the amount always positive, and
// when. The exception is a card authorisation, which is one row together with the journals that end it: its amount is
// what the purse gave in the end (the amount held until then, or when nothing cleared), and its state follows the
// card's life: pending while held, settled once cleared, reversed once released and not cleared. So rows in less rows
// out, without the reversed card spends, is the wallet's balance. A card spend carries its merchant category and
// country; the ledger keeps no merchant text, so there is nothing untrusted.
import { DomainError, isUuidShape, money, toWire, type Currency } from '@zuz/domain';
import type { FeatureFlags } from '../billing/capabilities.ts';
import { CLEARING_JOURNAL_KIND, RELEASE_JOURNAL_KIND } from '../cards/settlement.ts';
import type { Database } from '../db.ts';
import { ok, requirePrincipal, route, type Handler } from '../http.ts';
import { requireWalletOn } from './flag.ts';

export const PAGE = 50;

export type TransactionKind = 'load' | 'p2p' | 'card' | 'fee' | 'fx' | 'payout' | 'addon' | 'allowance' | 'reversal';

/** Journal kinds as the member reads them. */
export const KIND: Record<string, TransactionKind> = {
  load: 'load',
  load_release: 'load',
  auth_hold: 'card',
  p2p: 'p2p',
  p2p_hold: 'p2p',
  p2p_release: 'p2p',
  fx: 'fx',
  payout: 'payout',
  refund: 'payout',
  addon: 'addon',
  esim: 'addon',
  allowance: 'allowance',
  fee: 'fee',
  reversal: 'reversal',
};
/** Journals that are part of a card authorisation's row rather than rows of their own. */
export const FOLDED: readonly string[] = [CLEARING_JOURNAL_KIND, RELEASE_JOURNAL_KIND];
/** Journals that never post to a member's wallet: a load on hold, a refused load, an institution's deposit. */
export const OFF_WALLET: readonly string[] = ['load_hold', 'load_member_closed', 'deposit'];

/**
 * What ended the card authorisation whose hold is the journal `hold`, as `s`: whether it cleared, whether it was
 * released, and what those journals posted to the account `wallet` (both are SQL from the caller's own query). They are
 * the journals settlement keys `{hold key}:end` and `{hold key}:late`, so each is found by the unique index on the key.
 * A ledger correction has its own key and stays its own row.
 */
export const cardEnd = (hold: string, wallet: string): string => `left join lateral (
  select coalesce(bool_or(e.kind = '${CLEARING_JOURNAL_KIND}'), false) as cleared, coalesce(bool_or(e.kind = '${RELEASE_JOURNAL_KIND}'), false) as released,
         coalesce(sum(q.amount_minor), 0) as moved
    from ledger.journal e left join ledger.posting q on q.journal_id = e.id and q.account_id = ${wallet}
   where ${hold}.kind = 'auth_hold' and e.idempotency_key in (${hold}.idempotency_key || ':end', ${hold}.idempotency_key || ':late')
) s on true`;
/** A row's amount beside `cardEnd`, `p` its own posting: a cleared card spend's is everything its journals posted. */
export const CHARGED = 'p.amount_minor + case when s.cleared then s.moved else 0 end';

export interface Transaction {
  id: string;
  kind: TransactionKind;
  direction: 'in' | 'out';
  amount: ReturnType<typeof toWire>;
  at: string;
  state: 'pending' | 'settled' | 'reversed';
  mcc?: string;
  country?: string;
}

interface Row {
  id: string;
  kind: string;
  reverses_id: string | null;
  effective_at: string | Date;
  metadata: Record<string, unknown>;
  amount_minor: string;
  currency: Currency;
  cleared: boolean;
  released: boolean;
}

/** The page's position: the last row's time and id, so rows minted in one millisecond never repeat or drop. */
const encodeCursor = (at: string, id: string): string => Buffer.from(`${at}|${id}`).toString('base64url');
function decodeCursor(cursor: string | undefined): { at: Date; id: string } | undefined {
  if (!cursor) return undefined;
  const [at, id] = Buffer.from(cursor, 'base64url').toString('utf8').split('|');
  const when = new Date(at ?? '');
  if (Number.isNaN(when.getTime()) || !isUuidShape(id ?? '')) throw new DomainError('VALIDATION_FAILED', 'cursor is not one this API gave');
  return { at: when, id: id! };
}

export function toTransaction(r: Row): Transaction {
  const signed = BigInt(r.amount_minor);
  const kind: TransactionKind = r.reverses_id ? 'reversal' : (KIND[r.kind] ?? 'reversal');
  const state: Transaction['state'] = r.kind === 'auth_hold' ? (r.cleared ? 'settled' : r.released ? 'reversed' : 'pending') : 'settled';
  const mcc = typeof r.metadata['mcc'] === 'string' ? r.metadata['mcc'] : undefined;
  const country = typeof r.metadata['country'] === 'string' ? r.metadata['country'] : undefined;
  return {
    id: r.id,
    kind,
    // Nothing is zero but a card spend that cleared for nothing from this purse, which is money out.
    direction: signed < 0n ? 'in' : 'out',
    amount: toWire(money(signed < 0n ? -signed : signed, r.currency)),
    at: new Date(r.effective_at).toISOString(),
    state,
    ...(kind === 'card' && mcc ? { mcc } : {}),
    ...(kind === 'card' && country ? { country } : {}),
  };
}

export class TransactionService {
  private readonly db: Database;
  private readonly flags: FeatureFlags;
  constructor(db: Database, flags: FeatureFlags) {
    this.db = db;
    this.flags = flags;
  }

  /** The member's own purse, by its account id; anyone else's, or a purse that is not a wallet, answers 404. */
  async page(accountId: string, ownerPartyId: string, cursor: string | undefined, limit = PAGE, since?: Date): Promise<{ items: Transaction[]; nextCursor?: string }> {
    await requireWalletOn(this.flags, { partyId: ownerPartyId });
    const owned = isUuidShape(accountId) ? await this.db.query('select 1 from ledger.account where id = $1 and owner_party_id = $2 and type = $3', [accountId, ownerPartyId, 'wallet']) : { rowCount: 0 };
    if (!owned.rowCount) throw new DomainError('NOT_FOUND', 'Purse not found');
    return this.forAccount(accountId, cursor, limit, since);
  }

  /** Which of these journals another journal reverses. The ids come from a page its reader was already allowed. */
  async reversedAmong(ids: string[]): Promise<Set<string>> {
    const r = await this.db.query<{ reverses_id: string }>('select reverses_id from ledger.journal where reverses_id = any($1::uuid[])', [ids]);
    return new Set(r.rows.map((x) => x.reverses_id));
  }

  /** One wallet account's rows, for the member or for their funder (T-0537), who has already been checked. */
  async forAccount(accountId: string, cursor: string | undefined, limit = PAGE, since?: Date): Promise<{ items: Transaction[]; nextCursor?: string }> {
    const after = decodeCursor(cursor);
    // One query whatever the page holds: the page's rows first, then the card lookups for those rows alone.
    const r = await this.db.query<Row>(
      `select p.id, p.kind, p.reverses_id, p.effective_at, p.metadata, (${CHARGED})::text as amount_minor, p.currency, s.cleared, s.released
         from (select j.id, j.idempotency_key, j.kind, j.reverses_id, j.effective_at, j.metadata, p.amount_minor, p.currency
                 from ledger.journal j join ledger.posting p on p.journal_id = j.id
                where p.account_id = $1 and j.kind <> all($2::text[])
                  and ($3::timestamptz is null or (j.effective_at, j.id) < ($3::timestamptz, $4::uuid))
                  and ($6::timestamptz is null or j.effective_at >= $6::timestamptz)
                order by j.effective_at desc, j.id desc
                limit $5) p
         ${cardEnd('p', '$1')}
        order by p.effective_at desc, p.id desc`,
      [accountId, FOLDED, after?.at ?? null, after?.id ?? null, limit + 1, since ?? null],
    );
    const rows = r.rows.slice(0, limit);
    const last = rows.at(-1);
    return { items: rows.map(toTransaction), ...(r.rows.length > limit && last ? { nextCursor: encodeCursor(new Date(last.effective_at).toISOString(), last.id) } : {}) };
  }
}

export function transactionHandlers(transactions: TransactionService): Record<string, Handler> {
  return {
    listTransactions: route(async (req) => {
      const p = requirePrincipal(req);
      const asked = Number(req.query['limit'] ?? PAGE);
      const limit = Number.isInteger(asked) && asked >= 1 && asked <= 100 ? asked : PAGE;
      return ok(await transactions.page(req.params['id'] ?? '', p.partyId, req.query['cursor'], limit));
    }),
  };
}
