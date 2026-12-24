'use server';
// Institution sign-in server actions (T-1814): the start sets the API's binding cookie on the console's own origin, and the exchange
// writes the token pair into httpOnly cookies, so the pair never reaches page script.
import { isUuidShape } from '@zuz/domain';
import { createClient } from '@zuz/sdk';
import { cookies } from 'next/headers';
import { codeOf, statusOf } from '../../src/api.ts';
import { getConfig } from '../../src/config.ts';
import { cookieOptions, cookieWrites, DEVICE_COOKIE, DEVICE_COOKIE_SECONDS } from '../../src/session.ts';
import { bindingCookie, isIdpAddress, type SsoError, type SsoResult } from '../../src/sso.ts';

/** An answer the API did not give, or a failure of its own, is unavailable; FEATURE_OFF is off; every other answer is a refusal. */
function errorOf(e: unknown): SsoError {
  const status = statusOf(e);
  if (status === undefined || status >= 500) return 'unavailable';
  return codeOf(e) === 'FEATURE_OFF' ? 'off' : 'refused';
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
  let setCookies: string[] = [];
  const keepingCookies: typeof fetch = async (input, init) => {
    const res = await fetch(input, init);
    setCookies = res.headers.getSetCookie();
    return res;
  };
  let started;
  try {
    started = await createClient({ baseUrl: cfg.CONSOLE_API_URL, fetch: keepingCookies }).post('/institutions/{id}/sso/start', { path: { id: institutionId }, body: { deviceId: device, challenge } });
  } catch (e) {
    return { ok: false, error: errorOf(e) };
  }
  const binding = await bindingCookie(setCookies, started.state);
  if (!binding || !isIdpAddress(started.url, cfg.CONSOLE_ENVIRONMENT)) return { ok: false, error: 'refused' };
  jar.set(binding.name, binding.value, binding.options);
  return { ok: true, url: started.url };
}

/** Redeems the code with the tab's verifier and writes the pair. */
export async function exchangeSso(code: string, verifier: string): Promise<SsoResult> {
  if (typeof code !== 'string' || typeof verifier !== 'string') return { ok: false, error: 'refused' };
  const cfg = getConfig();
  let session;
  try {
    session = await createClient({ baseUrl: cfg.CONSOLE_API_URL }).post('/sso/exchange', { body: { code, verifier } });
  } catch (e) {
    return { ok: false, error: errorOf(e) };
  }
  const jar = await cookies();
  for (const c of cookieWrites(session.tokens, cfg.CONSOLE_ENVIRONMENT, new Date())) jar.set(c.name, c.value, c.options);
  return { ok: true };
}
