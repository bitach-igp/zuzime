// TST-AUTH-009 (g, h) of T-1688: the console assertion is signed at the clock the API verifies it with. The API checks it at its own clock with
// a 60 s maximum age and no tolerance; only the demo (and tests) move that clock, and the console learns it from `ADMIN_CLOCK_URL`, which the
// config accepts for ADMIN_ENVIRONMENT=local only. Both signers of the assertion are driven for real: the sign-in relay (`relayDeps`,
// `signOutDeps`) and the proxy's session lookup. The check below is the API's own (`verifyConsoleAssertion`): issuer, audience, ES256,
// `clockTolerance: 0`, `maxTokenAge: 60s`, at a stated date.
import { createLocalJWKSet, exportJWK, generateKeyPair, jwtVerify } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';

const CLOCK_URL = 'http://localhost:4010/health';
const BASE = 'http://localhost:3001';
const API = 'http://localhost:4000/v1';
const DAY_MS = 86_400_000;
const STAFF = { sessionId: '01932e5a-0000-7000-8000-0000000000a1', staffId: '01932e5a-0000-7000-8000-0000000000b1', displayName: 'Dana', roles: ['admin'], expiresAt: '2099-12-15T17:00:00.000Z' };

vi.mock('next/headers', () => ({ headers: async () => new Headers(), cookies: async () => ({ get: () => undefined, set: () => undefined }) }));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.resetModules();
});

/** A local console against a fake API and a fake simulator panel whose clock the test moves. Each reload of the modules re-reads the env. */
async function setup(opts: { clockUrl?: string | undefined } = { clockUrl: CLOCK_URL }) {
  vi.resetModules();
  const { privateKey, publicKey } = await generateKeyPair('ES256', { extractable: true });
  const env: Record<string, string | undefined> = {
    NODE_ENV: 'development',
    ADMIN_ENVIRONMENT: 'local',
    ADMIN_BASE_URL: BASE,
    ADMIN_DATA: 'api',
    ADMIN_API_URL_IL: API,
    ADMIN_API_SIGNING_KEY: JSON.stringify(await exportJWK(privateKey)),
    ADMIN_API_SIGNING_KID: 'admin-1',
    ADMIN_CLOCK_URL: opts.clockUrl,
  };
  for (const [k, v] of Object.entries(env)) if (v !== undefined) vi.stubEnv(k, v);
  const jwks = createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), kid: 'admin-1', alg: 'ES256', use: 'sig' }] });
  const panel = { clock: new Date('2026-12-17T10:00:00Z'), reads: 0, down: false };
  const bearers: string[] = [];
  vi.stubGlobal('fetch', async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (url === CLOCK_URL) {
      panel.reads += 1;
      return panel.down ? new Response('no', { status: 503 }) : Response.json({ clock: panel.clock.toISOString() });
    }
    bearers.push((new Headers(init?.headers).get('authorization') ?? '').slice(7));
    if (url.endsWith('/admin/auth/session') && init?.method === 'GET') return Response.json(STAFF);
    return init?.method === 'DELETE' ? new Response(null, { status: 204 }) : Response.json({ options: {} });
  });
  /** The API's own verification of an assertion, at the date it holds the shared clock at. */
  const verifyAt = (token: string, at: Date) =>
    jwtVerify(token, jwks, { issuer: 'zuz-admin', audience: 'zuz-api:admin-auth', algorithms: ['ES256'], currentDate: at, clockTolerance: 0, maxTokenAge: '60s', requiredClaims: ['iat', 'exp'] });
  return { panel, bearers, verifyAt };
}

describe('the sign-in relay signs at the shared clock (TST-AUTH-009 g, T-1688)', () => {
  it('(a) with the shared clock moved a day, the relay\'s sign-in call verifies at the moved clock', async () => {
    const { panel, bearers, verifyAt } = await setup();
    panel.clock = new Date(Date.now() + DAY_MS + 60_000);
    const { relayDeps } = await import('./relay.ts');
    await (await relayDeps()).api.signIn('attempt-0001', undefined, undefined);
    expect(bearers).toHaveLength(1);
    await expect(verifyAt(bearers[0]!, panel.clock)).resolves.toMatchObject({ payload: { iat: Math.floor(panel.clock.getTime() / 1000) } });
  });

  it('(b) an assertion signed at real time is refused at a moved clock: without ADMIN_CLOCK_URL the relay signs at the real clock, and the check does not bend', async () => {
    const { panel, bearers, verifyAt } = await setup({ clockUrl: undefined });
    const before = Math.floor(Date.now() / 1000);
    const { relayDeps } = await import('./relay.ts');
    await (await relayDeps()).api.signIn('attempt-0001', undefined, undefined);
    const after = Math.floor(Date.now() / 1000);
    expect(panel.reads).toBe(0); // the default reads no clock but the real one
    const { payload } = await verifyAt(bearers[0]!, new Date());
    expect(payload.iat).toBeGreaterThanOrEqual(before);
    expect(payload.iat).toBeLessThanOrEqual(after);
    await expect(verifyAt(bearers[0]!, new Date(Date.now() + DAY_MS + 60_000))).rejects.toThrow();
  });

  it('(c) the 60 second age holds at the moved clock: 30 s later is accepted, 61 s later and a clock behind the signing are refused', async () => {
    const { panel, bearers, verifyAt } = await setup();
    panel.clock = new Date(Date.now() + 5 * DAY_MS);
    const { relayDeps } = await import('./relay.ts');
    await (await relayDeps()).api.signIn('attempt-0001', undefined, undefined);
    const signedAt = Math.floor(panel.clock.getTime() / 1000) * 1000;
    await expect(verifyAt(bearers[0]!, new Date(signedAt + 30_000))).resolves.toBeDefined();
    await expect(verifyAt(bearers[0]!, new Date(signedAt + 61_000))).rejects.toThrow();
    await expect(verifyAt(bearers[0]!, new Date(signedAt - 5_000))).rejects.toThrow();
  });

  it('(d) the clock is read before each signature: a panel that moves between two calls gives each its own time', async () => {
    const { panel, bearers, verifyAt } = await setup();
    const { relayDeps } = await import('./relay.ts');
    const api = (await relayDeps()).api;
    panel.clock = new Date('2026-12-17T10:00:00Z');
    await api.signIn('attempt-0001', undefined, undefined);
    panel.clock = new Date('2026-12-18T10:00:30Z');
    await api.signIn('attempt-0001', undefined, undefined);
    await expect(verifyAt(bearers[0]!, new Date('2026-12-17T10:00:00Z'))).resolves.toBeDefined();
    await expect(verifyAt(bearers[1]!, new Date('2026-12-18T10:00:30Z'))).resolves.toBeDefined();
    await expect(verifyAt(bearers[0]!, new Date('2026-12-18T10:00:30Z'))).rejects.toThrow();
    expect(panel.reads).toBe(2);
  });

  it('(e) sign-out signs at the shared clock too, and a panel that does not answer stops the call: it never falls back to real time', async () => {
    const { panel, bearers, verifyAt } = await setup();
    panel.clock = new Date(Date.now() + DAY_MS + 60_000);
    const { relayDeps, signOutDeps } = await import('./relay.ts');
    await (await signOutDeps()).api.signOut('the-secret');
    await expect(verifyAt(bearers[0]!, panel.clock)).resolves.toBeDefined();
    panel.down = true;
    await expect((await relayDeps()).api.signIn('attempt-0001', undefined, undefined)).rejects.toThrow('The local shared clock did not answer');
    expect(bearers).toHaveLength(1); // nothing was sent
  });
});

describe('the proxy\'s session lookup signs at the shared clock (TST-AUTH-009 h, T-1688)', () => {
  async function through(cookie: string) {
    const { NextRequest } = await import('next/server');
    const { default: proxy } = await import('../../proxy.ts');
    return proxy(new NextRequest(`${BASE}/`, { headers: { cookie } }));
  }

  it('(a) with the shared clock moved a day, the lookup\'s assertion verifies at the moved clock and the request passes', async () => {
    const { panel, bearers, verifyAt } = await setup();
    panel.clock = new Date(Date.now() + DAY_MS + 60_000);
    const res = await through('zuz_admin_staff=the-secret');
    expect(res.status).toBe(200);
    expect(bearers).toHaveLength(1);
    await expect(verifyAt(bearers[0]!, panel.clock)).resolves.toBeDefined();
  });

  it('(b) without ADMIN_CLOCK_URL the lookup signs at real time: refused at a moved clock, accepted at the real one', async () => {
    const { panel, bearers, verifyAt } = await setup({ clockUrl: undefined });
    await through('zuz_admin_staff=the-secret');
    expect(panel.reads).toBe(0);
    await expect(verifyAt(bearers[0]!, new Date())).resolves.toBeDefined();
    await expect(verifyAt(bearers[0]!, new Date(Date.now() + DAY_MS + 60_000))).rejects.toThrow();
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

describe('the step-up call of an API that does not answer (T-2201, TST-AUTH-007)', () => {
  it('ends in 20 seconds', async () => {
    await setup({ clockUrl: undefined });
    const api = silentApi();
    vi.stubGlobal('fetch', api.fetch);
    vi.doMock('../ui/actor.ts', () => ({ currentActor: async () => ({ subject: 'ada', roles: ['support'], sessionId: 's1' }) }));
    const { stepUpDeps } = await import('./relay.ts');
    const deps = await stepUpDeps();
    fakeTimers();
    try {
      expect(await at20s(deps.api.stepUp(undefined), api.sent)).toMatchObject({ name: 'TimeoutError' });
    } finally {
      vi.useRealTimers();
      vi.doUnmock('../ui/actor.ts');
    }
  });
});
