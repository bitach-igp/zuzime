// Allowance runs (T-0604, REQ-INS-003/004, SEQ-07): dry-run preview, approval(s), then one
// workflow keyed allowance:{schedule}:{date} that fans out one payment per member (max 20 in
// flight), retries a failed child 3× and reports it, and never pays anyone twice on a rerun.
//
// The workflow logic is deterministic over an `activities` interface so tests drive it
// without a vendor and the scheduler (ADR-002) runs it unchanged.
import { DomainError, money, toWire, type Money } from '@zuz/domain';
import { approversRequired } from '../../approvals/service.ts';

export interface AllowanceMember {
  memberPartyId: string;
}

/** How many people a run pays and how much in all, as its preview showed them (T-2332). */
export interface ExpectedRun {
  memberCount: number;
  total: Money;
}

export interface Preview {
  workflowId: string;
  scheduleId: string;
  runDate: string;
  memberCount: number;
  total: Money;
  members: readonly AllowanceMember[];
  requiresSecondApproval: boolean;
}

export interface RunSummary {
  workflowId: string;
  status: 'completed' | 'failed' | 'running';
  paid: number;
  /** Payments the bank has not answered finally; while any is pending the run stays `running`. */
  pending: number;
  failures: number;
  total: Money;
  /** The attempt (the run's start count for this schedule and date, from 0) that produced this summary (T-1292). */
  attempt: number;
  /** Set when a newer attempt took over mid-run: this invocation stopped paying and wrote no end. */
  superseded?: boolean;
}

/** What the per-diem end of an attempt read from the payment rows (T-1292): the run's real status and counts. */
export interface AttemptEnd {
  status: 'completed' | 'failed' | 'running';
  paid: number;
  pending: number;
  failures: number;
  total: Money;
}

/** The side effects, each idempotent by the ids it receives. */
export interface AllowanceActivities {
  loadSchedule(scheduleId: string): Promise<{ institutionId: string; amount: Money; memberFilter: readonly string[]; active: boolean }>;
  listMembers(institutionId: string, filter: readonly string[]): Promise<readonly AllowanceMember[]>;
  /**
   * Records the run's status. With `extra.attempt` on the per-diem rail the END is decided from the payment rows, only for the latest attempt (T-1292):
   * pending rows keep the run `running`, whatever `status` says.
   */
  recordRun(preview: Preview, status: 'preview' | 'awaiting_second_approval' | 'running' | 'completed' | 'failed', extra?: { failures?: number; attempt?: number }): Promise<AttemptEnd | void>;
  /** Whether the run is covered by the approval given for it (T-2333, PRV-207). */
  isApproved(workflowId: string, total: Money, requestedBy: string, memberCount: number): Promise<boolean>;
  /**
   * Records the run as running only if the institution can cover what it still owes (T-0616, REQ-INS-008):
   * the check and the record commit together, so two runs cannot both pass on the same headroom.
   * Throws INSUFFICIENT_FUNDS otherwise, and nobody is paid. Answers the attempt's seq (0, 1, ...), which travels with the run (T-1292).
   */
  startRun(preview: Preview): Promise<number>;
  /**
   * Pays one member under `transferKey`. Answers `paid` (a per-diem payment has no journal) or `pending` (the bank has not decided; the
   * money may land). Throws `PaymentRejected` for a final refusal (never retried) or any other error (retried).
   * On the per-diem rail it throws `AttemptSuperseded` before any bank call when `attempt` is no longer the latest (T-1292).
   */
  payMember(workflowId: string, transferKey: string, memberPartyId: string, amount: Money, attempt?: number): Promise<{ status: 'paid'; journalId?: string } | { status: 'pending' }>;
  recordPayment(workflowId: string, memberPartyId: string, transferKey: string, status: 'paid' | 'failed' | 'pending', attempts: number, journalId?: string, error?: string, attempt?: number): Promise<void>;
  emitSummary(summary: RunSummary): Promise<void>;
}

/** A final refusal of one payment under its key: retrying asks nobody, so the workflow records it after one attempt. */
export class PaymentRejected extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(reason);
    this.name = 'PaymentRejected';
    this.reason = reason;
  }
}

/** A newer attempt of the same run exists: this one pays nobody else. Never retried, never recorded as a failure (T-1292). */
export class AttemptSuperseded extends Error {
  readonly attempt: number;
  constructor(attempt: number) {
    super('attempt_superseded');
    this.name = 'AttemptSuperseded';
    this.attempt = attempt;
  }
}

export const MAX_PARALLEL = 20;
export const CHILD_RETRIES = 3;

export const workflowId = (scheduleId: string, runDate: string): string => `allowance:${scheduleId}:${runDate}`;
export const transferKey = (wf: string, memberPartyId: string): string => `${wf}:${memberPartyId}`;

/** Refuses a run whose list is not the one it was asked for with: the count, the currency and the amount must each be the same (T-2332). */
export function requireExpected(p: Pick<Preview, 'memberCount' | 'total'>, expected: ExpectedRun): void {
  if (p.memberCount === expected.memberCount && p.total.currency === expected.total.currency && p.total.minor === expected.total.minor) return;
  throw new DomainError('IDEMPOTENCY_CONFLICT', 'The people or the total of this run changed; this request paid nobody', { reason: 'run_changed', current: { memberCount: p.memberCount, total: toWire(p.total) } });
}

/** The run's plan with the amount each member is paid, both from one reading. */
async function plan(a: AllowanceActivities, scheduleId: string, runDate: string): Promise<{ p: Preview; amount: Money }> {
  const s = await a.loadSchedule(scheduleId);
  if (!s.active) throw new DomainError('VALIDATION_FAILED', 'Schedule is not active');
  const members = await a.listMembers(s.institutionId, s.memberFilter);
  const total = money(s.amount.minor * BigInt(members.length), s.amount.currency);
  const p: Preview = { workflowId: workflowId(scheduleId, runDate), scheduleId, runDate, memberCount: members.length, total, members, requiresSecondApproval: approversRequired('allowance_run', total) > 1 };
  await a.recordRun(p, 'preview');
  return { p, amount: s.amount };
}

export const preview = async (a: AllowanceActivities, scheduleId: string, runDate: string): Promise<Preview> => (await plan(a, scheduleId, runDate)).p;

/**
 * The workflow body. Deterministic: every effect goes through `a`; concurrency is bounded; results are idempotent. A request passes the numbers it
 * was made with as `expected`: they are compared with the list paid below, before the run asks for or gets an approval (T-2332).
 */
export async function run(a: AllowanceActivities, scheduleId: string, runDate: string, requestedBy: string, expected?: ExpectedRun): Promise<RunSummary> {
  const { p, amount } = await plan(a, scheduleId, runDate);
  if (expected) requireExpected(p, expected);
  if (!(await a.isApproved(p.workflowId, p.total, requestedBy, p.members.length))) {
    await a.recordRun(p, 'awaiting_second_approval');
    throw new DomainError('FORBIDDEN', 'Awaiting second approval', { workflowId: p.workflowId });
  }
  const attempt = await a.startRun(p);
  let superseded = false;
  let paid = 0;
  let pending = 0;
  let failures = 0;
  const queue = [...p.members];
  const worker = async () => {
    for (let m = queue.shift(); m; m = queue.shift()) {
      const key = transferKey(p.workflowId, m.memberPartyId);
      let attempts = 0;
      let failed = false;
      let lastError = '';
      while (attempts < CHILD_RETRIES) {
        attempts += 1;
        try {
          const answer = await a.payMember(p.workflowId, key, m.memberPartyId, amount, attempt);
          if (answer.status === 'pending') {
            await a.recordPayment(p.workflowId, m.memberPartyId, key, 'pending', attempts, undefined, undefined, attempt);
            pending += 1;
          } else {
            await a.recordPayment(p.workflowId, m.memberPartyId, key, 'paid', attempts, answer.journalId, undefined, attempt);
            paid += 1;
          }
          failed = false;
          lastError = '';
          break;
        } catch (e) {
          // A superseded attempt stops at once: no retry, no failure, and the queue is dropped so nobody else is paid by this invocation.
          if (e instanceof AttemptSuperseded) {
            superseded = true;
            queue.length = 0;
            return;
          }
          failed = true;
          // An empty reason or message must still fail the payment, so it gets a fallback.
          lastError = (e instanceof PaymentRejected ? e.reason : (e as Error).message) || (e instanceof PaymentRejected ? 'rejected' : 'error');
          // A rejection is final for its key: do not ask again.
          if (e instanceof PaymentRejected) break;
        }
      }
      if (failed) {
        failures += 1;
        await a.recordPayment(p.workflowId, m.memberPartyId, key, 'failed', attempts, undefined, lastError, attempt);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(MAX_PARALLEL, Math.max(1, p.members.length)) }, worker));
  if (superseded) return { workflowId: p.workflowId, status: 'running', superseded: true, attempt, paid, pending, failures, total: money(amount.minor * BigInt(paid), amount.currency) };
  const status = pending > 0 ? 'running' : failures === 0 ? 'completed' : 'failed';
  const summary: RunSummary = { workflowId: p.workflowId, status, paid, pending, failures, attempt, total: money(amount.minor * BigInt(paid), amount.currency) };
  const end = await a.recordRun(p, status, { failures, attempt });
  // On the per-diem rail the end read the rows: they, not this invocation's counts, say how the run stands (and the event is already enqueued).
  if (end) return { ...summary, status: end.status, paid: end.paid, pending: end.pending, failures: end.failures, total: end.total };
  // The run's one completion event goes out only when nothing is pending (and the activity sends it at most once).
  if (status !== 'running') await a.emitSummary(summary);
  return summary;
}
