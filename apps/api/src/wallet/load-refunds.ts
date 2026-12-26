// The refunds of a load (T-2013, REQ-LED-001, REQ-WAL-005): their keys, and which refund of a load stands. A load is refunded by the closure of its
// member's account (closure.ts) or, when it came after the account closed, by its refusal (load-closed.ts). While such a refund is under way, and once it
// was made, no journal of the load is corrected (approvals/ledger-correction.ts).
import type { SqlClient } from '../db.ts';
import { getMarker } from '../ops/workflow-marker.ts';
import type { TransferState } from '../transfers/state-machine.ts';

export const CLOSURE_REFUND_PREFIX = 'closure:';
/** What every refund key of a member's closure begins with. */
export const closureRefundPrefix = (partyId: string): string => `${CLOSURE_REFUND_PREFIX}${partyId}:`;
/** The key of a closure's refund of a load. A later refund of the same load adds a number: `:2`, `:3`. */
export const refundKey = (partyId: string, loadTransferId: string): string => `${closureRefundPrefix(partyId)}${loadTransferId}`;
/** The load a closure's refund is of: the third part of its key, numbered or not. */
export const loadOfRefund = (key: string): string => key.split(':')[2]!;

export const CLOSED_REFUND_PREFIX = 'closed-load:';
/** The key of the refund of a closed member's load; its prefix never matches the closure's. */
export const closedRefundKey = (loadTransferId: string): string => `${CLOSED_REFUND_PREFIX}${loadTransferId}`;

/** Why a closure's refund that is still under way is in front of a person (T-2014): never sent, sent with no answer kept, or not ended by the provider. */
export const STUCK_REFUND_REASONS = ['refund_not_sent', 'refund_unlinked', 'refund_stuck'] as const;
export type StuckRefundReason = (typeof STUCK_REFUND_REASONS)[number];
/** The key of the case of a refund, one for each reason: the nightly `refund-recon` and the worker's sweep (refund-follow.ts) open the same one. */
export const refundCaseKey = (market: string, refundTransferId: string, reason: string): string => `refund-recon:${market}:${refundTransferId}:${reason}`;

/**
 * A closure's refund the provider cannot make (T-2132) is marked once, by a write-once marker of this kind on the refund's transfer, and finance get a
 * case of the same name. From then on no run sends it to the provider, and no run gives its set-aside back on a refusal. One marked with no reference
 * is left to finance; one that another run got a reference for is still read at the provider.
 */
export const BY_HAND_MARKER = 'closure_refund_by_hand';
export const BY_HAND_CASE = 'closure_refund_by_hand';
export const byHandCaseKey = (refundTransferId: string): string => `${BY_HAND_CASE}:${refundTransferId}`;
export const paidByHand = async (db: SqlClient, refundTransferId: string): Promise<boolean> => (await getMarker(db, BY_HAND_MARKER, refundTransferId)) !== undefined;

/**
 * T-2230: each call of the provider for a closure's refund is a write-once marker on the refund's transfer, numbered from 1 and written before the
 * provider is asked. A reference answers every call of the key. A final refusal is a marker under the number of the call it answered; no refund was
 * or will be made under the key, so it answers the earlier calls too. `PROVIDER_UNAVAILABLE` answers none. While a call has no answer the provider
 * may still pay the refund: finance do not end it, and it is asked again under the same key, also when it is marked to be paid by hand.
 */
export const CALL_MARKER = 'closure_refund_call';
export const REFUSED_MARKER = 'closure_refund_refused';
/** SQL: whether the refund whose transfer id `refundId` names (a column or a parameter) has a call with no answer. */
export const unansweredCall = (refundId: string): string =>
  `exists (select 1 from ops.workflow_marker c where c.kind = '${CALL_MARKER}' and c.subject_id = ${refundId}
      and not exists (select 1 from ops.workflow_marker a where a.kind = '${REFUSED_MARKER}' and a.subject_id = c.subject_id and a.seq >= c.seq)
      and not exists (select 1 from ops.external_ref x where x.entity_type = 'refund' and x.entity_id = c.subject_id))`;
export const callUnanswered = async (db: Pick<SqlClient, 'query'>, refundTransferId: string): Promise<boolean> =>
  (await db.query<{ unanswered: boolean }>(`select ${unansweredCall('$1')} as unanswered`, [refundTransferId])).rows[0]!.unanswered;

/**
 * T-2133: whether two finance members ended this refund. The journal they posted, its settle or the return of its set-aside, says `byHand`.
 * A provider that has such a refund after all is a case under `PROVIDER_AFTER_HAND`, and no statement or journal of the refund counts as matched.
 */
export const endedByHand = async (db: Pick<SqlClient, 'query'>, refundTransferId: string): Promise<boolean> =>
  (await db.query(`select 1 from ledger.journal where transfer_id = $1 and metadata->>'byHand' = 'true' limit 1`, [refundTransferId])).rows.length > 0;
export const PROVIDER_AFTER_HAND = 'refund_ended_by_hand';

export interface LoadRefund {
  id: string;
  state: TransferState;
}

/** The refund of this load that is under way or was made: any but a `failed` or a `cancelled` one, under any key. It is read, never locked. */
export async function refundOfLoad(db: SqlClient, load: { id: string; partyId: string | null }): Promise<LoadRefund | undefined> {
  if (load.partyId === null) return undefined;
  const key = refundKey(load.partyId, load.id);
  const r = await db.query<LoadRefund>(
    `select id, state from ops.transfer where from_party_id = $1 and kind = 'refund' and state not in ('failed', 'cancelled')
        and (idempotency_key = any($2::text[]) or idempotency_key like $3)`,
    [load.partyId, [key, closedRefundKey(load.id)], `${key}:%`],
  );
  return r.rows[0];
}
