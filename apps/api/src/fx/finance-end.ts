// T-1970 (REQ-FX-001, REQ-LED-001, REQ-ADM-002): finance ends a `submitted` conversion whose reserve a ledger correction returned
// (the `fx_conversion_unclear` case of reason `reserve_returned`). One finance person proposes it with what the vendor's statement shows,
// two OTHER finance people approve it, as for a ledger correction, and the last approval ends it in ONE transaction: the transfer, the case
// and the audit entry together. It posts nothing: the end state is read from the ledger (settled when the settlement journal is posted,
// failed when the reserve is returned and there is none). A vendor fill that no journal books opens a follow-up case.
// Lock order: the transfer's row, then the case's row, then the audit chain.
import { DomainError, isUuidShape } from '@zuz/domain';
import type { Market } from '@zuz/ports';
import type { ApprovalRequest, ApprovalService, Approver } from '../approvals/service.ts';
import { requireStaff } from '../admin/staff-token.ts';
import type { AuditService } from '../audit/service.ts';
import type { Database, SqlClient } from '../db.ts';
import { iso } from '../dates.ts';
import { created, ok, requireIdempotencyKey, route, type Handler, type HttpRequest } from '../http.ts';
import { TransferService } from '../transfers/service.ts';
import { openFillCase, reserveOf, returnedCaseKey, settleKey } from './service.ts';

const KIND = 'fx_conversion_end';
/** The transfer event of an end this flow made names its request, so a repeat finds its own work. */
const endedReason = (approvalId: string): string => `ended by finance: approval ${approvalId}`;
const refuse = (message: string): never => {
  throw new DomainError('IDEMPOTENCY_CONFLICT', message);
};

export interface EndActor extends Approver {
  /** The staff id the case is decided under; the party id when there is none. */
  subject?: string;
}

interface Asked {
  transferId: string;
  reason: string;
  vendorFilled: boolean;
  statementReference: string;
}

export interface FxConversionEnd extends Asked {
  id: string;
  status: ApprovalRequest['status'];
  approvals: number;
  required: number;
  requestedBy: string;
  expiresAt: string;
  /** How the conversion ended, once this request has ended it. */
  ended?: { state: 'settled' | 'failed'; at: string };
}

interface Found {
  state: string;
  key: string;
  settle: string | undefined;
  returned: boolean;
}

/** What the row and the ledger say of the conversion now; `lock` holds the row to the end of the transaction. */
async function conversion(db: SqlClient, transferId: string, lock: boolean): Promise<Found | undefined> {
  const t = (await db.query<{ state: string; key: string }>(`select state, idempotency_key as key from ops.transfer where id = $1 and kind = 'fx'${lock ? ' for update' : ''}`, [transferId])).rows[0];
  if (!t) return undefined;
  const settle = (await db.query<{ id: string }>('select id from ledger.journal where idempotency_key = $1', [settleKey(t.key)])).rows[0]?.id;
  return { state: t.state, key: t.key, settle, returned: (await reserveOf(db, t.key))?.returned === true };
}

/** Only a `submitted` conversion with its `reserve_returned` case, and a ledger that names an end. */
async function endable(db: SqlClient, transferId: string, lock: boolean): Promise<Found> {
  const c = await conversion(db, transferId, lock);
  if (!c) throw new DomainError('NOT_FOUND', 'Conversion not found');
  if (c.state !== 'submitted') refuse('This conversion has already ended; nothing was changed');
  if ((await db.query('select 1 from ops.case where dedupe_key = $1', [returnedCaseKey(transferId)])).rows.length === 0) refuse('This conversion has no case for a returned reserve');
  if (!c.settle && !c.returned) refuse('The amount set aside for this conversion is still held: it ends by the vendor\'s answer');
  return c;
}

export class FxConversionEnds {
  private readonly db: Database;
  private readonly approvals: ApprovalService;
  private readonly audit: AuditService;
  private readonly market: Market;
  constructor(db: Database, approvals: ApprovalService, audit: AuditService, market: Market) {
    this.db = db;
    this.approvals = approvals;
    this.audit = audit;
    this.market = market;
  }

  /** Finance asks. Idempotent per key: a replay returns the same request. */
  async propose(input: Asked & { idempotencyKey: string }, by: EndActor, now: Date): Promise<FxConversionEnd> {
    if (by.role !== 'finance') throw new DomainError('FORBIDDEN', 'Only finance ends a conversion');
    const reason = input.reason.trim();
    const statementReference = input.statementReference.trim();
    if (!reason || !statementReference) throw new DomainError('VALIDATION_FAILED', 'A reason and the vendor statement reference are required');
    if (!isUuidShape(input.transferId)) throw new DomainError('VALIDATION_FAILED', 'transferId must be a transfer id');
    const subject = `fx-conversion-end:${input.idempotencyKey}`;
    const prior = await this.approvals.find(KIND, subject);
    if (prior) {
      if ((prior.payload as unknown as Asked).transferId !== input.transferId) refuse('This Idempotency-Key was used for another conversion');
      return this.view(prior);
    }
    await endable(this.db, input.transferId, false);
    const payload = { transferId: input.transferId, reason, vendorFilled: input.vendorFilled, statementReference };
    return this.view(await this.approvals.request({ kind: KIND, subject, scope: 'platform', requestedBy: by, payload }, now));
  }

  /** A distinct finance approval. The approval that completes the set ends the conversion. */
  async approve(approvalId: string, by: EndActor, now: Date): Promise<FxConversionEnd> {
    const req = await this.mine(approvalId);
    if (req.status === 'approved') {
      // Already approved: a repeat after a stop between the decision and the end finishes the work; nobody decides twice.
      if (by.role !== 'finance' || by.partyId === req.requestedBy) throw new DomainError('FORBIDDEN', 'Only a finance user other than the proposer can complete this request');
      await this.execute(req, by, now);
      return this.view(req);
    }
    const after = await this.approvals.decide(approvalId, by, 'approve', now, { expectedKind: KIND });
    if (after.status === 'approved') await this.execute(after, by, now);
    return this.view(after);
  }

  /** The proposer withdraws, or another finance user refuses; nothing is changed. */
  async reject(approvalId: string, by: EndActor, reason: string, now: Date): Promise<FxConversionEnd> {
    if (by.role !== 'finance') throw new DomainError('FORBIDDEN', 'Only finance ends a conversion');
    if (!reason.trim()) throw new DomainError('VALIDATION_FAILED', 'A reason is required');
    await this.mine(approvalId);
    return this.view(await this.approvals.decide(approvalId, by, 'reject', now, { expectedKind: KIND, reason: reason.trim() }));
  }

  /** The newest 50 requests, of one conversion when named. */
  async list(transferId?: string): Promise<{ items: FxConversionEnd[] }> {
    const r = await this.db.query<{ id: string }>(`select id from ops.approval_request where kind = $1 and ($2::text is null or payload->>'transferId' = $2) order by created_at desc, id desc limit 50`, [KIND, transferId ?? null]);
    const items: FxConversionEnd[] = [];
    for (const row of r.rows) items.push(await this.view(await this.mine(row.id)));
    return { items };
  }

  private async mine(id: string): Promise<ApprovalRequest> {
    const req = isUuidShape(id) ? await this.approvals.get(id) : undefined;
    if (!req || req.kind !== KIND) throw new DomainError('NOT_FOUND', 'Request not found');
    return req;
  }

  private async endedBy(db: SqlClient, transferId: string, approvalId: string): Promise<FxConversionEnd['ended']> {
    const r = (await db.query<{ state: 'settled' | 'failed'; at: string | Date }>('select to_state as state, at from ops.transfer_event where transfer_id = $1 and reason = $2', [transferId, endedReason(approvalId)])).rows[0];
    return r ? { state: r.state, at: iso(r.at) } : undefined;
  }

  private async execute(req: ApprovalRequest, by: EndActor, now: Date): Promise<void> {
    const { transferId, reason, vendorFilled, statementReference } = req.payload as unknown as Asked;
    await this.db.transaction(async (tx) => {
      // The row first: the settlement, the reserve's return and a correction all take it, so what is read here stands until the commit.
      await conversion(tx, transferId, true);
      if (await this.endedBy(tx, transferId, req.id)) return;
      const c = await endable(tx, transferId, true);
      const inTx: Database = { query: tx.query, transaction: async (fn) => fn(tx) };
      const transfers = new TransferService(inTx, this.market);
      const t = c.settle
        ? await transfers.apply(transferId, 'settle', now, { journalId: c.settle, reason: endedReason(req.id) })
        : await transfers.apply(transferId, 'fail', now, { failureCode: 'QUOTE_EXPIRED', reason: endedReason(req.id) });
      if (vendorFilled && !c.settle) await openFillCase(tx, t, now);
      const note = `Ended ${t.state} by finance (approval ${req.id}); vendor ${vendorFilled ? 'filled' : 'did not fill'}, statement ${statementReference}: ${reason}`.slice(0, 500);
      // The assignee stays on the case. One already decided by hand stays as it was decided.
      await tx.query(
        `update ops.case set status = 'resolved', decided_by = $2, decided_at = $3, decision_note = $4, resolved_at = $3, resolved_by = $5::uuid, resolution = $4
          where dedupe_key = $1 and status in ('open', 'investigating')`,
        [returnedCaseKey(transferId), by.subject ?? by.partyId, now, note, by.partyId],
      );
      await this.audit.record({ actorId: by.partyId, actorRole: by.role, action: 'fx_conversion.end', subject: `transfer:${transferId}`, reason, before: { state: 'submitted' }, after: { state: t.state }, payload: { approvalId: req.id, transferId, state: t.state, vendorFilled, statementReference, requestedBy: req.requestedBy } }, now, inTx);
    });
  }

  private async view(req: ApprovalRequest): Promise<FxConversionEnd> {
    const q = (await this.approvals.get(req.id)) ?? req;
    const asked = q.payload as unknown as Asked;
    const ended = await this.endedBy(this.db, asked.transferId, q.id);
    return { id: q.id, transferId: asked.transferId, reason: asked.reason, vendorFilled: asked.vendorFilled, statementReference: asked.statementReference, status: q.status, approvals: q.approvals, required: q.required, requestedBy: q.requestedBy, expiresAt: iso(q.expiresAt), ...(ended ? { ended } : {}) };
  }
}

const financeActor = (req: HttpRequest): EndActor => {
  const p = requireStaff(req, 'finance');
  return { partyId: p.partyId, role: 'finance', subject: p.subject ?? p.partyId };
};
const text = (v: unknown, what: string, max: number): string => {
  if (typeof v !== 'string' || v.length > max) throw new DomainError('VALIDATION_FAILED', `${what} is required, at most ${max} characters`);
  return v;
};

export function fxConversionEndHandlers(svc: FxConversionEnds): Record<string, Handler> {
  return {
    listAdminFxConversionEnds: route(async (req) => {
      requireStaff(req, 'finance');
      return ok(await svc.list(req.query['transferId']));
    }),
    proposeAdminFxConversionEnd: route(async (req) => {
      const by = financeActor(req);
      const key = requireIdempotencyKey(req);
      const b = (req.body ?? {}) as { transferId?: unknown; reason?: unknown; vendorFilled?: unknown; statementReference?: unknown };
      if (typeof b.vendorFilled !== 'boolean') throw new DomainError('VALIDATION_FAILED', 'vendorFilled says whether the vendor statement shows a fill');
      return created(await svc.propose({ transferId: text(b.transferId, 'transferId', 36), reason: text(b.reason, 'reason', 500), vendorFilled: b.vendorFilled, statementReference: text(b.statementReference, 'statementReference', 200), idempotencyKey: key }, by, req.now));
    }),
    approveAdminFxConversionEnd: route(async (req) => ok(await svc.approve(req.params['id'] ?? '', financeActor(req), req.now))),
    rejectAdminFxConversionEnd: route(async (req) => {
      const by = financeActor(req);
      const b = (req.body ?? {}) as { reason?: unknown };
      return ok(await svc.reject(req.params['id'] ?? '', by, typeof b.reason === 'string' ? b.reason.slice(0, 500) : '', req.now));
    }),
  };
}
