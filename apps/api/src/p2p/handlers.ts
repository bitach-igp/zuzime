// /transfers (T-0505, REQ-PAY-001/002/005): the fresh step-up first (REQ-AUTH-006), then the recovery
// hold (a recovered account cannot send for 24 h), then the flag, then the Idempotency-Key that names
// the SendWorkflow. Cancelling (T-0506, REQ-PAY-003) takes back a send still in its new-pair hold. Requests
// and splits (T-0507, REQ-PAY-004) need only the key; paying one is a send and needs the step-up too.
// The preview (T-0518, REQ-PAY-006) moves nothing, so it needs the bearer and the flag only. So does resolving
// who a payment goes to (T-0530): a name and whether they can receive, never more.
import { DomainError, isUuidShape } from '@zuz/domain';
import { assertNotRestricted } from '../auth/recovery.ts';
import { requireStepUp, type StepUpService } from '../auth/step-up.ts';
import type { FeatureFlags } from '../billing/capabilities.ts';
import { created, ok, requireIdempotencyKey, requirePrincipal, route, type Handler } from '../http.ts';
import type { LastRecipientContextReader } from './last-context.ts';
import type { RecipientLookup } from './recipients.ts';
import type { PaymentRequestService } from './requests.ts';
import { RECIPIENT_CONTEXT_FLAG, SEND_WIZARD_FLAG, type P2pSendService, type SendWizardOrganization } from './send.ts';

export const P2P_FLAG = 'p2p.enabled';

export function p2pHandlers(send: P2pSendService, stepUp: StepUpService, flags: FeatureFlags, requests: PaymentRequestService, recipients: RecipientLookup, organizations: readonly SendWizardOrganization[] = [], lastContext?: LastRecipientContextReader): Record<string, Handler> {
  const gate = async () => {
    if (!(await flags.isOn(P2P_FLAG))) throw new DomainError('FEATURE_OFF', 'Member transfers are not enabled');
  };
  return {
    listPaymentRequests: route(async (req) => {
      const p = requirePrincipal(req);
      await gate();
      return ok(await requests.inbox(p.partyId, req.now));
    }),
    createPaymentRequest: route(async (req) => {
      const p = requirePrincipal(req);
      await gate();
      return created(await requests.create(p.partyId, req.body, requireIdempotencyKey(req), req.now));
    }),
    createSplit: route(async (req) => {
      const p = requirePrincipal(req);
      await gate();
      return created(await requests.split(p.partyId, req.body, requireIdempotencyKey(req), req.now));
    }),
    payPaymentRequest: route(async (req) => {
      const p = requirePrincipal(req);
      await requireStepUp(stepUp, req);
      assertNotRestricted(p, 'p2p_send', req.now);
      await gate();
      return ok(await requests.pay(p.partyId, req.params['id'] ?? '', req.now, requireIdempotencyKey(req)));
    }),
    declinePaymentRequest: route(async (req) => {
      const p = requirePrincipal(req);
      await gate();
      requireIdempotencyKey(req);
      return ok(await requests.decline(p.partyId, req.params['id'] ?? '', req.now));
    }),
    cancelPaymentRequest: route(async (req) => {
      const p = requirePrincipal(req);
      await gate();
      requireIdempotencyKey(req);
      return ok(await requests.cancel(p.partyId, req.params['id'] ?? '', req.now));
    }),
    createTransfer: route(async (req) => {
      const p = requirePrincipal(req);
      await requireStepUp(stepUp, req);
      assertNotRestricted(p, 'p2p_send', req.now);
      if (!(await flags.isOn(P2P_FLAG))) throw new DomainError('FEATURE_OFF', 'Member transfers are not enabled');
      const key = requireIdempotencyKey(req);
      return created(await send.send(p.partyId, req.body, key, req.now, { requireContext: true, wizard: true }));
    }),
    previewTransfer: route(async (req) => {
      const p = requirePrincipal(req);
      assertNotRestricted(p, 'p2p_send', req.now);
      await gate();
      return ok(await send.preview(p.partyId, req.body, req.now));
    }),
    resolveRecipient: route(async (req) => {
      const p = requirePrincipal(req);
      await gate();
      const b = (req.body ?? {}) as { phone?: unknown; memberId?: unknown };
      return ok(await recipients.resolve(p.partyId, { phone: b.phone, memberId: b.memberId }, req.now));
    }),
    // T-1184: the organizations the send wizard offers, read from configuration at each call (the same list POST /transfers validates against).
    listSendOrganizations: route(async (req) => {
      const p = requirePrincipal(req);
      await gate();
      if (!(await flags.isOn(SEND_WIZARD_FLAG, { partyId: p.partyId })) || !(await flags.isOn(RECIPIENT_CONTEXT_FLAG, { partyId: p.partyId }))) throw new DomainError('FEATURE_OFF', 'The send wizard is not enabled');
      return ok({ items: organizations.map((o) => ({ id: o.id, name: o.name })) });
    }),
    // T-1391: the caller's own last five wizard values for one recipient, re-checked against today's lists. The caller is the bearer's party,
    // never a request field; the recipient's status and identity are not read, and nothing here logs or echoes a stored value.
    ...(lastContext
      ? {
          getLastRecipientContext: route(async (req) => {
            const p = requirePrincipal(req);
            await gate();
            if (!(await flags.isOn(SEND_WIZARD_FLAG, { partyId: p.partyId })) || !(await flags.isOn(RECIPIENT_CONTEXT_FLAG, { partyId: p.partyId }))) throw new DomainError('FEATURE_OFF', 'The send wizard is not enabled');
            const partyId = req.params['partyId'] ?? '';
            if (!isUuidShape(partyId)) throw new DomainError('VALIDATION_FAILED', 'partyId must be a member id', { field: 'partyId' });
            const context = await lastContext.read(p.partyId, partyId);
            return ok(Object.keys(context).length > 0 ? { context } : {});
          }),
        }
      : {}),
    cancelTransfer: route(async (req) => {
      const p = requirePrincipal(req);
      requireIdempotencyKey(req);
      return ok(await send.cancel(p.partyId, req.params['id'] ?? '', req.now));
    }),
  };
}
