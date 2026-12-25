// `sweepOrphanLegs` (T-1296, REQ-INS-029): an allowance leg at the bank with no `org.allowance_payment` row (a SUPERSEDED attempt crashed between
// `creditPerDiem` and `recordPayment`, for a student the latest attempt does not list) gets its row and ONE `allowance_late_leg` case. A function
// only; the worker job that calls it is T-1294. It makes NO bank call and never changes a run's status or sends an event.
//
// `sweepOrphanLedgerLegs` (T-2176) is the ledger rail's: an open transfer with no row, under a run that is not `running`, ends by its own journals.
//
// `sweepOrphanLegs` reads the oldest `limit` transfers of kind `allowance` with the per-diem note (`pda1:`), older than `ALLOWANCE_ATTEMPT_STALE_MS`, with no
// payment row under their key. Each is handled in ONE transaction under the run lock `recordRun` takes (`allowance-run:{workflowId}`); the leg
// lock is never taken (nothing here calls the bank or creates a transfer), so the two locks are never held together. Under the lock the row is
// checked again, and the status is DERIVED from the transfer as it is now: `settled` is `paid`, `failed` is `failed` with its code, anything
// else `pending` (a leg that may still land is never `failed`); T-1289's next pass resolves a `pending` row like any other.
//
// ROTATION: a leg this sweep cannot write a row for (a key that does not parse, a run that does not exist, a run not on the per-diem rail, a row
// that cannot be inserted) opens ONE case under its own dedupe key and the read skips the leg while that case is open or investigated (closing
// it brings the leg back), so such legs never hold the front of the oldest-first queue. An unexpected error opens a case too but never skips. The payload is the transfer key and a reason code only.
import type { Database } from '../../db.ts';
import { openCase } from '../../ops/cases.ts';
import { reopenableCase } from '../../wallet/load-cases.ts';
import { ALLOWANCE_ATTEMPT_STALE_MS, endByJournal, LATE_LEG_CASE, lateLegKey, lockRun, PER_DIEM_NOTE, RAIL_KIND, RUN_STOPPED_END, STARTED_KIND } from './activities.ts';
import { TERMINAL_STATES } from '../../transfers/state-machine.ts';

export interface OrphanLegDeps {
  db: Database;
}

export interface OrphanLegResult {
  /** Legs that got a payment row (and the late-leg case). */
  recorded: number;
  /** Legs this sweep could not write a row for: one case each, skipped from then on. */
  blocked: number;
}

/** The `error` of a row this sweep wrote. */
export const ORPHAN_LEG = 'orphan_leg';

/** The case dedupe key of a leg the sweep could not write a row for; the read skips a transfer that has one. */
export const orphanBlockedKey = (transferKey: string): string => `allowance-orphan-leg:${transferKey}`;

/** `allowance:{scheduleId}:{runDate}:{memberPartyId}`, the key `transferKey(workflowId(...), member)` makes. */
const LEG_KEY = /^(allowance:([0-9a-f-]{36}):(\d{4}-\d{2}-\d{2})):([0-9a-f-]{36})$/;

interface OrphanRow {
  id: string;
  idempotency_key: string;
}

export async function sweepOrphanLegs(deps: OrphanLegDeps, now: Date, limit = 50): Promise<OrphanLegResult> {
  const out: OrphanLegResult = { recorded: 0, blocked: 0 };
  const cutoff = new Date(now.getTime() - ALLOWANCE_ATTEMPT_STALE_MS);
  // Oldest first, with the key as the explicit tiebreak (never the id alone).
  const rows = await deps.db.query<OrphanRow>(
    `select t.id, t.idempotency_key
       from ops.transfer t
      where t.kind = 'allowance'
        and t.note like $1
        and t.created_at < $2
        and not exists (select 1 from org.allowance_payment ap where ap.transfer_key = t.idempotency_key)
        -- A leg a person owns (its structural case is open or being investigated) is skipped; an \`error\` case never skips: the next pass retries.
        and not exists (select 1 from ops.case c where c.dedupe_key = $3 || t.idempotency_key and c.status in ('open', 'investigating') and c.payload->>'reason' <> $5)
      order by t.created_at, t.idempotency_key
      limit $4`,
    [`${PER_DIEM_NOTE}%`, cutoff, orphanBlockedKey(''), limit, ERROR_REASON],
  );
  let fault: unknown;
  for (const row of rows.rows) {
    try {
      const r = await handle(deps.db, row, now);
      if (r === 'recorded') out.recorded += 1;
      else if (r === 'blocked') out.blocked += 1;
    } catch (e) {
      // One bad leg never stops the pass; the first unexpected error is raised once the pass is done.
      // The leg is NOT blocked: its case is opened for a person to read, and the next pass retries it.
      fault ??= e;
      await block(deps.db, row.idempotency_key, ERROR_REASON, now).catch(() => undefined);
    }
  }
  if (fault !== undefined) throw fault;
  return out;
}

const ERROR_REASON = 'error';

async function block(db: Pick<Database, 'query'>, key: string, reason: string, now: Date): Promise<void> {
  const dedupeKey = orphanBlockedKey(key);
  const payload = { transferKey: key, reason };
  if (reason === ERROR_REASON) {
    await openCase(db, { kind: LATE_LEG_CASE, dedupeKey, severity: 'high', payload, now });
    return;
  }
  // A structural reason opens the case, or reopens a resolved or dismissed one the house way (the earlier decision is kept under
  // `payload.reopened`); an open or investigating case is left alone, so a person's work is never touched.
  await reopenableCase(db, { kind: LATE_LEG_CASE, dedupeKey, severity: 'high', payload, now });
  // An OPEN case a transient error made (reason `error`) now names the structural reason, so the read skips the leg; nothing else on the row changes.
  await db.query(`update ops.case set payload = payload || jsonb_build_object('reason', $2::text) where dedupe_key = $1 and status = 'open' and payload->>'reason' = $3`, [dedupeKey, reason, ERROR_REASON]);
}

/** `recorded`, `blocked`, or `skipped` (a row appeared first, or the leg is gone: nothing to do). */
async function handle(db: Database, row: OrphanRow, now: Date): Promise<'recorded' | 'blocked' | 'skipped'> {
  const key = row.idempotency_key;
  const m = LEG_KEY.exec(key);
  if (!m) {
    await block(db, key, 'unparseable_key', now);
    return 'blocked';
  }
  const [, wf, , , member] = m as unknown as [string, string, string, string, string];
  return db.transaction(async (tx) => {
    // The run lock `recordRun` takes (T-1292); no leg lock is taken here.
    await lockRun(tx, wf);
    // Everything is read again under the lock: a live attempt's `recordPayment` may have written the row first.
    const exists = await tx.query('select 1 from org.allowance_payment where transfer_key = $1', [key]);
    if (exists.rowCount > 0) return 'skipped';
    const leg = await tx.query<{ state: string; failure_code: string | null }>(`select state, failure_code from ops.transfer where id = $1 and kind = 'allowance' and note like $2`, [row.id, `${PER_DIEM_NOTE}%`]);
    const t = leg.rows[0];
    if (!t) return 'skipped';
    const run = await tx.query<{ schedule_id: string; run_date: string }>('select schedule_id, run_date::text as run_date from org.allowance_run where workflow_id = $1', [wf]);
    const r = run.rows[0];
    if (!r) {
      await block(tx, key, 'run_not_found', now);
      return 'blocked';
    }
    // A run on the ledger rail is never resumed by T-1289 and its `recordPayment` overwrites without conditions: no row is written for it.
    const rail = await tx.query<{ value: string }>(
      `select value from ops.workflow_marker where kind = $1 and subject_id = $2 and seq = ($3::date - date '1970-01-01')`,
      [RAIL_KIND, r.schedule_id, r.run_date.slice(0, 10)],
    );
    if (rail.rows[0]?.value !== 'per_diem') {
      await block(tx, key, 'rail_conflict', now);
      return 'blocked';
    }
    const status: 'paid' | 'failed' | 'pending' = t.state === 'settled' ? 'paid' : t.state === 'failed' ? 'failed' : 'pending';
    const error = status === 'failed' ? (t.failure_code ?? ORPHAN_LEG) : ORPHAN_LEG;
    const ins = await tx.query(
      `insert into org.allowance_payment (workflow_id, member_party_id, transfer_key, status, attempts, error, journal_id, updated_at) values ($1, $2, $3, $4, 0, $5, null, $6)
       on conflict do nothing`,
      [wf, member, key, status, error, now],
    );
    if (ins.rowCount === 0) {
      // A row for this member under another key: this leg cannot be written, so a person reads it (and the read skips it from now on).
      await block(tx, key, 'row_conflict', now);
      return 'blocked';
    }
    const latest = await tx.query<{ seq: number | null }>('select max(seq) as seq from ops.workflow_marker where kind = $1 and subject_id = $2', [STARTED_KIND(r.run_date.slice(0, 10)), r.schedule_id]);
    const attempt = latest.rows[0]?.seq ?? undefined;
    await openCase(tx, { kind: LATE_LEG_CASE, dedupeKey: lateLegKey(wf, attempt), severity: 'high', payload: { workflowId: wf, attempt: attempt ?? null, transferKey: key, status }, now });
    return 'recorded';
  });
}

/**
 * Open ledger transfers of kind `allowance`, older than an attempt may take, with no payment row, under a run that ended. Oldest first. Each is one
 * transaction under the run lock: it is `settled` when its journal is posted, else `failed`, gets its row and the run's late-leg case. A `running`
 * run is `closeStoppedLedgerRuns`'s. No journal is posted, and the run and its event stay.
 */
export async function sweepOrphanLedgerLegs(deps: OrphanLegDeps, now: Date, limit = 50): Promise<{ recorded: number }> {
  const out = { recorded: 0 };
  const rows = await deps.db.query<{ id: string; workflow_id: string }>(
    `select t.id, r.workflow_id
       from ops.transfer t
       -- The key is the workflow id, a colon and the member's 36 characters.
       join org.allowance_run r on r.workflow_id = left(t.idempotency_key, -37)
      where t.kind = 'allowance' and (t.note is null or t.note not like $1) and not (t.state = any($2::text[])) and t.created_at < $3
        and r.status <> 'running'
        and not exists (select 1 from ops.workflow_marker rail where rail.kind = $4 and rail.subject_id = r.schedule_id and rail.seq = (r.run_date - date '1970-01-01') and rail.value = 'per_diem')
        and not exists (select 1 from org.allowance_payment ap where ap.transfer_key = t.idempotency_key)
      order by t.created_at, t.idempotency_key
      limit $5`,
    [`${PER_DIEM_NOTE}%`, [...TERMINAL_STATES], new Date(now.getTime() - ALLOWANCE_ATTEMPT_STALE_MS), RAIL_KIND, limit],
  );
  let fault: unknown;
  for (const row of rows.rows) {
    try {
      if (await endOrphanLedgerLeg(deps.db, row.id, row.workflow_id, now)) out.recorded += 1;
    } catch (e) {
      fault ??= e;
    }
  }
  if (fault !== undefined) throw fault;
  return out;
}

async function endOrphanLedgerLeg(db: Database, id: string, wf: string, now: Date): Promise<boolean> {
  return db.transaction(async (tx) => {
    await lockRun(tx, wf);
    // Read again under the lock: a new start of this run, or a stop of its schedule, may have come first.
    const run = (await tx.query<{ status: string; schedule_id: string; run_date: string }>('select status, schedule_id, run_date::text as run_date from org.allowance_run where workflow_id = $1', [wf])).rows[0]!;
    if (run.status === 'running') return false;
    const leg = await tx.query<{ id: string; idempotency_key: string; to_party_id: string; state: string }>(
      `select id, idempotency_key, to_party_id, state from ops.transfer where id = $1 and not (state = any($2::text[])) for update`,
      [id, [...TERMINAL_STATES]],
    );
    const t = leg.rows[0];
    if (!t) return false;
    const status = await endByJournal(tx, t, RUN_STOPPED_END, now);
    if (!status) return false;
    const latest = await tx.query<{ seq: number | null }>('select max(seq) as seq from ops.workflow_marker where kind = $1 and subject_id = $2', [STARTED_KIND(run.run_date.slice(0, 10)), run.schedule_id]);
    const attempt = latest.rows[0]?.seq ?? undefined;
    await openCase(tx, { kind: LATE_LEG_CASE, dedupeKey: lateLegKey(wf, attempt), severity: 'high', payload: { workflowId: wf, attempt: attempt ?? null, transferKey: t.idempotency_key, status }, now });
    return true;
  });
}
