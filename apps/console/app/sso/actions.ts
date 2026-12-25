'use server';
// Institution sign-in server actions (T-1814): the start sets the API's binding cookie on the console's own origin, and the exchange
// writes the token pair into httpOnly cookies, so the pair never reaches page script. The link start (T-1815) is for the signed-in
// staff member alone: the person, the institution and the step-up all come from this request's session, never from the caller.
// The start and the exchange carry the browser's address for the API's per-address limit (T-2154); it is never returned, logged or stored.
import { isUuidShape } from '@zuz/domain';
import { createClient } from '@zuz/sdk';
import { cookies, headers } from 'next/headers';
import { API_TIMEOUT_MS, browserIp, codeOf, forwardingFetch, institutionApi, statusOf } from '../../src/api.ts';
import { getConfig } from '../../src/config.ts';
import { requestContext } from '../../src/request.ts';
import { cookieOptions, cookieWrites, DEVICE_COOKIE, DEVICE_COOKIE_SECONDS, STEP_UP_COOKIE } from '../../src/session.ts';
import { bindingCookie, isIdpAddress, type LinkError, type SsoError, type SsoResult } from '../../src/sso.ts';

/** An answer the API did not give, or a failure of its own, is unavailable; a 429 is too many tries; FEATURE_OFF is off; every other answer is a refusal. */
function errorOf(e: unknown): SsoError {
  const status = statusOf(e);
  if (status === undefined || status >= 500) return 'unavailable';
  if (status === 429) return 'tooMany';
  return codeOf(e) === 'FEATURE_OFF' ? 'off' : 'refused';
}

/** A link start's answers, by status; an outage as `errorOf` has it. */
function linkErrorOf(e: unknown): LinkError {
  const status = statusOf(e);
  if (codeOf(e) === 'UNAUTHENTICATED') return 'signed_out';
  if (status === 404) return 'off';
  if (status === 409) return 'already';
  return errorOf(e);
}

/** A `fetch` for one start call that keeps the answer's cookies. */
function keepingCookies(): { fetch: typeof fetch; cookies: () => string[] } {
  let setCookies: string[] = [];
  return {
    fetch: async (input, init) => {
      const res = await fetch(input, init);
      setCookies = res.headers.getSetCookie();
      return res;
    },
    cookies: () => setCookies,
  };
}

/** `base` (the global `fetch` without one) sending the address this server's proxy saw for the browser; unchanged when there is none. */
async function asBrowser(base?: typeof fetch): Promise<typeof fetch> {
  return forwardingFetch(base, browserIp((await headers()).get('x-forwarded-for'))) ?? fetch;
}

/** Sets the start's binding cookie on the console's own origin and answers the IdP address; an answer without both is refused. */
async function bind(started: { url: string; state: string }, setCookies: string[], environment: string): Promise<SsoResult<{ url: string }, 'refused'>> {
  const binding = await bindingCookie(setCookies, started.state);
  if (!binding || !isIdpAddress(started.url, environment)) return { ok: false, error: 'refused' };
  (await cookies()).set(binding.name, binding.value, binding.options);
  return { ok: true, url: started.url };
}

/** Starts a sign-in for this console's device and answers the IdP address the browser goes to. */
export async function startSso(institutionId: string, challenge: string): Promise<SsoResult<{ url: string }>> {
  if (typeof institutionId !== 'string' || !isUuidShape(institutionId) || typeof challenge !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) return { ok: false, error: 'refused' };
  const cfg = getConfig();
  const jar = await cookies();
  let device = jar.get(DEVICE_COOKIE)?.value;
  if (!device) {
    device = `console-${crypto.randomUUID()}`;
    jar.set(DEVICE_COOKIE, device, cookieOptions(cfg.CONSOLE_ENVIRONMENT, DEVICE_COOKIE_SECONDS));
  }
  const kept = keepingCookies();
  let started;
  try {
    started = await createClient({ baseUrl: cfg.CONSOLE_API_URL, timeoutMs: API_TIMEOUT_MS, fetch: await asBrowser(kept.fetch) }).post('/institutions/{id}/sso/start', { path: { id: institutionId }, body: { deviceId: device, challenge } });
  } catch (e) {
    return { ok: false, error: errorOf(e) };
  }
  return bind(started, kept.cookies(), cfg.CONSOLE_ENVIRONMENT);
}

/** Starts the link of the signed-in staff member's account to their institution's identity; the passkey step-up is already in its cookie. */
export async function startSsoLink(challenge: string): Promise<SsoResult<{ url: string }, LinkError>> {
  if (typeof challenge !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) return { ok: false, error: 'refused' };
  const { landing, access } = await requestContext();
  if (landing.kind === 'signed_out') return { ok: false, error: 'signed_out' };
  if (landing.kind !== 'dashboard' || !access) return { ok: false, error: 'refused' };
  const cfg = getConfig();
  const stepUp = (await cookies()).get(STEP_UP_COOKIE)?.value;
  const kept = keepingCookies();
  let started;
  try {
    started = await institutionApi(cfg.CONSOLE_API_URL, access, stepUp, { fetch: kept.fetch }).linkSso(landing.institution.id, challenge);
  } catch (e) {
    return { ok: false, error: linkErrorOf(e) };
  }
  return bind(started, kept.cookies(), cfg.CONSOLE_ENVIRONMENT);
}

/** Redeems the code with the tab's verifier and writes the pair. */
export async function exchangeSso(code: string, verifier: string): Promise<SsoResult> {
  if (typeof code !== 'string' || typeof verifier !== 'string') return { ok: false, error: 'refused' };
  const cfg = getConfig();
  let session;
  try {
    session = await createClient({ baseUrl: cfg.CONSOLE_API_URL, timeoutMs: API_TIMEOUT_MS, fetch: await asBrowser() }).post('/sso/exchange', { body: { code, verifier } });
  } catch (e) {
    return { ok: false, error: errorOf(e) };
  }
  const jar = await cookies();
  for (const c of cookieWrites(session.tokens, cfg.CONSOLE_ENVIRONMENT, new Date())) jar.set(c.name, c.value, c.options);
  return { ok: true };
}
