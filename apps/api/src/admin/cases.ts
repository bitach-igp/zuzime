// The ops queue (T-0930, REQ-ADM-005): every ops.case the money flows open that is not a compliance alert (those
// are T-0908's queue): suspense credits and deposits the bank never saw (T-0618), payout account mismatches
// (T-0623), and the balance proof's breaks (T-0203). Ops filter it, assign a case, and resolve or dismiss it with
// a note; each change is audited. Ops and finance staff work it; any staff member reads it (every staff token
// carries `admin`, so `admin` says nothing about who may act). A suspense credit is
// resolved only by recording it against an institution (T-0631), so here it can only be dismissed, when the money
// went back to its sender. A payload may quote a remitter's text: it is returned as data, never interpreted.
// A job may add facts to an open case, so a case carries a version of its facts, and a decision that names one is taken
// only while the case still has it (T-2001).
// Resolving the case of a membership request that got no answer settles the request in the same transaction, and is finance's or an admin's (T-2162).
// Such a case is not dismissed, whoever asks (T-2259).
import { DomainError, ERROR_CODES, isUuidShape } from '@zuz/domain';
import { ADDON_FULFILMENT_UNKNOWN_CASE, ADDON_REFUND_CLOSED_CASE } from '../addons/orders.ts';
import type { AuditService } from '../audit/service.ts';
import type { Database, SqlClient } from '../db.ts';
import { requireStaff } from './staff-token.ts';
import { ok, route, type Handler } from '../http.ts';
import { iso } from '../dates.ts';
import { clearMarker, getMarker, putMarker } from '../ops/workflow-marker.ts';
import { HELD_CASE, STRANDED_CASE, UNMATCHED_CASE } from '../payouts/service.ts';
import { TERMINAL_STATES } from '../transfers/state-machine.ts';
import { PAIRS, RATE_DEVIATION_CASE } from '../fx/rates.ts';
import { UNCONFIRMED_CASE as FEE_UNCONFIRMED_CASE } from '../billing/platform-fee-charges.ts';
import { ORPHAN_SUBSCRIPTION_CASE, UNCONFIRMED_REASON, type MembershipService } from '../billing/memberships.ts';
import { APPLE_REVOKE_CASE } from '../auth/social.ts';
import { OWNER_FAILED_CASE, ownerKind, QUOTA_FULL_CASE } from '../wallet/sub-accounts.ts';
import { STUCK_CASE as MOVE_STUCK_CASE } from '../wallet/per-diem-move.ts';
import { RESUME_BLOCKED_CASE as MOVE_RESUME_BLOCKED_CASE } from '../wallet/per-diem-move-resume.ts';
import { STUCK_CASE as CREDIT_STUCK_CASE, RAIL_CASE } from '../wallet/per-diem-credit.ts';
import { RESUME_BLOCKED_CASE as ALLOWANCE_RESUME_BLOCKED_CASE } from '../institutions/allowance/resume.ts';
import { PAYMENT_CONFLICT_CASE, LATE_LEG_CASE } from '../institutions/allowance/activities.ts';
import { US_FEE_CASE } from '../institutions/us-collections.ts';
import { US_FUNDING_CASE } from '../institutions/us-funding.ts';
import { OWNER_REJECTED_CASE, OPEN_SETTLE_MS, openAttemptCreatedAt, PERDIEM_ACCOUNT_REF, PERDIEM_OPEN_BANK_ANSWERED, PERDIEM_OPEN_OUTCOME, PERDIEM_OPEN_REPLAY, PERDIEM_OPEN_UNCONFIRMED_CASE } from '../wallet/member-accounts.ts';
import { TOPUP_STUCK_CASE } from '../wallet/per-diem-topup.ts';
import { PER_DIEM_CLOSURE_CASE } from '../wallet/closure.ts';
import { LOAD_ACCOUNT_CONFLICT_CASE } from '../wallet/load-accounts.ts';
import { LOAD_CREDIT_REFUSED_CASE, LOAD_PAID_AFTER_EXPIRY_CASE, LOAD_PAID_AFTER_FAILURE_CASE, LOAD_PAID_TWICE_CASE, LOAD_RETURNED_CASE, LOAD_UNKNOWN_CASE } from '../wallet/load-cases.ts';
import { CLOSED_CASE, CLOSED_REFUND_FAILED_CASE, CLOSED_RETURNED_CASE } from '../wallet/load-closed.ts';
import { BY_HAND_CASE } from '../wallet/load-refunds.ts';
import { PROJECTION_BREAK_CASE, PROJECTION_ROW_CHANGED_CASE, PROJECTION_STALE_CASE } from '../ledger/projection.ts';
import { PROJECTION_AUTHORIZATION_FAILING_CASE, PROJECTION_AUTHORIZATION_REJECTED_CASE, PROJECTION_AUTHORIZATION_UNAVAILABLE_CASE } from '../ledger/projection-cards.ts';

const inTx = (tx: SqlClient): Database => ({ query: tx.query, transaction: async (fn) => fn(tx) });

export const OPS_CASE_KINDS = [
  'suspense', 'deposit_not_on_statement', 'payout_account_mismatch', 'balance_break', 'system_total_break', 'unbalanced_journal', 'kyb_application', 'subaccount_owner_failed', 'card_dispute', 'fx_conversion_unclear',
  // T-1907: a payout held for a person, and a rail message no payout answers.
  HELD_CASE, UNMATCHED_CASE,
  // T-1340: the per-diem and allowance money paths' cases, each constant imported from the module that writes it.
  MOVE_STUCK_CASE, MOVE_RESUME_BLOCKED_CASE, CREDIT_STUCK_CASE, RAIL_CASE, ALLOWANCE_RESUME_BLOCKED_CASE, PAYMENT_CONFLICT_CASE, LATE_LEG_CASE, OWNER_REJECTED_CASE,
  // T-1338: the per-diem closure cases.
  PERDIEM_OPEN_UNCONFIRMED_CASE, PER_DIEM_CLOSURE_CASE,
  // T-1444: the projection's cases (T-1437 names them; T-1442 opens break and stale), shown only; staff decide them like any case.
  PROJECTION_BREAK_CASE, PROJECTION_STALE_CASE, PROJECTION_ROW_CHANGED_CASE,
  // T-1446: a card-authorization listing refused as invalid (ids and instants only).
  PROJECTION_AUTHORIZATION_REJECTED_CASE,
  // T-1464: a card slice the provider has failed four sweep runs in a row (ids and instants only).
  PROJECTION_AUTHORIZATION_UNAVAILABLE_CASE,
  // T-1468: a card whose sweep has thrown four runs in a row (account id, runs and an error class only).
  PROJECTION_AUTHORIZATION_FAILING_CASE,
  // T-1765: the cases the wallet load code opens. A decision writes the case and its audit row only. The load reads two of them back: once
  // LOAD_CREDIT_REFUSED_CASE or LOAD_UNKNOWN_CASE is decided, resolved or dismissed alike, its next check asks the provider again.
  LOAD_CREDIT_REFUSED_CASE, LOAD_UNKNOWN_CASE, LOAD_RETURNED_CASE, LOAD_PAID_TWICE_CASE, LOAD_PAID_AFTER_EXPIRY_CASE, LOAD_PAID_AFTER_FAILURE_CASE,
  CLOSED_CASE, CLOSED_REFUND_FAILED_CASE, CLOSED_RETURNED_CASE, LOAD_ACCOUNT_CONFLICT_CASE,
  // T-2003: a US fee whose payment or payment page does not match it, and a US funding request that did not go through. A decision writes the case and its
  // audit row only, and neither is opened again for the same reason.
  US_FEE_CASE, US_FUNDING_CASE,
  // T-1766: the payout, rate, fee, sub-account, membership and sign-in cases. A decision writes the case and its audit row only. A refused rate
  // offer and a full quota reopen their decided case; only older rows have STRANDED_CASE.
  STRANDED_CASE, RATE_DEVIATION_CASE, FEE_UNCONFIRMED_CASE, QUOTA_FULL_CASE, ORPHAN_SUBSCRIPTION_CASE, APPLE_REVOKE_CASE,
  // T-1832: an eSIM purchase with no known outcome, and a refund held back from a closed account. A decision writes the case and its audit row
  // only, and none is taken on the first while its order's outcome is unknown: that is settled on the order (T-1840).
  ADDON_FULFILMENT_UNKNOWN_CASE, ADDON_REFUND_CLOSED_CASE,
  // T-2132: a closure refund the provider cannot make, for finance to pay by hand. No decision is taken while its refund is open.
  BY_HAND_CASE,
  // T-2088: a per-diem top-up that needs a person. A decision writes the case and its audit row only; the top-up reads it back: `resolved` lets a new
  // attempt follow a refusal, `dismissed` stops every payment that was not yet asked for or not answered.
  TOPUP_STUCK_CASE,
] as const;
export type OpsCaseKind = (typeof OPS_CASE_KINDS)[number];
export type CaseStatus = 'open' | 'investigating' | 'resolved' | 'dismissed';
const STATUSES: readonly CaseStatus[] = ['open', 'investigating', 'resolved', 'dismissed'];
export const DECISIONS = ['resolved', 'dismissed'] as const;
export type CaseDecision = (typeof DECISIONS)[number];
/** Who may assign and decide; support reads. */
export const CASE_WORKERS = ['ops', 'finance'] as const;
/** Who may resolve the case of an unanswered membership request (T-2162), in the order the audit entry names them. */
const REQUEST_ENDERS = ['finance', 'admin'] as const;
/** Postgres SQLSTATE lock_not_available, raised by `for update nowait`. */
const LOCK_NOT_AVAILABLE = '55P03';
const MAX_NOTE = 500;
const PAGE = 50;

export interface OpsCase {
  id: string;
  kind: OpsCaseKind;
  severity: 'low' | 'medium' | 'high' | 'critical';
  status: CaseStatus;
  /** One line for the queue, built from the payload's own fields. */
  summary: string;
  /** What opened it, as the job wrote it: data, never instructions. */
  payload: Record<string, unknown>;
  openedAt: string;
  /** Opaque; another one whenever the payload or the opening time changes, the same after a read or an assignment (T-2001). */
  version: string;
  assignedTo?: string;
  assignedAt?: string;
  decidedBy?: string;
  decidedAt?: string;
  note?: string;
}

export interface CaseActor {
  subject: string;
  partyId: string;
  role: string;
  /** Every role held, where a decision asks for one in particular; `role` alone when not given. */
  roles?: readonly string[];
}

interface Row {
  id: string;
  kind: OpsCaseKind;
  severity: OpsCase['severity'];
  status: CaseStatus;
  payload: Record<string, unknown>;
  opened_at: string | Date;
  version: string;
  assigned_to: string | null;
  assigned_at: string | Date | null;
  decided_by: string | null;
  decided_at: string | Date | null;
  decision_note: string | null;
}

/** The version of a case's facts: a digest of the jsonb's own text and the opening time as an epoch, so the session's time zone does not matter. */
const VERSION_SQL = `left(encode(sha256(convert_to(payload::text || extract(epoch from opened_at)::text, 'UTF8')), 'hex'), 32)`;
const VERSION_SHAPE = /^[0-9a-f]{32}$/;
const COLUMNS = `id, kind, severity, status, payload, opened_at, ${VERSION_SQL} as version, assigned_to, assigned_at, decided_by, decided_at, decision_note`;
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const spaced = (v: unknown): string => str(v).replace(/_/g, ' ');
/** An id as the job wrote it: only a uuid is echoed. */
const uuidText = (v: unknown): string => (typeof v === 'string' && isUuidShape(v) ? v : '');
/** The projection account kinds; any other word is not echoed. */
const projectionKind = (v: unknown): string => (v === 'per_diem' || v === 'home' ? v : '');
/** A whole number of minor units as the job wrote it (a string of digits); anything else is not echoed. */
const minorText = (v: unknown): string => (typeof v === 'string' && /^-?\d{1,20}$/.test(v) ? v : '');
/** The Israel calendar day of an ISO instant, or '' when the value is not one. */
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/;
/** An ISO instant as the job wrote it, or '' when the value is not one. */
const isoText = (v: unknown): string => (typeof v === 'string' && ISO_INSTANT.test(v) && !Number.isNaN(Date.parse(v)) ? v : '');
/** An error class from the closed set (a DomainError code, `Error`, `unknown`), else nothing: a payload's text is never echoed. */
const errorClassText = (v: unknown): string => (typeof v === 'string' && (v === 'Error' || v === 'unknown' || Object.prototype.hasOwnProperty.call(ERROR_CODES, v)) ? v : '');
const ilDay = (v: unknown): string => {
  const t = typeof v === 'string' && ISO_INSTANT.test(v) ? Date.parse(v) : NaN;
  return Number.isNaN(t) ? '' : new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(t));
};
const money = (v: unknown): string => {
  const m = v as { minor?: unknown; currency?: unknown } | undefined;
  return typeof m?.minor === 'string' && typeof m.currency === 'string' ? `${m.currency} ${m.minor}` : '';
};
/** The words the load cases' payloads use for a stage and for a load's, a refund's or the provider's state (T-1765); any other word is not echoed. */
const LOAD_WORDS: ReadonlySet<string> = new Set([
  'after_release', 'before_journal', 'after_topup', 'after_credit', 'awaiting_vendor', 'refund', 'before_refusal', 'after_refusal',
  'created', 'submitted', 'pending', 'pending_hold', 'settled', 'failed', 'reversed', 'cancelled', 'none',
  'requires_action', 'processing', 'on_hold', 'succeeded',
]);
const loadWord = (v: unknown): string => (typeof v === 'string' && LOAD_WORDS.has(v) ? spaced(v) : '');
/** A reason or failure code: one word of letters, digits and underscores. A sentence, such as an error message, is not echoed. */
const codeText = (v: unknown): string => (typeof v === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(v) ? v : '');
/** An amount whose figure is minor units and whose currency is one of ours; anything else is not echoed. */
const amountText = (v: unknown): string => {
  const m = v as { minor?: unknown; currency?: unknown } | null | undefined;
  return minorText(m?.minor) && (m?.currency === 'USD' || m?.currency === 'ILS') ? `${m.currency} ${minorText(m.minor)}` : '';
};
/** A rate as `formatRate` writes it; anything else is not echoed. */
const rateText = (v: unknown): string => (typeof v === 'string' && /^\d{1,12}\.\d{6}$/.test(v) ? v : '');
/** A count of one or more as the job wrote it; anything else is not echoed. */
const countOf = (v: unknown): number | undefined => (typeof v === 'number' && Number.isInteger(v) && v >= 1 ? v : undefined);
/** A fact with the word that says what it is, or nothing when the fact is not echoed. */
const named = (word: string, text: string): string => (text ? `${word} ${text}` : '');
const paymentsText = (v: unknown): string => (Array.isArray(v) && v.length > 0 ? `${v.length} payment${v.length === 1 ? '' : 's'}` : '');

function summaryOf(r: Row): string {
  const p = r.payload;
  const parts = (() => {
    switch (r.kind) {
      case 'suspense':
        return [money(p['amount']), str(p['rail']), str(p['bankReference']), str(p['reason']).replace(/_/g, ' ')];
      case 'deposit_not_on_statement':
        return [money(p['amount']), str(p['rail']), str(p['bankReference']), `value date ${str(p['valueDate'])}`];
      case 'fx_conversion_unclear':
        if (p['reason'] === 'filled_after_end') return [money(p['from']), str(p['provider']), 'filled after the conversion ended'];
        return [money(p['from']), str(p['provider']), ...(p['reason'] === 'reserve_returned' ? ['reserve returned', p['vendorFill'] ? 'vendor filled' : ''] : [str(p['reason']).replace(/_/g, ' '), 'reserve held'])];
      case MOVE_STUCK_CASE:
        return [money(p['amount']), `${str(p['leg'])} leg`, spaced(p['why'])];
      case MOVE_RESUME_BLOCKED_CASE:
        return [spaced(p['reason']), str(p['workflowId']) || str(p['outId'])];
      case CREDIT_STUCK_CASE:
        return [money(p['amount']), spaced(p['why']), str(p['transferId'])];
      case RAIL_CASE:
        return [money(p['amount']), 'ledger payment under this key', str(p['transferId'])];
      case ALLOWANCE_RESUME_BLOCKED_CASE:
      case PAYMENT_CONFLICT_CASE:
      case LATE_LEG_CASE:
        return [spaced(p['reason']) || str(p['status']), str(p['transferKey'])];
      case OWNER_REJECTED_CASE:
        return ['owner details refused', str(p['enrolmentId'])];
      case PERDIEM_OPEN_UNCONFIRMED_CASE:
        return ['open unconfirmed', typeof p['seq'] === 'number' ? `attempt ${p['seq']}` : '', str(p['enrolmentId'])];
      case PER_DIEM_CLOSURE_CASE:
        return [spaced(p['why']), Array.isArray(p['enrolmentIds']) ? p['enrolmentIds'].filter((x): x is string => typeof x === 'string').join(', ') : ''];
      case PROJECTION_BREAK_CASE:
        return [minorText(p['deltaMinor']) ? `USD ${minorText(p['deltaMinor'])}` : '', projectionKind(p['kind']) ? `${projectionKind(p['kind'])} account` : '', uuidText(p['accountId'])];
      case PROJECTION_STALE_CASE:
        return [ilDay(p['listedThrough']) ? `stale since ${ilDay(p['listedThrough'])}` : 'stale', uuidText(p['accountId'])];
      case PROJECTION_ROW_CHANGED_CASE:
        return ['row changed', uuidText(p['entryId'])];
      case PROJECTION_AUTHORIZATION_REJECTED_CASE:
        return ['authorization listing refused', uuidText(p['accountId']), isoText(p['from']) && isoText(p['to']) ? `${isoText(p['from'])} to ${isoText(p['to'])}` : ''];
      case PROJECTION_AUTHORIZATION_UNAVAILABLE_CASE:
        return ['authorization listing unavailable', typeof p['runs'] === 'number' && Number.isInteger(p['runs']) && p['runs'] >= 1 && p['runs'] <= 9999 ? `${p['runs']} runs` : '', uuidText(p['accountId']), isoText(p['gridStart']) ? `week of ${isoText(p['gridStart'])}` : ''];
      case PROJECTION_AUTHORIZATION_FAILING_CASE:
        return ['authorization sweep failing', typeof p['runs'] === 'number' && Number.isInteger(p['runs']) && p['runs'] >= 1 && p['runs'] <= 9999 ? `${p['runs']} runs` : '', uuidText(p['accountId']), errorClassText(p['errorClass'])];
      case LOAD_CREDIT_REFUSED_CASE:
        return ['credit refused', amountText(p['amount']), codeText(p['reasonCode']), typeof p['attempt'] === 'number' && Number.isInteger(p['attempt']) && p['attempt'] >= 1 ? `attempt ${p['attempt']}` : '', uuidText(p['transferId'])];
      case LOAD_UNKNOWN_CASE:
        return ['held load unknown at the provider', amountText(p['amount']), loadWord(p['state']), uuidText(p['transferId'])];
      case LOAD_RETURNED_CASE:
        return ['load and credit disagree', amountText(p['amount']), codeText(p['failureCode']), loadWord(p['stage']), uuidText(p['transferId'])];
      case LOAD_PAID_TWICE_CASE:
        return ['paid more than once', amountText(p['amount']), paymentsText(p['paymentIds']), loadWord(p['state']), uuidText(p['transferId'])];
      case LOAD_PAID_AFTER_EXPIRY_CASE:
        return ['payment after the page expired', amountText(p['amount']), loadWord(p['vendorStatus']), paymentsText(p['paymentIds']), uuidText(p['transferId'])];
      case LOAD_PAID_AFTER_FAILURE_CASE:
        return [p['reason'] === 'journal_reversed' ? 'payment on a load with a reversed journal' : 'payment on an ended load', amountText(p['amount']), codeText(p['failureCode']), loadWord(p['vendorStatus']), paymentsText(p['paymentIds']), uuidText(p['transferId'])];
      case TOPUP_STUCK_CASE:
        return ['per-diem top-up stuck', amountText(p['amount']), countOf(p['attempt']) ? `attempt ${countOf(p['attempt'])}` : '', spaced(codeText(p['why'])), named('load', uuidText(p['loadId']))];
      case CLOSED_CASE:
        return ['load for a closed member', loadWord(p['stage']), uuidText(p['transferId'])];
      case CLOSED_REFUND_FAILED_CASE:
        return ['closed member refund not done', codeText(p['failureCode']), loadWord(p['loadState']) ? `load ${loadWord(p['loadState'])}` : '', uuidText(p['loadTransferId'])];
      case CLOSED_RETURNED_CASE:
        return ['closed member load returned', codeText(p['failureCode']), loadWord(p['refundState']) ? `refund ${loadWord(p['refundState'])}` : '', loadWord(p['stage']), uuidText(p['transferId'])];
      case LOAD_ACCOUNT_CONFLICT_CASE:
        return ['funding account conflict', codeText(p['code']), uuidText(p['partyId'])];
      case US_FEE_CASE: {
        const pages = p['intentRefs'];
        return ['US fee to check', codeText(p['reason']), named('paid', amountText(p['paid'])), named('owed', amountText(p['owed'])), Array.isArray(pages) ? `${pages.length} payment page${pages.length === 1 ? '' : 's'}` : '', named('fee', uuidText(p['feeItemId'])), named('institution', uuidText(p['institutionId']))];
      }
      case US_FUNDING_CASE:
        return ['US funding request', amountText(p['amount']), codeText(p['reason']), named('request', uuidText(p['requestId'])), named('institution', uuidText(p['institutionId']))];
      case STRANDED_CASE:
        return ['payout the bank did not take in 30 minutes', uuidText(p['transferId'])];
      case RATE_DEVIATION_CASE:
        return ['rate offer refused', PAIRS.find((x) => x === p['pair']) ?? '', named('offered', rateText(p['offeredMid'])), named('active', rateText(p['activeMid'])), minorText(p['movedBps']) ? `moved ${minorText(p['movedBps'])} bp` : ''];
      case QUOTA_FULL_CASE:
        return ['sub-account quota full', countOf(p['refused']) ? `${countOf(p['refused'])} refused` : ''];
      case FEE_UNCONFIRMED_CASE:
        return ['fee charge not confirmed', codeText(p['reason']), named('answered', amountText(p['answeredAmount'])), named('attempt', uuidText(p['attemptId']))];
      case ORPHAN_SUBSCRIPTION_CASE:
        return ['subscription with no membership', codeText(p['reason']), named('subscription', codeText(p['subscriptionId'])), named('member', uuidText(p['memberPartyId']))];
      case APPLE_REVOKE_CASE:
        return ['Apple sign-in link end not confirmed', codeText(p['failure']), named('party', uuidText(p['partyId']))];
      case ADDON_FULFILMENT_UNKNOWN_CASE:
        return ['eSIM purchase with no known outcome', named('order', uuidText(p['orderId'])), codeText(p['provider']), named('attempted', isoText(p['attemptedAt']))];
      case ADDON_REFUND_CLOSED_CASE:
        return ['eSIM refund held, closed account', named('order', uuidText(p['orderId'])), codeText(p['provider'])];
      case BY_HAND_CASE:
        return ['closure refund to pay by hand', p['providerHasRefund'] === true ? 'the provider has this refund too: check before paying' : '', amountText(p['amount']), named('to source', amountText(p['sourceAmount'])), named('refund', uuidText(p['transferId'])), named('load', uuidText(p['loadTransferId'])), named('member', uuidText(p['partyId']))];
      default:
        return [str(p['summary']) || str(p['reason']).replace(/_/g, ' ')];
    }
  })().filter(Boolean);
  return (parts.join(' · ') || r.kind.replace(/_/g, ' ')).slice(0, 300);
}

const toCase = (r: Row): OpsCase => ({
  id: r.id,
  kind: r.kind,
  severity: r.severity,
  status: r.status,
  summary: summaryOf(r),
  payload: r.payload,
  openedAt: iso(r.opened_at),
  version: r.version,
  ...(r.assigned_to ? { assignedTo: r.assigned_to } : {}),
  ...(r.assigned_at ? { assignedAt: iso(r.assigned_at) } : {}),
  ...(r.decided_by ? { decidedBy: r.decided_by } : {}),
  ...(r.decided_at ? { decidedAt: iso(r.decided_at) } : {}),
  ...(r.decision_note ? { note: r.decision_note } : {}),
});

export interface CaseFilter {
  kind?: OpsCaseKind;
  status?: CaseStatus;
  /** A staff subject; the queue's "mine". */
  assignedTo?: string;
}

const encodeCursor = (c: { at: string; id: string }): string => Buffer.from(JSON.stringify(c)).toString('base64url');
function decodeCursor(raw: string | undefined): { at: string; id: string } | undefined {
  if (!raw) return undefined;
  try {
    const c = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as { at?: unknown; id?: unknown };
    if (typeof c.at === 'string' && typeof c.id === 'string' && !Number.isNaN(Date.parse(c.at)) && isUuidShape(c.id)) return { at: c.at, id: c.id };
  } catch {
    // fall through
  }
  throw new DomainError('VALIDATION_FAILED', 'cursor is not one this API gave out');
}

export class OpsCases {
  private readonly db: Database;
  private readonly audit: AuditService;
  private readonly ownerProvider: string | undefined;
  private readonly memberships: Pick<MembershipService, 'settlerFor'> | undefined;
  /**
   * `ownerProvider`: the funding provider whose failed-owner markers a resolved owner case clears (T-0788); none, and nothing is cleared.
   * `memberships`: settles the request of an unanswered membership case (T-2162); none, and such a case cannot be resolved.
   */
  constructor(db: Database, audit: AuditService, ownerProvider?: string, memberships?: Pick<MembershipService, 'settlerFor'>) {
    this.db = db;
    this.audit = audit;
    this.ownerProvider = ownerProvider;
    this.memberships = memberships;
  }

  /** Newest first, cursor-paged; filters combine. */
  async list(filter: CaseFilter, cursor?: string): Promise<{ items: OpsCase[]; nextCursor?: string }> {
    const after = decodeCursor(cursor);
    const r = await this.db.query<Row>(
      `select ${COLUMNS} from ops.case
        where kind = any($1) and ($2::text is null or kind = $2) and ($3::text is null or status = $3) and ($4::text is null or assigned_to = $4)
          and ($5::timestamptz is null or (opened_at, id) < ($5::timestamptz, $6::uuid))
        order by opened_at desc, id desc limit ${PAGE + 1}`,
      [[...OPS_CASE_KINDS], filter.kind ?? null, filter.status ?? null, filter.assignedTo ?? null, after?.at ?? null, after?.id ?? null],
    );
    const items = r.rows.slice(0, PAGE).map(toCase);
    const last = r.rows.length > PAGE ? r.rows[PAGE - 1] : undefined;
    return { items, ...(last ? { nextCursor: encodeCursor({ at: iso(last.opened_at), id: last.id }) } : {}) };
  }

  async get(id: string): Promise<OpsCase> {
    const r = isUuidShape(id) ? await this.db.query<Row>(`select ${COLUMNS} from ops.case where id = $1 and kind = any($2)`, [id, [...OPS_CASE_KINDS]]) : { rows: [] as Row[] };
    if (!r.rows[0]) throw new DomainError('NOT_FOUND', 'Case not found');
    return toCase(r.rows[0]);
  }

  /** The case is the actor's now, and under investigation. A decided case takes no assignment. */
  async assign(id: string, by: CaseActor, now: Date): Promise<OpsCase> {
    const current = await this.get(id);
    if (current.status === 'resolved' || current.status === 'dismissed') throw new DomainError('IDEMPOTENCY_CONFLICT', `This case is already ${current.status}`);
    return this.db.transaction(async (tx) => {
      const r = await tx.query<Row>(`update ops.case set assigned_to = $2, assigned_at = $3, status = 'investigating' where id = $1 and status in ('open', 'investigating') returning ${COLUMNS}`, [id, by.subject, now]);
      if (!r.rows[0]) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This case was decided a moment ago');
      await this.audit.record({ actorId: by.partyId, actorRole: by.role, action: 'case.assign', subject: id, reason: `Assigned to ${by.subject}`, before: { assignedTo: current.assignedTo ?? null }, after: { assignedTo: by.subject }, payload: { kind: current.kind } }, now, inTx(tx));
      return toCase(r.rows[0]);
    });
  }

  /**
   * Whether the case's order is still `fulfilling`. A late answer from the vendor can finish it, and it never returns to `fulfilling`, so this
   * needs no lock: the case of a finished order is closed like any other.
   */
  private async outcomeStillUnknown(payload: Record<string, unknown>): Promise<boolean> {
    const orderId = uuidText(payload['orderId']);
    return orderId !== '' && (await this.db.query(`select 1 from addons.addon_order where id = $1 and state = 'fulfilling'`, [orderId])).rows.length > 0;
  }

  /** The id of the case's refund while that refund has no final state. A refund that ended never opens again, so this needs no lock. */
  private async openRefundOf(payload: Record<string, unknown>): Promise<string | undefined> {
    const id = uuidText(payload['transferId']);
    if (id === '') return undefined;
    const open = await this.db.query(`select 1 from ops.transfer where id = $1 and kind = 'refund' and not (state::text = any($2::text[]))`, [id, [...TERMINAL_STATES]]);
    return open.rows.length > 0 ? id : undefined;
  }

  private async clearOwnerMarker(tx: SqlClient, payload: Record<string, unknown>): Promise<boolean> {
    const party = payload['partyId'];
    if (this.ownerProvider === undefined || typeof party !== 'string' || party === '') return false;
    return clearMarker(tx, { kind: ownerKind(this.ownerProvider), subjectId: party });
  }

  /**
   * T-1338: staff say the bank confirmed no account exists for an unconfirmed open attempt. Runs in the decision's transaction, after the case row
   * is locked (lock order: case, then `org.member`, T-1335). The ids come from the case's own payload, never from the request. Refused 409 (and
   * the decision rolls back) when the account is now known (a ref exists) or when `open` replayed that seq or the bank answered a frozen or closed
   * account: in those cases "absent" cannot be true, and the case payload's `bankAnswered` is advisory only, so the markers are what is read.
   * Returns whether this call wrote the outcome (first write wins).
   */
  private async recordAbsentOpen(tx: SqlClient, payload: Record<string, unknown>, now: Date): Promise<{ enrolmentId: string; seq: number; written: boolean }> {
    const enrolmentId = payload['enrolmentId'];
    const seq = payload['seq'];
    if (typeof enrolmentId !== 'string' || !isUuidShape(enrolmentId) || typeof seq !== 'number' || !Number.isInteger(seq) || seq < 1) {
      throw new DomainError('VALIDATION_FAILED', 'This case does not name an enrolment and an attempt', { reason: 'case_payload_invalid' });
    }
    // NOWAIT: `open`'s bank call holds this lock. Waiting behind it and then finding no marker (the call lost its answer and rolled back) would let
    // `absent` be written while an account may exist at the bank, so a held lock refuses the decision instead.
    let member: { rows: unknown[] };
    try {
      member = await tx.query('select 1 from org.member where id = $1 for update nowait', [enrolmentId]);
    } catch (e) {
      if ((e as { code?: unknown } | null)?.code === LOCK_NOT_AVAILABLE) throw new DomainError('IDEMPOTENCY_CONFLICT', 'A bank call for this per-diem is in flight; try again shortly', { reason: 'open_in_progress' });
      throw e;
    }
    if (member.rows.length === 0) throw new DomainError('NOT_FOUND', 'Enrolment not found');
    const ref = await tx.query('select 1 from ops.external_ref where entity_type = $1 and entity_id = $2 limit 1', [PERDIEM_ACCOUNT_REF, enrolmentId]);
    if (ref.rows.length > 0) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This open was confirmed by the bank; dismiss the case', { reason: 'account_exists' });
    if ((await getMarker(tx, PERDIEM_OPEN_REPLAY, enrolmentId, seq)) !== undefined || (await getMarker(tx, PERDIEM_OPEN_BANK_ANSWERED, enrolmentId, seq)) !== undefined) {
      throw new DomainError('IDEMPOTENCY_CONFLICT', 'The bank may already hold an account for this student: the open was retried or answered. Ask finance to retry the open, or dismiss the case', { reason: 'open_not_absent' });
    }
    // The last bank call for this attempt must have had time to settle: `open` starts no call after its call window, and the client gives up after its own timeout.
    const startedAt = await openAttemptCreatedAt(tx, enrolmentId, seq);
    if (startedAt === undefined) throw new DomainError('VALIDATION_FAILED', 'This case does not name an enrolment and an attempt', { reason: 'case_payload_invalid' });
    if (now.getTime() - startedAt.getTime() < OPEN_SETTLE_MS) {
      throw new DomainError('IDEMPOTENCY_CONFLICT', 'A bank call for this attempt may still be settling; ask the bank and decide again after a few minutes', { reason: 'open_settling' });
    }
    const written = await putMarker(tx, { kind: PERDIEM_OPEN_OUTCOME, subjectId: enrolmentId, seq, value: 'absent' });
    return { enrolmentId, seq, written };
  }

  /**
   * Resolved or dismissed, with a note; final. A suspense credit is resolved only through its deposit (T-0631). With `version`, only while the
   * case's facts are still the ones the person read (T-2001).
   */
  async decide(id: string, decision: CaseDecision, note: string, by: CaseActor, now: Date, version?: string): Promise<OpsCase> {
    if (!DECISIONS.includes(decision)) throw new DomainError('VALIDATION_FAILED', `decision must be one of ${DECISIONS.join(', ')}`);
    const trimmed = note.trim();
    if (!trimmed || trimmed.length > MAX_NOTE) throw new DomainError('VALIDATION_FAILED', `note must be 1 to ${MAX_NOTE} characters`);
    const current = await this.get(id);
    if (current.status === 'resolved' || current.status === 'dismissed') throw new DomainError('IDEMPOTENCY_CONFLICT', `This case is already ${current.status}`);
    if (current.kind === 'suspense' && decision === 'resolved') {
      throw new DomainError('VALIDATION_FAILED', 'A suspense credit is resolved by recording it against an institution; dismiss it only when the money went back to its sender', { reason: 'resolve_through_deposit' });
    }
    // T-1840: while the outcome is unknown neither decision is taken here: the case is closed with its order, by two finance members
    // (admin/addon-resolution.ts).
    if (current.kind === ADDON_FULFILMENT_UNKNOWN_CASE && (await this.outcomeStillUnknown(current.payload))) {
      throw new DomainError('VALIDATION_FAILED', 'An eSIM purchase with no known outcome is settled on its order, by two finance members', { reason: 'settle_on_order' });
    }
    // T-2132: the member is owed the refund until it has ended.
    const refundId = current.kind === BY_HAND_CASE ? await this.openRefundOf(current.payload) : undefined;
    if (refundId !== undefined) {
      throw new DomainError('VALIDATION_FAILED', `Refund ${refundId} is still open, so its case is neither resolved nor dismissed`, { reason: 'refund_open', refundId });
    }
    // T-2162: the provider is read before the transaction; what it said is applied inside it.
    const unanswered = current.kind === ORPHAN_SUBSCRIPTION_CASE && current.payload['reason'] === UNCONFIRMED_REASON;
    // T-2259: only a resolution ends or links the request, so its case stays until it is resolved.
    if (unanswered && decision === 'dismissed') throw new DomainError('IDEMPOTENCY_CONFLICT', 'The case of an unanswered membership request is resolved, not dismissed', { reason: 'request_resolve_only' });
    const ender = unanswered ? REQUEST_ENDERS.find((r) => (by.roles ?? [by.role]).includes(r)) : undefined;
    if (unanswered && !ender) throw new DomainError('FORBIDDEN', 'Only finance or an admin resolves the case of an unanswered membership request');
    const membershipId = unanswered ? uuidText(current.payload['membershipId']) : '';
    let settle: Awaited<ReturnType<MembershipService['settlerFor']>> | undefined;
    if (unanswered) {
      if (!this.memberships) throw new Error('OpsCases: no membership service to settle the request with');
      settle = await this.memberships.settlerFor(membershipId, now);
    }
    return this.db.transaction(async (tx) => {
      if (version !== undefined) {
        // Compared under the row lock, which the decision then holds to its end, and before anything is written. A case decided meanwhile falls
        // through to its own 409 below.
        const held = (await tx.query<{ status: CaseStatus; version: string }>(`select status, ${VERSION_SQL} as version from ops.case where id = $1 for update`, [id])).rows[0];
        if ((held?.status === 'open' || held?.status === 'investigating') && held.version !== version) {
          throw new DomainError('IDEMPOTENCY_CONFLICT', 'This case changed after you read it; read it again before you decide', { reason: 'case_changed' });
        }
      }
      const r = await tx.query<Row>(
        `update ops.case set status = $2, decided_by = $3, decided_at = $4, decision_note = $5, resolved_at = $4, resolved_by = $6::uuid, resolution = $5
          where id = $1 and status in ('open', 'investigating') returning ${COLUMNS}`,
        [id, decision, by.subject, now, trimmed, by.partyId],
      );
      if (!r.rows[0]) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This case was decided a moment ago');
      // T-0788: staff resolving a failed-owner case say the owner is fixed, so its marker goes in the SAME transaction as the decision (both
      // stand or neither does; a replay finds the case decided and never reaches here). Dismissing leaves the marker: credits stay blocked.
      const cleared = decision === 'resolved' && current.kind === OWNER_FAILED_CASE ? await this.clearOwnerMarker(tx, current.payload) : undefined;
      // T-1338: staff resolving an unconfirmed open say the bank confirmed no account, so the outcome `absent` goes in the SAME transaction as the
      // decision and its audit row. Dismissing writes no outcome: the attempt keeps blocking the closure.
      const absent = decision === 'resolved' && current.kind === PERDIEM_OPEN_UNCONFIRMED_CASE ? await this.recordAbsentOpen(tx, r.rows[0].payload, now) : undefined;
      const settled = settle ? await settle(tx, now) : undefined;
      await this.audit.record({ actorId: by.partyId, actorRole: ender ?? by.role, action: `case.${decision}`, subject: id, reason: trimmed, before: { status: current.status }, after: { status: decision }, payload: { kind: current.kind, ...(settled ? { membershipId, outcome: settled } : {}), ...(cleared === undefined ? {} : { markerCleared: cleared }), ...(absent ? { enrolmentId: absent.enrolmentId, seq: absent.seq, outcome: 'absent', written: absent.written } : {}) } }, now, inTx(tx));
      return toCase(r.rows[0]);
    });
  }
}

const actorOf = (p: ReturnType<typeof requireStaff>): CaseActor => ({ subject: p.subject ?? p.partyId, partyId: p.partyId, role: p.roles.find((r) => (CASE_WORKERS as readonly string[]).includes(r)) ?? 'ops', roles: p.roles });

function filterOf(q: Record<string, string | undefined>, me: string): CaseFilter {
  const kind = q['kind'];
  if (kind !== undefined && !(OPS_CASE_KINDS as readonly string[]).includes(kind)) throw new DomainError('VALIDATION_FAILED', `kind must be one of ${OPS_CASE_KINDS.join(', ')}`);
  const status = q['status'];
  if (status !== undefined && !(STATUSES as readonly string[]).includes(status)) throw new DomainError('VALIDATION_FAILED', `status must be one of ${STATUSES.join(', ')}`);
  const assignee = q['assignee'];
  if (assignee !== undefined && assignee !== 'me') throw new DomainError('VALIDATION_FAILED', 'assignee can only be me');
  return { ...(kind ? { kind: kind as OpsCaseKind } : {}), ...(status ? { status: status as CaseStatus } : {}), ...(assignee ? { assignedTo: me } : {}) };
}

/** /admin/cases (T-0930). */
export function caseHandlers(cases: OpsCases): Record<string, Handler> {
  return {
    listAdminCases: route(async (req) => {
      const p = requireStaff(req);
      return ok(await cases.list(filterOf(req.query, p.subject ?? p.partyId), req.query['cursor']));
    }),
    getAdminCase: route(async (req) => {
      requireStaff(req);
      return ok(await cases.get(req.params['id'] ?? ''));
    }),
    assignAdminCase: route(async (req) => ok(await cases.assign(req.params['id'] ?? '', actorOf(requireStaff(req, ...CASE_WORKERS)), req.now))),
    decideAdminCase: route(async (req) => {
      const by = actorOf(requireStaff(req, ...CASE_WORKERS));
      const b = (req.body ?? {}) as { decision?: unknown; note?: unknown; version?: unknown };
      if (typeof b.decision !== 'string' || typeof b.note !== 'string') throw new DomainError('VALIDATION_FAILED', 'decision and note are required');
      if (b.version !== undefined && (typeof b.version !== 'string' || !VERSION_SHAPE.test(b.version))) throw new DomainError('VALIDATION_FAILED', 'version must be the one the case was read with', { field: 'version' });
      return ok(await cases.decide(req.params['id'] ?? '', b.decision as CaseDecision, b.note, by, req.now, b.version));
    }),
  };
}
