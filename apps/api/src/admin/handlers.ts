// /admin/* handlers (T-0906, T-0907, T-0908, ADR-013): flags with the two-person flip, provider
// bindings, audit, customer search and the Customer 360 read model, complaints and alerts.
// Every handler needs a staff principal; the services do the real work and the auditing.
import { PORTS, type Market, type ProviderRegistry } from '@zuz/ports';
import { DomainError } from '@zuz/domain';
import type { ApprovalRequest, ApprovalService } from '../approvals/service.ts';
import type { AuditService } from '../audit/service.ts';
import type { FlagService } from '../flags/service.ts';
import { ok, requireIdempotencyKey, route, type Handler } from '../http.ts';
import type { AlertService, Disposition } from './alerts.ts';
import type { ComplaintChannel, ComplaintService } from './complaints.ts';
import type { CustomerReadModel } from './customers.ts';
import { RISK_TIER_READ_ROLES } from './risk-tier-handlers.ts';
import { requireStaff, staffActor } from './staff-token.ts';

export interface AdminDeps {
  flags: FlagService;
  approvals: ApprovalService;
  audit: AuditService;
  registry: ProviderRegistry;
  market: Market;
  customers: CustomerReadModel;
  complaints: ComplaintService;
  alerts: AlertService;
}

// The roles each area asks for (T-1623, ADR-020 section 1); `admin` is listed because it is no longer implied (T-1494). The console's navigation is a convenience, this is the gate.
const COMPLAINT_ROLES = ['support', 'ops', 'finance', 'compliance', 'admin'] as const;
const ALERT_ROLES = ['finance', 'compliance', 'admin'] as const;
const CUSTOMER_ROLES = ['support', 'ops', 'finance', 'compliance', 'admin'] as const;
const AUDIT_ROLES = ['admin', 'compliance'] as const;

/** Staff identity for the complaint and alert services: the staff id for stamps and the audit chain, and the principal's live role (first of admin, finance, compliance, ops, support; T-1494) for the audit's actor role. */
const staffSubject = (p: ReturnType<typeof requireStaff>) => ({ subject: p.subject ?? p.partyId, partyId: p.partyId, role: staffActor(p).role });

export const approvalBody = (a: ApprovalRequest) => ({ id: a.id, kind: a.kind, subject: a.subject, status: a.status, approvals: a.approvals, requestedBy: a.requestedBy, expiresAt: new Date(a.expiresAt).toISOString(), payload: a.payload });

export function adminHandlers(d: AdminDeps): Record<string, Handler> {
  return {
    listAdminFlags: route(async (req) => {
      requireStaff(req);
      const [items, signoffs] = await Promise.all([d.flags.list(), d.flags.signoffs()]);
      const pending = await Promise.all(items.map(async (f) => {
        const open = await d.flags.pendingFlip(f.key, !f.value, req.now);
        return open ? approvalBody(open) : undefined;
      }));
      return ok({ items: items.map((f, i) => ({ ...f, signoffs: signoffs.get(f.key) ?? [], ...(pending[i] ? { pendingFlip: pending[i] } : {}) })) });
    }),

    proposeFlagFlip: route(async (req) => {
      const p = requireStaff(req, 'admin');
      const b = req.body as { to?: unknown; reason?: unknown; incident?: unknown };
      if (typeof b.to !== 'boolean') throw new DomainError('VALIDATION_FAILED', 'to must be a boolean');
      const reason = typeof b.reason === 'string' ? b.reason.trim().slice(0, 500) : '';
      if (!reason) throw new DomainError('VALIDATION_FAILED', 'A reason is required');
      const r = await d.flags.propose(req.params['key'] ?? '', b.to, staffActor(p), reason, req.now, b.incident);
      return { status: 201, body: approvalBody(r) };
    }),

    approveFlagFlip: route(async (req) => {
      const p = requireStaff(req, 'admin');
      const r = await d.flags.approve(req.params['id'] ?? '', staffActor(p), req.now);
      return ok(approvalBody(r));
    }),

    signFlagGate: route(async (req) => {
      const p = requireStaff(req, 'admin');
      const b = (req.body ?? {}) as { gate?: unknown; outcome?: unknown; note?: unknown };
      return { status: 201, body: await d.flags.signGate(req.params['key'] ?? '', b, staffActor(p), requireIdempotencyKey(req), req.now) };
    }),

    listAdminBindings: route(async (req) => {
      requireStaff(req);
      return ok({
        items: PORTS.map((port) => {
          const b = d.registry.bindingFor(port.capability, d.market);
          return { capability: port.capability, port: port.port, direction: port.direction, vendors: port.vendors, flags: port.flags, market: d.market, ...(b ? { provider: b.provider, mode: b.mode } : {}) };
        }),
      });
    }),

    listAdminAudit: route(async (req) => {
      requireStaff(req, ...AUDIT_ROLES);
      const subject = (req.query['subject'] ?? '').trim();
      if (!subject) throw new DomainError('VALIDATION_FAILED', 'subject is required');
      const limit = Math.min(200, Math.max(1, Number(req.query['limit'] ?? 50) || 50));
      const items = await d.audit.list(subject, limit);
      return ok({ items: items.map((e) => ({ seq: e.seq, id: e.id, at: e.at, actorId: e.actorId, actorRole: e.actorRole, action: e.action, subject: e.subject, reason: e.reason, payload: e.payload, hash: e.hash, prevHash: e.prevHash })) });
    }),

    verifyAdminAudit: route(async (req) => {
      requireStaff(req, ...AUDIT_ROLES);
      return ok(await d.audit.verify());
    }),

    listAdminCustomers: route(async (req) => {
      requireStaff(req, ...CUSTOMER_ROLES);
      const q = (req.query['q'] ?? '').trim();
      if (!q || q.length > 200) throw new DomainError('VALIDATION_FAILED', 'q must be 1 to 200 characters');
      return ok({ items: await d.customers.search(q) });
    }),

    getAdminCustomer: route(async (req) => {
      const p = requireStaff(req, ...CUSTOMER_ROLES);
      const riskReasons = RISK_TIER_READ_ROLES.some((r) => p.roles.includes(r));
      const c = await d.customers.get(req.params['id'] ?? '', { riskReasons });
      if (!c) throw new DomainError('NOT_FOUND', 'Customer not found');
      return ok(c);
    }),

    listAdminComplaints: route(async (req) => {
      requireStaff(req, ...COMPLAINT_ROLES);
      return ok({ items: await d.complaints.list() });
    }),

    openAdminComplaint: route(async (req) => {
      const p = requireStaff(req, ...COMPLAINT_ROLES);
      const b = req.body as { partyId?: unknown; channel?: unknown; category?: unknown; summary?: unknown; escalatedToBank?: unknown; openedAt?: unknown };
      if (typeof b.partyId !== 'string' || typeof b.channel !== 'string' || typeof b.category !== 'string' || typeof b.summary !== 'string') throw new DomainError('VALIDATION_FAILED', 'partyId, channel, category and summary are required');
      if (b.escalatedToBank !== undefined && typeof b.escalatedToBank !== 'boolean') throw new DomainError('VALIDATION_FAILED', 'escalatedToBank must be a boolean');
      const openedAt = b.openedAt === undefined ? undefined : new Date(String(b.openedAt));
      if (openedAt && Number.isNaN(openedAt.getTime())) throw new DomainError('VALIDATION_FAILED', 'openedAt must be a date-time');
      const c = await d.complaints.open({ partyId: b.partyId, channel: b.channel as ComplaintChannel, category: b.category, summary: b.summary, ...(b.escalatedToBank !== undefined ? { escalatedToBank: b.escalatedToBank } : {}), ...(openedAt ? { openedAt } : {}) }, staffSubject(p), req.now);
      return { status: 201, body: c };
    }),

    acknowledgeAdminComplaint: route(async (req) => {
      const p = requireStaff(req, ...COMPLAINT_ROLES);
      return ok(await d.complaints.acknowledge(req.params['id'] ?? '', staffSubject(p), req.now));
    }),

    resolveAdminComplaint: route(async (req) => {
      const p = requireStaff(req, ...COMPLAINT_ROLES);
      return ok(await d.complaints.resolve(req.params['id'] ?? '', staffSubject(p), req.now));
    }),

    listAdminAlerts: route(async (req) => {
      requireStaff(req, ...ALERT_ROLES);
      return ok({ items: await d.alerts.list() });
    }),

    decideAdminAlert: route(async (req) => {
      const p = requireStaff(req, ...ALERT_ROLES);
      const b = req.body as { decision?: unknown; note?: unknown };
      if (typeof b.decision !== 'string' || typeof b.note !== 'string') throw new DomainError('VALIDATION_FAILED', 'decision and note are required');
      return ok(await d.alerts.decide(req.params['id'] ?? '', b.decision as Disposition, b.note, staffSubject(p), req.now));
    }),
  };
}
