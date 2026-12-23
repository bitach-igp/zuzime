// T-1255 (no TST id: no REQ covers push registration): the push token is registered after sign-in and removed on sign-out through a
// `PushRegistrar`, and none of it can block, delay or break either. The push source and the registrar are fakes that record what they are asked.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { withPush, type PushRegistrar, type PushSource } from './push.ts';
import { createSessionRefresher } from './session-refresh.ts';
import { memorySession, type TokenPair } from './session.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const PUSH_TOKEN = 'ExponentPushToken[SECRET-PUSH-TOKEN-1]';
const tokens = (n: number): TokenPair => ({ accessToken: `ACCESS-SECRET-${n}`, refreshToken: `REFRESH-SECRET-${n}`, accessExpiresAt: '2026-12-08T10:00:00.000Z' });
/** Lets every promise already queued settle. */
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function fakeRegistrar(over: { register?: PushRegistrar['register']; remove?: PushRegistrar['remove'] } = {}) {
  const calls: { method: 'register' | 'remove'; arg: string }[] = [];
  const registrar: PushRegistrar = {
    register: over.register ?? (async (t) => void calls.push({ method: 'register', arg: t })),
    remove: over.remove ?? (async (a) => void calls.push({ method: 'remove', arg: a })),
  };
  return { registrar, calls };
}

function fakePush(token: () => Promise<string | undefined> = async () => PUSH_TOKEN) {
  const listeners = new Set<() => void>();
  const asked = vi.fn(token);
  const push: PushSource = {
    token: asked,
    onTokenChange: (l) => {
      listeners.add(l);
      return () => void listeners.delete(l);
    },
  };
  return { push, asked, changed: () => listeners.forEach((l) => l()), listeners };
}

afterEach(() => vi.restoreAllMocks());

describe('registered after sign-in (T-1255 a)', () => {
  it('signIn registers the push token once, and the session holds the new tokens at once', async () => {
    const { registrar, calls } = fakeRegistrar();
    const { push, asked } = fakePush();
    const session = withPush(memorySession('install-1'), registrar, push);
    session.signIn(tokens(1));
    expect(session.accessToken()).toBe('ACCESS-SECRET-1');
    await flush();
    expect(asked).toHaveBeenCalledTimes(1);
    expect(calls).toEqual([{ method: 'register', arg: PUSH_TOKEN }]);
  });

  it('a sign-in while already signed in (the refresh rotating the pair) registers nothing new', async () => {
    const { registrar, calls } = fakeRegistrar();
    const session = withPush(memorySession('install-1'), registrar, fakePush().push);
    session.signIn(tokens(1));
    await flush();
    session.signIn(tokens(2));
    await flush();
    expect(session.accessToken()).toBe('ACCESS-SECRET-2');
    expect(calls.filter((c) => c.method === 'register')).toHaveLength(1);
  });

  it('a later sign-in after a sign-out registers again', async () => {
    const { registrar, calls } = fakeRegistrar();
    const session = withPush(memorySession('install-1'), registrar, fakePush().push);
    session.signIn(tokens(1));
    await flush();
    session.signOut();
    await flush();
    session.signIn(tokens(2));
    await flush();
    expect(calls.map((c) => c.method)).toEqual(['register', 'remove', 'register']);
  });

  it('no token (denied, no project id) means no registrar call and no removal at sign-out', async () => {
    const { registrar, calls } = fakeRegistrar();
    const session = withPush(memorySession('install-1'), registrar, fakePush(async () => undefined).push);
    session.signIn(tokens(1));
    await flush();
    session.signOut();
    await flush();
    expect(calls).toEqual([]);
  });

  it('signing out before the token arrives registers nothing and removes nothing', async () => {
    const { registrar, calls } = fakeRegistrar();
    let arrive!: (t: string) => void;
    const { push } = fakePush(() => new Promise<string>((resolve) => void (arrive = resolve)));
    const session = withPush(memorySession('install-1'), registrar, push);
    session.signIn(tokens(1));
    await flush();
    session.signOut();
    arrive(PUSH_TOKEN);
    await flush();
    expect(calls).toEqual([]);
  });

  it('a refresh rotating the pair while the token is pending keeps the registration: exactly one register', async () => {
    const { registrar, calls } = fakeRegistrar();
    let arrive!: (t: string) => void;
    const { push } = fakePush(() => new Promise<string>((resolve) => void (arrive = resolve)));
    const session = withPush(memorySession('install-1'), registrar, push);
    session.signIn(tokens(1));
    await flush();
    session.signIn(tokens(2));
    arrive(PUSH_TOKEN);
    await flush();
    expect(session.accessToken()).toBe('ACCESS-SECRET-2');
    expect(calls).toEqual([{ method: 'register', arg: PUSH_TOKEN }]);
  });

  it('a sign-in that is replaced before the token arrives does not register for the old sign-in', async () => {
    const { registrar, calls } = fakeRegistrar();
    const arrivals: ((t: string) => void)[] = [];
    const { push } = fakePush(() => new Promise<string>((resolve) => void arrivals.push(resolve)));
    const session = withPush(memorySession('install-1'), registrar, push);
    session.signIn(tokens(1));
    session.signOut();
    session.signIn(tokens(2));
    arrivals.forEach((arrive) => arrive(PUSH_TOKEN));
    await flush();
    expect(calls.filter((c) => c.method === 'register')).toHaveLength(1);
  });

  it('passes the rest of the session through untouched', () => {
    const inner = memorySession('install-9');
    const session = withPush(inner, fakeRegistrar().registrar, fakePush().push);
    session.setOtpSession('otp-1');
    expect(session.otpSession()).toBe('otp-1');
    expect(session.deviceId()).toBe('install-9');
    session.signIn({ ...tokens(1), restrictedUntil: '2026-12-09T00:00:00.000Z' });
    expect(session.restrictedUntil()).toBe('2026-12-09T00:00:00.000Z');
    expect(session.current()).toEqual({ ...tokens(1), restrictedUntil: '2026-12-09T00:00:00.000Z' });
    expect(session.generation()).toBe(inner.generation());
    expect(session.stored()).toBeUndefined();
  });
});

describe('removed on sign-out (T-1255 b)', () => {
  it('clears the session first, then removes with the access token captured before the clear', async () => {
    const seen: { signedOutAtCall: boolean; arg: string }[] = [];
    const inner = memorySession('install-1');
    const { registrar } = fakeRegistrar({ remove: async (a) => void seen.push({ signedOutAtCall: inner.accessToken() === undefined, arg: a }) });
    const session = withPush(inner, registrar, fakePush().push);
    session.signIn(tokens(1));
    await flush();
    session.signOut();
    expect(session.accessToken()).toBeUndefined();
    await flush();
    expect(seen).toEqual([{ signedOutAtCall: true, arg: 'ACCESS-SECRET-1' }]);
  });

  it('a removal that fails is swallowed and sign-out is not blocked', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    const session = withPush(memorySession('install-1'), fakeRegistrar({ remove: () => Promise.reject(new Error('offline')) }).registrar, fakePush().push);
    session.signIn(tokens(1));
    await flush();
    expect(() => session.signOut()).not.toThrow();
    expect(session.accessToken()).toBeUndefined();
    await flush();
    process.off('unhandledRejection', unhandled);
    expect(unhandled).not.toHaveBeenCalled();
  });

  it('a removal that throws at once is swallowed too', async () => {
    const throwing = fakeRegistrar({
      remove: () => {
        throw new Error('boom');
      },
    });
    const session = withPush(memorySession('install-1'), throwing.registrar, fakePush().push);
    session.signIn(tokens(1));
    await flush();
    expect(() => session.signOut()).not.toThrow();
    expect(session.accessToken()).toBeUndefined();
  });

  it('a removal that never answers does not hold sign-out', async () => {
    const session = withPush(memorySession('install-1'), fakeRegistrar({ remove: () => new Promise<void>(() => undefined) }).registrar, fakePush().push);
    session.signIn(tokens(1));
    await flush();
    session.signOut();
    expect(session.accessToken()).toBeUndefined();
  });

  it('signing out when signed out calls nothing', async () => {
    const { registrar, calls } = fakeRegistrar();
    const session = withPush(memorySession('install-1'), registrar, fakePush().push);
    session.signOut();
    await flush();
    expect(calls).toEqual([]);
  });

  it('signing out while the registration is still in flight removes once it has settled', async () => {
    const order: string[] = [];
    let finish!: () => void;
    const { registrar } = fakeRegistrar({
      register: () => new Promise<void>((resolve) => void (finish = () => (order.push('registered'), resolve()))),
      remove: async () => void order.push('removed'),
    });
    const session = withPush(memorySession('install-1'), registrar, fakePush().push);
    session.signIn(tokens(1));
    await flush();
    session.signOut();
    await flush();
    expect(order).toEqual([]);
    finish();
    await flush();
    expect(order).toEqual(['registered', 'removed']);
  });
});

describe("the member's own sign-out (T-1743, REQ-AUTH-007)", () => {
  it('clears at once and answers when the registration in flight has settled', async () => {
    let finish!: () => void;
    const { registrar } = fakeRegistrar({ register: () => new Promise<void>((resolve) => void (finish = resolve)) });
    const session = withPush(memorySession('install-1'), registrar, fakePush().push);
    session.signIn(tokens(1));
    await flush();
    const settled = vi.fn();
    void session.leave().then(settled);
    expect(session.accessToken()).toBeUndefined();
    await flush();
    expect(settled).not.toHaveBeenCalled();
    finish();
    await flush();
    expect(settled).toHaveBeenCalledTimes(1);
  });

  it('answers with nothing in flight, and after a registration that failed', async () => {
    const quiet = withPush(memorySession('install-1'), fakeRegistrar().registrar, fakePush(async () => undefined).push);
    quiet.signIn(tokens(1));
    await expect(quiet.leave()).resolves.toBeUndefined();
    const failed = withPush(memorySession('install-1'), fakeRegistrar({ register: () => Promise.reject(new Error('offline')) }).registrar, fakePush().push);
    failed.signIn(tokens(1));
    await flush();
    await expect(failed.leave()).resolves.toBeUndefined();
  });

  it('sends no separate removal; a session that ends another way (a refused refresh) still does', async () => {
    const { registrar, calls } = fakeRegistrar();
    const session = withPush(memorySession('install-1'), registrar, fakePush().push);
    session.signIn(tokens(1));
    await flush();
    await session.leave();
    await flush();
    expect(calls.map((c) => c.method)).toEqual(['register']);
    session.signIn(tokens(2));
    await flush();
    const refresher = createSessionRefresher({ session, now: () => new Date('2026-12-08T10:00:00.000Z'), refresh: () => Promise.reject(Object.assign(new Error('refused'), { status: 401 })) });
    await refresher.accessToken();
    await flush();
    expect(session.current()).toBeUndefined();
    expect(calls.map((c) => c.method)).toEqual(['register', 'register', 'remove']);
    expect(calls.at(-1)!.arg).toBe('ACCESS-SECRET-2');
  });

  it('a push token that arrives after it is not registered', async () => {
    const { registrar, calls } = fakeRegistrar();
    let arrive!: (t: string) => void;
    const session = withPush(memorySession('install-1'), registrar, fakePush(() => new Promise<string>((resolve) => void (arrive = resolve))).push);
    session.signIn(tokens(1));
    await flush();
    await session.leave();
    arrive(PUSH_TOKEN);
    await flush();
    expect(calls).toEqual([]);
  });
});

describe('a failure to register never blocks sign-in (T-1255 e)', () => {
  it('a registrar that rejects or throws, or a source that rejects, throws or never answers, leaves the sign-in done', async () => {
    const registrars = [
      fakeRegistrar({ register: () => Promise.reject(new Error('Not available in this build yet')) }).registrar,
      fakeRegistrar({
        register: () => {
          throw new Error('boom');
        },
      }).registrar,
    ];
    const sources = [
      fakePush(() => Promise.reject(new Error('no'))).push,
      fakePush(() => {
        throw new Error('no');
      }).push,
      fakePush(() => new Promise<string>(() => undefined)).push,
    ];
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    for (const registrar of registrars) {
      const session = withPush(memorySession('install-1'), registrar, fakePush().push);
      expect(() => session.signIn(tokens(1))).not.toThrow();
      expect(session.accessToken()).toBe('ACCESS-SECRET-1');
    }
    for (const push of sources) {
      const session = withPush(memorySession('install-1'), fakeRegistrar().registrar, push);
      expect(() => session.signIn(tokens(1))).not.toThrow();
      expect(session.accessToken()).toBe('ACCESS-SECRET-1');
      expect(() => session.signOut()).not.toThrow();
    }
    await flush();
    process.off('unhandledRejection', unhandled);
    expect(unhandled).not.toHaveBeenCalled();
  });
});

describe('a token change (T-1255 c)', () => {
  it('re-registers while signed in', async () => {
    const { registrar, calls } = fakeRegistrar();
    const { push, changed } = fakePush();
    const session = withPush(memorySession('install-1'), registrar, push);
    session.signIn(tokens(1));
    await flush();
    changed();
    await flush();
    expect(calls.filter((c) => c.method === 'register')).toHaveLength(2);
  });

  it('is ignored while signed out, before sign-in and after sign-out', async () => {
    const { registrar, calls } = fakeRegistrar();
    const { push, changed, asked } = fakePush();
    const session = withPush(memorySession('install-1'), registrar, push);
    changed();
    await flush();
    expect(asked).not.toHaveBeenCalled();
    session.signIn(tokens(1));
    await flush();
    session.signOut();
    await flush();
    const before = calls.length;
    const askedBefore = asked.mock.calls.length;
    changed();
    await flush();
    expect(calls).toHaveLength(before);
    expect(asked).toHaveBeenCalledTimes(askedBefore);
  });

  it('a failing re-registration is swallowed', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    const { push, changed } = fakePush();
    const session = withPush(memorySession('install-1'), fakeRegistrar({ register: () => Promise.reject(new Error('offline')) }).registrar, push);
    session.signIn(tokens(1));
    await flush();
    changed();
    await flush();
    process.off('unhandledRejection', unhandled);
    expect(unhandled).not.toHaveBeenCalled();
    expect(session.accessToken()).toBe('ACCESS-SECRET-1');
  });
});

describe('the token stays out of every log (T-1255 d)', () => {
  it('writes nothing to the console through sign-in, a change, a failure and sign-out', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
    const { push, changed } = fakePush();
    const session = withPush(memorySession('install-1'), fakeRegistrar({ register: () => Promise.reject(new Error('offline')), remove: () => Promise.reject(new Error('offline')) }).registrar, push);
    session.signIn(tokens(1));
    await flush();
    changed();
    await flush();
    session.signOut();
    await flush();
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });

  it('the module never logs, throws a new error or builds a route', () => {
    const code = readFileSync(path.resolve(here, 'push.ts'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    expect(code).not.toMatch(/console\.|new Error|throw |href|router|fetch\(/);
  });
});
