// @vitest-environment jsdom
// TST-INS-029 (T-2307): "Send money to this account" on the member page, and its server actions. The passkey is a stub; the actions run
// against a stub of `fetch`, so the calls, their keys and their roles are the ones the API would get.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../app/step-up-flow.ts', () => ({ passkeyStepUp: vi.fn() }));
const refresh = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh }),
  redirect: () => {
    throw new Error('redirected');
  },
}));
const page = vi.hoisted(() => ({ role: 'finance', market: 'US', locale: 'en', signedIn: true, features: {} as Record<string, boolean>, member: {} as object, landing: (): string => '' }));
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: () => ({ value: 'su-token' }) }),
  headers: async () => new Headers({ 'accept-language': page.locale, 'x-zuz-console-landing': page.landing(), 'x-zuz-console-access': 'a' }),
}));
vi.mock('./config.ts', () => ({ getConfig: () => ({ CONSOLE_API_URL: 'http://api.example/v1' }) }));

import { createFundSchedule, readFundRun, runFundSchedule } from '../app/roster/[memberId]/actions.ts';
import { FundMember } from '../app/roster/[memberId]/FundMember.tsx';
import StudentPage from '../app/roster/[memberId]/page.tsx';
import { passkeyStepUp } from '../app/step-up-flow.ts';
import { fmt, type ScheduleRequest } from './allowances.ts';
import { COPY, t, type CopyKey, type Locale } from './i18n.ts';
import { encodeLanding } from './session.ts';

page.landing = () =>
  encodeLanding(page.signedIn ? { kind: 'dashboard', institution: { id: 'i1', name: 'Hillel', market: page.market as 'US' | 'IL' }, role: page.role as 'finance', paymentReference: 'ref' } : { kind: 'signed_out' });

const stepUp = vi.mocked(passkeyStepUp);
interface Call { op: string; key: string | null; stepUp: string | null; body: unknown }
let calls: Call[];
/** What the API answers next, by operation; a number is an error of that status, `lost` no answer, `changed` a run whose numbers changed. */
let replies: Record<string, (unknown | number | 'lost')[]>;
const usd = (minor: string) => ({ minor, currency: 'USD' });
const SCHEDULE = { id: 's1', name: 'n', amount: usd('5000'), cadence: 'once', cohort: { kind: 'listed', memberCount: 1 }, rail: 'per_diem', nextDate: '2026-12-30' };
const RUN = { workflowId: 'w', status: 'completed', memberCount: 1, total: usd('5000'), rail: 'per_diem' };
const SUMMARY = { workflowId: 'w', scheduleId: 's1', scheduleName: 'n', runDate: '2026-12-30', status: 'completed', memberCount: 1, total: usd('5000'), paidTotal: usd('5000'), paid: 1, failed: 0, pending: 0, approvedBy: [], requestedByMe: true };
const ANSWERS: Record<string, unknown> = {
  'POST /institutions/i1/allowance-schedules': SCHEDULE,
  'POST /institutions/i1/allowance-runs': RUN,
  'GET /institutions/i1/allowance-runs': { items: [] },
};
const MAKE = 'POST /institutions/i1/allowance-schedules';
const PAY = 'POST /institutions/i1/allowance-runs';
const LOOK = 'GET /institutions/i1/allowance-runs';
const money = () => calls.filter((c) => c.op === MAKE || c.op === PAY || c.op === LOOK);

beforeEach(() => {
  calls = [];
  replies = {};
  refresh.mockReset();
  stepUp.mockReset();
  stepUp.mockResolvedValue(true);
  Object.assign(page, { role: 'finance', market: 'US', locale: 'en', signedIn: true, features: { 'wallet.perDiem': true, 'institutions.perDiemFunding': true }, member: { id: 'm1', name: 'Noa', status: 'verified', card: 'none', balances: [], perDiem: { account: 'open', card: 'issued' } } });
  let n = 0;
  vi.stubGlobal('crypto', { randomUUID: () => `key-000${++n}` });
  vi.stubGlobal('fetch', async (url: unknown, init?: RequestInit) => {
    const h = new Headers(init?.headers);
    const op = `${init?.method} ${String(url).replace('http://api.example/v1', '')}`;
    calls.push({ op, key: h.get('idempotency-key'), stepUp: h.get('x-step-up'), body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (replies[op]?.[0] === 'changed') {
      replies[op].shift();
      return new Response(JSON.stringify({ type: 'about:blank', title: 't', status: 409, code: 'IDEMPOTENCY_CONFLICT', reason: 'run_changed', current: { memberCount: 0, total: usd('0') } }), { status: 409 });
    }
    const next = replies[op]?.length ? replies[op].shift() : (ANSWERS[op] ?? (op.endsWith('/me/capabilities') ? { features: page.features } : { member: page.member, allowances: [], fees: [] }));
    if (next === 'lost') throw new TypeError('fetch failed');
    const status = typeof next === 'number' ? next : 200;
    const body = typeof next === 'number' ? { type: 'about:blank', title: 't', status, code: 'IDEMPOTENCY_CONFLICT' } : next;
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  });
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

const card = () => screen.queryByTestId('fund-member');
const field = () => screen.getByTestId('fund-amount') as HTMLInputElement;
const button = () => screen.getByTestId('fund-send') as HTMLButtonElement;
const line = () => screen.queryByTestId('fund-line');
const type = (value: string) => act(async () => void fireEvent.change(field(), { target: { value } }));
const press = () => act(async () => void fireEvent.click(button()));
const show = (locale: Locale = 'en') => render(<FundMember locale={locale} institutionId="i1" memberId="m1" memberName="Noa" />);
const open = async () => render(await StudentPage({ params: Promise.resolve({ memberId: 'm1' }) }));

describe('where the card shows (T-2307)', () => {
  it.each(['en', 'he'] as const)('finance sees it on an open account, with where the money comes from and no amount (%s)', async (locale) => {
    page.locale = locale;
    await open();
    expect(card()?.textContent).toContain(COPY[locale]['fundMember.title']);
    expect(card()?.textContent).toContain(COPY[locale]['fundMember.from']);
    expect(card()?.textContent).toContain(COPY[locale]['fundMember.amount']);
    expect(field().value).toBe('');
    expect(button().disabled).toBe(true);
  });

  it.each([
    ['an admin', { role: 'admin' }],
    ['other staff', { role: 'staff' }],
    ['the funding flags off', { features: { 'wallet.perDiem': true } }],
    ['the per-diem flag off', { features: { 'institutions.perDiemFunding': true } }],
    ['an account that is not open', { member: { id: 'm1', name: 'Noa', status: 'verified', card: 'none', balances: [], perDiem: { account: 'opening', card: 'none' } } }],
    ['no per-diem field', { member: { id: 'm1', name: 'Noa', status: 'active', card: 'none', balances: [] } }],
    ['an institution that pays in shekels', { market: 'IL' }],
  ])('not for %s', async (_who, change) => {
    Object.assign(page, change);
    await open();
    expect(screen.getByTestId('student-name')).toBeTruthy();
    expect(card()).toBeNull();
  });
});

describe('a payment from the card (T-2307)', () => {
  it('one passkey, then the schedule and its run, each with its own key and the step-up; then the button is off until an amount is typed', async () => {
    show();
    await type('50');
    expect(button().textContent).toBe(t('fundMember.send', 'en', { amount: '$50.00' }));
    await press();
    expect(stepUp).toHaveBeenCalledTimes(1);
    expect(calls).toEqual([
      { op: MAKE, key: 'key-0001', stepUp: 'su-token', body: { name: 'Payment to Noa', amount: usd('5000'), cadence: 'once', cohort: { kind: 'listed', memberIds: ['m1'] } } },
      { op: PAY, key: 'key-0002', stepUp: 'su-token', body: { scheduleId: 's1', date: '2026-12-30', dryRun: false, expected: { memberCount: 1, total: usd('5000') } } },
    ]);
    expect(line()?.textContent).toBe(t('fundMember.paid', 'en', { amount: '$50.00' }));
    expect(line()?.getAttribute('role')).toBe('status');
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(field().value).toBe('');
    expect(button().disabled).toBe(true);
    await type('50');
    expect(button().disabled).toBe(false);
    expect(line()).toBeNull();
  });

  it('two clicks at once are one payment', async () => {
    show();
    await type('50');
    await act(async () => {
      button().click();
      button().click();
    });
    expect(calls.map((c) => c.op)).toEqual([MAKE, PAY]);
  });

  it('no answer to the run: it is read, said as not confirmed, the amount is closed, and the button sends the same request', async () => {
    replies[PAY] = ['lost', 409];
    show();
    await type('50');
    await press();
    expect(line()?.textContent).toBe(COPY.en['fundMember.unknown']);
    expect(line()?.getAttribute('role')).toBe('alert');
    expect(field().disabled).toBe(true);
    expect(field().value).toBe('50');
    expect(button().textContent).toBe(COPY.en['fundMember.check']);
    expect(refresh).not.toHaveBeenCalled();
    await press();
    expect(line()?.textContent).toBe(COPY.en['fundMember.unknown']);
    replies[LOOK] = [{ items: [{ ...SUMMARY, scheduleId: 'other' }, SUMMARY] }];
    await press();
    expect(line()?.textContent).toBe(t('fundMember.paid', 'en', { amount: '$50.00' }));
    expect(field().disabled).toBe(false);
    expect(calls.filter((c) => c.op === MAKE)).toHaveLength(1);
    expect(calls.filter((c) => c.op === PAY).map((c) => c.key)).toEqual(['key-0002', 'key-0002']);
  });

  it('no answer to the schedule: nothing was sent, and the button repeats it', async () => {
    replies[MAKE] = [503];
    show();
    await type('50');
    await press();
    expect(line()?.textContent).toBe(COPY.en['fundMember.unmade']);
    expect(field().disabled).toBe(true);
    await press();
    expect(calls.map((c) => [c.op, c.key])).toEqual([[MAKE, 'key-0001'], [MAKE, 'key-0001'], [PAY, 'key-0002']]);
  });

  it.each(['en', 'he'] as const)('each outcome has its words (%s)', async (locale) => {
    const said = async (reply: Record<string, unknown>, key: CopyKey, link = false) => {
      cleanup();
      replies[PAY] = [reply];
      show(locale);
      await type('50');
      await press();
      expect(line()?.textContent).toBe(t(key, locale, { amount: fmt({ minor: '5000', currency: 'USD' }, locale) }));
      expect(screen.queryByTestId('fund-allowances')?.getAttribute('href') ?? undefined).toBe(link ? '/allowances' : undefined);
    };
    await said(RUN, 'fundMember.paid');
    await said({ ...RUN, status: 'running', pending: 1, total: usd('0') }, 'fundMember.onItsWay');
    await said({ ...RUN, status: 'failed', failures: 1, total: usd('0') }, 'fundMember.refused');
    await said({ ...RUN, status: 'awaiting_second_approval' }, 'fundMember.waiting', true);
  });

  it.each(['en', 'he'] as const)('a beneficiary the run would not pay now: it says nothing was paid, the amount stays open, and nothing is sent again (%s, T-2332)', async (locale) => {
    replies[PAY] = ['changed'];
    show(locale);
    await type('50');
    await press();
    expect(line()?.textContent).toBe(COPY[locale]['fundMember.notPayable']);
    expect(field().disabled).toBe(false);
    expect(calls.map((c) => c.op)).toEqual([MAKE, PAY]);
  });

  it('a cancelled passkey keeps the amount and sends nothing; an amount over the limit says so', async () => {
    show();
    stepUp.mockResolvedValueOnce(false);
    await type('50');
    await press();
    expect(line()?.textContent).toBe(COPY.en['allowances.stepUp.cancelled']);
    expect(field().value).toBe('50');
    await type('10000.01');
    await press();
    expect(line()?.textContent).toBe(COPY.en['fundMember.overMax']);
    expect(calls).toEqual([]);
  });
});

describe('a payment outlives the page (T-2384)', () => {
  const again = () => {
    cleanup();
    show();
  };

  it('no answer to the run: the card mounted again has the same payment, closed, and there is one schedule and one run key in all', async () => {
    replies[PAY] = ['lost'];
    show();
    await type('50');
    await press();
    await act(async () => again());
    await type('50');
    await press();
    expect(calls.filter((c) => c.op === MAKE).map((c) => c.key)).toEqual(['key-0001']);
    expect(calls.filter((c) => c.op === PAY).map((c) => c.key)).toEqual(['key-0002', 'key-0002']);
    expect(line()?.textContent).toBe(t('fundMember.paid', 'en', { amount: '$50.00' }));
  });

  it('the card opens with the amount closed, the button to check, and the way to the run history', async () => {
    replies[PAY] = ['lost'];
    show();
    await type('50');
    await press();
    await act(async () => again());
    expect(field().value).toBe('50.00');
    expect(field().disabled).toBe(true);
    expect(button().disabled).toBe(false);
    expect(button().textContent).toBe(COPY.en['fundMember.check']);
    expect(line()?.textContent).toBe(COPY.en['fundMember.unknown']);
    expect(screen.getByTestId('fund-allowances').getAttribute('href')).toBe('/allowances');
  });

  it('no answer to the schedule: mounted again it is the same request, under one schedule key and one run key', async () => {
    replies[MAKE] = [503];
    show();
    await type('50');
    await press();
    await act(async () => again());
    await type('50');
    await press();
    expect(calls.map((c) => [c.op, c.key])).toEqual([[MAKE, 'key-0001'], [MAKE, 'key-0001'], [PAY, 'key-0002']]);
    expect(calls[1]!.body).toEqual(calls[0]!.body);
  });

  it('the request is built again in the language of the payment, whatever the page is read in', async () => {
    replies[MAKE] = [503];
    show('he');
    await type('50');
    await press();
    await act(async () => again());
    await press();
    expect(calls[1]!.body).toEqual(calls[0]!.body);
    expect((calls[1]!.body as ScheduleRequest).name).toBe(t('fundMember.schedule', 'he', { name: 'Noa' }));
  });

  it('the amount and the button are off before the record is read', () => {
    const host = document.createElement('div');
    host.innerHTML = renderToString(<FundMember locale="en" institutionId="i1" memberId="m1" memberName="Noa" />);
    expect(host.querySelector('input')!.disabled).toBe(true);
    expect(host.querySelector('button')!.disabled).toBe(true);
  });

  it.each(['en', 'he'] as const)('a record that cannot be read closes the card and sends the person to the run history (%s)', async (locale) => {
    localStorage.setItem('zuz.fund-member:i1:m1', '{');
    await act(async () => void show(locale));
    expect(line()?.textContent).toBe(COPY[locale]['fundMember.unreadable']);
    expect(line()?.getAttribute('role')).toBe('alert');
    expect(field().disabled).toBe(true);
    expect(button().disabled).toBe(true);
    expect(screen.getByTestId('fund-allowances').getAttribute('href')).toBe('/allowances');
    expect(localStorage.getItem('zuz.fund-member:i1:m1')).toBe('{');
  });

  it('the member page keeps the payment under its institution and member', async () => {
    replies[PAY] = ['lost'];
    await act(async () => void (await open()));
    await type('50');
    await press();
    expect(Object.keys(localStorage)).toEqual(['zuz.fund-member:i1:m1']);
  });
});

describe('the server actions (T-2307)', () => {
  const body: ScheduleRequest = { name: 'n', amount: { minor: '5000', currency: 'USD' }, cadence: 'once', cohort: { kind: 'listed', memberIds: ['m1'] } };
  const EXPECTED = { memberCount: 1, total: { minor: '5000', currency: 'USD' as const } };
  const all = () => [createFundSchedule(body, 'key-0001'), runFundSchedule('s1', '2026-12-30', 'key-0002', EXPECTED), readFundRun('s1')];

  it.each(['admin', 'staff'])('%s is refused with no request', async (role) => {
    page.role = role;
    expect(await Promise.all(all())).toEqual(Array(3).fill({ ok: false, code: 'FORBIDDEN' }));
    expect(calls).toEqual([]);
  });

  it('signed out is refused with no request', async () => {
    page.signedIn = false;
    expect(await Promise.all(all())).toEqual(Array(3).fill({ ok: false, code: 'UNAUTHENTICATED' }));
    expect(calls).toEqual([]);
  });

  it('the run it reads is the schedule\'s own; a preview is not a run', async () => {
    replies[LOOK] = [{ items: [{ ...SUMMARY, status: 'preview' }, { ...SUMMARY, scheduleId: 'other' }] }, { items: [SUMMARY] }];
    expect(await readFundRun('s1')).toEqual({ ok: true, value: undefined });
    expect(await readFundRun('s1')).toEqual({ ok: true, value: SUMMARY });
    expect(money()).toHaveLength(2);
  });
});
