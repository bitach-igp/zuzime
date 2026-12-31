// T-2322 (REQ-ADM-002): where one Zuz person may approve their own proposal, and which approvals that covers. The one place that says so:
// `ApprovalService.decide` asks it for every kind, and the payout account, which keeps its approvals in rows of its own, asks the same list.
import type { ApprovalKind, Approver } from './service.ts';

/** The deployments (`APP_ENV`) where it is allowed. In every other, `development` and `prod` included, and where none is stated, two people are needed. */
const OWN_APPROVAL_IN: ReadonlySet<string | undefined> = new Set(['local', 'preview', 'test', 'staging']);
export const ownApprovalIn = (appEnv: string | undefined): boolean => OWN_APPROVAL_IN.has(appEnv);

/**
 * Whether a kind is Zuz staff's to decide in the admin console, and so covered. A Zuz staff change (REQ-AUTH-011) and what an institution's or
 * a member's own people approve are not. A new kind has to be placed here to compile.
 */
const STAFF_DECIDES: Record<ApprovalKind, boolean> = {
  flag_flip: true,
  provider_binding: true,
  ledger_correction: true,
  fx_rate: true,
  fx_conversion_end: true,
  staff_grant: true,
  institution_deposit: true,
  credit_limit: true,
  kyb_decision: true,
  price_rule: true,
  plan_version: true,
  legal_publish: true,
  risk_tier_change: true,
  addon_resolution: true,
  closure_refund: true,
  payout_end: true,
  topup_end: true,
  zuz_staff_change: false,
  allowance_run: false,
  payout: false,
};

/** Whether `by` made this request and may also approve it, alone, in this deployment. The role rules of the kind hold as for anyone. */
export function mayApproveOwn(appEnv: string | undefined, request: { kind: ApprovalKind; scope: string; requestedBy: string }, by: Approver): boolean {
  if (!ownApprovalIn(appEnv) || !STAFF_DECIDES[request.kind] || request.requestedBy !== by.partyId) return false;
  // A role in an institution is also granted from its own console, under a scope of its own and by its own admin: two people there.
  return request.kind !== 'staff_grant' || (request.scope === 'platform' && by.role === 'admin');
}

/** The kinds whose proposal is not itself an approval: two other people approve them where two people are needed. */
export const proposalIsNoApproval = (kind: ApprovalKind): boolean => kind === 'ledger_correction' || kind === 'fx_conversion_end';

/**
 * For the audit entry of a completed approval: says so when the person who approved is the one who proposed. `by` is that person, so the
 * caller's own actor only where the entry is written with the decision; an entry a repeat may write asks `ApprovalService.completedBy`.
 */
export const ownApprovalNote = (proposedBy: string, by: { partyId: string | undefined }): { approvedOwnProposal?: true } => (proposedBy === by.partyId ? { approvedOwnProposal: true } : {});
