// The staff passkey session, server side (T-1490, ADR-020 section 3): the `__Host-zuz_admin_staff` cookie holds the session secret and the
// proxy resolves it through `GET /admin/auth/session` on every gated page request. Nothing here logs the secret or the assertion.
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

export interface StaffSessionApi {
  /** The market API's base URL with its `/v1` prefix. */
  readonly baseUrl: string;
  readonly signer: ConsoleSigner;
  readonly fetch?: typeof fetch | undefined;
  readonly now?: (() => Date) | undefined;
}

const isSession = (v: unknown): v is StaffSession => {
  if (v === null || typeof v !== 'object') return false;
  const s = v as Record<string, unknown>;
  return typeof s['sessionId'] === 'string' && typeof s['staffId'] === 'string' && typeof s['displayName'] === 'string' && typeof s['expiresAt'] === 'string' && Array.isArray(s['roles']) && s['roles'].every((r) => typeof r === 'string');
};

/**
 * Asks the API who the secret belongs to. A 401 is the one "signed out" answer (unknown, ended, expired, idle and revoked are the same
 * to the API). Anything else, a 5xx, a network error or a body that is not a session, throws: the page is an error page, never a silent
 * sign-out and never a pass. The browser's address, when known, is the only `x-forwarded-for` entry sent (T-1231).
 */
export async function resolveStaffSession(api: StaffSessionApi, secret: string, opts: { clientIp?: string | undefined } = {}): Promise<StaffSession | 'signed_out'> {
  const assertion = await consoleAssertion(api.signer, api.now?.());
  const headers: Record<string, string> = { accept: 'application/json', authorization: `Bearer ${assertion}`, [STAFF_SESSION_HEADER]: secret };
  if (opts.clientIp) headers['x-forwarded-for'] = opts.clientIp;
  const res = await (api.fetch ?? globalThis.fetch)(`${api.baseUrl.replace(/\/$/, '')}/admin/auth/session`, { method: 'GET', headers, cache: 'no-store', signal: AbortSignal.timeout(5000) });
  if (res.status === 401) return 'signed_out';
  if (!res.ok) throw new Error(`Staff session lookup failed: HTTP ${res.status}`);
  const body: unknown = await res.json();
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
