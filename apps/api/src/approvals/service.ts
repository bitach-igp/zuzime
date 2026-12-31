// Two-person approval service (T-0605, REQ-INS-004, REQ-ADM-002), shared by institutions and the
// admin console. A request names how many distinct approvers it needs; a person decides once;
// the requester cannot be an approver of their own money request; over-threshold amounts and
// money flags always need two. An approval counts only while its approver holds the role it was given in (T-2124, `standing.ts`).
// A requester takes a request back only through `withdraw` (T-2178). Outside production a Zuz person may approve their own proposal (T-2322, `own-approval.ts`).
import { DomainError, isUuidShape, uuidv7, type Currency, type Money } from '@zuz/domain';
import type { Database, SqlClient } from '../db.ts';
import { mayApproveOwn, proposalIsNoApproval } from './own-approval.ts';
import type { Standing } from './standing.ts';


export type ApprovalKind = 'allowance_run' | 'payout' | 'flag_flip' | 'provider_binding' | 'ledger_correction' | 'fx_rate' | 'staff_grant' | 'institution_deposit' | 'credit_limit' | 'kyb_decision' | 'price_rule' | 'plan_version' | 'legal_publish' | 'zuz_staff_change' | 'risk_tier_change' | 'fx_conversion_end' | 'addon_resolution' | 'closure_refund' | 'payout_end' | 'topup_end';
export type ApprovalStatus = 'pending' | 'awaiting_second_approval' | 'approved' | 'rejected' | 'expired';

/** ₪5,000 (REQ-INS-004): institution money over this needs a second finance approver. */
export const SECOND_APPROVER_THRESHOLD_ILS_MINOR = 500_000n;
const DEFAULT_TTL_MS = 7 * 86_400_000;

export interface ApprovalRequest {
  id: string;
  kind: ApprovalKind;
  subject: string;
  payload: Record<string, unknown>;
  amount?: Money;
  required: number;
  scope: string;
  requestedBy: string;
  status: ApprovalStatus;
  approvals: number;
  expiresAt: string;
}

export interface Approver {
  partyId: string;
  /** finance | admin | org_admin … */
  role: string;
}

interface Row {
  id: string;
  kind: ApprovalKind;
  subject: string;
  payload: Record<string, unknown>;
  amount_minor: string | null;
  currency: Currency | null;
  required: number;
  scope: string;
  requested_by: string;
  status: ApprovalStatus;
  expires_at: string | Date;
  approvals: number;
}

/** How many distinct approvers an action needs. */
export function approversRequired(kind: ApprovalKind, amount?: Money): number {
  if (kind === 'flag_flip' || kind === 'provider_binding' || kind === 'ledger_correction' || kind === 'fx_rate' || kind === 'staff_grant' || kind === 'institution_deposit' || kind === 'credit_limit' || kind === 'kyb_decision' || kind === 'price_rule' || kind === 'plan_version' || kind === 'legal_publish' || kind === 'zuz_staff_change' || kind === 'risk_tier_change' || kind === 'fx_conversion_end' || kind === 'addon_resolution' || kind === 'closure_refund' || kind === 'payout_end' || kind === 'topup_end') return 2;
  if (amount && amount.currency === 'ILS' && amount.minor > SECOND_APPROVER_THRESHOLD_ILS_MINOR) return 2;
  if (amount && amount.currency === 'USD' && amount.minor > SECOND_APPROVER_THRESHOLD_ILS_MINOR / 4n) return 2; // ~₪5,000 at 1:4 as a conservative floor
  return 1;
}

export interface DecideOptions {
  /** The kind (or kinds) the caller means to decide; any other kind's request answers NOT_FOUND. Required: no caller decides "whatever this id is". */
  expectedKind: ApprovalKind | readonly ApprovalKind[];
  reason?: string;
  /**
   * The caller's transaction: the decision runs on it and commits or rolls back with it. That includes the expiry write made when the
   * request is found past its time: on a caller's tx it is the caller's to commit, and if the caller rolls back the request stays open
   * (a later decide without a tx marks it expired).
   */
  tx?: SqlClient;
  /**
   * Runs on the locked row after the role rules and before the decision is written; a thrown DomainError rolls the decision back. The
   * row's `approvals` are the earlier ones that count, so `row.approvals + 1 >= row.required` says this approval completes the request.
   */
  check?: (row: ApprovalRequest, tx: SqlClient) => Promise<void>;
}

export class ApprovalService {
  private readonly db: Database;
  private readonly standing: Standing | undefined;
  /** The deployment as stated (T-2322), `undefined` where it is not: never a default here or at a caller, so that two people are then needed. */
  readonly appEnv: string | undefined;
  /** `standing` says whose approvals count; every place that runs the service passes one (`standing.test.ts` holds that). */
  constructor(db: Database, standing?: Standing, appEnv?: string) {
    this.db = db;
    this.standing = standing;
    this.appEnv = appEnv;
  }

  /** Whether `by` proposed this request and may approve it as well, in this deployment (T-2322). */
  mayApproveOwn(request: Pick<ApprovalRequest, 'kind' | 'scope' | 'requestedBy'>, by: Approver): boolean {
    return mayApproveOwn(this.appEnv, request, by);
  }

  /**
   * How many approvers this request needs: the amount's own rule, and for an institution's payout also the rolling day. Once the day's
   * payouts (open or approved, not rejected or expired) together pass the threshold, each further one needs two, so cutting a large
   * payout into small ones does not get around the second person. The institution's row is locked while the day is summed.
   */
  private async requiredFor(tx: SqlClient, input: { kind: ApprovalKind; scope: string; amount?: Money }, now: Date): Promise<number> {
    const own = approversRequired(input.kind, input.amount);
    if (own > 1 || input.kind !== 'payout' || !input.amount || input.amount.currency !== 'ILS' || !isUuidShape(input.scope)) return own;
    await tx.query('select 1 from org.institution where id = $1 for update', [input.scope]);
    const r = await tx.query<{ total: string }>(
      `select coalesce(sum(amount_minor::bigint), 0)::text as total from ops.approval_request
        where kind = 'payout' and scope = $1 and currency = 'ILS' and created_at > $2 and status not in ('rejected', 'expired')`,
      [input.scope, new Date(now.getTime() - 24 * 3_600_000)],
    );
    return BigInt(r.rows[0]?.total ?? '0') + input.amount.minor > SECOND_APPROVER_THRESHOLD_ILS_MINOR ? 2 : 1;
  }

  /**
   * Creates (or returns) the request for (kind, subject). The requester's own approval counts only for single-approver actions.
   * With `opts.tx` the request is written on the caller's transaction (no nested one), so a caller can lock its own rows first and
   * the request commits or rolls back with them. The insert is `on conflict do nothing`: a duplicate must not abort the caller's transaction.
   */
  async request(input: { kind: ApprovalKind; subject: string; scope: string; requestedBy: Approver; amount?: Money; payload?: Record<string, unknown>; ttlMs?: number }, now: Date, opts: { tx?: SqlClient } = {}): Promise<ApprovalRequest> {
    const id = uuidv7(now);
    // An institution's payouts are summed over a rolling day under its row lock (T-0545, F43), so the sum and the insert are one step.
    const write = async (tx: SqlClient): Promise<void> => {
      const required = await this.requiredFor(tx, input, now);
      await tx.query(
        `insert into ops.approval_request (id, kind, subject, payload, amount_minor, currency, required, scope, requested_by, status, expires_at, created_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) on conflict (kind, subject) do nothing`,
        [id, input.kind, input.subject, JSON.stringify(input.payload ?? {}), input.amount?.minor.toString() ?? null, input.amount?.currency ?? null, required, input.scope, input.requestedBy.partyId, required === 1 ? 'pending' : 'awaiting_second_approval', new Date(now.getTime() + (input.ttlMs ?? DEFAULT_TTL_MS)), now],
      );
    };
    if (opts.tx) await write(opts.tx);
    else await this.db.transaction(write);
    const r = (await this.find(input.kind, input.subject, opts.tx))!;
    // The requester's intent counts as the first approval for money actions, a staff change (T-1487), an eSIM settlement (T-1840) and a refund
    // paid by hand (T-2133), the end of a held payout (T-2163) and of a stuck per-diem load (T-2381); a second person must still approve.
    if (r.approvals === 0 && (input.kind === 'allowance_run' || input.kind === 'payout' || input.kind === 'zuz_staff_change' || input.kind === 'addon_resolution' || input.kind === 'closure_refund' || input.kind === 'payout_end' || input.kind === 'topup_end')) return this.decide(r.id, input.requestedBy, 'approve', now, { expectedKind: input.kind, reason: 'requested', ...(opts.tx ? { tx: opts.tx } : {}) });
    return r;
  }

  /** Marks an open request expired, once: the one place this write lives. A request already decided is left as it is. */
  async expire(requestId: string, now: Date, tx: SqlClient = this.db): Promise<void> {
    await tx.query(`update ops.approval_request set status = 'expired', decided_at = $2 where id = $1 and status in ('pending','awaiting_second_approval')`, [requestId, now]);
  }

  /**
   * Decides one request. `opts.expectedKind` is the kind the caller means to decide: a request of any other kind answers NOT_FOUND, the
   * same answer as an unknown id (no oracle across kinds), before anything else is looked at and with nothing written. The kind is judged
   * on the row read under `for update`, so a concurrent change cannot slip in between the check and the decision. Then the role rules, then
   * `opts.check` (it may throw a DomainError, which rolls the decision back), then the decision. With `opts.tx` it all runs on the caller's
   * transaction (no nested one) and commits or rolls back with the caller's other writes; without, it opens its own.
   */
  async decide(requestId: string, by: Approver, decision: 'approve' | 'reject', now: Date, opts: DecideOptions): Promise<ApprovalRequest> {
    const kinds: readonly ApprovalKind[] = typeof opts.expectedKind === 'string' ? [opts.expectedKind] : opts.expectedKind;
    const reason = opts.reason;
    return this.onOpenRequest(requestId, kinds, now, opts.tx, async (tx, r) => {
      // Distinct approvers are guaranteed by unique (request_id, decided_by): one person decides once.
      const own = decision === 'approve' && this.mayApproveOwn(toRequest(r), by);
      if ((r.kind === 'flag_flip' || r.kind === 'provider_binding') && by.role !== 'admin') throw new DomainError('FORBIDDEN', 'Only admins approve flag and binding changes');
      // Zuz admins, or (T-0643) an admin of the grant's own institution; the team service checks which institution.
      if (r.kind === 'staff_grant' && by.role !== 'admin' && by.role !== 'org_admin') throw new DomainError('FORBIDDEN', 'Only admins approve institution staff grants');
      if (r.kind === 'credit_limit' && by.role !== 'admin') throw new DomainError('FORBIDDEN', 'Only admins approve institution credit limits');
      if (r.kind === 'kyb_decision' && by.role !== 'compliance') throw new DomainError('FORBIDDEN', 'Only compliance approves an institution\'s KYB');
      if (r.kind === 'ledger_correction' && by.role !== 'finance') throw new DomainError('FORBIDDEN', 'Only finance approves ledger corrections');
      // The proposer may withdraw a correction (reject) but never approve their own: the two approvals are two other people's (T-0685).
      if (r.kind === 'ledger_correction' && decision === 'approve' && by.partyId === r.requested_by && !own) throw new DomainError('FORBIDDEN', 'The proposer cannot approve their own ledger correction');
      // T-1970: as a ledger correction: finance decides, and the two approvals are two other people's.
      if (r.kind === 'fx_conversion_end' && by.role !== 'finance') throw new DomainError('FORBIDDEN', 'Only finance ends a conversion');
      if (r.kind === 'fx_conversion_end' && decision === 'approve' && by.partyId === r.requested_by && !own) throw new DomainError('FORBIDDEN', 'The proposer cannot approve their own request');
      // T-1840: finance proposes, and a different finance person decides, to approve or to reject.
      if (r.kind === 'addon_resolution' && by.role !== 'finance') throw new DomainError('FORBIDDEN', 'Only finance settles an eSIM order');
      if (r.kind === 'addon_resolution' && by.partyId === r.requested_by && !own && (decision === 'reject' || r.approvals > 0)) throw new DomainError('FORBIDDEN', 'A different finance member decides this proposal');
      // T-2133: as an eSIM settlement: finance proposes, and a different finance person decides.
      if (r.kind === 'closure_refund' && by.role !== 'finance') throw new DomainError('FORBIDDEN', 'Only finance settles a refund paid by hand');
      if (r.kind === 'closure_refund' && by.partyId === r.requested_by && !own && (decision === 'reject' || r.approvals > 0)) throw new DomainError('FORBIDDEN', 'A different finance member decides this proposal');
      // T-2163: as a closure refund: finance proposes the outcome of a held payout, and a different finance person decides.
      if (r.kind === 'payout_end' && by.role !== 'finance') throw new DomainError('FORBIDDEN', 'Only finance ends a held payout');
      if (r.kind === 'payout_end' && by.partyId === r.requested_by && !own && (decision === 'reject' || r.approvals > 0)) throw new DomainError('FORBIDDEN', 'A different finance member decides this proposal');
      // T-2381: as a held payout: finance proposes the outcome of a stuck per-diem load, and a different finance person decides.
      if (r.kind === 'topup_end' && by.role !== 'finance') throw new DomainError('FORBIDDEN', 'Only finance ends a stuck per-diem load');
      if (r.kind === 'topup_end' && by.partyId === r.requested_by && !own && (decision === 'reject' || r.approvals > 0)) throw new DomainError('FORBIDDEN', 'A different finance member decides this proposal');
      if (r.kind === 'fx_rate' && by.role !== 'finance') throw new DomainError('FORBIDDEN', 'Only finance approves club rates');
      if (r.kind === 'price_rule' && by.role !== 'finance') throw new DomainError('FORBIDDEN', 'Only finance approves add-on price rules');
      if (r.kind === 'plan_version' && by.role !== 'finance') throw new DomainError('FORBIDDEN', 'Only finance approves plan versions');
      if (r.kind === 'legal_publish' && by.role !== 'admin') throw new DomainError('FORBIDDEN', 'Only admins approve legal documents');
      if (r.kind === 'institution_deposit' && by.role !== 'finance') throw new DomainError('FORBIDDEN', 'Only Zuz finance approves institution deposits');
      if ((r.kind === 'allowance_run' || r.kind === 'payout') && r.required >= 2 && reason !== 'requested' && by.role !== 'finance' && by.role !== 'org_admin') throw new DomainError('FORBIDDEN', 'A finance-role approver is required');
      // Two compliance people, neither of them the member (T-1911). The proposer's approval is the first of the two; after it, or to
      // reject, only another person decides.
      if (r.kind === 'risk_tier_change' && (by.role !== 'compliance' || by.partyId === r.payload['partyId'])) throw new DomainError('FORBIDDEN', 'Only compliance, and never the member concerned, decides a risk level change');
      if (r.kind === 'risk_tier_change' && by.partyId === r.requested_by && !own && (decision === 'reject' || r.approvals > 0)) throw new DomainError('FORBIDDEN', 'A different compliance person decides a risk level change');
      // Whose approvals count is read only when this one could complete the request, and after the rules above, which read every decision.
      let earlier = r.approvals;
      let mine = 1;
      // T-2322: the proposer's approval of their own request is enough. For the two kinds whose proposal is no approval that is their first
      // decision; for the others it comes after the one their proposal recorded, which stays their only row.
      const alone = own && (proposalIsNoApproval(r.kind) || (await tx.query('select 1 from ops.approval_decision where request_id = $1 and decided_by = $2', [requestId, by.partyId])).rows.length > 0);
      if (alone) {
        if (this.standing && (await this.standing(tx, toRequest(r), [by])).length === 0) throw new DomainError('FORBIDDEN', 'The role this approval needs is no longer held');
        earlier = Math.max(earlier, r.required - 1);
      } else if (this.standing && decision === 'approve' && r.required >= 2 && r.approvals + 1 >= r.required) {
        const given = await tx.query<{ decided_by: string; role: string }>(`select decided_by, role from ops.approval_decision where request_id = $1 and decision = 'approve'`, [requestId]);
        const held = await this.standing(tx, toRequest(r), [...given.rows.map((d) => ({ partyId: d.decided_by, role: d.role })), by]);
        mine = held.includes(by) ? 1 : 0;
        earlier = held.length - mine;
      }
      if (opts.check) await opts.check({ ...toRequest(r), approvals: earlier }, tx);
      // `on conflict`, not a caught unique violation: a Postgres error would abort the caller's transaction.
      const inserted = await tx.query('insert into ops.approval_decision (id, request_id, decided_by, role, decision, reason, at) values ($1, $2, $3, $4, $5, $6, $7) on conflict (request_id, decided_by) do nothing returning id', [uuidv7(now), requestId, by.partyId, by.role, decision, reason ?? null, now]);
      if (inserted.rows.length === 0 && !alone) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This person already decided');
      if (decision === 'reject') {
        await tx.query(`update ops.approval_request set status = 'rejected', decided_at = $2 where id = $1`, [requestId, now]);
      } else {
        const status: ApprovalStatus = earlier + mine >= r.required ? 'approved' : 'awaiting_second_approval';
        await tx.query(`update ops.approval_request set status = $2, decided_at = case when $2 = 'approved' then $3 else decided_at end where id = $1`, [requestId, status, now]);
      }
      const after = await tx.query<Row>('select r.*, (select count(*)::int from ops.approval_decision d where d.request_id = r.id and d.decision = $2) as approvals from ops.approval_request r where r.id = $1', [requestId, 'approve']);
      return toRequest(after.rows[0]!);
    });
  }

  /**
   * The person who made a request takes it back: it ends `rejected`. It writes no decision (a person has one per request, and the
   * requester's may be their approval), so the caller audits it. Only the requester, only while the request is open, and only when asked
   * for by this name: `decide` never does it. With `opts.tx` it runs on the caller's transaction, as `decide` does.
   */
  async withdraw(requestId: string, by: Approver, now: Date, opts: { expectedKind: ApprovalKind; tx?: SqlClient }): Promise<ApprovalRequest> {
    return this.onOpenRequest(requestId, [opts.expectedKind], now, opts.tx, async (tx, r) => {
      if (r.requested_by !== by.partyId) throw new DomainError('FORBIDDEN', 'Only the person who made a request can withdraw it');
      await tx.query(`update ops.approval_request set status = 'rejected', decided_at = $2 where id = $1`, [requestId, now]);
      return toRequest({ ...r, status: 'rejected' });
    });
  }

  /** Locks the request's row, refuses one of another kind, past its time or already decided, and runs `work` on the same transaction. */
  private async onOpenRequest(requestId: string, kinds: readonly ApprovalKind[], now: Date, callerTx: SqlClient | undefined, work: (tx: SqlClient, r: Row) => Promise<ApprovalRequest>): Promise<ApprovalRequest> {
    const run = async (tx: SqlClient): Promise<ApprovalRequest | 'expired'> => {
      const row = await tx.query<Row>('select r.*, (select count(*)::int from ops.approval_decision d where d.request_id = r.id and d.decision = $2) as approvals from ops.approval_request r where r.id = $1 for update', [requestId, 'approve']);
      const r = row.rows[0];
      if (!r || !kinds.includes(r.kind)) throw new DomainError('NOT_FOUND', 'Approval request not found');
      if ((r.status === 'pending' || r.status === 'awaiting_second_approval') && new Date(r.expires_at).getTime() <= now.getTime()) {
        await this.expire(requestId, now, tx);
        return 'expired';
      }
      if (r.status === 'approved' || r.status === 'rejected') throw new DomainError('IDEMPOTENCY_CONFLICT', `Request already ${r.status}`);
      if (r.status === 'expired') throw new DomainError('IDEMPOTENCY_CONFLICT', 'Request expired');
      return work(tx, r);
    };
    // An expiry is written, then refused: on our own transaction it commits before the refusal; on the caller's it is the caller's to commit.
    const out = callerTx ? await run(callerTx) : await this.db.transaction(run);
    if (out === 'expired') throw new DomainError('IDEMPOTENCY_CONFLICT', 'Request expired');
    return out;
  }

  async find(kind: ApprovalKind, subject: string, client: SqlClient = this.db): Promise<ApprovalRequest | undefined> {
    const r = await client.query<Row>(`select r.*, (select count(*)::int from ops.approval_decision d where d.request_id = r.id and d.decision = 'approve') as approvals from ops.approval_request r where kind = $1 and subject = $2`, [kind, subject]);
    return r.rows[0] ? toRequest(r.rows[0]) : undefined;
  }

  async get(id: string, client: SqlClient = this.db): Promise<ApprovalRequest | undefined> {
    const r = await client.query<Row>(`select r.*, (select count(*)::int from ops.approval_decision d where d.request_id = r.id and d.decision = 'approve') as approvals from ops.approval_request r where id = $1`, [id]);
    return r.rows[0] ? toRequest(r.rows[0]) : undefined;
  }

  /**
   * Who gave the approval that completed this request, from the recorded decisions; nothing while it is not approved. What an approval does may
   * be carried out later by somebody else's repeat, so its audit entry asks this and not who is calling (T-2322). The completing decision is
   * dated as the request's end. The proposer's own approval after their proposal adds no row, so with no other person's at that time it is theirs.
   */
  async completedBy(requestId: string, client: SqlClient = this.db): Promise<string | undefined> {
    const r = await client.query<{ kind: ApprovalKind; requested_by: string; own: boolean; other: string | null }>(
      `select r.kind, r.requested_by,
              exists (select 1 from ops.approval_decision d where d.request_id = r.id and d.decision = 'approve' and d.decided_by = r.requested_by) as own,
              (select d.decided_by from ops.approval_decision d where d.request_id = r.id and d.decision = 'approve' and d.decided_by <> r.requested_by and d.at = r.decided_at
                order by d.id desc limit 1) as other
         from ops.approval_request r where r.id = $1 and r.status = 'approved'`,
      [requestId],
    );
    const x = r.rows[0];
    if (!x) return undefined;
    // Of these kinds the proposer's decision is always the last one: it completes the request.
    return proposalIsNoApproval(x.kind) && x.own ? x.requested_by : (x.other ?? x.requested_by);
  }

  /** True only when the request exists and is approved (the gate every money action checks before executing). */
  async isApproved(kind: ApprovalKind, subject: string): Promise<boolean> {
    return (await this.find(kind, subject))?.status === 'approved';
  }
}

function toRequest(r: Row): ApprovalRequest {
  return {
    id: r.id,
    kind: r.kind,
    subject: r.subject,
    payload: r.payload,
    ...(r.amount_minor && r.currency ? { amount: { minor: BigInt(r.amount_minor), currency: r.currency } } : {}),
    required: r.required,
    scope: r.scope,
    requestedBy: r.requested_by,
    status: r.status,
    approvals: r.approvals,
    expiresAt: new Date(r.expires_at).toISOString(),
  };
}
