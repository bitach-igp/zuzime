// TST-AUTH-009 (REQ-AUTH-009, T-0116, T-1499, T-1492): the session gate. There is no VPN and no IP check (owner answer 8, ADR-020), and no
// identity provider (T-1492): the staff passkey session is the only way in.
// Given a request from any address, when /admin is requested, then the session decides.
import fs from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLocalJWKSet, exportJWK, generateKeyPair, jwtVerify } from 'jose';
import { adminProxy, PROXY_MATCHER } from './proxy.ts';
import { SIGN_IN_REASON_TEXT } from './guard.ts';
import { parseAdminConfig } from '../config.ts';
import type { StaffResolver } from './staff-session.ts';

const headers = (h: Record<string, string>) => ({ get: (n: string) => h[n.toLowerCase()] ?? null });
const req = (path: string, ip: string | undefined, cookie?: string) => ({ method: 'GET', path, headers: headers(ip === undefined ? {} : { 'x-forwarded-for': ip }), staffCookie: cookie });

const STAFF = { sessionId: '01932e5a-0000-7000-8000-0000000000a1', staffId: '01932e5a-0000-7000-8000-0000000000b1', displayName: 'Dana', roles: ['ops', 'finance'], expiresAt: '2026-12-15T17:00:00.000Z' };
const SECRET = 'staff-secret-value-0123456789';
const BASE = 'https://admin.staging.zuz.example';

const resolver = (answer: 'signed_out' | typeof STAFF | Error) => {
  const calls: { secret: string; ip: string | undefined }[] = [];
  const staff: StaffResolver = async (secret, ip) => {
    calls.push({ secret, ip });
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return { staff, calls };
};

describe('admin proxy (TST-AUTH-009)', () => {
  it('a request from any address reaches the session check: no 403 for the address, whatever the header says', async () => {
    const { staff } = resolver(STAFF);
    const addresses = ['203.0.113.9', '10.8.3.4', '::ffff:10.8.3.4', 'fd00:1234::7', '203.0.113.9, 10.8.1.1', 'not-an-ip', ''];
    for (const ip of [...addresses, undefined]) {
      for (const path of ['/', '/customers/abc', '/providers']) {
        expect(await adminProxy(req(path, ip, SECRET), { staff, baseUrl: BASE })).toEqual({ kind: 'next', subject: STAFF.staffId, roles: ['ops', 'finance'], sessionId: STAFF.sessionId });
        expect((await adminProxy(req(path, ip), { staff, baseUrl: BASE })).kind).toBe('redirect');
      }
    }
    // The 403 problem is gone from the result type: nothing the gate answers carries a status.
    const results = await Promise.all(addresses.map((ip) => adminProxy(req('/customers/abc', ip), { staff, baseUrl: BASE })));
    for (const r of results) expect(r).not.toHaveProperty('problem');
  });

  it('without a session the return path is kept; the sign-in flow itself passes from any address', async () => {
    const { staff } = resolver(STAFF);
    const r = await adminProxy({ method: 'GET', path: '/customers/abc', search: '?tab=cases', headers: headers({ 'x-forwarded-for': '203.0.113.9' }) }, { staff, baseUrl: BASE });
    expect(r).toEqual({ kind: 'redirect', reason: 'no_session', location: '/auth/sign-in?reason=no_session&return_to=%2Fcustomers%2Fabc%3Ftab%3Dcases' });
    for (const ip of ['203.0.113.9', '10.8.3.4', undefined]) {
      for (const path of ['/auth/sign-in', '/auth/enrol', '/auth/sign-out']) expect((await adminProxy(req(path, ip), { staff, baseUrl: BASE })).kind).toBe('next');
    }
  });

  // T-1492 (c): the OIDC flow's paths are ordinary gated paths now, and their routes are gone.
  it('(c) /auth/start and /auth/callback are gated paths: they redirect to sign-in, and their routes no longer exist', async () => {
    const { staff, calls } = resolver('signed_out');
    for (const path of ['/auth/start', '/auth/callback']) {
      expect(await adminProxy({ method: 'GET', path, headers: headers({}) }, { staff, baseUrl: BASE })).toMatchObject({ kind: 'redirect', reason: 'no_session', location: `/auth/sign-in?reason=no_session&return_to=${encodeURIComponent(path)}` });
      expect(await adminProxy({ method: 'GET', path, headers: headers({}) }, { baseUrl: BASE })).toMatchObject({ kind: 'redirect', reason: 'no_session' });
      // A cookie on these paths is resolved (and refused) like on any other gated path.
      expect(await adminProxy(req(path, undefined, SECRET), { staff, baseUrl: BASE })).toMatchObject({ kind: 'redirect', reason: 'expired', clearStaffCookie: true });
      expect(fs.existsSync(new URL(`../..${path.replace('/auth', '/app/auth')}/route.ts`, import.meta.url))).toBe(false);
    }
    // Positive control: the same lookup finds a route file that does exist, so the `false` above means the OIDC routes are gone.
    expect(fs.existsSync(new URL(`../..${'/auth/sign-out'.replace('/auth', '/app/auth')}/route.ts`, import.meta.url))).toBe(true);
    expect(calls.length).toBe(2);
  });

  it('(c) every reason the sign-in page can explain is one the gate produces, and none is left over', async () => {
    const { staff } = resolver('signed_out');
    const produced = new Set<string>();
    for (const [env, cookie] of [[{ staff, baseUrl: BASE }, undefined], [{ staff, baseUrl: BASE }, SECRET], [{ baseUrl: BASE }, undefined], [{ baseUrl: BASE }, SECRET]] as const) {
      const r = await adminProxy(req('/customers/abc', '203.0.113.9', cookie), env);
      if (r.kind === 'redirect') produced.add(r.reason);
    }
    expect([...produced].sort()).toEqual(['expired', 'no_session']);
    expect(Object.keys(SIGN_IN_REASON_TEXT).sort()).toEqual([...produced].sort());
    expect(Object.values(SIGN_IN_REASON_TEXT).join(' ')).not.toMatch(new RegExp(`identity ${'center'}|hardware ${'key'}`, 'i'));
  });

  it('boot config: every data setting is required; nothing falls back to a default; a stale identity-provider key is ignored', async () => {
    const signing = await exportJWK((await generateKeyPair('ES256', { extractable: true })).privateKey);
    const env = {
      NODE_ENV: 'production',
      ADMIN_ENVIRONMENT: 'production',
      ADMIN_BASE_URL: 'https://admin.zuz.example',
      ADMIN_DATA: 'api',
      ADMIN_API_URL_IL: 'https://api-il.zuz.example/v1',
      ADMIN_API_URL_US: 'https://api-us.zuz.example/v1',
      ADMIN_API_SIGNING_KEY: JSON.stringify(signing),
      ADMIN_API_SIGNING_KID: 'admin-1',
    };
    // ADR-013: the API binding needs its URL and signing key; the seeded store is for local and preview only.
    expect(() => parseAdminConfig({ ...env, ADMIN_API_SIGNING_KEY: undefined })).toThrow(/ADMIN_API_SIGNING_KEY/);
    // One API per market (T-0913): IL is required and boot names it when missing; US is optional (T-1180), and both set keep both.
    expect(parseAdminConfig(env)).toMatchObject({ ADMIN_API_URL_IL: 'https://api-il.zuz.example/v1', ADMIN_API_URL_US: 'https://api-us.zuz.example/v1' });
    const ilOnly = parseAdminConfig({ ...env, ADMIN_API_URL_US: undefined });
    expect(ilOnly.ADMIN_DATA === 'api' && ilOnly.ADMIN_API_URL_US).toBeUndefined();
    expect(ilOnly).toMatchObject({ ADMIN_API_URL_IL: 'https://api-il.zuz.example/v1' });
    expect(() => parseAdminConfig({ ...env, ADMIN_API_URL_US: 'not a url' })).toThrow(/ADMIN_API_URL_US/);
    expect(() => parseAdminConfig({ ...env, ADMIN_API_URL_IL: undefined })).toThrow(/ADMIN_API_URL_IL/);
    expect(() => parseAdminConfig({ ...env, ADMIN_API_SIGNING_KEY: JSON.stringify({ kty: 'EC', crv: 'P-256', x: 'a', y: 'b' }) })).toThrow(/private/);
    expect(() => parseAdminConfig({ ...env, ADMIN_DATA: 'memory' })).toThrow(/local and preview/);
    expect(parseAdminConfig({ ...env, ADMIN_DATA: 'memory', ADMIN_ENVIRONMENT: 'preview', NODE_ENV: 'preview' }).ADMIN_DATA).toBe('memory');
  });

  it('the Next proxy exports PROXY_MATCHER as the literal next build requires (T-0915)', () => {
    const source = fs.readFileSync(new URL('../../proxy.ts', import.meta.url), 'utf8');
    const literal = /export const config = \{ matcher: (\[[^\]]*\]) \};/.exec(source)?.[1];
    expect(literal && (JSON.parse(literal.replaceAll("'", '"')) as unknown)).toEqual(PROXY_MATCHER);
  });
});

// TST-AUTH-009 (d): the identity headers belong to the proxy; whatever the client sends is dropped before the pages read them.
describe('client-sent identity headers (TST-AUTH-009 d)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('x-zuz-admin-subject and x-zuz-admin-roles from the client never reach the pages', async () => {
    vi.resetModules();
    const signing = await exportJWK((await generateKeyPair('ES256', { extractable: true })).privateKey);
    const env = {
      NODE_ENV: 'production',
      ADMIN_ENVIRONMENT: 'staging',
      ADMIN_BASE_URL: 'https://admin.staging.zuz.example',
      ADMIN_DATA: 'api',
      ADMIN_API_URL_IL: 'https://api-il.staging.zuz.example/v1',
      ADMIN_API_SIGNING_KEY: JSON.stringify(signing),
      ADMIN_API_SIGNING_KID: 'zuz-staging-admin-1',
    };
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
    const { NextRequest } = await import('next/server');
    const { default: proxy } = await import('../../proxy.ts');
    // An exempt path passes with no session, so the response carries the request headers the pages will see.
    const res = await proxy(new NextRequest('https://admin.staging.zuz.example/auth/sign-in', { headers: { 'x-zuz-admin-subject': 'admin-1', 'x-zuz-admin-roles': 'super-admin', 'x-forwarded-for': '6.6.6.6' } }));
    expect(res.status).toBe(200);
    const forwarded = (res.headers.get('x-middleware-override-headers') ?? '').split(',');
    expect(forwarded).toContain('x-forwarded-for');
    expect(forwarded).not.toContain('x-zuz-admin-subject');
    expect(forwarded).not.toContain('x-zuz-admin-roles');
    // And no 403 for the address: the same call from anywhere is a pass-through, not a problem body.
    expect(res.headers.get('content-type')).not.toBe('application/problem+json');
  });
});

// TST-AUTH-009 (b to e, h, T-1490): the passkey session through the gate and through the real Next proxy.
describe('staff session in the gate (TST-AUTH-009 c, d, e)', () => {
  const withCookie = (path: string, headersIn: Record<string, string> = {}) => ({ method: 'GET', path, headers: headers(headersIn), staffCookie: SECRET });

  it('(b) a cookie the API resolves passes with the staff id, roles and session id, and the browser address is the last hop', async () => {
    const { staff, calls } = resolver(STAFF);
    const r = await adminProxy(withCookie('/customers/abc', { 'x-forwarded-for': '6.6.6.6, 203.0.113.9' }), { staff, baseUrl: BASE });
    expect(r).toEqual({ kind: 'next', subject: STAFF.staffId, roles: ['ops', 'finance'], sessionId: STAFF.sessionId });
    expect(calls).toEqual([{ secret: SECRET, ip: '203.0.113.9' }]);
  });

  it('(c) a 401 redirects to sign-in and clears the cookie; the next request without it just redirects', async () => {
    const { staff } = resolver('signed_out');
    const r = await adminProxy(withCookie('/customers/abc'), { staff, baseUrl: BASE });
    expect(r).toEqual({ kind: 'redirect', reason: 'expired', clearStaffCookie: true, location: '/auth/sign-in?reason=expired&return_to=%2Fcustomers%2Fabc' });
    const none = await adminProxy({ method: 'GET', path: '/customers/abc', headers: headers({}) }, { staff, baseUrl: BASE });
    expect(none).toEqual({ kind: 'redirect', reason: 'no_session', location: '/auth/sign-in?reason=no_session&return_to=%2Fcustomers%2Fabc' });
  });

  it('(c) a 5xx or a network error from the lookup throws: no redirect, no pass', async () => {
    for (const err of [new Error('Staff session lookup failed: HTTP 500'), new TypeError('fetch failed')]) {
      const { staff } = resolver(err);
      await expect(adminProxy(withCookie('/customers/abc'), { staff, baseUrl: BASE })).rejects.toThrow(err.message);
    }
  });

  it('(d) exempt paths never call the API, with or without a cookie', async () => {
    const { staff, calls } = resolver(STAFF);
    for (const path of ['/auth/sign-in', '/auth/enrol', '/auth/sign-out']) {
      expect((await adminProxy(withCookie(path), { staff, baseUrl: BASE })).kind).toBe('next');
    }
    expect(calls).toEqual([]);
  });

  it('(d) static assets and /healthz are outside the proxy matcher, so they never reach the API', () => {
    const re = new RegExp(`^${PROXY_MATCHER[0]}$`);
    for (const p of ['/_next/static/chunk.js', '/_next/image', '/favicon.ico', '/healthz']) expect(re.test(p)).toBe(false);
    for (const p of ['/', '/customers/abc', '/auth/sign-in']) expect(re.test(p)).toBe(true);
  });
});

// TST-AUTH-009 and TST-AUTH-006 (REQ-AUTH-009, REQ-AUTH-006, T-2108): a request that writes is taken only from the console's own pages.
describe('a form post in the gate (TST-AUTH-009, TST-AUTH-006)', () => {
  const PATHS = ['/', '/providers/p1/flip', '/compliance/alerts/a1', '/institutions/new/actions', '/auth', '/authx'];
  const send = (method: string, path: string, h: Record<string, string>, cookie: string | undefined = SECRET) => ({ method, path, headers: headers(h), staffCookie: cookie });
  const PASSED = { kind: 'next', subject: STAFF.staffId, roles: ['ops', 'finance'], sessionId: STAFF.sessionId };

  it('a POST with Sec-Fetch-Site cross-site, same-site or none is refused whatever Origin says, before the session is looked up', async () => {
    const { staff, calls } = resolver(STAFF);
    for (const site of ['cross-site', 'same-site', 'none']) {
      for (const origin of [BASE, 'https://other.example', 'null', undefined]) {
        const h = { 'sec-fetch-site': site, ...(origin ? { origin } : {}) };
        for (const path of PATHS) {
          expect(await adminProxy(send('POST', path, h), { staff, baseUrl: BASE }), `${site} ${origin} ${path}`).toEqual({ kind: 'refuse' });
          expect(await adminProxy({ method: 'POST', path, headers: headers(h) }, { staff, baseUrl: BASE })).toEqual({ kind: 'refuse' });
        }
      }
    }
    expect(calls).toEqual([]);
  });

  it('Sec-Fetch-Site same-origin passes to the session check, also with Origin null', async () => {
    const { staff, calls } = resolver(STAFF);
    for (const h of [{ 'sec-fetch-site': 'same-origin' }, { 'sec-fetch-site': 'same-origin', origin: 'null' }, { 'sec-fetch-site': 'same-origin', origin: BASE }] as Record<string, string>[]) {
      expect(await adminProxy(send('POST', '/providers/p1/flip', h), { staff, baseUrl: BASE })).toEqual(PASSED);
    }
    expect(calls).toHaveLength(3);
    expect(await adminProxy({ method: 'POST', path: '/providers/p1/flip', headers: headers({ 'sec-fetch-site': 'same-origin' }) }, { staff, baseUrl: BASE })).toMatchObject({ kind: 'redirect', reason: 'no_session' });
  });

  it("without Sec-Fetch-Site the console's own Origin passes; another one, null or none is refused", async () => {
    const { staff, calls } = resolver(STAFF);
    for (const h of [{ origin: 'https://other.example' }, { origin: `${BASE}.other.example` }, { origin: 'null' }, {}] as Record<string, string>[]) {
      expect(await adminProxy(send('POST', '/providers/p1/flip', h), { staff, baseUrl: BASE }), JSON.stringify(h)).toEqual({ kind: 'refuse' });
    }
    expect(calls).toEqual([]);
    expect(await adminProxy(send('POST', '/providers/p1/flip', { origin: BASE }), { staff, baseUrl: `${BASE}/` })).toEqual(PASSED);
  });

  it('PUT, PATCH and DELETE are as POST', async () => {
    const { staff, calls } = resolver(STAFF);
    for (const method of ['PUT', 'PATCH', 'DELETE']) {
      expect(await adminProxy(send(method, '/providers/p1/flip', { 'sec-fetch-site': 'cross-site' }), { staff, baseUrl: BASE }), method).toEqual({ kind: 'refuse' });
      expect(await adminProxy(send(method, '/providers/p1/flip', {}), { staff, baseUrl: BASE }), method).toEqual({ kind: 'refuse' });
    }
    expect(calls).toEqual([]);
    for (const method of ['PUT', 'PATCH', 'DELETE']) expect(await adminProxy(send(method, '/providers/p1/flip', { 'sec-fetch-site': 'same-origin' }), { staff, baseUrl: BASE })).toEqual(PASSED);
  });

  it('GET, HEAD and OPTIONS from another site pass to the session check', async () => {
    const { staff, calls } = resolver(STAFF);
    for (const method of ['GET', 'HEAD', 'OPTIONS']) {
      expect(await adminProxy(send(method, '/customers/abc', { 'sec-fetch-site': 'cross-site', origin: 'https://other.example' }), { staff, baseUrl: BASE }), method).toEqual(PASSED);
    }
    expect(calls).toHaveLength(3);
  });

  it('the three session-exempt paths are left as they are', async () => {
    const { staff } = resolver(STAFF);
    for (const path of ['/auth/sign-in', '/auth/enrol', '/auth/sign-out']) {
      for (const h of [{ 'sec-fetch-site': 'cross-site' }, {}] as Record<string, string>[]) {
        expect((await adminProxy(send('POST', path, h), { staff, baseUrl: BASE })).kind, path).toBe('next');
      }
    }
    // Any other path under /auth/ is a write like the rest.
    expect((await adminProxy(send('POST', '/auth/other', { 'sec-fetch-site': 'cross-site' }), { staff, baseUrl: BASE })).kind).toBe('refuse');
  });
});

describe('staff session through the Next proxy (TST-AUTH-009 b, c, h)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.resetModules();
  });

  async function boot(extra: Record<string, string> = {}) {
    vi.resetModules();
    const { privateKey, publicKey } = await generateKeyPair('ES256', { extractable: true });
    const jwks = createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), kid: 'zuz-staging-admin-1', alg: 'ES256', use: 'sig' }] });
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
    const api = { calls: [] as { url: string; secret: string | null; bearer: string; ip: string | null }[], answer: (): Response => Response.json(STAFF) };
    vi.stubGlobal('fetch', async (input: unknown, init?: RequestInit) => {
      const h = new Headers(init?.headers);
      api.calls.push({ url: String(input), secret: h.get('x-staff-session'), bearer: (h.get('authorization') ?? '').slice(7), ip: h.get('x-forwarded-for') });
      return api.answer();
    });
    const { NextRequest } = await import('next/server');
    const { default: proxy } = await import('../../proxy.ts');
    const call = (path: string, init: { method?: string; headers?: Record<string, string>; cookie?: string; base?: string } = {}) =>
      proxy(new NextRequest(`${init.base ?? BASE}${path}`, { method: init.method ?? 'GET', headers: { ...(init.cookie ? { cookie: init.cookie } : {}), ...init.headers } }));
    return { api, call, jwks };
  }

  it('(b) a resolved session reaches the pages on headers the proxy owns; whatever the client sent is dropped', async () => {
    const { api, call, jwks } = await boot();
    const res = await call('/customers/abc', { cookie: `__Host-zuz_admin_staff=${SECRET}`, headers: { 'x-zuz-admin-subject': 'forged', 'x-zuz-admin-roles': 'super-admin', 'x-zuz-admin-session': 'forged-session', 'x-forwarded-for': '6.6.6.6, 203.0.113.9' } });
    expect(res.status).toBe(200);
    expect(res.headers.get('x-middleware-request-x-zuz-admin-subject')).toBe(STAFF.staffId);
    expect(res.headers.get('x-middleware-request-x-zuz-admin-roles')).toBe('ops,finance');
    expect(res.headers.get('x-middleware-request-x-zuz-admin-session')).toBe(STAFF.sessionId);
    expect(api.calls).toHaveLength(1);
    expect(api.calls[0]).toMatchObject({ url: 'https://api-il.staging.zuz.example/v1/admin/auth/session', secret: SECRET, ip: '203.0.113.9' });
    await jwtVerify(api.calls[0]!.bearer, jwks, { issuer: 'zuz-admin', audience: 'zuz-api:admin-auth' });
  });

  it('(b) forged identity headers on a request that carries no session are dropped, not passed on', async () => {
    const { api, call } = await boot();
    for (const path of ['/auth/sign-in', '/auth/enrol']) {
      const res = await call(path, { headers: { 'x-zuz-admin-subject': 'forged', 'x-zuz-admin-roles': 'super-admin', 'x-zuz-admin-session': 'forged-session' } });
      const forwarded = (res.headers.get('x-middleware-override-headers') ?? '').split(',');
      for (const h of ['x-zuz-admin-subject', 'x-zuz-admin-roles', 'x-zuz-admin-session']) expect(forwarded).not.toContain(h);
    }
    expect(api.calls).toEqual([]);
  });

  it('(c) a 401 redirects 303 to sign-in and clears the cookie with its attributes; a 500 is a bare 500 (see security-headers.test.ts)', async () => {
    const { api, call } = await boot();
    api.answer = () => Response.json({ code: 'UNAUTHENTICATED' }, { status: 401 });
    const res = await call('/customers/abc?tab=1', { cookie: `__Host-zuz_admin_staff=${SECRET}` });
    expect(res.status).toBe(303);
    expect(new URL(res.headers.get('location') ?? '').pathname).toBe('/auth/sign-in');
    const set = res.headers.get('set-cookie') ?? '';
    expect(set).toMatch(/^__Host-zuz_admin_staff=;/);
    expect(set).toMatch(/Max-Age=0/i);
    expect(set).toMatch(/HttpOnly/i);
    expect(set).toMatch(/Secure/i);
    expect(set).toMatch(/SameSite=strict/i);
    expect(set).toMatch(/Path=\//i);
    // Without a cookie there is nothing to clear.
    expect((await call('/customers/abc')).headers.get('set-cookie')).toBeNull();
    api.answer = () => new Response('boom', { status: 500 });
    const failed = await call('/customers/abc', { cookie: `__Host-zuz_admin_staff=${SECRET}` });
    expect(failed.status).toBe(500);
  });

  it('(e, T-1624) CONSOLE_ASSERTION_INVALID is a bare 500 with the security headers and no Set-Cookie (the staff cookie is not cleared, nobody is signed out); UNAUTHENTICATED still redirects and clears', async () => {
    const { api, call } = await boot();
    const cookie = `__Host-zuz_admin_staff=${SECRET}`;
    api.answer = () => Response.json({ type: 'https://api.zuz.example/errors/console-assertion-invalid', title: 'Console assertion invalid', status: 401, code: 'CONSOLE_ASSERTION_INVALID' }, { status: 401 });
    const failed = await call('/customers/abc', { cookie });
    expect(failed.status).toBe(500);
    expect(failed.headers.get('set-cookie')).toBeNull();
    expect(failed.headers.get('location')).toBeNull();
    expect(failed.headers.get('cache-control')).toBe('no-store');
    expect(failed.headers.get('x-content-type-options')).toBe('nosniff');
    expect(failed.headers.get('content-security-policy')).toBeTruthy();
    // the same for a 401 with no problem body of its own (a gateway): not a sign-out either
    api.answer = () => new Response('<html>unauthorized</html>', { status: 401 });
    const gateway = await call('/customers/abc', { cookie });
    expect([gateway.status, gateway.headers.get('set-cookie')]).toEqual([500, null]);
    api.answer = () => Response.json({ code: 'UNAUTHENTICATED' }, { status: 401 });
    const dead = await call('/customers/abc', { cookie });
    expect(dead.status).toBe(303);
    expect(dead.headers.get('set-cookie') ?? '').toMatch(/^__Host-zuz_admin_staff=;/);
  });

  it('(T-1628 c) a gate that throws logs one line starting "admin proxy: gate failed:" with the error and the problem code, and nothing of the cookie value', async () => {
    const { api, call } = await boot();
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    api.answer = () => Response.json({ code: 'CONSOLE_ASSERTION_INVALID' }, { status: 401 });
    const res = await call('/customers/abc', { cookie: `__Host-zuz_admin_staff=${SECRET}` });
    expect(res.status).toBe(500);
    expect(log).toHaveBeenCalledTimes(1);
    const line = log.mock.calls[0]!.map(String).join(' ');
    expect(line).toMatch(/^admin proxy: gate failed:/);
    expect(line).toMatch(/CONSOLE_ASSERTION_INVALID/);
    expect(line).not.toContain(SECRET);
  });

  it('(T-2108) a refused POST is a bare 403 with no-store and the security headers, and makes no API call', async () => {
    const { api, call } = await boot();
    const cookie = `__Host-zuz_admin_staff=${SECRET}`;
    for (const sent of [{ cookie }, {}]) {
      const res = await call('/providers/p1/flip', { ...sent, method: 'POST', headers: { 'sec-fetch-site': 'cross-site', origin: BASE } });
      expect(res.status).toBe(403);
      expect(await res.text()).toBe('');
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(res.headers.get('content-security-policy')).toMatch(/frame-ancestors 'none'/);
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(res.headers.get('strict-transport-security')).toBeTruthy();
      expect(res.headers.get('location')).toBeNull();
      expect(res.headers.get('set-cookie')).toBeNull();
      expect(res.headers.get('x-middleware-next')).toBeNull();
    }
    expect(api.calls).toEqual([]);
    const own = await call('/providers/p1/flip', { cookie, method: 'POST', headers: { 'sec-fetch-site': 'same-origin' } });
    expect(own.status).toBe(200);
    expect(own.headers.get('x-middleware-next')).toBe('1');
    expect(api.calls).toHaveLength(1);
    // Without Sec-Fetch-Site the Origin to match is ADMIN_BASE_URL's, whatever address the request arrives on (behind a load balancer).
    const inner = 'https://console.internal.example';
    const post = (origin: string) => call('/providers/p1/flip', { cookie, base: inner, method: 'POST', headers: { origin } });
    expect((await post(BASE)).status).toBe(200);
    expect((await post(inner)).status).toBe(403);
    expect(api.calls).toHaveLength(2);
  });

  it('(c) the cleared cookie is not Secure only for a local console over http', async () => {
    const { api, call } = await boot({ ADMIN_ENVIRONMENT: 'local', ADMIN_BASE_URL: 'http://localhost:3100' });
    api.answer = () => Response.json({ code: 'UNAUTHENTICATED' }, { status: 401 });
    const res = await call('/customers/abc', { cookie: `zuz_admin_staff=${SECRET}`, base: 'http://localhost:3100' });
    expect(res.headers.get('set-cookie') ?? '').not.toMatch(/Secure/i);
    // A local console reads and clears the plain name, never the prefixed one (T-1510 c).
    expect(res.status).toBe(303);
    expect(res.headers.get('set-cookie') ?? '').toMatch(/^zuz_admin_staff=;/);
    expect(api.calls).toHaveLength(1);
    const prefixed = await call('/customers/abc', { cookie: `__Host-zuz_admin_staff=${SECRET}`, base: 'http://localhost:3100' });
    expect(new URL(prefixed.headers.get('location') ?? '').searchParams.get('reason')).toBe('no_session');
    expect(api.calls).toHaveLength(1);
  });

  // T-1510 (c): the old bare name is not a session outside local; the person signs in again.
  it('(c) a cookie under the old name zuz_admin_staff is not honoured on a deployed console: no API lookup, a redirect to sign-in', async () => {
    const { api, call } = await boot();
    const res = await call('/customers/abc', { cookie: `zuz_admin_staff=${SECRET}` });
    expect(res.status).toBe(303);
    expect(new URL(res.headers.get('location') ?? '').searchParams.get('reason')).toBe('no_session');
    expect(api.calls).toEqual([]);
    expect(res.headers.get('set-cookie')).toBeNull();
  });

  it('(e) /auth/start and /auth/callback are gated like any path: they redirect 303 to sign-in, with a stale stray key for the old provider in the environment', async () => {
    const stale = { [`ADMIN_${'OIDC'}_ISSUER`]: 'https://idc.example.com/issuer' };
    const { api, call } = await boot(stale);
    for (const p of ['/auth/start', '/auth/callback']) {
      const res = await call(p);
      expect(res.status).toBe(303);
      expect(new URL(res.headers.get('location') ?? '').pathname).toBe('/auth/sign-in');
    }
    expect(api.calls).toEqual([]);
  });

  it('(h) nothing logs the cookie, the secret, the assertion or a staff token, on a pass, a 401 or a 500', async () => {
    const { api, call } = await boot();
    const lines: string[] = [];
    const grab = (...args: unknown[]) => void lines.push(args.map((a) => (typeof a === 'string' ? a : a instanceof Error ? `${a.message}\n${a.stack}` : JSON.stringify(a))).join(' '));
    for (const m of ['log', 'info', 'warn', 'error', 'debug', 'trace'] as const) vi.spyOn(console, m).mockImplementation(grab);
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => (grab(String(chunk)), true));
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => (grab(String(chunk)), true));
    const cookie = `__Host-zuz_admin_staff=${SECRET}`;
    await call('/customers/abc', { cookie });
    api.answer = () => Response.json({ code: 'UNAUTHENTICATED' }, { status: 401 });
    await call('/customers/abc', { cookie });
    api.answer = () => new Response('boom', { status: 500 });
    grab((await call('/customers/abc', { cookie })).status);
    const forbidden = [SECRET, cookie, ...api.calls.map((c) => c.bearer)];
    expect(api.calls).toHaveLength(3);
    for (const needle of forbidden) for (const line of lines) expect(line).not.toContain(needle);
  });
});

describe('currentActor (TST-AUTH-009 b, g)', () => {
  afterEach(() => {
    vi.doUnmock('next/headers');
    vi.resetModules();
  });

  const actorFor = async (h: Record<string, string>) => {
    vi.resetModules();
    vi.doMock('next/headers', () => ({ headers: async () => new Headers(h) }));
    return (await import('../ui/actor.ts')).currentActor();
  };

  it('reads the session id the proxy set, and has none when the header is absent', async () => {
    expect(await actorFor({ 'x-zuz-admin-subject': STAFF.staffId, 'x-zuz-admin-roles': 'ops,finance', 'x-zuz-admin-session': STAFF.sessionId })).toEqual({ subject: STAFF.staffId, roles: ['ops', 'finance'], sessionId: STAFF.sessionId });
    const bare = await actorFor({ 'x-zuz-admin-subject': 'admin-1', 'x-zuz-admin-roles': 'ops' });
    expect(bare).toEqual({ subject: 'admin-1', roles: ['ops'] });
    expect(bare).not.toHaveProperty('sessionId');
  });
});
