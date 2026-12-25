// The worker's plain scheduler (T-0022, ADR-002: "the plain scheduler until then"). Each job runs at
// boot and then once per cycle, never overlapping itself: the next run is timed from the end of the
// last, and a run longer than its cycle is followed by the next at once. A job that throws is logged
// (its name, the error's name and code; never a payload, a member's data or a token) and runs again
// next cycle; the other jobs carry on. One runner per job across worker tasks: each run first takes a
// lock named after the job and is skipped, not queued, when another task holds it. stop() lets in-flight
// runs finish and schedules nothing more. The money sweeps call the same deterministic bodies the API runs. Nightly
// jobs ride the same loop through `daily()` below, and a sweep that must run once per 6-hour bucket across the club through `cycle()`.

import { loggedClass } from '@zuz/api/events/store';
import { guarded, stdoutMetrics, type Metrics } from '@zuz/domain';

/**
 * Who may run a job at once (T-0028). A `market` job sweeps rows that carry its worker's market and
 * calls that market's providers, so each market's worker runs its own, side by side. A `club` job's
 * work is not split by market (the club rate, monitoring, the balance proof, tables with no market),
 * so one lock spans the club and two workers never run it at the same time.
 */
export type JobScope = 'market' | 'club';

export interface Job {
  /** Stable name: the lock key and the log label. */
  name: string;
  scope: JobScope;
  /** Time from the end of one run to the start of the next. */
  everyMs: number;
  run(): Promise<unknown>;
  /**
   * A person asking for the job now (the simulator panel, T-0929): a daily job's once-a-day guard is for its own
   * timer, not for them, so this runs the body whatever the hour or today's record, and records the run.
   */
  runNow?(): Promise<unknown>;
}

export interface JobLock {
  /** Runs `fn` while holding the job's lock; resolves `{ ran: false }` without running it when another holder has it. */
  withLock<T>(job: Pick<Job, 'name' | 'scope'>, fn: () => Promise<T>): Promise<{ ran: true; value: T } | { ran: false }>;
}

export type Log = (event: string, fields: Record<string, string | number | boolean>) => void;

/**
 * Error identity safe to log: the class name and a code if it carries one, never the message or a payload. A database error code is written
 * as the event store writes it (`23-505`), so the logger keeps it; a code with no digit is a word and stays as it is.
 */
export function errorFields(e: unknown): Record<string, string> {
  const name = e instanceof Error ? e.name : typeof e;
  const code = typeof e === 'object' && e !== null && 'code' in e && typeof (e as { code: unknown }).code === 'string' ? (e as { code: string }).code : undefined;
  return { error: name, ...(code ? { code: /\d/.test(code) ? loggedClass(code) : code } : {}) };
}

export class Scheduler {
  private readonly jobs: readonly Job[];
  private readonly lock: JobLock;
  private readonly log: Log;
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly inFlight = new Set<Promise<void>>();
  private stopped = false;
  private readonly metrics: Metrics;
  /** When each job last finished without throwing (or when the scheduler started, until it does): the base of `job.age_s`. */
  private readonly lastOk = new Map<string, number>();

  constructor(jobs: readonly Job[], lock: JobLock, log: Log, metrics: Metrics = stdoutMetrics) {
    this.metrics = guarded(metrics);
    const names = new Set<string>();
    for (const j of jobs) {
      if (names.has(j.name)) throw new Error(`Two jobs are named ${j.name}`);
      if (!(j.everyMs > 0)) throw new Error(`Job ${j.name} needs a positive cycle`);
      names.add(j.name);
    }
    this.jobs = jobs;
    this.lock = lock;
    this.log = log;
  }

  start(): void {
    for (const job of this.jobs) this.lastOk.set(job.name, Date.now());
    for (const job of this.jobs) this.schedule(job, 0);
  }

  /** No new runs; resolves when every run already started has finished. */
  async stop(): Promise<void> {
    this.stopped = true;
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    await Promise.all([...this.inFlight]);
  }

  private schedule(job: Job, delayMs: number): void {
    if (this.stopped) return;
    this.timers.set(
      job.name,
      setTimeout(() => {
        this.timers.delete(job.name);
        const run = this.runOnce(job);
        this.inFlight.add(run);
        void run.finally(() => this.inFlight.delete(run));
      }, delayMs),
    );
  }

  private async runOnce(job: Job): Promise<void> {
    const started = Date.now();
    try {
      const outcome = await this.lock.withLock(job, () => job.run());
      // A daily job's tick before its time, or after today's run, is not news.
      if (!(outcome.ran && outcome.value === IDLE)) this.log(outcome.ran ? 'job_ran' : 'job_skipped', { job: job.name, ms: Date.now() - started, ...(outcome.ran ? countsOf(outcome.value) : {}) });
      // Metrics (T-0053): a run that did its work resets the job's age; a skipped tick (another task holds the lock) and a daily
      // job's idle tick say nothing about this task's work, so they emit nothing.
      if (outcome.ran && outcome.value !== IDLE) {
        this.lastOk.set(job.name, Date.now());
        this.metrics.jobAge(job.name, 0);
      }
    } catch (e) {
      this.log('job_failed', { job: job.name, ms: Date.now() - started, ...errorFields(e) });
      this.metrics.jobFailure(job.name);
      this.metrics.jobAge(job.name, (Date.now() - (this.lastOk.get(job.name) ?? started)) / 1000);
    }
    this.schedule(job, Math.max(0, job.everyMs - (Date.now() - started)));
  }
}

/** What a run returns when it had nothing to do; the scheduler logs nothing for it. */
export const IDLE: unique symbol = Symbol('idle');

// ---- nightly jobs (T-0023) ------------------------------------------------------------------------
// A daily job is an ordinary job that ticks every minute: it runs once the Israel wall-clock time has
// reached its slot and no run is recorded for today's Israel date, and it records the run when it
// finishes. So a worker that boots late runs it once, a restart the same day does not run it again, a
// failure records nothing and the next tick retries it, and DST needs no special case: on the night the
// clocks jump forward past the slot, the first tick after the jump is already past it.

export const ISRAEL_TZ = 'Asia/Jerusalem';
export const DAILY_TICK_MS = 60_000;

export interface RunLog {
  ranOn(job: string, day: string): Promise<boolean>;
  record(job: string, day: string, startedAt: Date, finishedAt: Date): Promise<void>;
}

export interface DailyJob {
  name: string;
  scope: JobScope;
  /** Israel wall-clock time, `HH:MM`. */
  at: string;
  run(now: Date): Promise<unknown>;
}

const israelParts = new Intl.DateTimeFormat('en-CA', { timeZone: ISRAEL_TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

/** The Israel calendar day (`YYYY-MM-DD`) and wall-clock time (`HH:MM`) at `now`. */
export function israelClock(now: Date): { day: string; time: string } {
  const p = Object.fromEntries(israelParts.formatToParts(now).map((x) => [x.type, x.value]));
  return { day: `${p['year']}-${p['month']}-${p['day']}`, time: `${p['hour']}:${p['minute']}` };
}

export function daily(job: DailyJob, runs: RunLog, clock: () => Date): Job {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(job.at)) throw new Error(`Job ${job.name} needs an HH:MM time, not ${job.at}`);
  return {
    name: job.name,
    scope: job.scope,
    everyMs: DAILY_TICK_MS,
    run: async () => {
      const started = clock();
      const { day, time } = israelClock(started);
      if (time < job.at || (await runs.ranOn(job.name, day))) return IDLE;
      const value = await job.run(started);
      await runs.record(job.name, day, started, clock());
      return value;
    },
    runNow: async () => {
      const started = clock();
      const value = await job.run(started);
      await runs.record(job.name, israelClock(started).day, started, clock());
      return value;
    },
  };
}

// ---- once per bucket across the club (T-1465) ------------------------------------------------------
// A club job's lock only stops two runs happening at the same time; each worker keeps its own timer, so two workers whose
// runs do not overlap would each run the sweep every cycle. A cycle job also asks a shared record (ops.job_cycle) whether
// the current bucket already has a run. The bucket is a fixed UTC grid, `floor(epoch / 6h) * 6h`, not a sliding window:
// two workers agree on it whatever their timers, and a late timer cannot open a gap longer than one bucket. The run is
// recorded only when the caller's `recorded(result)` says it did the work, so a run that read nothing (flag off, no
// binding, an outage, a throw) leaves the bucket open for another worker or the next tick. The predicate is passed in,
// so this module knows no job's result type. A worker that skips waits a full `everyMs` before its next tick: the grid
// plus the other worker's run covers the cycle.

export const CYCLE_BUCKET_MS = 6 * 3_600_000;

export interface CycleLog {
  ran(job: string, bucketStart: Date): Promise<boolean>;
  record(job: string, bucketStart: Date, runAt: Date): Promise<void>;
}

export interface CycleJob<R> {
  name: string;
  scope: JobScope;
  /** Time from the end of one run to the next tick (the scheduler's timer; the bucket decides whether it runs). */
  everyMs: number;
  run(): Promise<R>;
  /** True when this result counts as the bucket's run; false leaves the bucket open. */
  recorded(result: R): boolean;
}

/** The start of the fixed UTC 6-hour bucket that contains `now`. */
export function cycleBucket(now: Date): Date {
  return new Date(Math.floor(now.getTime() / CYCLE_BUCKET_MS) * CYCLE_BUCKET_MS);
}

export function cycle<R>(job: CycleJob<R>, log: CycleLog, clock: () => Date): Job {
  const execute = async (started: Date): Promise<R> => {
    const bucket = cycleBucket(started);
    const value = await job.run();
    if (job.recorded(value)) await log.record(job.name, bucket, clock());
    return value;
  };
  return {
    name: job.name,
    scope: job.scope,
    everyMs: job.everyMs,
    run: async () => {
      const started = clock();
      if (await log.ran(job.name, cycleBucket(started))) return IDLE;
      return execute(started);
    },
    runNow: () => execute(clock()),
  };
}

/** A lock that always grants: for a single worker and for tests. */
export const noLock: JobLock = { withLock: async (_job, fn) => ({ ran: true, value: await fn() }) };

/**
 * A sweep that reports `vendorReads` (how often it asked a vendor) has it on its log line, so what a sweep costs shows in the logs (T-0681);
 * the outbox drain's `published` and `failed` (T-0687) and its webhook delivery counts (T-1826) ride the same way, as do the number of errors of the
 * refunds the load sweep follows (`followErrors`, T-2014), a job's `errors`, the load notices' `noticesSent` and `noticesFailed` and the fee step's
 * `feeErrors` (T-2153), and so do a `skipped` reason word (T-1483) and the class of a `deliveryError`, as `error`.
 * Only those keys are copied, never anything else a result carries. The logger keeps the same list (`JOB_COUNT_FIELDS`).
 */
export const COUNTS = ['vendorReads', 'published', 'failed', 'delivered', 'retried', 'exhausted', 'unrecorded', 'deferred', 'followErrors', 'errors', 'noticesSent', 'noticesFailed', 'feeErrors'] as const;

function countsOf(value: unknown): Record<string, number | string> {
  const v = typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
  return {
    ...Object.fromEntries(COUNTS.flatMap((k) => (typeof v[k] === 'number' ? [[k, v[k]]] : []))),
    ...(typeof v['deliveryError'] === 'string' && /^[A-Za-z0-9-]{1,60}$/.test(v['deliveryError']) ? { error: v['deliveryError'] } : {}),
    // A fixed reason word (`crowded_hosted_recon`, `not_crowded`, `flag_off`), never vendor or personal data: anything else is dropped (T-1483).
    ...(typeof v['skipped'] === 'string' && /^[a-z_]{1,40}$/.test(v['skipped']) ? { skipped: v['skipped'] } : {}),
  };
}
