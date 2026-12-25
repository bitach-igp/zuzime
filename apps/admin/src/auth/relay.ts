// The server glue of the passkey pages (T-1491): the request's cookies, the browser's address and the configured API, as the pure flows in
// sign-in.ts take them. Shared by the server actions and the sign-out route, which cannot share a helper themselves ('use server' files export
// async actions only). Server only.
import { cookies, headers } from 'next/headers';
import { createClient } from '@zuz/sdk';
import { getConfig } from '../config.ts';
import { currentActor } from '../ui/actor.ts';
import { API_TIMEOUT_MS, panelClock } from '../data/http.ts';
import { browserIpFrom } from './client-ip.ts';
import { consoleSigner } from './console-assertion.ts';
import { assertionClock } from './staff-session.ts';
import { staffSigner } from './staff-token.ts';
import { lazySignOutApi, staffAuthApi, type CookieJar, type RelayDeps, type StepUpApi } from './sign-in.ts';

const apiConfig = () => {
  const cfg = getConfig();
  if (cfg.ADMIN_DATA !== 'api') throw new Error('Staff passkey sign-in needs ADMIN_DATA=api');
  return cfg;
};

export async function cookieJar(): Promise<CookieJar> {
  const store = await cookies();
  return {
    get: (name) => store.get(name)?.value,
    set: ({ name, value, ...options }) => void store.set(name, value, options),
  };
}

const where = () => ({ environment: getConfig().ADMIN_ENVIRONMENT, protocol: new URL(getConfig().ADMIN_BASE_URL).protocol });

export async function relayDeps(): Promise<RelayDeps> {
  const cfg = apiConfig();
  const clientIp = browserIpFrom(await headers());
  return {
    api: staffAuthApi({ baseUrl: cfg.ADMIN_API_URL_IL, signer: await consoleSigner(cfg.ADMIN_API_SIGNING_KEY, cfg.ADMIN_API_SIGNING_KID), ...assertionClock(cfg) }),
    jar: await cookieJar(),
    now: () => new Date(),
    newId: () => crypto.randomUUID(),
    where: where(),
    ...(clientIp ? { clientIp } : {}),
  };
}

/** The step-up call as the signed-in staff member: a staff token carrying their session id, signed per call. */
export async function stepUpDeps() {
  // First, before any config or key is read: a request the proxy did not identify (a server action posted to an exempt path) stops here (T-1510).
  const actor = await currentActor();
  const cfg = apiConfig();
  const signer = await staffSigner(cfg.ADMIN_API_SIGNING_KEY, cfg.ADMIN_API_SIGNING_KID);
  const clock = cfg.ADMIN_CLOCK_URL ? panelClock(cfg.ADMIN_CLOCK_URL) : undefined;
  const client = createClient({ baseUrl: cfg.ADMIN_API_URL_IL, timeoutMs: API_TIMEOUT_MS, getAccessToken: async () => signer.sign(actor, clock ? await clock() : undefined) });
  const api: StepUpApi = { stepUp: (response) => client.post('/admin/auth/step-up', { body: response ? { response: response as Record<string, never> } : {} }) };
  return { api, jar: await cookieJar(), now: () => new Date(), where: where() };
}

/** Sign-out's needs; the API is reached lazily (see `lazySignOutApi`), so nothing here can throw before the cookies are cleared. */
export async function signOutDeps(): Promise<Pick<RelayDeps, 'api' | 'jar' | 'where'>> {
  const api = lazySignOutApi(async () => {
    const cfg = apiConfig();
    return { baseUrl: cfg.ADMIN_API_URL_IL, signer: await consoleSigner(cfg.ADMIN_API_SIGNING_KEY, cfg.ADMIN_API_SIGNING_KID), ...assertionClock(cfg) };
  });
  return { api, jar: await cookieJar(), where: where() };
}
