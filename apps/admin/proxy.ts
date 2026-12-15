// Next.js proxy (the file Next 16 runs in front of every request; `middleware.ts` in older
// versions). Adapts NextRequest to the pure gate in src/auth/proxy.ts. Config is read at boot and
// crashes the process when anything is missing (constitution art. 6).
import { createRemoteJWKSet } from 'jose';
import { NextResponse, type NextRequest } from 'next/server';
import { getConfig, oidcConfigured } from './src/config.ts';
import { ADMIN_ROLES_HEADER, ADMIN_SESSION_HEADER, ADMIN_SUBJECT_HEADER, adminProxy } from './src/auth/proxy.ts';
import { SESSION_COOKIE } from './src/auth/session.ts';
import { consoleSigner, type ConsoleSigner } from './src/auth/console-assertion.ts';
import { clearedStaffSessionCookie, resolveStaffSession, STAFF_SESSION_COOKIE, type StaffResolver } from './src/auth/staff-session.ts';

const cfg = getConfig();
// Without an identity provider no key set is built and every sign-in is closed (T-1507).
const verifier = oidcConfigured(cfg) ? { jwks: createRemoteJWKSet(new URL(cfg.ADMIN_OIDC_JWKS_URL)), issuer: cfg.ADMIN_OIDC_ISSUER, audience: cfg.ADMIN_OIDC_AUDIENCE } : undefined;

// The passkey session (T-1490): the API resolves the cookie's secret on every gated request. Memory data has no API, so no resolver.
let signer: Promise<ConsoleSigner> | undefined;
const staff: StaffResolver | undefined =
  cfg.ADMIN_DATA === 'api'
    ? async (secret, clientIp) => {
        signer ??= consoleSigner(cfg.ADMIN_API_SIGNING_KEY, cfg.ADMIN_API_SIGNING_KID).catch((e: unknown) => {
          signer = undefined; // a failed key import is not cached for the life of the process
          throw e;
        });
        return resolveStaffSession({ baseUrl: cfg.ADMIN_API_URL_IL, signer: await signer }, secret, { clientIp });
      }
    : undefined;

export default async function proxy(request: NextRequest): Promise<NextResponse> {
  const result = await adminProxy(
    {
      path: request.nextUrl.pathname,
      search: request.nextUrl.search,
      headers: request.headers,
      sessionCookie: request.cookies.get(SESSION_COOKIE)?.value,
      staffCookie: request.cookies.get(STAFF_SESSION_COOKIE)?.value,
    },
    { verifier, staff },
  );
  switch (result.kind) {
    case 'redirect': {
      const res = NextResponse.redirect(new URL(result.location, request.nextUrl.origin), { status: 303 });
      // A cookie that no longer resolves is cleared on the way to sign-in.
      if (result.clearStaffCookie) res.cookies.set(clearedStaffSessionCookie({ environment: cfg.ADMIN_ENVIRONMENT, protocol: request.nextUrl.protocol }));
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
      const res = NextResponse.next({ request: { headers } });
      res.headers.set('cache-control', 'no-store');
      res.headers.set('x-frame-options', 'DENY');
      res.headers.set('referrer-policy', 'no-referrer');
      return res;
    }
  }
}

// Next reads the matcher at build time and only from a literal; src/auth/proxy.test.ts keeps it equal to
// PROXY_MATCHER (T-0915).
export const config = { matcher: ['/((?!_next/static|_next/image|favicon.ico|healthz).*)'] };
