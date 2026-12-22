// POST /per-diem/{id}/recipients/resolve (T-1732, REQ-PAY-001): who the caller's per-diem can pay, by phone or member id, behind `p2p.enabled`,
// `wallet.perDiem` and a `member-account` binding, checked before anything is read. Read only: no Idempotency-Key, no step-up, no bank call.
// The order: the sender's own enrolment; then `RecipientLookup.resolve`, the SAME instance `POST /p2p/recipients/resolve` uses, so a phone is
// read one way and the lookups a minute are one count; then `recipientEnrolment`, the send's own rule. The answer is the id and the name they
// set: no `canReceive`, because who cannot receive is a 404.
import { DomainError } from '@zuz/domain';
import { isMemberAccountPort } from '@zuz/ports';
import type { FeatureFlags } from '../billing/capabilities.ts';
import { ok, requirePrincipal, route, type Handler } from '../http.ts';
import { P2P_FLAG } from '../p2p/handlers.ts';
import type { RecipientLookup } from '../p2p/recipients.ts';
import { PER_DIEM_FLAG } from './member-accounts.ts';
import type { PerDiemRecipients } from './per-diem-recipient.ts';

export interface PerDiemRecipientHandlerDeps {
  flags: FeatureFlags;
  /** The `member-account` binding, checked with `isMemberAccountPort`; it is never called here. */
  port: unknown;
  recipients: Pick<PerDiemRecipients, 'senderEnrolment' | 'recipientEnrolment'>;
  lookup: Pick<RecipientLookup, 'resolve'>;
}

export function perDiemRecipientHandlers(d: PerDiemRecipientHandlerDeps): Record<'resolvePerDiemRecipient', Handler> {
  return {
    resolvePerDiemRecipient: route(async (req) => {
      const p = requirePrincipal(req);
      if (!(await d.flags.isOn(P2P_FLAG)) || !(await d.flags.isOn(PER_DIEM_FLAG)) || !isMemberAccountPort(d.port)) throw new DomainError('FEATURE_OFF', 'Per-diem sends are not enabled');
      const sender = await d.recipients.senderEnrolment(p.partyId, req.params['id'] ?? '');
      const b = (req.body ?? {}) as { phone?: unknown; memberId?: unknown };
      const found = await d.lookup.resolve(p.partyId, { phone: b.phone, memberId: b.memberId }, req.now);
      await d.recipients.recipientEnrolment(sender, found.partyId);
      return ok({ partyId: found.partyId, ...(found.displayName ? { displayName: found.displayName } : {}) });
    }),
  };
}
