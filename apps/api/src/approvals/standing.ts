// T-2124 (REQ-ADM-002, REQ-INS-004, REQ-INS-020): an approval counts only while its approver holds the role it was given in. Read on the
// decision's transaction, with a share lock on the role rows, so a change of a role and the decision it bears on take turns.
import { isUuidShape } from '@zuz/domain';
import { STAFF_FLOOR_LOCK } from '../admin/team.ts';
import type { SqlClient } from '../db.ts';
import { SYSTEM_OWNER } from '../ledger/accounts.ts';
import type { ApprovalKind, Approver } from './service.ts';

/** Of `approvals` on this request, those that stand: whose approver has the role now. */
export type Standing = (tx: SqlClient, request: { kind: ApprovalKind; scope: string; payload: Record<string, unknown> }, approvals: readonly Approver[]) => Promise<Approver[]>;

export const roleStanding: Standing = async (tx, request, approvals) => {
  // A staff change is applied under the floor lock, which comes before any account or role row (the lock order of admin/team.ts).
  if (request.kind === 'zuz_staff_change') await tx.query(STAFF_FLOOR_LOCK);
  // The system's own approvals and a member's own payout count as they are.
  const asGiven = (a: Approver): boolean => a.partyId === SYSTEM_OWNER || (request.kind === 'payout' && a.role === 'member');
  // Institution staff approve their institution's money and, as its admin, its staff grants; everything else is Zuz staff's.
  const atInstitution = (a: Approver): boolean => request.kind === 'payout' || request.kind === 'allowance_run' || (request.kind === 'staff_grant' && a.role === 'org_admin');
  const asked = approvals.filter((a) => !asGiven(a) && isUuidShape(a.partyId));
  const institutionIds = asked.filter(atInstitution).map((a) => a.partyId);
  const zuzIds = asked.filter((a) => !atInstitution(a)).map((a) => a.partyId);

  const institutionHolders = new Set<string>();
  // The `org.staff` role that may approve the kind: an admin a staff grant, finance the institution's money.
  const [institution, rowRole] = request.kind === 'staff_grant' ? [String(request.payload['institutionId']), 'admin'] : [request.scope, 'finance'];
  const readHolders = async (ids: readonly string[]): Promise<void> => {
    const r = await tx.query<{ id: string }>(
      `select party_id::text as id from org.staff where party_id = any($1::uuid[]) and institution_id::text = lower($2) and active and role = $3
        order by party_id for share`,
      [ids, institution, rowRole],
    );
    for (const x of r.rows) institutionHolders.add(x.id);
  };
  if (request.kind === 'staff_grant') {
    // The person of the grant is written after this, and may be another grant's approver. So their row is locked with the approvers',
    // one row at a time in ascending id: the order every decision takes `org.staff` rows in.
    const person = String(request.payload['partyId']).toLowerCase();
    const approvers = new Set(institutionIds.map((id) => id.toLowerCase()));
    for (const id of [...new Set([...approvers, person])].filter(isUuidShape).sort()) {
      if (id === person) await tx.query('select 1 from org.staff where party_id = $1 for update', [id]);
      if (approvers.has(id)) await readHolders([id]);
    }
  } else if (institutionIds.length > 0) {
    await readHolders(institutionIds);
  }
  const zuzHolders = new Set<string>();
  if (zuzIds.length > 0) {
    // Account rows before role rows, by ascending id: a suspension and a role change both wait for this decision.
    const r = await tx.query<{ id: string; role: string }>(
      `select a.id::text as id, r.role from identity.staff_account a join identity.staff_role r on r.staff_id = a.id
        where a.id = any($1::uuid[]) and a.status = 'active' and r.revoked_at is null order by a.id, r.role for share of a, r`,
      [zuzIds],
    );
    for (const x of r.rows) zuzHolders.add(`${x.id} ${x.role}`);
  }
  return approvals.filter((a) => asGiven(a) || (atInstitution(a) ? institutionHolders.has(a.partyId.toLowerCase()) : zuzHolders.has(`${a.partyId.toLowerCase()} ${a.role}`)));
};
