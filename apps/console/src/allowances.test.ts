// T-0610 I07 Allowances (screen rows of TST-INS-003 and TST-INS-004): the preview total equals the sum of
// its rows (bigint); the requester sees no Approve on their own run; a run takes one step-up and keeps its
// key; a rerun shows the earlier result and pays nobody twice; FEATURE_OFF is the off state. T-0627: a new
// schedule's amount is checked before the call, and the form shows the dates it would run.
import { describe, expect, it } from 'vitest';
import { canApprove, checkSchedule, needsSecondApprover, createSchedule, earlierRun, executeRun, previewRun, rowsTotal, runDates, type Result, type RunDeps, type RunResult, type RunSummary, type ScheduleDeps, type ScheduleDraft, type ScheduleRequest } from './allowances.ts';
import { COPY, localeFrom, t } from './i18n.ts';

const SCHEDULE = '0190a0a0-0000-7000-8000-0000000000c1';
const ils = (minor: string) => ({ minor, currency: 'ILS' as const });
const preview = (rows: string[], total: string): RunResult => ({ workflowId: `allowance:${SCHEDULE}:2026-11-20`, status: 'preview', memberCount: rows.length, total: ils(total), rows: rows.map((m, i) => ({ memberName: `Student ${i}`, amount: ils(m) })) });
const summary = (over: Partial<RunSummary> = {}): RunSummary => ({ workflowId: `allowance:${SCHEDULE}:2026-11-20`, scheduleId: SCHEDULE, scheduleName: 'Weekly', runDate: '2026-11-20', status: 'awaiting_second_approval', memberCount: 2, total: ils('600000'), paidTotal: ils('0'), paid: 0, failed: 0, approvedBy: [{ displayName: 'Finance •••• 0109' }], requestedBy: { displayName: 'Finance •••• 0109' }, requestedByMe: false, ...over });

/** A fake API: the run answers in turn; the paid set shows who the "ledger" paid, keyed like the API. */
function fakeDeps(opts: { preview?: Result<RunResult>; runs?: Result<RunResult>[]; stepUp?: boolean } = {}) {
  const calls = { run: [] as string[], stepUp: 0 };
  const paid = new Set<string>();
  const runs = [...(opts.runs ?? [])];
  let n = 0;
  const deps: RunDeps = {
    preview: async () => opts.preview ?? { ok: false, code: 'NOT_FOUND' },
    async run(scheduleId, date, key) {
      calls.run.push(key);
      const r = runs.shift() ?? { ok: false, code: 'NOT_FOUND' };
      // The API pays each member once per run (workflow id + member); a rerun adds nobody.
      if (r.ok && r.value.status === 'completed') for (let i = 0; i < r.value.memberCount; i++) paid.add(`allowance:${scheduleId}:${date}:${i}`);
      return r;
    },
    async stepUp() {
      calls.stepUp += 1;
      return opts.stepUp ?? true;
    },
    newKey: () => `key-${++n}`,
  };
  return { deps, calls, paid };
}

describe('I07 allowances (T-0610)', () => {
  it('a preview\'s total equals the sum of its rows, in bigint; a total that is not their sum is not shown', async () => {
    const ok = await previewRun(fakeDeps({ preview: { ok: true, value: preview(['300000', '300000', '1'], '600001') } }).deps, SCHEDULE, '2026-11-20');
    expect(ok).toMatchObject({ kind: 'preview', total: { minor: 600_001n, currency: 'ILS' } });
    expect(rowsTotal(preview(['9007199254740993', '1'], '0').rows!)).toBe(9_007_199_254_740_994n);
    expect(await previewRun(fakeDeps({ preview: { ok: true, value: preview(['300000'], '600000') } }).deps, SCHEDULE, '2026-11-20')).toEqual({ kind: 'error', code: 'PREVIEW_MISMATCH' });
  });

  it('the requester sees no Approve on their own run; a second finance member does; staff never do', () => {
    expect(canApprove(summary({ requestedByMe: true }), 'finance')).toBe(false);
    expect(canApprove(summary(), 'finance')).toBe(true);
    expect(canApprove(summary(), 'staff')).toBe(false);
    expect(canApprove(summary({ status: 'completed' }), 'finance')).toBe(false);
  });

  it('a run takes one step-up and retries once with the same key; a cancelled step-up pays nothing', async () => {
    const done: RunResult = { ...preview(['20000', '20000'], '40000'), status: 'completed', failures: 0 };
    const { deps, calls } = fakeDeps({ runs: [{ ok: false, code: 'STEP_UP_REQUIRED' }, { ok: true, value: done }] });
    expect(await executeRun(deps, SCHEDULE, '2026-11-20')).toEqual({ kind: 'completed', run: done });
    expect([calls.run, calls.stepUp]).toEqual([['key-1', 'key-1'], 1]);

    const cancelled = fakeDeps({ runs: [{ ok: false, code: 'STEP_UP_REQUIRED' }], stepUp: false });
    expect(await executeRun(cancelled.deps, SCHEDULE, '2026-11-20')).toEqual({ kind: 'cancelled' });
    expect(cancelled.calls.run).toEqual(['key-1']);
  });

  it('over ₪5,000 the requester waits; the second member\'s Approve posts the same run and completes it', async () => {
    const waiting: RunResult = { ...preview(['300000', '300000'], '600000'), status: 'awaiting_second_approval' };
    const completed: RunResult = { ...waiting, status: 'completed', failures: 0 };
    const { deps } = fakeDeps({ runs: [{ ok: true, value: waiting }, { ok: true, value: completed }] });
    expect((await executeRun(deps, SCHEDULE, '2026-11-20')).kind).toBe('waiting');
    expect((await executeRun(deps, SCHEDULE, '2026-11-20')).kind).toBe('completed');
  });

  it('a rerun shows the earlier result and pays nobody twice', async () => {
    const done: RunResult = { ...preview(['20000', '20000'], '40000'), status: 'completed', failures: 0 };
    const { deps, paid } = fakeDeps({ runs: [{ ok: true, value: done }, { ok: true, value: done }] });
    await executeRun(deps, SCHEDULE, '2026-11-20');
    const again = await executeRun(deps, SCHEDULE, '2026-11-20');
    expect(again).toEqual({ kind: 'completed', run: done });
    expect(paid.size).toBe(2);
    // The screen offers no Run once the history holds the run; a preview does not count as one.
    const history = [summary({ status: 'preview', runDate: '2026-11-27' }), summary({ status: 'completed' })];
    expect(earlierRun(history, SCHEDULE, '2026-11-20')).toMatchObject({ status: 'completed' });
    expect(earlierRun(history, SCHEDULE, '2026-11-27')).toBeUndefined();
  });

  it('FEATURE_OFF (institutions.money) is the off state, for the preview and the run', async () => {
    const { deps } = fakeDeps({ preview: { ok: false, code: 'FEATURE_OFF' }, runs: [{ ok: false, code: 'FEATURE_OFF' }] });
    expect(await previewRun(deps, SCHEDULE, '2026-11-20')).toEqual({ kind: 'off' });
    expect(await executeRun(deps, SCHEDULE, '2026-11-20')).toEqual({ kind: 'off' });
  });

  it('copy: Hebrew mirrors every English key; names arrive as vars; the browser\'s first language decides', () => {
    expect(Object.keys(COPY.he).sort()).toEqual(Object.keys(COPY.en).sort());
    expect(t('allowances.requestedBy', 'en', { name: '<b>Rivka</b>' })).toBe('Asked by <b>Rivka</b>');
    expect([localeFrom('he-IL,he;q=0.9,en;q=0.8'), localeFrom('en-US,he;q=0.5'), localeFrom(undefined)]).toEqual(['he', 'en', 'en']);
  });
});

describe('a new schedule (T-0627)', () => {
  const draft = (over: Partial<ScheduleDraft> = {}): ScheduleDraft => ({ name: 'Shiur Alef weekly', amountText: '150', cadence: 'weekly', ...over });

  it('checks the amount before the call: above zero and at most 10,000.00 a member, in the market\'s currency', () => {
    expect(checkSchedule(draft(), 'IL')).toEqual({ ok: true, body: { name: 'Shiur Alef weekly', amount: { minor: '15000', currency: 'ILS' }, cadence: 'weekly', cohort: { kind: 'all' } } });
    expect(checkSchedule(draft({ amountText: '10,000.00' }), 'US')).toMatchObject({ ok: true, body: { amount: { minor: '1000000', currency: 'USD' } } });
    expect(checkSchedule(draft({ amountText: '0' }), 'IL')).toEqual({ ok: false, problems: ['amount'] });
    expect(checkSchedule(draft({ amountText: '10,000.01' }), 'IL')).toEqual({ ok: false, problems: ['over_max'] });
    expect(checkSchedule(draft({ amountText: '12.345', name: '  ' }), 'IL')).toEqual({ ok: false, problems: ['name', 'amount'] });
  });

  it('refuses a text that is not one amount of the institution\'s currency (TST-PO-001)', () => {
    for (const amountText of ['1,50', '1 50', '0,500', '$150']) expect(checkSchedule(draft({ amountText }), 'IL'), amountText).toEqual({ ok: false, problems: ['amount'] });
    expect(checkSchedule(draft({ amountText: '₪150' }), 'US')).toEqual({ ok: false, problems: ['amount'] });
    expect(checkSchedule(draft({ amountText: '$150' }), 'US')).toMatchObject({ ok: true, body: { amount: { minor: '15000', currency: 'USD' } } });
    expect(checkSchedule(draft({ amountText: '₪1,500' }), 'IL')).toMatchObject({ ok: true, body: { amount: { minor: '150000', currency: 'ILS' } } });
  });

  it('shows the dates it would run: today, then a week or a calendar month on; a one-off once', () => {
    expect(runDates('weekly', '2026-11-10')).toEqual(['2026-11-10', '2026-11-17']);
    expect(runDates('monthly', '2027-01-31')).toEqual(['2027-01-31', '2027-02-28']);
    expect(runDates('once', '2026-11-10')).toEqual(['2026-11-10']);
  });

  it('calls once per attempt with a fresh key; an invalid draft never calls; FEATURE_OFF is the off state', async () => {
    const calls: [ScheduleRequest, string][] = [];
    const schedule = { id: 's1', name: 'Shiur Alef weekly', amount: { minor: '15000', currency: 'ILS' as const }, cadence: 'weekly' as const, cohort: { kind: 'all' as const, memberCount: 3 }, nextDate: '2026-11-10' };
    let n = 0;
    const deps: ScheduleDeps = { create: async (body, key) => (calls.push([body, key]), { ok: true, value: schedule }), stepUp: async () => true, newKey: () => `key-${++n}` };
    expect(await createSchedule(deps, draft(), 'IL')).toEqual({ kind: 'done', schedule });
    expect(await createSchedule(deps, draft({ amountText: '' }), 'IL')).toEqual({ kind: 'invalid', problems: ['amount'] });
    expect(calls.map(([, k]) => k)).toEqual(['key-1']);
    expect(await createSchedule({ create: async () => ({ ok: false, code: 'FEATURE_OFF' }), stepUp: async () => true, newKey: () => 'k' }, draft(), 'IL')).toEqual({ kind: 'off' });
    expect(await createSchedule({ create: async () => ({ ok: false, code: 'VALIDATION_FAILED' }), stepUp: async () => true, newKey: () => 'k' }, draft(), 'IL')).toEqual({ kind: 'error', code: 'VALIDATION_FAILED' });
  });
});

describe('a new schedule takes a step-up (T-1886, REQ-AUTH-006)', () => {
  const draft: ScheduleDraft = { name: 'Shiur Alef weekly', amountText: '150', cadence: 'weekly' };
  const schedule = { id: 's1', name: 'Shiur Alef weekly', amount: ils('15000'), cadence: 'weekly' as const, cohort: { kind: 'all' as const, memberCount: 3 } };
  const fake = (confirmed: boolean) => {
    const calls = { create: [] as string[], stepUp: 0 };
    let n = 0;
    const deps: ScheduleDeps = {
      create: async (_body, key) => (calls.create.push(key), calls.create.length === 1 ? { ok: false, code: 'STEP_UP_REQUIRED' } : { ok: true, value: schedule }),
      stepUp: async () => ((calls.stepUp += 1), confirmed),
      newKey: () => `key-${++n}`,
    };
    return { deps, calls };
  };

  it('STEP_UP_REQUIRED leads to one prompt and one retry with the same key', async () => {
    const { deps, calls } = fake(true);
    expect(await createSchedule(deps, draft, 'IL')).toEqual({ kind: 'done', schedule });
    expect(calls).toEqual({ create: ['key-1', 'key-1'], stepUp: 1 });
  });

  it('a cancelled prompt makes no second call and is the cancelled outcome, with its message in both languages', async () => {
    const { deps, calls } = fake(false);
    expect(await createSchedule(deps, draft, 'IL')).toEqual({ kind: 'cancelled' });
    expect(calls).toEqual({ create: ['key-1'], stepUp: 1 });
    for (const l of ['en', 'he'] as const) expect(t('allowances.stepUp.cancelled', l)).toBeTruthy();
  });
});

describe('the second-approver note before a run (T-0676, REQ-INS-004)', () => {
  it('a preview over ₪5,000.00 says a second finance member approves; at exactly ₪5,000.00, or in dollars, it does not', () => {
    expect(needsSecondApprover({ minor: 500_001n, currency: 'ILS' })).toBe(true);
    expect(needsSecondApprover({ minor: 500_000n, currency: 'ILS' })).toBe(false);
    expect(needsSecondApprover({ minor: 9_000_000n, currency: 'USD' })).toBe(false);
    for (const l of ['en', 'he'] as const) expect(t('allowances.preview.approver', l)).toBeTruthy();
    expect(t('allowances.preview.approver', 'en')).toContain('5,000');
  });
});

