// T-0608 TST-INS-004 (who may act), at the console's door: a member token lands on "no institution access",
// never data; an org_finance token reaches the dashboard for its own institution only; an expired token
// refreshes once, then signs out.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '@zuz/sdk';
import { codeOf, consoleApi, institutionApi, memberApi, statusOf, WRITE_TIMEOUT_MS, type ConsoleApi, type MyInstitution, type TokenPair } from './api.ts';
import { COLLECT_TIMEOUT_MS } from './us-collect.ts';
import { cookieOptions, cookieWrites, inviteCookie, decodeLanding, encodeLanding, resolveSession } from './session.ts';

const YESHIVA = '0190a0a0-0000-7000-8000-0000000000f1';
const OTHER = '0190a0a0-0000-7000-8000-0000000000f2';
const mine: MyInstitution = { institution: { id: YESHIVA, name: 'Yeshivat Zuz (demo)', market: 'IL' }, role: 'finance', paymentReference: 'ZUZ-7M4QX2HD' };
const pair = (n: number): TokenPair => ({ accessToken: `access-${n}`, refreshToken: `refresh-${n}`, accessExpiresAt: '2026-11-01T09:10:00Z' });
const problem = (status: number, code: string) => new ApiError(status, { type: 'about:blank', title: code, status, code } as never);

/** An API whose /me/institution answers per access token, and whose refresh hands out the next pair. */
function fakeApi(byToken: Record<string, MyInstitution | number>, refreshes: (TokenPair | number)[] = []) {
  const calls = { me: [] as string[], refresh: [] as [string, string][] };
  const api: ConsoleApi = {
    async myInstitution(token) {
      calls.me.push(token);
      const r = byToken[token] ?? 401;
      if (typeof r === 'number') throw problem(r, r === 403 ? 'FORBIDDEN' : 'UNAUTHENTICATED');
      return r;
    },
    async refresh(token, device) {
      calls.refresh.push([token, device]);
      const r = refreshes.shift() ?? 401;
      if (typeof r === 'number') throw problem(r, 'UNAUTHENTICATED');
      return r;
    },
  };
  return { api, calls };
}

describe('console session (T-0608, TST-INS-004)', () => {
  it('without tokens the console is signed out and asks the API nothing', async () => {
    const { api, calls } = fakeApi({});
    expect(await resolveSession(api, {})).toEqual({ landing: { kind: 'signed_out' } });
    expect(calls.me).toEqual([]);
  });

  it('a member token lands on no institution access, never data, and keeps its cookies and its own token for I01', async () => {
    const { api } = fakeApi({ 'member-access': 403 });
    // The token travels so the person can apply for an organisation as themselves (T-0633); the landing holds no institution.
    expect(await resolveSession(api, { access: 'member-access', refresh: 'r', device: 'd' })).toEqual({ landing: { kind: 'no_access' }, access: 'member-access' });
  });

  it('an org_finance token reaches the dashboard of its own institution only', async () => {
    const { api } = fakeApi({ 'finance-access': mine });
    expect(await resolveSession(api, { access: 'finance-access' })).toEqual({ landing: { kind: 'dashboard', ...mine }, access: 'finance-access' });
    expect((await resolveSession(api, { access: 'finance-access' }, YESHIVA)).landing.kind).toBe('dashboard');
    expect((await resolveSession(api, { access: 'finance-access' }, OTHER)).landing).toEqual({ kind: 'no_access' });
  });

  it('an expired token refreshes once, writes the rotated pair, and lands', async () => {
    const { api, calls } = fakeApi({ 'access-2': mine }, [pair(2)]);
    const r = await resolveSession(api, { access: 'expired', refresh: 'refresh-1', device: 'console-1' });
    expect(r).toEqual({ landing: { kind: 'dashboard', ...mine }, write: pair(2), access: 'access-2' });
    expect(calls.refresh).toEqual([['refresh-1', 'console-1']]);
    expect(calls.me).toEqual(['expired', 'access-2']);
  });

  it('a dropped access cookie refreshes from the refresh cookie alone', async () => {
    const { api } = fakeApi({ 'access-3': mine }, [pair(3)]);
    expect(await resolveSession(api, { refresh: 'refresh-2', device: 'console-1' })).toMatchObject({ landing: { kind: 'dashboard' }, write: pair(3) });
  });

  it('a failed refresh signs out and clears the cookies, without a second refresh', async () => {
    const { api, calls } = fakeApi({}, [401, pair(9)]);
    expect(await resolveSession(api, { access: 'expired', refresh: 'reused', device: 'console-1' })).toEqual({ landing: { kind: 'signed_out' }, write: 'clear' });
    expect(calls.refresh).toHaveLength(1);
  });

  it('a refreshed token the API still refuses signs out: refresh happens once per request', async () => {
    const { api, calls } = fakeApi({ 'access-4': 401 }, [pair(4), pair(5)]);
    expect(await resolveSession(api, { access: 'expired', refresh: 'refresh-3', device: 'console-1' })).toEqual({ landing: { kind: 'signed_out' }, write: 'clear' });
    expect(calls.refresh).toHaveLength(1);
  });

  it('an expired token with no device to refresh for signs out', async () => {
    const { api, calls } = fakeApi({});
    expect(await resolveSession(api, { access: 'expired', refresh: 'refresh-1' })).toEqual({ landing: { kind: 'signed_out' }, write: 'clear' });
    expect(calls.refresh).toEqual([]);
  });

  it('an API outage is an error, not a sign-out', async () => {
    const { api } = fakeApi({ 'finance-access': 503 });
    await expect(resolveSession(api, { access: 'finance-access' })).rejects.toBeInstanceOf(ApiError);
  });

  it('session cookies are httpOnly and same-site strict, and Secure everywhere but a local console', () => {
    expect(cookieOptions('production', 600)).toEqual({ httpOnly: true, sameSite: 'strict', secure: true, path: '/', maxAge: 600 });
    expect(cookieOptions('local', 600).secure).toBe(false);
    const now = new Date('2026-11-01T09:00:00Z');
    expect(cookieWrites(pair(2), 'production', now).map((w) => [w.name, w.value, w.options.maxAge])).toEqual([
      ['zuz_console_access', 'access-2', 600],
      ['zuz_console_refresh', 'refresh-2', 30 * 24 * 3600],
    ]);
    expect(cookieWrites('clear', 'production', now).map((w) => [w.name, w.value, w.options.maxAge])).toEqual([
      ['zuz_console_access', '', 0],
      ['zuz_console_refresh', '', 0],
    ]);
    expect(cookieWrites(undefined, 'production', now)).toEqual([]);
  });

  it('the invite cookie is httpOnly, same-site strict and lasts 30 minutes, Secure everywhere but a local console (T-1802)', () => {
    for (const environment of ['preview', 'staging', 'production']) {
      expect(inviteCookie('tok', environment)).toEqual({ name: 'zuz_console_invite', value: 'tok', options: { httpOnly: true, sameSite: 'strict', secure: true, path: '/', maxAge: 1800 } });
    }
    expect(inviteCookie('tok', 'local').options).toEqual({ httpOnly: true, sameSite: 'strict', secure: false, path: '/', maxAge: 1800 });
    expect(inviteCookie('clear', 'production')).toMatchObject({ value: '', options: { maxAge: 0, secure: true, sameSite: 'strict', httpOnly: true } });
    // Ending a session does not end a waiting invite: it is kept across sign-in.
    expect(cookieWrites('clear', 'production', new Date()).map((w) => w.name)).not.toContain('zuz_console_invite');
  });

  it('the landing survives the header round trip with a Hebrew name, and garbage reads as signed out', () => {
    const landing = { kind: 'dashboard' as const, ...mine, institution: { ...mine.institution, name: 'ישיבת זוז' } };
    const header = encodeLanding(landing);
    expect(header).toMatch(/^[\x20-\x7e]+$/);
    expect(decodeLanding(header)).toEqual(landing);
    expect(decodeLanding('%E0%A4%A')).toEqual({ kind: 'signed_out' });
    expect(decodeLanding(null)).toEqual({ kind: 'signed_out' });
  });
});

/** A `fetch` that never answers; `sent` resolves when a request reaches it. */
function silentApi() {
  let reached: () => void = () => undefined;
  const sent = new Promise<void>((r) => (reached = r));
  const fetch = (() => (reached(), new Promise<Response>(() => undefined))) as typeof globalThis.fetch;
  return { fetch, sent };
}
/** What the call has come to once 20 seconds have passed since its request was sent, and not a millisecond before. */
async function at20s(call: Promise<unknown>, sent: Promise<void>): Promise<unknown> {
  let outcome: unknown = 'waiting';
  void call.then((v) => (outcome = { answered: v }), (e: unknown) => (outcome = e));
  await sent;
  await vi.advanceTimersByTimeAsync(19_999);
  expect(outcome).toBe('waiting');
  await vi.advanceTimersByTimeAsync(1);
  return outcome;
}
// Only the timers are faked: signing a token and reading a module take real turns of the event loop.
const fakeTimers = () => void vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

describe('an API that does not answer (T-2201, TST-AUTH-007, TST-PAY-005)', () => {
  const BASE = 'http://localhost:3000/v1';
  afterEach(() => void vi.useRealTimers());

  const calls: [string, (fetch: typeof globalThis.fetch) => Promise<unknown>][] = [
    ['who I am', (f) => consoleApi(BASE, f).myInstitution('access')],
    ['the token refresh', (f) => consoleApi(BASE, f).refresh('refresh', 'console-1')],
    ['the passkey sign-in', (f) => consoleApi(BASE, f).authenticate('console-1', undefined, { clientIp: '203.0.113.7' })],
    ["a page's read", (f) => institutionApi(BASE, 'access', undefined, { fetch: f }).dashboard(YESHIVA)],
    ['a write', (f) => institutionApi(BASE, 'access', 'su', { fetch: f }).runAllowance(YESHIVA, {} as never, 'key-00000001')],
    ["the member's own read", (f) => memberApi(BASE, 'access', { fetch: f }).myApplication()],
  ];

  it.each(calls)('%s ends in 20 seconds as no answer, so what happened is not known', async (_name, call) => {
    const api = silentApi();
    fakeTimers();
    const outcome = await at20s(call(api.fetch), api.sent);
    expect(outcome).toMatchObject({ name: 'TimeoutError' });
    expect([statusOf(outcome), codeOf(outcome)]).toEqual([undefined, undefined]);
  });
});

describe('the writes that are waited for longer than 20 seconds (T-2201, TST-PAY-005)', () => {
  const BASE = 'http://localhost:3000/v1';
  afterEach(() => void vi.useRealTimers());

  /** A `fetch` that answers after `ms`; like the platform's, it rejects if the request's signal aborts first. */
  function slowApi(ms: number) {
    const signals: (AbortSignal | null | undefined)[] = [];
    const fetch = ((_url: unknown, init?: RequestInit) => {
      signals.push(init?.signal);
      return new Promise<Response>((resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        setTimeout(() => resolve(Response.json({ id: 'made' })), ms);
      });
    }) as typeof globalThis.fetch;
    return { fetch, signals };
  }
  function watch(call: Promise<unknown>) {
    const state: { outcome: unknown } = { outcome: 'waiting' };
    void call.then((v) => (state.outcome = v), (e: unknown) => (state.outcome = e));
    return state;
  }
  /** The signal of `AbortSignal.timeout`, on the test's clock. */
  function limit(ms: number): AbortSignal {
    const abort = new AbortController();
    setTimeout(() => abort.abort(), ms);
    return abort.signal;
  }
  const collect = (fetch: typeof globalThis.fetch) =>
    institutionApi(BASE, 'access', 'su', { fetch }).collectFeeBatchInUs(YESHIVA, 'batch-1', [{ feeItemId: 'f1', name: 'A', email: 'a@example.com', mobile: '+12025550100' }], 'key-00000001', limit(COLLECT_TIMEOUT_MS));

  it('a collection in the US takes an answer that arrives after 20 seconds', async () => {
    vi.useFakeTimers();
    const state = watch(collect(slowApi(45_000).fetch));
    await vi.advanceTimersByTimeAsync(45_000);
    expect(state.outcome).toEqual({ id: 'made' });
  });

  it('a collection in the US still ends at its own limit', async () => {
    vi.useFakeTimers();
    const state = watch(collect(slowApi(3_600_000).fetch));
    await vi.advanceTimersByTimeAsync(COLLECT_TIMEOUT_MS - 1);
    expect(state.outcome).toBe('waiting');
    await vi.advanceTimersByTimeAsync(1);
    expect(state.outcome).toMatchObject({ name: 'AbortError' });
  });

  const moneyWrites: [string, (fetch: typeof globalThis.fetch) => Promise<unknown>][] = [
    ['a withdrawal', (f) => institutionApi(BASE, 'access', 'su', { fetch: f }).createPayout(YESHIVA, {} as never, 'key-00000001')],
    ['a bank pull', (f) => institutionApi(BASE, 'access', 'su', { fetch: f }).createAchPull(YESHIVA, {} as never, 'key-00000001')],
  ];

  it.each(moneyWrites)('%s takes an answer that arrives at 45 seconds (T-2222, TST-PO-001, TST-INS-009)', async (_name, call) => {
    vi.useFakeTimers();
    const state = watch(call(slowApi(45_000).fetch));
    await vi.advanceTimersByTimeAsync(45_000);
    expect(state.outcome).toEqual({ id: 'made' });
  });

  it.each(moneyWrites)('%s ends at 50 seconds as no answer (T-2222, TST-PO-001, TST-INS-009)', async (_name, call) => {
    vi.useFakeTimers();
    const state = watch(call(slowApi(3_600_000).fetch));
    expect(WRITE_TIMEOUT_MS).toBe(50_000);
    await vi.advanceTimersByTimeAsync(WRITE_TIMEOUT_MS - 1);
    expect(state.outcome).toBe('waiting');
    await vi.advanceTimersByTimeAsync(1);
    expect(state.outcome).toMatchObject({ name: 'TimeoutError' });
  });

  it.each([
    ['a fee bill', (f: typeof globalThis.fetch) => institutionApi(BASE, 'access', 'su', { fetch: f }).billMembers(YESHIVA, {} as never, 'key-00000001')],
    ['a new allowance schedule', (f: typeof globalThis.fetch) => institutionApi(BASE, 'access', 'su', { fetch: f }).createSchedule(YESHIVA, {} as never, 'key-00000001')],
  ])('%s is waited for until the API answers, with no signal on the request', async (_name, call) => {
    vi.useFakeTimers();
    const api = slowApi(10 * 60_000);
    const state = watch(call(api.fetch));
    await vi.advanceTimersByTimeAsync(10 * 60_000 - 1);
    expect(state.outcome).toBe('waiting');
    await vi.advanceTimersByTimeAsync(1);
    expect(state.outcome).toEqual({ id: 'made' });
    expect(api.signals).toEqual([undefined]);
  });
});
