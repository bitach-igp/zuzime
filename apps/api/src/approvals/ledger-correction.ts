// A ledger correction (T-0685, REQ-LED-001, REQ-ADM-002): finance proposes reversing one journal, two OTHER finance
// users approve it (the proposer's own approval never counts), and the second approval posts ONE reversing journal under
// the key `{approvalId}:reverse`. The ledger stays insert-only: the reversal is a new journal linked by reverses_id.
// The reversal and its audit entry are written in one transaction (T-2113): both stand or neither does.
// On a card hold (T-1899) a correction never leaves the pending account below what is held: the hold is corrected while its clearing
// or release is out of force, that correction is final, and a clearing or release stays out of force once its hold is corrected.
// A journal of a transfer (T-1998) is corrected only once that transfer has ended: while it is open its own steps settle, return or
// release the money. The state is read at the proposal and again under the lock of the transfer's row, in the posting transaction, and a
// refused approval can be repeated after the end. Of an ended transfer the settle or release is corrected before the hold or reserve it pays
// from, and put back in force after it. A conversion's reserve is stricter (T-1968): once any journal has reversed it, it stays returned, so
// a correction of that reversal is refused, and so is one that would put the settlement back in force. Lock order: the transfer's row, then
// the hold's lock when the journal is also a card hold's (the card steps post no transfer id today; both rules apply to one that has both),
// then the balance rows, then the audit chain's lock. One open transfer is the exception (T-1970): the reserve of a `submitted` conversion whose settlement was reversed
// is corrected, because no step of the conversion settles, returns or fails it any more.
// The journals of a load (T-2013) are not corrected while a refund of that load is under way or once it was made (wallet/load-refunds.ts). The
// load's row is the turn: a correction holds it and only reads the refund, never waiting for the refund's row; the create of a closure's refund
// takes the load's row, and its submit the refund's row, then the load's. Each looks there at what the other committed.
// A correction that takes from a member's wallet is posted only while the wallet holds the amount (T-2150). The second approval and the
// reversal are one transaction: when the wallet is short the approval is not recorded either, so the request stays open. Its row is locked
// first, then the `wallet:{id}` locks of the wallets taken from, then the locks above in their order.
// Finance lists every correction with its state (T-1808).
// The plan's monthly card allowance follows a card hold's money (T-2261), in the reversal's transaction: correcting the hold takes it off the
// counter, correcting its release counts it again, and putting that release back takes it off again.
import { DomainError, isUuidShape, type Currency } from '@zuz/domain';
import { requireStaff } from '../admin/staff-token.ts';
import type { AuditService } from '../audit/service.ts';
import { EntitlementService } from '../billing/entitlements.ts';
import { PlanService } from '../billing/plans.ts';
import { CLEARING_JOURNAL_KIND, correctionReturnKey, lockHold, RELEASE_JOURNAL_KIND, releaseReturnKey } from '../cards/settlement.ts';
import type { Database, SqlClient } from '../db.ts';
import { created, ok, requireIdempotencyKey, route, type Handler, type HttpRequest } from '../http.ts';
import { inForce, reserveKey, reserveOf, settlementOf } from '../fx/service.ts';
import type { PostgresLedger } from '../ledger/post.ts';
import { holdKey, releaseKey, settleKey } from '../transfers/journal-keys.ts';
import type { TransferKind } from '../transfers/service.ts';
import { TERMINAL_STATES, type TransferState } from '../transfers/state-machine.ts';
import { iso } from '../dates.ts';
import { refundOfLoad } from '../wallet/load-refunds.ts';
import { ownApprovalNote } from './own-approval.ts';
import type { ApprovalRequest, ApprovalService, ApprovalStatus, Approver } from './service.ts';

const subjectOf = (key: string) => `ledger-correction:${key}`;
const reverseKey = (approvalId: string) => `${approvalId}:reverse`;

const inTx = (tx: SqlClient): Database => ({ query: tx.query, transaction: async (fn) => fn(tx) });

const refuse = (message: string): never => {
  throw new DomainError('IDEMPOTENCY_CONFLICT', message);
};

// Whether a journal is in force: the conversion's steps ask it too, so it lives with them (T-1970).
export { inForce };

interface FirstJournal {
  kind: string;
  key: string;
  transfer_id: string | null;
  depth: number;
}

/** The journal a line of corrections stands on, reached from `journalId`, and how many corrections lie between; undefined when there is no such journal. */
async function standsOn(db: SqlClient, journalId: string): Promise<FirstJournal | undefined> {
  const r = await db.query<FirstJournal>(
    `with recursive line as (
       select reverses_id, kind, idempotency_key, transfer_id, 0 as depth from ledger.journal where id = $1
       union all
       select j.reverses_id, j.kind, j.idempotency_key, j.transfer_id, l.depth + 1 from line l join ledger.journal j on j.id = l.reverses_id)
     select kind, idempotency_key as key, transfer_id, depth from line where reverses_id is null`,
    [journalId],
  );
  return r.rows[0];
}

/** What a correction must find true: read on `require`'s client, at the execution after `lock` made it take turns with the steps the rule is about. */
interface Rule {
  lock: (tx: SqlClient) => Promise<void>;
  require: (db: SqlClient) => Promise<void>;
}

/** The rules for correcting `journalId`, in the order of their locks; undefined when there is no such journal. */
async function rulesFor(db: SqlClient, journalId: string): Promise<Rule[] | undefined> {
  const root = await standsOn(db, journalId);
  if (!root) return undefined;
  const hold = await holdRule(db, root);
  return [...(root.transfer_id ? [transferRule(root, root.transfer_id)] : []), ...(hold ? [hold] : [])];
}

/** The journals that move a transfer's money aside, and those that pay it from there. A conversion and a payout key their reserve the same way. */
const ASIDE = { hold: holdKey, reserve: reserveKey };
const OVER = { settle: settleKey, release: releaseKey };
type Steps = Readonly<Record<string, (workflowId: string) => string>>;
const stepOf = (steps: Steps, workflowId: string, key: string): string | undefined => Object.keys(steps).find((s) => steps[s]!(workflowId) === key);

/** The step of `steps` whose journal is posted for this workflow and is in force, or is not; undefined when there is none. */
async function postedStep(db: SqlClient, steps: Steps, workflowId: string, standing: boolean): Promise<string | undefined> {
  const { rows } = await db.query<{ id: string; key: string }>('select id, idempotency_key as key from ledger.journal where idempotency_key = any($1::text[])', [Object.values(steps).map((k) => k(workflowId))]);
  for (const row of rows) if ((await inForce(db, row.id)) === standing) return stepOf(steps, workflowId, row.key);
  return undefined;
}

/**
 * The transfer the first journal belongs to has ended, and a settle or a release is never in force while the hold or the reserve it pays from
 * is not (T-1998): the later journal is corrected first and put back in force last. For a conversion (T-1968) a reserve that any journal has
 * reversed is returned for good: neither it nor its settlement is put back in force. A transfer id that names no row refuses nothing: every
 * step that posts for a transfer reads its row first, so there is none to take turns with. A load that is being refunded or was refunded keeps its
 * journals (T-2013).
 */
const transferRule = (root: FirstJournal, transferId: string): Rule => ({
  lock: async (tx) => {
    await tx.query('select 1 from ops.transfer where id = $1 for update', [transferId]);
  },
  require: async (at) => {
    const t = (await at.query<{ state: TransferState; key: string; kind: TransferKind; member: string | null }>('select state, idempotency_key as key, kind, to_party_id as member from ops.transfer where id = $1', [transferId])).rows[0];
    if (!t) return;
    const conversion = t.kind === 'fx';
    // A correction at an even depth takes the first journal out of force, one at an odd depth puts it back.
    const putsBack = root.depth % 2 === 1;
    const aside = stepOf(ASIDE, t.key, root.key);
    const over = stepOf(OVER, t.key, root.key);
    if (conversion && aside && root.depth > 0) refuse('The correction of a conversion reserve is final');
    // T-1970: an open conversion whose settlement was reversed has no step left that would return its reserve: that correction is its way out.
    const onHold = conversion && aside !== undefined && !putsBack && t.state === 'submitted' && (await settlementOf(at, t.key))?.standing === false;
    if (!TERMINAL_STATES.has(t.state) && !onHold) refuse(`The transfer of this journal is ${t.state} and has not ended: wait for its end, then correct the journal`);
    const refund = t.kind === 'load' ? await refundOfLoad(at, { id: transferId, partyId: t.member }) : undefined;
    if (refund && TERMINAL_STATES.has(refund.state)) refuse(`A refund of this load was made (${refund.id}): its journals stay as they are`);
    if (refund) refuse(`A refund of this load is under way (${refund.id}): wait for its end`);
    if (aside && !putsBack) {
      const paid = await postedStep(at, OVER, t.key, true);
      if (paid && conversion) refuse('This conversion was paid out of its reserve: correct its settlement first, then the reserve');
      if (paid) refuse(`The ${paid} of this transfer is in force: correct that journal first, then the ${aside}`);
    }
    if (over && putsBack) {
      if (conversion && (await reserveOf(at, t.key))?.returned) refuse('The amount set aside for this conversion was returned, so its settlement stays corrected');
      const out = conversion ? undefined : await postedStep(at, ASIDE, t.key, false);
      if (out) refuse(`The ${out} of this transfer has been corrected: put it back in force first, then the ${over}`);
    }
  },
});

/** The rule of a card hold, under that hold's lock: undefined when it does not apply. */
async function holdRule(db: SqlClient, root: FirstJournal): Promise<Rule | undefined> {
  if (root.kind === 'auth_hold') {
    return {
      lock: (tx) => lockHold(tx, root.key),
      require: async (at) => {
        if (root.depth > 0) refuse('The correction of a card hold is final: a first claim after it is charged in full, and a clearing already corrected is not charged again');
        const end = await at.query<{ id: string }>('select id from ledger.journal where idempotency_key = $1', [`${root.key}:end`]);
        if (end.rows[0] && (await inForce(at, end.rows[0].id))) refuse('A clearing or a release of this hold is in force: correct that journal first, then the hold');
      },
    };
  }
  // A clearing or release, or a correction of one. Only a correction at an odd depth puts it back in force.
  if (root.depth % 2 === 0 || !root.key.endsWith(':end')) return undefined;
  const holdJournalKey = root.key.slice(0, -':end'.length);
  const hold = await db.query<{ id: string }>(`select id from ledger.journal where idempotency_key = $1 and kind = 'auth_hold'`, [holdJournalKey]);
  const holdId = hold.rows[0]?.id;
  if (!holdId) return undefined;
  return {
    lock: (tx) => lockHold(tx, holdJournalKey),
    require: async (at) => {
      const corrected = await at.query('select 1 from ledger.journal where reverses_id = $1', [holdId]);
      if (corrected.rows.length === 0) return;
      if (root.kind === CLEARING_JOURNAL_KIND) refuse('This hold has been corrected, so its clearing stays corrected and is not charged again');
      refuse('This hold has been corrected, so its release stays corrected: a first claim after it is charged in full');
    },
  };
}

/** What the correction of `journalId` does to the plan's card counter, on the reversal's transaction; undefined when nothing. */
function counterStep(entitlements: EntitlementService, root: FirstJournal, journalId: string): ((tx: SqlClient, reversalId: string) => Promise<void>) | undefined {
  if (root.kind === 'auth_hold' && root.depth === 0) return (tx) => entitlements.giveBack(root.key, correctionReturnKey(root.key), tx);
  if (root.kind !== RELEASE_JOURNAL_KIND) return undefined;
  const hold = root.key.slice(0, -':end'.length);
  const putBackReturnKey = (id: string) => `${releaseReturnKey(hold)}:${id}`;
  // A correction at an odd depth puts the release back in force.
  if (root.depth % 2 === 1) return (tx, reversalId) => entitlements.giveBack(hold, putBackReturnKey(reversalId), tx);
  const gaveBack = root.depth === 0 ? releaseReturnKey(hold) : putBackReturnKey(journalId);
  return (tx, reversalId) => entitlements.countAgain(hold, [gaveBack], `${hold}:again:${reversalId}`, tx);
}

export interface LedgerCorrection {
  id: string;
  journalId: string;
  reason: string;
  status: ApprovalRequest['status'];
  approvals: number;
  required: number;
  requestedBy: string;
  expiresAt: string;
  /** The reversing journal, once the second approval has executed it. */
  reversal?: { journalId: string; effectiveAt: string; totals: { currency: Currency; minor: bigint }[] };
  /** T-1970: a conversion's settlement was reversed and its reserve is still out: the reserve journal, to correct next. */
  reserveToCorrect?: string;
}

const PAGE = 50;
const STATUSES: readonly ApprovalStatus[] = ['pending', 'awaiting_second_approval', 'approved', 'rejected', 'expired'];

/** The part of an approval request a correction is made of. */
type Shown = Pick<ApprovalRequest, 'id' | 'payload' | 'status' | 'approvals' | 'required' | 'requestedBy' | 'expiresAt'>;

interface ListRow {
  id: string;
  payload: Record<string, unknown>;
  status: ApprovalStatus;
  approvals: number;
  required: number;
  requested_by: string;
  expires_at: string | Date;
  created_at: string | Date;
}

/** Requests are ordered by when they were made, then by id. The cursor also names its status filter, so it is good for that one only. */
interface Place {
  at: string;
  id: string;
}
const encodeCursor = (status: ApprovalStatus | undefined, p: Place): string => Buffer.from(JSON.stringify({ status: status ?? 'any', at: p.at, id: p.id })).toString('base64url');
function decodeCursor(raw: string | undefined, status: ApprovalStatus | undefined): Place | undefined {
  if (!raw) return undefined;
  try {
    const { at, id } = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as { at?: unknown; id?: unknown };
    // Exactly the shapes `encodeCursor` is given: an ISO instant in the years 1000 to 9999 and a uuid.
    if (typeof at === 'string' && typeof id === 'string' && /^[1-9]\d{3}-/.test(at) && iso(at) === at && isUuidShape(id) && encodeCursor(status, { at, id }) === raw) return { at, id };
  } catch {
    // fall through
  }
  throw new DomainError('VALIDATION_FAILED', 'cursor is not one this API gave out for this filter');
}

export class LedgerCorrections {
  private readonly db: Database;
  private readonly approvals: ApprovalService;
  private readonly ledger: PostgresLedger;
  private readonly audit: AuditService;
  private readonly entitlements: EntitlementService;
  constructor(db: Database, approvals: ApprovalService, ledger: PostgresLedger, audit: AuditService, entitlements: EntitlementService = new EntitlementService(db, new PlanService(db))) {
    this.db = db;
    this.approvals = approvals;
    this.ledger = ledger;
    this.audit = audit;
    this.entitlements = entitlements;
  }

  /** Finance proposes the reversal of one journal. Idempotent per key: a replay returns the same request. */
  async propose(input: { journalId: string; reason: string; idempotencyKey: string }, by: Approver, now: Date): Promise<LedgerCorrection> {
    if (by.role !== 'finance') throw new DomainError('FORBIDDEN', 'Only finance proposes ledger corrections');
    const reason = input.reason.trim();
    if (!reason) throw new DomainError('VALIDATION_FAILED', 'A reason is required');
    if (!isUuidShape(input.journalId)) throw new DomainError('VALIDATION_FAILED', 'journalId must be a journal id');
    const subject = subjectOf(input.idempotencyKey);
    const prior = await this.approvals.find('ledger_correction', subject);
    if (prior) {
      if ((prior.payload as { journalId?: string }).journalId !== input.journalId) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This Idempotency-Key was used for another correction');
      return this.view(prior);
    }
    const rules = await rulesFor(this.db, input.journalId);
    if (!rules) throw new DomainError('NOT_FOUND', 'Journal not found');
    const reversed = await this.db.query<{ id: string }>('select id from ledger.journal where reverses_id = $1', [input.journalId]);
    if (reversed.rowCount && reversed.rowCount > 0) throw new DomainError('IDEMPOTENCY_CONFLICT', 'Journal already reversed');
    for (const rule of rules) await rule.require(this.db);
    const req = await this.approvals.request({ kind: 'ledger_correction', subject, scope: 'platform', requestedBy: by, payload: { journalId: input.journalId, reason } }, now);
    return this.view(req);
  }

  /** A distinct finance approval. The approval that completes the set executes the reversal. */
  async approve(approvalId: string, by: Approver, now: Date): Promise<LedgerCorrection> {
    const req = await this.mine(approvalId);
    if (req.status === 'approved') {
      // Already approved: a retry after a crash between the decision and the reversal finishes the work; nobody decides twice.
      if (by.role !== 'finance' || (by.partyId === req.requestedBy && !this.approvals.mayApproveOwn(req, by))) throw new DomainError('FORBIDDEN', 'Only a finance user other than the proposer can complete this correction');
      await this.execute(req, by, now);
      return this.view(req);
    }
    return this.view(await this.decideAndExecute(approvalId, by, now));
  }

  /**
   * One approval, and the reversal when it completes the set, in one transaction (T-2150). A wallet that does not hold the amount rolls
   * both back. Every other refusal is thrown after the commit, so what it follows stands: the approval, which a repeat finishes, or the
   * written expiry of the request.
   */
  private async decideAndExecute(approvalId: string, by: Approver, now: Date): Promise<ApprovalRequest> {
    const out = await this.db.transaction(async (tx) => {
      try {
        const after = await this.approvals.decide(approvalId, by, 'approve', now, { expectedKind: 'ledger_correction', tx });
        if (after.status === 'approved') await this.execute(after, by, now, tx);
        return { after };
      } catch (error) {
        if (error instanceof DomainError && error.code === 'INSUFFICIENT_FUNDS') throw error;
        return { error };
      }
    });
    if ('error' in out) throw out.error;
    return out.after;
  }

  /** Rejecting (the proposer withdrawing, or another finance user refusing) ends the request and executes nothing. */
  async reject(approvalId: string, by: Approver, reason: string, now: Date): Promise<LedgerCorrection> {
    if (by.role !== 'finance') throw new DomainError('FORBIDDEN', 'Only finance decides ledger corrections');
    if (!reason.trim()) throw new DomainError('VALIDATION_FAILED', 'A reason is required');
    await this.mine(approvalId);
    return this.view(await this.approvals.decide(approvalId, by, 'reject', now, { expectedKind: 'ledger_correction', reason: reason.trim() }));
  }

  async get(approvalId: string): Promise<LedgerCorrection> {
    return this.view(await this.mine(approvalId));
  }

  /** Every correction, newest first. An open request past its time is `expired`, whether or not that is written yet; a read writes nothing. */
  async list(status: ApprovalStatus | undefined, cursor: string | undefined, now: Date): Promise<{ items: LedgerCorrection[]; nextCursor?: string }> {
    const after = decodeCursor(cursor, status);
    const r = await this.db.query<ListRow>(
      `select t.* from (
         select r.id, r.payload, r.required, r.requested_by, r.expires_at, r.created_at,
                case when r.status in ('pending', 'awaiting_second_approval') and r.expires_at <= $1 then 'expired' else r.status end as status,
                (select count(*)::int from ops.approval_decision d where d.request_id = r.id and d.decision = 'approve') as approvals
           from ops.approval_request r where r.kind = 'ledger_correction') t
        where ($2::text is null or t.status = $2) and ($3::timestamptz is null or (t.created_at, t.id) < ($3::timestamptz, $4::uuid))
        order by t.created_at desc, t.id desc limit ${PAGE + 1}`,
      [now, status ?? null, after?.at ?? null, after?.id ?? null],
    );
    const rows = r.rows.slice(0, PAGE);
    const items = await this.shown(rows.map((x) => ({ id: x.id, payload: x.payload, status: x.status, approvals: x.approvals, required: x.required, requestedBy: x.requested_by, expiresAt: iso(x.expires_at) })));
    const last = r.rows.length > PAGE ? rows.at(-1) : undefined;
    return { items, ...(last ? { nextCursor: encodeCursor(status, { at: iso(last.created_at), id: last.id }) } : {}) };
  }

  private async mine(id: string): Promise<ApprovalRequest> {
    const req = isUuidShape(id) ? await this.approvals.get(id) : undefined;
    if (!req || req.kind !== 'ledger_correction') throw new DomainError('NOT_FOUND', 'Ledger correction not found');
    return req;
  }

  /**
   * Posts the reversal exactly once: the key is the approval's, so a replay finds its own journal. Only the execution that writes it writes
   * the audit entry. With `within`, the caller's transaction, everything is read and written there.
   */
  private async execute(req: ApprovalRequest, by: Approver, now: Date, within?: SqlClient): Promise<void> {
    const db = within ?? this.db;
    const { journalId, reason } = req.payload as { journalId: string; reason: string };
    const key = reverseKey(req.id);
    const existing = await db.query<{ id: string }>('select id from ledger.journal where idempotency_key = $1', [key]);
    if (existing.rowCount && existing.rowCount > 0) return;
    // The rules are read and the reversal posted in one transaction, under the locks of the rules. A refusal posts nothing and leaves the
    // request approved with no reversal. A second execution that waited for a lock finds the first reversal, or is refused by a rule that reads
    // what the first one posted: either way there is one reversal.
    const rules = (await rulesFor(db, journalId)) ?? [];
    const root = await standsOn(db, journalId);
    const count = root && counterStep(this.entitlements, root, journalId);
    const guard = async (tx: SqlClient): Promise<void> => {
      for (const rule of rules) await rule.lock(tx);
      for (const rule of rules) await rule.require(tx);
    };
    const approvedBy = await this.approvals.completedBy(req.id, db);
    const entry = async (tx: SqlClient, reversalJournalId: string): Promise<void> => {
      // Ahead of the audit entry: the audit chain's lock stays the last one taken.
      await count?.(tx, reversalJournalId);
      await this.audit.record({ actorId: by.partyId, actorRole: by.role, action: 'ledger_correction.execute', subject: `journal:${journalId}`, reason, before: { journalId, reversed: false }, after: { journalId, reversed: true, reversalJournalId }, payload: { approvalId: req.id, journalId, reversalJournalId, requestedBy: req.requestedBy, ...ownApprovalNote(req.requestedBy, { partyId: approvedBy }) } }, now, inTx(tx));
    };
    await this.ledger.reverse(journalId, key, { effectiveAt: now, guard, last: entry, walletsMustHold: true, ...(within ? { within } : {}) });
  }

  private async view(req: ApprovalRequest): Promise<LedgerCorrection> {
    return (await this.shown([(await this.approvals.get(req.id)) ?? req]))[0]!;
  }

  /** The requests as corrections, in their order, each with its reversing journal once that is posted. */
  private async shown(requests: readonly Shown[]): Promise<LedgerCorrection[]> {
    const r = await this.db.query<{ key: string; id: string; effective_at: string | Date; currency: Currency; minor: string }>(
      `select j.idempotency_key as key, j.id, j.effective_at, p.currency, sum(p.amount_minor)::text as minor
         from ledger.journal j join ledger.posting p on p.journal_id = j.id where j.idempotency_key = any($1::text[]) group by j.id, p.currency order by p.currency`,
      [requests.map((q) => reverseKey(q.id))],
    );
    // T-1970: of the corrected journals that are a conversion's settlement, those whose reserve no journal has reversed.
    const next = await this.db.query<{ settle: string; reserve: string }>(
      `select s.id as settle, a.id as reserve
         from ledger.journal s join ops.transfer t on t.id = s.transfer_id and t.kind = 'fx' and s.idempotency_key = t.idempotency_key || ':settle'
         join ledger.journal a on a.idempotency_key = t.idempotency_key || ':reserve'
        where s.id = any($1::uuid[]) and not exists (select 1 from ledger.journal x where x.reverses_id = a.id)`,
      [requests.map((q) => (q.payload as { journalId: string }).journalId).filter(isUuidShape)],
    );
    return requests.map((q) => {
      const { journalId, reason } = q.payload as { journalId: string; reason: string };
      const reserve = next.rows.find((x) => x.settle === journalId)?.reserve;
      const legs = r.rows.filter((x) => x.key === reverseKey(q.id));
      const reversal = legs[0] && { journalId: legs[0].id, effectiveAt: iso(legs[0].effective_at), totals: legs.map((x) => ({ currency: x.currency, minor: BigInt(x.minor) })) };
      return { id: q.id, journalId, reason, status: q.status, approvals: q.approvals, required: q.required, requestedBy: q.requestedBy, expiresAt: q.expiresAt, ...(reversal ? { reversal, ...(reserve ? { reserveToCorrect: reserve } : {}) } : {}) };
    });
  }
}

/** The OpenAPI `LedgerCorrection`: bigint sums travel as decimal strings. */
export const correctionBody = (c: LedgerCorrection) => ({ ...c, ...(c.reversal ? { reversal: { ...c.reversal, totals: c.reversal.totals.map((t) => ({ currency: t.currency, minor: t.minor.toString() })) } } : {}) });

const financeActor = (req: HttpRequest) => {
  const p = requireStaff(req, 'finance');
  return { partyId: p.partyId, role: 'finance' };
};

export function ledgerCorrectionHandlers(svc: LedgerCorrections): Record<string, Handler> {
  return {
    listAdminLedgerCorrections: route(async (req) => {
      requireStaff(req, 'finance');
      const status = req.query['status'];
      const known = STATUSES.find((x) => x === status);
      if (status !== undefined && !known) throw new DomainError('VALIDATION_FAILED', `status must be one of ${STATUSES.join(', ')}`);
      const page = await svc.list(known, req.query['cursor'], req.now);
      return ok({ ...page, items: page.items.map(correctionBody) });
    }),
    proposeAdminLedgerCorrection: route(async (req) => {
      const by = financeActor(req);
      const key = requireIdempotencyKey(req);
      const b = (req.body ?? {}) as { journalId?: unknown; reason?: unknown };
      if (typeof b.journalId !== 'string') throw new DomainError('VALIDATION_FAILED', 'journalId is required');
      if (typeof b.reason !== 'string') throw new DomainError('VALIDATION_FAILED', 'A reason is required');
      return created(correctionBody(await svc.propose({ journalId: b.journalId, reason: b.reason.slice(0, 500), idempotencyKey: key }, by, req.now)));
    }),
    approveAdminLedgerCorrection: route(async (req) => ok(correctionBody(await svc.approve(req.params['id'] ?? '', financeActor(req), req.now)))),
    rejectAdminLedgerCorrection: route(async (req) => {
      const by = financeActor(req);
      const b = (req.body ?? {}) as { reason?: unknown };
      return ok(correctionBody(await svc.reject(req.params['id'] ?? '', by, typeof b.reason === 'string' ? b.reason.slice(0, 500) : '', req.now)));
    }),
  };
}
