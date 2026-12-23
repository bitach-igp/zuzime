// T-1743 (REQ-AUTH-007, TST-AUTH-007): the member's own sign-out clears the phone first and then ends the server session, whatever the
// network does. The client is a fake that records its calls and the timer is driven by hand, so nothing here waits.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '@zuz/sdk';
import { withPush, type PushRegistrar } from './push.ts';
import { SESSION_KEY, secureSession, type SecureKeyStore } from './secure-session.ts';
import { memorySession, type Session, type TokenPair } from './session.ts';
import { ANSWER_LIMIT_MS, createSignOut, REPEAT_AFTER_MS, SETTLE_LIMIT_MS, type SignOutCall } from './sign-out.ts';

const ANA = 'party-ana';
const BEN = 'party-ben';
const accessFor = (party: string, n: number) => `h.${btoa(JSON.stringify({ sub: party, n }))}.s`;
const tokens = (party: string, n = 1): TokenPair => ({ accessToken: accessFor(party, n), refreshToken: `REFRESH-SECRET-${party}-${n}`, accessExpiresAt: '2030-01-01T00:00:00.000Z' });
const ANAS = tokens(ANA).refreshToken;
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const answered = (status: number, extra: Record<string, unknown> = {}) => new ApiError(status, { type: 'about:blank', title: 'x', status, code: 'VALIDATION_FAILED', ...extra });

/** Timers that run when the test says so. */
function handTimer() {
  const waiting = new Set<{ run: () => void; ms: number }>();
  return {
    waiting,
    timer: (run: () => void, ms: number) => {
      const entry = { run, ms };
      waiting.add(entry);
      return () => void waiting.delete(entry);
    },
    /** Runs what waits for `ms`, says how many there were, and lets the promises settle. */
    async pass(ms: number): Promise<number> {
      const due = [...waiting].filter((w) => w.ms === ms);
      for (const w of due) {
        waiting.delete(w);
        w.run();
      }
      await flush();
      return due.length;
    },
  };
}

/** A signed-in member, a client that answers from `answers` in turn (204 when they run out), and the order of what happened. */
function setup(answers: (() => Promise<unknown>)[] = [], session: Session = memorySession('install-1')) {
  const order: string[] = [];
  const calls: { token: string; signal: AbortSignal }[] = [];
  const client: SignOutCall = (token, signal) => {
    order.push(session.current() ? 'call while signed in' : 'call');
    calls.push({ token, signal });
    return (answers[calls.length - 1] ?? (async () => undefined))();
  };
  const hand = handTimer();
  const recheck = vi.fn(async () => undefined);
  const signOut = createSignOut({ session, client, afterClear: () => void order.push(session.current() ? 'afterClear while signed in' : 'afterClear'), recheck, timer: hand.timer });
  session.signIn(tokens(ANA));
  return { session, signOut, calls, order, recheck, ...hand };
}

describe('sign out (T-1743, REQ-AUTH-007)', () => {
  const unhandled = vi.fn();
  beforeEach(() => {
    unhandled.mockClear();
    process.on('unhandledRejection', unhandled);
  });
  afterEach(async () => {
    await flush();
    process.off('unhandledRejection', unhandled);
    expect(unhandled).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it('signs out in the same tick, then clears the rest, then calls once with the captured refresh token', async () => {
    const s = setup();
    s.signOut();
    expect(s.session.current()).toBeUndefined();
    expect(s.order[0]).toBe('afterClear');
    await flush();
    expect(s.order).toEqual(['afterClear', 'call']);
    expect(s.calls.map((c) => c.token)).toEqual([ANAS]);
    expect(s.waiting.size).toBe(0);
  });

  it('a client that rejects, throws or never answers leaves the member signed out', async () => {
    for (const answer of [
      () => Promise.reject(new TypeError('Network request failed')),
      () => {
        throw new Error('boom');
      },
      () => new Promise<never>(() => undefined),
    ]) {
      const s = setup([answer, answer]);
      expect(() => s.signOut()).not.toThrow();
      await flush();
      expect(s.session.current()).toBeUndefined();
      expect(s.calls).toHaveLength(1);
    }
  });

  it('an `afterClear` that throws does not stop the call', async () => {
    const session = memorySession('install-1');
    session.signIn(tokens(ANA));
    const client = vi.fn<SignOutCall>(async () => undefined);
    const signOut = createSignOut({ session, client, afterClear: () => { throw new Error('boom'); }, timer: handTimer().timer });
    expect(signOut).not.toThrow();
    await flush();
    expect(client).toHaveBeenCalledTimes(1);
  });

  it('signed out already does nothing, and a second tap makes no second call', async () => {
    const s = setup();
    s.session.signOut();
    s.signOut();
    await flush();
    expect(s.order).toEqual([]);
    s.session.signIn(tokens(ANA, 2));
    s.signOut();
    s.signOut();
    await flush();
    expect(s.order).toEqual(['afterClear', 'call']);
  });

  describe('one more call when the server did not take the first', () => {
    const bad: [string, () => Promise<unknown>][] = [
      ['a 429', () => Promise.reject(answered(429))],
      ['a 500', () => Promise.reject(answered(500))],
      ['a 503', () => Promise.reject(answered(503))],
      ['no network', () => Promise.reject(new TypeError('Network request failed'))],
    ];
    for (const [name, answer] of bad) {
      it(`after ${name}: once more with the same token after the wait, and never a third time`, async () => {
        const s = setup([answer, answer, answer]);
        s.signOut();
        await flush();
        expect(s.calls).toHaveLength(1);
        expect(await s.pass(REPEAT_AFTER_MS)).toBe(1);
        expect(s.calls.map((c) => c.token)).toEqual([ANAS, ANAS]);
        await s.pass(REPEAT_AFTER_MS);
        expect(s.calls).toHaveLength(2);
        expect(s.waiting.size).toBe(0);
      });
    }

    it('after no answer within the limit: that request is dropped, then once more', async () => {
      const never = () => new Promise<never>(() => undefined);
      const s = setup([never, never]);
      s.signOut();
      await flush();
      expect(s.calls[0]!.signal.aborted).toBe(false);
      expect(await s.pass(ANSWER_LIMIT_MS)).toBe(1);
      expect(s.calls[0]!.signal.aborted).toBe(true);
      expect(s.calls).toHaveLength(1);
      await s.pass(REPEAT_AFTER_MS);
      expect(s.calls).toHaveLength(2);
      await s.pass(ANSWER_LIMIT_MS);
      expect(s.calls).toHaveLength(2);
      expect(s.waiting.size).toBe(0);
    });

    it('after a 429 that says how long: that long, at most 90 seconds; without a usable number, the usual wait', async () => {
      for (const [retryAfterSeconds, ms] of [[1, 1_000], [42, 42_000], [90, 90_000], [3_600, 90_000], [undefined, REPEAT_AFTER_MS], [0, REPEAT_AFTER_MS], [-5, REPEAT_AFTER_MS], [Number.NaN, REPEAT_AFTER_MS], ['42', REPEAT_AFTER_MS]] as const) {
        const s = setup([() => Promise.reject(answered(429, { retryAfterSeconds }))]);
        s.signOut();
        await flush();
        expect([...s.waiting].map((w) => w.ms), String(retryAfterSeconds)).toEqual([ms]);
        await s.pass(ms);
        expect(s.calls, String(retryAfterSeconds)).toHaveLength(2);
      }
    });

    it('only a 429 sets the wait', async () => {
      const s = setup([() => Promise.reject(answered(503, { retryAfterSeconds: 42 }))]);
      s.signOut();
      await flush();
      expect([...s.waiting].map((w) => w.ms)).toEqual([REPEAT_AFTER_MS]);
    });

    it('any other answer is final', async () => {
      for (const status of [204, 400, 401, 403, 404, 409, 422]) {
        const s = setup([status === 204 ? async () => undefined : () => Promise.reject(answered(status))]);
        s.signOut();
        await flush();
        expect(s.calls, String(status)).toHaveLength(1);
        expect(s.waiting.size, String(status)).toBe(0);
      }
    });
  });

  // The server ends every session the token's member has on this device, and no other member's (T-1742).
  describe('a sign-in meanwhile', () => {
    const offline = () => Promise.reject(new TypeError('Network request failed'));

    it('of the same member: no further call, so the new session stays', async () => {
      const s = setup([offline]);
      s.signOut();
      await flush();
      s.session.signIn(tokens(ANA, 2));
      await s.pass(REPEAT_AFTER_MS);
      expect(s.calls).toHaveLength(1);
      expect(s.session.current()).toEqual(tokens(ANA, 2));
    });

    it('that names no member counts as the same one', async () => {
      const s = setup([offline]);
      s.signOut();
      await flush();
      s.session.signIn({ ...tokens(ANA, 2), accessToken: 'opaque' });
      await s.pass(REPEAT_AFTER_MS);
      expect(s.calls).toHaveLength(1);
    });

    it('of another member: the call still carries the first member\'s token, and the new session stays', async () => {
      const s = setup([offline]);
      s.signOut();
      await flush();
      s.session.signIn(tokens(BEN));
      await s.pass(REPEAT_AFTER_MS);
      expect(s.calls.map((c) => c.token)).toEqual([ANAS, ANAS]);
      expect(s.session.current()).toEqual(tokens(BEN));
    });
  });

  // A call already out may end the session of a member who is back, so the app asks at once whether that session still lives.
  describe('a sign-in while a call is out', () => {
    /** A client answer that the test gives when it says so. */
    function held() {
      let settle!: (outcome: Promise<unknown>) => void;
      const answer = new Promise<unknown>((resolve) => void (settle = resolve));
      answer.catch(() => undefined); // one that no call asked for
      return { answer: () => answer, settle };
    }
    const outcomes: [string, () => Promise<unknown>][] = [
      ['a 204', async () => undefined],
      ['a 401', () => Promise.reject(answered(401))],
      ['a 503', () => Promise.reject(answered(503))],
      ['no network', () => Promise.reject(new TypeError('Network request failed'))],
    ];
    for (const [name, outcome] of outcomes) {
      it(`of the same member, the first call ending in ${name}: one check once it has ended, and no repeat`, async () => {
        const first = held();
        const s = setup([first.answer]);
        s.signOut();
        await flush();
        s.session.signIn(tokens(ANA, 2));
        await flush();
        expect(s.recheck).not.toHaveBeenCalled();
        first.settle(outcome());
        await flush();
        expect(s.recheck).toHaveBeenCalledTimes(1);
        expect(s.waiting.size).toBe(0);
        expect(s.calls).toHaveLength(1);
      });

      it(`of the same member while the repeat is out, ending in ${name}: one check`, async () => {
        const second = held();
        const s = setup([() => Promise.reject(answered(503)), second.answer]);
        s.signOut();
        await flush();
        await s.pass(REPEAT_AFTER_MS);
        s.session.signIn(tokens(ANA, 2));
        await flush();
        expect(s.recheck).not.toHaveBeenCalled();
        second.settle(outcome());
        await flush();
        expect(s.recheck).toHaveBeenCalledTimes(1);
        expect(s.calls).toHaveLength(2);
        expect(s.waiting.size).toBe(0);
      });
    }

    it('of the same member, the call dropped at the limit: one check', async () => {
      const s = setup([() => new Promise<never>(() => undefined)]);
      s.signOut();
      await flush();
      s.session.signIn(tokens(ANA, 2));
      await s.pass(ANSWER_LIMIT_MS);
      expect(s.recheck).toHaveBeenCalledTimes(1);
      expect(s.waiting.size).toBe(0);
    });

    it('of another member, or of nobody: no check', async () => {
      for (const next of [tokens(BEN), undefined]) {
        for (const [name, outcome] of outcomes) {
          const [first, second] = [held(), held()];
          const s = setup([first.answer, second.answer]);
          s.signOut();
          await flush();
          if (next) s.session.signIn(next);
          first.settle(outcome());
          await flush();
          await s.pass(REPEAT_AFTER_MS);
          second.settle(outcome());
          await flush();
          expect(s.recheck, name).not.toHaveBeenCalled();
        }
      }
    });

    it('a check that rejects or throws, or none at all (web), changes nothing', async () => {
      for (const recheck of [() => Promise.reject(new Error('boom')), () => { throw new Error('boom'); }, undefined]) {
        const session = memorySession('install-1');
        session.signIn(tokens(ANA));
        const first = held();
        const signOut = createSignOut({ session, client: first.answer, afterClear: () => undefined, timer: handTimer().timer, ...(recheck ? { recheck } : {}) });
        signOut();
        await flush();
        session.signIn(tokens(ANA, 2));
        first.settle(Promise.resolve());
        await flush();
        expect(session.current()).toEqual(tokens(ANA, 2));
      }
    });
  });

  describe('with a push registration in flight', () => {
    function phone() {
      let finish!: () => void;
      const register = vi.fn<PushRegistrar['register']>(() => new Promise<void>((resolve) => void (finish = resolve)));
      const remove = vi.fn<PushRegistrar['remove']>(async () => undefined);
      const session = withPush(memorySession('install-1'), { register, remove }, { token: async () => 'ExponentPushToken[SECRET]', onTokenChange: () => () => undefined });
      return { ...setup([], session), register, remove, finish: () => finish() };
    }

    it('the call waits for it, and no separate removal is sent', async () => {
      const s = phone();
      await flush();
      expect(s.register).toHaveBeenCalledTimes(1);
      s.signOut();
      expect(s.session.current()).toBeUndefined();
      await flush();
      expect(s.calls).toHaveLength(0);
      s.finish();
      await flush();
      expect(s.calls.map((c) => c.token)).toEqual([ANAS]);
      expect(s.remove).not.toHaveBeenCalled();
      expect(s.waiting.size).toBe(0);
    });

    it('one that never answers holds the call no longer than the limit', async () => {
      const s = phone();
      await flush();
      s.signOut();
      await flush();
      expect(await s.pass(SETTLE_LIMIT_MS)).toBe(1);
      expect(s.calls).toHaveLength(1);
    });

    it('a sign-in of the same member before it settles: no call at all', async () => {
      const s = phone();
      await flush();
      s.signOut();
      s.session.signIn(tokens(ANA, 2));
      await s.pass(SETTLE_LIMIT_MS);
      expect(s.calls).toHaveLength(0);
    });
  });

  it('the pair is gone from the secure store, before and after a call that fails', async () => {
    const items = new Map<string, string>();
    const store: SecureKeyStore = { WHEN_UNLOCKED_THIS_DEVICE_ONLY: 6, getItem: (k) => items.get(k) ?? null, setItem: (k, v) => void items.set(k, v), deleteItemAsync: async (k) => void items.delete(k) };
    const s = setup([() => Promise.reject(answered(503)), () => Promise.reject(answered(503))], secureSession(store, 'install-1'));
    expect(items.has(SESSION_KEY)).toBe(true);
    s.signOut();
    await flush();
    expect([...items]).toEqual([]);
    await s.pass(REPEAT_AFTER_MS);
    expect(s.calls).toHaveLength(2);
    expect([...items]).toEqual([]);
  });

  it('nothing is written to the console', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
    for (const answer of [async () => undefined, () => Promise.reject(answered(503)), () => Promise.reject(new TypeError(ANAS))]) {
      const s = setup([answer, answer]);
      s.signOut();
      await flush();
      await s.pass(REPEAT_AFTER_MS);
    }
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });
});
