// T-0066: money-moving routes refuse a member who has not accepted a required legal document, behind `legal.consentRequired`.
// The gate wraps the handler, so it runs before the handler's own checks: CONSENT_REQUIRED answers before STEP_UP_REQUIRED
// and FEATURE_OFF (no point asking for a step-up the member then cannot use). Cancels, rejects and closeAccount are left
// out on purpose: a member must always be able to stop a movement or leave.
//
// Institution money routes (runAllowance, createInstitutionPayout, approvePayout, createInstitutionUsFunding,
// createInstitutionAchPull, collectFeeBatchInUs) are ungated on purpose: they act for the institution, not the member's own money.
//
// Replays: a replay of an already-completed idempotent call is also refused once a new material version is pending. That is
// acceptable: the member accepts and retries, and the original effect already happened. Replays are not exempted.
import { DomainError } from '@zuz/domain';
import type { FeatureFlags } from '../billing/capabilities.ts';
import { route, type Handler } from '../http.ts';
import type { DocumentVersion } from './service.ts';

export const CONSENT_GATED_OPERATIONS: readonly string[] = [
  'createLoad',
  'createTransfer',
  'createPerDiemSend',
  'setAutoReload',
  'createRequestLink',
  'claimRequestLink',
  'createRecipientInvite',
  'claimRecipientInvite',
  'convert',
  'orderPhysicalCard',
  'replaceVirtualCard',
  'createPayout',
  'approveIntent',
  'createMembership',
  'createAddonOrder',
  'payPaymentRequest',
  'payFeeItem',
];

export interface ConsentGate {
  flags: FeatureFlags;
  pending: (partyId: string, at: Date) => Promise<(DocumentVersion & { reason: 'first' | 'material_change' })[]>;
}

/** Wraps each listed handler that exists in `handlers`, in place. Staff, webhook and other calls with no member principal pass through. */
export function withConsentGate(handlers: Partial<Record<string, Handler>>, operationIds: readonly string[], gate: ConsentGate): void {
  for (const id of operationIds) {
    const inner = handlers[id];
    if (!inner) continue;
    handlers[id] = route(async (req) => {
      const p = req.principal;
      if (p && p.kind !== 'staff' && (await gate.flags.isOn('legal.consentRequired', { partyId: p.partyId }))) {
        const pending = await gate.pending(p.partyId, req.now);
        if (pending.length > 0) {
          // Title and reason only: the document text is fetched from GET /legal/documents.
          const documents = pending.map((d) => ({ docKey: d.docKey, version: d.version, title: d.title, reason: d.reason }));
          throw new DomainError('CONSENT_REQUIRED', 'Accept the current legal documents to continue', { documents });
        }
      }
      return inner(req);
    });
  }
}
