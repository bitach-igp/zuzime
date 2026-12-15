'use server';
// Sign-in server actions (T-1491): the console's server relays the staff passkey ceremony, so the session secret goes from the API straight
// into the httpOnly `zuz_admin_staff` cookie and never reaches page script. Both answer one failure line, whatever went wrong.
import { relayDeps } from '../../../src/auth/relay.ts';
import { finishSignIn as relayFinish, startSignIn as relayStart, type Failed } from '../../../src/auth/sign-in.ts';

export async function startSignIn(): Promise<{ ok: true; options: unknown } | Failed> {
  return relayStart(await relayDeps());
}

/** `returnTo` is checked again here: only a same-origin relative path comes back. */
export async function finishSignIn(response: unknown, returnTo?: string): Promise<{ ok: true; returnTo: string } | Failed> {
  return relayFinish(await relayDeps(), response, returnTo);
}
