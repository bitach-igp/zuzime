// Restore the stored session on launch and refresh it before it expires (T-1251, REQ-AUTH-007).
//
// - `restore()` reads the pair a previous launch left (`session.stored()`): a still-valid access token signs in with no network call;
//   one past `accessExpiresAt`, or within `REFRESH_SKEW_MS` of it, makes one `refreshToken` call and signs in with the new pair.
// - `accessToken()` is the SDK's `getAccessToken`: a call made within the skew of expiry refreshes first. The refresh is single-flight,
//   so ten concurrent calls cause one `refreshToken` call and all carry the new token.
// - A refused refresh (401 or 403, which includes reuse of a rotated token: the server then revokes the family) signs the member out
//   and clears the stored pair; the install id is kept. A network error or a 5xx keeps the stored pair and signs no one out; it never
//   loops: a launch restores once, and a session retries no sooner than `RETRY_AFTER_MS` later, but for
//   `check()`, which asks once when it is called.
// - The new pair goes through `session.signIn`, which writes the rotated refresh token to the store before the new access token is in
//   memory, so a crash between the two cannot leave the old, spent refresh token stored.
//
// - A request goes out as the member signed in when it was made, or, during the launch restore, as that session's member (T-2201).
//   When another member is signed in by the time its token is ready, it throws and is not sent: no answer, so its key is kept.
//
// No token is passed to `console`, an error message or a route: every failure is swallowed into a state, never rethrown.
import { createClient } from '@zuz/sdk';
import { subjectOf } from './api.ts';
import type { Now } from './clock.ts';
import type { Session, TokenPair } from './session.ts';

/** The longest any call of the app waits for its answer (T-2201); a screen that sets a shorter limit of its own still ends first. */
export const API_TIMEOUT_MS = 30_000;
/** A token this close to its expiry (or past it) is refreshed before use. */
export const REFRESH_SKEW_MS = 60_000;
/** A refresh that has not answered by now is a failed one (a dead network must not hang the launch). */
export const REFRESH_TIMEOUT_MS = 15_000;
/** After a refresh failed for a reason that is not a refusal, a signed-in session waits this long before trying again. */
export const RETRY_AFTER_MS = 30_000;

/** One `refreshToken` call: the refresh token as the bearer and the install id in the body. Rejects with an error carrying `status` on a refusal. */
export type RefreshCall = (refreshToken: string, deviceId: string) => Promise<TokenPair>;

export interface SessionRefresher {
  /** Launch: sign in from the stored pair, refreshing it first when it is expiring. Resolves once, never rejects. */
  restore(): Promise<void>;
  /**
   * The access token to send: refreshed first when within the skew of expiry; undefined while signed out. Rejects only when another
   * member than the one who asked is signed in by the time it is ready: the request is then not sent.
   */
  accessToken(): Promise<string | undefined>;
  /** Refreshes now, however long the pair still has (T-1743), so a session the server has ended signs the member out at once. Never rejects. */
  check(): Promise<void>;
}

export interface RefresherOptions {
  session: Session;
  now: Now;
  refresh: RefreshCall;
  /** Called after a refused refresh signed the member out, so the layout can send them to sign-in. */
  onSignedOut?: () => void;
}

/** `refreshToken` through the SDK, over its own client so the bearer is the refresh token and never the access token. */
export function sdkRefresh(options: { baseUrl: string; fetch?: typeof fetch | undefined }): RefreshCall {
  return async (refreshToken, deviceId) => {
    const client = createClient({ baseUrl: options.baseUrl, timeoutMs: API_TIMEOUT_MS, getAccessToken: () => refreshToken, ...(options.fetch ? { fetch: options.fetch } : {}) });
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), REFRESH_TIMEOUT_MS);
    let pair;
    try {
      pair = await client.post('/auth/token/refresh', { body: { deviceId }, signal: abort.signal });
    } finally {
      clearTimeout(timer);
    }
    // A 200 that is not a token pair is a failed refresh, not a sign-in.
    if (typeof pair?.accessToken !== 'string' || typeof pair.refreshToken !== 'string' || typeof pair.accessExpiresAt !== 'string') throw new Error('Refresh answered without a token pair');
    return { accessToken: pair.accessToken, refreshToken: pair.refreshToken, accessExpiresAt: pair.accessExpiresAt, ...(pair.restrictedUntil ? { restrictedUntil: pair.restrictedUntil } : {}) };
  };
}

/** The server said no to this refresh token: unauthenticated (including a reused one) or forbidden. */
function refused(e: unknown): boolean {
  const status = typeof e === 'object' && e !== null ? (e as { status?: unknown }).status : undefined;
  return status === 401 || status === 403;
}

export function createSessionRefresher({ session, now, refresh, onSignedOut }: RefresherOptions): SessionRefresher {
  let restoring: Promise<void> | undefined;
  let flight: Promise<void> | undefined;
  let retryAt = 0;

  /** Expired, within the skew of expiring, or an expiry that is not a date: refresh it. */
  const expiring = (pair: TokenPair): boolean => {
    const at = Date.parse(pair.accessExpiresAt);
    return Number.isNaN(at) || at - now().getTime() <= REFRESH_SKEW_MS;
  };

  /** Whether the session is still as this refresh found it: any sign-in or sign-out since (the generation moved) means the answer is stale. */
  const unchanged = (began: number): boolean => session.generation() === began;

  /** The one refresh in flight; a caller that arrives meanwhile joins it. */
  const run = (pair: TokenPair): Promise<void> => {
    const began = session.generation();
    flight ??= (async () => {
      try {
        let next: TokenPair;
        try {
          next = await refresh(pair.refreshToken, session.deviceId());
        } catch (e) {
          if (!unchanged(began)) return;
          if (refused(e)) {
            session.signOut();
            try {
              onSignedOut?.();
            } catch {
              // a listener that throws must not break the sign-out
            }
          } else {
            retryAt = now().getTime() + RETRY_AFTER_MS;
          }
          return;
        }
        // A member who signed in, or out, while this was in flight keeps what they did.
        if (unchanged(began)) session.signIn(next);
      } finally {
        flight = undefined;
      }
    })();
    return flight;
  };

  return {
    restore() {
      restoring ??= (async () => {
        const kept = session.stored();
        if (!kept || session.current()) return;
        if (expiring(kept)) await run(kept);
        else session.signIn(kept);
      })();
      return restoring;
    },
    async accessToken() {
      // Read as the request is made. `stored()` holds the launch's pair until the first sign-in or sign-out.
      const askedBy = subjectOf((session.current() ?? session.stored())?.accessToken);
      await restoring;
      await flight;
      const current = session.current();
      if (!current) return undefined;
      if (expiring(current) && now().getTime() >= retryAt) await run(current);
      const token = session.accessToken();
      if (askedBy !== undefined && token !== undefined && subjectOf(token) !== askedBy) throw new Error('The member who made this request is no longer the one signed in');
      return token;
    },
    async check() {
      await restoring;
      // A refresh already out may have been answered before what this check is about.
      await flight;
      const current = session.current();
      if (current) await run(current);
    },
  };
}
