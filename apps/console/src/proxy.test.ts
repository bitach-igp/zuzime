// T-2210 (TST-AUTH-008, TST-INS-020; REQ-AUTH-008, REQ-INS-020): a button pressed after the sign-in has ended is answered on the
// page, in words. The proxy lets a server action's own post through signed out and always sets the landing header itself; every
// action then answers without a call to the API; a page opened signed out goes to the sign-in.
// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createElement, type ReactElement } from 'react';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => {
  // The proxy reads its configuration when it is imported.
  process.env['CONSOLE_ENVIRONMENT'] = 'staging';
  process.env['CONSOLE_API_URL'] = 'https://api.example/v1';
  return { jar: new Map<string, string>(), headers: {} as Record<string, string>, refresh: vi.fn(), push: vi.fn() };
});
vi.mock('./passkey.ts', () => ({ stepUpAssert: async () => ({}) }));
vi.mock('next/headers', () => ({
  headers: async () => new Headers(state.headers),
  cookies: async () => ({
    get: (n: string) => (state.jar.has(n) ? { name: n, value: state.jar.get(n)! } : undefined),
    set: (name: string, value: string) => void state.jar.set(name, value),
  }),
}));
vi.mock('next/navigation', () => ({
  redirect: (to: string) => {
    throw new Error(`redirect:${to}`);
  },
  useRouter: () => ({ refresh: state.refresh, push: state.push }),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

import { StatementDownloads } from '../app/account/Statement.tsx';
import { NewSchedule } from '../app/allowances/Allowances.tsx';
import { ApproveButton, RunPanel } from '../app/allowances/RunPanel.tsx';
import { StopSchedule } from '../app/allowances/StopSchedule.tsx';
import { BillMembers } from '../app/collections/Bill.tsx';
import { ExportButtons } from '../app/collections/Export.tsx';
import { NewPull } from '../app/deposits/Deposits.tsx';
import { Decide, NewPayout } from '../app/payouts/Payouts.tsx';
import { FunderLink } from '../app/roster/[memberId]/FunderLink.tsx';
import { PerDiem } from '../app/roster/[memberId]/PerDiem.tsx';
import { LinkSso } from '../app/team/LinkSso.tsx';
import { Approve, Invite } from '../app/team/Team.tsx';
import proxy from '../proxy.ts';
import { COPY } from './i18n.ts';
import { ACCESS_HEADER, encodeLanding, LANDING_HEADER } from './session.ts';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../app');
const ORIGIN = 'http://console.example';
const ENDED = COPY.en['error.signedOut'];
const institution = { id: '0190a0a0-0000-7000-8000-0000000000f1', name: 'Institution', market: 'IL' };
const mine = { institution, role: 'finance', paymentReference: 'ZUZ-7M4QX2HD' };

/** Every request that reached the API, and what it answers: by default the session is over. */
const calls: string[] = [];
/** The idempotency keys the API was sent. */
const keys: string[] = [];
let reply: (url: string) => { status: number; body: unknown };
const over = () => ({ status: 401, body: { code: 'UNAUTHENTICATED' } });
beforeEach(() => {
  calls.length = 0;
  keys.length = 0;
  reply = over;
  state.jar = new Map();
  state.headers = {};
  state.refresh.mockReset();
  state.push.mockReset();
  vi.stubGlobal('fetch', (async (url: unknown, init?: RequestInit) => {
    calls.push(`${init?.method} ${String(url)}`);
    const key = new Headers(init?.headers).get('idempotency-key');
    if (key) keys.push(key);
    const a = reply(String(url));
    return new Response(JSON.stringify(a.body), { status: a.status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const ENDED_COOKIES = { zuz_console_access: 'dead', zuz_console_refresh: 'dead', zuz_console_device: 'd' };
const ACTION = { method: 'POST', headers: { 'next-action': 'abc' } };
function request(url: string, cookies: Record<string, string> = {}, init: { method?: string; headers?: Record<string, string> } = {}) {
  const cookie = Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; ');
  return new NextRequest(`${ORIGIN}${url}`, { method: init.method ?? 'GET', headers: { ...init.headers, ...(cookie ? { cookie } : {}) } });
}
/** The request headers as the proxy hands them on. */
const handedOn = (res: Response): Record<string, string> =>
  Object.fromEntries([...res.headers].filter(([k]) => k.startsWith('x-middleware-request-')).map(([k, v]) => [k.slice('x-middleware-request-'.length), v]));
const passedOn = (res: Response) => res.headers.get('x-middleware-next') === '1';
const landingOf = (res: Response) => JSON.parse(decodeURIComponent(handedOn(res)[LANDING_HEADER]!)) as { kind: string };
/** A landing and a token a client wrote on its own request. */
const FORGED = { [LANDING_HEADER]: encodeLanding({ kind: 'dashboard', ...mine } as never), [ACCESS_HEADER]: 'forged' };

const PAGES = ['/', '/account', '/allowances', '/appearance', '/apply', '/cohorts', '/collections', '/deposits', '/payouts/new', '/roster/m1', '/staff-invite', '/team', '/us-banking', '/webhooks'];

describe('the proxy and an ended sign-in (T-2210, TST-AUTH-008)', () => {
  it.each(PAGES)('%s: a server action post goes on as signed out, and writes no cookie', async (page) => {
    for (const cookies of [{}, ENDED_COOKIES]) {
      const res = await proxy(request(page, cookies, { method: 'POST', headers: { ...ACTION.headers, ...FORGED } }));
      expect(passedOn(res)).toBe(true);
      expect(landingOf(res)).toEqual({ kind: 'signed_out' });
      expect(handedOn(res)[ACCESS_HEADER]).toBeUndefined();
      // A cookie write on an action's answer makes the browser load the page again, which would take the words away.
      expect(res.headers.getSetCookie()).toEqual([]);
      expect(res.headers.get('cache-control')).toBe('no-store');
    }
  });

  it.each(PAGES)('%s: a page, and a post that is not an action, go to the sign-in', async (page) => {
    for (const init of [{}, { headers: ACTION.headers }, { method: 'POST' }, { method: 'POST', headers: FORGED }]) {
      const res = await proxy(request(page, ENDED_COOKIES, init));
      expect([res.status, res.headers.get('location')]).toEqual([303, `${ORIGIN}/sign-in`]);
      // The ended pair goes.
      expect(res.headers.getSetCookie().filter((c) => /^zuz_console_(access|refresh)=;/.test(c))).toHaveLength(2);
    }
  });

  it('signed in, the landing a client sent is dropped for the one the proxy resolved', async () => {
    reply = () => ({ status: 200, body: mine });
    const written = { [LANDING_HEADER]: encodeLanding({ kind: 'no_access' }), [ACCESS_HEADER]: 'forged' };
    for (const init of [{ headers: written }, { method: 'POST', headers: { ...ACTION.headers, ...written } }]) {
      const res = await proxy(request('/team', { zuz_console_access: 'at' }, init));
      expect(landingOf(res)).toEqual({ kind: 'dashboard', ...mine });
      expect(handedOn(res)[ACCESS_HEADER]).toBe('at');
    }
  });

  it('signed in, an action post still carries a rotated pair', async () => {
    reply = (url) =>
      url.endsWith('/auth/token/refresh')
        ? { status: 200, body: { accessToken: 'at2', refreshToken: 'rt2', accessExpiresAt: '2099-01-01T00:00:00Z' } }
        : { status: 200, body: mine };
    const res = await proxy(request('/team', { zuz_console_refresh: 'rt', zuz_console_device: 'd' }, ACTION));
    expect(res.headers.getSetCookie().some((c) => c.startsWith('zuz_console_access=at2;'))).toBe(true);
  });

  it('the return from an institution sign-in reads no session, writes none and takes no header from the client', async () => {
    for (const init of [{ headers: FORGED }, { method: 'POST', headers: { ...ACTION.headers, ...FORGED } }]) {
      const res = await proxy(request('/sso/return', ENDED_COOKIES, init));
      expect(passedOn(res)).toBe(true);
      expect([handedOn(res)[LANDING_HEADER], handedOn(res)[ACCESS_HEADER]]).toEqual([undefined, undefined]);
      expect(res.headers.getSetCookie()).toEqual([]);
    }
    expect(calls).toEqual([]);
  });
});

/** The next request as an action gets it after the sign-in ended: the proxy's own headers, and nothing asked of the API yet. */
async function signedOut(page = '/team') {
  reply = over;
  const res = await proxy(request(page, ENDED_COOKIES, ACTION));
  expect(passedOn(res)).toBe(true);
  state.headers = handedOn(res);
  state.jar = new Map([...Object.entries(ENDED_COOKIES), ['zuz_console_invite', 'token'], ['zuz_console_stepup', 'old']]);
  calls.length = 0;
}

const UNAUTHENTICATED = { ok: false, code: 'UNAUTHENTICATED' };
const money = { minor: '100', currency: 'ILS' } as const;
/** Every exported action that answers for a signed-in person, with what it answers signed out. */
const ANSWERS: Record<string, readonly [unknown[], unknown]> = {
  'account/actions.ts#exportStatement': [['2026-11', 'ILS', 'csv'], UNAUTHENTICATED],
  'allowances/actions.ts#previewAllowance': [['s1', '2026-11-03'], UNAUTHENTICATED],
  'allowances/actions.ts#runAllowance': [['s1', '2026-11-03', 'key-abcdef-1'], UNAUTHENTICATED],
  'allowances/actions.ts#createSchedule': [[{}, 'key-abcdef-1'], UNAUTHENTICATED],
  'allowances/actions.ts#stopSchedule': [['s1'], { kind: 'signed_out' }],
  'apply/actions.ts#createApplication': [[{}, 'key-abcdef-1'], UNAUTHENTICATED],
  'apply/actions.ts#addSignatory': [['a1', { fullName: 'N', roles: ['board'] }, 'key-abcdef-1'], UNAUTHENTICATED],
  'apply/actions.ts#proposeAccount': [['a1', { holderName: 'N' }], UNAUTHENTICATED],
  'apply/actions.ts#submitApplication': [['a1'], UNAUTHENTICATED],
  'cohorts/actions.ts#createCohort': [[{ name: 'N', startsOn: '2026-11-01', endsOn: '2026-12-01' }, 'key-abcdef-1'], UNAUTHENTICATED],
  'collections/actions.ts#exportMonth': [['2026-11', 'csv'], UNAUTHENTICATED],
  'collections/actions.ts#billMembers': [[{}, 'key-abcdef-1'], UNAUTHENTICATED],
  'collections/actions.ts#collectInUs': [['b1', [], 'key-abcdef-1'], { kind: 'refused', why: 'signed_out' }],
  'deposits/actions.ts#createAchPull': [[{ amount: money }, 'key-abcdef-1'], UNAUTHENTICATED],
  'payouts/actions.ts#createPayout': [[{ amount: money, reference: 'r' }, 'key-abcdef-1'], UNAUTHENTICATED],
  'payouts/actions.ts#approvePayout': [['p1', 'key-abcdef-1'], UNAUTHENTICATED],
  'payouts/actions.ts#rejectPayout': [['p1', 'why', 'key-abcdef-1'], UNAUTHENTICATED],
  'roster/actions.ts#placeInCohort': [['c1', ['m1'], 'key-abcdef-1'], UNAUTHENTICATED],
  'roster/[memberId]/actions.ts#sendFunderLink': [['m1', 'key-abcdef-1'], UNAUTHENTICATED],
  'roster/[memberId]/actions.ts#cancelFunderLink': [['m1'], UNAUTHENTICATED],
  'roster/[memberId]/actions.ts#openPerDiem': [['m1', 'key-abcdef-1'], UNAUTHENTICATED],
  'roster/[memberId]/actions.ts#createFundSchedule': [[{}, 'key-abcdef-1'], UNAUTHENTICATED],
  'roster/[memberId]/actions.ts#runFundSchedule': [['s1', '2026-11-03', 'key-abcdef-1'], UNAUTHENTICATED],
  'roster/[memberId]/actions.ts#readFundRun': [['s1'], UNAUTHENTICATED],
  'roster/import/actions.ts#importRoster': [[{}, 'key-abcdef-1'], UNAUTHENTICATED],
  'roster/join/actions.ts#addBeneficiary': [['N', 'key-abcdef-1'], UNAUTHENTICATED],
  'roster/join/actions.ts#approveJoin': [['r1', 'key-abcdef-1'], UNAUTHENTICATED],
  'roster/join/actions.ts#inviteJoin': [['r1', 'key-abcdef-1'], UNAUTHENTICATED],
  'roster/join/actions.ts#refuseJoin': [['r1', 'not_known', 'key-abcdef-1'], UNAUTHENTICATED],
  'roster/join/actions.ts#renewLink': [['r1', 'key-abcdef-1'], UNAUTHENTICATED],
  'sso/actions.ts#startSsoLink': [['h'.repeat(43)], { ok: false, error: 'signed_out' }],
  'staff-invite/actions.ts#viewStaffInvite': [[], { kind: 'signed_out' }],
  'staff-invite/actions.ts#acceptStaffInvite': [['shown'], { kind: 'signed_out' }],
  'team/actions.ts#createStaffInvite': [[{ role: 'staff', email: 'a@b.example' }, 'key-abcdef-1'], UNAUTHENTICATED],
  'team/actions.ts#changeStaff': [['p1', { active: false }, 'key-abcdef-1'], UNAUTHENTICATED],
  'team/actions.ts#approveStaffGrant': [['g1'], UNAUTHENTICATED],
  'us-banking/actions.ts#startUsBanking': [[{}, 'key-abcdef-1'], UNAUTHENTICATED],
  'us-banking/actions.ts#quoteUsFunding': [[money], UNAUTHENTICATED],
  'us-banking/actions.ts#requestUsFunding': [['q1', 'key-abcdef-1'], UNAUTHENTICATED],
  'us-banking/actions.ts#approveUsFunding': [['r1'], UNAUTHENTICATED],
  'us-banking/actions.ts#cancelUsFunding': [['r1'], UNAUTHENTICATED],
  'webhooks/actions.ts#createWebhook': [[{}, 'key-abcdef-1'], { kind: 'refused', code: 'UNAUTHENTICATED' }],
  'webhooks/actions.ts#rotateWebhook': [['e1', 'key-abcdef-1'], { kind: 'refused', code: 'UNAUTHENTICATED' }],
  'webhooks/actions.ts#deleteWebhook': [['e1'], { kind: 'refused', code: 'UNAUTHENTICATED' }],
  'step-up.ts#beginStepUp': [[], UNAUTHENTICATED],
  'step-up.ts#finishStepUp': [[{}], UNAUTHENTICATED],
};
/** Public by design: signing in and out, and setting an invite's own cookie aside. */
const PUBLIC = [
  'sign-in/actions.ts#beginSignIn',
  'sign-in/actions.ts#finishSignIn',
  'sign-in/actions.ts#signOut',
  'sso/actions.ts#startSso',
  'sso/actions.ts#exchangeSso',
  'staff-invite/actions.ts#endStaffInvite',
  'staff-invite/actions.ts#forgetStaffInvite',
];
/** A plain form with no answer of its own: signed out it goes to the sign-in. */
const TO_SIGN_IN = 'appearance/actions.ts#setTheme';

const files = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : e.name.endsWith('.ts') ? [path.join(dir, e.name)] : []));
const load = async (file: string) => (await import(/* @vite-ignore */ pathToFileURL(path.join(APP, file)).href)) as Record<string, (...args: unknown[]) => Promise<unknown>>;
const action = async (name: string) => {
  const [file, fn] = name.split('#') as [string, string];
  return (await load(file))[fn]!;
};

describe('every server action signed out (T-2210, TST-AUTH-008)', () => {
  it('each exported action is in the table or is a named public one', async () => {
    const actionFiles = files(APP).filter((f) => /^'use server';/m.test(fs.readFileSync(f, 'utf8'))).map((f) => path.relative(APP, f).split(path.sep).join('/'));
    const exported = (await Promise.all(actionFiles.map(async (f) => Object.entries(await load(f)).filter(([, v]) => typeof v === 'function').map(([k]) => `${f}#${k}`)))).flat();
    expect(exported.sort()).toEqual([...Object.keys(ANSWERS), ...PUBLIC, TO_SIGN_IN].sort());
  });

  it.each(Object.entries(ANSWERS))('%s answers that the sign-in ended, and calls nothing', async (name, [args, answer]) => {
    await signedOut();
    const run = await action(name);
    expect(await run(...args)).toEqual(answer);
    expect(calls).toEqual([]);
  });

  it('the appearance form goes to the sign-in, and calls nothing', async () => {
    await signedOut('/appearance');
    const form = new FormData();
    form.set('theme', 'dark');
    await expect((await action(TO_SIGN_IN))(form)).rejects.toThrow('redirect:/sign-in');
    expect(calls).toEqual([]);
  });
});

const press = async (testid: string) => {
  await act(async () => {
    fireEvent.click(screen.getByTestId(testid));
  });
};
const type = async (testid: string, value: string) => {
  await act(async () => {
    fireEvent.change(screen.getByTestId(testid), { target: { value } });
  });
};
const said = () => screen.getAllByRole('alert').map((e) => e.textContent);

/** Each button of the console, what is typed before it, and the presses. */
const BUTTONS: [string, ReactElement, [string, string][], string[]][] = [
  ['a statement download', createElement(StatementDownloads, { month: '2026-11', currency: 'ILS', locale: 'en' }), [], ['statement-csv']],
  ['a month export', createElement(ExportButtons, { month: '2026-11', locale: 'en' }), [], ['export-csv']],
  ['a run preview', createElement(RunPanel, { scheduleId: 's1', defaultDate: '2026-11-03', locale: 'en', canRun: true, runs: [] }), [], ['run-preview']],
  ['a run approval', createElement(ApproveButton, { scheduleId: 's1', runDate: '2026-11-03', asked: { memberCount: 1, total: { minor: '1000', currency: 'ILS' } }, locale: 'en' }), [], ['approve-s1-2026-11-03']],
  ['a new schedule', createElement(NewSchedule, { market: 'IL', today: '2026-11-03', locale: 'en' }), [['schedule-name', 'N'], ['schedule-amountText', '10']], ['schedule-submit']],
  ['a schedule stop', createElement(StopSchedule, { scheduleId: 's1', locale: 'en' }), [], ['schedule-stop', 'schedule-stop-yes']],
  ['a fee bill', createElement(BillMembers, { market: 'IL', today: '2026-11-03', locale: 'en' }), [['bill-description', 'N'], ['bill-amountText', '10']], ['bill-submit']],
  ['a new payout', createElement(NewPayout, { available: '100000', locale: 'en' }), [['payout-amountText', '10'], ['payout-reference', 'r']], ['payout-submit']],
  ['a payout approval', createElement(Decide, { payoutId: 'p1', locale: 'en' }), [], ['approve-p1']],
  ['a bank pull', createElement(NewPull, { locale: 'en' }), [['pull-amount', '10']], ['pull-submit']],
  ['a staff invite', createElement(Invite, { locale: 'en' }), [['team-invite-role', 'staff'], ['team-invite-email', 'a@b.example']], ['team-invite-submit']],
  ['a grant approval', createElement(Approve, { grantId: 'g1', locale: 'en' }), [], ['team-approve-g1']],
  ['the institution link', createElement(LinkSso, { locale: 'en' }), [], ['team-link-sso']],
  ['the per-diem account', createElement(PerDiem, { memberId: 'm1', locale: 'en' }), [], ['per-diem-open']],
  ["the parent's link", createElement(FunderLink, { memberId: 'm1', locale: 'en' }), [], ['funder-link-send']],
];

describe('a button pressed after the sign-in ended says so on the page (T-2210, TST-INS-020)', () => {
  it('the words are there in both languages', () => {
    expect(ENDED).toBe('Your sign-in ended. Sign in again.');
    expect(COPY.he['error.signedOut']).toMatch(/[\u0590-\u05FF].*\.$/);
  });

  it.each(BUTTONS)('%s', async (_name, element, typed, presses) => {
    await signedOut();
    render(element);
    for (const [testid, value] of typed) await type(testid, value);
    for (const testid of presses) await press(testid);
    expect(said()).toEqual([ENDED]);
    expect(calls).toEqual([]);
    // Loading the page again would go to the sign-in and take the words with it.
    expect(state.refresh).not.toHaveBeenCalled();
    expect(state.push).not.toHaveBeenCalled();
  });

  it('a run pressed after the preview says so, and the page stays', async () => {
    state.headers = { [LANDING_HEADER]: encodeLanding({ kind: 'dashboard', ...mine } as never), [ACCESS_HEADER]: 'at' };
    reply = () => ({ status: 200, body: { scheduleId: 's1', runDate: '2026-11-03', status: 'preview', memberCount: 1, total: money, rows: [{ memberName: 'N', amount: money }] } });
    render(createElement(RunPanel, { scheduleId: 's1', defaultDate: '2026-11-03', locale: 'en', canRun: true, runs: [] }));
    await press('run-preview');
    await signedOut('/allowances/s1');
    await press('run-go');
    expect(said()).toEqual([ENDED]);
    expect(calls).toEqual([]);
    expect(state.refresh).not.toHaveBeenCalled();
  });
});

const signedIn = () => {
  state.headers = { [LANDING_HEADER]: encodeLanding({ kind: 'dashboard', ...mine } as never), [ACCESS_HEADER]: 'at' };
};
const ok = (body: unknown) => ({ status: 200, body });
/** One answer serves both halves of a step-up. */
const STEPPED_UP = ok({ options: {}, stepUpToken: 'su', expiresAt: '2099-01-01T00:00:00Z' });
const isStepUp = (url: string) => url.endsWith('/auth/step-up');
const perDiem = () => createElement(PerDiem, { memberId: 'm1', locale: 'en' });
const funderLink = () => createElement(FunderLink, { memberId: 'm1', locale: 'en' });

describe("the API's own answer that the sign-in ended reads the same (T-2210, TST-INS-020)", () => {
  it('a schedule stop', async () => {
    signedIn();
    render(createElement(StopSchedule, { scheduleId: 's1', locale: 'en' }));
    await press('schedule-stop');
    await press('schedule-stop-yes');
    expect(said()).toEqual([ENDED]);
  });

  it.each([
    ["the parent's link", funderLink, 'funder-link-send', ok({ expiresAt: '2026-12-30T00:00:00Z' })],
    ['the per-diem account', perDiem, 'per-diem-open', ok({ status: 'active', created: true })],
  ] as const)('%s, and the press keeps its key', async (_name, card, button, answered) => {
    signedIn();
    reply = (url) => (isStepUp(url) ? STEPPED_UP : over());
    render(card());
    await press(button);
    expect(said()).toEqual([ENDED]);
    reply = (url) => (isStepUp(url) ? STEPPED_UP : answered);
    await press(button);
    expect(keys).toHaveLength(2);
    expect(keys[1]).toBe(keys[0]);
  });

  it.each([
    ["the API's own ended sign-in", 401],
    ['the same code on a 5xx', 503],
  ])('an unknown per-diem outcome stays on the screen after %s', async (_name, status) => {
    signedIn();
    reply = (url) => (isStepUp(url) ? STEPPED_UP : { status: 503, body: {} });
    render(perDiem());
    await press('per-diem-open');
    expect(said()).toEqual([COPY.en['perDiem.unknown']]);
    reply = (url) => (isStepUp(url) ? STEPPED_UP : { status, body: { code: 'UNAUTHENTICATED' } });
    await press('per-diem-open');
    expect(said()).toEqual([COPY.en['perDiem.unknown']]);
    expect(keys[1]).toBe(keys[0]);
  });

  it('a 5xx that names an ended sign-in leaves the per-diem outcome unknown', async () => {
    signedIn();
    reply = (url) => (isStepUp(url) ? STEPPED_UP : { status: 503, body: { code: 'UNAUTHENTICATED' } });
    render(perDiem());
    await press('per-diem-open');
    expect(said()).toEqual([COPY.en['perDiem.unknown']]);
  });

  it('the per-diem account, when the sign-in ends between the confirmation and the call', async () => {
    await signedOut('/roster/m1');
    const ended = state.headers;
    signedIn();
    let halves = 0;
    reply = () => {
      if (++halves === 2) state.headers = ended;
      return STEPPED_UP;
    };
    render(perDiem());
    await press('per-diem-open');
    expect(said()).toEqual([ENDED]);
    expect(calls).toHaveLength(2);
  });

  it("an open parent's link stays open when a cancel finds the sign-in ended", async () => {
    signedIn();
    reply = () => ok({ expiresAt: '2026-12-30T00:00:00Z' });
    render(funderLink());
    await press('funder-link-send');
    await signedOut('/roster/m1');
    await press('funder-link-cancel');
    expect(said()).toEqual([ENDED]);
    expect(screen.getByTestId('funder-link-cancel')).toBeTruthy();
    expect(calls).toEqual([]);
  });
});
