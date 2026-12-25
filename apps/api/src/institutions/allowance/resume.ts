// `resumePendingAllowances` (T-1289, REQ-INS-029): finishes the per-diem allowance payments a run left `pending` and closes the run once
// its LATEST attempt has ended with nothing pending. A function only; the worker job that calls it is T-1294.
//
// Each pending row is driven through `creditPerDiem` under its stored transfer key with the AMOUNT OF THE STORED TRANSFER (an edited
// schedule must not turn the retry into IDEMPOTENCY_CONFLICT), which resumes a leg that already left and never makes a second `move`.
// The row is then written by `recordPayment` (T-1292 rule 4: the row follows the transfer, a `paid` row never changes). A pending row
// with NO transfer under its key sent nothing to the bank and is recorded `failed` with `not_sent`, in one transaction under the LEG
// lock the T-1284 driver takes on the key, after checking again that no transfer exists. A leg that may still land is never `failed`.
// A leg still `created` that can no longer start (the member closed, or the institution's home changed) ends `failed` unsent (T-2118), so its
// row is final and its run can close. With `wallet.perDiem` off nothing is ended.
//
// `closeStoppedLedgerRuns` (T-2176) is the ledger rail's: a run still `running` longer than an attempt may take is ended under the run lock, each
// transfer by its own journals. It starts no payment.
//
// Locks: the leg lock and the run lock are never held together, and `creditPerDiem` never runs while the run lock is held. The run is
// closed in its own transaction under the run lock `recordRun` takes (`allowance-run:{workflowId}`), only when the latest attempt's
// `allowance_ended` marker exists, the run is still `running`, there are at least `member_count` rows and none is pending.
import { DomainError, type Money } from '@zuz/domain';
import type { Database, SqlClient } from '../../db.ts';
import { openCase } from '../../ops/cases.ts';
import { putMarker } from '../../ops/workflow-marker.ts';
import { enqueue } from '../../transfers/outbox.ts';
import { PER_DIEM_FLAG } from '../../wallet/member-accounts.ts';
import { anyClosed } from '../../wallet/member-closed.ts';
import { creditNote, creditPerDiem, type PerDiemCreditDeps } from '../../wallet/per-diem-credit.ts';
import { lockLeg } from '../../wallet/per-diem-leg.ts';
import { ALLOWANCE_ATTEMPT_STALE_MS, CLOSED_END, endByJournal, ENDED_KIND, endUnsent, lockRun, PER_DIEM_NOTE, RAIL_KIND, RUN_STOPPED_END, STARTED_KIND, STORED_NOTE } from './activities.ts';
import type { AllowanceActivities } from './workflow.ts';

export interface ResumeDeps extends PerDiemCreditDeps {
  /** The activities' `recordPayment`: the one writer of a per-diem payment row (T-1292). */
  payments: Pick<AllowanceActivities, 'recordPayment'>;
}

export interface ResumeResult {
  /** Rows that were `pending` and are now `paid`. */
  paid: number;
  /** Rows now `failed`: the bank's final refusal, or a payment ended before the bank was asked. */
  failed: number;
  /** Rows recorded `failed` with `not_sent` (no transfer existed under the key). */
  notSent: number;
  /** Rows still `pending` (the leg may still land), or left as they were. */
  pending: number;
  /** The workflow ids of the runs this pass closed. */
  closed: string[];
}

export const NOT_SENT = 'not_sent';
/** The failure code of a leg ended unsent because the institution's per-diem home is another one than it was made against (T-2118). */
export const HOME_CHANGED = 'home_changed';
/** The case a pending row opens when this worker cannot drive it (never a failure of the payment): finance or engineering looks at the key. */
export const RESUME_BLOCKED_CASE = 'allowance_resume_blocked';
export const resumeBlockedKey = (transferKey: string): string => `allowance-resume:${transferKey}`;

interface PendingRow {
  workflow_id: string;
  member_party_id: string;
  transfer_key: string;
  attempts: number;
}

export async function resumePendingAllowances(deps: ResumeDeps, now: Date, limit = 50): Promise<ResumeResult> {
  const out: ResumeResult = { paid: 0, failed: 0, notSent: 0, pending: 0, closed: [] };
  // Per-diem runs only: the rail marker is keyed by the schedule and the run date's day number (T-1287). Oldest `updated_at` first, with the
  // workflow and member as the explicit tiebreak (never the id alone).
  const rows = await deps.db.query<PendingRow>(
    `select ap.workflow_id, ap.member_party_id, ap.transfer_key, ap.attempts
       from org.allowance_payment ap
       join org.allowance_run r on r.workflow_id = ap.workflow_id
       join ops.workflow_marker rail on rail.kind = $1 and rail.subject_id = r.schedule_id and rail.seq = (r.run_date - date '1970-01-01') and rail.value = 'per_diem'
      where ap.status = 'pending'
      order by ap.updated_at, ap.workflow_id, ap.member_party_id
      limit $2`,
    [RAIL_KIND, limit],
  );
  const touched = new Set<string>();
  let fault: unknown;
  for (const row of rows.rows) {
    touched.add(row.workflow_id);
    try {
      const r = await resumeRow(deps, row, now);
      out[r] += 1;
    } catch (e) {
      // One bad row never stops the pass or the closing of the others; the first unexpected error is raised once the pass is done.
      fault ??= e;
      out.pending += 1;
      await block(deps, row, now, 'error').catch(() => undefined);
    }
  }

  // Runs that may be ready to close: the ones touched, and the ones whose rows all became final before this pass (a crash after the last
  // row and before the close). Each is re-checked under the run lock.
  const ended = await deps.db.query<{ workflow_id: string }>(
    `select r.workflow_id
       from org.allowance_run r
       join ops.workflow_marker rail on rail.kind = $1 and rail.subject_id = r.schedule_id and rail.seq = (r.run_date - date '1970-01-01') and rail.value = 'per_diem'
      where r.status = 'running'
        -- Only runs that can close now, so a run that cannot (a pending row, too few rows) never holds a place in the scan.
        and not exists (select 1 from org.allowance_payment p where p.workflow_id = r.workflow_id and p.status = 'pending')
        and (select count(*) from org.allowance_payment p where p.workflow_id = r.workflow_id) >= r.member_count
        and exists (select 1 from ops.workflow_marker e where e.kind = $3 || r.run_date::text and e.subject_id = r.schedule_id
                      and e.seq = (select max(s.seq) from ops.workflow_marker s where s.kind = $4 || r.run_date::text and s.subject_id = r.schedule_id))
      order by r.workflow_id
      limit $2`,
    [RAIL_KIND, limit, ENDED_KIND(''), STARTED_KIND('')],
  );
  for (const e of ended.rows) touched.add(e.workflow_id);
  for (const wf of [...touched].sort()) {
    if (await closeRun(deps, wf, now)) out.closed.push(wf);
  }
  if (fault !== undefined) throw fault;
  return out;
}

/** One pending row: `paid`, `failed`, `notSent`, or `pending` (left pending, whatever the reason). */
async function resumeRow(deps: ResumeDeps, row: PendingRow, now: Date): Promise<'paid' | 'failed' | 'notSent' | 'pending'> {
  const { workflow_id: wf, member_party_id: member, transfer_key: key } = row;
  const t = await deps.transfers.byKey(key);
  if (!t) return (await markNotSent(deps, row, now)) ? 'notSent' : 'pending';
  const stored = t.kind === 'allowance' ? STORED_NOTE.exec(t.note ?? '') : null;
  // A transfer the ledger path made is never driven here: creditPerDiem would only open a rail-conflict case.
  if (!stored) {
    await block(deps, row, now, 'ledger_transfer');
    return 'pending';
  }
  // The end is read back below: `creditPerDiem` answers a failed leg with its code and no bank call.
  if (t.state === 'created' && (await deps.flags.isOn(PER_DIEM_FLAG))) {
    const end = await cannotStart(deps, stored[1]!, member, t.note!);
    if (end) await endUnsent(deps.transfers, t.id, end, now);
  }
  let status: 'paid' | 'failed' | 'pending' = 'pending';
  let reason: string | undefined;
  try {
    const o = await creditPerDiem(deps, { key, enrolmentId: stored[1]!, amount: t.amount as Money }, now);
    if (o.status === 'settled') status = 'paid';
    else if (o.status === 'rejected') {
      status = 'failed';
      reason = o.reason ?? 'rejected';
    }
  } catch (e) {
    // PROVIDER_UNAVAILABLE is a leg that may still land; any other refusal of a leg already at the bank changes nothing here.
    if (!(e instanceof DomainError)) throw e;
    if (e.code !== 'PROVIDER_UNAVAILABLE') {
      await block(deps, row, now, e.code);
      return 'pending';
    }
  }
  await deps.payments.recordPayment(wf, member, key, status, row.attempts, undefined, reason);
  const after = await deps.db.query<{ status: string }>('select status from org.allowance_payment where workflow_id = $1 and member_party_id = $2', [wf, member]);
  const written = after.rows[0]?.status;
  return written === 'paid' ? 'paid' : written === 'failed' ? 'failed' : 'pending';
}

/**
 * Why a `created` leg can no longer start, the first that holds, or `undefined`. A home that reads `undefined` is not a changed one. A read that
 * fails throws, so nothing is ended on it.
 */
async function cannotStart(deps: ResumeDeps, enrolmentId: string, memberPartyId: string, note: string): Promise<{ failureCode: string; reason: string } | undefined> {
  if (await anyClosed(deps.db, [memberPartyId])) return CLOSED_END;
  const m = await deps.db.query<{ institution_id: string }>('select institution_id from org.member where id = $1', [enrolmentId]);
  const institutionId = m.rows[0]?.institution_id;
  const home = institutionId ? await deps.homeOf(institutionId) : undefined;
  return home !== undefined && creditNote(enrolmentId, home) !== note ? { failureCode: HOME_CHANGED, reason: 'home changed' } : undefined;
}

/**
 * A pending row this worker cannot drive stays pending (never failed), but it rotates to the back of the queue (`updated_at` bumped) and
 * opens ONE case per key, so the oldest blocked rows never hold the front of the queue. The payload is the key and a reason code only.
 */
async function block(deps: ResumeDeps, row: PendingRow, now: Date, reason: string): Promise<void> {
  await deps.db.query(`update org.allowance_payment set updated_at = $3 where workflow_id = $1 and member_party_id = $2 and status = 'pending'`, [row.workflow_id, row.member_party_id, now]);
  await openCase(deps.db, { kind: RESUME_BLOCKED_CASE, dedupeKey: resumeBlockedKey(row.transfer_key), severity: 'high', payload: { transferKey: row.transfer_key, reason }, now });
}

/**
 * A pending row with no transfer sent nothing to the bank. In ONE transaction: the leg lock of the key, a second look for a transfer, and
 * the update `where status = 'pending'`. A rerun that creates the transfer later takes the same leg lock before its bank call, so its call
 * and its `recordPayment` follow this commit; a transfer created before the check is seen and the row is left.
 */
async function markNotSent(deps: ResumeDeps, row: PendingRow, now: Date): Promise<boolean> {
  return deps.db.transaction(async (tx) => {
    // The leg lock `PerDiemLeg.run` takes on the key (T-1284); no run lock is taken here.
    await lockLeg(tx, row.transfer_key);
    const t = await tx.query('select 1 from ops.transfer where idempotency_key = $1', [row.transfer_key]);
    if (t.rowCount > 0) return false;
    const u = await tx.query(
      `update org.allowance_payment set status = 'failed', error = $4, updated_at = $3 where workflow_id = $1 and member_party_id = $2 and status = 'pending'`,
      [row.workflow_id, row.member_party_id, now, NOT_SENT],
    );
    return u.rowCount > 0;
  });
}

/** Closes the run when its latest attempt ended with pending rows and they are all final now; true when this call closed it. */
async function closeRun(deps: ResumeDeps, wf: string, now: Date): Promise<boolean> {
  return deps.db.transaction(async (tx: SqlClient) => {
    // The run lock `recordRun` takes (T-1292).
    await lockRun(tx, wf);
    const run = await tx.query<{ status: string; schedule_id: string; run_date: string; member_count: number; currency: string }>(
      'select status, schedule_id, run_date::text as run_date, member_count, currency from org.allowance_run where workflow_id = $1',
      [wf],
    );
    const r = run.rows[0];
    if (!r || r.status !== 'running') return false;
    const runDate = r.run_date.slice(0, 10);
    const latest = await tx.query<{ seq: number | null }>('select max(seq) as seq from ops.workflow_marker where kind = $1 and subject_id = $2', [STARTED_KIND(runDate), r.schedule_id]);
    const attempt = latest.rows[0]?.seq;
    if (attempt === null || attempt === undefined) return false;
    // Only the latest attempt's own ended marker closes: an earlier attempt's never closes a rerun that is going.
    const ended = await tx.query('select 1 from ops.workflow_marker where kind = $1 and subject_id = $2 and seq = $3', [ENDED_KIND(runDate), r.schedule_id, attempt]);
    if (ended.rowCount === 0) return false;
    const c = await tx.query<{ status: string; n: string }>('select status, count(*)::text as n from org.allowance_payment where workflow_id = $1 group by status', [wf]);
    const count = (st: string) => Number(c.rows.find((x) => x.status === st)?.n ?? 0);
    const rows = count('paid') + count('failed') + count('pending');
    if (count('pending') > 0 || rows < r.member_count) return false;
    const failures = count('failed');
    const paid = await tx.query<{ total: string }>(
      `select coalesce(sum(t.amount_minor), 0)::text as total from org.allowance_payment ap join ops.transfer t on t.idempotency_key = ap.transfer_key where ap.workflow_id = $1 and ap.status = 'paid'`,
      [wf],
    );
    const status = failures === 0 ? 'completed' : 'failed';
    const u = await tx.query(`update org.allowance_run set status = $2, failures = $3, completed_at = $4 where workflow_id = $1 and status = 'running'`, [wf, status, failures, now]);
    if (u.rowCount === 0) return false;
    const sent = await tx.query(`select 1 from ops.outbox where aggregate = 'allowance_run' and type = 'allowance.run.completed' and payload->>'workflowId' = $1 and payload->>'attempt' = $2`, [wf, String(attempt)]);
    if (sent.rowCount === 0) {
      const inst = await tx.query<{ institution_id: string }>('select institution_id from org.allowance_schedule where id = $1', [r.schedule_id]);
      await enqueue(tx, 'allowance_run', r.schedule_id, 'allowance.run.completed', {
        institutionId: inst.rows[0]?.institution_id,
        workflowId: wf,
        attempt,
        status,
        paid: String(count('paid')),
        failures: String(failures),
        total: { minor: BigInt(paid.rows[0]?.total ?? '0'), currency: r.currency },
      });
    }
    return true;
  });
}

export interface StoppedRunsResult {
  /** Payments this pass recorded `paid`: their journal was posted. */
  paid: number;
  /** Payments ended unsent. */
  notSent: number;
  /** The workflow ids of the runs this pass closed. */
  closed: string[];
}

/** The ledger-rail runs an attempt left `running`, oldest first. A run that fails never stops the others; the first error is raised after the pass. */
export async function closeStoppedLedgerRuns(deps: { db: Database }, now: Date, limit = 50): Promise<StoppedRunsResult> {
  const out: StoppedRunsResult = { paid: 0, notSent: 0, closed: [] };
  const runs = await deps.db.query<{ workflow_id: string }>(
    `select r.workflow_id from org.allowance_run r
      where r.status = 'running' and r.started_at <= $1
        and not exists (select 1 from ops.workflow_marker rail where rail.kind = $2 and rail.subject_id = r.schedule_id and rail.seq = (r.run_date - date '1970-01-01') and rail.value = 'per_diem')
      order by r.started_at, r.workflow_id
      limit $3`,
    [new Date(now.getTime() - ALLOWANCE_ATTEMPT_STALE_MS), RAIL_KIND, limit],
  );
  let fault: unknown;
  for (const { workflow_id: wf } of runs.rows) {
    try {
      const r = await closeStoppedRun(deps.db, wf, now);
      if (!r) continue;
      out.paid += r.paid;
      out.notSent += r.notSent;
      out.closed.push(wf);
    } catch (e) {
      fault ??= e;
    }
  }
  if (fault !== undefined) throw fault;
  return out;
}

/**
 * One transaction under the run lock, which a start and a ledger payment's posting take too: either sees what the other wrote. The latest
 * attempt's age is read under it, so a run being worked on is not taken. Payments with no transfer get no row; the run's failures count them.
 */
async function closeStoppedRun(db: Database, wf: string, now: Date): Promise<{ paid: number; notSent: number } | undefined> {
  return db.transaction(async (tx) => {
    await lockRun(tx, wf);
    const run = await tx.query<{ status: string; schedule_id: string; institution_id: string; run_date: string; member_count: number; currency: string; started_at: string | Date }>(
      `select r.status, r.schedule_id, s.institution_id, r.run_date::text as run_date, r.member_count, r.currency, r.started_at
         from org.allowance_run r join org.allowance_schedule s on s.id = r.schedule_id where r.workflow_id = $1`,
      [wf],
    );
    const r = run.rows[0];
    if (!r || r.status !== 'running') return undefined;
    const runDate = r.run_date.slice(0, 10);
    const latest = (await tx.query<{ seq: number; value: string }>('select seq, value from ops.workflow_marker where kind = $1 and subject_id = $2 order by seq desc limit 1', [STARTED_KIND(runDate), r.schedule_id])).rows[0];
    // A start time that is not a number counts as old, as in `startRun`.
    if (now.getTime() - (latest ? Number(latest.value) : new Date(r.started_at).getTime()) < ALLOWANCE_ATTEMPT_STALE_MS) return undefined;
    const done = { paid: 0, notSent: 0 };
    // A per-diem leg is a payment at the bank and is never ended here.
    const legs = await tx.query<{ id: string; idempotency_key: string; to_party_id: string; state: string; failure_code: string | null }>(
      `select id, idempotency_key, to_party_id, state, failure_code from ops.transfer where kind = 'allowance' and starts_with(idempotency_key, $1) and (note is null or note not like $2) order by id for update`,
      [`${wf}:`, `${PER_DIEM_NOTE}%`],
    );
    for (const t of legs.rows) {
      const written = await endByJournal(tx, t, RUN_STOPPED_END, now);
      if (written) done[written === 'paid' ? 'paid' : 'notSent'] += 1;
    }
    // The attempts so far are over: `payMember` posts nothing more for them.
    if (latest) await putMarker(tx, { kind: ENDED_KIND(runDate), subjectId: r.schedule_id, seq: latest.seq, value: 'stopped' });
    const c = await tx.query<{ paid: number; unpaid: number; total: string }>(
      `select count(*) filter (where ap.status = 'paid')::int as paid, count(*) filter (where ap.status <> 'paid')::int as unpaid,
              coalesce(sum(t.amount_minor) filter (where ap.status = 'paid'), 0)::text as total
         from org.allowance_payment ap left join ops.transfer t on t.idempotency_key = ap.transfer_key where ap.workflow_id = $1`,
      [wf],
    );
    const { paid, unpaid, total } = c.rows[0]!;
    // A student the run never reached has no row and is counted all the same.
    const failures = Math.max(unpaid, r.member_count - paid);
    const status = failures === 0 ? 'completed' : 'failed';
    await tx.query('update org.allowance_run set status = $2, failures = $3, completed_at = $4 where workflow_id = $1', [wf, status, failures, now]);
    // One completion event per ledger run, as `emitSummary` sends it.
    const sent = await tx.query(`select 1 from ops.outbox where aggregate = 'allowance_run' and type = 'allowance.run.completed' and payload->>'workflowId' = $1`, [wf]);
    if (sent.rowCount === 0) {
      await enqueue(tx, 'allowance_run', r.schedule_id, 'allowance.run.completed', { institutionId: r.institution_id, workflowId: wf, status, paid: String(paid), failures: String(failures), total: { minor: BigInt(total), currency: r.currency } });
    }
    return done;
  });
}
