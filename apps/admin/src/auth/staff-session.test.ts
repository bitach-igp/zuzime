// TST-AUTH-009 (c, f, T-1490): the session lookup and the cookie.
import { describe, expect, it } from 'vitest';
import { createLocalJWKSet, exportJWK, generateKeyPair, jwtVerify } from 'jose';
import { consoleSigner } from './console-assertion.ts';
import { clearedStaffSessionCookie, resolveStaffSession, cookieName, STAFF_SESSION_COOKIE_BASE, staffSessionCookie, type StaffSessionApi } from './staff-session.ts';

const SESSION = { sessionId: '01932e5a-0000-7000-8000-0000000000a1', staffId: '01932e5a-0000-7000-8000-0000000000b1', displayName: 'Dana', roles: ['ops'], expiresAt: '2026-12-15T17:00:00.000Z' };
const NOW = new Date('2026-12-15T09:00:00Z');

async function setup(answer: (req: Request) => Response | Promise<Response>) {
  const { privateKey, publicKey } = await generateKeyPair('ES256', { extractable: true });
  const jwks = createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), kid: 'admin-1', alg: 'ES256', use: 'sig' }] });
  const seen: { url: string; method: string; headers: Headers; cache: RequestCache | undefined; signal: AbortSignal | null | undefined }[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const headers = new Headers(init?.headers);
    seen.push({ url: String(input), method: init?.method ?? 'GET', headers, cache: init?.cache, signal: init?.signal });
    return answer(new Request(String(input), { headers }));
  };
  const api: StaffSessionApi = { baseUrl: 'https://api-il.zuz.example/v1', signer: await consoleSigner(await exportJWK(privateKey), 'admin-1'), fetch: fetchImpl, now: () => NOW };
  return { api, seen, jwks };
}

describe('resolveStaffSession (TST-AUTH-009 c)', () => {
  it('GETs /admin/auth/session with the console assertion and X-Staff-Session, and answers the session', async () => {
    const { api, seen, jwks } = await setup(() => Response.json(SESSION));
    expect(await resolveStaffSession(api, 'the-secret', { clientIp: '203.0.113.9' })).toEqual(SESSION);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ url: 'https://api-il.zuz.example/v1/admin/auth/session', method: 'GET' });
    expect(seen[0]?.headers.get('x-staff-session')).toBe('the-secret');
    expect(seen[0]?.headers.get('x-forwarded-for')).toBe('203.0.113.9');
    const bearer = (seen[0]?.headers.get('authorization') ?? '').slice(7);
    await jwtVerify(bearer, jwks, { issuer: 'zuz-admin', audience: 'zuz-api:admin-auth', currentDate: NOW });
  });

  it('a 401 is signed_out; a 5xx, a network error and a body that is not a session all throw', async () => {
    expect(await resolveStaffSession((await setup(() => Response.json({ code: 'UNAUTHENTICATED' }, { status: 401 }))).api, 's')).toBe('signed_out');
    for (const status of [500, 502, 503, 404, 403, 429]) await expect(resolveStaffSession((await setup(() => new Response('x', { status }))).api, 's')).rejects.toThrow(`HTTP ${status}`);
    await expect(resolveStaffSession((await setup(() => Response.json({ sessionId: 1 }))).api, 's')).rejects.toThrow(/unexpected body/);
    await expect(resolveStaffSession((await setup(() => { throw new TypeError('fetch failed'); })).api, 's')).rejects.toThrow('fetch failed');
  });

  it('is never served from a cache and never waits forever, so a revoked session cannot hide and a hung API cannot hang a page', async () => {
    const { api, seen } = await setup(() => Response.json(SESSION));
    await resolveStaffSession(api, 's');
    expect(seen[0]?.cache).toBe('no-store');
    expect(seen[0]?.signal).toBeInstanceOf(AbortSignal);
  });

  it('sends no x-forwarded-for when the browser address is unknown', async () => {
    const { api, seen } = await setup(() => Response.json(SESSION));
    await resolveStaffSession(api, 's');
    expect(seen[0]?.headers.has('x-forwarded-for')).toBe(false);
  });
});

describe('the zuz_admin_staff cookie (TST-AUTH-009 f)', () => {
  it('is httpOnly, SameSite=Strict, path /, Secure outside local, with max-age to expiresAt', () => {
    const c = staffSessionCookie('the-secret', SESSION.expiresAt, NOW, { environment: 'production', protocol: 'https:' });
    expect(c).toEqual({ name: '__Host-zuz_admin_staff', value: 'the-secret', httpOnly: true, secure: true, sameSite: 'strict', path: '/', maxAge: 8 * 3600 });
    expect(STAFF_SESSION_COOKIE_BASE).toBe('zuz_admin_staff');
    // Behind the load balancer the console sees http, and outside local it is still Secure.
    for (const environment of ['preview', 'staging', 'production']) expect(staffSessionCookie('s', SESSION.expiresAt, NOW, { environment, protocol: 'http:' }).secure).toBe(true);
    expect(staffSessionCookie('s', SESSION.expiresAt, NOW, { environment: 'local', protocol: 'https:' }).secure).toBe(true);
    expect(staffSessionCookie('s', SESSION.expiresAt, NOW, { environment: 'local', protocol: 'http:' }).secure).toBe(false);
  });

  // TST-AUTH-009 (c) of T-1510: the prefix rule. `__Host-` needs Secure, path / and no Domain; a local console over http cannot carry it.
  it('(c) the name is __Host- prefixed outside local and plain in local, for the session cookie and its clearing; no Domain is ever set', () => {
    for (const environment of ['preview', 'staging', 'production']) {
      const where = { environment, protocol: 'https:' };
      for (const c of [staffSessionCookie('s', SESSION.expiresAt, NOW, where), clearedStaffSessionCookie(where)]) {
        expect(c).toMatchObject({ name: '__Host-zuz_admin_staff', secure: true, path: '/', httpOnly: true, sameSite: 'strict' });
        expect(c).not.toHaveProperty('domain');
      }
    }
    for (const protocol of ['http:', 'https:']) {
      const where = { environment: 'local', protocol };
      expect(staffSessionCookie('s', SESSION.expiresAt, NOW, where).name).toBe('zuz_admin_staff');
      expect(clearedStaffSessionCookie(where).name).toBe('zuz_admin_staff');
    }
    expect(cookieName('zuz_admin_attempt', 'staging')).toBe('__Host-zuz_admin_attempt');
    expect(cookieName('zuz_admin_stepup', 'local')).toBe('zuz_admin_stepup');
  });

  it('max-age follows expiresAt, never negative', () => {
    const where = { environment: 'staging', protocol: 'https:' };
    expect(staffSessionCookie('s', '2026-12-15T09:10:00.500Z', NOW, where).maxAge).toBe(600);
    expect(staffSessionCookie('s', '2026-12-15T08:00:00Z', NOW, where).maxAge).toBe(0);
    expect(staffSessionCookie('s', 'not a date', NOW, where).maxAge).toBe(0);
  });

  it('the cleared cookie is empty and expires at once with the same attributes', () => {
    expect(clearedStaffSessionCookie({ environment: 'production', protocol: 'https:' })).toEqual({ name: '__Host-zuz_admin_staff', value: '', httpOnly: true, secure: true, sameSite: 'strict', path: '/', maxAge: 0 });
  });
});
