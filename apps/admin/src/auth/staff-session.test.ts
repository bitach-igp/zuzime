// TST-AUTH-009 (c, f, T-1490): the session lookup and the cookie.
import { describe, expect, it, vi } from 'vitest';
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

  it('T-1688: a clock that answers later (the demo panel\'s) is waited for, and its time is the assertion\'s', async () => {
    const { api, seen, jwks } = await setup(() => Response.json(SESSION));
    const LATER = new Date(NOW.getTime() + 86_400_000);
    await resolveStaffSession({ ...api, now: async () => LATER }, 'the-secret');
    await jwtVerify((seen[0]?.headers.get('authorization') ?? '').slice(7), jwks, { issuer: 'zuz-admin', audience: 'zuz-api:admin-auth', currentDate: LATER });
  });

  it('a 401 is signed_out; a 5xx, a network error and a body that is not a session all throw', async () => {
    expect(await resolveStaffSession((await setup(() => Response.json({ code: 'UNAUTHENTICATED' }, { status: 401 }))).api, 's')).toBe('signed_out');
    for (const status of [500, 502, 503, 404, 403, 429]) await expect(resolveStaffSession((await setup(() => new Response('x', { status }))).api, 's')).rejects.toThrow(`HTTP ${status}`);
    await expect(resolveStaffSession((await setup(() => Response.json({ sessionId: 1 }))).api, 's')).rejects.toThrow(/unexpected body/);
    await expect(resolveStaffSession((await setup(() => { throw new TypeError('fetch failed'); })).api, 's')).rejects.toThrow('fetch failed');
  });

  // T-1624 (d): a dead session and a console that cannot prove itself are different answers.
  it('(d) UNAUTHENTICATED resolves signed_out; CONSOLE_ASSERTION_INVALID, any other 401 body and a gateway 401 throw, naming the code and never the secret or the assertion', async () => {
    const problem = (code: string) => Response.json({ type: `https://api.zuz.example/errors/${code.toLowerCase()}`, title: code, status: 401, code }, { status: 401, headers: { 'content-type': 'application/problem+json' } });
    expect(await resolveStaffSession((await setup(() => problem('UNAUTHENTICATED'))).api, 'the-secret')).toBe('signed_out');
    const bad = await setup(() => problem('CONSOLE_ASSERTION_INVALID'));
    const err = await resolveStaffSession(bad.api, 'the-secret').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe('Staff session lookup failed: HTTP 401 CONSOLE_ASSERTION_INVALID');
    const bearer = (bad.seen[0]?.headers.get('authorization') ?? '').slice(7);
    expect((err as Error).message).not.toContain('the-secret');
    expect((err as Error).message).not.toContain(bearer);
    for (const other of [problem('STEP_UP_REQUIRED'), problem('FORBIDDEN'), new Response('<html>401</html>', { status: 401 }), new Response('', { status: 401 }), Response.json({ nothing: true }, { status: 401 })]) {
      await expect(resolveStaffSession((await setup(() => other.clone())).api, 'the-secret')).rejects.toThrow(/^Staff session lookup failed: HTTP 401/);
    }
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

/** A `fetch` that never answers; `sent` resolves when a request reaches it. */
function silentApi() {
  let reached: () => void = () => undefined;
  const sent = new Promise<void>((r) => (reached = r));
  const fetch = (() => (reached(), new Promise<Response>(() => undefined))) as typeof globalThis.fetch;
  return { fetch, sent };
}
/** What the call has come to once 20 seconds have passed since its request was sent, and not a millisecond before. */
async function at20s(call: Promise<unknown>, sent: Promise<void>): Promise<unknown> {
  let outcome: unknown = 'waiting';
  void call.then((v) => (outcome = { answered: v }), (e: unknown) => (outcome = e));
  await sent;
  await vi.advanceTimersByTimeAsync(19_999);
  expect(outcome).toBe('waiting');
  await vi.advanceTimersByTimeAsync(1);
  return outcome;
}
// Only the timers are faked: signing a token and reading a module take real turns of the event loop.
const fakeTimers = () => void vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

describe('a session lookup with no answer (T-2201, TST-AUTH-007)', () => {
  it('ends in 20 seconds even when the fetch does not heed its signal, and signs nobody out', async () => {
    const { privateKey } = await generateKeyPair('ES256', { extractable: true });
    const api = silentApi();
    const signer = await consoleSigner(await exportJWK(privateKey), 'admin-1');
    fakeTimers();
    try {
      const outcome = await at20s(resolveStaffSession({ baseUrl: 'https://api-il.zuz.example/v1', signer, fetch: api.fetch }, 'the-secret'), api.sent);
      expect(outcome).toMatchObject({ name: 'TimeoutError' });
    } finally {
      vi.useRealTimers();
    }
  });
});
