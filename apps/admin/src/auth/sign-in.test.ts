// TST-AUTH-009 (a) to (g) and TST-AUTH-006 (h) (T-1491): the staff passkey pages' relay, pure over a fake API and a cookie jar.
import { exportJWK, generateKeyPair, jwtVerify, createLocalJWKSet } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { consoleSigner } from './console-assertion.ts';
import { ENROL_FOUNDING_COPY, ENROL_INVALID_COPY, SIGN_IN_FAILED_COPY } from './guard.ts';
import { cookieName, STAFF_SESSION_COOKIE_BASE } from './staff-session.ts';
import {
  ATTEMPT_COOKIE_BASE, AuthApiError, beginStepUpWith, finishStepUpWith, isSameOriginPost, lazySignOutApi, STEP_UP_COOKIE_BASE, beginStepUp, finishEnrol, finishSignIn, finishStepUp, normaliseCode, personaBranchAllowed, safeReturnTo, signOut, staffAuthApi, startEnrol, startSignIn, withStepUp,
  type CookieJar, type CookieWrite, type RelayDeps, type StaffAuthApi, type StepUpApi,
} from './sign-in.ts';

const NOW = new Date('2026-12-15T09:00:00Z');
const SESSION = { sessionId: '01932e5a-0000-7000-8000-0000000000a1', staffId: '01932e5a-0000-7000-8000-0000000000b1', displayName: 'Dana', roles: ['admin'], expiresAt: '2026-12-15T17:00:00.000Z' };
const SECRET = 'zss_SECRET-VALUE-1234567890';
const CODE_TYPED = ' abcde-fghjk 12345-67890-ABCDEF ';
const ASSERTION = { id: 'cred-ASSERTION-ID', response: { signature: 'SIG-VALUE' } };
const TOKEN = 'step-up-TOKEN-VALUE';
const where = { environment: 'production', protocol: 'https:' };
// The names on the wire outside a local console are `__Host-` prefixed (T-1510).
const STAFF_SESSION_COOKIE = cookieName(STAFF_SESSION_COOKIE_BASE, where.environment);
const ATTEMPT_COOKIE = cookieName(ATTEMPT_COOKIE_BASE, where.environment);
const STEP_UP_COOKIE = cookieName(STEP_UP_COOKIE_BASE, where.environment);

function jar(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  const writes: CookieWrite[] = [];
  const j: CookieJar = { get: (n) => values.get(n), set: (c) => void (writes.push(c), values.set(c.name, c.value)) };
  return { jar: j, writes, last: (name: string) => writes.filter((w) => w.name === name).at(-1) };
}

function fakeApi(over: Partial<StaffAuthApi> = {}) {
  const calls: { op: string; args: unknown[] }[] = [];
  const api: StaffAuthApi = {
    signIn: async (...args) => (calls.push({ op: 'signIn', args }), args[1] ? { sessionSecret: SECRET, session: SESSION } : { options: { challenge: 'c' } }),
    enrol: async (...args) => (calls.push({ op: 'enrol', args }), args[1] ? { sessionSecret: SECRET, session: SESSION } : { options: { challenge: 'r' } }),
    signOut: async (...args) => void calls.push({ op: 'signOut', args }),
    ...over,
  };
  return { api, calls };
}
const deps = (api: StaffAuthApi, j: CookieJar): RelayDeps => ({ api, jar: j, now: () => NOW, newId: () => 'attempt-0001', where, clientIp: '203.0.113.9' });
const failing = (status?: number): Partial<StaffAuthApi> => {
  const boom = () => Promise.reject(status ? new AuthApiError(status) : new TypeError('fetch failed'));
  return { signIn: boom, enrol: boom, signOut: boom };
};

describe('TST-AUTH-009 (c) of T-1510: the prefix rule for every cookie this flow owns', () => {
  const owned = async (w: { environment: string; protocol: string }) => {
    const { api } = fakeApi();
    const c = jar();
    const d = { ...deps(api, c.jar), where: w };
    await startSignIn(d);
    await finishSignIn(d, ASSERTION);
    await finishStepUp({ api: { stepUp: async () => ({ stepUpToken: TOKEN, expiresAt: '2026-12-15T09:05:00.000Z' }) }, jar: c.jar, now: () => NOW, where: w }, ASSERTION);
    await signOut({ api, jar: c.jar, where: w });
    return c.writes;
  };

  it('outside local the session, attempt and step-up cookies, set and cleared, are __Host- prefixed, Secure, path /, with no Domain', async () => {
    for (const environment of ['preview', 'staging', 'production']) {
      const writes = await owned({ environment, protocol: 'https:' });
      // The prefixed names are the live ones; sign-out also expires the three bare old names (T-1628 d).
      expect([...new Set(writes.map((w) => w.name))].sort()).toEqual(['__Host-zuz_admin_attempt', '__Host-zuz_admin_staff', '__Host-zuz_admin_stepup', 'zuz_admin_attempt', 'zuz_admin_staff', 'zuz_admin_stepup']);
      for (const w of writes) {
        expect(w).toMatchObject({ secure: true, path: '/', httpOnly: true, sameSite: 'strict' });
        expect(w).not.toHaveProperty('domain');
      }
    }
    // Behind the load balancer the console sees http; the cookie is still Secure and prefixed.
    const behind = await owned({ environment: 'staging', protocol: 'http:' });
    for (const w of behind) expect(w).toMatchObject({ secure: true });
    // Set or cleared is the lifetime, not the value: every write carries a maxAge (a session cookie is not what these flows write).
    for (const w of behind) expect(typeof w.maxAge, `${w.name} has no maxAge`).toBe('number');
    const setWrites = behind.filter((x) => (x.maxAge ?? 0) > 0);
    const clearedWrites = behind.filter((x) => x.maxAge === 0);
    expect(setWrites.length + clearedWrites.length).toBe(behind.length);
    expect(setWrites.length).toBeGreaterThan(0);
    for (const w of setWrites) expect(w.name, `set write ${w.name}`).toMatch(/^__Host-/);
    expect([...new Set(clearedWrites.map((w) => w.name))].sort()).toEqual(['__Host-zuz_admin_attempt', '__Host-zuz_admin_staff', '__Host-zuz_admin_stepup', 'zuz_admin_attempt', 'zuz_admin_staff', 'zuz_admin_stepup']);
  });

  it('a local console keeps the plain names (a __Host- cookie cannot be set over http), Secure only over https', async () => {
    for (const w of await owned({ environment: 'local', protocol: 'http:' })) expect(w).toMatchObject({ secure: false, name: expect.stringMatching(/^zuz_admin_(attempt|staff|stepup)$/) });
    for (const w of await owned({ environment: 'local', protocol: 'https:' })) expect(w).toMatchObject({ secure: true, name: expect.stringMatching(/^zuz_admin_/) });
  });

  // T-1628 (d): a cookie left under a pre-T-1510 bare name is never read; sign-out also expires it so it does not linger.
  it('(T-1628 d) outside local sign-out expires the __Host- names and the three bare old names (path /, Secure, no Domain)', async () => {
    const BARE = ['zuz_admin_staff', 'zuz_admin_stepup', 'zuz_admin_attempt'];
    for (const environment of ['preview', 'staging', 'production']) {
      const { api } = fakeApi();
      const c = jar();
      await signOut({ api, jar: c.jar, where: { environment, protocol: 'https:' } });
      expect(c.writes.map((w) => w.name).sort()).toEqual([...BARE.map((b) => `__Host-${b}`), ...BARE].sort());
      for (const w of c.writes) expect(w).toMatchObject({ value: '', maxAge: 0, path: '/', secure: true });
      for (const w of c.writes) expect(w).not.toHaveProperty('domain');
    }
  });

  it('(T-1628 d) inside local the bare names are the live ones: each is cleared once, and no __Host- name is written', async () => {
    const { api } = fakeApi();
    const c = jar();
    await signOut({ api, jar: c.jar, where: { environment: 'local', protocol: 'http:' } });
    expect(c.writes.map((w) => w.name).sort()).toEqual(['zuz_admin_attempt', 'zuz_admin_staff', 'zuz_admin_stepup']);
    for (const w of c.writes) expect(w).toMatchObject({ value: '', maxAge: 0, path: '/' });
  });

  it('a staff cookie under the old bare name is not the session: sign-out finds no secret and tells the API nothing', async () => {
    const { api, calls } = fakeApi();
    await signOut({ api, jar: jar({ zuz_admin_staff: SECRET }).jar, where });
    expect(calls).toEqual([]);
  });
});

describe('TST-AUTH-009 (a) sign-in', () => {
  it('startSignIn sets the 60 s httpOnly strict attempt cookie and returns the options; finishSignIn sets the session cookie and the safe return_to', async () => {
    const { api, calls } = fakeApi();
    const c = jar();
    const d = deps(api, c.jar);
    expect(await startSignIn(d)).toEqual({ ok: true, options: { challenge: 'c' } });
    expect(c.last(ATTEMPT_COOKIE)).toMatchObject({ value: 'attempt-0001', httpOnly: true, sameSite: 'strict', secure: true, maxAge: 60, path: '/' });
    expect(await finishSignIn(d, ASSERTION, '/ops?case=1')).toEqual({ ok: true, returnTo: '/ops?case=1' });
    expect(calls.map((x) => x.args.slice(0, 2))).toEqual([['attempt-0001', undefined], ['attempt-0001', ASSERTION]]);
    expect(c.last(STAFF_SESSION_COOKIE)).toMatchObject({ value: SECRET, httpOnly: true, sameSite: 'strict', maxAge: 8 * 3600 });
    expect(c.last(ATTEMPT_COOKIE)).toMatchObject({ value: '', maxAge: 0 });
  });

  it('a return_to that is not a same-origin relative path lands on /', () => {
    const bad = ['//evil.test', '///evil.test', '/\\evil.test', 'https://evil.test/x', 'http://evil.test', 'javascript:alert(1)', '/%2F%2Fevil.test', '/%5Cevil.test', '/%252F%252Fevil.test', '/a\nb', '/a\r\nLocation: x', '/a%0Ab', '/a%09b', '/a\tb', 'evil', '', '/%E0%A4%A', '/a b', ' //evil.test'];
    for (const raw of bad) expect(safeReturnTo(raw), JSON.stringify(raw)).toBe('/');
    expect(safeReturnTo(undefined)).toBe('/');
    expect(safeReturnTo('/x'.repeat(2000))).toBe('/');
    for (const ok of ['/', '/ops/12?tab=a&b=c', '/customers/ab%20cd']) expect(safeReturnTo(ok)).toBe(ok);
  });
});

describe('TST-AUTH-009 (b) sign-in failures', () => {
  it('without the attempt cookie, or on any API failure, no session cookie is set and the one failure line comes back', async () => {
    const { api } = fakeApi();
    const none = jar();
    expect(await finishSignIn(deps(api, none.jar), ASSERTION)).toEqual({ ok: false, message: SIGN_IN_FAILED_COPY });
    expect(none.last(STAFF_SESSION_COOKIE)).toBeUndefined();
    const messages = new Set<string>();
    for (const status of [401, 403, 422, 429, 500, 503, undefined]) {
      const c = jar({ [ATTEMPT_COOKIE]: 'attempt-0001' });
      const r = await finishSignIn(deps({ ...fakeApi().api, ...failing(status) }, c.jar), ASSERTION);
      expect(r.ok).toBe(false);
      if (!r.ok) messages.add(r.message);
      expect(c.last(STAFF_SESSION_COOKIE)).toBeUndefined();
      expect(c.last(ATTEMPT_COOKIE)).toMatchObject({ value: '', maxAge: 0 });
    }
    expect([...messages]).toEqual([SIGN_IN_FAILED_COPY]);
    expect(await startSignIn(deps({ ...fakeApi().api, ...failing(503) }, jar().jar))).toEqual({ ok: false, message: SIGN_IN_FAILED_COPY });
    // An answer without a secret is a failure too, and a replayed attempt cookie is gone after one use.
    const odd = jar({ [ATTEMPT_COOKIE]: 'attempt-0001' });
    expect(await finishSignIn(deps(fakeApi({ signIn: async () => ({}) }).api, odd.jar), ASSERTION)).toEqual({ ok: false, message: SIGN_IN_FAILED_COPY });
    expect(odd.last(STAFF_SESSION_COOKIE)).toBeUndefined();
  });
});

describe('TST-AUTH-009 (c) enrol', () => {
  it('normalises the code before it is sent; 401 is the one "not valid" line, 403 the founding line', async () => {
    const { api, calls } = fakeApi();
    const c = jar();
    expect(normaliseCode(CODE_TYPED)).toBe('ABCDE-FGHJK12345-67890-ABCDEF');
    await startEnrol(deps(api, c.jar), CODE_TYPED);
    expect(await finishEnrol(deps(api, c.jar), CODE_TYPED, { id: 'new' })).toEqual({ ok: true });
    expect(calls.map((x) => x.args[0])).toEqual(['ABCDE-FGHJK12345-67890-ABCDEF', 'ABCDE-FGHJK12345-67890-ABCDEF']);
    expect(c.last(STAFF_SESSION_COOKIE)).toMatchObject({ value: SECRET, httpOnly: true });
    const invalid = { ok: false, message: ENROL_INVALID_COPY };
    for (const status of [401, 429, 500, undefined]) {
      expect(await startEnrol(deps({ ...api, ...failing(status) }, jar().jar), 'abc')).toEqual(invalid);
      expect(await finishEnrol(deps({ ...api, ...failing(status) }, jar().jar), 'abc', { id: 'x' })).toEqual(invalid);
    }
    expect(await startEnrol(deps({ ...api, ...failing(403) }, jar().jar), 'abc')).toEqual({ ok: false, message: ENROL_FOUNDING_COPY });
    expect(await finishEnrol(deps({ ...api, ...failing(403) }, jar().jar), 'abc', { id: 'x' })).toEqual({ ok: false, message: ENROL_FOUNDING_COPY });
    for (const bad of ['', '   ', 'x'.repeat(129), 7, undefined]) expect(await startEnrol(deps(api, jar().jar), bad)).toEqual(invalid);
    expect(calls).toHaveLength(2);
  });
});

describe('TST-AUTH-009 (d) sign-out', () => {
  it('relays the DELETE with the cookie secret and clears the cookie, also when the API answers 401 or cannot be reached', async () => {
    const ok = fakeApi();
    const c = jar({ [STAFF_SESSION_COOKIE]: SECRET });
    await signOut({ api: ok.api, jar: c.jar, where });
    expect(ok.calls).toEqual([{ op: 'signOut', args: [SECRET] }]);
    expect(c.last(STAFF_SESSION_COOKIE)).toMatchObject({ value: '', maxAge: 0, httpOnly: true });
    for (const status of [401, 500, undefined]) {
      const c2 = jar({ [STAFF_SESSION_COOKIE]: SECRET });
      await expect(signOut({ api: { ...ok.api, ...failing(status) }, jar: c2.jar, where })).resolves.toBeUndefined();
      expect(c2.last(STAFF_SESSION_COOKIE)).toMatchObject({ value: '', maxAge: 0 });
    }
  });

  it('over HTTP: DELETE /admin/auth/session with the console assertion and X-Staff-Session; sign-in and enrol POST the assertion too, and a failure carries only a status', async () => {
    const { privateKey, publicKey } = await generateKeyPair('ES256', { extractable: true });
    const jwks = createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), kid: 'admin-1', alg: 'ES256', use: 'sig' }] });
    const seen: { url: string; method: string; headers: Headers; body: unknown }[] = [];
    let status = 200;
    const fetchImpl: typeof fetch = async (input, init) => {
      seen.push({ url: String(input), method: init?.method ?? 'GET', headers: new Headers(init?.headers), body: init?.body ? JSON.parse(String(init.body)) : undefined });
      return status === 204 ? new Response(null, { status }) : Response.json(status === 200 ? { options: {} } : { detail: `${CODE_TYPED} ${SECRET}` }, { status });
    };
    const api = staffAuthApi({ baseUrl: 'https://api-il.zuz.example/v1/', signer: await consoleSigner(await exportJWK(privateKey), 'admin-1'), fetch: fetchImpl, now: () => NOW });
    await api.signIn('attempt-0001', undefined, '203.0.113.9');
    await api.enrol('CODE', { id: 'r' }, undefined);
    status = 204;
    await api.signOut(SECRET);
    expect(seen.map((s) => [s.method, s.url])).toEqual([['POST', 'https://api-il.zuz.example/v1/admin/auth/sign-in'], ['POST', 'https://api-il.zuz.example/v1/admin/auth/enrol'], ['DELETE', 'https://api-il.zuz.example/v1/admin/auth/session']]);
    expect(seen.map((s) => s.body)).toEqual([{ attemptId: 'attempt-0001' }, { code: 'CODE', response: { id: 'r' } }, undefined]);
    expect(seen[0]?.headers.get('x-forwarded-for')).toBe('203.0.113.9');
    expect(seen[2]?.headers.get('x-staff-session')).toBe(SECRET);
    await jwtVerify((seen[2]?.headers.get('authorization') ?? '').slice(7), jwks, { issuer: 'zuz-admin', audience: 'zuz-api:admin-auth', currentDate: NOW });
    // T-1688: a clock that answers later (the demo panel's) is waited for, and its time is the assertion's.
    const LATER = new Date(NOW.getTime() + 86_400_000);
    const shared = staffAuthApi({ baseUrl: 'https://api-il.zuz.example/v1/', signer: await consoleSigner(await exportJWK(privateKey), 'admin-1'), fetch: fetchImpl, now: async () => LATER });
    await shared.signIn('attempt-0001', undefined, undefined);
    await jwtVerify((seen[3]?.headers.get('authorization') ?? '').slice(7), jwks, { issuer: 'zuz-admin', audience: 'zuz-api:admin-auth', currentDate: LATER });
    status = 401;
    const err = await api.signIn('attempt-0001', ASSERTION, undefined).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AuthApiError);
    expect(String((err as Error).message)).not.toContain(SECRET);
    expect((err as AuthApiError).status).toBe(401);
  });
});

describe('TST-AUTH-009 (d) the sign-out route', () => {
  const BASE = 'https://admin.zuz.example';
  async function post(headers: Record<string, string>, api: Partial<StaffAuthApi> = failing(401)) {
    const c = jar({ [STAFF_SESSION_COOKIE]: SECRET });
    vi.resetModules();
    vi.doMock('./relay.ts', () => ({ signOutDeps: async () => ({ api: { ...fakeApi().api, ...api }, jar: c.jar, where }) }));
    vi.doMock('../config.ts', () => ({ getConfig: () => ({ ADMIN_BASE_URL: BASE }) }));
    const route = await import('../../app/auth/sign-out/route.ts');
    const res = await route.POST(new Request(`${BASE}/auth/sign-out`, { method: 'POST', headers }));
    vi.doUnmock('./relay.ts');
    vi.doUnmock('../config.ts');
    vi.resetModules();
    return { res, c, route };
  }

  it('a same-origin POST clears the cookies even when the API fails, and answers 303 to sign-in on the configured origin', async () => {
    const { res, c } = await post({ origin: BASE, 'sec-fetch-site': 'same-origin' });
    expect([res.status, res.headers.get('location')]).toEqual([303, `${BASE}/auth/sign-in`]);
    expect(c.last(STAFF_SESSION_COOKIE)).toMatchObject({ value: '', maxAge: 0 });
    expect((await post({ origin: BASE })).res.status).toBe(303);
    // The shell's pages send no referrer, so a real form POST carries Origin: null; Sec-Fetch-Site vouches for it.
    const nullOrigin = await post({ 'sec-fetch-site': 'same-origin', origin: 'null' });
    expect(nullOrigin.res.status).toBe(303);
    expect(nullOrigin.c.last(STAFF_SESSION_COOKIE)).toMatchObject({ value: '', maxAge: 0 });
  });

  it('a cross-site POST, or one with neither Origin nor Sec-Fetch-Site, is 403 and clears nothing; there is no GET', async () => {
    for (const headers of [{ origin: 'https://evil.test', 'sec-fetch-site': 'cross-site' }, { origin: 'https://evil.test' }, { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site', origin: BASE }, { 'sec-fetch-site': 'none' }, { origin: 'null' }, { 'sec-fetch-site': 'cross-site', origin: BASE }, { origin: `${BASE}.evil.test` }, {}]) {
      const { res, c } = await post(headers);
      expect(res.status, JSON.stringify(headers)).toBe(403);
      expect(c.writes).toEqual([]);
    }
    expect(await import('../../app/auth/sign-out/route.ts').then((m) => 'GET' in m)).toBe(false);
    expect(isSameOriginPost(new Headers({ origin: BASE }), BASE)).toBe(true);
  });

  it('a sign-out whose signing key fails to load still clears the cookies, and nothing loads until it is called', async () => {
    const load = vi.fn(async () => Promise.reject(new Error('bad key')));
    const api = lazySignOutApi(load);
    expect(load).not.toHaveBeenCalled();
    const c = jar({ [STAFF_SESSION_COOKIE]: SECRET });
    await expect(signOut({ api, jar: c.jar, where })).resolves.toBeUndefined();
    expect(load).toHaveBeenCalledTimes(1);
    expect(c.last(STAFF_SESSION_COOKIE)).toMatchObject({ value: '', maxAge: 0 });
  });

  it('signOut clears exactly the cookies this flow owns: the staff session, the step-up token and the ceremony attempt', async () => {
    const c = jar({ [STAFF_SESSION_COOKIE]: SECRET });
    await signOut({ api: fakeApi().api, jar: c.jar, where });
    // The three live names, and (outside local) the three bare old names expired too (T-1628 d).
    expect(c.writes.map((w) => w.name).sort()).toEqual([ATTEMPT_COOKIE, STAFF_SESSION_COOKIE, STEP_UP_COOKIE, 'zuz_admin_attempt', 'zuz_admin_staff', 'zuz_admin_stepup'].sort());
    for (const w of c.writes) expect(w).toMatchObject({ value: '', maxAge: 0, httpOnly: true });
  });
});

describe('TST-AUTH-006 step-up without a staff session', () => {
  it('deps that cannot be built are the one failure line, and withStepUp answers STEP_UP_CANCELLED instead of throwing', async () => {
    const noActor = async (): Promise<never> => {
      throw new Error('No admin identity on the request');
    };
    expect(await beginStepUpWith(noActor)).toEqual({ ok: false, message: SIGN_IN_FAILED_COPY });
    expect(await finishStepUpWith(noActor, ASSERTION)).toEqual({ ok: false, message: SIGN_IN_FAILED_COPY });
    const need = { ok: false as const, code: 'STEP_UP_REQUIRED' };
    expect(await withStepUp(async () => need, async () => (await beginStepUpWith(noActor)).ok)).toEqual({ ok: false, code: 'STEP_UP_CANCELLED' });
    expect(await beginStepUpWith(async () => ({ stepUp: async () => ({ options: { challenge: 's' } }) }))).toEqual({ ok: true, options: { challenge: 's' } });
  });
});

describe('TST-AUTH-009 (f) the sign-in page', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.doUnmock('../config.ts');
    vi.resetModules();
  });
  const find = (node: unknown, match: (el: { type: unknown; props: Record<string, unknown> }) => boolean): { props: Record<string, unknown> } | undefined => {
    if (Array.isArray(node)) return node.map((n) => find(n, match)).find(Boolean);
    if (node === null || typeof node !== 'object' || !('props' in node)) return undefined;
    const el = node as { type: unknown; props: Record<string, unknown> };
    return match(el) ? el : find(el.props['children'], match);
  };
  async function render(nodeEnv: string, adminEnvironment: string) {
    vi.stubEnv('NODE_ENV', nodeEnv);
    vi.resetModules();
    vi.doMock('../config.ts', async (orig) => ({ ...(await orig<Record<string, unknown>>()), getConfig: () => ({ ADMIN_ENVIRONMENT: adminEnvironment, ADMIN_DATA: 'api' }) }));
    const page = (await import('../../app/auth/sign-in/page.tsx')).default;
    const tree = await page({ searchParams: Promise.resolve({ return_to: '//evil.test' }) });
    return find(tree, (el) => typeof el.type === 'function' && 'demo' in el.props);
  }

  it('passes the persona switch through: on for a development build on a local console, off in staging and production', async () => {
    expect((await render('development', 'local'))?.props).toMatchObject({ demo: true, returnTo: '/' });
    for (const env of ['staging', 'production', 'preview']) expect((await render('development', env))?.props['demo'], env).toBe(false);
    expect((await render('production', 'local'))?.props['demo']).toBe(false);
  });
});

describe('TST-AUTH-009 (e) step-up', () => {
  const stepUpApi = (over: Partial<StepUpApi> = {}): StepUpApi => ({ stepUp: async (r) => (r ? { stepUpToken: TOKEN, expiresAt: '2026-12-15T09:05:00.000Z' } : { options: { challenge: 's' } }), ...over });

  it('stores the token with a 5 minute max-age (never longer than the API says) and returns no token', async () => {
    const c = jar();
    expect(await beginStepUp(stepUpApi())).toEqual({ ok: true, options: { challenge: 's' } });
    expect(await finishStepUp({ api: stepUpApi(), jar: c.jar, now: () => NOW, where }, ASSERTION)).toEqual({ ok: true });
    expect(c.last(STEP_UP_COOKIE)).toMatchObject({ value: TOKEN, httpOnly: true, sameSite: 'strict', maxAge: 300 });
    const c2 = jar();
    await finishStepUp({ api: stepUpApi({ stepUp: async () => ({ stepUpToken: TOKEN, expiresAt: '2026-12-15T09:01:00.000Z' }) }), jar: c2.jar, now: () => NOW, where }, ASSERTION);
    expect(c2.last(STEP_UP_COOKIE)?.maxAge).toBe(60);
    for (const expiresAt of ['2026-12-15T10:00:00.000Z', undefined]) {
      const far = jar();
      await finishStepUp({ api: stepUpApi({ stepUp: async () => ({ stepUpToken: TOKEN, expiresAt }) }), jar: far.jar, now: () => NOW, where }, ASSERTION);
      expect(far.last(STEP_UP_COOKIE)?.maxAge).toBe(300);
    }
    const c3 = jar();
    expect(await finishStepUp({ api: stepUpApi({ stepUp: async () => ({}) }), jar: c3.jar, now: () => NOW, where }, ASSERTION)).toEqual({ ok: false, message: SIGN_IN_FAILED_COPY });
    expect(c3.writes).toEqual([]);
  });

  it('withStepUp retries the action once after STEP_UP_REQUIRED, and answers STEP_UP_CANCELLED when the ceremony is cancelled', async () => {
    const need = { ok: false as const, code: 'STEP_UP_REQUIRED' };
    let n = 0;
    const attempt = vi.fn(async () => (++n === 1 ? need : { ok: true as const, value: 'done' }));
    const stepUp = vi.fn(async () => true);
    expect(await withStepUp(attempt, stepUp)).toEqual({ ok: true, value: 'done' });
    expect(attempt).toHaveBeenCalledTimes(2);
    expect(stepUp).toHaveBeenCalledTimes(1);
    const again = vi.fn(async () => need);
    expect(await withStepUp(again, async () => true)).toEqual(need);
    expect(again).toHaveBeenCalledTimes(2);
    const once = vi.fn(async () => need);
    expect(await withStepUp(once, async () => false)).toEqual({ ok: false, code: 'STEP_UP_CANCELLED' });
    expect(once).toHaveBeenCalledTimes(1);
    const other = vi.fn(async () => ({ ok: false as const, code: 'FORBIDDEN' }));
    expect(await withStepUp(other, stepUp)).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(other).toHaveBeenCalledTimes(1);
  });
});

describe('TST-AUTH-009 (f) the persona branch', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('a production build has no persona loader; a development build has one', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.resetModules();
    expect((await import('./passkey.ts')).loadPersonas).toBeUndefined();
    vi.stubEnv('NODE_ENV', 'development');
    vi.resetModules();
    expect((await import('./passkey.ts')).loadPersonas).toBeTypeOf('function');
  });

  it('the page offers personas only in a development build on a local console, never in staging or production', () => {
    expect(personaBranchAllowed('development', 'local')).toBe(true);
    expect(personaBranchAllowed('test', 'local')).toBe(true);
    for (const env of ['staging', 'production', 'preview']) for (const node of ['development', 'production', 'staging', undefined]) expect(personaBranchAllowed(node, env), `${node} ${env}`).toBe(false);
    expect(personaBranchAllowed('production', 'local')).toBe(false);
  });
});

describe('TST-AUTH-009 (g) nothing is logged', () => {
  it('no flow logs or returns the code, the secret, the assertion or the token', async () => {
    const lines: string[] = [];
    const spies = (['log', 'info', 'warn', 'error', 'debug', 'trace'] as const).map((m) => vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void lines.push(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' '))));
    const out: unknown[] = [];
    try {
      const { api } = fakeApi();
      const c = jar({ [STAFF_SESSION_COOKIE]: SECRET });
      const d = deps(api, c.jar);
      out.push(await startSignIn(d), await finishSignIn(d, ASSERTION), await startEnrol(d, CODE_TYPED), await finishEnrol(d, CODE_TYPED, ASSERTION));
      const bad = deps({ ...api, signIn: () => Promise.reject(new Error(`${SECRET} ${CODE_TYPED}`)), enrol: () => Promise.reject(new Error(`${SECRET} ${CODE_TYPED}`)), signOut: () => Promise.reject(new Error(SECRET)) }, jar({ [ATTEMPT_COOKIE]: 'attempt-0001', [STAFF_SESSION_COOKIE]: SECRET }).jar);
      out.push(await startSignIn(bad), await finishSignIn(bad, ASSERTION), await startEnrol(bad, CODE_TYPED), await finishEnrol(bad, CODE_TYPED, ASSERTION), await signOut(bad));
      const su = { stepUp: async (r: unknown) => (r ? { stepUpToken: TOKEN, expiresAt: '2026-12-15T09:05:00.000Z' } : { options: {} }) };
      out.push(await beginStepUp(su), await finishStepUp({ api: su, jar: c.jar, now: () => NOW, where }, ASSERTION), await finishStepUp({ api: { stepUp: () => Promise.reject(new Error(TOKEN)) }, jar: c.jar, now: () => NOW, where }, ASSERTION));
    } finally {
      spies.forEach((s) => s.mockRestore());
    }
    const failureText = JSON.stringify(out.filter((r) => (r as { ok?: boolean } | undefined)?.ok === false));
    for (const secret of [SECRET, 'ABCDE', 'SIG-VALUE', 'cred-ASSERTION-ID', TOKEN]) {
      expect(lines.join('\n')).not.toContain(secret);
      expect(failureText).not.toContain(secret);
    }
    expect(lines).toEqual([]);
  });
});

describe('TST-AUTH-006 (h) the step-up token stays server side', () => {
  it('no answer carries the token, and sign-out clears the step-up cookie with the session cookie', async () => {
    const c = jar({ [STAFF_SESSION_COOKIE]: SECRET });
    const su: StepUpApi = { stepUp: async () => ({ stepUpToken: TOKEN, expiresAt: '2026-12-15T09:05:00.000Z' }) };
    const answer = await finishStepUp({ api: su, jar: c.jar, now: () => NOW, where }, ASSERTION);
    expect(JSON.stringify(answer)).not.toContain(TOKEN);
    expect(c.last(STEP_UP_COOKIE)?.value).toBe(TOKEN);
    await signOut({ api: fakeApi().api, jar: c.jar, where });
    expect(c.last(STEP_UP_COOKIE)).toMatchObject({ value: '', maxAge: 0, httpOnly: true });
    expect(c.last(STAFF_SESSION_COOKIE)).toMatchObject({ value: '', maxAge: 0 });
  });
});
