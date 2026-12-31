// Step-up on sensitive admin operations (T-1495, ADR-020 section 4, REQ-AUTH-006, REQ-AUTH-009): every approve and reject, every
// two-person proposal, every team write, the evidence download and the webhook replay need a staff step-up younger than 5 minutes,
// minted for THIS staff session (`staff:<sid>`, T-1509) and sent as `X-Step-Up`. The list is by operationId; a test computes it from
// `routes.ts` too, so a new admin approve route cannot slip past it.
import { DomainError } from '@zuz/domain';
import { route, type Handler, type HttpRequest } from '../http.ts';
import { staffStepUpKey, type StaffStepUpService } from './staff-step-up.ts';

export const STAFF_STEP_UP_OPS: readonly string[] = [
  // Every /admin/**/approve and /admin/**/reject.
  'approveAdminTeamChange',
  'rejectAdminTeamChange',
  'approveFlagFlip',
  'approveAdminDeposit',
  'rejectAdminDeposit',
  'approveAdminStaffGrant',
  'approveAdminCreditLimit',
  'approveAdminKybDecision',
  'approveAdminPayoutAccount',
  'approveAdminFxRate',
  'rejectAdminFxRate',
  'approveAdminLedgerCorrection',
  'rejectAdminLedgerCorrection',
  'approveAdminFxConversionEnd',
  'rejectAdminFxConversionEnd',
  'approveAdminPriceRule',
  'rejectAdminPriceRule',
  'approveAdminPlanVersion',
  'rejectAdminPlanVersion',
  'approveAdminLegalDocument',
  'approveAdminRiskTier',
  'rejectAdminRiskTier',
  'approveAdminAddonResolution',
  'rejectAdminAddonResolution',
  'approveAdminClosureRefundResolution',
  'rejectAdminClosureRefundResolution',
  'approveAdminPayoutEnd',
  'rejectAdminPayoutEnd',
  'approveAdminTopUpEnd',
  'rejectAdminTopUpEnd',
  // The two-person proposals and the decisions on them.
  'proposeFlagFlip',
  // A sign-off of a flag's switch-on checklist (T-2294).
  'signFlagGate',
  'proposeAdminFxRate',
  'proposeAdminLedgerCorrection',
  'proposeAdminFxConversionEnd',
  'proposeAdminPriceRule',
  'proposeAdminPlanVersion',
  'proposeAdminLegalDocument',
  'recordAdminInstitutionDeposit',
  'assignAdminInstitutionStaff',
  'removeAdminInstitutionStaff',
  // Ends a staff member's IdP link and sessions (T-1816).
  'unlinkAdminInstitutionStaffSso',
  'proposeAdminCreditLimit',
  'proposeAdminRiskTier',
  'proposeAdminAddonResolution',
  'proposeAdminClosureRefundResolution',
  'proposeAdminPayoutEnd',
  'proposeAdminTopUpEnd',
  'decideAdminKyb',
  'recordAdminPayoutAccount',
  'decideAdminQualification',
  // The one read that opens a member's document, and the one replay of a stored message.
  'getAdminQualificationEvidence',
  'replayAdminWebhookDelivery',
  // Block ends every member's grant to an assistant client; unblock lets it register again (T-1873).
  'blockAdminAssistantClient',
  'unblockAdminAssistantClient',
  // Ends one member's assistant grant (T-1874).
  'revokeAdminAgentGrant',
  // Releases a claimed mobile (T-2052).
  'releaseAdminMobile',
  // Every /admin/team write (T-1488). /admin/bindings has no write.
  'proposeAdminStaffInvite',
  'proposeAdminStaffRoles',
  'proposeAdminStaffRemoval',
  'proposeAdminStaffReenrolment',
  'proposeAdminStaffReinstatement',
  'suspendAdminStaff',
  // "My passkeys" (T-1501, ADR-020 section 5): adding or removing one's own passkey. Under /admin/auth/ but not a ceremony route: it is an ordinary staff call.
  'addStaffPasskey',
  'removeStaffPasskey',
];

/** One body for a missing, stale, forged or other-session token: the answer says nothing about which. */
const stepUpRequired = (): DomainError => new DomainError('STEP_UP_REQUIRED', 'Confirm with your passkey to continue', { stepUpPath: '/admin/auth/step-up' });

/**
 * Throws STEP_UP_REQUIRED (401) unless the staff principal's session holds a fresh step-up equal to `X-Step-Up`. A call that is not a
 * staff call (a member, an agent) passes through: the handler's own staff check refuses it, and it is never told to step up. A staff
 * principal with no session id cannot hold a step-up at all and is refused as unauthenticated.
 */
export async function requireStaffStepUp(stepUp: Pick<StaffStepUpService, 'isFresh'>, req: HttpRequest): Promise<void> {
  const p = req.principal;
  if (p?.kind !== 'staff') return;
  if (!p.sid || !p.subject) throw new DomainError('UNAUTHENTICATED', 'Staff session required');
  if (!(await stepUp.isFresh({ staffId: p.subject, key: staffStepUpKey(p.sid) }, req.headers['x-step-up'], req.now))) throw stepUpRequired();
}

/** Wraps each listed handler that exists in `handlers`, in place: the guard runs after authentication and before the handler's own work. */
export function withStaffStepUp(handlers: Partial<Record<string, Handler>>, operationIds: readonly string[], stepUp: Pick<StaffStepUpService, 'isFresh'>): void {
  for (const id of operationIds) {
    const inner = handlers[id];
    if (!inner) continue;
    handlers[id] = route(async (req) => {
      await requireStaffStepUp(stepUp, req);
      return inner(req);
    });
  }
}
