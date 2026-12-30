// Two finance members settle a closure refund that was to be paid by hand (T-2133, REQ-WAL-005, REQ-ADM-002, REQ-ADM-005): the refund is
// `submitted`, marked (T-2132), its amount aside. One proposes what happened at the bank, and a different one approves or rejects. The proposal
// counts as the first of the two approvals; one proposal is open per refund, and a decision names the one it was made on.
// Approval ends the refund in ONE transaction with the decision, the case and the audit entry: `paid` posts its settle journal and settles it,
// `not_paid` gives its set-aside back to the wallet and ends it `failed` (the writes are wallet/closure.ts's). After a `paid` one the closing
// step of the member's account runs; a repeat of the approval finishes one that did not run, and posts nothing.
// No account number is taken: a reference or a reason that reads as an IBAN or a card number is refused, and a refusal never quotes what was sent.
// Lock order: the Idempotency-Key, the refund's row, the request's row, the case's row, the balance rows, then the audit chain.
// The routes are /admin/closure-refunds (T-2134): any staff member reads a refund, finance proposes and decides.
import { DomainError, isUuidShape, toWire } from '@zuz/domain';
import { ibanChecksumOk, type Market } from '@zuz/ports';
import { ownApprovalNote } from '../approvals/own-approval.ts';
import type { ApprovalRequest, ApprovalService, Approver } from '../approvals/service.ts';
import type { AuditService } from '../audit/service.ts';
import { iso } from '../dates.ts';
import type { Database, SqlClient } from '../db.ts';
import { created, ok, requireIdempotencyKey, route, type Handler, type HttpRequest } from '../http.ts';
import { maskCards } from '../help/cases.ts';
import type { TransferState } from '../transfers/state-machine.ts';
import type { Transfer, TransferService } from '../transfers/service.ts';
import type { ClosureService } from '../wallet/closure.ts';
import { byHandCaseKey, CLOSURE_REFUND_PREFIX, loadOfRefund, paidByHand } from '../wallet/load-refunds.ts';
import { requireStaff } from './staff-token.ts';

export const CLOSURE_REFUND_KIND = 'closure_refund';
const MAX_REFERENCE = 64;
const MAX_REASON = 500;
const REFERENCE_SHAPE = /^[\p{L}0-9 ./-]+$/u;
/** Where a day of the bank is read. */
const ZONES: Record<Market, string> = { IL: 'Asia/Jerusalem', US: 'America/New_York' };

export type Outcome = 'paid' | 'not_paid';
export type Proposal = { outcome: 'not_paid' } | { outcome: 'paid'; reference: string; paidOn: string };

/** What the request's payload holds. */
interface Stored {
  transferId: string;
  outcome: Outcome;
  reference?: string;
  paidOn?: string;
}

export interface HandSettlement {
  id: string;
  refundId: string;
  outcome: Outcome;
  reference?: string;
  paidOn?: string;
  status: ApprovalRequest['status'];
  approvals: number;
  required: number;
  requestedBy: string;
  expiresAt: string;
  refundState: TransferState;
}

/** A refund as any staff member reads it: ids, amounts and states, with no phone and no name. */
export interface ClosureRefundDetail {
  id: string;
  partyId: string;
  loadTransferId: string;
  /** In the member's purse. */
  amount: ReturnType<typeof toWire>;
  /** In the currency the load was paid in: what goes to the member's bank. */
  sourceAmount: ReturnType<typeof toWire>;
  state: TransferState;
  /** Marked to be paid by hand, and not ended. */
  waitsByHand: boolean;
  createdAt: string;
  failureCode?: string;
  /** The proposal that waits for its second finance member. */
  proposal?: HandSettlement;
}

export interface FinanceActor extends Approver {
  /** The staff id the case is decided under. */
  subject: string;
}

const refuse = (message: string): never => {
  throw new DomainError('IDEMPOTENCY_CONFLICT', message);
};
const invalid = (message: string): never => {
  throw new DomainError('VALIDATION_FAILED', message);
};
const inTransaction = (tx: SqlClient): Database => ({ query: tx.query, transaction: async (fn) => fn(tx) });

/**
 * Whether the text has what could be an account number: an Israeli IBAN by its shape, right or mistyped; any IBAN with a right check number
 * that ends where a written group does, whatever parts its groups; or a card number.
 */
export function readsAsAccount(text: string): boolean {
  const groups = text.toUpperCase().split(/[^\p{L}\p{N}]+/u);
  const compact = groups.join('');
  if (/IL\d{21}/.test(compact) || maskCards(text) !== text) return true;
  let end = 0;
  return groups.some((group) => {
    end += group.length;
    for (let from = Math.max(0, end - 34); from <= end - 15; from += 1) {
      const candidate = compact.slice(from, end);
      if (/^[A-Z]{2}\d{2}[A-Z0-9]+$/.test(candidate) && ibanChecksumOk(candidate)) return true;
    }
    return false;
  });
}

export const isDay = (v: string): boolean => /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString().startsWith(v);

/** The request body as a proposal, checked for shape. */
function parseProposal(body: unknown): Proposal {
  const b = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
  const { outcome, reference, paidOn, ...rest } = b;
  if (Object.keys(rest).length > 0) invalid('A proposal takes outcome, reference and paidOn alone');
  if (outcome === 'not_paid') {
    if (reference !== undefined || paidOn !== undefined) invalid('A refund that was not paid takes no reference and no day');
    return { outcome };
  }
  if (outcome !== 'paid') return invalid('outcome must be paid or not_paid');
  const text = typeof reference === 'string' ? reference.trim() : '';
  if (text.length > MAX_REFERENCE || !REFERENCE_SHAPE.test(text) || !/[\p{L}0-9]/u.test(text)) invalid(`reference is 1 to ${MAX_REFERENCE} letters, digits, spaces, dots, hyphens and slashes`);
  if (readsAsAccount(text)) invalid('reference must not be an account or card number');
  if (typeof paidOn !== 'string' || !isDay(paidOn)) return invalid('paidOn is the day it was paid, as yyyy-mm-dd');
  return { outcome, reference: text, paidOn };
}

export class ClosureRefunds {
  private readonly db: Database;
  private readonly approvals: ApprovalService;
  private readonly audit: AuditService;
  private readonly closure: ClosureService;
  private readonly transfers: TransferService;
  private readonly market: Market;
  constructor(d: { db: Database; approvals: ApprovalService; audit: AuditService; closure: ClosureService; transfers: TransferService; market: Market }) {
    this.db = d.db;
    this.approvals = d.approvals;
    this.audit = d.audit;
    this.closure = d.closure;
    this.transfers = d.transfers;
    this.market = d.market;
  }

  /** This market's refund, with its open proposal if it has one. */
  async read(refundId: string, now: Date): Promise<ClosureRefundDetail> {
    const refund = await this.refundOf(refundId);
    const open = (
      await this.db.query<{ id: string }>(
        `select id::text as id from ops.approval_request where kind = $1 and payload->>'transferId' = $2 and status in ('pending','awaiting_second_approval') and expires_at > $3`,
        [CLOSURE_REFUND_KIND, refund.id, now],
      )
    ).rows[0];
    const proposal = open ? await this.view((await this.approvals.get(open.id))!) : undefined;
    return {
      id: refund.id,
      partyId: refund.fromPartyId!,
      loadTransferId: loadOfRefund(refund.idempotencyKey),
      amount: toWire(refund.amount),
      sourceAmount: toWire(refund.conversion?.received ?? refund.amount),
      state: refund.state,
      waitsByHand: refund.state === 'submitted' && (await paidByHand(this.db, refund.id)),
      createdAt: iso(refund.createdAt),
      ...(refund.failureCode ? { failureCode: refund.failureCode } : {}),
      ...(proposal ? { proposal } : {}),
    };
  }

  /** Finance proposes an outcome. Idempotent per key: a replay returns the same request and writes nothing. */
  async propose(refundId: string, body: unknown, idempotencyKey: string, by: FinanceActor, now: Date): Promise<HandSettlement> {
    const asked = parseProposal(body);
    const refund = await this.refundOf(refundId);
    const subject = `closure-refund:${idempotencyKey}`;
    // The provider is asked before the transaction, and not for a replay, which writes nothing.
    const references = (await this.approvals.find(CLOSURE_REFUND_KIND, subject)) ? [] : await this.closure.byHandReferences(refund.id);
    const made = await this.db.transaction(async (tx) => {
      await tx.query('select pg_advisory_xact_lock(hashtextextended($1::text, 0))', [subject]);
      await this.lockRefund(tx, refund.id);
      const prior = await this.approvals.find(CLOSURE_REFUND_KIND, subject, tx);
      if (prior) {
        const was = prior.payload as unknown as Stored;
        const same = was.transferId === refund.id && was.outcome === asked.outcome && (asked.outcome === 'not_paid' || (was.reference === asked.reference && was.paidOn === asked.paidOn));
        if (prior.requestedBy !== by.partyId || !same) refuse('This Idempotency-Key was used for another proposal');
        return prior;
      }
      await this.closure.requireByHand(tx, refund, references);
      if (asked.outcome === 'paid') this.requireDay(asked.paidOn, refund, now);
      const open = await tx.query<{ id: string; expires_at: string | Date }>(
        `select id::text as id, expires_at from ops.approval_request where kind = $1 and payload->>'transferId' = $2 and status in ('pending','awaiting_second_approval')`,
        [CLOSURE_REFUND_KIND, refund.id],
      );
      for (const r of open.rows) {
        if (new Date(r.expires_at).getTime() > now.getTime()) refuse('A proposal for this refund is open: it is approved or rejected first');
        await this.approvals.expire(r.id, now, tx);
      }
      const stored: Stored = { transferId: refund.id, ...asked };
      const request = await this.approvals.request({ kind: CLOSURE_REFUND_KIND, subject, scope: 'platform', requestedBy: by, payload: { ...stored } }, now, { tx });
      await this.written('propose', request, by, asked.outcome === 'paid' ? 'paid by hand at the bank' : 'not paid by hand', now, tx);
      return request;
    });
    return this.view(made);
  }

  /** The second finance member's approval ends the refund. A repeat moves nothing more, and finishes a closing step that did not run. */
  async approve(refundId: string, proposalId: unknown, by: FinanceActor, now: Date): Promise<HandSettlement> {
    const { req, refund } = await this.named(refundId, proposalId);
    const { outcome } = req.payload as unknown as Stored;
    if (req.status === 'approved') {
      if (by.role !== 'finance' || (by.partyId === req.requestedBy && !this.approvals.mayApproveOwn(req, by))) throw new DomainError('FORBIDDEN', 'A different finance member decides this proposal');
    } else {
      // An expiry is written on its own, so that the refusal below does not roll it back.
      if (new Date(req.expiresAt).getTime() <= now.getTime()) await this.approvals.expire(req.id, now);
      const references = await this.closure.byHandReferences(refund.id);
      const write = outcome === 'paid' ? await this.closure.payByHand(refund, references, req.id, now) : await this.closure.returnByHand(refund, references, req.id, now);
      const ended = await this.db.transaction(async (tx) => {
        await this.lockRefund(tx, refund.id);
        const decided = await this.approvals.decide(req.id, by, 'approve', now, { expectedKind: CLOSURE_REFUND_KIND, tx });
        // A request that still waits for another approval (T-2124) ends nothing; the decision and its audit entry are kept.
        if (decided.status === 'approved') {
          const caseKey = byHandCaseKey(refund.id);
          await tx.query('select 1 from ops.case where dedupe_key = $1 for update', [caseKey]);
          await write(tx);
          await tx.query(
            `update ops.case set status = 'resolved', decided_by = $2, decided_at = $3, decision_note = $4, resolved_at = $3, resolved_by = $5::uuid, resolution = $4
              where dedupe_key = $1 and status in ('open', 'investigating')`,
            [caseKey, by.subject, now, `${outcome} (approval ${req.id})`, by.partyId],
          );
        }
        await this.written('approve', decided, by, outcome === 'paid' ? 'paid by hand at the bank' : 'not paid by hand', now, tx);
        return decided.status === 'approved';
      });
      if (!ended) return this.view(req);
    }
    if (outcome === 'paid') await this.closure.closeByHand(refund, now);
    return this.view(req);
  }

  /** A different finance member refuses; the refund and its case stay as they are. */
  async reject(refundId: string, proposalId: unknown, reason: unknown, by: FinanceActor, now: Date): Promise<HandSettlement> {
    const { req, refund } = await this.named(refundId, proposalId);
    const why = typeof reason === 'string' ? reason.trim() : '';
    if (!why || why.length > MAX_REASON) invalid(`reason is required, at most ${MAX_REASON} characters`);
    if (readsAsAccount(why)) invalid('reason must not quote an account or card number');
    if (new Date(req.expiresAt).getTime() <= now.getTime()) await this.approvals.expire(req.id, now);
    await this.db.transaction(async (tx) => {
      await this.lockRefund(tx, refund.id);
      const decided = await this.approvals.decide(req.id, by, 'reject', now, { expectedKind: CLOSURE_REFUND_KIND, reason: why, tx });
      await this.written('reject', decided, by, why, now, tx);
    });
    return this.view(req);
  }

  private async written(what: 'propose' | 'approve' | 'reject', req: ApprovalRequest, by: FinanceActor, reason: string, now: Date, tx: SqlClient): Promise<void> {
    const stored = req.payload as unknown as Stored;
    await this.audit.record({ actorId: by.partyId, actorRole: by.role, action: `closure_refund.${what}`, subject: `transfer:${stored.transferId}`, reason, payload: { approvalId: req.id, ...stored, status: req.status, requestedBy: req.requestedBy, ...(what === 'approve' ? ownApprovalNote(req.requestedBy, by) : {}) } }, now, inTransaction(tx));
  }

  /** This market's refund of a closure. */
  private async refundOf(refundId: string): Promise<Transfer> {
    const found = isUuidShape(refundId)
      ? (await this.db.query<{ id: string }>(`select id::text as id from ops.transfer where id = $1 and market = $2 and kind = 'refund' and idempotency_key like $3`, [refundId, this.market, `${CLOSURE_REFUND_PREFIX}%`])).rows[0]
      : undefined;
    if (!found) throw new DomainError('NOT_FOUND', 'Refund not found');
    return (await this.transfers.get(found.id))!;
  }

  /** The refund's row, held to the end of the transaction: the first lock of every step here but the key's. */
  private async lockRefund(tx: SqlClient, refundId: string): Promise<void> {
    await tx.query('select 1 from ops.transfer where id = $1 for update', [refundId]);
  }

  /** Not in the future, and not before the day of the refund. */
  private requireDay(paidOn: string, refund: Transfer, now: Date): void {
    const format = new Intl.DateTimeFormat('en-CA', { timeZone: ZONES[this.market], year: 'numeric', month: '2-digit', day: '2-digit' });
    if (paidOn > format.format(now) || paidOn < format.format(new Date(refund.createdAt))) invalid('paidOn is a day from the day of the refund to today');
  }

  /** The proposal a decision names, when it is one of this refund's: a replaced one is found too, and the approvals service refuses it. */
  private async named(refundId: string, proposalId: unknown): Promise<{ req: ApprovalRequest; refund: Transfer }> {
    if (typeof proposalId !== 'string' || !isUuidShape(proposalId)) return invalid('proposalId names the proposal being decided');
    const refund = await this.refundOf(refundId);
    const req = await this.approvals.get(proposalId);
    if (req?.kind !== CLOSURE_REFUND_KIND || (req.payload as unknown as Stored).transferId !== refund.id) throw new DomainError('NOT_FOUND', 'Proposal not found');
    return { req, refund };
  }

  /** The request as staff read it back, field by field. */
  private async view(req: ApprovalRequest): Promise<HandSettlement> {
    const q = (await this.approvals.get(req.id)) ?? req;
    const { transferId, outcome, reference, paidOn } = q.payload as unknown as Stored;
    return { id: q.id, refundId: transferId, outcome, ...(reference ? { reference } : {}), ...(paidOn ? { paidOn } : {}), status: q.status, approvals: q.approvals, required: q.required, requestedBy: q.requestedBy, expiresAt: iso(q.expiresAt), refundState: (await this.transfers.get(transferId))!.state };
  }
}

const financeActor = (req: HttpRequest): FinanceActor => {
  const p = requireStaff(req, 'finance');
  return { partyId: p.partyId, role: 'finance', subject: p.subject ?? p.partyId };
};

/** A decision's body with its own fields alone; the refusal quotes nothing that was sent. */
function decision(body: unknown, fields: readonly string[]): Record<string, unknown> {
  const b = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
  if (Object.keys(b).some((k) => !fields.includes(k))) invalid(`This decision takes ${fields.join(' and ')} alone`);
  return b;
}

/** /admin/closure-refunds/{id} (T-2134). The staff step-up is asked by `STAFF_STEP_UP_OPS`. */
export function adminClosureRefundHandlers(refunds: ClosureRefunds): Record<string, Handler> {
  return {
    getAdminClosureRefund: route(async (req) => {
      requireStaff(req);
      return ok(await refunds.read(req.params['id'] ?? '', req.now));
    }),
    proposeAdminClosureRefundResolution: route(async (req) => {
      const by = financeActor(req);
      const key = requireIdempotencyKey(req);
      return created(await refunds.propose(req.params['id'] ?? '', req.body, key, by, req.now));
    }),
    approveAdminClosureRefundResolution: route(async (req) => {
      const by = financeActor(req);
      requireIdempotencyKey(req);
      const { proposalId } = decision(req.body, ['proposalId']);
      return ok(await refunds.approve(req.params['id'] ?? '', proposalId, by, req.now));
    }),
    rejectAdminClosureRefundResolution: route(async (req) => {
      const by = financeActor(req);
      requireIdempotencyKey(req);
      const { proposalId, reason } = decision(req.body, ['proposalId', 'reason']);
      return ok(await refunds.reject(req.params['id'] ?? '', proposalId, reason, by, req.now));
    }),
  };
}
