// TST-AUTH-009 (REQ-AUTH-009, T-0116, T-1499): the session gate. There is no VPN and no IP check (owner answer 8, ADR-020):
// Given a request from any address, when /admin is requested, then the session decides.
import fs from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLocalJWKSet, exportJWK, generateKeyPair, jwtVerify, SignJWT } from 'jose';
import { adminProxy, PROXY_MATCHER, type ProxyEnv } from './proxy.ts';
import { SIGN_IN_REASON_TEXT } from './guard.ts';
import { parseAdminConfig } from '../config.ts';
import type { StaffResolver } from './staff-session.ts';

const ISSUER = 'https://idc.example.com/oidc';
const AUDIENCE = 'zuz-admin';
const NOW = new Date('2026-11-01T09:00:00Z');

async function makeEnv() {
  const { privateKey, publicKey } = await generateKeyPair('ES256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'ES256', use: 'sig' };
  const env: ProxyEnv = { verifier: { jwks: createLocalJWKSet({ keys: [jwk] }), issuer: ISSUER, audience: AUDIENCE }, now: NOW };
  const token = (claims: Record<string, unknown>, opts: { exp?: Date; iss?: string } = {}) =>
    new SignJWT({ amr: ['hwk', 'mfa'], roles: ['ops'], ...claims })
      .setProtectedHeader({ alg: 'ES256', kid: 'k1' })
      .setIssuer(opts.iss ?? ISSUER)
      .setAudience(AUDIENCE)
      .setSubject('admin-1')
      .setIssuedAt(Math.floor(NOW.getTime() / 1000) - 60)
      .setExpirationTime(opts.exp ?? Math.floor(NOW.getTime() / 1000) + 3600)
      .sign(privateKey);
  return { env, token };
}

const headers = (h: Record<string, string>) => ({ get: (n: string) => h[n.toLowerCase()] ?? null });
const req = (path: string, ip: string | undefined, cookie?: string) => ({ path, headers: headers(ip === undefined ? {} : { 'x-forwarded-for': ip }), sessionCookie: cookie });

describe('admin proxy (TST-AUTH-009)', () => {
  it('a request from any address reaches the session check: no 403 for the address, whatever the header says', async () => {
    const { env, token } = await makeEnv();
    const good = await token({});
    const addresses = ['203.0.113.9', '10.8.3.4', '::ffff:10.8.3.4', 'fd00:1234::7', '203.0.113.9, 10.8.1.1', 'not-an-ip', ''];
    for (const ip of [...addresses, undefined]) {
      for (const path of ['/', '/customers/abc', '/providers']) {
        expect(await adminProxy(req(path, ip, good), env)).toEqual({ kind: 'next', subject: 'admin-1', roles: ['ops'] });
        expect((await adminProxy(req(path, ip), env)).kind).toBe('redirect');
      }
    }
    // The 403 problem is gone from the result type: nothing the gate answers carries a status.
    const results = await Promise.all(addresses.map((ip) => adminProxy(req('/customers/abc', ip), env)));
    for (const r of results) expect(r).not.toHaveProperty('problem');
  });

  it('without a session the return path is kept; the sign-in flow itself passes from any address', async () => {
    const { env } = await makeEnv();
    const r = await adminProxy({ path: '/customers/abc', search: '?tab=cases', headers: headers({ 'x-forwarded-for': '203.0.113.9' }), sessionCookie: undefined }, env);
    expect(r).toEqual({ kind: 'redirect', reason: 'no_session', location: '/auth/sign-in?reason=no_session&return_to=%2Fcustomers%2Fabc%3Ftab%3Dcases' });
    for (const ip of ['203.0.113.9', '10.8.3.4', undefined]) {
      for (const path of ['/auth/sign-in', '/auth/start', '/auth/callback']) expect((await adminProxy(req(path, ip), env)).kind).toBe('next');
    }
  });

  it('a valid session signed by Identity Center with a phishing-resistant authenticator passes with its identity', async () => {
    const { env, token } = await makeEnv();
    const r = await adminProxy(req('/customers/abc', '203.0.113.9', await token({ amr: ['fido'], roles: ['ops', 'compliance'] })), env);
    expect(r).toEqual({ kind: 'next', subject: 'admin-1', roles: ['ops', 'compliance'] });
    expect((await adminProxy(req('/', '10.8.3.4', await token({ amr: ['swk', 'fido'] })), env)).kind).toBe('next');
  });

  it('password-only, expired, wrong-issuer or tampered sessions are refused with a specific reason', async () => {
    const { env, token } = await makeEnv();
    const reason = async (t: string) => {
      const r = await adminProxy(req('/', '10.8.3.4', t), env);
      return r.kind === 'redirect' ? r.reason : r.kind;
    };
    expect(await reason(await token({ amr: ['pwd', 'otp'] }))).toBe('hardware_key_required');
    expect(await reason(await token({}, { exp: new Date('2026-11-01T08:59:00Z') }))).toBe('expired');
    expect(await reason(await token({}, { iss: 'https://evil.example' }))).toBe('invalid');
    const good = await token({});
    expect(await reason(`${good.slice(0, -4)}AAAA`)).toBe('invalid');
    expect(await reason('not.a.jwt')).toBe('invalid');
  });

  // T-1507 (ADR-020): without an external identity provider every sign-in is closed, from any address.
  it('with no identity provider every gated path is sent to sign-in with sign_in_unavailable, cookie or not, from any address', async () => {
    const { token } = await makeEnv();
    const closed: ProxyEnv = { verifier: undefined, now: NOW };
    const location = '/auth/sign-in?reason=sign_in_unavailable&return_to=%2F';
    for (const ip of ['10.8.3.4', '203.0.113.9']) {
      expect(await adminProxy(req('/', ip, await token({})), closed)).toEqual({ kind: 'redirect', reason: 'sign_in_unavailable', location });
      expect(await adminProxy(req('/', ip), closed)).toEqual({ kind: 'redirect', reason: 'sign_in_unavailable', location });
      expect((await adminProxy(req('/auth/sign-in', ip), closed)).kind).toBe('next');
    }
    expect(SIGN_IN_REASON_TEXT.sign_in_unavailable).toBe('Staff sign-in is not available yet.');
  });

  it('boot config: the OIDC keys are all or none; every data setting is required; nothing falls back to a default', async () => {
    const signing = await exportJWK((await generateKeyPair('ES256', { extractable: true })).privateKey);
    const env = {
      NODE_ENV: 'production',
      ADMIN_ENVIRONMENT: 'production',
      ADMIN_BASE_URL: 'https://admin.zuz.example',
      ADMIN_OIDC_ISSUER: ISSUER,
      ADMIN_OIDC_AUDIENCE: AUDIENCE,
      ADMIN_OIDC_CLIENT_ID: 'client',
      ADMIN_OIDC_CLIENT_SECRET: 'secret',
      ADMIN_OIDC_JWKS_URL: `${ISSUER}/keys`,
      ADMIN_DATA: 'api',
      ADMIN_API_URL_IL: 'https://api-il.zuz.example/v1',
      ADMIN_API_URL_US: 'https://api-us.zuz.example/v1',
      ADMIN_API_SIGNING_KEY: JSON.stringify(signing),
      ADMIN_API_SIGNING_KID: 'admin-1',
    };
    expect(() => parseAdminConfig({ ...env, ADMIN_OIDC_CLIENT_SECRET: undefined })).toThrow(/ADMIN_OIDC_CLIENT_SECRET/);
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

// T-1507: with no identity provider the sign-in routes answer a 404 problem and never reach the provider.
describe('sign-in routes with no identity provider (T-1507)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('/auth/start and /auth/callback answer 404 problem+json', async () => {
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
    const start = await import('../../app/auth/start/route.ts');
    const callback = await import('../../app/auth/callback/route.ts');
    for (const res of [await start.GET(new NextRequest('https://admin.staging.zuz.example/auth/start')), await callback.GET(new NextRequest('https://admin.staging.zuz.example/auth/callback?code=x&state=y'))]) {
      expect(res.status).toBe(404);
      expect(res.headers.get('content-type')).toBe('application/problem+json');
      expect(await res.json()).toMatchObject({ status: 404, code: 'NOT_FOUND' });
    }
  });
});

// TST-AUTH-009 (b to e, h, T-1490): the passkey session through the gate and through the real Next proxy.
const STAFF = { sessionId: '01932e5a-0000-7000-8000-0000000000a1', staffId: '01932e5a-0000-7000-8000-0000000000b1', displayName: 'Dana', roles: ['ops', 'finance'], expiresAt: '2026-12-15T17:00:00.000Z' };
const SECRET = 'staff-secret-value-0123456789';
const BASE = 'https://admin.staging.zuz.example';

describe('staff session in the gate (TST-AUTH-009 c, d, e)', () => {
  const resolver = (answer: 'signed_out' | typeof STAFF | Error) => {
    const calls: { secret: string; ip: string | undefined }[] = [];
    const staff: StaffResolver = async (secret, ip) => {
      calls.push({ secret, ip });
      if (answer instanceof Error) throw answer;
      return answer;
    };
    return { staff, calls };
  };
  const withCookie = (path: string, headersIn: Record<string, string> = {}) => ({ path, headers: headers(headersIn), sessionCookie: undefined, staffCookie: SECRET });

  it('(b) a cookie the API resolves passes with the staff id, roles and session id, and the browser address is the last hop', async () => {
    const { staff, calls } = resolver(STAFF);
    const r = await adminProxy(withCookie('/customers/abc', { 'x-forwarded-for': '6.6.6.6, 203.0.113.9' }), { verifier: undefined, staff });
    expect(r).toEqual({ kind: 'next', subject: STAFF.staffId, roles: ['ops', 'finance'], sessionId: STAFF.sessionId });
    expect(calls).toEqual([{ secret: SECRET, ip: '203.0.113.9' }]);
  });

  it('(c) a 401 redirects to sign-in and clears the cookie; the next request without it just redirects', async () => {
    const { staff } = resolver('signed_out');
    const r = await adminProxy(withCookie('/customers/abc'), { verifier: undefined, staff });
    expect(r).toEqual({ kind: 'redirect', reason: 'expired', clearStaffCookie: true, location: '/auth/sign-in?reason=expired&return_to=%2Fcustomers%2Fabc' });
    const none = await adminProxy({ path: '/customers/abc', headers: headers({}), sessionCookie: undefined }, { verifier: undefined, staff });
    expect(none).toEqual({ kind: 'redirect', reason: 'no_session', location: '/auth/sign-in?reason=no_session&return_to=%2Fcustomers%2Fabc' });
  });

  it('(c) a 5xx or a network error from the lookup throws: no redirect, no pass, with an OIDC session present too', async () => {
    const { token, env } = await makeEnv();
    for (const err of [new Error('Staff session lookup failed: HTTP 500'), new TypeError('fetch failed')]) {
      const { staff } = resolver(err);
      await expect(adminProxy(withCookie('/customers/abc'), { verifier: undefined, staff })).rejects.toThrow(err.message);
      await expect(adminProxy({ ...withCookie('/customers/abc'), sessionCookie: await token({}) }, { ...env, staff })).rejects.toThrow(err.message);
    }
  });

  it('(d) exempt paths never call the API, with or without a cookie', async () => {
    const { staff, calls } = resolver(STAFF);
    for (const path of ['/auth/sign-in', '/auth/enrol', '/auth/sign-out']) {
      expect((await adminProxy(withCookie(path), { verifier: undefined, staff })).kind).toBe('next');
    }
    expect(calls).toEqual([]);
  });

  it('(d) static assets and /healthz are outside the proxy matcher, so they never reach the API', () => {
    const re = new RegExp(`^${PROXY_MATCHER[0]}$`);
    for (const p of ['/_next/static/chunk.js', '/_next/image', '/favicon.ico', '/healthz']) expect(re.test(p)).toBe(false);
    for (const p of ['/', '/customers/abc', '/auth/sign-in']) expect(re.test(p)).toBe(true);
  });

  it('(e) with no identity provider /auth/start and /auth/callback are gated like any path; with one, both stay exempt', async () => {
    const { staff, calls } = resolver('signed_out');
    for (const path of ['/auth/start', '/auth/callback']) {
      expect(await adminProxy({ path, headers: headers({}), sessionCookie: undefined }, { verifier: undefined, staff })).toMatchObject({ kind: 'redirect', reason: 'no_session' });
      expect(await adminProxy({ path, headers: headers({}), sessionCookie: undefined }, { verifier: undefined })).toMatchObject({ kind: 'redirect', reason: 'sign_in_unavailable' });
      // A cookie on an OIDC path is still resolved (and refused) while OIDC is not configured.
      expect(await adminProxy(withCookie(path), { verifier: undefined, staff })).toMatchObject({ kind: 'redirect', reason: 'expired', clearStaffCookie: true });
    }
    const { env } = await makeEnv();
    calls.length = 0;
    for (const path of ['/auth/start', '/auth/callback', '/auth/sign-in']) expect((await adminProxy(withCookie(path), { ...env, staff })).kind).toBe('next');
    expect(calls).toEqual([]);
  });

  it('with OIDC configured and no staff cookie, the OIDC session still passes; a stale staff cookie falls back to it', async () => {
    const { env, token } = await makeEnv();
    const good = await token({});
    const { staff } = resolver('signed_out');
    expect(await adminProxy({ path: '/', headers: headers({}), sessionCookie: good }, { ...env, staff })).toEqual({ kind: 'next', subject: 'admin-1', roles: ['ops'] });
    expect(await adminProxy({ ...withCookie('/'), sessionCookie: good }, { ...env, staff })).toEqual({ kind: 'next', subject: 'admin-1', roles: ['ops'] });
    expect(await adminProxy({ ...withCookie('/'), sessionCookie: 'junk' }, { ...env, staff })).toMatchObject({ kind: 'redirect', reason: 'invalid', clearStaffCookie: true });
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
    const call = (path: string, init: { headers?: Record<string, string>; cookie?: string; base?: string } = {}) =>
      proxy(new NextRequest(`${init.base ?? BASE}${path}`, { headers: { ...(init.cookie ? { cookie: init.cookie } : {}), ...init.headers } }));
    return { api, call, jwks };
  }

  it('(b) a resolved session reaches the pages on headers the proxy owns; whatever the client sent is dropped', async () => {
    const { api, call, jwks } = await boot();
    const res = await call('/customers/abc', { cookie: `zuz_admin_staff=${SECRET}`, headers: { 'x-zuz-admin-subject': 'forged', 'x-zuz-admin-roles': 'super-admin', 'x-zuz-admin-session': 'forged-session', 'x-forwarded-for': '6.6.6.6, 203.0.113.9' } });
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

  it('(c) a 401 redirects 303 to sign-in and clears the cookie with its attributes; a 500 throws', async () => {
    const { api, call } = await boot();
    api.answer = () => Response.json({ code: 'UNAUTHENTICATED' }, { status: 401 });
    const res = await call('/customers/abc?tab=1', { cookie: `zuz_admin_staff=${SECRET}` });
    expect(res.status).toBe(303);
    expect(new URL(res.headers.get('location') ?? '').pathname).toBe('/auth/sign-in');
    const set = res.headers.get('set-cookie') ?? '';
    expect(set).toMatch(/^zuz_admin_staff=;/);
    expect(set).toMatch(/Max-Age=0/i);
    expect(set).toMatch(/HttpOnly/i);
    expect(set).toMatch(/Secure/i);
    expect(set).toMatch(/SameSite=strict/i);
    expect(set).toMatch(/Path=\//i);
    // Without a cookie there is nothing to clear.
    expect((await call('/customers/abc')).headers.get('set-cookie')).toBeNull();
    api.answer = () => new Response('boom', { status: 500 });
    await expect(call('/customers/abc', { cookie: `zuz_admin_staff=${SECRET}` })).rejects.toThrow('HTTP 500');
  });

  it('(c) the cleared cookie is not Secure only for a local console over http', async () => {
    const { api, call } = await boot({ ADMIN_ENVIRONMENT: 'local', ADMIN_BASE_URL: 'http://localhost:3100' });
    api.answer = () => Response.json({ code: 'UNAUTHENTICATED' }, { status: 401 });
    const res = await call('/customers/abc', { cookie: `zuz_admin_staff=${SECRET}`, base: 'http://localhost:3100' });
    expect(res.headers.get('set-cookie') ?? '').not.toMatch(/Secure/i);
  });

  it('(e) with OIDC configured /auth/start and /auth/callback pass without a call to the API; without it they redirect', async () => {
    const oidc = { ADMIN_OIDC_ISSUER: 'https://idc.example.com/oidc', ADMIN_OIDC_AUDIENCE: 'zuz-admin', ADMIN_OIDC_CLIENT_ID: 'c', ADMIN_OIDC_CLIENT_SECRET: 's', ADMIN_OIDC_JWKS_URL: 'https://idc.example.com/oidc/keys' };
    const on = await boot(oidc);
    for (const p of ['/auth/start', '/auth/callback']) expect((await on.call(p)).status).toBe(200);
    expect(on.api.calls).toEqual([]);
    vi.unstubAllEnvs();
    const off = await boot();
    for (const p of ['/auth/start', '/auth/callback']) {
      const res = await off.call(p);
      expect(res.status).toBe(303);
      expect(new URL(res.headers.get('location') ?? '').pathname).toBe('/auth/sign-in');
    }
  });

  it('(h) nothing logs the cookie, the secret, the assertion or a staff token, on a pass, a 401 or a 500', async () => {
    const { api, call } = await boot();
    const lines: string[] = [];
    const grab = (...args: unknown[]) => void lines.push(args.map((a) => (typeof a === 'string' ? a : a instanceof Error ? `${a.message}\n${a.stack}` : JSON.stringify(a))).join(' '));
    for (const m of ['log', 'info', 'warn', 'error', 'debug', 'trace'] as const) vi.spyOn(console, m).mockImplementation(grab);
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => (grab(String(chunk)), true));
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => (grab(String(chunk)), true));
    const cookie = `zuz_admin_staff=${SECRET}`;
    await call('/customers/abc', { cookie });
    api.answer = () => Response.json({ code: 'UNAUTHENTICATED' }, { status: 401 });
    await call('/customers/abc', { cookie });
    api.answer = () => new Response('boom', { status: 500 });
    const failure = await call('/customers/abc', { cookie }).catch((e: unknown) => e);
    grab(failure);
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

  it('reads the session id the proxy set, and has none for an OIDC session', async () => {
    expect(await actorFor({ 'x-zuz-admin-subject': STAFF.staffId, 'x-zuz-admin-roles': 'ops,finance', 'x-zuz-admin-session': STAFF.sessionId })).toEqual({ subject: STAFF.staffId, roles: ['ops', 'finance'], sessionId: STAFF.sessionId });
    const oidc = await actorFor({ 'x-zuz-admin-subject': 'admin-1', 'x-zuz-admin-roles': 'ops' });
    expect(oidc).toEqual({ subject: 'admin-1', roles: ['ops'] });
    expect(oidc).not.toHaveProperty('sessionId');
  });
});
