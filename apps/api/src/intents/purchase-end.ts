// T-2126 (REQ-AUTH-003, REQ-CRD-008): an account recovery ends the member's card purchases asked for by an assistant.
// A module of its own, so `auth/recovery.ts` does not import the intents service.
import type { SqlClient } from '../db.ts';

/** The payload `action` of a card purchase an assistant asked for; its intent's `kind` is `limit_change`. */
export const AGENT_PURCHASE_ACTION = 'agent_purchase';

/**
 * Runs in the recovery's transaction. The member's pending card purchases, and the approved ones no authorisation has used, become
 * `expired`, decided at `now`. A used approval stays `approved`, for its own authorisation alone: `keptAtRecovery` marks it, and a release
 * leaves a marked one with that authorisation.
 * Lock order: the user row (the caller holds it), then these intents in id order. Each update is a statement after the lock, so it reads
 * what an approval or a use committed while the lock was awaited.
 */
export async function endAgentPurchasesFor(tx: Pick<SqlClient, 'query'>, partyId: string, now: Date): Promise<void> {
  const locked = await tx.query<{ id: string }>(
    `select id from agent.pending_intent where party_id = $1 and kind = 'limit_change' and payload->>'action' = $2 and status in ('pending', 'approved')
      order by id for update`,
    [partyId, AGENT_PURCHASE_ACTION],
  );
  const ids = locked.rows.map((r) => r.id);
  await tx.query(`update agent.pending_intent set status = 'expired', decided_at = $2, decided_by = null where id = any($1::uuid[]) and payload->>'consumedAuthId' is null`, [ids, now]);
  await tx.query(`update agent.pending_intent set payload = payload || jsonb_build_object('keptAtRecovery', true) where id = any($1::uuid[]) and payload->>'consumedAuthId' is not null`, [ids]);
}
