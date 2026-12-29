// A purse's transactions (T-0536, REQ-WAL-008): the member's own wallet account, read from the ledger's journals
// that post to it, newest first, 50 a page with a cursor. The ledger is the record, so there is no second table to
// drift from it. A journal that posts to this wallet is a row (T-1891): its kind in the contract's words, the direction
// from this purse's side (a credit-normal wallet: a positive posting is money out), the amount always positive, and
// when. The exception is a card authorisation, which is one row together with the journals that end it: its amount is
// what the purse gave in the end (the amount held until then, or when nothing cleared), and its state follows the
// card's life: pending while held, settled once cleared, reversed once released and not cleared, or once a correction
// reversed its hold and no late claim is in force (T-2170; the correction is a row of its own). So rows in less rows
// out, without the card spends released and not cleared, is the wallet's balance. A card spend carries its merchant
// category and country; the ledger keeps no merchant text.
//
// A P2P row's state follows its send (T-1748): pending until the send settles, a hold included, and reversed once it is
// cancelled, failed or reversed; the journal that gives the money back is a row of its own. Only the member's own page
// (`memberPage`) also names the other member and carries the note, the transfer and the release time (REQ-PAY-008), and on the member's
// own send the recipient by id and the send's own state (T-1960): the
// rows a funder (REQ-WAL-009) or an assistant reads are of another type and their query reads none of it. The name and
// the note are another person's words: untrusted data, answered as stored. A card row there also has the word for its
// merchant category code (T-1773), from the table the funder's spend by category uses.
//
// A load row reads reversed while its journal is out of force (T-2055): a correction, or a failure, gave the money back.
// The journal that did stays a row of its own, so such a load row still counts in the sum above.
//
// The one read here that is not the ledger's is the member's own recent sends (T-2047): a send is recorded before it has a journal,
// and one that failed or was cancelled may never have one.
import { DomainError, isUuidShape, money, toWire, type Currency } from '@zuz/domain';
import type { IdentityRepository } from '../auth/repository.ts';
import type { FeatureFlags } from '../billing/capabilities.ts';
import { RECENT_SEND_MS } from '../cards/per-diem-card-handlers.ts';
import { lateClaimed } from '../cards/jit.ts';
import { CLEARING_JOURNAL_KIND, RELEASE_JOURNAL_KIND } from '../cards/settlement.ts';
import type { Database } from '../db.ts';
import { ok, requirePrincipal, route, type Handler } from '../http.ts';
import type { DisplayNameService } from '../me/display-name.ts';
import type { TransferState } from '../transfers/state-machine.ts';
import { requireWalletOn } from './flag.ts';
import { categoryOf, type SpendCategory } from './spend-category.ts';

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
  refund_hold: 'payout',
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
/** The journals whose state is their transfer's. */
const P2P = Object.keys(KIND).filter((k) => KIND[k] === 'p2p');
/** The journals that credit a load to the wallet. */
const LOADS = Object.keys(KIND).filter((k) => KIND[k] === 'load');
/** The journals whose row reads reversed once a correction has put them out of force, a card hold only while no late claim is in force. */
const CORRECTABLE = [...LOADS, 'auth_hold'];

/**
 * The journal `j` (SQL alias from the caller's own query) is out of force: the chain of reversals on it is of odd length, so a reversal
 * taken back puts it in force again, and, of a card hold, no late claim is in force (T-2170).
 */
const outOfForce = (j: string): string => `((with recursive line(id, n) as (select ${j}.id, 0 union all select r.id, l.n + 1 from line l join ledger.journal r on r.reverses_id = l.id) select max(n) % 2 = 1 from line)
  and not ${lateClaimed(j)})`;

/**
 * The journal `j` only makes again a movement its chain already counts: some journal an even number of reversals behind it, which moved
 * the money the same way, is counted itself, so of those only the earliest countable one counts. A journal is not countable when it is
 * older than `since`, or is a send whose transfer reads reversed (its cancel taken back). `since`, `sends` (the P2P kinds) and `dead`
 * (the transfer states that read reversed) are SQL from the caller's own query.
 */
const onlyPutsBack = (j: string, since: string, sends: string, dead: string): string => `exists (
  with recursive back(reverses_id, transfer_id, kind, effective_at, n) as (select ${j}.reverses_id, ${j}.transfer_id, ${j}.kind, ${j}.effective_at, 0
    union all select h.reverses_id, h.transfer_id, h.kind, h.effective_at, b.n + 1 from back b join ledger.journal h on h.id = b.reverses_id)
  select 1 from back b left join ops.transfer t on t.id = b.transfer_id
   where b.n >= 2 and b.n % 2 = 0
     and (${since}::timestamptz is null or b.effective_at >= ${since}::timestamptz)
     and not coalesce(b.kind = any(${sends}::text[]) and t.state = any(${dead}::text[]), false))`;

/**
 * What ended the card authorisation whose hold is the journal `hold`, as `s`: whether it cleared, whether it was
 * released, what those journals posted to the account `wallet` (both are SQL from the caller's own query), and of that what a
 * late claim posted (`late`). They are the journals settlement keys `{hold key}:end` and `{hold key}:late`, so each is found
 * by the unique index on the key. A ledger correction has its own key and stays its own row.
 */
export const cardEnd = (hold: string, wallet: string): string => `left join lateral (
  select coalesce(bool_or(e.kind = '${CLEARING_JOURNAL_KIND}'), false) as cleared, coalesce(bool_or(e.kind = '${RELEASE_JOURNAL_KIND}'), false) as released,
         coalesce(sum(q.amount_minor), 0) as moved, coalesce(sum(q.amount_minor) filter (where e.idempotency_key = ${hold}.idempotency_key || ':late'), 0) as late
    from ledger.journal e left join ledger.posting q on q.journal_id = e.id and q.account_id = ${wallet}
   where ${hold}.kind = 'auth_hold' and e.idempotency_key in (${hold}.idempotency_key || ':end', ${hold}.idempotency_key || ':late')
) s on true`;
/** A row's amount beside `cardEnd`, `p` its own posting: a cleared card spend's is everything its journals posted. */
export const CHARGED = 'p.amount_minor + case when s.cleared then s.moved else 0 end';

interface TransactionRow {
  id: string;
  kind: TransactionKind;
  direction: 'in' | 'out';
  amount: ReturnType<typeof toWire>;
  at: string;
  state: 'pending' | 'settled' | 'reversed';
  mcc?: string;
  country?: string;
}

/** What a row carries on the member's own page, and nowhere else. */
interface MemberDetails {
  /** On a card spend with a merchant category code: its word. */
  category?: SpendCategory;
  // On a P2P row:
  /** The other member's display name, when they set one and their account is open. */
  counterparty?: string;
  /** The sender's note as written. */
  untrusted?: { note: string };
  transferId?: string;
  /** While the send is on hold. */
  holdReleasesAt?: string;
  // On the member's own send only, the outgoing row (T-1960):
  /** The recipient. */
  counterpartyPartyId?: string;
  sendState?: SendState;
}

/** A send in the words a per-diem send has (T-1960): `state` cannot say held, cancelled or failed. */
export type SendState = 'held' | 'pending' | 'settled' | 'returned' | 'failed' | 'cancelled';
const SEND_STATE: Readonly<Record<TransferState, SendState>> = {
  created: 'pending',
  submitted: 'pending',
  pending: 'pending',
  pending_hold: 'held',
  settled: 'settled',
  cancelled: 'cancelled',
  failed: 'failed',
  reversed: 'returned',
};

/** A row as a funder or an assistant reads it: a member's own row is not assignable to it. */
export type Transaction = TransactionRow & { [K in keyof MemberDetails]?: never };
/** A row on the member's own page. */
export type MemberTransaction = TransactionRow & MemberDetails;

const P2P_STATE: Readonly<Record<TransferState, TransactionRow['state']>> = {
  created: 'pending',
  submitted: 'pending',
  pending: 'pending',
  pending_hold: 'pending',
  settled: 'settled',
  cancelled: 'reversed',
  failed: 'reversed',
  reversed: 'reversed',
};
const DEAD_SENDS = Object.entries(P2P_STATE).flatMap(([state, reads]) => (reads === 'reversed' ? [state] : []));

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
  /** A P2P journal's transfer; null on every other row. */
  transfer_state: TransferState | null;
  /** A load or card hold journal that is out of force, a hold with no late claim in force; false on every other row. */
  corrected: boolean;
}

interface MemberRow extends Row {
  transfer_id: string | null;
  note: string | null;
  hold_releases_at: string | Date | null;
  from_party_id: string | null;
  to_party_id: string | null;
}
/** What the member's own page reads of a send beside its state. */
const MEMBER_COLUMNS = ', t.id as transfer_id, t.note, t.hold_releases_at, t.from_party_id, t.to_party_id';

/** The page's position: the last row's time and id, so rows minted in one millisecond never repeat or drop. */
const encodeCursor = (at: string, id: string): string => Buffer.from(`${at}|${id}`).toString('base64url');
function decodeCursor(cursor: string | undefined): { at: Date; id: string } | undefined {
  if (!cursor) return undefined;
  const [at, id] = Buffer.from(cursor, 'base64url').toString('utf8').split('|');
  const when = new Date(at ?? '');
  if (Number.isNaN(when.getTime()) || !isUuidShape(id ?? '')) throw new DomainError('VALIDATION_FAILED', 'cursor is not one this API gave');
  return { at: when, id: id! };
}

function toTransaction(r: Row): Transaction {
  const signed = BigInt(r.amount_minor);
  const kind: TransactionKind = r.reverses_id ? 'reversal' : (KIND[r.kind] ?? 'reversal');
  const state: Transaction['state'] = r.corrected ? 'reversed' : r.kind === 'auth_hold' ? (r.cleared ? 'settled' : r.released ? 'reversed' : 'pending') : r.transfer_state ? P2P_STATE[r.transfer_state] : 'settled';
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

function toMemberTransaction(r: MemberRow, ownerPartyId: string, counterparty: string | undefined): MemberTransaction {
  const row = toTransaction(r);
  const own = row.kind === 'p2p' && row.direction === 'out' && r.from_party_id === ownerPartyId;
  // The code is the merchant side's text: only its own shape is looked up.
  const category = row.mcc && /^\d{4}$/.test(row.mcc) ? categoryOf(row.mcc) : undefined;
  return {
    ...row,
    ...(category ? { category } : {}),
    ...(counterparty ? { counterparty } : {}),
    ...(r.note ? { untrusted: { note: r.note } } : {}),
    ...(r.transfer_id ? { transferId: r.transfer_id } : {}),
    ...(r.transfer_state === 'pending_hold' && r.hold_releases_at ? { holdReleasesAt: new Date(r.hold_releases_at).toISOString() } : {}),
    ...(own && r.to_party_id && r.transfer_state ? { counterpartyPartyId: r.to_party_id, sendState: SEND_STATE[r.transfer_state] } : {}),
  };
}

/** One of the caller's own purse sends as it was recorded (T-2047). */
export interface SentTransfer {
  id: string;
  toPartyId: string;
  amount: ReturnType<typeof toWire>;
  createdAt: string;
  state: SendState;
}

interface Page<T> {
  items: T[];
  nextCursor?: string;
}

export class TransactionService {
  private readonly db: Database;
  private readonly flags: FeatureFlags;
  private readonly identity: Pick<IdentityRepository, 'findUsers'>;
  private readonly names: Pick<DisplayNameService, 'getMany'>;
  constructor(db: Database, flags: FeatureFlags, identity: Pick<IdentityRepository, 'findUsers'>, names: Pick<DisplayNameService, 'getMany'>) {
    this.db = db;
    this.flags = flags;
    this.identity = identity;
    this.names = names;
  }

  /**
   * Every send from the caller's purses recorded in the last 24 hours, newest first, in any state, with a journal or none
   * (T-2047, REQ-PAY-005): read before a new send. No flag: one switched off after a send must not hide it. A per-diem leg is a
   * `p2p` transfer with one party and is not a purse send.
   */
  async sentSince(fromPartyId: string, now: Date, cursor: string | undefined, limit = PAGE): Promise<Page<SentTransfer>> {
    const after = decodeCursor(cursor);
    const r = await this.db.query<{ id: string; to_party_id: string; amount_minor: string; currency: Currency; state: TransferState; created_at: string | Date }>(
      `select id, to_party_id, amount_minor::text as amount_minor, currency, state, created_at from ops.transfer
        where from_party_id = $1 and to_party_id is not null and kind = 'p2p' and created_at >= $2
          and ($3::timestamptz is null or (created_at, id) < ($3::timestamptz, $4::uuid))
        order by created_at desc, id desc
        limit $5`,
      [fromPartyId, new Date(now.getTime() - RECENT_SEND_MS), after?.at ?? null, after?.id ?? null, limit + 1],
    );
    const items = r.rows.slice(0, limit).map((t) => ({
      id: t.id,
      toPartyId: t.to_party_id,
      amount: toWire(money(BigInt(t.amount_minor), t.currency)),
      createdAt: new Date(t.created_at).toISOString(),
      state: SEND_STATE[t.state],
    }));
    const last = items.at(-1);
    return { items, ...(r.rows.length > limit && last ? { nextCursor: encodeCursor(last.createdAt, last.id) } : {}) };
  }

  /** The member's own purse for an assistant they allowed (T-1869): the rows without the other side of a send. */
  async page(accountId: string, ownerPartyId: string, cursor: string | undefined, limit = PAGE, since?: Date): Promise<Page<Transaction>> {
    await this.requireOwn(accountId, ownerPartyId);
    return this.forAccount(accountId, cursor, limit, since);
  }

  /** The member's own purse for the member: a P2P row also has the other member's name, the note, the transfer and the release time. */
  async memberPage(accountId: string, ownerPartyId: string, cursor: string | undefined, limit = PAGE): Promise<Page<MemberTransaction>> {
    await this.requireOwn(accountId, ownerPartyId);
    const { items, ...rest } = await this.read<MemberRow>(accountId, cursor, limit, undefined, MEMBER_COLUMNS);
    const others = items.map((r) => (r.from_party_id === ownerPartyId ? r.to_party_id : r.to_party_id === ownerPartyId ? r.from_party_id : null));
    // If names cannot be read, the page answers without them: the member still sees their money. The error's text is never written, it can hold a phone.
    const names = await this.namesOf(others.filter((id) => id !== null)).catch((e: unknown) => {
      console.warn(JSON.stringify({ level: 'warn', event: 'activity_names_unread', error: e instanceof Error ? e.name : 'unknown' }));
      return undefined;
    });
    return { items: items.map((r, i) => toMemberTransaction(r, ownerPartyId, names?.get(others[i] ?? '')?.displayName)), ...rest };
  }

  /** One read of the accounts, then one of the names. A closed account is not named, as in the recipient lookup. */
  private async namesOf(partyIds: readonly string[]): ReturnType<DisplayNameService['getMany']> {
    const users = await this.identity.findUsers(partyIds);
    return this.names.getMany([...users.values()].filter((u) => u.status !== 'closed').map((u) => u.partyId));
  }

  /** The caller's own wallet by its account id; anyone else's, or an account that is not a wallet, answers 404. */
  private async requireOwn(accountId: string, ownerPartyId: string): Promise<void> {
    await requireWalletOn(this.flags, { partyId: ownerPartyId });
    const owned = isUuidShape(accountId) ? await this.db.query('select 1 from ledger.account where id = $1 and owner_party_id = $2 and type = $3', [accountId, ownerPartyId, 'wallet']) : { rowCount: 0 };
    if (!owned.rowCount) throw new DomainError('NOT_FOUND', 'Purse not found');
  }

  /**
   * Which of these journals, of any kind, add nothing to what was spent from `since` on: those out of force, and those that only put a
   * correction back. The ids come from a page its reader was already allowed.
   */
  async reversedAmong(ids: string[], since?: Date): Promise<Set<string>> {
    const r = await this.db.query<{ id: string }>(
      `select j.id from ledger.journal j where j.id = any($1::uuid[]) and (${outOfForce('j')} or ${onlyPutsBack('j', '$2', '$3', '$4')})`,
      [ids, since ?? null, P2P, DEAD_SENDS],
    );
    return new Set(r.rows.map((x) => x.id));
  }

  /** One wallet account's rows, for the member or for their funder (T-0537), who has already been checked. */
  async forAccount(accountId: string, cursor: string | undefined, limit = PAGE, since?: Date): Promise<Page<Transaction>> {
    const { items, ...rest } = await this.read<Row>(accountId, cursor, limit, since);
    return { items: items.map(toTransaction), ...rest };
  }

  /** `columns` is SQL of this file, never input. */
  private async read<R extends Row>(accountId: string, cursor: string | undefined, limit: number, since?: Date, columns = ''): Promise<Page<R>> {
    const after = decodeCursor(cursor);
    // One query whatever the page holds: the page's rows first, then the card, transfer and correction lookups for those rows alone.
    const r = await this.db.query<R>(
      `select p.id, p.kind, p.reverses_id, p.effective_at, p.metadata, (${CHARGED})::text as amount_minor, p.currency, s.cleared, s.released, t.state as transfer_state,
              case when p.kind = any($8::text[]) and p.reverses_id is null then ${outOfForce('p')} else false end as corrected${columns}
         from (select j.id, j.idempotency_key, j.kind, j.reverses_id, j.transfer_id, j.effective_at, j.metadata, p.amount_minor, p.currency
                 from ledger.journal j join ledger.posting p on p.journal_id = j.id
                where p.account_id = $1 and j.kind <> all($2::text[])
                  and ($3::timestamptz is null or (j.effective_at, j.id) < ($3::timestamptz, $4::uuid))
                  and ($6::timestamptz is null or j.effective_at >= $6::timestamptz)
                order by j.effective_at desc, j.id desc
                limit $5) p
         ${cardEnd('p', '$1')}
         left join ops.transfer t on p.kind = any($7::text[]) and t.id = p.transfer_id
        order by p.effective_at desc, p.id desc`,
      [accountId, FOLDED, after?.at ?? null, after?.id ?? null, limit + 1, since ?? null, P2P, CORRECTABLE],
    );
    const rows = r.rows.slice(0, limit);
    const last = rows.at(-1);
    return { items: rows, ...(r.rows.length > limit && last ? { nextCursor: encodeCursor(new Date(last.effective_at).toISOString(), last.id) } : {}) };
  }
}

const pageSize = (asked: string | undefined): number => {
  const n = Number(asked ?? PAGE);
  return Number.isInteger(n) && n >= 1 && n <= 100 ? n : PAGE;
};

export function transactionHandlers(transactions: TransactionService): Record<string, Handler> {
  return {
    listTransactions: route(async (req) => {
      const p = requirePrincipal(req);
      return ok(await transactions.memberPage(req.params['id'] ?? '', p.partyId, req.query['cursor'], pageSize(req.query['limit'])));
    }),
    listSentTransfers: route(async (req) => {
      const p = requirePrincipal(req);
      return ok(await transactions.sentSince(p.partyId, req.now, req.query['cursor'], pageSize(req.query['limit'])));
    }),
  };
}
