// Staff sign-in through the institution's own IdP (T-1814, REQ-AUTH-008), the console's half. The API binds a sign-in to the browser
// with a cookie that returns only to the origin that set it, so the console relays both ends: it sets that cookie when it starts a
// sign-in, and sends it on from its own /v1/sso/callback. A verifier stays in the starting tab: only its SHA-256 is sent at the start,
// and the exchange code is redeemed only together with it. No code, state, verifier or cookie is logged here or by the callers.
// The one-time link of a signed-in staff member (T-1815) takes the same path, with the tab's attempt marked as a link.
// Web APIs only: the browser, the proxy and the server each use a part of this file.

/** The one sessionStorage key of the verifier, in the tab that began the sign-in. */
export const SSO_VERIFIER_KEY = 'zuz_console_sso_verifier';
/** Set beside the verifier while the pending attempt is a link; the two are written and removed together. */
const SSO_LINK_KEY = 'zuz_console_sso_link';
/** Where the API's callback sends the browser on: {CONSOLE_WEB_ORIGIN}/sso/return (apps/api main.ts). */
export const SSO_RETURN_PATH = '/sso/return';

/** What a page says of a sign-in that did not happen. None of them gives a reason; `tooMany` is the API's limit on tries. */
export type SsoError = 'refused' | 'unavailable' | 'off' | 'tooMany';
/** What the team page says of a link that did not start. */
export type LinkError = SsoError | 'already' | 'cancelled' | 'signed_out';
export type SsoResult<T = object, E = SsoError> = ({ ok: true } & T) | { ok: false; error: E };

const base64url = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
const sha256 = async (text: string): Promise<Uint8Array> => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));

/** 32 random bytes, 43 base64url characters. */
export const makeVerifier = (): string => base64url(crypto.getRandomValues(new Uint8Array(32)));
/** The S256 challenge of a verifier. */
export const challengeOf = async (verifier: string): Promise<string> => base64url(await sha256(verifier));

/** The API's name for the binding cookie of one state (apps/api institutions/staff-sso.ts). */
export const bindingName = async (state: string): Promise<string> =>
  `__Host-sso-${Array.from(await sha256(state), (b) => b.toString(16).padStart(2, '0')).join('').slice(0, 24)}`;

export interface BindingCookie {
  name: string;
  value: string;
  options: { maxAge: number; path: '/'; secure: true; httpOnly: true; sameSite: 'lax' };
}

/** The one cookie of a start answer, when it is this state's binding with the attributes the API gives it; anything else is nothing. */
export async function bindingCookie(setCookies: readonly string[], state: string): Promise<BindingCookie | undefined> {
  if (setCookies.length !== 1) return undefined;
  const m = /^([^=;]+)=([A-Za-z0-9_-]+); Max-Age=([1-9]\d*); Path=\/; Secure; HttpOnly; SameSite=Lax$/.exec(setCookies[0]!);
  if (!m || m[1] !== (await bindingName(state))) return undefined;
  return { name: m[1], value: m[2]!, options: { maxAge: Number(m[3]), path: '/', secure: true, httpOnly: true, sameSite: 'lax' } };
}

/** Where the browser may be sent to sign in: https, and http as well on a local console. */
export function isIdpAddress(url: string, environment: string): boolean {
  if (!URL.canParse(url)) return false;
  const { protocol } = new URL(url);
  return protocol === 'https:' || (environment === 'local' && protocol === 'http:');
}

const endAttempt = (storage: Pick<Storage, 'removeItem'>): void => {
  storage.removeItem(SSO_VERIFIER_KEY);
  storage.removeItem(SSO_LINK_KEY);
};

/** The browser's half of a start: the verifier stays in `storage`, its challenge goes to `start`, and `go` follows the answer. */
async function begin<E>(
  link: boolean,
  start: (challenge: string) => Promise<SsoResult<{ url: string }, E>>,
  storage: Pick<Storage, 'setItem' | 'removeItem'>,
  go: (url: string) => void,
): Promise<E | 'unavailable' | undefined> {
  const verifier = makeVerifier();
  // A new attempt takes nothing over from one the tab left.
  endAttempt(storage);
  storage.setItem(SSO_VERIFIER_KEY, verifier);
  if (link) storage.setItem(SSO_LINK_KEY, '1');
  const started = await start(await challengeOf(verifier)).catch((): SsoResult<{ url: string }, 'unavailable'> => ({ ok: false, error: 'unavailable' }));
  if (started.ok) return void go(started.url);
  endAttempt(storage);
  return started.error;
}

/** A sign-in through `institution`. */
export const beginSso = (
  institution: string,
  start: (institution: string, challenge: string) => Promise<SsoResult<{ url: string }>>,
  storage: Pick<Storage, 'setItem' | 'removeItem'>,
  go: (url: string) => void,
): Promise<SsoError | undefined> => begin(false, (challenge) => start(institution, challenge), storage, go);

/** A link of the signed-in person's own account: the passkey is confirmed first, and without it nothing starts. */
export async function beginLink(d: {
  stepUp: (signedOut: () => void) => Promise<boolean>;
  start: (challenge: string) => Promise<SsoResult<{ url: string }, LinkError>>;
  storage: Pick<Storage, 'setItem' | 'removeItem'>;
  go: (url: string) => void;
}): Promise<LinkError | undefined> {
  let ended = false;
  if (!(await d.stepUp(() => (ended = true)).catch(() => false))) return ended ? 'signed_out' : 'cancelled';
  return begin(true, d.start, d.storage, d.go);
}

export type ReturnOutcome = 'signed_in' | 'linked' | 'link_refused' | 'link_unavailable' | 'link_unconfirmed' | 'link_tooMany' | 'start_again' | SsoError;

/**
 * What /sso/return does with its fragment. A `code` is exchanged only with the verifier this tab holds. The verifier ends with any
 * answer, before the call, so it serves once. The outcome of a link attempt is a link's own; the API writes the link before it issues
 * the code, so a link attempt whose code is not exchanged is neither linked nor refused but unconfirmed.
 */
export async function finishReturn(d: {
  hash: string;
  storage: Pick<Storage, 'getItem' | 'removeItem'>;
  exchange: (code: string, verifier: string) => Promise<SsoResult>;
}): Promise<ReturnOutcome> {
  const fragment = new URLSearchParams(d.hash.replace(/^#/, ''));
  const code = fragment.get('code');
  const error = fragment.get('error');
  if (!code && !error) return 'start_again';
  const verifier = d.storage.getItem(SSO_VERIFIER_KEY);
  const link = verifier !== null && d.storage.getItem(SSO_LINK_KEY) !== null;
  endAttempt(d.storage);
  if (!code) {
    // The console's own callback had no answer from the API (`relayCallback`): a link may already be written.
    if (error === 'unanswered') return link ? 'link_unconfirmed' : 'unavailable';
    // The API's limit answers before anything is written, so a limited link attempt linked nothing.
    const reason = error === 'unavailable' || error === 'tooMany' ? error : 'refused';
    return link ? `link_${reason}` : reason;
  }
  if (!verifier) return 'start_again';
  try {
    const answer = await d.exchange(code, verifier);
    if (answer.ok) return link ? 'linked' : 'signed_in';
    return link ? 'link_unconfirmed' : answer.error;
  } catch {
    return link ? 'link_unconfirmed' : 'unavailable';
  }
}

/** An API callback with no answer by now is unanswered. */
const CALLBACK_TIMEOUT_MS = 10_000;

/** The console's own return page on the host the browser asked for; plain http only on a local console. */
function isOwnReturn(location: string, host: string | null, environment: string): boolean {
  if (!host || !URL.canParse(location)) return false;
  const u = new URL(location);
  if (u.protocol !== 'https:' && !(environment === 'local' && u.protocol === 'http:')) return false;
  if (!URL.canParse(`${u.protocol}//${host}`)) return false;
  return u.host === new URL(`${u.protocol}//${host}`).host && u.pathname === SSO_RETURN_PATH && !u.search && !u.username && !u.password;
}

/**
 * GET /v1/sso/callback on the console: `code`, `state`, `error` and this state's binding cookie go to the API's callback, and its 302
 * and cookie clear come back only when they lead to the console's own return page. No answer in time, or a 5xx, is the unanswered
 * result; a 429 is too many tries; anything else is the refused result. `clientIp`, when there is one, goes with the call for the API's
 * per-address limit (T-2253); it is never returned, logged or stored.
 */
export async function relayCallback(request: Request, cfg: { apiUrl: string; environment: string; clientIp?: string | undefined }): Promise<Response> {
  const query = new URL(request.url).searchParams;
  const name = await bindingName(query.get('state') ?? '');
  const binding = (request.headers.get('cookie') ?? '').split(';').map((c) => c.trim()).find((c) => c.startsWith(`${name}=`));
  const answer = (location: string, clear: string | undefined): Response =>
    new Response(null, {
      status: 302,
      // The same three headers the proxy sets on the pages: this path does not pass through it.
      headers: { location, 'cache-control': 'no-store', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer', ...(clear ? { 'set-cookie': clear } : {}) },
    });
  const failed = (error: 'refused' | 'unanswered' | 'tooMany'): Response => answer(`${SSO_RETURN_PATH}#error=${error}`, `${name}=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Lax`);
  try {
    const url = new URL(`${cfg.apiUrl.replace(/\/$/, '')}/sso/callback`);
    for (const key of ['code', 'state', 'error']) {
      const value = query.get(key);
      if (value !== null) url.searchParams.set(key, value);
    }
    const headers = { ...(binding ? { cookie: binding } : {}), ...(cfg.clientIp ? { 'x-forwarded-for': cfg.clientIp } : {}) };
    const res = await fetch(url, { redirect: 'manual', headers, signal: AbortSignal.timeout(CALLBACK_TIMEOUT_MS) });
    const location = res.headers.get('location');
    if (res.status >= 500) return failed('unanswered');
    if (res.status === 429) return failed('tooMany');
    if (res.status !== 302 || !location || !isOwnReturn(location, request.headers.get('host'), cfg.environment)) return failed('refused');
    return answer(location, res.headers.getSetCookie().find((c) => c.startsWith(`${name}=;`) && /;\s*Max-Age=0\s*(;|$)/.test(c)));
  } catch {
    // Nothing of the request is logged: its address holds the code and the state.
    return failed('unanswered');
  }
}
