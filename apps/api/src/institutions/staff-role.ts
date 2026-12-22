// T-1898 (REQ-INS-020): what a person may do at an institution is their active org.staff row, read at the time of the request. The token's
// roles say only that the person signed in to an institution. `institutionStaff` is the one place a route asks for an institution role;
// `staff-role.test.ts` holds that.
import { DomainError } from '@zuz/domain';
import type { SqlClient } from '../db.ts';
import { requireRole, type HttpRequest, type Principal } from '../http.ts';

export type StaffRole = 'staff' | 'finance' | 'admin';

/** A party's active staff row. With `tx`, the row is read in that transaction and stays as read until it ends. */
export type StaffOf = (partyId: string, tx?: SqlClient) => Promise<{ institutionId: string; role: StaffRole } | undefined>;

/** The answer to a person whose row does not allow the action: the one a token without the role gets. */
function requireRow(role: StaffRole, allowed: readonly StaffRole[]): void {
  if (!allowed.includes(role)) throw new DomainError('FORBIDDEN', `Needs one of: ${allowed.map((r) => `org_${r}`).join(', ')}`);
}

/**
 * The caller and their staff row, read now. With `allowed`, a row with another role is refused here, ahead of everything else the route
 * checks. No row at all is returned as `staff: undefined`: each route has its own answer to that.
 */
export async function institutionStaff(req: HttpRequest, staffOf: StaffOf, allowed?: readonly StaffRole[]): Promise<{ principal: Principal; staff: Awaited<ReturnType<StaffOf>> }> {
  const principal = requireRole(req, 'org_staff', 'org_admin', 'org_finance');
  const staff = await staffOf(principal.partyId);
  if (staff && allowed) requireRow(staff.role, allowed);
  return { principal, staff };
}

/** The row again, for a write that moves or orders money: in the writing transaction (`tx`), or directly before the write. */
export async function staffStill(staffOf: StaffOf, partyId: string, institutionId: string, allowed: readonly StaffRole[], gone: () => DomainError, tx?: SqlClient): Promise<void> {
  const staff = await staffOf(partyId, tx);
  if (!staff || staff.institutionId !== institutionId) throw gone();
  requireRow(staff.role, allowed);
}
