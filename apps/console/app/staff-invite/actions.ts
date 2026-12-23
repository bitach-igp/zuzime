'use server';
// Staff invite server actions (T-1802): the token is read from its cookie here and goes only to the API, with the person's
// own bearer. The page gets what the invite is for and a short digest that names it (T-1896); the press sends that digest
// back, and an accept goes out only for the invite it names. It is the one value taken from the browser.
import { createHash } from 'node:crypto';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { memberApi } from '../../src/api.ts';
import { getConfig } from '../../src/config.ts';
import { requestContext } from '../../src/request.ts';
import { cookieWrites, INVITE_COOKIE, inviteCookie } from '../../src/session.ts';
import { ACCEPT_TIMEOUT_MS, acceptInvite, endsInvite, isInviteToken, readInvite, VIEW_TIMEOUT_MS, type Outcome, type View } from '../../src/staff-invite.ts';

/** Names a token without telling it. The prefix keeps it apart from the digest the API stores. */
const shownOf = (token: string): string => createHash('sha256').update(`console-shown-invite:${token}`).digest('base64url').slice(0, 22);

/** The answer is this person's and this moment's: no cache keeps it. */
const uncached: typeof fetch = (input, init) => fetch(input, { ...init, cache: 'no-store' });

/** What the kept invite is for. It ends nothing: the page ends a refused invite with `endStaffInvite`. */
export async function viewStaffInvite(): Promise<View> {
  const token = (await cookies()).get(INVITE_COOKIE)?.value;
  if (!isInviteToken(token)) return { kind: 'none' };
  const { landing, access } = await requestContext();
  if (landing.kind === 'signed_out' || !access) return { kind: 'signed_out' };
  const cfg = getConfig();
  return readInvite(() => memberApi(cfg.CONSOLE_API_URL, access, { fetch: uncached }).staffInvite(token, AbortSignal.timeout(VIEW_TIMEOUT_MS)), shownOf(token));
}

/** Ends the kept invite when it is the one that was `shown` refused; another one, opened since, stays. */
export async function endStaffInvite(shown: string): Promise<void> {
  const jar = await cookies();
  const token = jar.get(INVITE_COOKIE)?.value;
  if (!isInviteToken(token) || shown !== shownOf(token)) return;
  const c = inviteCookie('clear', getConfig().CONSOLE_ENVIRONMENT);
  jar.set(c.name, c.value, c.options);
}

/** Accepts the kept invite when it is the one that was `shown`; when another link was opened since, nothing is called. */
export async function acceptStaffInvite(shown: string): Promise<Outcome> {
  const jar = await cookies();
  const token = jar.get(INVITE_COOKIE)?.value;
  if (!isInviteToken(token)) return { kind: 'none' };
  const { landing, access } = await requestContext();
  if (landing.kind === 'signed_out' || !access) return { kind: 'signed_out' };
  if (shown !== shownOf(token)) return { kind: 'changed' };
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
