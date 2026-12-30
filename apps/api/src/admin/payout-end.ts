// Two finance members end a payout that is held as unconfirmed (T-2163, REQ-PO-002, REQ-ADM-002, REQ-ADM-005, REQ-LED-001): the bank did not
// give its outcome. One proposes what finance found at the bank, and a different one approves or rejects. The proposal counts as the first of
// the two approvals; one proposal is open per payout, and a decision names the one it was made on.
// Approval ends the payout in ONE transaction with the decision, the journals, the case and the audit entry (the writes are
// `PayoutService.endByHand`'s, which reads the payout again under its row's lock): `paid` settles it over its payout journal, `not_paid` gives
// its money back to the account it came from and fails it. The payer's notice of a failure follows the commit, once.
// No account number is taken: a reference or a reason that reads as an IBAN or a card number is refused, and a refusal never quotes what was sent.
// The held payouts are listed here too (T-2164), oldest first, each with what is asked of the bank and with its open proposal. An answer
// shows the last four characters of the account and no name; the payout's note, which the payer wrote, is not read.
// Lock order: the Idempotency-Key, then `PayoutService.lockForEndByHand`'s, the request's row, the case's row, the balance rows, the audit chain.
import { DomainError, isUuidShape, toWire } from '@zuz/domain';
import type { Market } from '@zuz/ports';
import { ownApprovalNote } from '../approvals/own-approval.ts';
import type { ApprovalRequest, ApprovalService } from '../approvals/service.ts';
import type { AuditService } from '../audit/service.ts';
import { iso } from '../dates.ts';
import type { Database, SqlClient } from '../db.ts';
import { noticeNotSent } from '../notify/tell.ts';
import { FAILED_TEMPLATE, HELD_CASE, PAYOUT_END_KIND, type PayoutService, type PayoutState } from '../payouts/service.ts';
import type { Transfer, TransferService } from '../transfers/service.ts';
import { isDay, readsAsAccount, type FinanceActor } from './closure-refunds.ts';

const MAX_REFERENCE = 64;
const MAX_REASON = 500;
const REFERENCE_SHAPE = /^[\p{L}0-9 ./-]+$/u;
/** Where a day of the bank is read. */
const ZONES: Record<Market, string> = { IL: 'Asia/Jerusalem', US: 'America/New_York' };
/** The held payout's cases a hand-made end resolves: its own, and those of their own key (`PayoutService.openHeldCase`). */
const CASE_SUFFIXES = ['', ':stopped', ':not_allowed', ':account_closed'];

export type Outcome = 'paid' | 'not_paid';
export type Proposal = { outcome: 'not_paid' } | { outcome: 'paid'; reference: string; paidOn: string };

export interface HeldPayout {
  id: string;
  payerKind: 'member' | 'institution';
  amount: ReturnType<typeof toWire>;
  ibanLast4?: string;
  state: PayoutState;
  createdAt: string;
  heldAt: string;
  /** The key the payout was sent under: what the bank is asked by. */
  payoutKey: string;
  /** The bank's own id of the payout, when one is recorded. */
  bankReference?: string;
  proposal?: PayoutEnd;
}

/** A place in the list: the last row's time and id. */
interface Place {
  at: string;
  id: string;
}
const encodeCursor = (p: Place): string => Buffer.from(JSON.stringify(p)).toString('base64url');
function decodeCursor(raw: string | undefined): Place | undefined {
  if (!raw) return undefined;
  try {
    const { at, id } = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as { at?: unknown; id?: unknown };
    if (typeof at === 'string' && typeof id === 'string' && /^[1-9]\d{3}-/.test(at) && iso(at) === at && isUuidShape(id)) return { at, id };
  } catch {
    // fall through
  }
  throw new DomainError('VALIDATION_FAILED', 'cursor is not one this API gave');
}

/** What the request's payload holds. */
interface Stored {
  transferId: string;
  outcome: Outcome;
  reference?: string;
  paidOn?: string;
}

export interface PayoutEnd {
  id: string;
  payoutId: string;
  outcome: Outcome;
  reference?: string;
  paidOn?: string;
  status: ApprovalRequest['status'];
  approvals: number;
  required: number;
  requestedBy: string;
  expiresAt: string;
  payoutState: PayoutState;
}

const refuse = (message: string): never => {
  throw new DomainError('IDEMPOTENCY_CONFLICT', message);
};
const invalid = (message: string): never => {
  throw new DomainError('VALIDATION_FAILED', message);
};

/** The request body as a proposal, checked for shape. */
function parseProposal(body: unknown): Proposal {
  const b = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
  const { outcome, reference, paidOn, ...rest } = b;
  if (Object.keys(rest).length > 0) invalid('A proposal takes outcome, reference and paidOn alone');
  if (outcome === 'not_paid') {
    if (reference !== undefined || paidOn !== undefined) invalid('A payout that was not paid takes no reference and no day');
    return { outcome };
  }
  if (outcome !== 'paid') return invalid('outcome must be paid or not_paid');
  const text = typeof reference === 'string' ? reference.trim() : '';
  if (text.length > MAX_REFERENCE || !REFERENCE_SHAPE.test(text) || !/[\p{L}0-9]/u.test(text)) invalid(`reference is 1 to ${MAX_REFERENCE} letters, digits, spaces, dots, hyphens and slashes`);
  if (readsAsAccount(text)) invalid('reference must not be an account or card number');
  if (typeof paidOn !== 'string' || !isDay(paidOn)) return invalid('paidOn is the day it was paid, as yyyy-mm-dd');
  return { outcome, reference: text, paidOn };
}

export class PayoutEnds {
  private readonly db: Database;
  private readonly approvals: ApprovalService;
  private readonly audit: AuditService;
  private readonly payouts: PayoutService;
  private readonly transfers: TransferService;
  constructor(d: { db: Database; approvals: ApprovalService; audit: AuditService; payouts: PayoutService; transfers: TransferService }) {
    this.db = d.db;
    this.approvals = d.approvals;
    this.audit = d.audit;
    this.payouts = d.payouts;
    this.transfers = d.transfers;
  }

  /**
   * This market's payouts held as unconfirmed and not ended, oldest first: those `requireEndByHand` reads as waiting. The hold mark and the
   * payee's marker are the payout service's (`payout_unconfirmed`, `payout_payee`; an older payout's payee is an `ops.external_ref` row).
   */
  async held(cursor: string | undefined, limit: number, now: Date): Promise<{ items: HeldPayout[]; nextCursor?: string }> {
    const after = decodeCursor(cursor);
    const r = await this.db.query<{ id: string; held_at: string | Date; institution: boolean; iban_last4: string | null; bank_reference: string | null; proposal_id: string | null }>(
      `select t.id::text as id, m.created_at as held_at, p.iban_last4,
              exists (select 1 from org.institution i where i.id = t.from_party_id) as institution,
              (select b.external_id from ops.external_ref b where b.entity_type = 'transfer' and b.entity_id = t.id order by b.provider limit 1) as bank_reference,
              (select a.id::text from ops.approval_request a
                where a.kind = $3 and a.payload->>'transferId' = t.id::text and a.status in ('pending', 'awaiting_second_approval') and a.expires_at > $4
                order by a.created_at desc, a.id desc limit 1) as proposal_id
         from ops.workflow_marker m
         join ops.transfer t on t.id = m.subject_id
         left join ops.workflow_marker x on x.kind = 'payout_payee' and x.subject_id = t.id and x.seq = 0
         left join ops.external_ref o on x.subject_id is null and o.entity_type = 'payee' and o.provider = 'payee' and o.entity_id = t.id
         left join ops.payee p on p.id::text = coalesce(x.value, split_part(o.external_id, ':', 1))
        where m.kind = 'payout_unconfirmed' and m.seq = 0 and t.market = $1 and t.kind = 'payout' and t.state in ('submitted', 'pending')
          and ($5::timestamptz is null or (t.created_at, t.id) > ($5::timestamptz, $6::uuid))
        order by t.created_at, t.id limit $2`,
      [this.transfers.market, limit + 1, PAYOUT_END_KIND, now, after?.at ?? null, after?.id ?? null],
    );
    const items: HeldPayout[] = [];
    for (const row of r.rows.slice(0, limit)) {
      const t = (await this.transfers.get(row.id))!;
      const open = row.proposal_id ? await this.approvals.get(row.proposal_id) : undefined;
      items.push({
        id: t.id,
        payerKind: row.institution ? 'institution' : 'member',
        amount: toWire(t.amount),
        ...(row.iban_last4 ? { ibanLast4: row.iban_last4 } : {}),
        state: (await this.payouts.view(t)).state,
        createdAt: iso(t.createdAt),
        heldAt: iso(row.held_at),
        payoutKey: t.idempotencyKey,
        ...(row.bank_reference ? { bankReference: row.bank_reference } : {}),
        ...(open ? { proposal: await this.view(open) } : {}),
      });
    }
    const last = r.rows.length > limit ? items.at(-1) : undefined;
    return { items, ...(last ? { nextCursor: encodeCursor({ at: last.createdAt, id: last.id }) } : {}) };
  }

  /** Finance proposes an outcome. Idempotent per key: a replay returns the same request and writes nothing. */
  async propose(payoutId: string, body: unknown, idempotencyKey: string, by: FinanceActor, now: Date): Promise<PayoutEnd> {
    const asked = parseProposal(body);
    const payout = await this.payoutOf(payoutId);
    const subject = `payout-end:${idempotencyKey}`;
    const made = await this.db.transaction(async (tx) => {
      await tx.query('select pg_advisory_xact_lock(hashtextextended($1::text, 0))', [subject]);
      await this.payouts.lockForEndByHand(tx, payout);
      const prior = await this.approvals.find(PAYOUT_END_KIND, subject, tx);
      if (prior) {
        const was = prior.payload as unknown as Stored;
        const same = was.transferId === payout.id && was.outcome === asked.outcome && (asked.outcome === 'not_paid' || (was.reference === asked.reference && was.paidOn === asked.paidOn));
        if (prior.requestedBy !== by.partyId || !same) refuse('This Idempotency-Key was used for another proposal');
        return prior;
      }
      await this.payouts.requireEndByHand(tx, payout, asked.outcome);
      if (asked.outcome === 'paid') this.requireDay(asked.paidOn, payout, now);
      const open = await tx.query<{ id: string; expires_at: string | Date }>(
        `select id::text as id, expires_at from ops.approval_request where kind = $1 and payload->>'transferId' = $2 and status in ('pending','awaiting_second_approval')`,
        [PAYOUT_END_KIND, payout.id],
      );
      for (const r of open.rows) {
        if (new Date(r.expires_at).getTime() > now.getTime()) refuse('A proposal for this payout is open: it is approved or rejected first');
        await this.approvals.expire(r.id, now, tx);
      }
      const stored: Stored = { transferId: payout.id, ...asked };
      const request = await this.approvals.request({ kind: PAYOUT_END_KIND, subject, scope: 'platform', requestedBy: by, payload: { ...stored } }, now, { tx });
      await this.written('propose', request, by, asked.outcome === 'paid' ? 'paid at the bank' : 'not paid at the bank', now, tx);
      return request;
    });
    return this.view(made);
  }

  /** The second finance member's approval ends the payout. A repeat moves nothing more, and gives a failure's notice that no run took. */
  async approve(payoutId: string, proposalId: unknown, by: FinanceActor, now: Date): Promise<PayoutEnd> {
    const { req, payout } = await this.named(payoutId, proposalId);
    const { outcome } = req.payload as unknown as Stored;
    if (req.status === 'approved') {
      if (by.role !== 'finance' || (by.partyId === req.requestedBy && !this.approvals.mayApproveOwn(req, by))) throw new DomainError('FORBIDDEN', 'A different finance member decides this proposal');
    } else {
      // An expiry is written on its own, so that the refusal below does not roll it back.
      if (new Date(req.expiresAt).getTime() <= now.getTime()) await this.approvals.expire(req.id, now);
      const ended = await this.db.transaction(async (tx) => {
        await this.payouts.lockForEndByHand(tx, payout);
        const decided = await this.approvals.decide(req.id, by, 'approve', now, { expectedKind: PAYOUT_END_KIND, tx });
        // A request that still waits for another approval (T-2124) ends nothing; the decision and its audit entry are kept.
        if (decided.status === 'approved') {
          await this.payouts.endByHand(tx, payout, outcome, now);
          await tx.query(
            `update ops.case set status = 'resolved', decided_by = $2, decided_at = $3, decision_note = $4, resolved_at = $3, resolved_by = $5::uuid, resolution = $4
              where dedupe_key = any($1::text[]) and status in ('open', 'investigating')`,
            [CASE_SUFFIXES.map((s) => `${HELD_CASE}:${payout.id}${s}`), by.subject, now, `${outcome} (approval ${req.id})`, by.partyId],
          );
        }
        await this.written('approve', decided, by, outcome === 'paid' ? 'paid at the bank' : 'not paid at the bank', now, tx);
        return decided.status === 'approved';
      });
      if (!ended) return this.view(req);
    }
    // The end has committed: a notice that fails does not turn it into an error, and one not taken is the sweep's.
    if (outcome === 'not_paid') await this.payouts.tellFailed((await this.transfers.get(payout.id))!, now).catch(() => noticeNotSent(FAILED_TEMPLATE));
    return this.view(req);
  }

  /** A different finance member refuses; the payout and its case stay as they are. */
  async reject(payoutId: string, proposalId: unknown, reason: unknown, by: FinanceActor, now: Date): Promise<PayoutEnd> {
    const { req, payout } = await this.named(payoutId, proposalId);
    const why = typeof reason === 'string' ? reason.trim() : '';
    if (!why || why.length > MAX_REASON) invalid(`reason is required, at most ${MAX_REASON} characters`);
    if (readsAsAccount(why)) invalid('reason must not quote an account or card number');
    if (new Date(req.expiresAt).getTime() <= now.getTime()) await this.approvals.expire(req.id, now);
    await this.db.transaction(async (tx) => {
      await this.payouts.lockForEndByHand(tx, payout);
      const decided = await this.approvals.decide(req.id, by, 'reject', now, { expectedKind: PAYOUT_END_KIND, reason: why, tx });
      await this.written('reject', decided, by, why, now, tx);
    });
    return this.view(req);
  }

  private async written(what: 'propose' | 'approve' | 'reject', req: ApprovalRequest, by: FinanceActor, reason: string, now: Date, tx: SqlClient): Promise<void> {
    const stored = req.payload as unknown as Stored;
    const inTransaction: Database = { query: tx.query, transaction: async (fn) => fn(tx) };
    await this.audit.record({ actorId: by.partyId, actorRole: by.role, action: `payout_end.${what}`, subject: `transfer:${stored.transferId}`, reason, payload: { approvalId: req.id, ...stored, status: req.status, requestedBy: req.requestedBy, ...(what === 'approve' ? ownApprovalNote(req.requestedBy, by) : {}) } }, now, inTransaction);
  }

  /** This market's payout. */
  private async payoutOf(payoutId: string): Promise<Transfer> {
    const found = isUuidShape(payoutId)
      ? (await this.db.query<{ id: string }>(`select id::text as id from ops.transfer where id = $1 and market = $2 and kind = 'payout'`, [payoutId, this.transfers.market])).rows[0]
      : undefined;
    if (!found) throw new DomainError('NOT_FOUND', 'Payout not found');
    return (await this.transfers.get(found.id))!;
  }

  /** Not in the future, and not before the day of the payout. */
  private requireDay(paidOn: string, payout: Transfer, now: Date): void {
    const format = new Intl.DateTimeFormat('en-CA', { timeZone: ZONES[this.transfers.market], year: 'numeric', month: '2-digit', day: '2-digit' });
    if (paidOn > format.format(now) || paidOn < format.format(new Date(payout.createdAt))) invalid('paidOn is a day from the day of the payout to today');
  }

  /** The proposal a decision names, when it is one of this payout's: a replaced one is found too, and the approvals service refuses it. */
  private async named(payoutId: string, proposalId: unknown): Promise<{ req: ApprovalRequest; payout: Transfer }> {
    if (typeof proposalId !== 'string' || !isUuidShape(proposalId)) return invalid('proposalId names the proposal being decided');
    const payout = await this.payoutOf(payoutId);
    const req = await this.approvals.get(proposalId);
    if (req?.kind !== PAYOUT_END_KIND || (req.payload as unknown as Stored).transferId !== payout.id) throw new DomainError('NOT_FOUND', 'Proposal not found');
    return { req, payout };
  }

  /** The request as staff read it back, field by field. */
  private async view(req: ApprovalRequest): Promise<PayoutEnd> {
    const q = (await this.approvals.get(req.id)) ?? req;
    const { transferId, outcome, reference, paidOn } = q.payload as unknown as Stored;
    return { id: q.id, payoutId: transferId, outcome, ...(reference ? { reference } : {}), ...(paidOn ? { paidOn } : {}), status: q.status, approvals: q.approvals, required: q.required, requestedBy: q.requestedBy, expiresAt: iso(q.expiresAt), payoutState: (await this.payouts.view((await this.transfers.get(transferId))!)).state };
  }
}
