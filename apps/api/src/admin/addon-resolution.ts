// Two finance members settle an eSIM order whose purchase outcome is unknown (T-1840, REQ-MKT-001, REQ-ADM-005): the order is `fulfilling`
// with an open `addon_fulfilment_unknown` case. One proposes what the vendor's own list shows, and a different one approves or rejects. The
// proposal counts as the first of the two approvals; one proposal is open per order, and a decision names the one it was made on.
// Approval moves the order in ONE transaction with the decision, the case and the audit entry: `not_purchased` to `failed`, then refunded under
// the order's own keys (an interrupted refund is finished by a repeated approval or by the fulfilment job); `purchased` to `fulfilled` with the
// vendor's order id linked. The activation data is stored sealed until then: no answer and no audit entry carries the activation code.
// Lock order: the Idempotency-Key, the order's row, the ICCID, the request's row, the case's row, then the audit chain.
import { DomainError, isUuidShape } from '@zuz/domain';
import type { Market } from '@zuz/ports';
import { ADDON_FULFILMENT_UNKNOWN_CASE, type AddonOrderService, type OrderState } from '../addons/orders.ts';
import { ownApprovalNote } from '../approvals/own-approval.ts';
import type { ApprovalRequest, ApprovalService, Approver } from '../approvals/service.ts';
import type { AuditService } from '../audit/service.ts';
import type { PiiCipher } from '../crypto/pii.ts';
import type { Database, SqlClient } from '../db.ts';
import { iso } from '../dates.ts';
import { created, ok, requireIdempotencyKey, route, type Handler, type HttpRequest } from '../http.ts';
import { entityOf, linkRef, refOf } from '../ops/external-ref.ts';
import { requireStaff } from './staff-token.ts';

export const ADDON_RESOLUTION_KIND = 'addon_resolution';
const SEAL_CONTEXT = 'ops.approval_request.addon_resolution';
const MAX_NOTE = 500;
const ICCID_SHAPE = /^89\d{16,20}$/;
/** `LPA:1$<server>$<matching id>`, with the two optional fields of the activation code format. */
const LPA_SHAPE = /^LPA:1\$[A-Za-z0-9.-]{1,253}\$[A-Za-z0-9._-]{1,255}(\$[A-Za-z0-9.]{0,64}){0,2}$/;
const VENDOR_ORDER_ID_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export type Outcome = 'purchased' | 'not_purchased';

/** The activation data a `purchased` proposal carries. */
interface Sold {
  vendorOrderId: string;
  iccid: string;
  lpa: string;
}
export type Proposal = { note: string } & ({ outcome: 'not_purchased' } | ({ outcome: 'purchased' } & Sold));

/** What the request's payload holds: `sealed` is the ICCID and the activation code, sealed. */
interface Stored {
  orderId: string;
  outcome: Outcome;
  note: string;
  vendorOrderId?: string;
  iccidLast4?: string;
  sealed?: string;
}

export interface AddonResolution extends Omit<Stored, 'sealed'> {
  id: string;
  status: ApprovalRequest['status'];
  approvals: number;
  required: number;
  requestedBy: string;
  expiresAt: string;
  orderState: OrderState;
}

export interface ResolutionActor extends Approver {
  /** The staff id the case is decided under. */
  subject: string;
}

interface Order {
  id: string;
  kind: string;
  provider: string;
  state: OrderState;
}

const refuse = (message: string): never => {
  throw new DomainError('IDEMPOTENCY_CONFLICT', message);
};
const invalid = (message: string): never => {
  throw new DomainError('VALIDATION_FAILED', message);
};
const inTransaction = (tx: SqlClient): Database => ({ query: tx.query, transaction: async (fn) => fn(tx) });
const caseKey = (orderId: string): string => `${ADDON_FULFILMENT_UNKNOWN_CASE}:${orderId}`;

/** Whether the text has digits that could be an ICCID, read without the spaces and hyphens between them: 19 or more, or 18 starting 89. */
const quotesIccid = (text: string): boolean => (text.replace(/(?<=\d)[\s\p{Pd}]+(?=\d)/gu, '').match(/\d+/g) ?? []).some((run) => run.length >= 19 || (run.length === 18 && run.startsWith('89')));

/** A note or a reason is read back by staff and kept in the audit: it is never the place for an activation code or an ICCID. */
function words(v: unknown, what: string, code?: string): string {
  const text = typeof v === 'string' ? v.trim() : '';
  if (!text || text.length > MAX_NOTE) invalid(`${what} is required, at most ${MAX_NOTE} characters`);
  const matchingId = code?.split('$')[2];
  if (/LPA:/i.test(text) || (matchingId && text.includes(matchingId))) invalid(`${what} must not quote the activation code`);
  if (quotesIccid(text)) invalid(`${what} must not quote an ICCID`);
  return text;
}

/** The request body as a proposal, checked for shape; a refusal never quotes what was sent. */
export function parseProposal(body: unknown): Proposal {
  const b = (body ?? {}) as Record<string, unknown>;
  const { outcome, vendorOrderId, iccid, lpa } = b;
  if (outcome === 'not_purchased') {
    if (vendorOrderId !== undefined || iccid !== undefined || lpa !== undefined) invalid('An order the vendor did not sell takes a note alone');
    return { outcome, note: words(b['note'], 'note') };
  }
  if (outcome !== 'purchased') return invalid('outcome must be purchased or not_purchased');
  if (typeof vendorOrderId !== 'string' || !VENDOR_ORDER_ID_SHAPE.test(vendorOrderId)) return invalid("vendorOrderId is not a vendor's order id");
  // Ops and finance read this id in full, and it is linked as the vendor's: an ICCID typed into it, hyphenated or not, is refused.
  if (ICCID_SHAPE.test(vendorOrderId.replace(/[\s-]/g, ''))) return invalid('vendorOrderId must not quote an ICCID');
  if (typeof iccid !== 'string' || !ICCID_SHAPE.test(iccid)) return invalid('iccid must be 18 to 22 digits that start with 89');
  if (typeof lpa !== 'string' || !LPA_SHAPE.test(lpa)) return invalid('lpa must be an activation code, LPA:1$server$matching-id');
  return { outcome, vendorOrderId, iccid, lpa, note: words(b['note'], 'note', lpa) };
}

export class AddonResolutions {
  private readonly db: Database;
  private readonly approvals: ApprovalService;
  private readonly audit: AuditService;
  private readonly orders: AddonOrderService;
  private readonly pii: PiiCipher;
  private readonly market: Market;
  constructor(d: { db: Database; approvals: ApprovalService; audit: AuditService; orders: AddonOrderService; pii: PiiCipher; market: Market }) {
    this.db = d.db;
    this.approvals = d.approvals;
    this.audit = d.audit;
    this.orders = d.orders;
    this.pii = d.pii;
    this.market = d.market;
  }

  /** Finance proposes an outcome. Idempotent per key: a replay returns the same request and writes nothing. */
  async propose(orderId: string, asked: Proposal, idempotencyKey: string, by: ResolutionActor, now: Date): Promise<AddonResolution> {
    const subject = `addon-resolution:${idempotencyKey}`;
    const made = await this.db.transaction(async (tx) => {
      await tx.query('select pg_advisory_xact_lock(hashtextextended($1::text, 0))', [subject]);
      const order = await this.lockOrder(tx, orderId);
      const prior = await this.approvals.find(ADDON_RESOLUTION_KIND, subject, tx);
      if (prior) {
        if (prior.requestedBy !== by.partyId || !this.same(prior.payload as unknown as Stored, order.id, asked)) refuse('This Idempotency-Key was used for another proposal');
        return prior;
      }
      await this.requireUnknown(tx, order);
      const open = await tx.query<{ id: string; expires_at: string | Date }>(
        `select id::text as id, expires_at from ops.approval_request where kind = $1 and payload->>'orderId' = $2 and status in ('pending','awaiting_second_approval')`,
        [ADDON_RESOLUTION_KIND, order.id],
      );
      for (const r of open.rows) {
        if (new Date(r.expires_at).getTime() > now.getTime()) refuse('A proposal for this order is open: it is approved or rejected first');
        await this.approvals.expire(r.id, now, tx);
      }
      const stored: Stored = { orderId: order.id, outcome: asked.outcome, note: asked.note };
      if (asked.outcome === 'purchased') {
        await this.requireUnused(tx, order, asked);
        Object.assign(stored, { vendorOrderId: asked.vendorOrderId, iccidLast4: asked.iccid.slice(-4), sealed: this.pii.seal(JSON.stringify({ iccid: asked.iccid, lpa: asked.lpa }), SEAL_CONTEXT).toString('base64') });
      }
      const request = await this.approvals.request({ kind: ADDON_RESOLUTION_KIND, subject, scope: 'platform', requestedBy: by, payload: { ...stored } }, now, { tx });
      await this.written('propose', request, by, asked.note, now, tx);
      return request;
    });
    return this.view(made);
  }

  /** The second finance member's approval settles the order. A repeat moves nothing more, and finishes a refund that was interrupted. */
  async approve(orderId: string, proposalId: unknown, by: ResolutionActor, now: Date): Promise<AddonResolution> {
    const req = await this.named(orderId, proposalId);
    const { outcome } = req.payload as unknown as Stored;
    if (req.status === 'approved') {
      if (by.partyId === req.requestedBy && !this.approvals.mayApproveOwn(req, by)) throw new DomainError('FORBIDDEN', 'A different finance member decides this proposal');
    } else {
      // An expiry is written on its own, so that the refusal below does not roll it back.
      if (new Date(req.expiresAt).getTime() <= now.getTime()) await this.approvals.expire(req.id, now);
      const settled = await this.db.transaction(async (tx) => {
        const order = await this.lockOrder(tx, orderId);
        const stored = req.payload as unknown as Stored;
        const sold = stored.outcome === 'purchased' ? { vendorOrderId: stored.vendorOrderId!, ...this.open(stored.sealed!) } : undefined;
        if (sold) await tx.query('select pg_advisory_xact_lock(hashtextextended($1::text, 0))', [`esim-iccid:${sold.iccid}`]);
        const decided = await this.approvals.decide(req.id, by, 'approve', now, { expectedKind: ADDON_RESOLUTION_KIND, tx });
        // A request that still waits for another approval (T-2124) settles nothing; the decision and its audit line are kept.
        if (decided.status !== 'approved') {
          await this.written('approve', decided, by, stored.note, now, tx);
          return false;
        }
        // Read again under the order's lock: an order that moved since the proposal is refused, and the decision rolls back with it.
        await this.requireUnknown(tx, order);
        if (sold) await this.fulfil(tx, order, sold, now);
        else await this.orders.transition(order.id, 'failed', now, { failureCode: 'ESIM_NOT_PURCHASED', reason: 'finance found no purchase at the vendor', tx });
        await tx.query(
          `update ops.case set status = 'resolved', decided_by = $2, decided_at = $3, decision_note = $4, resolved_at = $3, resolved_by = $5::uuid, resolution = $4
            where dedupe_key = $1 and status in ('open', 'investigating')`,
          // Every staff role reads a case, so it takes the outcome and the request's id, never the note.
          [caseKey(order.id), by.subject, now, `${stored.outcome} (approval ${req.id})`, by.partyId],
        );
        await this.written('approve', decided, by, stored.note, now, tx);
        return true;
      });
      if (!settled) return this.view(req);
    }
    if (outcome === 'not_purchased') await this.refund(orderId, now);
    return this.view(req);
  }

  /** A different finance member refuses; the order and its case stay as they are. */
  async reject(orderId: string, proposalId: unknown, reason: unknown, by: ResolutionActor, now: Date): Promise<AddonResolution> {
    const req = await this.named(orderId, proposalId);
    const why = words(reason, 'reason', (req.payload as unknown as Stored).sealed ? this.open((req.payload as unknown as Stored).sealed!).lpa : undefined);
    if (new Date(req.expiresAt).getTime() <= now.getTime()) await this.approvals.expire(req.id, now);
    await this.db.transaction(async (tx) => {
      const decided = await this.approvals.decide(req.id, by, 'reject', now, { expectedKind: ADDON_RESOLUTION_KIND, reason: why, tx });
      await this.written('reject', decided, by, why, now, tx);
    });
    return this.view(req);
  }

  private async written(what: 'propose' | 'approve' | 'reject', req: ApprovalRequest, by: ResolutionActor, reason: string, now: Date, tx: SqlClient): Promise<void> {
    const { orderId, outcome } = req.payload as unknown as Stored;
    await this.audit.record({ actorId: by.partyId, actorRole: by.role, action: `addon_resolution.${what}`, subject: `addon_order:${orderId}`, reason, payload: { approvalId: req.id, orderId, outcome, status: req.status, requestedBy: req.requestedBy, ...(what === 'approve' ? ownApprovalNote(req.requestedBy, by) : {}) } }, now, inTransaction(tx));
  }

  /** This market's order, its row held to the end of the transaction. */
  private async lockOrder(tx: SqlClient, orderId: string): Promise<Order> {
    const r = isUuidShape(orderId) ? (await tx.query<Order>('select id::text as id, kind, provider, state from addons.addon_order where id = $1 and market = $2 for update', [orderId, this.market])).rows[0] : undefined;
    if (!r) throw new DomainError('NOT_FOUND', 'Order not found');
    return r;
  }

  private async requireUnknown(tx: SqlClient, order: Order): Promise<void> {
    const open = order.kind === 'esim' && order.state === 'fulfilling' ? await tx.query(`select 1 from ops.case where dedupe_key = $1 and status in ('open', 'investigating') for update`, [caseKey(order.id)]) : undefined;
    if (!open?.rows.length) refuse('Only an eSIM order whose purchase outcome is unknown is settled here');
  }

  /** Neither the vendor's order id nor the ICCID belongs to another order. */
  private async requireUnused(tx: SqlClient, order: Order, sold: Sold): Promise<void> {
    const linked = await entityOf(tx, 'addon_order', order.provider, sold.vendorOrderId);
    if (linked && linked !== order.id) refuse('This vendor order id belongs to another order');
    if ((await tx.query(`select 1 from addons.addon_order where kind = 'esim' and fulfilment->>'iccid' = $1 and id <> $2`, [sold.iccid, order.id])).rows.length > 0) refuse('This ICCID belongs to another order');
  }

  private async fulfil(tx: SqlClient, order: Order, sold: Sold, now: Date): Promise<void> {
    await this.requireUnused(tx, order, sold);
    // An order is fulfilled only with its own vendor id linked.
    if (!(await linkRef(tx, { entityType: 'addon_order', entityId: order.id, provider: order.provider, externalId: sold.vendorOrderId })) && (await refOf(tx, 'addon_order', order.id, order.provider)) !== sold.vendorOrderId) refuse('This vendor order id cannot be linked to this order');
    await this.orders.transition(order.id, 'fulfilled', now, { fulfilment: { iccid: sold.iccid, lpa: sold.lpa }, reason: 'finance confirmed the purchase at the vendor', tx });
  }

  /** The order's own refund keys make a second run post nothing; a closed account leaves it `failed` with its case (T-1832). */
  private async refund(orderId: string, now: Date): Promise<void> {
    if ((await this.orders.get(orderId))?.state !== 'failed') return;
    try {
      await this.orders.refund(orderId, now, 'the eSIM was not delivered');
    } catch (e) {
      // The fulfilment job finished it first.
      if (!(e instanceof DomainError && e.code === 'IDEMPOTENCY_CONFLICT') || (await this.orders.get(orderId))?.state !== 'refunded') throw e;
    }
  }

  private open(sealed: string): { iccid: string; lpa: string } {
    return JSON.parse(this.pii.open(Buffer.from(sealed, 'base64'), SEAL_CONTEXT)) as { iccid: string; lpa: string };
  }

  private same(was: Stored, orderId: string, asked: Proposal): boolean {
    if (was.orderId !== orderId || was.outcome !== asked.outcome || was.note !== asked.note) return false;
    if (asked.outcome !== 'purchased') return true;
    const data = this.open(was.sealed!);
    return was.vendorOrderId === asked.vendorOrderId && data.iccid === asked.iccid && data.lpa === asked.lpa;
  }

  /** The proposal a decision names, when it is one of this order's: a replaced one is found too, and the approvals service refuses it. */
  private async named(orderId: string, proposalId: unknown): Promise<ApprovalRequest> {
    if (typeof proposalId !== 'string' || !isUuidShape(proposalId)) return invalid('proposalId names the proposal being decided');
    const order = isUuidShape(orderId) ? (await this.db.query('select 1 from addons.addon_order where id = $1 and market = $2', [orderId, this.market])).rows[0] : undefined;
    if (!order) throw new DomainError('NOT_FOUND', 'Order not found');
    const req = await this.approvals.get(proposalId);
    if (req?.kind !== ADDON_RESOLUTION_KIND || (req.payload as unknown as Stored).orderId !== orderId.toLowerCase()) throw new DomainError('NOT_FOUND', 'Proposal not found');
    return req;
  }

  /** The request as staff read it back, field by field: the sealed activation data is never answered. */
  private async view(req: ApprovalRequest): Promise<AddonResolution> {
    const q = (await this.approvals.get(req.id)) ?? req;
    const { orderId, outcome, note, vendorOrderId, iccidLast4 } = q.payload as unknown as Stored;
    return { id: q.id, orderId, outcome, note, ...(vendorOrderId ? { vendorOrderId } : {}), ...(iccidLast4 ? { iccidLast4 } : {}), status: q.status, approvals: q.approvals, required: q.required, requestedBy: q.requestedBy, expiresAt: iso(q.expiresAt), orderState: (await this.orders.get(orderId))!.state };
  }
}

const financeActor = (req: HttpRequest): ResolutionActor => {
  const p = requireStaff(req, 'finance');
  return { partyId: p.partyId, role: 'finance', subject: p.subject ?? p.partyId };
};

/** /admin/addon-orders/{id}/resolution (T-1840). The staff step-up is asked by `STAFF_STEP_UP_OPS`. */
export function adminAddonResolutionHandlers(resolutions: AddonResolutions): Record<string, Handler> {
  return {
    proposeAdminAddonResolution: route(async (req) => {
      const by = financeActor(req);
      const key = requireIdempotencyKey(req);
      return created(await resolutions.propose(req.params['id'] ?? '', parseProposal(req.body), key, by, req.now));
    }),
    approveAdminAddonResolution: route(async (req) => {
      const by = financeActor(req);
      requireIdempotencyKey(req);
      const { proposalId } = (req.body ?? {}) as { proposalId?: unknown };
      return ok(await resolutions.approve(req.params['id'] ?? '', proposalId, by, req.now));
    }),
    rejectAdminAddonResolution: route(async (req) => {
      const by = financeActor(req);
      requireIdempotencyKey(req);
      const { proposalId, reason } = (req.body ?? {}) as { proposalId?: unknown; reason?: unknown };
      return ok(await resolutions.reject(req.params['id'] ?? '', proposalId, reason, by, req.now));
    }),
  };
}
