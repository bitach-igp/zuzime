// T-1865 (REQ-AGT-008, REQ-AGT-011): a closed account ends its assistants, and so does a recovery (T-1991), inside its own transaction.
import type { SqlClient } from '../db.ts';

/** True while the grant's party (`agent.grant` aliased `g`) has no closed account; a party with no account row passes. */
export const GRANT_PARTY_NOT_CLOSED_SQL = `not exists (select 1 from identity.user_account u where u.party_id = g.party_id and u.status = 'closed')`;

/** Revokes every active grant of the party, in one statement, and answers how many changed; an already revoked grant keeps its `revoked_at`. */
export async function endGrantsFor(db: Pick<SqlClient, 'query'>, partyId: string, now: Date): Promise<number> {
  const r = await db.query(`update agent.grant set status = 'revoked', revoked_at = $2 where party_id = $1 and status = 'active' returning id`, [partyId, now]);
  return r.rows.length;
}
