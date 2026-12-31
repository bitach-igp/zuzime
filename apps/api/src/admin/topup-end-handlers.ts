// The admin API of the hand-made end of a per-diem load (T-2382, REQ-WAL-016, REQ-ADM-005): the list for admin, finance and ops, and the
// proposal and two decisions for finance. The rules are `TopUpEnds`'; the staff step-up is asked by `STAFF_STEP_UP_OPS`. None reads a flag,
// so a load begun before `wallet.perDiemLoads` went off is listed and ended.
import { DomainError } from '@zuz/domain';
import { created, ok, requireIdempotencyKey, route, type Handler, type HttpRequest } from '../http.ts';
import type { TopUpEnds } from '../wallet/per-diem-topup-end.ts';
import type { FinanceActor } from './closure-refunds.ts';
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

/** /admin/loads/topup-ends and /admin/loads/{id}/topup-end-proposals. */
export function adminTopUpEndHandlers(ends: TopUpEnds): Record<string, Handler> {
  return {
    listAdminTopUpEnds: route(async (req) => {
      requireStaff(req, 'admin', 'finance', 'ops');
      const limit = Math.min(PAGE_MAX, Math.max(1, Math.trunc(Number(req.query['limit'] ?? PAGE)) || PAGE));
      return ok(await ends.waiting(req.query['cursor'], limit, req.now));
    }),
    proposeAdminTopUpEnd: route(async (req) => {
      const by = financeActor(req);
      const key = requireIdempotencyKey(req);
      return created(await ends.propose(req.params['id'] ?? '', req.body, key, by, req.now));
    }),
    approveAdminTopUpEnd: route(async (req) => {
      const by = financeActor(req);
      requireIdempotencyKey(req);
      const { proposalId } = decision(req.body, ['proposalId']);
      return ok(await ends.approve(req.params['id'] ?? '', proposalId, by, req.now));
    }),
    rejectAdminTopUpEnd: route(async (req) => {
      const by = financeActor(req);
      requireIdempotencyKey(req);
      const { proposalId, reason } = decision(req.body, ['proposalId', 'reason']);
      return ok(await ends.reject(req.params['id'] ?? '', proposalId, reason, by, req.now));
    }),
  };
}
