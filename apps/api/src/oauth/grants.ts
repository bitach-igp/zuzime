// T-1865 (REQ-AGT-008, REQ-AGT-011): a closed account ends its assistants, and so does a recovery (T-1991), inside its own transaction.
// T-1874 (REQ-AGT-008, REQ-AGT-009, REQ-ADM-001): a member or staff ends one grant, with its audit row in the same transaction.
// T-2172 (REQ-AGT-001, REQ-AGT-006): whatever ends a grant declines its pending proposals in the same transaction (`endGrants`).
import { DomainError, isUuidShape } from '@zuz/domain';
import type { AuditService } from '../audit/service.ts';
import type { Database, SqlClient } from '../db.ts';
import { requirePrincipal, route, type Handler } from '../http.ts';

/** True while the grant's party (`agent.grant` aliased `g`) has no closed account; a party with no account row passes. */
export const GRANT_PARTY_NOT_CLOSED_SQL = `not exists (select 1 from identity.user_account u where u.party_id = g.party_id and u.status = 'closed')`;

/** A proposal's money is under the key `intent:{id}`. */
export const INTENT_KEY_PREFIX = 'intent:';
/** Money started under that key: its transfer `t` is other than one that failed with nothing posted. */
export const MONEY_STARTED_SQL = `(t.state <> 'failed' or exists (select 1 from ledger.journal j where j.transfer_id = t.id))`;

/**
 * The one rule of a decline, for pending proposals whose rows the caller holds locked: one whose money started, or whose card change
 * is being applied, stays pending; one past its deadline expires; the others are rejected, under `by` when the member declines one.
 * A statement of its own after the lock, so it sees every transfer made before the lock, and none is made while the lock is held.
 */
export async function closeIntents(tx: Pick<SqlClient, 'query'>, ids: readonly string[], now: Date, by: string | null = null): Promise<('rejected' | 'expired')[]> {
  const r = await tx.query<{ status: 'rejected' | 'expired' }>(
    `update agent.pending_intent i
        set status = case when i.expires_at <= $2 then 'expired' else 'rejected' end, decided_at = $2, decided_by = case when i.expires_at <= $2 then null else $3::uuid end
      where i.id = any($1::uuid[]) and i.status = 'pending' and (i.applying_until is null or i.applying_until <= $2)
        and not exists (select 1 from ops.transfer t where t.idempotency_key = $4 || i.id::text and ${MONEY_STARTED_SQL})
      returning i.status`,
    [ids, now, by, INTENT_KEY_PREFIX],
  );
  return r.rows.map((x) => x.status);
}

/** Which grants to end. */
export type GrantMatch = { id: string; partyId?: string } | { partyId: string } | { clientId: string };
const MATCH_COLUMN = { id: 'id', partyId: 'party_id', clientId: 'client_id' } as const;

export interface EndedGrants {
  /** Those that were active; an already revoked one keeps its `revoked_at`. */
  grants: { id: string; party_id: string; client_id: string }[];
  /** Their proposals that were rejected. */
  declined: number;
}

/**
 * Revokes the active grants that match and closes their pending proposals by `closeIntents`, inside the caller's transaction. Lock
 * order: the grants, then their proposals in id order. A card purchase names no grant row, so none is touched.
 */
export async function endGrants(tx: Pick<SqlClient, 'query'>, match: GrantMatch, now: Date): Promise<EndedGrants> {
  const by = Object.entries(match) as [keyof typeof MATCH_COLUMN, string][];
  const ended = await tx.query<EndedGrants['grants'][number]>(
    `update agent.grant set status = 'revoked', revoked_at = $1 where ${by.map(([k], n) => `${MATCH_COLUMN[k]} = $${n + 2}`).join(' and ')} and status = 'active' returning id, party_id, client_id`,
    [now, ...by.map(([, v]) => v)],
  );
  const held = await tx.query<{ id: string }>(`select id from agent.pending_intent where grant_id = any($1::uuid[]) and status = 'pending' order by id for update`, [ended.rows.map((g) => g.id)]);
  const closed = await closeIntents(tx, held.rows.map((i) => i.id), now);
  return { grants: ended.rows, declined: closed.filter((s) => s === 'rejected').length };
}

/** Ends every active grant of the party and answers how many; on a `Database` it is one transaction of its own, else the caller's. */
export async function endGrantsFor(db: Pick<SqlClient, 'query'>, partyId: string, now: Date): Promise<number> {
  const run = async (tx: Pick<SqlClient, 'query'>) => (await endGrants(tx, { partyId }, now)).grants.length;
  return 'transaction' in db ? (db as Database).transaction(run) : run(db);
}

export interface GrantRevocation {
  grantId: string;
  /** The member whose grant it is. */
  partyId: string;
  by: { partyId: string; role: string };
  reason: string;
}

/**
 * Ends the party's active grant and writes `agent.grant.revoke` in one transaction; lock order: the grant, its proposals, then the audit chain.
 * The row's ids are the stored ones, and it names the client by id only. False, and nothing written, when no active grant of that
 * party has that id.
 */
export async function revokeGrant(db: Database, audit: AuditService, r: GrantRevocation, now: Date): Promise<boolean> {
  if (!isUuidShape(r.grantId) || !isUuidShape(r.partyId)) return false;
  return db.transaction(async (tx) => {
    const { grants: [g], declined } = await endGrants(tx, { id: r.grantId, partyId: r.partyId }, now);
    if (!g) return false;
    await audit.record(
      { actorId: r.by.partyId, actorRole: r.by.role, action: 'agent.grant.revoke', subject: g.party_id, reason: r.reason, payload: { grantId: g.id, clientId: g.client_id, proposalsDeclined: declined } },
      now,
      { query: tx.query.bind(tx), transaction: async (fn) => fn(tx) },
    );
    return true;
  });
}

/** The member ends one of their own assistants: no step-up and no flag, so it works whenever the member asks. */
export function memberGrantHandlers(db: Database, audit: AuditService): Record<'revokeAgentGrant', Handler> {
  return {
    revokeAgentGrant: route(async (req) => {
      const { partyId } = requirePrincipal(req);
      const ended = await revokeGrant(db, audit, { grantId: req.params['id'] ?? '', partyId, by: { partyId, role: 'member' }, reason: 'member revoked the assistant' }, req.now);
      if (!ended) throw new DomainError('NOT_FOUND', 'Grant not found');
      return { status: 204 };
    }),
  };
}
