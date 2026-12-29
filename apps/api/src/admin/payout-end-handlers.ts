// The admin API of the hand-made end of a held payout (T-2164, REQ-PO-002, REQ-ADM-002, REQ-ADM-005): the list for admin, finance and ops, and
// the proposal and two decisions for finance. The rules are `PayoutEnds`'; the staff step-up is asked by `STAFF_STEP_UP_OPS`. None reads the
// payout flag, so a payout made before it went off is listed and ended.
import { DomainError } from '@zuz/domain';
import { created, ok, requireIdempotencyKey, route, type Handler, type HttpRequest } from '../http.ts';
import type { FinanceActor } from './closure-refunds.ts';
import type { PayoutEnds } from './payout-end.ts';
import { requireStaff } from './staff-token.ts';

const PAGE = 50;
const PAGE_MAX = 100;

const financeActor = (req: HttpRequest): FinanceActor => {
  const p = requireStaff(req, 'finance');
  return { partyId: p.partyId, role: 'finance', subject: p.subject ?? p.partyId };
};

/** A decision's body with its own fields alone; the refusal quotes nothing that was sent. */
function decision(body: unknown, fields: readonly string[]): Record<string, unknown> {
  const b = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
  if (Object.keys(b).some((k) => !fields.includes(k))) throw new DomainError('VALIDATION_FAILED', `This decision takes ${fields.join(' and ')} alone`);
  return b;
}

/** /admin/payouts/held and /admin/payouts/{id}/end-proposals. */
export function adminPayoutEndHandlers(ends: PayoutEnds): Record<string, Handler> {
  return {
    listAdminHeldPayouts: route(async (req) => {
      requireStaff(req, 'admin', 'finance', 'ops');
      const limit = Math.min(PAGE_MAX, Math.max(1, Math.trunc(Number(req.query['limit'] ?? PAGE)) || PAGE));
      return ok(await ends.held(req.query['cursor'], limit, req.now));
    }),
    proposeAdminPayoutEnd: route(async (req) => {
      const by = financeActor(req);
      const key = requireIdempotencyKey(req);
      return created(await ends.propose(req.params['id'] ?? '', req.body, key, by, req.now));
    }),
    approveAdminPayoutEnd: route(async (req) => {
      const by = financeActor(req);
      requireIdempotencyKey(req);
      const { proposalId } = decision(req.body, ['proposalId']);
      return ok(await ends.approve(req.params['id'] ?? '', proposalId, by, req.now));
    }),
    rejectAdminPayoutEnd: route(async (req) => {
      const by = financeActor(req);
      requireIdempotencyKey(req);
      const { proposalId, reason } = decision(req.body, ['proposalId', 'reason']);
      return ok(await ends.reject(req.params['id'] ?? '', proposalId, reason, by, req.now));
    }),
  };
}
