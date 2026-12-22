// /admin risk level operations (T-1912, REQ-ADM-007): the wire form of `RiskTierChange` (p2p/risk-tier-change.ts). The role is
// asked for before anything else is read, because the read and a refused raise carry the codes of the compliance alerts.
// Writes are compliance only and act as that role whatever else the person holds; `STAFF_STEP_UP_OPS` asks for the step-up.
import { DomainError, toWire } from '@zuz/domain';
import type { Approver } from '../approvals/service.ts';
import { isWellFormed } from '../institutions/staff-idp-link.ts';
import { created, ok, requireIdempotencyKey, route, type Handler, type HttpRequest } from '../http.ts';
import type { RiskTierChange, RiskTierView } from '../p2p/risk-tier-change.ts';
import { BAD_CHARS } from './qualification.ts';
import { requireStaff } from './staff-token.ts';

/** The roles that read the compliance alerts, and so the risk level and the reasons of its changes. */
export const RISK_TIER_READ_ROLES = ['finance', 'compliance', 'admin'] as const;

const actor = (req: HttpRequest): Approver => ({ partyId: requireStaff(req, 'compliance').partyId, role: 'compliance' });

/** A reason is plain text: line breaks and tabs pass; other control, format and separator characters and lone surrogates do not. Length and blankness are the service's rule. */
const plain = (v: unknown): unknown => {
  if (typeof v === 'string' && (BAD_CHARS.test(v.replace(/[\t\n\r]/g, '')) || !isWellFormed(v))) throw new DomainError('VALIDATION_FAILED', 'reason must be plain text');
  return v;
};

const viewBody = (v: RiskTierView) => ({
  ...v,
  limits: Object.fromEntries(Object.entries(v.limits).map(([tier, l]) => [tier, { ILS: toWire(l.ILS), USD: toWire(l.USD) }])),
});

type Op = 'getAdminRiskTier' | 'proposeAdminRiskTier' | 'approveAdminRiskTier' | 'rejectAdminRiskTier' | 'listAdminRiskTierProposals';

export function riskTierHandlers(tiers: RiskTierChange): Record<Op, Handler> {
  return {
    getAdminRiskTier: route(async (req) => {
      requireStaff(req, ...RISK_TIER_READ_ROLES);
      return ok(viewBody(await tiers.view(req.params['id'] ?? '', req.now)));
    }),
    proposeAdminRiskTier: route(async (req) => {
      const by = actor(req);
      await tiers.requireOn();
      const b = (req.body ?? {}) as { tier?: unknown; reason?: unknown };
      return created(await tiers.propose(req.params['id'] ?? '', b.tier, plain(b.reason), by, req.now, requireIdempotencyKey(req)));
    }),
    approveAdminRiskTier: route(async (req) => ok(await tiers.approve(req.params['id'] ?? '', actor(req), req.now))),
    rejectAdminRiskTier: route(async (req) => {
      const by = actor(req);
      await tiers.requireOn();
      const b = (req.body ?? {}) as { reason?: unknown };
      return ok(await tiers.reject(req.params['id'] ?? '', plain(b.reason), by, req.now));
    }),
    listAdminRiskTierProposals: route(async (req) => {
      requireStaff(req, ...RISK_TIER_READ_ROLES);
      return ok({ items: await tiers.list(req.now) });
    }),
  };
}
