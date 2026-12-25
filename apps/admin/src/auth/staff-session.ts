// The staff passkey session, server side (T-1490, ADR-020 section 3): the `__Host-zuz_admin_staff` cookie holds the session secret and the
// proxy resolves it through `GET /admin/auth/session` on every gated page request. Nothing here logs the secret or the assertion.
import { ApiError, createClient } from '@zuz/sdk';
import { API_TIMEOUT_MS, panelClock } from '../data/http.ts';
import { consoleAssertion, type ConsoleSigner } from './console-assertion.ts';

/** The cookie's base name. The name on the wire comes from `cookieName`; a cookie under the bare base name is never read outside a local console (T-1510). */
export const STAFF_SESSION_COOKIE_BASE = 'zuz_admin_staff';

/**
 * Every cookie this console owns is `__Host-` prefixed (Secure, path `/`, no `Domain`: the browser enforces all three) except on a local console,
 * whose plain http origin cannot carry a `__Host-` cookie. A cookie under the old, bare name outside local is not read, so a person signs in again (T-1510).
 */
export const cookieName = (base: string, environment: string): string => (environment === 'local' ? base : `__Host-${base}`);
export const STAFF_SESSION_HEADER = 'x-staff-session';

export interface StaffSession {
  readonly sessionId: string;
  readonly staffId: string;
  readonly displayName: string;
  readonly roles: readonly string[];
  readonly expiresAt: string;
}

/** What the proxy asks: the cookie's secret and the browser's address; `'signed_out'` when the API says the session is not live. */
export type StaffResolver = (secret: string, clientIp: string | undefined) => Promise<StaffSession | 'signed_out'>;

/**
 * The clock every console assertion is signed at (T-1688): the sign-in relay, sign-out and the proxy's session lookup. The API verifies it at its own clock
 * with a 60 s maximum age and no tolerance, so a console signing at real time is refused once the demo moves that clock. With `ADMIN_CLOCK_URL` (the config
 * accepts it for ADMIN_ENVIRONMENT=local only) the shared clock is read from the simulator panel before each signature, as the staff tokens already are;
 * without it nothing is passed and the signer's default, real time, stands. A panel that does not answer throws: nothing is sent at a time the API would refuse.
 */
export const assertionClock = (cfg: { ADMIN_CLOCK_URL?: string | undefined }): { now?: () => Promise<Date> } => (cfg.ADMIN_CLOCK_URL ? { now: panelClock(cfg.ADMIN_CLOCK_URL) } : {});

export interface StaffSessionApi {
  /** The market API's base URL with its `/v1` prefix. */
  readonly baseUrl: string;
  readonly signer: ConsoleSigner;
  readonly fetch?: typeof fetch | undefined;
  /** When the assertion is signed: the real clock unless the console shares the demo's (`panelClock`, local only). */
  readonly now?: (() => Date | Promise<Date>) | undefined;
}

const isSession = (v: unknown): v is StaffSession => {
  if (v === null || typeof v !== 'object') return false;
  const s = v as Record<string, unknown>;
  return typeof s['sessionId'] === 'string' && typeof s['staffId'] === 'string' && typeof s['displayName'] === 'string' && typeof s['expiresAt'] === 'string' && Array.isArray(s['roles']) && s['roles'].every((r) => typeof r === 'string');
};

/**
 * Asks the API who the secret belongs to, through the SDK client (T-1624): the console assertion is the bearer and the secret travels as
 * `X-Staff-Session`. Only a 401 problem with the code `UNAUTHENTICATED` is "signed out" (unknown, ended, expired, idle and revoked are the same
 * to the API). `CONSOLE_ASSERTION_INVALID` (the console's key or clock is at fault, not the person's session), any other 401 body (a gateway's,
 * with no problem of its own), a 5xx, a network error or a body that is not a session all throw: the page is an error page, never a silent
 * sign-out of every staff member and never a pass. The browser's address, when known, is the only `x-forwarded-for` entry sent (T-1231).
 */
export async function resolveStaffSession(api: StaffSessionApi, secret: string, opts: { clientIp?: string | undefined } = {}): Promise<StaffSession | 'signed_out'> {
  const assertion = await consoleAssertion(api.signer, await api.now?.());
  const doFetch = api.fetch ?? globalThis.fetch;
  // The SDK sets the method, URL and headers it owns; the hop and the cache mode ride on the fetch it is given. That fetch also reads whether a 401
  // carried a problem body of its own: the SDK types a 401 with no problem (a gateway's page) as UNAUTHENTICATED too, which must not sign anyone out.
  let problemCode: string | undefined;
  const fetchWithHop: typeof fetch = async (input, init) => {
    const res = await doFetch(input, { ...init, cache: 'no-store', headers: { ...(init?.headers as Record<string, string> | undefined), ...(opts.clientIp ? { 'x-forwarded-for': opts.clientIp } : {}) } });
    if (res.status === 401) {
      try {
        const p: unknown = await res.clone().json();
        const code = p !== null && typeof p === 'object' ? (p as { code?: unknown }).code : undefined;
        if (typeof code === 'string' && /^[A-Z_]{1,40}$/.test(code)) problemCode = code;
      } catch {
        // not JSON: no code, so not "signed out"
      }
    }
    return res;
  };
  const client = createClient({ baseUrl: api.baseUrl, timeoutMs: API_TIMEOUT_MS, fetch: fetchWithHop, getAccessToken: () => assertion });
  let body: unknown;
  try {
    body = await client.get('/admin/auth/session', { staffSession: secret, signal: AbortSignal.timeout(5000) });
  } catch (e) {
    if (e instanceof ApiError && e.status === 401 && problemCode === 'UNAUTHENTICATED') return 'signed_out';
    if (e instanceof ApiError) throw new Error(`Staff session lookup failed: HTTP ${e.status}${e.status === 401 && problemCode ? ` ${problemCode}` : ''}`, { cause: e });
    throw e;
  }
  if (!isSession(body)) throw new Error('Staff session lookup failed: unexpected body');
  return body;
}

export interface StaffCookie {
  readonly name: string;
  readonly value: string;
  readonly httpOnly: true;
  readonly secure: boolean;
  readonly sameSite: 'strict';
  readonly path: '/';
  readonly maxAge: number;
}

/** Secure everywhere except a local console over plain http (a developer's machine). */
export const staffCookieSecure = (environment: string, protocol: string): boolean => !(environment === 'local' && protocol === 'http:');

export function staffSessionCookie(secret: string, expiresAt: string, now: Date, where: { environment: string; protocol: string }): StaffCookie {
  const seconds = Math.floor((new Date(expiresAt).getTime() - now.getTime()) / 1000);
  return { name: cookieName(STAFF_SESSION_COOKIE_BASE, where.environment), value: secret, httpOnly: true, secure: staffCookieSecure(where.environment, where.protocol), sameSite: 'strict', path: '/', maxAge: Number.isFinite(seconds) ? Math.max(0, seconds) : 0 };
}

/** The same cookie, emptied and expired now. */
export const clearedStaffSessionCookie = (where: { environment: string; protocol: string }): StaffCookie => staffSessionCookie('', new Date(0).toISOString(), new Date(0), where);
