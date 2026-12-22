// The record of a member's per-diem send, `ops.per_diem_send` (T-1730, REQ-PAY-001, REQ-PAY-005). This module is the only writer of the table.
// The row says what the member asked for; the bank legs in `ops.transfer` stay the only record of money. `id` is the public send id. `workflowId`
// is the id the move runs under, so the prefix of the leg keys: it is minted here (`mintSendIds`), never taken from a request, and goes into no
// answer (`publicSend`). The table's guard trigger enforces the same moves as `MOVES`.
import { randomUUID } from 'node:crypto';
import { uuidv7, type Money } from '@zuz/domain';
import type { Market } from '@zuz/ports';
import type { SqlClient } from '../db.ts';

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

export const sendById = (db: SqlClient, id: string): Promise<PerDiemSend | undefined> => one(db, 'id = $1', [id]);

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
