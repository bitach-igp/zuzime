// The member's own sign-out (T-1743, REQ-AUTH-007). The phone is cleared first and in the same tick, so it works offline; then the server
// session is ended with the refresh token captured before the clear. A session that ends another way (a refused refresh) does not come here.
//
// - The screen never waits for the server, and nothing the call does (reject, throw, never answer) reaches the member.
// - A push registration in flight settles first, for at most `SETTLE_LIMIT_MS`: a later one carries an access token the server then refuses.
// - A 429, a 5xx or no answer is tried once more, while the app is open; after a 429 the wait is the one the answer names. Every other
//   answer is final.
// - The server ends every session of the token's member on this device (T-1742), so no call leaves once that member has signed in here
//   again. One already on its way may end the new session too: when that call has ended and the member is back, `recheck` asks at once
//   whether the session still lives, and a refusal leads to sign-in. Another member's session is never touched.
//
// The token lives in the call alone: it is not stored, not logged and not part of an error.
import { createContext, useContext } from 'react';
import { errorIs, problemOf, subjectOf } from './api.ts';
import type { PushSession } from './push.ts';
import type { Session, TokenPair } from './session.ts';

/** How long the server call waits for a push registration in flight. */
export const SETTLE_LIMIT_MS = 5_000;
/** A call that has not answered by now is dropped and counts as no answer. */
export const ANSWER_LIMIT_MS = 15_000;
/** The wait before the one repeat, unless a 429 names its own. */
export const REPEAT_AFTER_MS = 3_000;
/** The longest wait a 429 can ask for. */
export const REPEAT_LIMIT_MS = 90_000;

/** One `signOut` operation with this refresh token as the bearer. Rejects with an error carrying `status` when the server refused. */
export type SignOutCall = (refreshToken: string, signal: AbortSignal) => Promise<unknown>;

/** Runs `run` after `ms`; the function it returns cancels that. */
export type Timer = (run: () => void, ms: number) => () => void;

const realTimer: Timer = (run, ms) => {
  const id = setTimeout(run, ms);
  return () => clearTimeout(id);
};

export interface SignOutOptions {
  /** `leave` is there on a phone, where the push token follows the session (`withPush`). */
  session: Pick<Session, 'current' | 'signOut'> & Partial<Pick<PushSession, 'leave'>>;
  client: SignOutCall;
  /** Drops what else belongs to the session, right after it is cleared. */
  afterClear: () => void;
  /** Finds out whether the session signed in now still lives (`SessionRefresher.check`). Absent on web, where nothing refreshes. */
  recheck?: (() => Promise<unknown>) | undefined;
  timer?: Timer;
}

/** The server did not take the call: too many, its own failure, or no answer at all. */
function notTaken(e: unknown): boolean {
  const status = typeof e === 'object' && e !== null ? (e as { status?: unknown }).status : undefined;
  return typeof status !== 'number' || status === 429 || status >= 500;
}

/** The wait before the repeat: what a 429 says, within the limit, or the usual one. */
function repeatAfter(e: unknown): number {
  const seconds = errorIs(e, { status: 429 }) ? problemOf(e)?.['retryAfterSeconds'] : undefined;
  return typeof seconds === 'number' && seconds > 0 ? Math.min(seconds * 1000, REPEAT_LIMIT_MS) : REPEAT_AFTER_MS;
}

export function createSignOut({ session, client, afterClear, recheck, timer = realTimer }: SignOutOptions): () => void {
  /** Whether the member of `left` is signed in here again; a token that names no one counts as theirs. */
  const isBack = (left: TokenPair): boolean => {
    const now = session.current();
    if (!now) return false;
    const [was, is] = [subjectOf(left.accessToken), subjectOf(now.accessToken)];
    return was === undefined || is === undefined || was === is;
  };

  /** One request; the wait before its repeat, or undefined when the answer is final. Never rejects. */
  const request = (refreshToken: string): Promise<number | undefined> =>
    new Promise((resolve) => {
      const abort = new AbortController();
      const cancel = timer(() => {
        resolve(REPEAT_AFTER_MS);
        abort.abort();
      }, ANSWER_LIMIT_MS);
      const done = (wait: number | undefined) => {
        cancel();
        resolve(wait);
      };
      void (async () => client(refreshToken, abort.signal))().then(
        () => done(undefined),
        (e: unknown) => done(notTaken(e) ? repeatAfter(e) : undefined),
      );
    });

  /** One call unless the member is back, and the check when they are back by its end: then there is no repeat. */
  const call = async (left: TokenPair): Promise<number | undefined> => {
    if (isBack(left)) return undefined;
    const wait = await request(left.refreshToken);
    if (!isBack(left)) return wait;
    try {
      await recheck?.();
    } catch {
      // the new session stays as it is; its next refresh finds out
    }
    return undefined;
  };

  const endOnServer = async (left: TokenPair, settled: Promise<void> | undefined): Promise<void> => {
    if (settled) {
      await new Promise<void>((resolve) => {
        const cancel = timer(resolve, SETTLE_LIMIT_MS);
        void settled.then(() => (cancel(), resolve()));
      });
    }
    const wait = await call(left);
    if (wait === undefined) return;
    await new Promise<void>((resolve) => void timer(resolve, wait));
    await call(left);
  };

  return () => {
    const left = session.current();
    if (!left) return;
    const settled = session.leave ? session.leave() : void session.signOut();
    try {
      afterClear();
    } catch {
      // the member is signed out already; the server is still told
    }
    void endOnServer(left, settled);
  };
}

const unprovided = (): void => {
  throw new Error('SignOutProvider is missing');
};
export const SignOutContext = createContext<() => void>(unprovided);
export const SignOutProvider = SignOutContext.Provider;
/** The one sign-out action the screens share. Without a provider it throws when it is used, not when the screen renders. */
export const useSignOut = (): (() => void) => useContext(SignOutContext);
