// Next.js proxy (the file Next 16 runs in front of every request; `middleware.ts` in older
// versions). Adapts NextRequest to the pure gate in src/auth/proxy.ts. Config is read at boot and
// crashes the process when anything is missing (constitution art. 6).
import { ApiError } from '@zuz/sdk';
import { NextResponse, type NextRequest } from 'next/server';
import { getConfig } from './src/config.ts';
import { ADMIN_ROLES_HEADER, ADMIN_SESSION_HEADER, ADMIN_SUBJECT_HEADER, adminProxy } from './src/auth/proxy.ts';
import { consoleSigner, type ConsoleSigner } from './src/auth/console-assertion.ts';
import { applySecurityHeaders, contentSecurityPolicy, newNonce } from './src/auth/security-headers.ts';
import { assertionClock, clearedStaffSessionCookie, cookieName, resolveStaffSession, STAFF_SESSION_COOKIE_BASE, type StaffResolver } from './src/auth/staff-session.ts';

const cfg = getConfig();
// The session cookie's name on the wire: `__Host-` prefixed outside a local console. A cookie under the old bare name is not read (T-1510).
const STAFF_COOKIE = cookieName(STAFF_SESSION_COOKIE_BASE, cfg.ADMIN_ENVIRONMENT);

// The passkey session (T-1490): the API resolves the cookie's secret on every gated request. Memory data has no API, so no resolver.
let signer: Promise<ConsoleSigner> | undefined;
const staff: StaffResolver | undefined =
  cfg.ADMIN_DATA === 'api'
    ? async (secret, clientIp) => {
        signer ??= consoleSigner(cfg.ADMIN_API_SIGNING_KEY, cfg.ADMIN_API_SIGNING_KID).catch((e: unknown) => {
          signer = undefined; // a failed key import is not cached for the life of the process
          throw e;
        });
        return resolveStaffSession({ baseUrl: cfg.ADMIN_API_URL_IL, signer: await signer, ...assertionClock(cfg) }, secret, { clientIp });
      }
    : undefined;

export default async function proxy(request: NextRequest): Promise<NextResponse> {
  // One nonce per request: the policy on the answer and on the request the pages see, where Next reads it to stamp its inline scripts.
  const security = { environment: cfg.ADMIN_ENVIRONMENT, nonce: newNonce(), development: process.env.NODE_ENV === 'development' };
  let result: Awaited<ReturnType<typeof adminProxy>>;
  try {
    result = await adminProxy(
      {
        method: request.method,
        path: request.nextUrl.pathname,
        search: request.nextUrl.search,
        headers: request.headers,
        staffCookie: request.cookies.get(STAFF_COOKIE)?.value,
      },
      { staff, baseUrl: cfg.ADMIN_BASE_URL },
    );
  } catch (e) {
    // The gate failed (the session lookup: CONSOLE_ASSERTION_INVALID, the console's own key or clock, T-1624; a 5xx, a network error, a body that is not a session; or anything else it throws): a bare 500, never a redirect (not a silent sign-out) and
    // never `next()` (not a pass). Only the error's name and message and the API's problem code are logged: none of them carries the cookie, the secret or the assertion.
    const api = e instanceof ApiError ? e : e instanceof Error && e.cause instanceof ApiError ? e.cause : undefined;
    console.error('admin proxy: gate failed:', e instanceof Error ? `${e.name}: ${e.message}` : 'unknown error', ...(api ? [`(problem code ${api.code})`] : []));
    const res = new NextResponse(null, { status: 500 });
    res.headers.set('cache-control', 'no-store');
    applySecurityHeaders(res.headers, security);
    return res;
  }
  switch (result.kind) {
    case 'refuse': {
      const res = new NextResponse(null, { status: 403 });
      res.headers.set('cache-control', 'no-store');
      applySecurityHeaders(res.headers, security);
      return res;
    }
    case 'redirect': {
      const res = NextResponse.redirect(new URL(result.location, request.nextUrl.origin), { status: 303 });
      // A cookie that no longer resolves is cleared on the way to sign-in.
      if (result.clearStaffCookie) res.cookies.set(clearedStaffSessionCookie({ environment: cfg.ADMIN_ENVIRONMENT, protocol: request.nextUrl.protocol }));
      applySecurityHeaders(res.headers, security);
      return res;
    }
    case 'next': {
      // Identity travels to the pages on request headers the proxy owns; anything the client sent is dropped.
      const headers = new Headers(request.headers);
      headers.delete(ADMIN_SUBJECT_HEADER);
      headers.delete(ADMIN_ROLES_HEADER);
      headers.delete(ADMIN_SESSION_HEADER);
      if (result.subject) headers.set(ADMIN_SUBJECT_HEADER, result.subject);
      if (result.roles.length) headers.set(ADMIN_ROLES_HEADER, result.roles.join(','));
      if (result.sessionId) headers.set(ADMIN_SESSION_HEADER, result.sessionId);
      headers.set('content-security-policy', contentSecurityPolicy(security));
      const res = NextResponse.next({ request: { headers } });
      res.headers.set('cache-control', 'no-store');
      applySecurityHeaders(res.headers, security);
      return res;
    }
  }
}

// Next reads the matcher at build time and only from a literal; src/auth/proxy.test.ts keeps it equal to
// PROXY_MATCHER (T-0915).
export const config = { matcher: ['/((?!_next/static|_next/image|favicon.ico|healthz).*)'] };
