// Restore the stored session on launch and refresh it before it expires (T-1251, TST-AUTH-007): the T-1250 fake secure store, a fake
// clock and the SDK client over a recording `fetch`. No network, no native code.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, createClient } from '@zuz/sdk';
import type { Now } from './clock.ts';
import { API_TIMEOUT_MS, createSessionRefresher, REFRESH_SKEW_MS, sdkRefresh, type SessionRefresher } from './session-refresh.ts';
import { secureSession, SESSION_KEY, type SecureKeyStore } from './secure-session.ts';
import type { Session, TokenPair } from './session.ts';

const INSTALL_KEY = 'zuz.installId';
const START = Date.parse('2026-12-08T09:00:00.000Z');
const API = 'http://localhost:3000/v1';
const iso = (ms: number) => new Date(ms).toISOString();
const flush = () => new Promise((r) => setTimeout(r, 0));

const stored = (over: Partial<TokenPair> = {}): TokenPair => ({ accessToken: 'ACCESS-SECRET-1', refreshToken: 'REFRESH-SECRET-1', accessExpiresAt: iso(START + 10 * 60_000), ...over });
const rotated = (n: number): TokenPair => ({ accessToken: `ACCESS-SECRET-${n}`, refreshToken: `REFRESH-SECRET-${n}`, accessExpiresAt: iso(START + 20 * 60_000) });

function fakeStore(initial: Record<string, string> = {}) {
  const items = new Map(Object.entries(initial));
  const store: SecureKeyStore = {
    WHEN_UNLOCKED_THIS_DEVICE_ONLY: 6,
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => void items.set(key, value),
    deleteItemAsync: async (key) => void items.delete(key),
  };
  return { store, items };
}

interface Seen {
  path: string;
  method: string;
  authorization: string | null;
  body: unknown;
}
type Answer = { status: number; body: unknown };

/** A recording `fetch`: each call is answered by `answer` (a status and a JSON body), or it rejects like a dead network. */
function recordingFetch(answer: (n: number) => Answer | Promise<Answer>) {
  const seen: Seen[] = [];
  const fetch = (async (url: URL, init?: RequestInit) => {
    seen.push({ path: new URL(url).pathname, method: String(init?.method), authorization: new Headers(init?.headers).get('authorization'), body: init?.body ? (JSON.parse(String(init.body)) as unknown) : undefined });
    const { status, body } = await answer(seen.length);
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': status < 300 ? 'application/json' : 'application/problem+json' } });
  }) as typeof globalThis.fetch;
  return { fetch, seen };
}

const problem = (status: number, code: string): Answer => ({ status, body: { type: 'about:blank', title: code, status, code } });

function launch(opts: { items?: Record<string, string>; answer?: (n: number) => Answer | Promise<Answer> } = {}) {
  const clock = { t: START };
  const now: Now = () => new Date(clock.t);
  const base = fakeStore({ [INSTALL_KEY]: 'install-1', ...(opts.items ?? {}) });
  const session = secureSession(base.store, 'install-1');
  const net = recordingFetch(opts.answer ?? ((n) => ({ status: 200, body: rotated(n + 1) })));
  const refresher = createSessionRefresher({ session, now, refresh: sdkRefresh({ baseUrl: API, fetch: net.fetch }) });
  // The API client the screens use: its token comes from the refresher, as `createRootDeps` wires it.
  const api = recordingFetch(() => ({ status: 200, body: {} }));
  const client = createClient({ baseUrl: API, fetch: api.fetch, getAccessToken: () => refresher.accessToken() });
  const callApi = () => client.get('/me/preferences');
  return { clock, session, refresher, callApi, items: base.items, refreshCalls: net.seen, apiCalls: api.seen };
}

const storedPair = (over: Partial<TokenPair> = {}) => ({ [SESSION_KEY]: JSON.stringify(stored(over)) });

afterEach(() => vi.restoreAllMocks());

describe('launch restores the stored session (a)', () => {
  it('a pair whose access token is still valid signs in with no network call', async () => {
    const t = launch({ items: storedPair() });
    await t.refresher.restore();
    expect(t.session.accessToken()).toBe('ACCESS-SECRET-1');
    expect(t.refreshCalls).toEqual([]);
  });

  it('a pair past accessExpiresAt makes one refreshToken call: the refresh token as bearer, the install id in the body; the new pair replaces the stored one', async () => {
    const t = launch({ items: storedPair({ accessExpiresAt: iso(START - 1000) }) });
    await t.refresher.restore();
    expect(t.refreshCalls).toEqual([{ path: '/v1/auth/token/refresh', method: 'POST', authorization: 'Bearer REFRESH-SECRET-1', body: { deviceId: 'install-1' } }]);
    expect(t.session.accessToken()).toBe('ACCESS-SECRET-2');
    expect(JSON.parse(t.items.get(SESSION_KEY)!)).toEqual(rotated(2));
  });

  it('a pair within 60 s of its expiry refreshes; one a second outside the window does not', async () => {
    const inside = launch({ items: storedPair({ accessExpiresAt: iso(START + REFRESH_SKEW_MS) }) });
    await inside.refresher.restore();
    expect(inside.refreshCalls).toHaveLength(1);
    const outside = launch({ items: storedPair({ accessExpiresAt: iso(START + REFRESH_SKEW_MS + 1000) }) });
    await outside.refresher.restore();
    expect(outside.refreshCalls).toHaveLength(0);
    expect(outside.session.accessToken()).toBe('ACCESS-SECRET-1');
  });

  it('a stored pair with no usable expiry (empty, not a date) is treated as expired', async () => {
    for (const accessExpiresAt of ['', 'soon']) {
      const t = launch({ items: storedPair({ accessExpiresAt }) });
      await t.refresher.restore();
      expect(t.refreshCalls).toHaveLength(1);
      expect(t.session.accessToken()).toBe('ACCESS-SECRET-2');
    }
  });

  it('nothing stored: signed out, no call', async () => {
    const t = launch();
    await t.refresher.restore();
    expect(t.session.accessToken()).toBeUndefined();
    expect(t.refreshCalls).toEqual([]);
  });

  it('restoring twice refreshes once', async () => {
    const t = launch({ items: storedPair({ accessExpiresAt: iso(START - 1000) }) });
    await Promise.all([t.refresher.restore(), t.refresher.restore()]);
    expect(t.refreshCalls).toHaveLength(1);
  });
});

describe('an API call near expiry refreshes first, once (b)', () => {
  it('ten concurrent calls within 60 s of expiry cause one refresh and all ten carry the new token', async () => {
    const t = launch({ items: storedPair() });
    await t.refresher.restore();
    expect(t.refreshCalls).toHaveLength(0);
    t.clock.t = START + 10 * 60_000 - 30_000; // 30 s before expiry
    await Promise.all(Array.from({ length: 10 }, () => t.callApi()));
    expect(t.refreshCalls).toHaveLength(1);
    expect(t.apiCalls).toHaveLength(10);
    for (const c of t.apiCalls) expect(c.authorization).toBe('Bearer ACCESS-SECRET-2');
  });

  it('a call well before expiry carries the current token and refreshes nothing', async () => {
    const t = launch({ items: storedPair() });
    await t.refresher.restore();
    await t.callApi();
    expect(t.refreshCalls).toHaveLength(0);
    expect(t.apiCalls[0]!.authorization).toBe('Bearer ACCESS-SECRET-1');
  });

  it('after the refresh the next call uses the new pair without another refresh', async () => {
    const t = launch({ items: storedPair({ accessExpiresAt: iso(START + 1000) }) });
    await t.refresher.restore();
    await t.callApi();
    await t.callApi();
    expect(t.refreshCalls).toHaveLength(1);
  });

  it('a call during the launch restore waits for it and carries the restored token', async () => {
    const t = launch({ items: storedPair({ accessExpiresAt: iso(START - 1000) }) });
    const restoring = t.refresher.restore();
    await t.callApi();
    await restoring;
    expect(t.refreshCalls).toHaveLength(1);
    expect(t.apiCalls[0]!.authorization).toBe('Bearer ACCESS-SECRET-2');
  });

  it('a signed-out call carries no token and starts no refresh', async () => {
    const t = launch();
    await t.refresher.restore();
    await t.callApi();
    expect(t.refreshCalls).toHaveLength(0);
    expect(t.apiCalls[0]!.authorization).toBeNull();
  });

  it('a member who signs in during a slow refresh keeps the new sign-in; the late answer is dropped', async () => {
    let release: () => void = () => undefined;
    const slow = new Promise<void>((r) => (release = r));
    const t = launch({
      items: storedPair(),
      answer: async (n) => {
        await slow;
        return { status: 200, body: rotated(n + 1) };
      },
    });
    await t.refresher.restore();
    t.clock.t = START + 10 * 60_000 - 30_000;
    const call = t.refresher.accessToken();
    await flush();
    const other = stored({ accessToken: 'ACCESS-SECRET-9', refreshToken: 'REFRESH-SECRET-9', accessExpiresAt: iso(START + 3_600_000) });
    t.session.signIn(other);
    release();
    expect(await call).toBe('ACCESS-SECRET-9');
    expect(t.session.current()).toEqual(other);
  });
});

describe('a refused refresh signs out; a failed one does not (c)', () => {
  const expired = storedPair({ accessExpiresAt: iso(START - 1000) });

  it('a 401 signs the member out, deletes the stored pair and keeps the install id', async () => {
    const t = launch({ items: expired, answer: () => problem(401, 'UNAUTHENTICATED') });
    await t.refresher.restore();
    await flush();
    expect(t.session.accessToken()).toBeUndefined();
    expect(t.items.has(SESSION_KEY)).toBe(false);
    expect(t.items.get(INSTALL_KEY)).toBe('install-1');
    expect(t.session.deviceId()).toBe('install-1');
    expect(t.refreshCalls).toHaveLength(1);
  });

  it('a reused rotated token (401) mid-session is the same: signed out, store cleared', async () => {
    const t = launch({ items: storedPair(), answer: () => problem(401, 'UNAUTHENTICATED') });
    await t.refresher.restore();
    t.clock.t = START + 10 * 60_000 - 30_000;
    await t.refresher.accessToken();
    await flush();
    expect(t.session.accessToken()).toBeUndefined();
    expect(t.items.has(SESSION_KEY)).toBe(false);
    expect(t.items.get(INSTALL_KEY)).toBe('install-1');
  });

  it('a refused refresh during ten concurrent calls refreshes once and sends the calls without a token', async () => {
    const t = launch({ items: storedPair(), answer: () => problem(401, 'UNAUTHENTICATED') });
    await t.refresher.restore();
    t.clock.t = START + 10 * 60_000 - 30_000;
    await Promise.all(Array.from({ length: 10 }, () => t.callApi()));
    expect(t.refreshCalls).toHaveLength(1);
    for (const c of t.apiCalls) expect(c.authorization).toBeNull();
  });

  it('tells the layout once that the member was signed out', async () => {
    const signedOut = vi.fn();
    const base = fakeStore(expired);
    const session = secureSession(base.store, 'install-1');
    const net = recordingFetch(() => problem(401, 'UNAUTHENTICATED'));
    const refresher = createSessionRefresher({ session, now: () => new Date(START), refresh: sdkRefresh({ baseUrl: API, fetch: net.fetch }), onSignedOut: signedOut });
    await refresher.restore();
    expect(signedOut).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a network error', () => Promise.reject(new TypeError('Network request failed'))],
    ['a 503', () => problem(503, 'PROVIDER_UNAVAILABLE')],
    ['a 500', () => problem(500, 'INTERNAL')],
  ])('%s keeps the stored pair and leaves this launch signed out, with one attempt and no loop', async (_name, answer) => {
    const t = launch({ items: expired, answer });
    await t.refresher.restore();
    await flush();
    expect(t.session.accessToken()).toBeUndefined();
    expect(t.items.get(SESSION_KEY)).toBe(expired[SESSION_KEY]);
    expect(t.refreshCalls).toHaveLength(1);
    await t.refresher.accessToken();
    await flush();
    expect(t.refreshCalls).toHaveLength(1);
    // The next launch tries again with the same stored pair.
    const next = launch({ items: { [SESSION_KEY]: t.items.get(SESSION_KEY)! } });
    await next.refresher.restore();
    expect(next.session.accessToken()).toBe('ACCESS-SECRET-2');
  });

  it('a failed refresh in a signed-in session keeps it, sends the current token, and does not retry on every call', async () => {
    const t = launch({ items: storedPair(), answer: () => problem(503, 'PROVIDER_UNAVAILABLE') });
    await t.refresher.restore();
    t.clock.t = START + 10 * 60_000 - 30_000;
    expect(await t.refresher.accessToken()).toBe('ACCESS-SECRET-1');
    expect(await t.refresher.accessToken()).toBe('ACCESS-SECRET-1');
    expect(t.refreshCalls).toHaveLength(1);
    expect(t.session.accessToken()).toBe('ACCESS-SECRET-1');
    t.clock.t += 60_000; // a minute on it may try again
    await t.refresher.accessToken();
    expect(t.refreshCalls).toHaveLength(2);
  });
});

describe('the rotated token is written first, and no token is ever said (d)', () => {
  it('the new refresh token is in the store before the new access token is the session\'s', async () => {
    const base = fakeStore(storedPair({ accessExpiresAt: iso(START - 1000) }));
    const seen: (string | undefined)[] = [];
    const store: SecureKeyStore = {
      ...base.store,
      setItem(key, value, options) {
        // The write is happening: what would a call made right now carry?
        seen.push(session.accessToken());
        base.store.setItem(key, value, options);
      },
    };
    const session = secureSession(store, 'install-1');
    const net = recordingFetch((n) => ({ status: 200, body: rotated(n + 1) }));
    await createSessionRefresher({ session, now: () => new Date(START), refresh: sdkRefresh({ baseUrl: API, fetch: net.fetch }) }).restore();
    expect(seen).toEqual([undefined]);
    expect(JSON.parse(base.items.get(SESSION_KEY)!)).toEqual(rotated(2));
    expect(session.accessToken()).toBe('ACCESS-SECRET-2');
  });

  it('no token reaches the console, an error message or a route, whatever the refresh does', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
    const answers: ((n: number) => Answer | Promise<Answer>)[] = [() => problem(401, 'UNAUTHENTICATED'), () => problem(503, 'PROVIDER_UNAVAILABLE'), () => Promise.reject(new Error('boom REFRESH-SECRET-1')), () => ({ status: 200, body: rotated(2) })];
    for (const answer of answers) {
      const t = launch({ items: storedPair({ accessExpiresAt: iso(START - 1000) }), answer });
      await expect(t.refresher.restore()).resolves.toBeUndefined();
      await flush();
      for (const c of t.refreshCalls) expect(c.path).not.toMatch(/SECRET/);
    }
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });
});

describe('a session with nothing stored restores nothing (e)', () => {
  it('web keeps memorySession: nothing restored, and the refresher never calls the network', async () => {
    const calls: unknown[] = [];
    const memory: Session = {
      signIn: () => undefined,
      signOut: () => undefined,
      setOtpSession: () => undefined,
      accessToken: () => undefined,
      otpSession: () => undefined,
      deviceId: () => 'd',
      restrictedUntil: () => undefined,
      current: () => undefined,
      stored: () => undefined,
      generation: () => 0,
    };
    const refresher: SessionRefresher = createSessionRefresher({
      session: memory,
      now: () => new Date(START),
      refresh: (...a) => {
        calls.push(a);
        return Promise.reject(new Error('no'));
      },
    });
    await refresher.restore();
    expect(await refresher.accessToken()).toBeUndefined();
    expect(calls).toEqual([]);
  });
});

describe('a refresh that never answers does not hang the launch (T-1251)', () => {
  it('times out after 15 s, keeps the stored pair, and a signed-in session retries on the usual rule', async () => {
    vi.useFakeTimers();
    try {
      const base = fakeStore(storedPair({ accessExpiresAt: iso(START - 1000) }));
      const session = secureSession(base.store, 'install-1');
      let calls = 0;
      const fetch = ((_url: URL, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          calls += 1;
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        })) as unknown as typeof globalThis.fetch;
      const refresher = createSessionRefresher({ session, now: () => new Date(START), refresh: sdkRefresh({ baseUrl: API, fetch }) });
      let settled = false;
      void refresher.restore().then(() => (settled = true));
      await vi.advanceTimersByTimeAsync(14_000);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1_500);
      expect(settled).toBe(true);
      expect(calls).toBe(1);
      expect(session.accessToken()).toBeUndefined();
      expect(base.items.get(SESSION_KEY)).toBe(storedPair({ accessExpiresAt: iso(START - 1000) })[SESSION_KEY]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('a late refresh result is dropped when the session moved on (T-1251)', () => {
  it('a sign-in and then a sign-out during the restore: the late result signs nobody in', async () => {
    let release: () => void = () => undefined;
    const slow = new Promise<void>((r) => (release = r));
    const t = launch({
      items: storedPair({ accessExpiresAt: iso(START - 1000) }),
      answer: async (n) => {
        await slow;
        return { status: 200, body: rotated(n + 1) };
      },
    });
    const restoring = t.refresher.restore();
    await flush();
    t.session.signIn(stored({ accessToken: 'ACCESS-SECRET-9', refreshToken: 'REFRESH-SECRET-9' }));
    t.session.signOut();
    release();
    await restoring;
    await flush();
    expect(t.session.accessToken()).toBeUndefined();
    expect(t.items.has(SESSION_KEY)).toBe(false);
  });
});

describe('check asks the server at once whether the session still lives (T-1743, TST-AUTH-007)', () => {
  it('refreshes a pair that is not expiring; a good answer keeps the member in with the new pair', async () => {
    const t = launch({ items: storedPair() });
    await t.refresher.restore();
    await t.refresher.check();
    expect(t.refreshCalls.map((c) => c.authorization)).toEqual(['Bearer REFRESH-SECRET-1']);
    expect(t.session.current()).toEqual(rotated(2));
  });

  it('a refusal signs the member out; no answer keeps them in', async () => {
    const refused = launch({ items: storedPair(), answer: () => problem(401, 'UNAUTHENTICATED') });
    await refused.refresher.restore();
    await refused.refresher.check();
    expect(refused.session.current()).toBeUndefined();
    const offline = launch({ items: storedPair(), answer: () => Promise.reject(new TypeError('offline')) });
    await offline.refresher.restore();
    await expect(offline.refresher.check()).resolves.toBeUndefined();
    expect(offline.session.accessToken()).toBe('ACCESS-SECRET-1');
  });

  it('signed out, it asks nothing', async () => {
    const t = launch();
    await t.refresher.check();
    expect(t.refreshCalls).toEqual([]);
  });

  it('never two refreshes at a time: one already out is waited for, then the pair it gave is checked', async () => {
    let first!: (a: Answer) => void;
    const t = launch({ items: storedPair({ accessExpiresAt: iso(START + REFRESH_SKEW_MS + 1000) }), answer: (n) => (n === 1 ? new Promise<Answer>((r) => void (first = r)) : { status: 200, body: rotated(3) }) });
    await t.refresher.restore();
    t.clock.t += 2000;
    const call = t.callApi();
    await flush();
    const check = t.refresher.check();
    await flush();
    expect(t.refreshCalls).toHaveLength(1);
    first({ status: 200, body: rotated(2) });
    await Promise.all([call, check]);
    expect(t.refreshCalls.map((c) => c.authorization)).toEqual(['Bearer REFRESH-SECRET-1', 'Bearer REFRESH-SECRET-2']);
    expect(t.session.current()).toEqual(rotated(3));
  });
});

describe('a request that waited for a refresh goes out as the member who made it (T-2201, TST-AUTH-007, TST-PAY-005)', () => {
  const jwt = (sub: string, n: number) => `h.${btoa(JSON.stringify({ sub, n }))}.s`;
  const pairOf = (sub: string, n: number, over: Partial<TokenPair> = {}): TokenPair => ({ accessToken: jwt(sub, n), refreshToken: `REFRESH-${sub}-${n}`, accessExpiresAt: iso(START + 3_600_000), ...over });
  const A = 'member-a';
  const B = 'member-b';

  /** A launch as member A, whose refresh answers when `release` is called. */
  function held(over: Partial<TokenPair> = {}) {
    let release: () => void = () => undefined;
    const slow = new Promise<void>((r) => (release = r));
    const t = launch({
      items: { [SESSION_KEY]: JSON.stringify(pairOf(A, 1, { accessExpiresAt: iso(START + 10 * 60_000), ...over })) },
      answer: async () => {
        await slow;
        return { status: 200, body: pairOf(A, 2) };
      },
    });
    return { ...t, release: () => release() };
  }
  /** Member A is signed in, their token is about to expire, and one request waits for the refresh. */
  async function waiting() {
    const t = held();
    await t.refresher.restore();
    t.clock.t = START + 10 * 60_000 - 30_000;
    const call = t.callApi().then(
      () => 'sent' as const,
      (e: unknown) => e,
    );
    await flush();
    expect(t.refreshCalls).toHaveLength(1);
    expect(t.apiCalls).toHaveLength(0);
    return { ...t, call };
  }
  const expectNotSent = async (t: { call: Promise<unknown>; apiCalls: Seen[] }) => {
    const outcome = await t.call;
    expect(outcome).toBeInstanceOf(Error);
    expect(outcome).not.toBeInstanceOf(ApiError);
    expect(t.apiCalls).toHaveLength(0);
  };

  it('a plain refresh: the request carries the new token', async () => {
    const t = await waiting();
    t.release();
    expect(await t.call).toBe('sent');
    expect(t.apiCalls.map((c) => c.authorization)).toEqual([`Bearer ${jwt(A, 2)}`]);
  });

  it("sign-out during the refresh, then another member's sign-in: the request is not sent; the other member's own goes out as theirs", async () => {
    const t = await waiting();
    t.session.signOut();
    t.session.signIn(pairOf(B, 1));
    const theirs = t.callApi();
    t.release();
    await expectNotSent({ call: t.call, apiCalls: [] });
    await theirs;
    expect(t.apiCalls.map((c) => c.authorization)).toEqual([`Bearer ${jwt(B, 1)}`]);
  });

  it('another member signed in over the first one: the request is not sent', async () => {
    const t = await waiting();
    t.session.signIn(pairOf(B, 1));
    t.release();
    await expectNotSent(t);
  });

  it('the same member signing in again: the request carries their new token', async () => {
    const t = await waiting();
    t.session.signOut();
    t.session.signIn(pairOf(A, 7));
    t.release();
    expect(await t.call).toBe('sent');
    expect(t.apiCalls.map((c) => c.authorization)).toEqual([`Bearer ${jwt(A, 7)}`]);
  });

  it("the first request after launch waits for the restore and goes out as that session's member", async () => {
    const t = held({ accessExpiresAt: iso(START - 1000) });
    void t.refresher.restore();
    const call = t.callApi();
    t.release();
    await call;
    expect(t.apiCalls.map((c) => c.authorization)).toEqual([`Bearer ${jwt(A, 2)}`]);
  });

  it('a request made during the restore is not sent when another member has signed in by then', async () => {
    const t = held({ accessExpiresAt: iso(START - 1000) });
    void t.refresher.restore();
    const call = t.callApi().then(
      () => 'sent' as const,
      (e: unknown) => e,
    );
    await flush();
    t.session.signIn(pairOf(B, 1));
    t.release();
    await expectNotSent({ call, apiCalls: t.apiCalls });
  });
});

describe('the refresh call has the app\'s time limit too (T-2201, TST-AUTH-007)', () => {
  it('a fetch that does not heed the abort still ends at the limit', async () => {
    vi.useFakeTimers();
    try {
      expect(API_TIMEOUT_MS).toBe(30_000);
      const fetch = (() => new Promise<Response>(() => undefined)) as typeof globalThis.fetch;
      let outcome: unknown = 'waiting';
      void sdkRefresh({ baseUrl: API, fetch })('REFRESH-SECRET-1', 'install-1').then(() => (outcome = 'answered'), (e: unknown) => (outcome = e));
      await vi.advanceTimersByTimeAsync(API_TIMEOUT_MS - 1);
      expect(outcome).toBe('waiting');
      await vi.advanceTimersByTimeAsync(1);
      expect(outcome).toBeInstanceOf(Error);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
