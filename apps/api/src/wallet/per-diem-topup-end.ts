// Two finance members end a per-diem load whose top-up the bank did not settle (T-2381, REQ-WAL-016, REQ-WAL-011, REQ-ADM-005). One proposes what
// finance read at the bank, and a different one approves or rejects: `topup_paid` (the bank has the attempt's payment), `paid_by_hand` (it has none
// with that memo, and one that finance made to the per-diem) or `payer_repaid` (it has none, and the payer has the money back).
// A load is taken only when no further bank call can start for it: its stuck case is `dismissed`, or its payment came back, for OPEN_SETTLE_MS. An
// attempt with a payment ref or a refusal stored is ended by the bank's answer alone. No bank call is made here and no journal is posted.
// Approval is ONE transaction. Lock order: the attempt's leg lock, the load's row, the attempt's row, the case, the request's row, the audit chain.
// Under them everything is read again, then the attempt and the load end together with the decision, the cases and the audit entry.
// The loads that wait for finance are listed here too (T-2382), oldest first, each with what finance reads at the bank and with its open proposal.
import { DomainError, isUuidShape, toWire } from '@zuz/domain';
import type { Market } from '@zuz/ports';
import { readsAsAccount, isDay, type FinanceActor } from '../admin/closure-refunds.ts';
import { ownApprovalNote } from '../approvals/own-approval.ts';
import type { ApprovalRequest, ApprovalService } from '../approvals/service.ts';
import type { AuditService } from '../audit/service.ts';
import { iso } from '../dates.ts';
import { isPgError, PG, type Database, type SqlClient } from '../db.ts';
import { getMarker } from '../ops/workflow-marker.ts';
import { TransferService, type Transfer } from '../transfers/service.ts';
import type { TransferState } from '../transfers/state-machine.ts';
import { returnedCaseKey, topUpMissingKey } from './load-cases.ts';
import { OPEN_SETTLE_MS } from './member-accounts.ts';
import { legMemo, lockLeg, PAYMENT_REF, REJECTION_MARKER } from './per-diem-leg.ts';
import { attemptsOf, ENROLMENT_MARKER, isPerDiemRail, perDiemRailSql, RETURNED_MARKER, topUpCaseKey, topUpKey, topUpNote, type Attempt } from './per-diem-topup.ts';

export const TOPUP_END_KIND = 'topup_end';
/** The failure code of an attempt that finance read the bank has no payment for. */
const NOT_PAID = 'NOT_PAID';
/** The failure code of a load whose payer was repaid, where no return of the payment is stored. */
const PAYER_REPAID = 'PAYER_REPAID';
const MAX_REFERENCE = 64;
const MAX_REASON = 500;
const REFERENCE_SHAPE = /^[\p{L}0-9 ./-]+$/u;
/** Where a day of the bank is read. */
const ZONES: Record<Market, string> = { IL: 'Asia/Jerusalem', US: 'America/New_York' };
const OUTCOMES = ['topup_paid', 'paid_by_hand', 'payer_repaid'] as const;
const SAYS: Record<TopUpEndOutcome, string> = { topup_paid: 'the top-up is at the bank', paid_by_hand: 'paid to the per-diem by hand', payer_repaid: 'the payer was repaid' };

export type TopUpEndOutcome = (typeof OUTCOMES)[number];
export interface TopUpEndProposal {
  outcome: TopUpEndOutcome;
  reference?: string;
  paidOn?: string;
}
/** What the request's payload holds; `transferId` is the load, `attempt` the number of its last attempt when one was marked. */
interface Stored extends TopUpEndProposal {
  transferId: string;
  attempt?: number;
}

export interface TopUpEnd extends TopUpEndProposal {
  id: string;
  loadId: string;
  attempt?: number;
  status: ApprovalRequest['status'];
  approvals: number;
  required: number;
  requestedBy: string;
  expiresAt: string;
  loadState: TransferState;
}

/** A `pending` load on the per-diem rail that waits for finance, as staff read it. */
export interface TopUpEndLoad {
  id: string;
  amount: ReturnType<typeof toWire>;
  createdAt: string;
  /** What the top-up was to send: the last attempt's amount, or the one its case holds. */
  topUp?: ReturnType<typeof toWire>;
  attempt?: { number: number; state?: TransferState; memo: string };
  returned: boolean;
  returnCode?: string;
  /** A payment ref or a refusal of the bank is stored: the bank's answer ends the load. */
  onlyBankCanEnd: boolean;
  endableFrom?: string;
  proposal?: TopUpEnd;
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

/** From when a load may be ended: OPEN_SETTLE_MS after the earlier of its return and its dismissal; `undefined` when neither has a time. */
function endableFrom(...stored: (string | Date | null | undefined)[]): Date | undefined {
  const times = stored.flatMap((at) => (at ? [new Date(at).getTime()] : []));
  return times.length > 0 ? new Date(Math.min(...times) + OPEN_SETTLE_MS) : undefined;
}

/** Whether the bank's answer on an attempt's transfer is stored: a payment ref or a refusal. */
const bankAnswered = async (db: SqlClient, transferId: string): Promise<boolean> =>
  (await db.query('select 1 from ops.external_ref where entity_type = $1 and entity_id = $2', [PAYMENT_REF, transferId])).rows.length > 0 || (await getMarker(db, REJECTION_MARKER, transferId)) !== undefined;

const refuse = (reason: string, message: string): never => {
  throw new DomainError('IDEMPOTENCY_CONFLICT', message, { reason });
};
const invalid = (message: string): never => {
  throw new DomainError('VALIDATION_FAILED', message);
};
const onTx = (tx: SqlClient): Database => ({ query: tx.query, transaction: async (fn) => fn(tx) });

/** The request body as a proposal, checked for shape. */
function parseProposal(body: unknown): TopUpEndProposal {
  const { outcome, reference, paidOn, ...rest } = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
  if (Object.keys(rest).length > 0) invalid('A proposal takes outcome, reference and paidOn alone');
  const known = OUTCOMES.find((o) => o === outcome) ?? invalid(`outcome must be one of ${OUTCOMES.join(', ')}`);
  if (known === 'payer_repaid' && reference === undefined && paidOn === undefined) return { outcome: known };
  const text = typeof reference === 'string' ? reference.trim() : '';
  if (text.length > MAX_REFERENCE || !REFERENCE_SHAPE.test(text) || !/[\p{L}0-9]/u.test(text)) invalid(`reference is 1 to ${MAX_REFERENCE} letters, digits, spaces, dots, hyphens and slashes`);
  if (readsAsAccount(text)) invalid('reference must not be an account or card number');
  if (typeof paidOn !== 'string' || !isDay(paidOn)) return invalid('paidOn is the day it was paid, as yyyy-mm-dd');
  return { outcome: known, reference: text, paidOn };
}

export class TopUpEnds {
  private readonly db: Database;
  private readonly approvals: ApprovalService;
  private readonly audit: AuditService;
  private readonly transfers: TransferService;
  constructor(d: { db: Database; approvals: ApprovalService; audit: AuditService; transfers: TransferService }) {
    this.db = d.db;
    this.approvals = d.approvals;
    this.audit = d.audit;
    this.transfers = d.transfers;
  }

  /**
   * This market's `pending` rail loads whose stuck case is dismissed or whose payment came back, oldest first: those `judge` does not refuse as
   * one a bank call can still start for. A load it refuses for another reason is listed too.
   */
  async waiting(cursor: string | undefined, limit: number, now: Date): Promise<{ items: TopUpEndLoad[]; nextCursor?: string }> {
    const after = decodeCursor(cursor);
    const r = await this.db.query<{ id: string; return_code: string | null; returned_at: string | Date | null; dismissed_at: string | Date | null; case_minor: string | null; proposal_id: string | null }>(
      `select t.id::text as id, r.value as return_code, r.created_at as returned_at, c.payload->'amount'->>'minor' as case_minor,
              case when c.status = 'dismissed' then c.decided_at end as dismissed_at,
              (select a.id::text from ops.approval_request a
                where a.kind = $3 and a.payload->>'transferId' = t.id::text and a.status in ('pending', 'awaiting_second_approval') and a.expires_at > $4
                order by a.created_at desc, a.id desc limit 1) as proposal_id
         from ops.transfer t
         left join ops.workflow_marker r on r.kind = $5 and r.subject_id = t.id and r.seq = 0
         left join ops.case c on c.dedupe_key = $6 || t.id::text
        where t.market = $1 and t.kind = 'load' and t.state = 'pending' and ${perDiemRailSql('t.id')}
          and (r.subject_id is not null or c.status = 'dismissed')
          and ($7::timestamptz is null or (t.created_at, t.id) > ($7::timestamptz, $8::uuid))
        order by t.created_at, t.id limit $2`,
      [this.transfers.market, limit + 1, TOPUP_END_KIND, now, RETURNED_MARKER, topUpCaseKey(''), after?.at ?? null, after?.id ?? null],
    );
    const items: TopUpEndLoad[] = [];
    for (const row of r.rows.slice(0, limit)) {
      const load = (await this.transfers.get(row.id))!;
      const last = (await attemptsOf(this.db, row.id)).at(-1);
      const t = last?.transfer;
      const onlyBankCanEnd = !!t && t.state !== 'failed' && (await bankAnswered(this.db, t.id));
      const from = onlyBankCanEnd ? undefined : endableFrom(row.returned_at, row.dismissed_at);
      // The top-up is in dollars, as `attemptsOf` reads it.
      const topUp = last?.amount ?? (row.case_minor ? { minor: BigInt(row.case_minor), currency: 'USD' as const } : undefined);
      const open = row.proposal_id ? await this.approvals.get(row.proposal_id) : undefined;
      items.push({
        id: load.id,
        amount: toWire(load.amount),
        createdAt: iso(load.createdAt),
        ...(topUp ? { topUp: toWire(topUp) } : {}),
        ...(last ? { attempt: { number: last.n, ...(t ? { state: t.state } : {}), memo: legMemo(topUpKey(load.id, last.n)) } } : {}),
        returned: row.return_code !== null,
        ...(row.return_code !== null ? { returnCode: row.return_code } : {}),
        onlyBankCanEnd,
        ...(from ? { endableFrom: iso(from) } : {}),
        ...(open ? { proposal: await this.view(open) } : {}),
      });
    }
    const end = r.rows.length > limit ? items.at(-1) : undefined;
    return { items, ...(end ? { nextCursor: encodeCursor({ at: end.createdAt, id: end.id }) } : {}) };
  }

  /** Finance proposes an outcome. Idempotent per key: a replay returns the same request and writes nothing. */
  async propose(loadId: string, body: unknown, idempotencyKey: string, by: FinanceActor, now: Date): Promise<TopUpEnd> {
    const asked = parseProposal(body);
    const load = await this.loadOf(loadId);
    const subject = `topup-end:${idempotencyKey}`;
    const made = await this.db.transaction(async (tx) => {
      await tx.query('select pg_advisory_xact_lock(hashtextextended($1::text, 0))', [subject]);
      await tx.query('select 1 from ops.transfer where id = $1 for update', [load.id]);
      const prior = await this.approvals.find(TOPUP_END_KIND, subject, tx);
      if (prior) {
        const was = prior.payload as unknown as Stored;
        const same = was.transferId === load.id && was.outcome === asked.outcome && was.reference === asked.reference && was.paidOn === asked.paidOn;
        if (prior.requestedBy !== by.partyId || !same) refuse('key_used', 'This Idempotency-Key was used for another proposal');
        return prior;
      }
      const { last } = await this.judge(tx, load.id, asked, now);
      if (asked.paidOn !== undefined) this.requireDay(asked.paidOn, load, now);
      const open = await tx.query<{ id: string; expires_at: string | Date }>(
        `select id::text as id, expires_at from ops.approval_request where kind = $1 and payload->>'transferId' = $2 and status in ('pending','awaiting_second_approval')`,
        [TOPUP_END_KIND, load.id],
      );
      for (const r of open.rows) {
        if (new Date(r.expires_at).getTime() > now.getTime()) refuse('proposal_open', 'A proposal for this load is open: it is approved or rejected first');
        await this.approvals.expire(r.id, now, tx);
      }
      const stored: Stored = { transferId: load.id, ...asked, ...(last ? { attempt: last.n } : {}) };
      const request = await this.approvals.request({ kind: TOPUP_END_KIND, subject, scope: 'platform', requestedBy: by, payload: { ...stored } }, now, { tx });
      await this.written('propose', request, by, SAYS[asked.outcome], now, tx);
      return request;
    });
    return this.view(made);
  }

  /** The second finance member's approval ends the attempt and the load. A repeat writes nothing more. */
  async approve(loadId: string, proposalId: unknown, by: FinanceActor, now: Date): Promise<TopUpEnd> {
    const { req, load } = await this.named(loadId, proposalId);
    if (req.status === 'approved') {
      if (by.role !== 'finance' || (by.partyId === req.requestedBy && !this.approvals.mayApproveOwn(req, by))) throw new DomainError('FORBIDDEN', 'A different finance member decides this proposal');
      return this.view(req);
    }
    const stored = req.payload as unknown as Stored;
    // An expiry is written on its own, so that the refusal below does not roll it back.
    if (new Date(req.expiresAt).getTime() <= now.getTime()) await this.approvals.expire(req.id, now);
    const key = topUpKey(load.id, stored.attempt ?? 1);
    try {
      await this.db.transaction(async (tx) => {
        await lockLeg(tx, key);
        await tx.query('select 1 from ops.transfer where id = $1 for update', [load.id]);
        await tx.query('select 1 from ops.transfer where idempotency_key = $1 for update', [key]);
        await tx.query('select 1 from ops.case where dedupe_key = $1 for update', [topUpCaseKey(load.id)]);
        const decided = await this.approvals.decide(req.id, by, 'approve', now, { expectedKind: TOPUP_END_KIND, tx });
        // A request that still waits for another approval (T-2124) ends nothing; the decision and its audit entry are kept.
        if (decided.status === 'approved') await this.end(tx, load, stored, req.id, by, now);
        await this.written('approve', decided, by, SAYS[stored.outcome], now, tx);
      });
    } catch (e) {
      // The attempt's transfer was inserted by another run meanwhile: the insert here failed and nothing of the end is kept.
      if (isPgError(e, PG.UNIQUE_VIOLATION) || isPgError(e, '25P02')) refuse('changed', 'The top-up changed; read the load again');
      throw e;
    }
    return this.view(req);
  }

  /** A different finance member refuses; the load, its attempt and its case stay as they are. */
  async reject(loadId: string, proposalId: unknown, reason: unknown, by: FinanceActor, now: Date): Promise<TopUpEnd> {
    const { req, load } = await this.named(loadId, proposalId);
    const why = typeof reason === 'string' ? reason.trim() : '';
    if (!why || why.length > MAX_REASON) invalid(`reason is required, at most ${MAX_REASON} characters`);
    if (readsAsAccount(why)) invalid('reason must not quote an account or card number');
    if (new Date(req.expiresAt).getTime() <= now.getTime()) await this.approvals.expire(req.id, now);
    await this.db.transaction(async (tx) => {
      await tx.query('select 1 from ops.transfer where id = $1 for update', [load.id]);
      const decided = await this.approvals.decide(req.id, by, 'reject', now, { expectedKind: TOPUP_END_KIND, reason: why, tx });
      await this.written('reject', decided, by, why, now, tx);
    });
    return this.view(req);
  }

  /** The load and its last attempt, when `asked` may end them now; 409 with a `reason` otherwise. */
  private async judge(tx: SqlClient, loadId: string, asked: TopUpEndProposal, now: Date): Promise<{ last: Attempt | undefined; returned: string | undefined }> {
    if (!(await isPerDiemRail(tx, loadId))) refuse('not_per_diem', 'This load is not on the per-diem rail');
    if ((await this.transfers.get(loadId, tx))?.state !== 'pending') refuse('not_pending', 'This load is not waiting for its top-up');

    const returned = (await tx.query<{ value: string; created_at: string | Date }>('select value, created_at from ops.workflow_marker where kind = $1 and subject_id = $2 and seq = 0', [RETURNED_MARKER, loadId])).rows[0];
    const stuck = (await tx.query<{ status: string; decided_at: string | Date | null }>('select status, decided_at from ops.case where dedupe_key = $1', [topUpCaseKey(loadId)])).rows[0];
    const dismissed = stuck?.status === 'dismissed';
    if (!returned && !dismissed) refuse('bank_call_may_start', 'A bank call for this top-up can still start: its case is dismissed first');
    // A call under way when it was stored has ended by now.
    const from = endableFrom(returned?.created_at, dismissed ? stuck.decided_at : undefined);
    if (!from || now.getTime() < from.getTime()) refuse('too_soon', 'A bank call may still be under way; try again in a few minutes');

    const last = (await attemptsOf(tx, loadId)).at(-1);
    const t = last?.transfer;
    if (t) {
      const row = (await this.transfers.get(t.id, tx))!;
      if (row.kind !== 'topup' || row.note !== topUpNote(await getMarker(tx, ENROLMENT_MARKER, loadId), loadId, last.home)) refuse('key_conflict', 'The key of this attempt names another transfer');
      if (t.state !== 'failed') {
        if (t.state !== 'created' && t.state !== 'submitted') refuse('attempt_ended', 'The top-up has its outcome: the load goes on by itself');
        if (await bankAnswered(tx, t.id)) refuse('bank_answered', 'The bank answered this top-up: it is read to its end from that answer');
      }
    }
    if (asked.outcome === 'topup_paid' && t?.state !== 'submitted') refuse('no_submitted_attempt', 'No attempt of this load was sent to the bank and waits for its answer');
    if (asked.outcome === 'paid_by_hand' && returned) refuse('payment_returned', 'The payment of this load came back');
    if (asked.outcome === 'payer_repaid' && !returned && asked.reference === undefined) invalid('reference and paidOn say how and when the payer was repaid');
    return { last, returned: returned?.value };
  }

  /** Writes the end on the approval's transaction, which holds the locks. */
  private async end(tx: SqlClient, load: Transfer, stored: Stored, approvalId: string, by: FinanceActor, now: Date): Promise<void> {
    const { outcome, attempt } = stored;
    const { last, returned } = await this.judge(tx, load.id, stored, now);
    if (last?.n !== attempt) refuse('changed', 'The top-up changed; read the load again');
    const transfers = new TransferService(onTx(tx), this.transfers.market);
    const reason = SAYS[outcome];

    if (last && last.transfer?.state !== 'failed') {
      // One that was marked and has no transfer gets it here, so that a leg that comes later finds it ended.
      const note = topUpNote(await getMarker(tx, ENROLMENT_MARKER, load.id), load.id, last.home);
      const t = last.transfer ?? (await transfers.create({ idempotencyKey: topUpKey(load.id, last.n), kind: 'topup', toPartyId: load.toPartyId!, amount: last.amount, note }, now));
      if (outcome === 'topup_paid') await transfers.apply(t.id, 'settle', now, { reason });
      else if (t.state !== 'failed') await transfers.apply(t.id, 'fail', now, { failureCode: NOT_PAID, reason });
    }
    if (outcome === 'payer_repaid') await transfers.apply(load.id, 'fail', now, { failureCode: returned ?? PAYER_REPAID, reason });
    else await transfers.apply(load.id, 'settle', now, { reason });

    // A repaid payer closes the case of the returned payment too; after the other two it keeps its own decision.
    const cases = [topUpCaseKey(load.id), topUpMissingKey(load.id), ...(outcome === 'payer_repaid' ? [returnedCaseKey(load.id)] : [])];
    await tx.query(
      `update ops.case set status = 'resolved', decided_by = $2, decided_at = $3, decision_note = $4, resolved_at = $3, resolved_by = $5::uuid, resolution = $4
        where dedupe_key = any($1::text[]) and status in ('open', 'investigating')`,
      [cases, by.subject, now, `${outcome} (approval ${approvalId})`, by.partyId],
    );
  }

  private async written(what: 'propose' | 'approve' | 'reject', req: ApprovalRequest, by: FinanceActor, reason: string, now: Date, tx: SqlClient): Promise<void> {
    const stored = req.payload as unknown as Stored;
    await this.audit.record({ actorId: by.partyId, actorRole: by.role, action: `topup_end.${what}`, subject: `transfer:${stored.transferId}`, reason, payload: { approvalId: req.id, ...stored, status: req.status, requestedBy: req.requestedBy, ...(what === 'approve' ? ownApprovalNote(req.requestedBy, by) : {}) } }, now, onTx(tx));
  }

  /** This market's load. */
  private async loadOf(loadId: string): Promise<Transfer> {
    const found = isUuidShape(loadId)
      ? (await this.db.query<{ id: string }>(`select id::text as id from ops.transfer where id = $1 and market = $2 and kind = 'load'`, [loadId, this.transfers.market])).rows[0]
      : undefined;
    if (!found) throw new DomainError('NOT_FOUND', 'Load not found');
    return (await this.transfers.get(found.id))!;
  }

  /** Not in the future, and not before the day of the load. */
  private requireDay(paidOn: string, load: Transfer, now: Date): void {
    const format = new Intl.DateTimeFormat('en-CA', { timeZone: ZONES[this.transfers.market], year: 'numeric', month: '2-digit', day: '2-digit' });
    if (paidOn > format.format(now) || paidOn < format.format(new Date(load.createdAt))) invalid('paidOn is a day from the day of the load to today');
  }

  /** The proposal a decision names, when it is one of this load's. */
  private async named(loadId: string, proposalId: unknown): Promise<{ req: ApprovalRequest; load: Transfer }> {
    if (typeof proposalId !== 'string' || !isUuidShape(proposalId)) return invalid('proposalId names the proposal being decided');
    const load = await this.loadOf(loadId);
    const req = await this.approvals.get(proposalId);
    if (req?.kind !== TOPUP_END_KIND || (req.payload as unknown as Stored).transferId !== load.id) throw new DomainError('NOT_FOUND', 'Proposal not found');
    return { req, load };
  }

  /** The request as staff read it back, field by field. */
  private async view(req: ApprovalRequest): Promise<TopUpEnd> {
    const q = (await this.approvals.get(req.id)) ?? req;
    const { transferId, outcome, reference, paidOn, attempt } = q.payload as unknown as Stored;
    return { id: q.id, loadId: transferId, outcome, ...(reference ? { reference } : {}), ...(paidOn ? { paidOn } : {}), ...(attempt ? { attempt } : {}), status: q.status, approvals: q.approvals, required: q.required, requestedBy: q.requestedBy, expiresAt: iso(q.expiresAt), loadState: (await this.transfers.get(transferId))!.state };
  }
}
