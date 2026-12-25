// Who may load whose purse (T-0501, T-1349), in one place for the load and for the quote shown before it (T-2059).
import { DomainError } from '@zuz/domain';
import type { MembershipService } from '../billing/memberships.ts';

/** The one answer to a payer who does not fund the member, or for a closed party, so a refusal says nothing about the member's account. */
export const CANNOT_LOAD = 'You can load your own purse or one you fund';

/** The payer loads their own purse, or the one of a member they fund on an active membership. */
export async function assertMayLoad(memberships: MembershipService, payerPartyId: string, memberPartyId: string): Promise<void> {
  if (memberPartyId === payerPartyId) return;
  const m = await memberships.forMember(memberPartyId);
  if (!m || m.funderPartyId !== payerPartyId || m.status !== 'active') throw new DomainError('FORBIDDEN', CANNOT_LOAD);
}
