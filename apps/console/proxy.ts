// Next.js proxy (T-0608): resolves the session before any page renders. Signed out goes to /sign-in; a
// refreshed pair is written back; the landing reaches the pages on a header only this proxy sets.
// Config is read at boot and crashes the process when anything is missing (constitution art. 6).
import { NextResponse, type NextRequest } from 'next/server';
import { consoleApi } from './src/api.ts';
import { getConfig } from './src/config.ts';
import { localeFrom } from './src/i18n.ts';
import { ACCESS_COOKIE, ACCESS_HEADER, cookieWrites, DEVICE_COOKIE, encodeLanding, INVITE_COOKIE, inviteCookie, LANDING_HEADER, REFRESH_COOKIE, resolveSession } from './src/session.ts';
import { SSO_RETURN_PATH } from './src/sso.ts';
import { continuePage, isInviteToken, STAFF_INVITE_PATH } from './src/staff-invite.ts';

const cfg = getConfig();
const api = consoleApi(cfg.CONSOLE_API_URL);

/**
 * The invite link's first answer (T-1802): the token goes into its cookie and a page of our own moves on to the path without
 * the query. A page, not a redirect: the link is opened from a mail or a message, and strict cookies go only with a request
 * that starts on our own site, as the one this page makes does.
 */
function keepInvite(request: NextRequest): NextResponse {
  const token = request.nextUrl.searchParams.get('token') ?? '';
  const res = new NextResponse(continuePage(localeFrom(request.headers.get('accept-language'))), { headers: { 'content-type': 'text/html; charset=utf-8' } });
  const c = inviteCookie(isInviteToken(token) ? token : 'clear', cfg.CONSOLE_ENVIRONMENT);
  res.cookies.set(c.name, c.value, c.options);
  // The page is text and one link: it loads nothing and no page frames it.
  res.headers.set('content-security-policy', "default-src 'none'; frame-ancestors 'none'");
  res.headers.set('x-content-type-options', 'nosniff');
  return guarded(res);
}

function guarded(res: NextResponse): NextResponse {
  res.headers.set('cache-control', 'no-store');
  res.headers.set('x-frame-options', 'DENY');
  res.headers.set('referrer-policy', 'no-referrer');
  return res;
}

export default async function proxy(request: NextRequest): Promise<NextResponse> {
  const { pathname, searchParams } = request.nextUrl;
  if (pathname === STAFF_INVITE_PATH && searchParams.has('token')) return keepInvite(request);
  // Where a sign-in through the institution ends (T-1814): signed out, so no session is read, refreshed or cleared, and no header
  // of the proxy's own is taken from the client.
  if (pathname === SSO_RETURN_PATH) {
    const headers = new Headers(request.headers);
    headers.delete(LANDING_HEADER);
    headers.delete(ACCESS_HEADER);
    return guarded(NextResponse.next({ request: { headers } }));
  }
  const { landing, write, access } = await resolveSession(api, {
    access: request.cookies.get(ACCESS_COOKIE)?.value,
    refresh: request.cookies.get(REFRESH_COOKIE)?.value,
    device: request.cookies.get(DEVICE_COOKIE)?.value,
  });
  const goTo = (path: string) => NextResponse.redirect(new URL(path, request.nextUrl.origin), { status: 303 });
  // A server action's own post goes on when the session has ended, so that the action can say so (T-2210). The action gets the
  // signed-out landing and no token.
  const signedOutAction = landing.kind === 'signed_out' && request.method === 'POST' && request.headers.has('next-action');
  let res: NextResponse;
  if (landing.kind === 'signed_out' && !signedOutAction) {
    res = goTo('/sign-in');
  } else if (landing.kind !== 'signed_out' && pathname === '/' && request.method === 'GET' && isInviteToken(request.cookies.get(INVITE_COOKIE)?.value)) {
    // Sign-in ends at the landing; a waiting invite is the one place it goes on to.
    res = goTo(STAFF_INVITE_PATH);
  } else {
    const headers = new Headers(request.headers);
    headers.set(LANDING_HEADER, encodeLanding(landing));
    headers.delete(ACCESS_HEADER);
    if (access) headers.set(ACCESS_HEADER, access);
    res = NextResponse.next({ request: { headers } });
  }
  // Nothing is written on that post: a cookie write makes the browser load the page again, which goes to the sign-in and takes the
  // action's words with it. The next page load clears the ended pair.
  for (const c of cookieWrites(signedOutAction ? undefined : write, cfg.CONSOLE_ENVIRONMENT, new Date())) res.cookies.set(c.name, c.value, c.options);
  return guarded(res);
}

// Every page but sign-in (and its server actions), the load balancer's /healthz (T-0047), the IdP's callback (T-1814, its route sets
// the same headers) and Next's own assets. /sso/return stays in: a page cannot set those headers itself.
export const config = { matcher: ['/((?!sign-in|healthz$|healthz/|v1/sso/callback$|_next/|favicon.ico).*)'] };
