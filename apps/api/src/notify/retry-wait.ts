// The waits between the sends of a money notice that got no answer (T-2152, REQ-NOT-001, REQ-WAL-002), shared by the load notices and the per-diem notices.
// After such a send the next try of the same notice waits 5 minutes, then 15, then 60, then every 4 hours; no count of tries ends them, only the sweeps' lookback.
// A try is one `ops.workflow_marker` row under the caller's kind: subject the row, `seq` the try's number from 0, `created_at` the `now` of the run that made it,
// so both sides of a wait are read from one kind of clock. A marker that a clock ahead of ours wrote holds its row only while it is less than the wait ahead.
import type { SqlClient } from '../db.ts';

/** The wait after the first, second and third try; the last one repeats. */
export const RETRY_WAITS_MS = [5 * 60_000, 15 * 60_000, 60 * 60_000, 4 * 3_600_000] as const;

/** The wait after `tries` sends with no answer. */
export const retryWaitMs = (tries: number): number => (tries <= 0 ? 0 : RETRY_WAITS_MS[Math.min(tries, RETRY_WAITS_MS.length) - 1]!);

/** Whether a row whose newest of `tries` tries was at `last` still waits at `now`. */
export const stillWaits = (tries: number, last: Date, now: Date): boolean => Math.abs(now.getTime() - last.getTime()) < retryWaitMs(tries);

/**
 * `stillWaits` as a SQL condition on the newest try marker, for a query that must leave a waiting row out of its page. `subject` is the row's id (a column or a
 * parameter); `kind` and `now` are the parameters (`$n`) of the try-marker kind and of the run's time.
 */
export const waitingSql = (subject: string, kind: string, now: string): string => {
  const seconds = RETRY_WAITS_MS.map((ms) => ms / 1000);
  const span = `make_interval(secs => case w.seq ${seconds.slice(0, -1).map((s, seq) => `when ${seq} then ${s}`).join(' ')} else ${seconds[seconds.length - 1]} end)`;
  return `exists (select 1 from (select w.seq, w.created_at from ops.workflow_marker w where w.kind = ${kind} and w.subject_id = ${subject} order by w.seq desc limit 1) w
             where w.created_at > ${now}::timestamptz - ${span} and w.created_at < ${now}::timestamptz + ${span})`;
};

/** How many tries a row has and when the newest was made; `undefined` for a row with none. */
export async function lastTry(db: SqlClient, kind: string, subjectId: string): Promise<{ tries: number; at: Date } | undefined> {
  const r = await db.query<{ seq: number; created_at: Date | string }>('select seq, created_at from ops.workflow_marker where kind = $1 and subject_id = $2 order by seq desc limit 1', [kind, subjectId]);
  const row = r.rows[0];
  return row ? { tries: row.seq + 1, at: new Date(row.created_at) } : undefined;
}

/** Records try number `seq` (the tries before it) as made at `now`. The first write of a number is kept. */
export async function recordTry(db: SqlClient, kind: string, subjectId: string, seq: number, value: string, now: Date): Promise<void> {
  await db.query('insert into ops.workflow_marker (kind, subject_id, seq, value, created_at) values ($1, $2, $3, $4, $5) on conflict do nothing', [kind, subjectId, seq, value, now]);
}
