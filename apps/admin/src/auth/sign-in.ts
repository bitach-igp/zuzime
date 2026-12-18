// The staff passkey pages' server half (T-1491, ADR-020 sections 3 and 4), pure over a fake API and a cookie jar. The console's server relays
// every ceremony, so the session secret and the step-up token only ever travel API -> server -> httpOnly cookie, never to page script.
// Every failure reads the same to the person; nothing here logs, and no code, secret, assertion or token goes into a message.
import { consoleAssertion, type ConsoleSigner } from './console-assertion.ts';
import { ENROL_FOUNDING_COPY, ENROL_INVALID_COPY, SIGN_IN_FAILED_COPY } from './guard.ts';
import { clearedStaffSessionCookie, cookieName, STAFF_SESSION_COOKIE_BASE, STAFF_SESSION_HEADER, staffSessionCookie, staffCookieSecure } from './staff-session.ts';

/** Base names; the names on the wire come from `cookieName` (`__Host-` prefixed outside a local console, T-1510). */
export const ATTEMPT_COOKIE_BASE = 'zuz_admin_attempt';
export const ATTEMPT_SECONDS = 60;
export const STEP_UP_COOKIE_BASE = 'zuz_admin_stepup';
export const STEP_UP_SECONDS = 300;

export interface CookieWrite {
  readonly name: string;
  readonly value: string;
  readonly httpOnly: true;
  readonly secure: boolean;
  readonly sameSite: 'strict';
  readonly path: '/';
  readonly maxAge: number;
}
export interface CookieJar {
  get(name: string): string | undefined;
  set(cookie: CookieWrite): void;
}

/** The API answered with this status; the message carries nothing else. */
export class AuthApiError extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`Staff auth API answered ${status}`);
    this.status = status;
  }
}

/** What the sign-in and enrol calls answer (`StaffSignInResult`, `StaffEnrolResult`): the options, or the secret (shown once) and the session. */
export interface CeremonyResult {
  readonly options?: unknown;
  readonly sessionSecret?: string | undefined;
  readonly session?: { readonly expiresAt: string } | undefined;
}
/** `StaffStepUpResult`. */
export interface StepUpResult {
  readonly options?: unknown;
  readonly stepUpToken?: string | undefined;
  readonly expiresAt?: string | undefined;
}

export interface StaffAuthApi {
  /** Without `response`: the options. With it: the session secret and session. */
  signIn(attemptId: string, response: unknown, clientIp: string | undefined): Promise<CeremonyResult>;
  enrol(code: string, response: unknown, clientIp: string | undefined): Promise<CeremonyResult>;
  signOut(secret: string): Promise<void>;
}

export interface StepUpApi {
  stepUp(response: unknown): Promise<StepUpResult>;
}

export interface RelayDeps {
  readonly api: StaffAuthApi;
  readonly jar: CookieJar;
  readonly now: () => Date;
  readonly newId: () => string;
  readonly where: { environment: string; protocol: string };
  readonly clientIp?: string | undefined;
}

/** The public `/admin/auth/*` calls over HTTP, each carrying the console assertion; the session secret on sign-out goes in `X-Staff-Session`. */
export function staffAuthApi(o: { baseUrl: string; signer: ConsoleSigner; fetch?: typeof fetch | undefined; now?: (() => Date | Promise<Date>) | undefined }): StaffAuthApi {
  const call = async (method: 'POST' | 'DELETE', path: string, opts: { body?: unknown; secret?: string; clientIp?: string | undefined }): Promise<unknown> => {
    const headers: Record<string, string> = { accept: 'application/json', authorization: `Bearer ${await consoleAssertion(o.signer, await o.now?.())}` };
    if (opts.body !== undefined) headers['content-type'] = 'application/json';
    if (opts.secret) headers[STAFF_SESSION_HEADER] = opts.secret;
    if (opts.clientIp) headers['x-forwarded-for'] = opts.clientIp;
    const res = await (o.fetch ?? globalThis.fetch)(`${o.baseUrl.replace(/\/$/, '')}${path}`, { method, headers, cache: 'no-store', signal: AbortSignal.timeout(10_000), ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}) });
    if (!res.ok) throw new AuthApiError(res.status);
    return res.status === 204 ? undefined : res.json();
  };
  return {
    signIn: async (attemptId, response, clientIp) => (await call('POST', '/admin/auth/sign-in', { body: { attemptId, ...(response ? { response } : {}) }, clientIp })) as CeremonyResult,
    enrol: async (code, response, clientIp) => (await call('POST', '/admin/auth/enrol', { body: { code, ...(response ? { response } : {}) }, clientIp })) as CeremonyResult,
    signOut: async (secret) => void (await call('DELETE', '/admin/auth/session', { secret })),
  };
}

const write = (base: string, value: string, maxAge: number, where: RelayDeps['where']): CookieWrite => ({ name: cookieName(base, where.environment), value, httpOnly: true, secure: staffCookieSecure(where.environment, where.protocol), sameSite: 'strict', path: '/', maxAge });
const clear = (base: string, where: RelayDeps['where']): CookieWrite => write(base, '', 0, where);

/** A same-origin relative path or `/`: refuses `//host`, `/\host`, absolute URLs, control characters and their percent-encoded forms. */
export function safeReturnTo(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2048) return '/';
  let seen = raw;
  for (let i = 0; i < 4; i++) {
    if (!seen.startsWith('/') || seen.startsWith('//') || seen.includes('\\')) return '/';
    for (const ch of seen) {
      const c = ch.charCodeAt(0);
      if (c < 0x20 || c === 0x7f || c === 0x2028 || c === 0x2029) return '/';
    }
    let next: string;
    try {
      next = decodeURIComponent(seen);
    } catch {
      return '/';
    }
    if (next === seen) break;
    seen = next;
  }
  return new URL(raw, 'http://zuz.invalid').origin === 'http://zuz.invalid' ? raw : '/';
}

export type Failed = { readonly ok: false; readonly message: string };

/** Step 1 of sign-in: mints the attempt id into a 60 second cookie and asks the API for the options. */
export async function startSignIn(d: RelayDeps): Promise<{ ok: true; options: unknown } | Failed> {
  const attemptId = d.newId();
  try {
    const { options } = await d.api.signIn(attemptId, undefined, d.clientIp);
    if (!options) return { ok: false, message: SIGN_IN_FAILED_COPY };
    d.jar.set(write(ATTEMPT_COOKIE_BASE, attemptId, ATTEMPT_SECONDS, d.where));
    return { ok: true, options };
  } catch {
    return { ok: false, message: SIGN_IN_FAILED_COPY };
  }
}

/** Step 2: the assertion under the attempt cookie's id. The cookie is cleared whatever happens; on success the session cookie is set. */
export async function finishSignIn(d: RelayDeps, response: unknown, returnTo?: unknown): Promise<{ ok: true; returnTo: string } | Failed> {
  const attemptId = d.jar.get(cookieName(ATTEMPT_COOKIE_BASE, d.where.environment));
  d.jar.set(clear(ATTEMPT_COOKIE_BASE, d.where));
  if (!attemptId || !response) return { ok: false, message: SIGN_IN_FAILED_COPY };
  try {
    const done = await d.api.signIn(attemptId, response, d.clientIp);
    if (!done.sessionSecret || !done.session) return { ok: false, message: SIGN_IN_FAILED_COPY };
    d.jar.set(staffSessionCookie(done.sessionSecret, done.session.expiresAt, d.now(), d.where));
    return { ok: true, returnTo: safeReturnTo(returnTo) };
  } catch {
    return { ok: false, message: SIGN_IN_FAILED_COPY };
  }
}

/** What a person pasted or typed, as the API reads it: no whitespace, upper case. Undefined when empty or longer than the API takes. */
export function normaliseCode(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const code = raw.replace(/\s+/g, '').toUpperCase();
  return code.length >= 1 && code.length <= 128 ? code : undefined;
}

const enrolFailure = (e: unknown): Failed => ({ ok: false, message: e instanceof AuthApiError && e.status === 403 ? ENROL_FOUNDING_COPY : ENROL_INVALID_COPY });

export async function startEnrol(d: RelayDeps, rawCode: unknown): Promise<{ ok: true; options: unknown } | Failed> {
  const code = normaliseCode(rawCode);
  if (!code) return { ok: false, message: ENROL_INVALID_COPY };
  try {
    const { options } = await d.api.enrol(code, undefined, d.clientIp);
    return options ? { ok: true, options } : { ok: false, message: ENROL_INVALID_COPY };
  } catch (e) {
    return enrolFailure(e);
  }
}

export async function finishEnrol(d: RelayDeps, rawCode: unknown, response: unknown): Promise<{ ok: true } | Failed> {
  const code = normaliseCode(rawCode);
  if (!code || !response) return { ok: false, message: ENROL_INVALID_COPY };
  try {
    const done = await d.api.enrol(code, response, d.clientIp);
    if (!done.sessionSecret || !done.session) return { ok: false, message: ENROL_INVALID_COPY };
    d.jar.set(staffSessionCookie(done.sessionSecret, done.session.expiresAt, d.now(), d.where));
    return { ok: true };
  } catch (e) {
    return enrolFailure(e);
  }
}

/** Ends the session at the API (a failure there changes nothing here) and clears every cookie this flow owns, the step-up token included. */
export async function signOut(d: Pick<RelayDeps, 'api' | 'jar' | 'where'>): Promise<void> {
  const secret = d.jar.get(cookieName(STAFF_SESSION_COOKIE_BASE, d.where.environment));
  try {
    if (secret) await d.api.signOut(secret);
  } catch {
    // The cookie is cleared regardless: the browser is signed out even when the API could not be told.
  }
  d.jar.set(clearedStaffSessionCookie(d.where));
  d.jar.set(clear(STEP_UP_COOKIE_BASE, d.where));
  d.jar.set(clear(ATTEMPT_COOKIE_BASE, d.where));
  // Outside local a cookie under a bare pre-T-1510 name is never read; it is expired too, so it does not linger (T-1628). Inside local the bare names are the live ones, cleared above.
  if (d.where.environment !== 'local') for (const base of [STAFF_SESSION_COOKIE_BASE, STEP_UP_COOKIE_BASE, ATTEMPT_COOKIE_BASE]) d.jar.set({ ...clear(base, d.where), name: base, secure: true });
}

/**
 * Sign-out's API, reached lazily: the signing key and URL are loaded inside the call that `signOut` guards, so a key that fails to load
 * never stops the cookies being cleared.
 */
export function lazySignOutApi(load: () => Promise<Parameters<typeof staffAuthApi>[0]>): StaffAuthApi {
  const unused = () => Promise.reject(new Error('not used'));
  return { signIn: unused, enrol: unused, signOut: async (secret) => staffAuthApi(await load()).signOut(secret) };
}

/**
 * Whether a POST came from this console's own page. `Sec-Fetch-Site: same-origin` alone is enough: page script cannot forge it. The shell's
 * pages are served with `referrer-policy: no-referrer` (proxy.ts), and a form POST from such a page carries `Origin: null` (Chrome, Firefox),
 * so `Origin` cannot be required to match when `Sec-Fetch-Site` is there. Any other `Sec-Fetch-Site` (cross-site, same-site, none) is refused
 * whatever `Origin` says. Without it (older browsers) `Origin` must equal the configured origin; `null` then is refused, and so is a request
 * with neither header (not a browser form: browsers always send `Origin` on a POST).
 */
export function isSameOriginPost(headers: { get(name: string): string | null }, baseUrl: string): boolean {
  const site = headers.get('sec-fetch-site');
  if (site !== null) return site === 'same-origin';
  return headers.get('origin') === new URL(baseUrl).origin;
}

/** Step-up options when the deps cannot be built (no staff session, no API configured): the same failure as any other, never a throw. */
export async function beginStepUpWith(load: () => Promise<StepUpApi>): Promise<{ ok: true; options: unknown } | Failed> {
  try {
    return await beginStepUp(await load());
  } catch {
    return { ok: false, message: SIGN_IN_FAILED_COPY };
  }
}

export async function finishStepUpWith(load: () => Promise<Parameters<typeof finishStepUp>[0]>, response: unknown): Promise<{ ok: true } | Failed> {
  try {
    return await finishStepUp(await load(), response);
  } catch {
    return { ok: false, message: SIGN_IN_FAILED_COPY };
  }
}

export type Result<T> = { ok: true; value: T } | { ok: false; code: string };

/** Step-up options for the browser. */
export async function beginStepUp(api: StepUpApi): Promise<{ ok: true; options: unknown } | Failed> {
  try {
    const { options } = await api.stepUp(undefined);
    return options ? { ok: true, options } : { ok: false, message: SIGN_IN_FAILED_COPY };
  } catch {
    return { ok: false, message: SIGN_IN_FAILED_COPY };
  }
}

/** Verifies the step-up assertion; the token goes into a 5 minute httpOnly cookie and is never returned. */
export async function finishStepUp(d: { api: StepUpApi; jar: CookieJar; now: () => Date; where: RelayDeps['where'] }, response: unknown): Promise<{ ok: true } | Failed> {
  try {
    const done = await d.api.stepUp(response);
    if (!done.stepUpToken) return { ok: false, message: SIGN_IN_FAILED_COPY };
    const left = done.expiresAt ? Math.floor((new Date(done.expiresAt).getTime() - d.now().getTime()) / 1000) : STEP_UP_SECONDS;
    d.jar.set(write(STEP_UP_COOKIE_BASE, done.stepUpToken, Number.isFinite(left) ? Math.max(0, Math.min(STEP_UP_SECONDS, left)) : 0, d.where));
    return { ok: true };
  } catch {
    return { ok: false, message: SIGN_IN_FAILED_COPY };
  }
}

/** An action with its step-up: try it; when the API asks for a fresh passkey, run the ceremony once and try again (REQ-AUTH-006). A cancelled ceremony moves nothing. */
export async function withStepUp<T>(attempt: () => Promise<Result<T>>, stepUp: () => Promise<boolean>): Promise<Result<T>> {
  const first = await attempt();
  if (first.ok || first.code !== 'STEP_UP_REQUIRED') return first;
  if (!(await stepUp())) return { ok: false, code: 'STEP_UP_CANCELLED' };
  return attempt();
}

/** The persona branch of the sign-in page: a development build on a local console only, never in staging or production. */
export const personaBranchAllowed = (nodeEnv: string | undefined, adminEnvironment: string): boolean => nodeEnv !== 'production' && adminEnvironment === 'local';
