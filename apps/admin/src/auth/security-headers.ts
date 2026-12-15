// The console's security headers (T-1510, REQ-AUTH-009, ADR-020 section 8). Pure: the Next proxy puts them on every answer it makes (a gated page,
// an exempt page, a redirect to sign-in) and `next.config.ts` puts the nonce-less form on the static paths the proxy never sees.

/** Two years, subdomains included, no preload: the console is on its own host, and the preload list cannot be left once joined. */
export const HSTS = 'max-age=63072000; includeSubDomains';

export interface SecurityHeaderOptions {
  /** `ADMIN_ENVIRONMENT`: HSTS is not sent by a local console, which is plain http (a browser ignores it there, and it would pin `localhost`). */
  readonly environment: string;
  /** A per-request nonce for the inline scripts Next streams with each page (the RSC payload and bootstrap). Absent for static files, which have none. */
  readonly nonce?: string | undefined;
  /** `next dev` only: React's development build needs `eval`. Never set in a production build. */
  readonly development?: boolean | undefined;
}

/** A fresh 128-bit nonce, base64 (the CSP nonce alphabet), for one request. */
export function newNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return btoa(String.fromCharCode(...bytes));
}

/**
 * The policy. Every page is rendered per request (`force-dynamic`), so Next can stamp the request's nonce on its inline scripts: it reads the
 * nonce from the `Content-Security-Policy` request header the proxy forwards. `'strict-dynamic'` lets those scripts load their chunks; the
 * `'self'` beside it is for old browsers and is ignored where `'strict-dynamic'` is understood. Styles: the shell and pages use React `style=`
 * attributes, which a nonce cannot cover, so `style-src` allows inline styles (no script can run from a style); scripts are the part that is strict.
 */
export function contentSecurityPolicy(o: { nonce?: string | undefined; development?: boolean | undefined } = {}): string {
  const scripts = o.nonce ? `script-src 'self' 'nonce-${o.nonce}' 'strict-dynamic'${o.development ? " 'unsafe-eval'" : ''}` : undefined;
  return [
    "default-src 'self'",
    ...(scripts ? [scripts, "style-src 'self' 'unsafe-inline'"] : []),
    "img-src 'self' data:",
    "connect-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "object-src 'none'",
  ].join('; ');
}

/** The headers for one answer, name to value (lower case). */
export function securityHeaders(o: SecurityHeaderOptions): Record<string, string> {
  return {
    ...(o.environment === 'local' ? {} : { 'strict-transport-security': HSTS }),
    'content-security-policy': contentSecurityPolicy(o),
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer',
  };
}

/** Sets every header of `securityHeaders` on a response or a request. */
export function applySecurityHeaders(target: { set(name: string, value: string): unknown }, o: SecurityHeaderOptions): void {
  for (const [name, value] of Object.entries(securityHeaders(o))) target.set(name, value);
}

/** What `PROXY_MATCHER` leaves alone: a path that starts with one of these (the matcher's negative lookahead has no boundary, and its `.` matches any character). */
export const PROXY_SKIPPED_PREFIXES = ['_next/static', '_next/image', 'favicon.ico', 'healthz'] as const;

/**
 * The paths the proxy matcher skips, as one `next.config.ts` `headers()` rule built from the same prefixes, so `/healthz/x`, `/_next/imagex` and
 * the like get the headers too. Evaluated at build time, so there is no nonce and no environment: no HSTS here (the pages carry it, and a browser
 * applies it to the whole host), everything else as on a page.
 */
export function staticPathHeaders(): { source: string; headers: { key: string; value: string }[] }[] {
  const headers = Object.entries(securityHeaders({ environment: 'static' }))
    .filter(([key]) => key !== 'strict-transport-security')
    .map(([key, value]) => ({ key, value }));
  return [{ source: `/:path((?:${PROXY_SKIPPED_PREFIXES.join('|')}).*)`, headers }];
}
