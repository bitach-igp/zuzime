// TST-AUTH-009 (a), (b), (c), (f) of T-1510: the console's headers on every answer, no image optimiser, the cookie prefix rule through the real proxy,
// and no secret in any header or log line. The proxy tests run the real `proxy.ts` (the file Next runs), with the API's session lookup faked.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { exportJWK, generateKeyPair } from 'jose';
import nextConfig from '../../next.config.ts';
import { PROXY_MATCHER } from './proxy.ts';
import { contentSecurityPolicy, HSTS, newNonce, PROXY_SKIPPED_PREFIXES, securityHeaders, staticPathHeaders } from './security-headers.ts';

// Next's own matcher compiler (no typings ship for it): the headers() source is matched the way the router matches it.
const { pathToRegexp } = createRequire(import.meta.url)('next/dist/compiled/path-to-regexp') as { pathToRegexp: (source: string) => RegExp };

const STAFF = { sessionId: '01932e5a-0000-7000-8000-0000000000a1', staffId: '01932e5a-0000-7000-8000-0000000000b1', displayName: 'Dana', roles: ['ops'], expiresAt: '2026-12-15T17:00:00.000Z' };
const SECRET = 'staff-secret-value-0123456789';
const BASE = 'https://admin.staging.zuz.example';

describe('the header set (TST-AUTH-009 a)', () => {
  it('carries HSTS outside local, nosniff, DENY, no-referrer and a CSP that forbids framing, with the nonce on scripts only', () => {
    const h = securityHeaders({ environment: 'production', nonce: 'NONCE123' });
    expect(h['strict-transport-security']).toBe(HSTS);
    expect(HSTS).toBe('max-age=63072000; includeSubDomains');
    expect(h['x-content-type-options']).toBe('nosniff');
    expect(h['x-frame-options']).toBe('DENY');
    expect(h['referrer-policy']).toBe('no-referrer');
    const csp = h['content-security-policy']!;
    for (const d of ["default-src 'self'", "frame-ancestors 'none'", "base-uri 'none'", "form-action 'self'", "object-src 'none'", "script-src 'self' 'nonce-NONCE123' 'strict-dynamic'"]) expect(csp.split('; ')).toContain(d);
    // No unsafe script source in a production build, and no wildcard or remote source anywhere.
    expect(csp).not.toMatch(/script-src[^;]*'unsafe-(inline|eval)'/);
    expect(csp).not.toMatch(/\*|https?:/);
    expect(securityHeaders({ environment: 'local', nonce: 'n' })).not.toHaveProperty('strict-transport-security');
    expect(contentSecurityPolicy({ nonce: 'n', development: true })).toContain("'unsafe-eval'");
    expect(contentSecurityPolicy({ nonce: 'n' })).not.toContain("'unsafe-eval'");
  });

  it('a nonce is 128 random bits and never repeats', () => {
    const seen = new Set(Array.from({ length: 50 }, newNonce));
    expect(seen.size).toBe(50);
    for (const n of seen) expect(n).toMatch(/^[A-Za-z0-9+/]{22}==$/);
  });

  it('the static paths the proxy skips get the same policy without a nonce and without HSTS, from next.config headers()', async () => {
    const rules = await nextConfig.headers!();
    expect(rules).toEqual(staticPathHeaders());
    expect(rules).toHaveLength(1);
    for (const r of rules) {
      const byName = Object.fromEntries(r.headers.map((h) => [h.key, h.value]));
      expect(byName['content-security-policy']).toContain("frame-ancestors 'none'");
      expect(byName['content-security-policy']).not.toContain('nonce-');
      expect(byName['x-content-type-options']).toBe('nosniff');
      expect(byName['x-frame-options']).toBe('DENY');
      expect(byName['referrer-policy']).toBe('no-referrer');
      expect(byName).not.toHaveProperty('strict-transport-security');
    }
  });
});

describe('the static rule matches exactly what the proxy matcher skips (T-1510)', () => {
  it('for every probe path, the headers() source matches if and only if PROXY_MATCHER does not', async () => {
    const [rule] = await nextConfig.headers!();
    const headersRe = pathToRegexp(rule!.source);
    const matcherRe = new RegExp(`^${PROXY_MATCHER[0]}$`);
    expect(/\(\?!([^)]*)\)/.exec(PROXY_MATCHER[0]!)![1]!.split('|')).toEqual([...PROXY_SKIPPED_PREFIXES]);
    const skipped = ['/healthz', '/healthz/', '/healthz/x', '/healthzx', '/_next/image', '/_next/image/a', '/_next/imagex', '/_next/image?x', '/_next/static/chunks/a.js', '/_next/staticx', '/favicon.ico', '/favicon.ico/x', '/favicon.icoX', '/faviconXico'];
    const gated = ['/', '/customers', '/auth/sign-in', '/_next', '/_next/data/x.json', '/_next/other', '/health', '/a/healthz', '/favicon', '/icon.ico', '/image'];
    for (const p of skipped) expect([p, headersRe.test(p), matcherRe.test(p)], p).toEqual([p, true, false]);
    for (const p of gated) expect([p, headersRe.test(p), matcherRe.test(p)], p).toEqual([p, false, true]);
  });
});

describe('no image optimiser (TST-AUTH-009 b)', () => {
  it('next.config turns the optimiser off, and the installed Next answers 404 before it fetches anything when it is off', () => {
    expect(nextConfig.images).toEqual({ unoptimized: true });
    const server = fs.readFileSync(new URL('../../node_modules/next/dist/server/next-server.js', import.meta.url), 'utf8');
    // The guard sits ahead of parameter validation and of the upstream fetch: a version bump that moves it fails here.
    const guard = server.indexOf('imagesConfig.unoptimized');
    expect(guard).toBeGreaterThan(0);
    expect(server.slice(guard, guard + 120)).toContain('render404');
    expect(guard).toBeLessThan(server.indexOf('validateParams(req.originalRequest'));
    expect(guard).toBeLessThan(server.indexOf('this.imageOptimizer(req, res'));
  });

  it('/_next/image stays outside the proxy matcher only because it answers 404 for every URL; it is not an app route either', () => {
    const re = new RegExp(`^${PROXY_MATCHER[0]}$`);
    expect(re.test('/_next/image')).toBe(false);
    expect(fs.existsSync(new URL('../../app/_next', import.meta.url))).toBe(false);
  });
});

describe('through the real proxy (TST-AUTH-009 a, c, f)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.resetModules();
  });

  async function boot(extra: Record<string, string> = {}) {
    vi.resetModules();
    const { privateKey } = await generateKeyPair('ES256', { extractable: true });
    const env = {
      NODE_ENV: 'production',
      ADMIN_ENVIRONMENT: 'staging',
      ADMIN_BASE_URL: BASE,
      ADMIN_DATA: 'api',
      ADMIN_API_URL_IL: 'https://api-il.staging.zuz.example/v1',
      ADMIN_API_SIGNING_KEY: JSON.stringify(await exportJWK(privateKey)),
      ADMIN_API_SIGNING_KID: 'zuz-staging-admin-1',
      ...extra,
    };
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
    const api = { answer: (): Response => Response.json(STAFF) };
    vi.stubGlobal('fetch', async () => api.answer());
    const { NextRequest } = await import('next/server');
    const { default: proxy } = await import('../../proxy.ts');
    const call = (path: string, init: { cookie?: string; base?: string } = {}) => proxy(new NextRequest(`${init.base ?? BASE}${path}`, { headers: init.cookie ? { cookie: init.cookie } : {} }));
    return { api, call };
  }

  const expectHeaders = (res: Response, hsts: boolean) => {
    expect(res.headers.get('strict-transport-security')).toBe(hsts ? HSTS : null);
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    const csp = res.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("frame-ancestors 'none'");
    return csp;
  };

  it('(a) a gated page, an exempt page and a redirect to sign-in each carry every header, and the CSP nonce is fresh per request', async () => {
    const { api, call } = await boot();
    const gated = await call('/customers/abc', { cookie: `__Host-zuz_admin_staff=${SECRET}` });
    const exempt = await call('/auth/sign-in');
    const redirect = await call('/customers/abc');
    api.answer = () => Response.json({ code: 'UNAUTHENTICATED' }, { status: 401 });
    const stale = await call('/customers/abc', { cookie: `__Host-zuz_admin_staff=${SECRET}` });
    expect([gated.status, exempt.status, redirect.status, stale.status]).toEqual([200, 200, 303, 303]);
    const nonces = new Set<string>();
    for (const res of [gated, exempt, redirect, stale]) {
      const csp = expectHeaders(res, true);
      nonces.add(/'nonce-([^']+)'/.exec(csp)![1]!);
    }
    expect(nonces.size).toBe(4);
    // On a page, Next reads the nonce from the request header the pages see: it is the answer's own.
    for (const res of [gated, exempt]) expect(res.headers.get('x-middleware-request-content-security-policy')).toBe(res.headers.get('content-security-policy'));
    expect((res => res.headers.get('cache-control'))(gated)).toBe('no-store');
  });

  it('(a) a failed session lookup is a bare 500 with the headers and no-store: not a redirect, not a pass, not a cleared cookie, no body', async () => {
    const { api, call } = await boot();
    const lines: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(' ')));
    for (const answer of [() => new Response('boom', { status: 500 }), () => Response.json({ nope: true }), (): Response => { throw new TypeError('fetch failed'); }]) {
      api.answer = answer;
      const res = await call('/customers/abc', { cookie: `__Host-zuz_admin_staff=${SECRET}` });
      expect(res.status).toBe(500);
      expect(await res.text()).toBe('');
      expect(res.headers.get('location')).toBeNull();
      expect(res.headers.get('set-cookie')).toBeNull();
      expect(res.headers.get('x-middleware-next')).toBeNull();
      expect(res.headers.get('cache-control')).toBe('no-store');
      expectHeaders(res, true);
    }
    expect(lines).toHaveLength(3);
    expect(lines.join('\n')).toContain('Staff session lookup failed: HTTP 500');
    expect(lines.join('\n')).not.toContain(SECRET);
  });

  it('(a) a client-sent Content-Security-Policy request header is replaced, not forwarded', async () => {
    const { NextRequest } = await (async () => (await boot(), import('next/server')))();
    const { default: proxy } = await import('../../proxy.ts');
    const res = await proxy(new NextRequest(`${BASE}/auth/sign-in`, { headers: { 'content-security-policy': "script-src 'unsafe-inline'; x-evil" } }));
    expect(res.headers.get('x-middleware-request-content-security-policy')).not.toContain('x-evil');
    expect(res.headers.get('x-middleware-request-content-security-policy')).toContain("frame-ancestors 'none'");
  });

  it('(a) a local console sends no HSTS but every other header', async () => {
    const { call } = await boot({ ADMIN_ENVIRONMENT: 'local', ADMIN_BASE_URL: 'http://localhost:3100' });
    for (const path of ['/auth/sign-in', '/customers/abc']) expectHeaders(await call(path, { base: 'http://localhost:3100' }), false);
  });

  it('(c) the clear-cookie answer uses the same __Host- name and attributes: Secure, Path=/, no Domain, even behind an http hop', async () => {
    const { api, call } = await boot();
    api.answer = () => Response.json({ code: 'UNAUTHENTICATED' }, { status: 401 });
    const set = (await call('/customers/abc', { cookie: `__Host-zuz_admin_staff=${SECRET}`, base: 'http://admin.staging.zuz.example' })).headers.get('set-cookie') ?? '';
    expect(set).toMatch(/^__Host-zuz_admin_staff=;/);
    expect(set).toMatch(/; Secure/i);
    expect(set).toMatch(/; Path=\/(;|$)/i);
    expect(set).not.toMatch(/Domain/i);
  });

  it('(f) no header value and no log line carries the session secret, on a pass, a redirect, a clear and a failure', async () => {
    const { api, call } = await boot();
    const lines: string[] = [];
    const grab = (...args: unknown[]) => void lines.push(args.map((a) => (typeof a === 'string' ? a : a instanceof Error ? `${a.message}\n${a.stack}` : JSON.stringify(a))).join(' '));
    for (const m of ['log', 'info', 'warn', 'error', 'debug', 'trace'] as const) vi.spyOn(console, m).mockImplementation(grab);
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => (grab(String(chunk)), true));
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => (grab(String(chunk)), true));
    const cookie = `__Host-zuz_admin_staff=${SECRET}`;
    const answers: Response[] = [await call('/customers/abc', { cookie }), await call('/auth/sign-in', { cookie }), await call('/customers/abc')];
    api.answer = () => Response.json({ code: 'UNAUTHENTICATED' }, { status: 401 });
    answers.push(await call('/customers/abc', { cookie }));
    api.answer = () => new Response('boom', { status: 500 });
    answers.push(await call('/customers/abc', { cookie }));
    expect(answers).toHaveLength(5);
    // `x-middleware-*` is Next's internal channel to the pages (the forwarded request headers, cookie included); Next removes it before the answer is sent.
    for (const res of answers) for (const [name, value] of res.headers) if (!name.startsWith('x-middleware-')) expect(`${name}: ${value}`, name).not.toContain(SECRET);
    for (const line of lines) expect(line).not.toContain(SECRET);
    // Positive control: the walk saw the secret where it is meant to be, so the absence above means something.
    expect([...answers[0]!.headers].some(([name, value]) => name.startsWith('x-middleware-') && value.includes(SECRET))).toBe(true);
  });
});
