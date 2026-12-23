// A ledger correction (T-0685, REQ-LED-001, REQ-ADM-002): finance proposes reversing one journal, two OTHER finance
// users approve it (the proposer's own approval never counts), and the second approval posts ONE reversing journal under
// the key `{approvalId}:reverse`. The ledger stays insert-only: the reversal is a new journal linked by reverses_id.
// On a card hold (T-1899) a correction never leaves the pending account below what is held: the hold is corrected while its clearing
// or release is out of force, that correction is final, and a clearing or release stays out of force once its hold is corrected.
// A journal of a transfer is corrected only once the transfer has ended (T-1969): until then its workflow is what moves that money.
// On a transfer's reserve or hold (T-1968, T-1969) a correction is also refused while what was paid out of it is in force, and that
// correction is final; a corrected payment is not put back in force once the reserve or hold is corrected.
// Finance lists every correction with its state (T-1808).
import { DomainError, isUuidShape, type Currency } from '@zuz/domain';
import { requireStaff } from '../admin/staff-token.ts';
import type { AuditService } from '../audit/service.ts';
import { CLEARING_JOURNAL_KIND, lockHold } from '../cards/settlement.ts';
import type { Database, SqlClient } from '../db.ts';
import { created, ok, requireIdempotencyKey, route, type Handler, type HttpRequest } from '../http.ts';
import type { PostgresLedger } from '../ledger/post.ts';
import { holdKey, releaseKey, settleKey } from '../transfers/journal-keys.ts';
import { TERMINAL_STATES, type TransferState } from '../transfers/state-machine.ts';
import { reserveKey } from '../fx/service.ts';
import { iso } from '../dates.ts';
import type { ApprovalRequest, ApprovalService, ApprovalStatus, Approver } from './service.ts';

const subjectOf = (key: string) => `ledger-correction:${key}`;
const reverseKey = (approvalId: string) => `${approvalId}:reverse`;

const refuse = (message: string): never => {
  throw new DomainError('IDEMPOTENCY_CONFLICT', message);
};

/**
 * A journal is in force while no journal in force reverses it. `reverses_id` is unique, so the corrections of a journal form one
 * line, and the journal is in force when that line is of even length.
 */
async function inForce(db: SqlClient, journalId: string): Promise<boolean> {
  const r = await db.query<{ in_force: boolean }>(
    `with recursive line(id, n) as (select $1::uuid, 0 union all select j.id, l.n + 1 from line l join ledger.journal j on j.reverses_id = l.id)
     select max(n) % 2 = 0 as in_force from line`,
    [journalId],
  );
  return r.rows[0]!.in_force;
}

/** The journal a line of corrections stands on, reached from `journalId`, and how many corrections lie between; undefined when there is no such journal. */
async function standsOn(db: SqlClient, journalId: string): Promise<{ kind: string; key: string; depth: number } | undefined> {
  const r = await db.query<{ kind: string; key: string; depth: number }>(
    `with recursive line as (
       select reverses_id, kind, idempotency_key, 0 as depth from ledger.journal where id = $1
       union all
       select j.reverses_id, j.kind, j.idempotency_key, l.depth + 1 from line l join ledger.journal j on j.id = l.reverses_id)
     select kind, idempotency_key as key, depth from line where reverses_id is null`,
    [journalId],
  );
  return r.rows[0];
}

/** What a correction must find true: read on `require`'s client, under what `lock` takes. */
interface CorrectionRule {
  lock: (db: SqlClient) => Promise<void>;
  require: (db: SqlClient) => Promise<void>;
}

/** What sets a transfer's money aside, and the journal that pays it out of that: a reserve and its settlement, a hold and its release. */
const SET_ASIDE: readonly { setAside: string; spend: string }[] = [
  { setAside: reserveKey(''), spend: settleKey('') },
  { setAside: holdKey(''), spend: releaseKey('') },
];

/** The rule of a transfer's reserve or hold and of what was paid out of it, and of every correction on them (T-1968, T-1969); undefined for any other journal. */
async function setAsideRule(db: SqlClient, root: { kind: string; key: string; depth: number }): Promise<CorrectionRule | undefined> {
  const pair = SET_ASIDE.find((p) => root.key.endsWith(p.setAside) || root.key.endsWith(p.spend));
  if (!pair) return undefined;
  const spending = root.key.endsWith(pair.spend);
  // Only a correction at an odd depth puts the payment back in force; any other takes it out, which is always taken.
  if (spending && root.depth % 2 === 0) return undefined;
  const key = root.key.slice(0, -(spending ? pair.spend : pair.setAside).length);
  const id = (await db.query<{ id: string }>('select id from ops.transfer where idempotency_key = $1', [key])).rows[0]?.id;
  if (!id) return undefined;
  return {
    // The row lock under which the transfer's workflow posts and returns these.
    lock: async (at) => void (await at.query('select 1 from ops.transfer where id = $1 for update', [id])),
    require: async (at) => {
      if (spending) {
        const returned = await at.query('select 1 from ledger.journal h join ledger.journal r on r.reverses_id = h.id where h.idempotency_key = $1', [`${key}${pair.setAside}`]);
        if (returned.rows.length > 0) refuse('The amount set aside for this was returned, so its settlement stays corrected');
        return;
      }
      if (root.depth > 0) refuse('The correction of a reserve or hold is final');
      const spent = (await at.query<{ id: string }>('select id from ledger.journal where idempotency_key = $1', [`${key}${pair.spend}`])).rows[0];
      if (spent && (await inForce(at, spent.id))) refuse('This was paid out of its reserve or hold: correct that payment first, then the reserve or hold');
    },
  };
}

/**
 * The rule of every journal of a transfer, a correction included (T-1969): none is corrected while the transfer is open. It takes
 * no lock: a transfer that has ended is never open again.
 */
async function openTransferRule(db: SqlClient, journalId: string): Promise<CorrectionRule['require'] | undefined> {
  const id = (await db.query<{ transfer_id: string | null }>('select transfer_id from ledger.journal where id = $1', [journalId])).rows[0]?.transfer_id;
  if (!id) return undefined;
  return async (at) => {
    const state = (await at.query<{ state: TransferState }>('select state from ops.transfer where id = $1', [id])).rows[0]!.state;
    if (!TERMINAL_STATES.has(state)) refuse('This transfer has not ended: its journals are not corrected while it is open');
  };
}

/** The rule for correcting `journalId`: undefined when none applies, null when there is no such journal. */
async function correctionRule(db: SqlClient, journalId: string): Promise<CorrectionRule | null | undefined> {
  const root = await standsOn(db, journalId);
  if (!root) return null;
  const own = await journalRule(db, root);
  const open = await openTransferRule(db, journalId);
  if (!open) return own;
  return {
    lock: async (at) => own?.lock(at),
    require: async (at) => {
      await open(at);
      await own?.require(at);
    },
  };
}

/** The rule of what `root` is: a card hold and what ends it, or a transfer's reserve or hold and what was paid out of it. */
async function journalRule(db: SqlClient, root: { kind: string; key: string; depth: number }): Promise<CorrectionRule | undefined> {
  if (root.kind === 'auth_hold') {
    return {
      lock: (at) => lockHold(at, root.key),
      require: async (at) => {
        if (root.depth > 0) refuse('The correction of a card hold is final: a first claim after it is charged in full, and a clearing already corrected is not charged again');
        const end = await at.query<{ id: string }>('select id from ledger.journal where idempotency_key = $1', [`${root.key}:end`]);
        if (end.rows[0] && (await inForce(at, end.rows[0].id))) refuse('A clearing or a release of this hold is in force: correct that journal first, then the hold');
      },
    };
  }
  if (!root.key.endsWith(':end')) return setAsideRule(db, root);
  // A clearing or release, or a correction of one. Only a correction at an odd depth puts it back in force.
  if (root.depth % 2 === 0) return undefined;
  const holdJournalKey = root.key.slice(0, -':end'.length);
  const hold = await db.query<{ id: string }>(`select id from ledger.journal where idempotency_key = $1 and kind = 'auth_hold'`, [holdJournalKey]);
  const holdId = hold.rows[0]?.id;
  if (!holdId) return undefined;
  return {
    lock: (at) => lockHold(at, holdJournalKey),
    require: async (at) => {
      const corrected = await at.query('select 1 from ledger.journal where reverses_id = $1', [holdId]);
      if (corrected.rows.length === 0) return;
      if (root.kind === CLEARING_JOURNAL_KIND) refuse('This hold has been corrected, so its clearing stays corrected and is not charged again');
      refuse('This hold has been corrected, so its release stays corrected: a first claim after it is charged in full');
    },
  };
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
  constructor(db: Database, approvals: ApprovalService, ledger: PostgresLedger, audit: AuditService) {
    this.db = db;
    this.approvals = approvals;
    this.ledger = ledger;
    this.audit = audit;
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
    const rule = await correctionRule(this.db, input.journalId);
    if (rule === null) throw new DomainError('NOT_FOUND', 'Journal not found');
    const reversed = await this.db.query<{ id: string }>('select id from ledger.journal where reverses_id = $1', [input.journalId]);
    if (reversed.rowCount && reversed.rowCount > 0) throw new DomainError('IDEMPOTENCY_CONFLICT', 'Journal already reversed');
    await rule?.require(this.db);
    const req = await this.approvals.request({ kind: 'ledger_correction', subject, scope: 'platform', requestedBy: by, payload: { journalId: input.journalId, reason } }, now);
    return this.view(req);
  }

  /** A distinct finance approval. The approval that completes the set executes the reversal. */
  async approve(approvalId: string, by: Approver, now: Date): Promise<LedgerCorrection> {
    const req = await this.mine(approvalId);
    if (req.status === 'approved') {
      // Already approved: a retry after a crash between the decision and the reversal finishes the work; nobody decides twice.
      if (by.role !== 'finance' || by.partyId === req.requestedBy) throw new DomainError('FORBIDDEN', 'Only a finance user other than the proposer can complete this correction');
      await this.execute(req, by, now);
      return this.view(req);
    }
    const after = await this.approvals.decide(approvalId, by, 'approve', now, { expectedKind: 'ledger_correction' });
    if (after.status === 'approved') await this.execute(after, by, now);
    return this.view(after);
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

  /** Posts the reversal exactly once: the key is the approval's, so a replay finds its own journal and writes no second audit entry. */
  private async execute(req: ApprovalRequest, by: Approver, now: Date): Promise<void> {
    const { journalId, reason } = req.payload as { journalId: string; reason: string };
    const key = reverseKey(req.id);
    const existing = await this.db.query<{ id: string }>('select id from ledger.journal where idempotency_key = $1', [key]);
    if (existing.rowCount && existing.rowCount > 0) return;
    // A rule is read and the reversal posted in one transaction, under the rule's lock. A refusal posts nothing and leaves the
    // request approved with no reversal. The rule reads nothing this key writes, so a second execution waiting for the lock finds the
    // first reversal.
    const rule = await correctionRule(this.db, journalId);
    const guard = async (tx: SqlClient): Promise<void> => {
      await rule!.lock(tx);
      await rule!.require(tx);
    };
    const reversal = await this.ledger.reverse(journalId, key, { effectiveAt: now, ...(rule ? { guard } : {}) });
    await this.audit.record({ actorId: by.partyId, actorRole: by.role, action: 'ledger_correction.execute', subject: `journal:${journalId}`, reason, before: { journalId, reversed: false }, after: { journalId, reversed: true, reversalJournalId: reversal.id }, payload: { approvalId: req.id, journalId, reversalJournalId: reversal.id, requestedBy: req.requestedBy } }, now);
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
    return requests.map((q) => {
      const { journalId, reason } = q.payload as { journalId: string; reason: string };
      const legs = r.rows.filter((x) => x.key === reverseKey(q.id));
      const reversal = legs[0] && { journalId: legs[0].id, effectiveAt: iso(legs[0].effective_at), totals: legs.map((x) => ({ currency: x.currency, minor: BigInt(x.minor) })) };
      return { id: q.id, journalId, reason, status: q.status, approvals: q.approvals, required: q.required, requestedBy: q.requestedBy, expiresAt: q.expiresAt, ...(reversal ? { reversal } : {}) };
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
