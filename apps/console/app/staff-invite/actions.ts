'use server';
// Staff invite server actions (T-1802): the token is read from its cookie here and goes only to the API, with the person's
// own bearer. Neither action takes a value from the browser.
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { memberApi } from '../../src/api.ts';
import { getConfig } from '../../src/config.ts';
import { requestContext } from '../../src/request.ts';
import { cookieWrites, INVITE_COOKIE, inviteCookie } from '../../src/session.ts';
import { ACCEPT_TIMEOUT_MS, acceptInvite, endsInvite, isInviteToken, type Outcome } from '../../src/staff-invite.ts';

export async function acceptStaffInvite(): Promise<Outcome> {
  const jar = await cookies();
  const token = jar.get(INVITE_COOKIE)?.value;
  if (!isInviteToken(token)) return { kind: 'none' };
  const { landing, access } = await requestContext();
  if (landing.kind === 'signed_out' || !access) return { kind: 'signed_out' };
  const cfg = getConfig();
  const outcome = await acceptInvite(() => memberApi(cfg.CONSOLE_API_URL, access).acceptStaffInvite(token, AbortSignal.timeout(ACCEPT_TIMEOUT_MS)));
  const writes = [
    ...(endsInvite(outcome) ? [inviteCookie('clear', cfg.CONSOLE_ENVIRONMENT)] : []),
    // A session keeps the roles it was issued with: the person signs in again to get the new one.
    ...(outcome.kind === 'joined' ? cookieWrites('clear', cfg.CONSOLE_ENVIRONMENT, new Date()) : []),
  ];
  for (const c of writes) jar.set(c.name, c.value, c.options);
  return outcome;
}

/** Sets the invite aside without accepting it: its cookie ends, the session stays. */
export async function forgetStaffInvite(): Promise<never> {
  const c = inviteCookie('clear', getConfig().CONSOLE_ENVIRONMENT);
  (await cookies()).set(c.name, c.value, c.options);
  redirect('/');
}
