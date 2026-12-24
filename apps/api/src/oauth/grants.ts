// T-1865 (REQ-AGT-008, REQ-AGT-011): a closed account ends its assistants, and so does a recovery (T-1991), inside its own transaction.
// T-1874 (REQ-AGT-008, REQ-AGT-009, REQ-ADM-001): a member or staff ends one grant, with its audit row in the same transaction.
import { DomainError, isUuidShape } from '@zuz/domain';
import type { AuditService } from '../audit/service.ts';
import type { Database, SqlClient } from '../db.ts';
import { requirePrincipal, route, type Handler } from '../http.ts';

/** True while the grant's party (`agent.grant` aliased `g`) has no closed account; a party with no account row passes. */
export const GRANT_PARTY_NOT_CLOSED_SQL = `not exists (select 1 from identity.user_account u where u.party_id = g.party_id and u.status = 'closed')`;

/** Revokes every active grant of the party, in one statement, and answers how many changed; an already revoked grant keeps its `revoked_at`. */
export async function endGrantsFor(db: Pick<SqlClient, 'query'>, partyId: string, now: Date): Promise<number> {
  const r = await db.query(`update agent.grant set status = 'revoked', revoked_at = $2 where party_id = $1 and status = 'active' returning id`, [partyId, now]);
  return r.rows.length;
}

export interface GrantRevocation {
  grantId: string;
  /** The member whose grant it is. */
  partyId: string;
  by: { partyId: string; role: string };
  reason: string;
}

/**
 * Ends the party's active grant and writes `agent.grant.revoke` in one transaction; lock order: the grant, then the audit chain.
 * The row's ids are the stored ones, and it names the client by id only. False, and nothing written, when no active grant of that
 * party has that id.
 */
export async function revokeGrant(db: Database, audit: AuditService, r: GrantRevocation, now: Date): Promise<boolean> {
  if (!isUuidShape(r.grantId) || !isUuidShape(r.partyId)) return false;
  return db.transaction(async (tx) => {
    const ended = await tx.query<{ id: string; party_id: string; client_id: string }>(
      `update agent.grant set status = 'revoked', revoked_at = $3 where id = $1 and party_id = $2 and status = 'active' returning id, party_id, client_id`,
      [r.grantId, r.partyId, now],
    );
    const g = ended.rows[0];
    if (!g) return false;
    await audit.record(
      { actorId: r.by.partyId, actorRole: r.by.role, action: 'agent.grant.revoke', subject: g.party_id, reason: r.reason, payload: { grantId: g.id, clientId: g.client_id } },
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
