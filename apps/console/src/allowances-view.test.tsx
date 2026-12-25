// @vitest-environment jsdom
// TST-INS-003 and TST-INS-004 at the screen (T-2211): the keyboard stays with the stop question and returns to the button that asked;
// a run whose answer never comes leaves the page usable and says so; a waiting run of a stopped schedule is not offered for approval.
// The buttons are driven with the real server actions over a stubbed `fetch`.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ landing: '', refresh: vi.fn(), push: vi.fn() }));
vi.mock('next/headers', () => ({
  headers: async () => ({ get: (n: string) => (n === 'x-zuz-console-landing' ? state.landing : n === 'x-zuz-console-access' ? 'access-tok' : null) }),
  cookies: async () => ({ get: () => undefined }),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: state.push, refresh: state.refresh }),
  redirect: (to: string) => {
    throw new Error(`redirect ${to}`);
  },
}));
vi.mock('../app/step-up-flow.ts', () => ({ passkeyStepUp: vi.fn(async () => true) }));

import AllowancesPage from '../app/allowances/page.tsx';
import { ApproveButton, RunPanel } from '../app/allowances/RunPanel.tsx';
import { StopSchedule } from '../app/allowances/StopSchedule.tsx';
import { API_TIMEOUT_MS } from './api.ts';
import { COPY, type Locale } from './i18n.ts';
import { encodeLanding } from './session.ts';

const SCHEDULE = '0190a0a0-0000-7000-8000-0000000000c1';
const STOPPED = '0190a0a0-0000-7000-8000-0000000000c2';
const DATE = '2026-11-20';
const ils = (minor: string) => ({ minor, currency: 'ILS' as const });
const preview = { workflowId: `allowance:${SCHEDULE}:${DATE}`, status: 'preview', memberCount: 1, total: ils('20000'), rows: [{ memberName: 'Student', amount: ils('20000') }] };
const waiting = (scheduleId: string) => ({ workflowId: `allowance:${scheduleId}:${DATE}`, scheduleId, scheduleName: 'Weekly', runDate: DATE, status: 'awaiting_second_approval', memberCount: 1, total: ils('600000'), paidTotal: ils('0'), paid: 0, failed: 0, pending: 0, approvedBy: [], requestedByMe: false });

/** What a `fetch` answers for a call that is not a preview: a reply, or nothing at all. */
type Reply = { status: number; body: unknown } | 'silent';
let reply: Reply = 'silent';
let previewReply: Reply = { status: 200, body: preview };
const click = (id: string) =>
  act(async () => {
    fireEvent.click(screen.getByTestId(id));
  });

beforeEach(() => {
  reply = 'silent';
  previewReply = { status: 200, body: preview };
  state.refresh.mockReset();
  state.push.mockReset();
  state.landing = encodeLanding({ kind: 'dashboard', institution: { id: 'i1', name: 'Yeshiva', market: 'IL' }, role: 'finance', paymentReference: 'ZUZ-7M4QX2HD' });
  vi.stubEnv('CONSOLE_ENVIRONMENT', 'local');
  vi.stubEnv('CONSOLE_API_URL', 'http://api.example/v1');
  vi.stubGlobal('fetch', (url: unknown, init?: RequestInit) => {
    const json = (status: number, body: unknown) => Promise.resolve(new Response(JSON.stringify(body), { status }));
    const answer = (r: Reply) => (r === 'silent' ? new Promise<Response>(() => {}) : json(r.status, r.body));
    if (String(init?.body).includes('"dryRun":true')) return answer(previewReply);
    if (init?.method === 'GET' && String(url).endsWith('/allowance-schedules')) return json(200, { items: [{ id: SCHEDULE, name: 'Weekly', amount: ils('15000'), cadence: 'weekly', cohort: { kind: 'all', memberCount: 1 } }] });
    if (init?.method === 'GET') return json(200, { items: [waiting(SCHEDULE), waiting(STOPPED)] });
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
    render(<ApproveButton scheduleId={SCHEDULE} runDate={DATE} locale="en" />);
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
