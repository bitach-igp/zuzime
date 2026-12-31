// @vitest-environment jsdom
// TST-INS-003 and TST-INS-004 at the screen (T-2211): the keyboard stays with the stop question and returns to the button that asked;
// a run whose answer never comes leaves the page usable and says so; a waiting run of a stopped schedule is not offered for approval.
// T-2321: a one-time schedule that has run is not offered again, on its page or on the list.
// The buttons are driven with the real server actions over a stubbed `fetch`.
// T-2223: a new schedule with no answer keeps its key and frees its button; a run that is still paying says so.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ language: 'en', landing: '', refresh: vi.fn(), push: vi.fn() }));
vi.mock('next/headers', () => ({
  headers: async () => ({ get: (n: string) => (n === 'x-zuz-console-landing' ? state.landing : n === 'x-zuz-console-access' ? 'access-tok' : n === 'accept-language' ? state.language : null) }),
  cookies: async () => ({ get: () => undefined }),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: state.push, refresh: state.refresh }),
  redirect: (to: string) => {
    throw new Error(`redirect ${to}`);
  },
  notFound: () => {
    throw new Error('not found');
  },
}));
vi.mock('../app/step-up-flow.ts', () => ({ passkeyStepUp: vi.fn(async () => true) }));

import { NewSchedule } from '../app/allowances/Allowances.tsx';
import SchedulePage from '../app/allowances/[scheduleId]/page.tsx';
import AllowancesPage from '../app/allowances/page.tsx';
import { ApproveButton, RunPanel } from '../app/allowances/RunPanel.tsx';
import { StopSchedule } from '../app/allowances/StopSchedule.tsx';
import { API_TIMEOUT_MS, WRITE_TIMEOUT_MS } from './api.ts';
import { fmt } from './allowances.ts';
import { COPY, t, type CopyKey, type Locale } from './i18n.ts';
import { encodeLanding } from './session.ts';

const SCHEDULE = '0190a0a0-0000-7000-8000-0000000000c1';
const STOPPED = '0190a0a0-0000-7000-8000-0000000000c2';
const DATE = '2026-11-20';
const ils = (minor: string) => ({ minor, currency: 'ILS' as const });
const preview = { workflowId: `allowance:${SCHEDULE}:${DATE}`, status: 'preview', memberCount: 1, total: ils('20000'), rows: [{ memberName: 'Student', amount: ils('20000') }] };
const waiting = (scheduleId: string) => ({ workflowId: `allowance:${scheduleId}:${DATE}`, scheduleId, scheduleName: 'Weekly', runDate: DATE, status: 'awaiting_second_approval', memberCount: 1, total: ils('600000'), paidTotal: ils('0'), paid: 0, failed: 0, pending: 0, approvedBy: [], requestedByMe: false });

const ASKED = { memberCount: 1, total: ils('600000') };

/** What a `fetch` answers for a call that is not a preview: a reply, or nothing at all. */
type Reply = { status: number; body: unknown } | 'silent';
let reply: Reply = 'silent';
let previewReply: Reply = { status: 200, body: preview };
let keys: (string | null)[] = [];
/** The bodies of the calls in `keys`. */
let bodies: unknown[] = [];
/** The two lists the pages read. */
const weekly = { id: SCHEDULE, name: 'Weekly', amount: ils('15000'), cadence: 'weekly', cohort: { kind: 'all', memberCount: 1 } };
let lists: { schedules: unknown[]; runs: unknown[] } = { schedules: [], runs: [] };
const click = (id: string) =>
  act(async () => {
    fireEvent.click(screen.getByTestId(id));
  });

beforeEach(() => {
  reply = 'silent';
  previewReply = { status: 200, body: preview };
  keys = [];
  bodies = [];
  lists = { schedules: [weekly], runs: [waiting(SCHEDULE), waiting(STOPPED)] };
  state.refresh.mockReset();
  state.push.mockReset();
  state.language = 'en';
  state.landing = encodeLanding({ kind: 'dashboard', institution: { id: 'i1', name: 'Yeshiva', market: 'IL' }, role: 'finance', paymentReference: 'ZUZ-7M4QX2HD' });
  vi.stubEnv('CONSOLE_ENVIRONMENT', 'local');
  vi.stubEnv('CONSOLE_API_URL', 'http://api.example/v1');
  vi.stubGlobal('fetch', (url: unknown, init?: RequestInit) => {
    const json = (status: number, body: unknown) => Promise.resolve(new Response(JSON.stringify(body), { status }));
    const answer = (r: Reply) => (r === 'silent' ? new Promise<Response>(() => {}) : json(r.status, r.body));
    if (String(init?.body).includes('"dryRun":true')) return answer(previewReply);
    if (init?.method === 'GET' && String(url).endsWith('/allowance-schedules')) return json(200, { items: lists.schedules });
    if (init?.method === 'GET') return json(200, { items: lists.runs });
    keys.push(new Headers(init?.headers).get('idempotency-key'));
    bodies.push(init?.body ? JSON.parse(String(init.body)) : undefined);
    return answer(reply);
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('the keyboard on "Stop this schedule" (T-2211, REQ-INS-003)', () => {
  const show = () => render(<StopSchedule scheduleId={SCHEDULE} locale="en" />);

  it('the page does not take the focus by itself', () => {
    show();
    expect(document.activeElement).toBe(document.body);
  });

  it('asking moves the focus to the question; going back moves it to the button that asked', async () => {
    show();
    await click('schedule-stop');
    expect(document.activeElement).toBe(screen.getByTestId('schedule-stop-ask'));
    await click('schedule-stop-no');
    expect(document.activeElement).toBe(screen.getByTestId('schedule-stop'));
    await click('schedule-stop');
    expect(document.activeElement).toBe(screen.getByTestId('schedule-stop-ask'));
  });

  it('after a failed stop the focus is on the button that asked', async () => {
    reply = { status: 503, body: { type: 't', title: 't', status: 503, code: 'PROVIDER_UNAVAILABLE' } };
    show();
    await click('schedule-stop');
    screen.getByTestId('schedule-stop-yes').focus();
    await click('schedule-stop-yes');
    expect(screen.getByTestId('schedule-stop-problem').textContent).toBe(COPY.en['allowances.stop.unknown']);
    expect(document.activeElement).toBe(screen.getByTestId('schedule-stop'));
  });
});

describe('a run whose answer never comes (T-2211, REQ-INS-004)', () => {
  const button = (id: string) => screen.getByTestId(id) as HTMLButtonElement;
  const wait = () =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(API_TIMEOUT_MS);
    });

  it.each(['en', 'he'] as const)('the run button does not stay busy, and the page says the outcome is not confirmed (%s)', async (locale: Locale) => {
    vi.useFakeTimers();
    render(<RunPanel scheduleId={SCHEDULE} defaultDate={DATE} locale={locale} canRun runs={[]} />);
    await click('run-preview');
    await click('run-go');
    expect(button('run-go').disabled).toBe(true);
    await wait();
    expect(screen.getByTestId('run-unknown').textContent).toBe(COPY[locale]['allowances.run.unknown']);
    expect(screen.getByTestId('run-unknown').getAttribute('role')).toBe('alert');
    expect(screen.queryByTestId('run-error')).toBeNull();
    // The page is not loaded again: a load that fails too would take the words with it.
    expect(state.refresh).not.toHaveBeenCalled();
    expect(button('run-preview').disabled).toBe(false);
  });

  const unavailable: Reply = { status: 503, body: { type: 't', title: 't', status: 503, code: 'PROVIDER_UNAVAILABLE' } };

  it.each<[string, Reply]>([['that answers', { status: 200, body: preview }], ['that answers 503', unavailable], ['that never answers', 'silent']])(
    'a preview %s after it keeps the warning, leaves the page usable and offers no run',
    async (_name, next) => {
      vi.useFakeTimers();
      render(<RunPanel scheduleId={SCHEDULE} defaultDate={DATE} locale="en" canRun runs={[]} />);
      await click('run-preview');
      await click('run-go');
      await wait();
      previewReply = next;
      await click('run-preview');
      expect(screen.getByTestId('run-unknown').textContent).toBe(COPY.en['allowances.run.unknown']);
      await wait();
      expect(screen.getByTestId('run-unknown').textContent).toBe(COPY.en['allowances.run.unknown']);
      expect(button('run-preview').disabled).toBe(false);
      expect(screen.queryByTestId('run-go')).toBeNull();
      expect(document.body.textContent).not.toContain('Nothing was paid');
    },
  );

  it('the warning is of its date: another date has none, and coming back shows it again with no run offered', async () => {
    vi.useFakeTimers();
    render(<RunPanel scheduleId={SCHEDULE} defaultDate={DATE} locale="en" canRun runs={[]} />);
    await click('run-preview');
    await click('run-go');
    await wait();
    const pick = (date: string) =>
      act(async () => {
        fireEvent.change(screen.getByTestId('run-date'), { target: { value: date } });
      });
    await pick('2026-11-27');
    expect(screen.queryByTestId('run-unknown')).toBeNull();
    await click('run-preview');
    expect(button('run-go').disabled).toBe(false);
    await pick(DATE);
    expect(screen.getByTestId('run-unknown').textContent).toBe(COPY.en['allowances.run.unknown']);
    await click('run-preview');
    expect(screen.queryByTestId('run-go')).toBeNull();
  });

  it('the words say to look at the list of runs first, and promise nothing about the money', () => {
    expect(COPY.en['allowances.run.unknown']).toMatch(/could not confirm/);
    expect(COPY.en['allowances.run.unknown']).toMatch(/Before you try again.*run history/);
    expect(COPY.en['allowances.run.unknown']).not.toMatch(/Nothing was paid/);
    expect(COPY.he['allowances.run.unknown']).toMatch(/לפני שתנסו שוב.*היסטוריית ההרצות/);
    expect(COPY.he['allowances.run.unknown']).not.toMatch(/לא שולם/);
  });

  it('a run the API refused still says nothing was paid, and the page is loaded again', async () => {
    reply = { status: 422, body: { type: 't', title: 't', status: 422, code: 'VALIDATION_FAILED' } };
    render(<RunPanel scheduleId={SCHEDULE} defaultDate={DATE} locale="en" canRun runs={[]} />);
    await click('run-preview');
    await click('run-go');
    expect(screen.getByTestId('run-error').textContent).toBe(COPY.en['error.generic']);
    expect(state.refresh).toHaveBeenCalledTimes(1);
  });

  it('an approval with no answer says the same', async () => {
    vi.useFakeTimers();
    render(<ApproveButton scheduleId={SCHEDULE} runDate={DATE} asked={ASKED} locale="en" />);
    await click(`approve-${SCHEDULE}-${DATE}`);
    await wait();
    expect(screen.getByTestId('run-unknown').textContent).toBe(COPY.en['allowances.run.unknown']);
    expect(state.refresh).not.toHaveBeenCalled();
  });
});

describe('a waiting run on the list (T-2211, REQ-INS-004)', () => {
  it('is offered for approval while its schedule is active; for a stopped one the row says so', async () => {
    const doc = new DOMParser().parseFromString(renderToStaticMarkup(await AllowancesPage()), 'text/html');
    const row = (scheduleId: string) => doc.querySelector(`[data-testid="run-${scheduleId}-${DATE}"]`)!;
    const approve = (scheduleId: string) => row(scheduleId).querySelector(`[data-testid="approve-${scheduleId}-${DATE}"]`);
    const stopped = (scheduleId: string) => row(scheduleId).querySelector('[data-testid="run-stopped"]');
    expect(approve(SCHEDULE)).not.toBeNull();
    expect(stopped(SCHEDULE)).toBeNull();
    expect(approve(STOPPED)).toBeNull();
    expect(stopped(STOPPED)?.textContent).toBe(COPY.en['allowances.run.stopped']);
  });
});

describe('a preview that fails (T-2211, REQ-INS-003)', () => {
  const button = () => screen.getByTestId('run-preview') as HTMLButtonElement;
  const failed = (status: number, code: string): Reply => ({ status, body: { type: 't', title: 't', status, code } });
  const show = (locale: Locale) => render(<RunPanel scheduleId={SCHEDULE} defaultDate={DATE} locale={locale} canRun runs={[]} />);

  it.each<[string, Reply]>([['503', failed(503, 'PROVIDER_UNAVAILABLE')], ['422', failed(422, 'INSUFFICIENT_FUNDS')], ['no answer', 'silent']])(
    '%s says the preview did not load, in both languages, and the button is free again',
    async (_name, next) => {
      vi.useFakeTimers();
      for (const locale of ['en', 'he'] as const) {
        previewReply = next;
        show(locale);
        await click('run-preview');
        await act(async () => {
          await vi.advanceTimersByTimeAsync(API_TIMEOUT_MS);
        });
        const said = screen.getByTestId('preview-error');
        expect(said.textContent).toBe(COPY[locale]['allowances.preview.failed']);
        expect(said.getAttribute('role')).toBe('alert');
        expect(button().disabled).toBe(false);
        cleanup();
      }
    },
  );

  it.each([[401, 'UNAUTHENTICATED', 'error.signedOut'], [403, 'FORBIDDEN', 'error.forbidden']] as const)('%i still says why', async (status, code, key) => {
    previewReply = failed(status, code);
    show('en');
    await click('run-preview');
    expect(screen.getByTestId('preview-error').textContent).toBe(COPY.en[key]);
  });

  it('the words make no claim about a payment', () => {
    expect(COPY.en['allowances.preview.failed']).not.toMatch(/paid|pay/i);
    expect(COPY.he['allowances.preview.failed']).not.toMatch(/שולם|שולמו|תשלום|שילם/);
  });
});

describe('a new schedule whose action throws (T-2223, REQ-INS-003, TST-INS-003)', () => {
  const button = () => screen.getByTestId('schedule-submit') as HTMLButtonElement;
  const wait = () =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(WRITE_TIMEOUT_MS);
    });

  it.each(['en', 'he'] as const)('frees the button, says the outcome is not confirmed, and pressing again is the same request (%s)', async (locale: Locale) => {
    vi.useFakeTimers();
    render(<NewSchedule market="IL" today="2026-11-10" locale={locale} />);
    fireEvent.change(screen.getByTestId('schedule-name'), { target: { value: 'Weekly' } });
    fireEvent.change(screen.getByTestId('schedule-amountText'), { target: { value: '150' } });
    await click('schedule-submit');
    expect(button().disabled).toBe(true);
    await wait();
    expect(button().disabled).toBe(false);
    const said = screen.getByTestId('schedule-unknown');
    expect(said.textContent).toBe(COPY[locale]['allowances.form.unknown']);
    expect(said.getAttribute('role')).toBe('alert');
    expect(screen.queryByTestId('schedule-error')).toBeNull();
    await click('schedule-submit');
    await wait();
    expect(keys).toHaveLength(2);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[0]).toBeTruthy();
    expect(state.push).not.toHaveBeenCalled();
  });
});

describe('a new schedule while it is sent and once it is made (T-2223, REQ-INS-003, TST-INS-003)', () => {
  const element = (id: string) => screen.getByTestId(id) as HTMLInputElement;
  const fields = () => ['schedule-name', 'schedule-amountText', 'schedule-cadence'].map((id) => element(id).disabled);
  const fill = () => {
    render(<NewSchedule market="IL" today="2026-11-10" locale="en" />);
    fireEvent.change(screen.getByTestId('schedule-name'), { target: { value: 'Weekly' } });
    fireEvent.change(screen.getByTestId('schedule-amountText'), { target: { value: '150' } });
  };

  it('once made, a second press while the list opens sends nothing', async () => {
    reply = { status: 201, body: { id: SCHEDULE, name: 'Weekly', amount: ils('15000'), cadence: 'weekly', cohort: { kind: 'all', memberCount: 1 } } };
    fill();
    await click('schedule-submit');
    expect(state.push.mock.calls).toEqual([['/allowances']]);
    await click('schedule-submit');
    expect(keys).toHaveLength(1);
    expect(element('schedule-submit').disabled).toBe(true);
    expect(fields()).toEqual([true, true, true]);
  });

  it('the fields are closed while it is sent, and open again with no answer', async () => {
    vi.useFakeTimers();
    fill();
    expect(fields()).toEqual([false, false, false]);
    await click('schedule-submit');
    expect(fields()).toEqual([true, true, true]);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(WRITE_TIMEOUT_MS);
    });
    expect(screen.getByTestId('schedule-unknown')).toBeTruthy();
    expect(fields()).toEqual([false, false, false]);
  });
});

describe('the words of a run that is still paying (T-2223, REQ-INS-004, TST-INS-004)', () => {
  const running = (extra: { pending?: number } = {}): Reply => ({ status: 200, body: { workflowId: `allowance:${SCHEDULE}:${DATE}`, status: 'running', memberCount: 5, total: ils('20000'), failures: 0, ...extra } });
  const cases = (['en', 'he'] as const).flatMap((locale) => [
    [locale, 'with the payments that wait', { pending: 3 }, 'allowances.run.running.pending'],
    [locale, 'with no number', {}, 'allowances.run.running'],
    [locale, 'with no payment waiting', { pending: 0 }, 'allowances.run.running'],
  ] as const);

  const said = (locale: Locale, key: CopyKey) => {
    expect(screen.getByTestId('run-running').textContent).toBe(t(key, locale, { pending: 3 }));
    expect(screen.getByTestId('run-running').getAttribute('role')).toBe('status');
    expect(screen.queryByTestId('run-done')).toBeNull();
  };

  it.each(cases)('from the run button, %s: %s', async (locale, _name, extra, key) => {
    reply = running(extra);
    render(<RunPanel scheduleId={SCHEDULE} defaultDate={DATE} locale={locale} canRun runs={[]} />);
    await click('run-preview');
    await click('run-go');
    said(locale, key);
    expect((screen.getByTestId('run-preview') as HTMLButtonElement).disabled).toBe(false);
  });

  // The list is not loaded again: a running run has no Approve button, so a load would take the words with it.
  it.each(cases)('from the approve button, %s: %s', async (locale, _name, extra, key) => {
    reply = running(extra);
    render(<ApproveButton scheduleId={SCHEDULE} runDate={DATE} asked={ASKED} locale={locale} />);
    await click(`approve-${SCHEDULE}-${DATE}`);
    said(locale, key);
    expect(state.refresh).not.toHaveBeenCalled();
  });

  it('the words say it is still paying and point to the run history, in both languages', () => {
    for (const key of ['allowances.run.running', 'allowances.run.running.pending'] as const) {
      expect(COPY.en[key]).toMatch(/still paying.*run history/);
      expect(COPY.he[key]).toMatch(/עדיין משלמת.*היסטוריית ההרצות/);
    }
  });
});

describe('a one-time schedule that has run (T-2321, REQ-INS-003, TST-INS-003)', () => {
  const once = (nextDate?: string) => ({ ...weekly, name: 'One time', cadence: 'once', ...(nextDate ? { nextDate } : {}) });
  const ran = (over: object = {}) => ({ ...waiting(SCHEDULE), status: 'completed', paid: 1, ...over });
  const parse = (html: string) => new DOMParser().parseFromString(html, 'text/html');
  const schedulePage = async () => parse(renderToStaticMarkup(await SchedulePage({ params: Promise.resolve({ scheduleId: SCHEDULE }) })));
  const listPage = async () => parse(renderToStaticMarkup(await AllowancesPage()));
  const has = (doc: Document, id: string) => doc.querySelector(`[data-testid="${id}"]`) !== null;

  it.each([
    ['paid', [ran()]],
    ['paid some', [ran({ status: 'failed', paid: 1, failed: 1 })]],
    ['is still paying', [ran({ status: 'running', paid: 0 })]],
    ['has a payment at the bank', [ran({ status: 'running', paid: 0, pending: 1 })]],
    ['is older than the history the API gives', []],
  ])('whose run %s: its page offers no date, no preview and no run, says why, and still stops it; the list says so too', async (_name, runs) => {
    lists = { schedules: [once()], runs };
    const page = await schedulePage();
    expect([has(page, 'run-date'), has(page, 'run-preview'), has(page, 'run-go')]).toEqual([false, false, false]);
    expect(page.querySelector('[data-testid="run-once"]')?.textContent).toBe(COPY.en['allowances.run.once']);
    expect(has(page, 'schedule-stop')).toBe(true);
    const list = await listPage();
    expect(list.querySelector(`[data-testid="schedule-${SCHEDULE}"] a`)?.textContent).toBe(COPY.en['allowances.open.once']);
  });

  it.each([
    ['has no run', once('2026-11-21'), []],
    ['has a run that paid nobody', once(), [ran({ status: 'failed', paid: 0, failed: 1 })]],
    ['waits for a second approver', once(), [waiting(SCHEDULE)]],
    ['is weekly and has paid', weekly, [ran()]],
  ])('one that %s is offered as before', async (_name, schedule, runs) => {
    lists = { schedules: [schedule], runs };
    const page = await schedulePage();
    expect([has(page, 'run-date'), has(page, 'run-preview'), has(page, 'run-once')]).toEqual([true, true, false]);
    expect((await listPage()).querySelector(`[data-testid="schedule-${SCHEDULE}"] a`)?.textContent).toBe(COPY.en['allowances.open']);
  });

  it('another date of it that waits for a second approver is not offered for approval, and says why', async () => {
    const other = { ...waiting(SCHEDULE), workflowId: `allowance:${SCHEDULE}:2026-11-22`, runDate: '2026-11-22' };
    lists = { schedules: [once()], runs: [other, ran()] };
    const doc = await listPage();
    expect(has(doc, `approve-${SCHEDULE}-2026-11-22`)).toBe(false);
    expect(doc.querySelector(`[data-testid="run-${SCHEDULE}-2026-11-22"] [data-testid="run-once"]`)?.textContent).toBe(COPY.en['allowances.run.once.waiting']);
  });

  it('the outcome of the run just made stays on the page when the page learns that it has run', async () => {
    reply = { status: 200, body: { workflowId: preview.workflowId, status: 'completed', memberCount: 1, total: ils('20000'), failures: 0 } };
    const props = { scheduleId: SCHEDULE, defaultDate: DATE, locale: 'en' as const, canRun: true };
    const view = render(<RunPanel {...props} runs={[]} />);
    await click('run-preview');
    await click('run-go');
    view.rerender(<RunPanel {...props} runs={[ran() as never]} spent />);
    expect(screen.getByTestId('run-done')).toBeTruthy();
    expect([screen.queryByTestId('run-date'), screen.queryByTestId('run-preview'), screen.queryByTestId('run-go')]).toEqual([null, null, null]);
  });

  it('a refused second date is not said to be paid or unpaid, and points to the run history', async () => {
    reply = { status: 409, body: { type: 't', title: 't', status: 409, code: 'IDEMPOTENCY_CONFLICT', reason: 'schedule_already_ran' } };
    render(<RunPanel scheduleId={SCHEDULE} defaultDate={DATE} locale="en" canRun runs={[]} />);
    await click('run-preview');
    await click('run-go');
    expect(screen.getByTestId('run-unknown').textContent).toBe(COPY.en['allowances.run.unknown']);
  });

  it('the words say that it runs one time and that a new schedule pays again, in both languages', () => {
    expect(COPY.en['allowances.run.once']).toMatch(/one time.*new schedule/);
    expect(COPY.he['allowances.run.once']).toMatch(/פעם אחת.*תוכנית חדשה/);
  });
});

describe('the second-approver note and the waiting line (T-2331, REQ-INS-004)', () => {
  const m = (minor: string, currency: 'ILS' | 'USD') => ({ minor, currency });
  const answer = (status: string, total: ReturnType<typeof m>, above: ReturnType<typeof m>, needs: boolean) => ({ ...preview, status, total, rows: [{ memberName: 'Student', amount: total }], needsSecondApproval: needs, secondApprovalAbove: above });
  const words = { en: { ILS: '₪5,000.00', USD: '$1,250.00' }, he: { ILS: '5,000.00', USD: '1,250.00' } };
  const cases = (['en', 'he'] as const).flatMap((locale) => ([['ILS', '500000', '500001'], ['USD', '125000', '125001']] as const).map((c) => [locale, ...c] as const));

  it.each(cases)('%s, %s: over the value the note and the waiting line name it; at it there is no note', async (locale, currency, at, over) => {
    const above = m(at, currency);
    previewReply = { status: 200, body: answer('preview', m(over, currency), above, true) };
    reply = { status: 200, body: answer('awaiting_second_approval', m(over, currency), above, true) };
    render(<RunPanel scheduleId={SCHEDULE} defaultDate={DATE} locale={locale} canRun runs={[]} />);
    await click('run-preview');
    expect(screen.getByTestId('preview-approver').textContent).toBe(t('allowances.preview.approver', locale, { above: fmt(above, locale) }));
    expect(screen.getByTestId('preview-approver').textContent).toContain(words[locale][currency]);
    await click('run-go');
    expect(screen.getByTestId('run-waiting').textContent).toBe(t('allowances.run.waiting', locale, { above: fmt(above, locale) }));
    expect(screen.getByTestId('run-waiting').textContent).toContain(words[locale][currency]);
    cleanup();
    previewReply = { status: 200, body: answer('preview', above, above, false) };
    render(<RunPanel scheduleId={SCHEDULE} defaultDate={DATE} locale={locale} canRun runs={[]} />);
    await click('run-preview');
    expect(screen.getByTestId('preview-total')).toBeTruthy();
    expect(screen.queryByTestId('preview-approver')).toBeNull();
  });

  it('the answer decides, whatever the total is', async () => {
    const show = async (body: unknown) => {
      cleanup();
      previewReply = { status: 200, body };
      render(<RunPanel scheduleId={SCHEDULE} defaultDate={DATE} locale="en" canRun runs={[]} />);
      await click('run-preview');
      return screen.queryByTestId('preview-approver')?.textContent;
    };
    expect(await show(answer('preview', m('100', 'USD'), m('50', 'USD'), true))).toContain('Over $0.50: ');
    expect(await show(answer('preview', m('9000000', 'ILS'), m('9000000', 'ILS'), false))).toBeUndefined();
  });

  it('a waiting run with no amount in its answer still says that it waits', async () => {
    reply = { status: 200, body: { ...preview, status: 'awaiting_second_approval' } };
    render(<ApproveButton scheduleId={SCHEDULE} runDate={DATE} asked={ASKED} locale="en" />);
    await click(`approve-${SCHEDULE}-${DATE}`);
    expect(screen.getByTestId('run-waiting').textContent).toBe(COPY.en['allowances.status.awaiting_second_approval']);
  });
});

describe('a run is asked for with the numbers on the screen (T-2332, TST-INS-003)', () => {
  const now = { memberCount: 3, total: ils('60000') };
  const changed: Reply = { status: 409, body: { type: 't', title: 't', status: 409, code: 'IDEMPOTENCY_CONFLICT', reason: 'run_changed', current: now } };
  const body = (expected: unknown) => ({ scheduleId: SCHEDULE, date: DATE, dryRun: false, expected });

  it.each(['en', 'he'] as const)('Run sends the preview\'s numbers; when they changed the new ones are shown, nothing is sent again, and only a new preview offers Run, with those (%s)', async (locale: Locale) => {
    reply = changed;
    render(<RunPanel scheduleId={SCHEDULE} defaultDate={DATE} locale={locale} canRun runs={[]} />);
    await click('run-preview');
    await click('run-go');
    expect(bodies).toEqual([body({ memberCount: 1, total: ils('20000') })]);
    const said = screen.getByTestId('run-changed');
    expect(said.textContent).toBe(t('allowances.run.changed', locale, { count: 3, total: fmt(now.total, locale) }));
    expect(said.getAttribute('role')).toBe('alert');
    // The old numbers are gone, and so is the button; the page is not loaded again under the words.
    for (const id of ['preview-stats', 'preview-total', 'run-go', 'run-unknown']) expect(screen.queryByTestId(id)).toBeNull();
    expect(state.refresh).not.toHaveBeenCalled();
    expect(bodies).toHaveLength(1);

    previewReply = { status: 200, body: { ...preview, ...now, rows: ['a', 'b', 'c'].map((memberName) => ({ memberName, amount: ils('20000') })) } };
    reply = { status: 200, body: { ...preview, ...now, status: 'completed', failures: 0 } };
    await click('run-preview');
    expect(screen.queryByTestId('run-changed')).toBeNull();
    await click('run-go');
    expect(bodies.slice(1)).toEqual([body(now)]);
    expect(new Set(keys).size).toBe(2);
    expect(screen.getByTestId('run-done')).toBeTruthy();
  });

  it.each(['en', 'he'] as const)('Approve sends the numbers of the waiting row on the list; when they changed it says so and cannot be pressed again (%s)', async (locale: Locale) => {
    reply = changed;
    lists.runs = [{ ...waiting(SCHEDULE), memberCount: 7, total: ils('700007') }];
    state.language = locale;
    render(await AllowancesPage());
    await click(`approve-${SCHEDULE}-${DATE}`);
    expect(bodies).toEqual([body({ memberCount: 7, total: ils('700007') })]);
    expect(screen.getByTestId('run-changed').textContent).toBe(t('allowances.run.changed.waiting', locale, { count: 3, total: fmt(now.total, locale) }));
    expect((screen.getByTestId(`approve-${SCHEDULE}-${DATE}`) as HTMLButtonElement).disabled).toBe(true);
    await click(`approve-${SCHEDULE}-${DATE}`);
    expect(bodies).toHaveLength(1);
  });
});
