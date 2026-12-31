// @vitest-environment jsdom
// T-0610 I07 Allowances (screen rows of TST-INS-003 and TST-INS-004): the preview total equals the sum of
// its rows (bigint); the requester sees no Approve on their own run; a run takes one step-up and keeps its
// key; a rerun shows the earlier result and pays nobody twice; FEATURE_OFF is the off state. T-0627: a new
// schedule's amount is checked before the call, and the form shows the dates it would run. T-1812: finance stops a schedule
// from its page; the button is driven with the real server action over a stubbed `fetch`, the page rendered as the server does.
// T-2223: a new schedule keeps its key until there is a clear answer, and only a run the API answers as completed reads as paid.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ landing: '', access: 'access-tok' as string | null, push: vi.fn(), refresh: vi.fn() }));
vi.mock('next/headers', () => ({
  headers: async () => ({ get: (n: string) => (n === 'x-zuz-console-landing' ? state.landing : n === 'x-zuz-console-access' ? state.access : null) }),
  cookies: async () => ({ get: () => undefined }),
}));
const passkey = vi.hoisted(() => ({ stepUp: vi.fn(async () => false) }));
vi.mock('../app/step-up-flow.ts', () => ({ passkeyStepUp: passkey.stepUp }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: state.push, refresh: state.refresh }),
  redirect: (to: string) => {
    throw new Error(`redirect ${to}`);
  },
  notFound: () => {
    throw new Error('not found');
  },
}));

import SchedulePage from '../app/allowances/[scheduleId]/page.tsx';
import { createSchedule as createAction, runAllowance } from '../app/allowances/actions.ts';
import { NewSchedule } from '../app/allowances/Allowances.tsx';
import { RunPanel } from '../app/allowances/RunPanel.tsx';
import { StopSchedule } from '../app/allowances/StopSchedule.tsx';
import { canApprove, checkSchedule, cohortText, createSchedule, earlierRun, executeRun, previewRun, rowsTotal, runDates, stoppedWhileWaiting, stopSchedule, type Result, type RunAnswer, type RunDeps, type RunNumbers, type RunResult, type RunSummary, type ScheduleDeps, type ScheduleDraft, type ScheduleRequest } from './allowances.ts';
import { COPY, localeFrom, t, type CopyKey, type Locale } from './i18n.ts';
import type { Kept } from './keyed.ts';
import { encodeLanding } from './session.ts';

const SCHEDULE = '0190a0a0-0000-7000-8000-0000000000c1';
const ils = (minor: string) => ({ minor, currency: 'ILS' as const });
const preview = (rows: string[], total: string): RunResult => ({ workflowId: `allowance:${SCHEDULE}:2026-11-20`, status: 'preview', memberCount: rows.length, total: ils(total), rows: rows.map((m, i) => ({ memberName: `Student ${i}`, amount: ils(m) })) });
const summary = (over: Partial<RunSummary> = {}): RunSummary => ({ workflowId: `allowance:${SCHEDULE}:2026-11-20`, scheduleId: SCHEDULE, scheduleName: 'Weekly', runDate: '2026-11-20', status: 'awaiting_second_approval', memberCount: 2, total: ils('600000'), paidTotal: ils('0'), paid: 0, failed: 0, approvedBy: [{ displayName: 'Finance •••• 0109' }], requestedBy: { displayName: 'Finance •••• 0109' }, requestedByMe: false, ...over });

/** The numbers the person saw. */
const SHOWN: RunNumbers = { memberCount: 2, total: ils('40000') };

/** A fake API: the run answers in turn; the paid set shows who the "ledger" paid, keyed like the API. */
function fakeDeps(opts: { preview?: Result<RunResult>; runs?: Result<RunAnswer>[]; stepUp?: boolean } = {}) {
  const calls = { run: [] as string[], expected: [] as RunNumbers[], stepUp: 0 };
  const paid = new Set<string>();
  const runs = [...(opts.runs ?? [])];
  let n = 0;
  const deps: RunDeps = {
    preview: async () => opts.preview ?? { ok: false, code: 'NOT_FOUND' },
    async run(scheduleId, date, key, expected) {
      calls.run.push(key);
      calls.expected.push(expected);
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
    const active = [{ id: SCHEDULE }];
    expect(canApprove(summary({ requestedByMe: true }), 'finance', active)).toBe(false);
    expect(canApprove(summary(), 'finance', active)).toBe(true);
    expect(canApprove(summary(), 'staff', active)).toBe(false);
    expect(canApprove(summary({ status: 'completed' }), 'finance', active)).toBe(false);
  });

  it('a waiting run is offered for approval only while its schedule is active; a stopped one is said to be stopped', () => {
    const active = [{ id: SCHEDULE }];
    const stopped = [{ id: 'another' }];
    expect([canApprove(summary(), 'finance', active), stoppedWhileWaiting(summary(), active)]).toEqual([true, false]);
    expect([canApprove(summary(), 'finance', stopped), stoppedWhileWaiting(summary(), stopped)]).toEqual([false, true]);
    expect(canApprove(summary(), 'finance', [])).toBe(false);
    // A run that no longer waits says nothing of the schedule.
    expect(stoppedWhileWaiting(summary({ status: 'completed' }), stopped)).toBe(false);
  });

  it('a run takes one step-up and retries once with the same key; a cancelled step-up pays nothing', async () => {
    const done: RunResult = { ...preview(['20000', '20000'], '40000'), status: 'completed', failures: 0 };
    const { deps, calls } = fakeDeps({ runs: [{ ok: false, code: 'STEP_UP_REQUIRED' }, { ok: true, value: done }] });
    // A preview carries more than its numbers; only they are sent, both times.
    expect(await executeRun(deps, SCHEDULE, '2026-11-20', { ...done })).toEqual({ kind: 'completed', run: done });
    expect([calls.run, calls.stepUp]).toEqual([['key-1', 'key-1'], 1]);
    expect(calls.expected).toEqual([SHOWN, SHOWN]);

    const cancelled = fakeDeps({ runs: [{ ok: false, code: 'STEP_UP_REQUIRED' }], stepUp: false });
    expect(await executeRun(cancelled.deps, SCHEDULE, '2026-11-20', SHOWN)).toEqual({ kind: 'cancelled' });
    expect(cancelled.calls.run).toEqual(['key-1']);
  });

  it('over ₪5,000 the requester waits; the second member\'s Approve posts the same run and completes it', async () => {
    const waiting: RunResult = { ...preview(['300000', '300000'], '600000'), status: 'awaiting_second_approval' };
    const completed: RunResult = { ...waiting, status: 'completed', failures: 0 };
    const { deps } = fakeDeps({ runs: [{ ok: true, value: waiting }, { ok: true, value: completed }] });
    expect((await executeRun(deps, SCHEDULE, '2026-11-20', SHOWN)).kind).toBe('waiting');
    expect((await executeRun(deps, SCHEDULE, '2026-11-20', SHOWN)).kind).toBe('completed');
  });

  it('a rerun shows the earlier result and pays nobody twice', async () => {
    const done: RunResult = { ...preview(['20000', '20000'], '40000'), status: 'completed', failures: 0 };
    const { deps, paid } = fakeDeps({ runs: [{ ok: true, value: done }, { ok: true, value: done }] });
    await executeRun(deps, SCHEDULE, '2026-11-20', SHOWN);
    const again = await executeRun(deps, SCHEDULE, '2026-11-20', SHOWN);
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
    expect(await executeRun(deps, SCHEDULE, '2026-11-20', SHOWN)).toEqual({ kind: 'off' });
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
    expect(await createSchedule(deps, draft(), 'IL', new Map())).toEqual({ kind: 'done', schedule });
    expect(await createSchedule(deps, draft({ amountText: '' }), 'IL', new Map())).toEqual({ kind: 'invalid', problems: ['amount'] });
    expect(calls.map(([, k]) => k)).toEqual(['key-1']);
    expect(await createSchedule({ create: async () => ({ ok: false, code: 'FEATURE_OFF' }), stepUp: async () => true, newKey: () => 'k' }, draft(), 'IL', new Map())).toEqual({ kind: 'off' });
    expect(await createSchedule({ create: async () => ({ ok: false, code: 'VALIDATION_FAILED' }), stepUp: async () => true, newKey: () => 'k' }, draft(), 'IL', new Map())).toEqual({ kind: 'error', code: 'VALIDATION_FAILED' });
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
    expect(await createSchedule(deps, draft, 'IL', new Map())).toEqual({ kind: 'done', schedule });
    expect(calls).toEqual({ create: ['key-1', 'key-1'], stepUp: 1 });
  });

  it('a cancelled prompt makes no second call and is the cancelled outcome, with its message in both languages', async () => {
    const { deps, calls } = fake(false);
    expect(await createSchedule(deps, draft, 'IL', new Map())).toEqual({ kind: 'cancelled' });
    expect(calls).toEqual({ create: ['key-1'], stepUp: 1 });
    for (const l of ['en', 'he'] as const) expect(t('allowances.stepUp.cancelled.schedule', l)).toBeTruthy();
  });
});

describe('the second-approver note before a run (T-0676, REQ-INS-004)', () => {
  it('the note and the waiting line name the amount they are given, in both languages, and no amount of their own (T-2331)', () => {
    for (const key of ['allowances.preview.approver', 'allowances.run.waiting'] as const) {
      for (const l of ['en', 'he'] as const) {
        expect(COPY[l][key]).toContain('{above}');
        expect(COPY[l][key]).not.toMatch(/\d/);
      }
      expect(t(key, 'en', { above: '$1.00' })).toMatch(/^Over \$1\.00: /);
    }
  });
});

describe('stop (T-1812, REQ-INS-003)', () => {
  type Reply = { status: number; body: unknown } | 'down';
  const API = 'http://api.example/v1/institutions/i1';
  const STOP = `${API}/allowance-schedules/${SCHEDULE}/stop`;
  const stopped: Reply = { status: 200, body: { id: SCHEDULE, status: 'stopped' } };
  const failed = (status: number, code: string, extra: Record<string, unknown> = {}): Reply => ({ status, body: { type: 't', title: 't', status, code, detail: 'words of the API', ...extra } });
  const paying = failed(409, 'IDEMPOTENCY_CONFLICT', { reason: 'run_in_progress' });
  let replies: Reply[] = [];
  let seen: { url: string; method: string; headers: Record<string, string>; body: unknown }[] = [];
  const signIn = (role: 'admin' | 'finance' | 'staff') => {
    state.landing = encodeLanding({ kind: 'dashboard', institution: { id: 'i1', name: 'Yeshiva', market: 'IL' }, role, paymentReference: 'ZUZ-7M4QX2HD' });
  };
  const show = (locale: Locale = 'en') => render(createElement(StopSchedule, { scheduleId: SCHEDULE, locale }));
  const click = (id: string) =>
    act(async () => {
      fireEvent.click(screen.getByTestId(id));
    });
  const stop = async () => {
    await click('schedule-stop');
    await click('schedule-stop-yes');
  };
  const said = () => screen.getByTestId('schedule-stop-problem').textContent;

  beforeEach(() => {
    replies = [];
    seen = [];
    state.access = 'access-tok';
    state.push.mockReset();
    state.refresh.mockReset();
    signIn('finance');
    vi.stubEnv('CONSOLE_ENVIRONMENT', 'local');
    vi.stubEnv('CONSOLE_API_URL', 'http://api.example/v1');
    vi.stubGlobal('fetch', async (url: unknown, init?: RequestInit) => {
      seen.push({ url: String(url), method: String(init?.method), headers: Object.fromEntries(new Headers(init?.headers).entries()), body: init?.body });
      const r = String(url) === STOP ? replies.shift() : { status: 200, body: { items: String(url).endsWith('/allowance-schedules') ? [{ id: SCHEDULE, name: 'Weekly', amount: ils('15000'), cadence: 'weekly', cohort: { kind: 'all', memberCount: 2 } }] : [] } };
      if (!r || r === 'down') throw new TypeError('fetch failed');
      return new Response(JSON.stringify(r.body), { status: r.status, headers: { 'content-type': 'application/json' } });
    });
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it.each([['finance', true], ['admin', false], ['staff', false]] as const)('the schedule page for %s: offered is %s', async (role, offered) => {
    signIn(role);
    const html = renderToStaticMarkup(await SchedulePage({ params: Promise.resolve({ scheduleId: SCHEDULE }) }));
    expect(html).toContain('Weekly');
    expect(html.includes('data-testid="schedule-stop"')).toBe(offered);
  });

  it('asks once and says what will happen; nothing is called before the confirmation, and keeping the schedule calls nothing', async () => {
    show();
    await click('schedule-stop');
    const ask = screen.getByTestId('schedule-stop-ask');
    expect(ask.textContent).toBe(COPY.en['allowances.stop.confirm']);
    expect(ask.getAttribute('role')).toBe('status');
    expect(screen.queryByTestId('schedule-stop')).toBeNull();
    await click('schedule-stop-no');
    expect(screen.queryByTestId('schedule-stop-ask')).toBeNull();
    expect(screen.getByTestId('schedule-stop')).toBeTruthy();
    expect(seen).toEqual([]);
  });

  it('the question says it will not run again, past payments stay, a waiting run will not pay, no undo here, and a new schedule can be made', () => {
    for (const part of [/not run again/, /Payments already made stay/, /waiting for approval will not pay/, /cannot undo this in the console/, /create a new schedule/]) expect(COPY.en['allowances.stop.confirm']).toMatch(part);
    for (const part of [/לא תרוץ שוב/, /תשלומים שכבר בוצעו נשארים/, /שממתינה לאישור לא תשלם/, /אי אפשר לבטל את העצירה מהקונסולה/, /ליצור תוכנית חדשה/]) expect(COPY.he['allowances.stop.confirm']).toMatch(part);
  });

  it('stopped: one POST as the signed-in person, with no body, key or step-up; then the list', async () => {
    replies = [stopped];
    show();
    await stop();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ url: STOP, method: 'POST', headers: { authorization: 'Bearer access-tok' } });
    expect(seen[0]!.body).toBeUndefined();
    expect(Object.keys(seen[0]!.headers)).not.toEqual(expect.arrayContaining(['idempotency-key']));
    expect(Object.keys(seen[0]!.headers)).not.toEqual(expect.arrayContaining(['x-step-up']));
    expect(state.push.mock.calls).toEqual([['/allowances']]);
    expect(screen.queryByTestId('schedule-stop-problem')).toBeNull();
  });

  it('a double press sends one request, and none more while the list opens', async () => {
    replies = [stopped, stopped, stopped];
    show();
    await click('schedule-stop');
    const yes = screen.getByTestId('schedule-stop-yes') as HTMLButtonElement;
    await act(async () => {
      fireEvent.click(yes);
      fireEvent.click(yes);
    });
    expect(yes.disabled).toBe(true);
    await act(async () => {
      fireEvent.click(yes);
    });
    expect(seen).toHaveLength(1);
    expect(state.push).toHaveBeenCalledTimes(1);
  });

  it.each<[string, Reply, CopyKey]>([
    ['a run in progress', paying, 'allowances.stop.running'],
    ['a 409 without a reason', failed(409, 'IDEMPOTENCY_CONFLICT'), 'allowances.stop.refused'],
    ['a 409 with another reason', failed(409, 'IDEMPOTENCY_CONFLICT', { reason: 'other' }), 'allowances.stop.refused'],
    ['the reason on another status', failed(422, 'VALIDATION_FAILED', { reason: 'run_in_progress' }), 'allowances.stop.refused'],
    ['too many requests', failed(429, 'RATE_LIMITED'), 'allowances.stop.refused'],
    ['another role', failed(403, 'FORBIDDEN'), 'error.forbidden'],
    ['no such schedule for this person', failed(404, 'NOT_FOUND'), 'error.forbidden'],
    ['the flag off', failed(404, 'FEATURE_OFF'), 'allowances.off'],
    ['an outage', failed(503, 'PROVIDER_UNAVAILABLE'), 'allowances.stop.unknown'],
    ['a request time-out', failed(408, 'VALIDATION_FAILED'), 'allowances.stop.unknown'],
    ['no answer', 'down', 'allowances.stop.unknown'],
  ])('%s is said on the page, in both languages, and the person stays there', async (_name, reply, key) => {
    for (const locale of ['en', 'he'] as const) {
      replies = [reply];
      show(locale);
      await stop();
      expect(said()).toBe(COPY[locale][key]);
      expect(screen.getByTestId('schedule-stop-problem').getAttribute('role')).toBe('alert');
      cleanup();
    }
    expect([state.push.mock.calls, state.refresh.mock.calls]).toEqual([[], []]);
  });

  it('an ended session sends nothing and says the sign-in ended (T-2210)', async () => {
    state.access = null;
    show();
    await stop();
    expect(said()).toBe(COPY.en['error.signedOut']);
    expect(seen).toEqual([]);
  });

  it('after a lost answer the person is sent to the list, and the next press asks again and gets the same answer', async () => {
    replies = ['down', stopped];
    show();
    await stop();
    expect(said()).toMatch(/Open Allowances and see whether it is still in the list/);
    await click('schedule-stop');
    await click('schedule-stop-no');
    expect(said()).toBe(COPY.en['allowances.stop.unknown']);
    expect(seen).toHaveLength(1);
    await stop();
    expect(screen.queryByTestId('schedule-stop-problem')).toBeNull();
    expect(seen.map((s) => s.url)).toEqual([STOP, STOP]);
    expect(state.push.mock.calls).toEqual([['/allowances']]);
  });

  it('a call that never reaches the console server is an unknown outcome', async () => {
    expect(await stopSchedule({ stop: () => Promise.reject(new Error('network')) }, SCHEDULE)).toEqual({ kind: 'unknown' });
  });
});

describe('what a run and a new schedule say (T-2211, REQ-INS-003/004)', () => {
  const API = 'http://api.example/v1/institutions/i1';
  type Reply = { status: number; body: unknown; raw?: string } | 'down';
  const problem = (status: number, code: string, extra: Record<string, unknown> = {}): Reply => ({ status, body: { type: 't', title: 't', status, code, detail: 'words of the API', ...extra } });
  let replies: Reply[] = [];

  beforeEach(() => {
    replies = [];
    state.access = 'access-tok';
    state.refresh.mockReset();
    passkey.stepUp.mockClear();
    state.landing = encodeLanding({ kind: 'dashboard', institution: { id: 'i1', name: 'Yeshiva', market: 'IL' }, role: 'finance', paymentReference: 'ZUZ-7M4QX2HD' });
    vi.stubEnv('CONSOLE_ENVIRONMENT', 'local');
    vi.stubEnv('CONSOLE_API_URL', 'http://api.example/v1');
    vi.stubGlobal('fetch', async (url: unknown, init?: RequestInit) => {
      const dryRun = String(url) === `${API}/allowance-runs` && String(init?.body).includes('"dryRun":true');
      const r: Reply | undefined = dryRun ? { status: 200, body: preview(['20000'], '20000') } : replies.shift();
      if (!r || r === 'down') throw new TypeError('fetch failed');
      return new Response(r.raw ?? JSON.stringify(r.body), { status: r.status });
    });
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  const run = () => executeRun({ preview: async () => ({ ok: false, code: 'NOT_FOUND' }), run: runAllowance, stepUp: async () => true, newKey: () => 'key-00000001' }, SCHEDULE, '2026-11-20', SHOWN);

  it.each<[string, Reply]>([
    ['no answer', 'down'],
    ['a 503', problem(503, 'PROVIDER_UNAVAILABLE')],
    ['a 500', problem(500, 'INTERNAL')],
    ['a 502 that is not the API\'s own words', { status: 502, body: null, raw: '<html>Bad gateway</html>' }],
    ['a request time-out', problem(408, 'VALIDATION_FAILED')],
    ['the same run still paying', problem(409, 'IDEMPOTENCY_CONFLICT', { reason: 'run_in_progress' })],
    // A conflict with no reason can come of another start or approval of this run, which may be paying.
    ['a conflict that gives no reason', problem(409, 'IDEMPOTENCY_CONFLICT')],
    ['changed numbers it does not give', problem(409, 'IDEMPOTENCY_CONFLICT', { reason: 'run_changed' })],
    ['changed numbers that are not numbers', problem(409, 'IDEMPOTENCY_CONFLICT', { reason: 'run_changed', current: { memberCount: 'two', total: ils('40000') } })],
    ['changed numbers of no amount', problem(409, 'IDEMPOTENCY_CONFLICT', { reason: 'run_changed', current: { memberCount: 2, total: { minor: '1.5', currency: 'ILS' } } })],
    ['the reason of changed numbers on a 5xx', problem(500, 'INTERNAL', { reason: 'run_changed', current: { memberCount: 2, total: ils('40000') } })],
    ['a conflict that is not the API\'s own words', { status: 409, body: null, raw: '<html>Conflict</html>' }],
  ])('a run with %s has an outcome that is not confirmed', async (_name, reply) => {
    replies = [reply];
    expect(await run()).toEqual({ kind: 'unknown' });
  });

  it('a run whose numbers changed is told with the new ones, in bigint text, and is not sent again (T-2332)', async () => {
    const now = { memberCount: 3, total: ils('9007199254740993') };
    replies = [problem(409, 'IDEMPOTENCY_CONFLICT', { reason: 'run_changed', current: now }), 'down'];
    expect(await run()).toEqual({ kind: 'changed', now });
    expect(replies).toHaveLength(1);
  });

  it.each([[422, 'VALIDATION_FAILED'], [403, 'FORBIDDEN'], [429, 'RATE_LIMITED'], [401, 'UNAUTHENTICATED']] as const)('a run the API refused with %i %s is that refusal', async (status, code) => {
    replies = [problem(status, code)];
    expect(await run()).toEqual({ kind: 'error', code });
  });

  it('a run whose call to the console server fails is not confirmed; a passkey call that fails paid nothing', async () => {
    const deps = (over: Partial<RunDeps>): RunDeps => ({ ...fakeDeps().deps, ...over });
    expect(await executeRun(deps({ run: () => Promise.reject(new Error('network')) }), SCHEDULE, '2026-11-20', SHOWN)).toEqual({ kind: 'unknown' });
    expect(await executeRun(deps({ run: async () => ({ ok: false, code: 'STEP_UP_REQUIRED' }), stepUp: () => Promise.reject(new Error('network')) }), SCHEDULE, '2026-11-20', SHOWN)).toEqual({ kind: 'cancelled' });
  });

  it.each(['en', 'he'] as const)('a cancelled passkey says the schedule was not created, and for a run that nothing was paid (%s)', async (locale) => {
    const press = (id: string) =>
      act(async () => {
        fireEvent.click(screen.getByTestId(id));
      });
    replies = [problem(401, 'STEP_UP_REQUIRED')];
    render(createElement(NewSchedule, { market: 'IL', today: '2026-11-10', locale }));
    fireEvent.change(screen.getByTestId('schedule-name'), { target: { value: 'Weekly' } });
    fireEvent.change(screen.getByTestId('schedule-amountText'), { target: { value: '150' } });
    await press('schedule-submit');
    expect(screen.getByTestId('schedule-cancelled').textContent).toBe(COPY[locale]['allowances.stepUp.cancelled.schedule']);
    cleanup();

    replies = [problem(401, 'STEP_UP_REQUIRED')];
    render(createElement(RunPanel, { scheduleId: SCHEDULE, defaultDate: '2026-11-20', locale, canRun: true, runs: [] }));
    await press('run-preview');
    await press('run-go');
    expect(screen.getByTestId('run-cancelled').textContent).toBe(COPY[locale]['allowances.stepUp.cancelled']);
    expect(passkey.stepUp).toHaveBeenCalledTimes(2);
    expect(COPY.en['allowances.stepUp.cancelled.schedule']).toMatch(/schedule was not created/);
    expect(COPY.en['allowances.stepUp.cancelled.schedule']).not.toMatch(/paid/i);
    expect(COPY.en['allowances.stepUp.cancelled']).toMatch(/Nothing was paid/);
  });
});

describe('a new schedule with no clear answer (T-2223, REQ-INS-003, TST-INS-003)', () => {
  type Reply = { status: number; body: unknown; raw?: string } | 'down';
  const problem = (status: number, code: string): Reply => ({ status, body: { type: 't', title: 't', status, code, detail: 'words of the API' } });
  const made: Reply = { status: 201, body: { id: 's1', name: 'Weekly', amount: ils('15000'), cadence: 'weekly', cohort: { kind: 'all', memberCount: 2 } } };
  const draft = (over: Partial<ScheduleDraft> = {}): ScheduleDraft => ({ name: 'Weekly', amountText: '150', cadence: 'weekly', ...over });
  let replies: Reply[] = [];
  let keys: string[] = [];
  let kept: Kept = new Map();
  let n = 0;

  beforeEach(() => {
    replies = [];
    keys = [];
    kept = new Map();
    n = 0;
    state.access = 'access-tok';
    state.landing = encodeLanding({ kind: 'dashboard', institution: { id: 'i1', name: 'Yeshiva', market: 'IL' }, role: 'finance', paymentReference: 'ZUZ-7M4QX2HD' });
    vi.stubEnv('CONSOLE_ENVIRONMENT', 'local');
    vi.stubEnv('CONSOLE_API_URL', 'http://api.example/v1');
    vi.stubGlobal('fetch', async (_url: unknown, init?: RequestInit) => {
      keys.push(new Headers(init?.headers).get('idempotency-key')!);
      const r = replies.shift();
      if (!r || r === 'down') throw new TypeError('fetch failed');
      return new Response(r.raw ?? JSON.stringify(r.body), { status: r.status });
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  const press = (over: Partial<ScheduleDraft> = {}) => createSchedule({ create: createAction, stepUp: async () => true, newKey: () => `schedule-key-${++n}` }, draft(over), 'IL', kept);

  it.each<[string, Reply]>([
    ['no answer', 'down'],
    ['a 503', problem(503, 'PROVIDER_UNAVAILABLE')],
    ['a 500 that is not the API\'s own words', { status: 500, body: null, raw: '<html>Error</html>' }],
    ['a 502 that is not the API\'s own words', { status: 502, body: null, raw: '<html>Bad gateway</html>' }],
    ['a request time-out', problem(408, 'VALIDATION_FAILED')],
    ['a 409', problem(409, 'IDEMPOTENCY_CONFLICT')],
  ])('%s is not confirmed, and pressing again sends the same key until there is an answer', async (_name, reply) => {
    replies = [reply, reply, made, made];
    expect(await press()).toEqual({ kind: 'unknown' });
    expect(await press()).toEqual({ kind: 'unknown' });
    expect((await press()).kind).toBe('done');
    expect(keys).toEqual(['schedule-key-1', 'schedule-key-1', 'schedule-key-1']);
    // Once it is answered, the same contents pressed again are a new request.
    expect((await press()).kind).toBe('done');
    expect(keys[3]).toBe('schedule-key-2');
  });

  it('a 422 is a refusal, and the next press is a new request', async () => {
    replies = [problem(422, 'VALIDATION_FAILED'), made];
    expect(await press()).toEqual({ kind: 'error', code: 'VALIDATION_FAILED' });
    expect((await press()).kind).toBe('done');
    expect(keys).toEqual(['schedule-key-1', 'schedule-key-2']);
  });

  it('a passkey call that fails made nothing: it reads as cancelled', async () => {
    replies = [problem(401, 'STEP_UP_REQUIRED')];
    expect(await createSchedule({ create: createAction, stepUp: () => Promise.reject(new Error('network')), newKey: () => 'schedule-key' }, draft(), 'IL', kept)).toEqual({ kind: 'cancelled' });
    expect(keys).toEqual(['schedule-key']);
  });

  it('a later refusal or a cancelled passkey does not settle a press that was not confirmed', async () => {
    replies = ['down', problem(422, 'VALIDATION_FAILED'), problem(401, 'STEP_UP_REQUIRED'), made];
    expect(await press()).toEqual({ kind: 'unknown' });
    expect(await press()).toEqual({ kind: 'unknown' });
    expect(await createSchedule({ create: createAction, stepUp: () => Promise.reject(new Error('network')), newKey: () => 'unused-key' }, draft(), 'IL', kept)).toEqual({ kind: 'unknown' });
    expect((await press()).kind).toBe('done');
    expect(new Set(keys)).toEqual(new Set(['schedule-key-1']));
  });

  it.each<[string, Partial<ScheduleDraft>]>([['name', { name: 'Other' }], ['amount', { amountText: '151' }], ['cadence', { cadence: 'monthly' }]])(
    'another %s is another request, and the first contents keep their key',
    async (_name, change) => {
      replies = ['down', 'down', 'down'];
      await press();
      await press(change);
      // The name is compared as it is sent.
      await press({ name: ' Weekly ' });
      expect(keys).toEqual(['schedule-key-1', 'schedule-key-2', 'schedule-key-1']);
    },
  );

  it('the words say to press again without changing anything, or to look in the list first, in both languages', () => {
    expect(COPY.en['allowances.form.unknown']).toMatch(/could not confirm/);
    expect(COPY.en['allowances.form.unknown']).toMatch(/Stay on this page.*again without changing anything/);
    expect(COPY.en['allowances.form.unknown']).toMatch(/list of schedules/);
    expect(COPY.he['allowances.form.unknown']).toMatch(/הישארו בדף.*בלי לשנות דבר/);
    expect(COPY.he['allowances.form.unknown']).toMatch(/רשימת התוכניות/);
  });
});

describe('a run that is still paying (T-2223, REQ-INS-004, TST-INS-004)', () => {
  const answered = (over: Partial<RunResult>): RunResult => ({ ...preview(['20000', '20000'], '40000'), ...over });
  const outcome = (run: RunResult) => executeRun(fakeDeps({ runs: [{ ok: true, value: run }] }).deps, SCHEDULE, '2026-11-20', SHOWN);

  it.each<[string, Partial<RunResult>, string]>([
    ['running with pending', { status: 'running', pending: 2 }, 'running'],
    ['running without pending', { status: 'running' }, 'running'],
    ['completed', { status: 'completed', failures: 0 }, 'completed'],
    ['failed', { status: 'failed', failures: 1 }, 'failed'],
  ])('a run answered %s reads as that', async (_name, over, kind) => {
    const run = answered(over);
    expect(await outcome(run)).toEqual({ kind, run });
  });

  it('only a completed answer reads as paid', async () => {
    expect(await outcome(answered({ status: 'preview' }))).toEqual({ kind: 'unknown' });
  });
});

describe('who a schedule pays, in words (T-2304, TST-INS-029, REQ-INS-029)', () => {
  const schedule = (kind: 'all' | 'listed', rail?: 'per_diem' | 'ledger') => ({ id: SCHEDULE, name: 'Weekly', amount: ils('15000'), cadence: 'weekly' as const, cohort: { kind, memberCount: 3 }, ...(rail ? { rail } : {}) });
  const MEMBER = { en: /member/i, he: /חבר/ };
  const BENEFICIARY = { en: /beneficiar/i, he: /מוטב/ };

  it('the schedule says beneficiaries with the count on the per-diem rail; on the ledger rail, or with no rail in the answer, active members as before', () => {
    expect(cohortText(schedule('all', 'per_diem'), 'en')).toBe('Beneficiaries (3)');
    expect(cohortText(schedule('listed', 'per_diem'), 'en')).toBe('3 listed beneficiaries');
    for (const rail of ['ledger', undefined] as const) {
      expect(cohortText(schedule('all', rail), 'en')).toBe('Every active member (3)');
      expect(cohortText(schedule('listed', rail), 'en')).toBe('3 listed members');
    }
    for (const kind of ['all', 'listed'] as const) {
      expect(cohortText(schedule(kind, 'per_diem'), 'he')).toMatch(BENEFICIARY.he);
      expect(cohortText(schedule(kind, 'per_diem'), 'he')).toContain('3');
      expect(cohortText(schedule(kind, 'per_diem'), 'he')).not.toMatch(MEMBER.he);
    }
  });

  describe('on the run panel', () => {
    let body: RunResult;
    beforeEach(() => {
      vi.stubEnv('CONSOLE_ENVIRONMENT', 'local');
      vi.stubEnv('CONSOLE_API_URL', 'http://api.example/v1');
      state.access = 'access-tok';
      state.landing = encodeLanding({ kind: 'dashboard', institution: { id: 'i1', name: 'Yeshiva', market: 'IL' }, role: 'finance', paymentReference: 'ZUZ-7M4QX2HD' });
      vi.stubGlobal('fetch', async (_url: unknown, init?: RequestInit) => new Response(JSON.stringify(String(init?.body).includes('"dryRun":true') ? body : { ...body, status: 'completed' }), { status: 200, headers: { 'content-type': 'application/json' } }));
    });
    afterEach(() => {
      cleanup();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    });
    const press = (id: string) =>
      act(async () => {
        fireEvent.click(screen.getByTestId(id));
      });

    it.each([['en', 'per_diem'], ['he', 'per_diem'], ['en', 'ledger'], ['he', 'ledger']] as const)('the preview, its total and the result (%s, %s)', async (locale, rail) => {
      const [says, not] = rail === 'per_diem' ? [BENEFICIARY[locale], MEMBER[locale]] : [MEMBER[locale], BENEFICIARY[locale]];
      const check = (text: string | null) => {
        expect(text).toMatch(says);
        expect(text).not.toMatch(not);
      };
      body = { ...preview(['100', '200'], '300'), rail };
      render(createElement(RunPanel, { scheduleId: SCHEDULE, defaultDate: '2026-11-20', locale, canRun: true, runs: [] }));
      await press('run-preview');
      check(screen.getByTestId('preview-stats').textContent);
      check(screen.getByTestId('preview-total').textContent);
      await press('run-go');
      check(screen.getByTestId('run-done').textContent);
    });

    it.each([['en', 'per_diem'], ['he', 'per_diem'], ['en', 'ledger'], ['he', 'ledger']] as const)('a preview that pays nobody (%s, %s)', async (locale, rail) => {
      body = { ...preview([], '0'), rail };
      render(createElement(RunPanel, { scheduleId: SCHEDULE, defaultDate: '2026-11-20', locale, canRun: true, runs: [] }));
      await press('run-preview');
      expect(document.body.textContent).toContain(COPY[locale][rail === 'per_diem' ? 'allowances.preview.empty.perDiem' : 'allowances.preview.empty']);
    });
  });
});
