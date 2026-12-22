// The record of a member's per-diem send, `ops.per_diem_send` (T-1730, REQ-PAY-001, REQ-PAY-005). This module is the only writer of the table.
// The row says what the member asked for; the bank legs in `ops.transfer` stay the only record of money. `id` is the public send id. `workflowId`
// is the id the move runs under, so the prefix of the leg keys: it is minted here (`mintSendIds`), never taken from a request, and goes into no
// answer (`publicSend`). The table's guard trigger enforces the same moves as `MOVES`.
//
// ONE KEY, ONE RAIL (T-1731). A member's Idempotency-Key names one send: a ledger send (`ops.transfer`) or a per-diem send (this table), never both.
// Whoever creates either one calls `claimSendKey` in the transaction of the insert, so the look at the other rail and the insert are one step. A key
// that carries nothing can also be closed for good (`closeSendKey`): a write-once marker under the same lock, so a request that is late or still
// running either inserted first or never inserts. A transfer under the key is always read before the marker: a closed key never turns the replay of
// a send that exists into an invitation to start a new one. No clock is involved.
//
// LOCK ORDER of a send, both rails (every lock is held to the end of its transaction; a transaction takes only the ones on its line, left to right):
//   ledger insert          member-send-key:{key} -> the new ops.transfer row
//   close                  member-send-key:{key} -> the closed marker
//   ledger hold or post    wallet:{account}, the debited accounts in id order -> the paid request's row -> the transfer's row (share)
//                          -> member-send-limit:{party} -> the plan's usage row -> the balance rows, in account-id order
//   per-diem insert        member-send-key:{key} -> member-send-limit:{party} -> the plan's usage row -> the new ops.per_diem_send row
// No transaction holds the key lock together with a wallet lock, and every one that takes both of the limit lock and the usage row takes them in
// that order, so no two of these can wait on each other in a circle.
import { randomUUID } from 'node:crypto';
import { DomainError, uuidv7, type Money } from '@zuz/domain';
import type { Market } from '@zuz/ports';
import { sha256Buf } from '../crypto/hash.ts';
import type { Database, SqlClient } from '../db.ts';
import { getMarker, putMarker } from '../ops/workflow-marker.ts';

export type SendState = 'held' | 'started' | 'settled' | 'returned' | 'failed' | 'cancelled';

const MOVES: Readonly<Record<SendState, readonly SendState[]>> = {
  held: ['started', 'cancelled', 'failed'],
  started: ['settled', 'returned', 'failed'],
  settled: [],
  returned: [],
  failed: [],
  cancelled: [],
};

declare const minted: unique symbol;

/** The two ids of a send that is about to be recorded. Only `mintSendIds` makes one, so no request value can stand in. */
export interface SendIds {
  readonly id: string;
  readonly workflowId: string;
  readonly [minted]: true;
}

/** Before the insert, so that a caller can name what the send consumes under its workflow id. `id` is a UUIDv7, `workflowId` is random. */
export function mintSendIds(now: Date): SendIds {
  return { id: uuidv7(now), workflowId: randomUUID() } as SendIds;
}

/** What the sender says about the recipient. The two byte values arrive sealed and nothing here opens them. */
export interface SendRecipientContext {
  category?: string;
  israelConnection?: Uint8Array;
  recipientName?: Uint8Array;
  qualificationBasis?: string;
  organizationId?: string;
}

export interface NewPerDiemSend extends SendRecipientContext {
  fromPartyId: string;
  idempotencyKey: string;
  senderEnrolmentId: string;
  recipientEnrolmentId: string;
  toPartyId: string;
  /** USD, above zero (the table refuses anything else). */
  amount: Money;
  note?: string;
  market: Market;
  state: 'held' | 'started';
  /** Required when `state` is `held`. */
  holdReleasesAt?: Date;
  now: Date;
}

export interface PerDiemSend extends Omit<NewPerDiemSend, 'state' | 'now'> {
  id: string;
  workflowId: string;
  state: SendState;
  failureCode?: string;
  createdAt: Date;
  updatedAt: Date;
  /** Set exactly when the state is an ended one. */
  endedAt?: Date;
}

/** A send without what no answer carries: the workflow id, the member's key and the recipient context. */
export type PublicSend = Omit<PerDiemSend, 'workflowId' | 'idempotencyKey' | keyof SendRecipientContext>;

/** Built field by field, so a column added to the row reaches no answer by itself. */
export function publicSend(s: PerDiemSend): PublicSend {
  return {
    id: s.id,
    fromPartyId: s.fromPartyId,
    senderEnrolmentId: s.senderEnrolmentId,
    recipientEnrolmentId: s.recipientEnrolmentId,
    toPartyId: s.toPartyId,
    amount: s.amount,
    market: s.market,
    state: s.state,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
    ...(s.note !== undefined ? { note: s.note } : {}),
    ...(s.holdReleasesAt ? { holdReleasesAt: s.holdReleasesAt } : {}),
    ...(s.failureCode !== undefined ? { failureCode: s.failureCode } : {}),
    ...(s.endedAt ? { endedAt: s.endedAt } : {}),
  };
}

interface Row {
  id: string;
  workflow_id: string;
  from_party_id: string;
  idempotency_key: string;
  sender_enrolment_id: string;
  recipient_enrolment_id: string;
  to_party_id: string;
  amount_minor: string;
  note: string | null;
  market: Market;
  state: SendState;
  hold_releases_at: Date | null;
  failure_code: string | null;
  category: string | null;
  israel_connection: Uint8Array | null;
  recipient_name: Uint8Array | null;
  qualification_basis: string | null;
  organization_id: string | null;
  created_at: Date;
  updated_at: Date;
  ended_at: Date | null;
}

const COLUMNS = `id, workflow_id, from_party_id, idempotency_key, sender_enrolment_id, recipient_enrolment_id, to_party_id, amount_minor::text as amount_minor,
  note, market, state, hold_releases_at, failure_code, category, israel_connection, recipient_name, qualification_basis, organization_id, created_at, updated_at, ended_at`;

const toSend = (r: Row): PerDiemSend => ({
  id: r.id,
  workflowId: r.workflow_id,
  fromPartyId: r.from_party_id,
  idempotencyKey: r.idempotency_key,
  senderEnrolmentId: r.sender_enrolment_id,
  recipientEnrolmentId: r.recipient_enrolment_id,
  toPartyId: r.to_party_id,
  amount: { minor: BigInt(r.amount_minor), currency: 'USD' },
  market: r.market,
  state: r.state,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  ...(r.note !== null ? { note: r.note } : {}),
  ...(r.hold_releases_at ? { holdReleasesAt: r.hold_releases_at } : {}),
  ...(r.failure_code !== null ? { failureCode: r.failure_code } : {}),
  ...(r.ended_at ? { endedAt: r.ended_at } : {}),
  ...(r.category !== null ? { category: r.category } : {}),
  ...(r.israel_connection ? { israelConnection: r.israel_connection } : {}),
  ...(r.recipient_name ? { recipientName: r.recipient_name } : {}),
  ...(r.qualification_basis !== null ? { qualificationBasis: r.qualification_basis } : {}),
  ...(r.organization_id !== null ? { organizationId: r.organization_id } : {}),
});

async function one(db: SqlClient, where: string, params: readonly unknown[]): Promise<PerDiemSend | undefined> {
  const r = await db.query<Row>(`select ${COLUMNS} from ops.per_diem_send where ${where}`, params);
  return r.rows[0] ? toSend(r.rows[0]) : undefined;
}

/** Inserts the send under ids from `mintSendIds`. A second row under the member's key violates the unique constraint: read `sendByKey` first. */
export async function insertSend(tx: SqlClient, ids: SendIds, input: NewPerDiemSend): Promise<PerDiemSend> {
  const r = await tx.query<Row>(
    `insert into ops.per_diem_send (id, workflow_id, from_party_id, idempotency_key, sender_enrolment_id, recipient_enrolment_id, to_party_id, amount_minor, currency,
       note, market, state, hold_releases_at, category, israel_connection, recipient_name, qualification_basis, organization_id, created_at, updated_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $19)
     returning ${COLUMNS}`,
    [
      ids.id,
      ids.workflowId,
      input.fromPartyId,
      input.idempotencyKey,
      input.senderEnrolmentId,
      input.recipientEnrolmentId,
      input.toPartyId,
      input.amount.minor.toString(),
      input.amount.currency,
      input.note ?? null,
      input.market,
      input.state,
      input.holdReleasesAt ?? null,
      input.category ?? null,
      input.israelConnection ?? null,
      input.recipientName ?? null,
      input.qualificationBasis ?? null,
      input.organizationId ?? null,
      input.now,
    ],
  );
  return toSend(r.rows[0]!);
}

export const sendByKey = (db: SqlClient, partyId: string, key: string): Promise<PerDiemSend | undefined> =>
  one(db, 'from_party_id = $1 and idempotency_key = $2', [partyId, key]);

/** The member's own sends through one of their enrolments, newest first; two made at the same instant are ordered by id. */
export async function sendsOf(db: SqlClient, partyId: string, enrolmentId: string, limit: number): Promise<PerDiemSend[]> {
  const r = await db.query<Row>(
    `select ${COLUMNS} from ops.per_diem_send where from_party_id = $1 and sender_enrolment_id = $2 order by created_at desc, id desc limit $3`,
    [partyId, enrolmentId, limit],
  );
  return r.rows.map(toSend);
}

/** Whether `from` has ever paid `to`: a settled ledger send or a settled per-diem send, in that direction (a move's legs have one party). */
export async function hasSettledSend(db: SqlClient, fromPartyId: string, toPartyId: string): Promise<boolean> {
  const r = await db.query(
    `select 1 from ops.per_diem_send where from_party_id = $1 and to_party_id = $2 and state = 'settled'
     union all select 1 from ops.transfer where kind = 'p2p' and from_party_id = $1 and to_party_id = $2 and state = 'settled' limit 1`,
    [fromPartyId, toPartyId],
  );
  return r.rows.length > 0;
}

export const sendById = (db: SqlClient, id: string): Promise<PerDiemSend | undefined> => one(db, 'id = $1', [id]);

/** Where the next page starts: the last row's `(createdAt, id)`. */
export interface SendCursor {
  createdAt: Date;
  id: string;
}

export interface SendPage {
  sends: PerDiemSend[];
  /** The last row's cursor when the page was full, else `undefined` (the next call starts again from the oldest). */
  next: SendCursor | undefined;
}

export interface SendPageOptions {
  limit: number;
  after?: SendCursor | undefined;
}

async function page(db: SqlClient, where: string, params: readonly unknown[], { limit, after }: SendPageOptions): Promise<SendPage> {
  const n = params.length;
  const r = await db.query<Row>(
    `select ${COLUMNS} from ops.per_diem_send where ${where} and (created_at, id) > ($${n + 1}, $${n + 2}) order by created_at, id limit $${n + 3}`,
    [...params, after ? after.createdAt : '-infinity', after ? after.id : '00000000-0000-0000-0000-000000000000', limit],
  );
  const sends = r.rows.map(toSend);
  const last = sends[sends.length - 1];
  return { sends, next: sends.length >= limit && last ? { createdAt: last.createdAt, id: last.id } : undefined };
}

/** This market's `held` sends whose hold has ended by `now`, oldest first, after `after` when given. */
export const dueHeldSends = (db: SqlClient, market: Market, now: Date, opts: SendPageOptions): Promise<SendPage> =>
  page(db, `market = $1 and state = 'held' and hold_releases_at <= $2`, [market, now], opts);

/** This market's `started` sends, oldest first, after `after` when given. */
export const startedSends = (db: SqlClient, market: Market, opts: SendPageOptions): Promise<SendPage> => page(db, `market = $1 and state = 'started'`, [market], opts);

/** The row, locked until the caller's transaction ends. */
export const lockSend = (tx: SqlClient, id: string): Promise<PerDiemSend | undefined> => one(tx, 'id = $1 for update', [id]);

/**
 * One allowed move, only if the row is still in `from`: true iff this call changed it. An end state also records `endedAt`; the release time of a
 * held send stays. A pair that is not an allowed move is a programming error and is refused before the database is asked.
 */
export async function moveSend(tx: SqlClient, id: string, from: SendState, to: SendState, extra: { now: Date; failureCode?: string }): Promise<boolean> {
  if (!MOVES[from].includes(to)) throw new Error(`per-diem send: ${from} to ${to} is not an allowed move`);
  const r = await tx.query(`update ops.per_diem_send set state = $3, failure_code = $4, updated_at = $5, ended_at = $6 where id = $1 and state = $2`, [
    id,
    from,
    to,
    extra.failureCode ?? null,
    extra.now,
    MOVES[to].length === 0 ? extra.now : null,
  ]);
  return r.rowCount > 0;
}

export type SendRail = 'ledger' | 'per_diem';

/** `ops.workflow_marker` kind of a key closed for good (T-1731): subject a uuid derived from sha256 of `{partyId}:{key}`. Never deleted. */
export const CLOSED_KEY_KIND = 'per_diem_send_key_closed';

export function closedKeySubject(partyId: string, key: string): string {
  const h = sha256Buf(`${partyId}:${key}`).toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** By key alone, not by member: a ledger key is one across all members. Every read after it sees what the previous holder committed (READ COMMITTED). */
const lockKey = async (tx: SqlClient, key: string): Promise<void> => {
  await tx.query(`select pg_advisory_xact_lock(hashtextextended('member-send-key:' || $1::text, 0))`, [key]);
};

/** Whether this member closed the key. It takes no lock: an answer of `false` can be out of date by the time it is used. */
export const isClosed = async (db: SqlClient, partyId: string, key: string): Promise<boolean> => (await getMarker(db, CLOSED_KEY_KIND, closedKeySubject(partyId, key))) !== undefined;

const taken = (extra?: Record<string, string>): DomainError => new DomainError('IDEMPOTENCY_CONFLICT', 'This Idempotency-Key already names another operation', extra);

/**
 * Takes the key for one rail, until the caller's transaction ends: call it first in the transaction that inserts the send.
 *
 * A transfer under the key is looked for first. On the ledger rail it lets the caller through: the insert then meets the unique key and answers
 * that transfer, the replay it is. On the per-diem rail it is a plain 409. Only then is a closed key refused (409 with `reason: start_new_send`),
 * and last, for the ledger, a per-diem send of this member (409). A per-diem send of the same rail is not refused: the caller reads `sendByKey`
 * and answers its replay.
 */
export async function claimSendKey(tx: SqlClient, partyId: string, key: string, rail: SendRail): Promise<void> {
  await lockKey(tx, key);
  if ((await tx.query('select 1 from ops.transfer where idempotency_key = $1', [key])).rows.length > 0) {
    if (rail === 'ledger') return;
    throw taken();
  }
  if (await isClosed(tx, partyId, key)) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This Idempotency-Key was closed; start a new send', { reason: 'start_new_send' });
  if (rail === 'ledger' && (await sendByKey(tx, partyId, key))) throw taken();
}

/**
 * Settles what a member's key means for the per-diem rail: the send recorded under it, unchanged, or else nothing, in which case the key is closed
 * for good and no send on either rail can be recorded under it from now on. Repeating it answers the same. When a transfer of this member holds the
 * key, neither is true, so it is refused (409 with `reason: other_operation`) and nothing is written: it never says that nothing was sent under a
 * key that moved money. Another member's transfer under the key says nothing about this member, so it does not stop the close.
 */
export function closeSendKey(db: Database, partyId: string, key: string): Promise<PerDiemSend | undefined> {
  return db.transaction(async (tx) => {
    await lockKey(tx, key);
    const send = await sendByKey(tx, partyId, key);
    if (send) return send;
    const own = await tx.query('select 1 from ops.transfer where idempotency_key = $1 and from_party_id = $2', [key, partyId]);
    if (own.rows.length > 0) throw taken({ reason: 'other_operation' });
    await putMarker(tx, { kind: CLOSED_KEY_KIND, subjectId: closedKeySubject(partyId, key), value: 'closed' });
    return undefined;
  });
}
