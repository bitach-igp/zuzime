import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLogger, JOB_COUNT_FIELDS, type LogFields } from '@zuz/domain';
import { COUNTS, cycle, CYCLE_BUCKET_MS, cycleBucket, type CycleLog, daily, type DailyJob, IDLE, israelClock, type Job, type JobLock, noLock, type RunLog, Scheduler } from './scheduler.ts';

type Line = { event: string; fields: Record<string, string | number | boolean> };

function recorder(): { log: (event: string, fields: Line['fields']) => void; lines: Line[] } {
  const lines: Line[] = [];
  return { lines, log: (event, fields) => lines.push({ event, fields }) };
}

/** A job that counts its runs and takes `takesMs` of fake time each. */
function countingJob(name: string, everyMs: number, takesMs = 0): Job & { runs: number[] } {
  const runs: number[] = [];
  return {
    name,
    scope: 'market',
    everyMs,
    runs,
    run: async () => {
      runs.push(Date.now());
      if (takesMs > 0) await new Promise((r) => setTimeout(r, takesMs));
    },
  };
}

/** stop() waits for in-flight runs, which wait on the fake clock: move it while stopping. */
async function stopAdvancing(s: Scheduler, ms: number): Promise<void> {
  const stopping = s.stop();
  await vi.advanceTimersByTimeAsync(ms);
  await stopping;
}

describe('Scheduler', () => {
  beforeEach(() => vi.useFakeTimers({ now: 0 }));
  afterEach(() => vi.useRealTimers());

  it('runs every job at boot and then once per cycle', async () => {
    const fast = countingJob('fast', 30_000);
    const slow = countingJob('slow', 60_000);
    const s = new Scheduler([fast, slow], noLock, recorder().log);
    s.start();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(fast.runs).toEqual([0, 30_000, 60_000, 90_000, 120_000]);
    expect(slow.runs).toEqual([0, 60_000, 120_000]);
    await s.stop();
  });

  it('never overlaps a run that outlasts its cycle; the next starts when it ends', async () => {
    let running = 0;
    let most = 0;
    const starts: number[] = [];
    const long: Job = {
      name: 'long',
      scope: 'market',
      everyMs: 10_000,
      run: async () => {
        starts.push(Date.now());
        running += 1;
        most = Math.max(most, running);
        await new Promise((r) => setTimeout(r, 25_000));
        running -= 1;
      },
    };
    const s = new Scheduler([long], noLock, recorder().log);
    s.start();
    await vi.advanceTimersByTimeAsync(80_000);
    expect(most).toBe(1);
    expect(starts).toHaveLength(4);
    // Each run starts as the last ends (Node clamps the 0 ms timer to 1 ms).
    for (let i = 1; i < starts.length; i += 1) expect(starts[i]! - starts[i - 1]!).toBeOneOf([25_000, 25_001]);
    await stopAdvancing(s, 25_000);
  });

  it('times the next run from the end of the last', async () => {
    const job = countingJob('steady', 60_000, 20_000);
    const s = new Scheduler([job], noLock, recorder().log);
    s.start();
    await vi.advanceTimersByTimeAsync(130_000);
    expect(job.runs).toEqual([0, 60_000, 120_000]);
    await stopAdvancing(s, 20_000);
  });

  it('logs a failing run by name, error class and code only, and runs it again next cycle', async () => {
    const secret = 'member 4111111111111111 otp 123456 token eyJhbGciOi';
    let calls = 0;
    const flaky: Job = {
      name: 'flaky',
      scope: 'market',
      everyMs: 30_000,
      run: async () => {
        calls += 1;
        if (calls === 1) throw Object.assign(new TypeError(secret), { code: 'PROVIDER_UNAVAILABLE', payload: { pan: secret } });
      },
    };
    const other = countingJob('other', 30_000);
    const { log, lines } = recorder();
    const s = new Scheduler([flaky, other], noLock, log);
    s.start();
    await vi.advanceTimersByTimeAsync(30_000);

    const failed = lines.filter((l) => l.event === 'job_failed');
    expect(failed).toEqual([{ event: 'job_failed', fields: { job: 'flaky', ms: 0, error: 'TypeError', code: 'PROVIDER_UNAVAILABLE' } }]);
    expect(JSON.stringify(lines)).not.toContain('4111');
    expect(JSON.stringify(lines)).not.toContain('eyJ');
    expect(calls).toBe(2);
    expect(other.runs).toEqual([0, 30_000]);
    expect(lines.filter((l) => l.event === 'job_ran' && l.fields['job'] === 'flaky')).toHaveLength(1);
    await s.stop();
  });

  it('logs a thrown non-Error by its type, without its value', async () => {
    const odd: Job = { name: 'odd', scope: 'market', everyMs: 1_000, run: () => Promise.reject('sk_live_abc') };
    const { log, lines } = recorder();
    const s = new Scheduler([odd], noLock, log);
    s.start();
    await vi.advanceTimersByTimeAsync(0);
    await s.stop();
    expect(lines).toEqual([{ event: 'job_failed', fields: { job: 'odd', ms: 0, error: 'string' } }]);
  });

  it('skips, and does not queue, a run whose lock another task holds', async () => {
    const held = new Set(['busy']);
    const lock: JobLock = {
      withLock: async (job, fn) => (held.has(job.name) ? { ran: false } : { ran: true, value: await fn() }),
    };
    const busy = countingJob('busy', 10_000);
    const { log, lines } = recorder();
    const s = new Scheduler([busy], lock, log);
    s.start();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(busy.runs).toEqual([]);
    expect(lines.map((l) => l.event)).toEqual(['job_skipped', 'job_skipped', 'job_skipped']);

    held.clear();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(busy.runs).toEqual([30_000]);
    await s.stop();
  });

  it('a run that reports how many vendor reads it made says so on its log line (T-0681); one that reports none logs as before', async () => {
    const reading: Job = { name: 'sweep', scope: 'market', everyMs: 60_000, run: async () => ({ attempted: 3, vendorReads: 2 }) };
    const quiet: Job = { name: 'quiet', scope: 'market', everyMs: 60_000, run: async () => ({ attempted: 3 }) };
    const { log, lines } = recorder();
    const s = new Scheduler([reading, quiet], noLock, log);
    s.start();
    await vi.advanceTimersByTimeAsync(1_000);
    await s.stop();
    expect(lines.find((l) => l.fields['job'] === 'sweep')).toEqual({ event: 'job_ran', fields: { job: 'sweep', ms: 0, vendorReads: 2 } });
    expect(lines.find((l) => l.fields['job'] === 'quiet')).toEqual({ event: 'job_ran', fields: { job: 'quiet', ms: 0 } });
  });

  it('a run that reports published and failed counts (the outbox drain, T-0687) logs them on job_ran', async () => {
    const drain: Job = { name: 'outbox-publish', scope: 'club', everyMs: 10_000, run: async () => ({ published: 3, failed: 1, payload: 'never logged' }) };
    const { log, lines } = recorder();
    const s = new Scheduler([drain], noLock, log);
    s.start();
    await vi.advanceTimersByTimeAsync(1_000);
    await s.stop();
    expect(lines[0]).toEqual({ event: 'job_ran', fields: { job: 'outbox-publish', ms: 0, published: 3, failed: 1 } });
  });

  it('the webhook delivery counts ride the same line, and a delivery error by its class alone (T-1826)', async () => {
    const counts = { delivered: 4, retried: 3, exhausted: 2, unrecorded: 1, deferred: 5 };
    const job = (name: string, deliveryError: unknown): Job => ({ name, scope: 'club', everyMs: 10_000, run: async () => ({ ...counts, deliveryError }) });
    const { log, lines } = recorder();
    const s = new Scheduler([job('class', '23-514'), job('text', 'refused msg_1'), job('none', undefined)], noLock, log);
    s.start();
    await vi.advanceTimersByTimeAsync(1_000);
    await s.stop();
    expect(lines.map((l) => l.fields)).toEqual([
      { job: 'class', ms: 0, ...counts, error: '23-514' },
      { job: 'text', ms: 0, ...counts },
      { job: 'none', ms: 0, ...counts },
    ]);
  });

  it('P5: a run that returns a fixed-word `skipped` logs it on job_ran, and only that (T-1483); a non-string or malformed one is dropped', async () => {
    const jobs: Job[] = [
      { name: 'stood-down', scope: 'market', everyMs: 60_000, run: async () => ({ skipped: 'crowded_hosted_recon', breaks: 3 }) },
      { name: 'number', scope: 'market', everyMs: 60_000, run: async () => ({ skipped: 5 }) },
      { name: 'free-text', scope: 'market', everyMs: 60_000, run: async () => ({ skipped: 'Crowded: chapter 123' }) },
      { name: 'too-long', scope: 'market', everyMs: 60_000, run: async () => ({ skipped: 'a'.repeat(41) }) },
      { name: 'empty', scope: 'market', everyMs: 60_000, run: async () => ({ skipped: '' }) },
      { name: 'longest', scope: 'market', everyMs: 60_000, run: async () => ({ skipped: 'a'.repeat(40) }) },
    ];
    const { log, lines } = recorder();
    const s = new Scheduler(jobs, noLock, log);
    s.start();
    await vi.advanceTimersByTimeAsync(1_000);
    await s.stop();
    const field = (job: string) => lines.find((l) => l.fields['job'] === job);
    expect(field('stood-down')).toEqual({ event: 'job_ran', fields: { job: 'stood-down', ms: 0, skipped: 'crowded_hosted_recon' } });
    expect(field('number')).toEqual({ event: 'job_ran', fields: { job: 'number', ms: 0 } });
    expect(field('free-text')).toEqual({ event: 'job_ran', fields: { job: 'free-text', ms: 0 } });
    expect(field('too-long')).toEqual({ event: 'job_ran', fields: { job: 'too-long', ms: 0 } });
    expect(field('empty')).toEqual({ event: 'job_ran', fields: { job: 'empty', ms: 0 } });
    expect(field('longest')).toEqual({ event: 'job_ran', fields: { job: 'longest', ms: 0, skipped: 'a'.repeat(40) } });
  });

  it('stop() lets an in-flight run finish and schedules nothing more', async () => {
    const job = countingJob('drain', 10_000, 5_000);
    const { log, lines } = recorder();
    const s = new Scheduler([job], noLock, log);
    s.start();
    await vi.advanceTimersByTimeAsync(1_000);

    let stopped = false;
    const stopping = s.stop().then(() => (stopped = true));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(stopped).toBe(false);

    await vi.advanceTimersByTimeAsync(4_000);
    await stopping;
    expect(lines).toEqual([{ event: 'job_ran', fields: { job: 'drain', ms: 5_000 } }]);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(job.runs).toEqual([0]);
  });

  it('stop() before a pending run cancels it', async () => {
    const job = countingJob('pending', 10_000);
    const s = new Scheduler([job], noLock, recorder().log);
    s.start();
    await vi.advanceTimersByTimeAsync(0);
    await s.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(job.runs).toEqual([0]);
  });

  it('refuses two jobs with one name and a cycle that is not positive', () => {
    const a = countingJob('a', 1_000);
    expect(() => new Scheduler([a, countingJob('a', 2_000)], noLock, recorder().log)).toThrow(/Two jobs are named a/);
    expect(() => new Scheduler([countingJob('z', 0)], noLock, recorder().log)).toThrow(/positive cycle/);
    expect(() => new Scheduler([countingJob('n', Number.NaN)], noLock, recorder().log)).toThrow(/positive cycle/);
  });
});

/** ops.job_run in memory: one row per job and Israel day. */
function memoryRuns(): RunLog & { rows: Map<string, { started: string; finished: string }> } {
  const rows = new Map<string, { started: string; finished: string }>();
  return {
    rows,
    ranOn: async (job, day) => rows.has(`${job}@${day}`),
    record: async (job, day, startedAt, finishedAt) => void rows.set(`${job}@${day}`, { started: startedAt.toISOString(), finished: finishedAt.toISOString() }),
  };
}

const nightly = (at: string, body: (now: Date) => Promise<unknown> = async () => 'ok'): DailyJob & { runs: string[] } => {
  const runs: string[] = [];
  return {
    name: 'balance-proof',
    scope: 'club',
    at,
    runs,
    run: async (now) => {
      runs.push(now.toISOString());
      return body(now);
    },
  };
};

describe('daily jobs at Israel wall-clock times (T-0023)', () => {
  afterEach(() => vi.useRealTimers());
  const now = () => new Date();

  async function runFor(startIso: string, hours: number, job: DailyJob, runs: RunLog, log = recorder().log): Promise<void> {
    vi.useFakeTimers({ now: new Date(startIso) });
    const s = new Scheduler([daily(job, runs, now)], noLock, log);
    s.start();
    await vi.advanceTimersByTimeAsync(hours * 3_600_000);
    await s.stop();
  }

  it('runs once per Israel day at its time, and records the day it belongs to', async () => {
    const job = nightly('02:30');
    const runs = memoryRuns();
    await runFor('2026-10-19T21:30:00Z', 72, job, runs); // 00:30 on 20 Oct in Israel (UTC+3)
    expect(job.runs).toEqual(['2026-10-19T23:30:00.000Z', '2026-10-20T23:30:00.000Z', '2026-10-21T23:30:00.000Z']);
    expect([...runs.rows.keys()]).toEqual(['balance-proof@2026-10-20', 'balance-proof@2026-10-21', 'balance-proof@2026-10-22']);
  });

  it('runs once on the night the clocks go back, though 01:00 to 02:00 happens twice', async () => {
    const job = nightly('01:30');
    await runFor('2026-10-24T21:30:00Z', 12, job, memoryRuns()); // 00:30 on 25 Oct 2026, the night 02:00 IDT becomes 01:00 IST
    expect(job.runs).toEqual(['2026-10-24T22:30:00.000Z']);
  });

  it('runs at the first tick after the clocks jump forward past its time', async () => {
    const job = nightly('02:30');
    await runFor('2027-03-25T22:30:00Z', 8, job, memoryRuns()); // 00:30 on 26 Mar 2027, the night 02:00 IST becomes 03:00 IDT: 02:30 never happens
    expect(job.runs).toEqual(['2027-03-26T00:00:00.000Z']);
    expect(israelClock(new Date('2027-03-26T00:00:00Z'))).toEqual({ day: '2027-03-26', time: '03:00' });
  });

  it('runs once when the worker boots after its time with no run recorded today, and not again after a restart', async () => {
    const runs = memoryRuns();
    const first = nightly('02:30');
    await runFor('2026-10-19T09:00:00Z', 1, first, runs); // noon in Israel
    expect(first.runs).toEqual(['2026-10-19T09:00:00.000Z']);

    const restarted = nightly('02:30');
    await runFor('2026-10-19T10:00:00Z', 6, restarted, runs);
    expect(restarted.runs).toEqual([]);
  });

  it('a failed run records nothing, is logged, and runs again at the next tick', async () => {
    let calls = 0;
    const job = nightly('02:30', async () => {
      calls += 1;
      if (calls === 1) throw Object.assign(new Error('statement timeout'), { code: '57014' });
      return 'ok';
    });
    const runs = memoryRuns();
    const { log, lines } = recorder();
    await runFor('2026-10-19T23:29:00Z', 2, job, runs, log);
    expect(job.runs).toEqual(['2026-10-19T23:30:00.000Z', '2026-10-19T23:31:00.000Z']);
    expect(lines.map((l) => l.event)).toEqual(['job_failed', 'job_ran']);
    expect(lines[0]!.fields).toMatchObject({ job: 'balance-proof', error: 'Error', code: '57-014' });
    expect([...runs.rows.keys()]).toEqual(['balance-proof@2026-10-20']);
  });

  it('logs nothing for the ticks before its time or after its run', async () => {
    const { log, lines } = recorder();
    await runFor('2026-10-19T09:00:00Z', 3, nightly('23:59'), memoryRuns(), log);
    expect(lines).toEqual([]);
  });

  it('runs now when a person asks, whatever the hour or today\'s record; its timer still runs it once a day (T-0929)', async () => {
    vi.useFakeTimers({ now: new Date('2026-10-19T09:00:00Z') }); // noon in Israel
    const job = nightly('02:30');
    const runs = memoryRuns();
    const d = daily(job, runs, now);
    await d.run(); // the timer's run for 19 Oct
    expect(await d.run()).toBe(IDLE);
    await d.runNow!();
    await d.runNow!();
    expect(job.runs).toEqual(['2026-10-19T09:00:00.000Z', '2026-10-19T09:00:00.000Z', '2026-10-19T09:00:00.000Z']);
    vi.setSystemTime(new Date('2026-10-19T19:00:00Z')); // 22:00 in Israel, before 02:30 tomorrow
    expect(await d.run()).toBe(IDLE);
  });

  it('refuses a time that is not HH:MM', () => {
    for (const at of ['2:30', '24:00', '02:60', '0230']) expect(() => daily(nightly(at), memoryRuns(), now)).toThrow(/HH:MM/);
  });
});

// ---- T-1465 (TST-LED-004): a cycle job runs once per fixed UTC 6-hour bucket across the club ------------------------------

/** ops.job_cycle in memory: one row per job and bucket start, insert-only (a second insert for a key is dropped). */
function memoryCycles(): CycleLog & { rows: Map<string, string> } {
  const rows = new Map<string, string>();
  return {
    rows,
    ran: async (job, bucketStart) => rows.has(`${job}@${bucketStart.toISOString()}`),
    record: async (job, bucketStart, runAt) => void (rows.has(`${job}@${bucketStart.toISOString()}`) || rows.set(`${job}@${bucketStart.toISOString()}`, runAt.toISOString())),
  };
}

/** A worker: its own clock and run counter, a result it returns, over a shared log. `recorded` is the caller's predicate. */
function worker(log: CycleLog, at: { now: Date }, answer: () => unknown = () => 'ok', recorded: (r: unknown) => boolean = () => true): { job: Job; runs: number } {
  const w = { runs: 0, job: undefined as unknown as Job };
  w.job = cycle(
    {
      name: 'projection-card-sweep',
      scope: 'club',
      everyMs: CYCLE_BUCKET_MS,
      run: async () => {
        w.runs += 1;
        return answer();
      },
      recorded,
    },
    log,
    () => at.now,
  );
  return w;
}

describe('cycle jobs: once per 6-hour bucket (T-1465, TST-LED-004)', () => {
  const at = (iso: string) => ({ now: new Date(iso) });

  it('R1: two workers in one bucket, clocks 3 hours apart: only the first runs, and it records the bucket', async () => {
    const log = memoryCycles();
    const a = worker(log, at('2026-12-13T06:10:00Z'));
    const b = worker(log, at('2026-12-13T09:10:00Z'));
    await a.job.run();
    expect(await b.job.run()).toBe(IDLE);
    expect([a.runs, b.runs]).toEqual([1, 0]);
    expect([...log.rows.keys()]).toEqual(['projection-card-sweep@2026-12-13T06:00:00.000Z']);
    expect(await a.job.run()).toBe(IDLE); // the one that ran does not run twice either
    expect(a.runs).toBe(1);
  });

  it('R5: a run that throws records nothing, so the next tick (or another worker) runs it', async () => {
    const log = memoryCycles();
    const a = worker(log, at('2026-12-13T06:10:00Z'), () => {
      throw new Error('statement timeout');
    });
    await expect(a.job.run()).rejects.toThrow('statement timeout');
    expect(log.rows.size).toBe(0);
    const b = worker(log, at('2026-12-13T06:20:00Z'), () => 'ok');
    await b.job.run();
    expect(b.runs).toBe(1);
    expect(log.rows.size).toBe(1);
  });

  it('records nothing when the caller\'s predicate says the result is not a read, and records when it says so', async () => {
    const log = memoryCycles();
    const a = worker(log, at('2026-12-13T06:10:00Z'), () => ({ read: 0 }), (r) => (r as { read: number }).read > 0);
    await a.job.run();
    expect(log.rows.size).toBe(0);
    const b = worker(log, at('2026-12-13T06:20:00Z'), () => ({ read: 3 }), (r) => (r as { read: number }).read > 0);
    expect(await b.job.run()).toEqual({ read: 3 });
    expect(log.rows.size).toBe(1);
  });

  it('R6: the next bucket runs again', async () => {
    const log = memoryCycles();
    const clock = at('2026-12-13T06:10:00Z');
    const a = worker(log, clock, () => 'ok');
    await a.job.run();
    clock.now = new Date('2026-12-13T11:59:59.999Z');
    expect(await a.job.run()).toBe(IDLE);
    clock.now = new Date('2026-12-13T12:00:00Z');
    expect(await a.job.run()).toBe('ok');
    expect(a.runs).toBe(2);
    expect([...log.rows.keys()]).toEqual(['projection-card-sweep@2026-12-13T06:00:00.000Z', 'projection-card-sweep@2026-12-13T12:00:00.000Z']);
  });

  it('R7: the bucket is a fixed UTC grid: 05:59 and 06:01 are different buckets, whatever the worker\'s own timer', async () => {
    expect(cycleBucket(new Date('2026-12-13T05:59:59.999Z')).toISOString()).toBe('2026-12-13T00:00:00.000Z');
    expect(cycleBucket(new Date('2026-12-13T06:00:00Z')).toISOString()).toBe('2026-12-13T06:00:00.000Z');
    expect(cycleBucket(new Date('2026-12-13T23:59:59Z')).toISOString()).toBe('2026-12-13T18:00:00.000Z');
    expect(cycleBucket(new Date('1970-01-01T05:59:59Z')).getTime()).toBe(0);
    const log = memoryCycles();
    const a = worker(log, at('2026-12-13T05:59:00Z'));
    const b = worker(log, at('2026-12-13T06:01:00Z'));
    await a.job.run();
    await b.job.run();
    expect([a.runs, b.runs]).toEqual([1, 1]);
    expect(log.rows.size).toBe(2);
  });

  it('keeps the daily-style contract: the timer ticks on the job\'s cycle and a skip logs nothing; runNow runs whatever the record and records', async () => {
    const log = memoryCycles();
    const a = worker(log, at('2026-12-13T06:10:00Z'));
    expect(a.job.everyMs).toBe(CYCLE_BUCKET_MS);
    expect(a.job.scope).toBe('club');
    await a.job.run();
    await a.job.runNow!();
    expect(a.runs).toBe(2);
    expect(log.rows.size).toBe(1);
  });
});

// ---- T-2153 (TST-ADM-005): what a job line says, as the logger prints it ---------------------------------------------------
describe('a job line through the logger (T-2153, TST-ADM-005)', () => {
  beforeEach(() => vi.useFakeTimers({ now: 0 }));
  afterEach(() => vi.useRealTimers());

  /** Runs each job once with the worker's logger as the sink. */
  async function printed(jobs: Job[]): Promise<Record<string, unknown>[]> {
    const lines: string[] = [];
    const logger = createLogger({ service: 'worker', write: (l) => lines.push(l) });
    const s = new Scheduler(jobs, noLock, (event, fields) => logger(event, fields as LogFields));
    s.start();
    await vi.advanceTimersByTimeAsync(0);
    await s.stop();
    return lines.map((l) => JSON.parse(l) as Record<string, unknown>);
  }
  const job = (name: string, run: () => Promise<unknown>): Job => ({ name, scope: 'club', everyMs: 60_000, run });

  it('the scheduler and the logger hold one list of counts', () => {
    expect([...COUNTS].sort()).toEqual([...JOB_COUNT_FIELDS].sort());
  });

  it('prints each count and the reason word', async () => {
    const counts = Object.fromEntries(COUNTS.map((name, i) => [name, i + 1]));
    const [line] = await printed([job('all', async () => ({ ...counts, skipped: 'flag_off' }))]);
    expect(line).toMatchObject({ event: 'job_ran', job: 'all', ...counts, skipped: 'flag_off' });
    expect(line).not.toHaveProperty('dropped');
  });

  it("leaves out a text or an object under a count's name", async () => {
    const lines = await printed([job('text', async () => Object.fromEntries(COUNTS.map((name) => [name, 'free text']))), job('object', async () => Object.fromEntries(COUNTS.map((name) => [name, [{ id: 'x' }]])))]);
    expect(lines).toHaveLength(2);
    for (const line of lines) expect(Object.keys(line).sort()).toEqual(['at', 'event', 'job', 'level', 'ms', 'service']);
  });

  it.each([
    ['23505', '23-505'],
    ['40001', '40-001'],
    ['42P01', '42-P01'],
    ['P0001', 'P0-001'],
    ['EPIPE', 'EPIPE'],
    ['PROVIDER_UNAVAILABLE', 'PROVIDER_UNAVAILABLE'],
  ])('a failed job with the error code %s prints %s', async (code, shown) => {
    const [line] = await printed([job('broken', () => Promise.reject(Object.assign(new Error('not printed'), { code })))]);
    expect(line).toMatchObject({ event: 'job_failed', job: 'broken', error: 'Error', code: shown });
  });
});
