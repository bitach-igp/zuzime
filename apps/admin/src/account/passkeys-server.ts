// The passkey API as the signed-in staff member (T-1501): a staff token for THIS session per call, and the httpOnly step-up cookie sent as
// `X-Step-Up`. Server only. No staff session, or a console without the API (memory data), throws before anything is sent.
import { cookies } from 'next/headers';
import { createClient } from '@zuz/sdk';
import { staffSigner } from '../auth/staff-token.ts';
import { getConfig } from '../config.ts';
import { API_TIMEOUT_MS, panelClock } from '../data/http.ts';
import { stepUpCookieName } from '../data/index.ts';
import { currentActor } from '../ui/actor.ts';
import { PasskeyError, passkeysApi, type PasskeysApi } from './passkeys-api.ts';

export async function currentPasskeysApi(): Promise<PasskeysApi> {
  const actor = await currentActor();
  const cfg = getConfig();
  if (cfg.ADMIN_DATA !== 'api') throw new PasskeyError('unavailable', 'My passkeys needs the staff API');
  const signer = await staffSigner(cfg.ADMIN_API_SIGNING_KEY, cfg.ADMIN_API_SIGNING_KID);
  const clock = cfg.ADMIN_CLOCK_URL ? panelClock(cfg.ADMIN_CLOCK_URL) : undefined;
  return passkeysApi(
    createClient({
      baseUrl: cfg.ADMIN_API_URL_IL,
      timeoutMs: API_TIMEOUT_MS,
      getAccessToken: async () => signer.sign(actor, clock ? await clock() : undefined),
      // No cookie sends an empty header, which the API refuses with STEP_UP_REQUIRED.
      getStepUpToken: async () => (await cookies()).get(stepUpCookieName(cfg.ADMIN_ENVIRONMENT))?.value ?? '',
    }),
  );
}
