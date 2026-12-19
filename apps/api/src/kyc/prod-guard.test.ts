// T-1695: in production no member can complete identity verification through a simulated KYC adapter. The KYC routes and the
// provider's decision webhook answer FEATURE_OFF (404, problem+json) unless the kyc port is bound to a non-simulated adapter.
// Outside production nothing changes.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '@zuz/domain';
import { SIM_PROVIDER, SimulatorHost } from '@zuz/simulators';
import { generateSigningKey } from '../auth/tokens.ts';
import { createApp, type App, type AppOptions } from '../app.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { kycAvailable } from './service.ts';

const NOW = new Date('2026-12-19T09:00:00Z');
let db: TestDatabase;
let base: Omit<AppOptions, 'registry'>;

const hostWithKycMode = (mode: 'sim' | 'sandbox' | 'live'): SimulatorHost => {
  const host = new SimulatorHost();
  host.registry.bind({ capability: 'kyc', market: 'IL', provider: SIM_PROVIDER, mode });
  return host;
};
const tokens = new WeakMap<App, string>();
const parties = new WeakMap<App, string>();
// Each app signs in its own member (a fresh party unless one is given), so one test's approval never leaks into another.
const build = (extra: Partial<AppOptions> & { kycMode?: 'sim' | 'sandbox' | 'live'; host?: SimulatorHost; party?: string }): App => {
  const { kycMode, host, party, ...rest } = extra;
  const app = createApp({ ...base, registry: (host ?? hostWithKycMode(kycMode ?? 'sim')).registry, ...rest } as AppOptions);
  parties.set(app, party ?? uuidv7(NOW));
  return app;
};
const tokenOf = async (app: App): Promise<string> => {
  const known = tokens.get(app);
  if (known) return known;
  const t = (await app.services.tokens.issue({ partyId: parties.get(app)!, roles: ['member'], deviceId: 'd1' })).accessToken;
  tokens.set(app, t);
  return t;
};
const prod = { appEnv: 'prod', refuseFlagsOnSimulators: true } as const;
const call = async (app: App, method: string, url: string, body?: unknown, headers: Record<string, string> = {}) =>
  dispatch(app, { method, url, headers: { authorization: `Bearer ${await tokenOf(app)}`, ...headers }, rawBody: body === undefined ? '' : JSON.stringify(body), now: NOW });
const start = (app: App, key: string) => call(app, 'POST', '/v1/kyc/sessions', { tier: 'T2' }, { 'idempotency-key': key });
const sessions = async () => Number((await db.query<{ n: string }>(`select count(*) as n from identity.kyc_session`)).rows[0]!.n);
const problem = (r: { status: number; body?: unknown; headers?: Record<string, string> | undefined }) => ({ status: r.status, code: (r.body as { code?: string }).code, type: (r.body as { type?: string }).type, ct: r.headers?.['content-type'] });

beforeAll(async () => {
  db = await createTestDatabase();
  base = { db, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW };
}, 60_000);
afterAll(async () => db.close());

describe('kycAvailable (T-1695)', () => {
  it('G1 production is open only for a bound, non-simulated port; every other environment is open', () => {
    expect(kycAvailable('prod', 'sim')).toBe(false);
    expect(kycAvailable('prod', undefined)).toBe(false);
    expect(kycAvailable('prod', 'sandbox')).toBe(true);
    expect(kycAvailable('prod', 'live')).toBe(true);
    for (const env of ['staging', 'preview', 'development', 'test'] as const) for (const mode of ['sim', 'sandbox', 'live', undefined] as const) expect(kycAvailable(env, mode), `${env}/${String(mode)}`).toBe(true);
  });
});

describe('the KYC routes in production on a simulated adapter (T-1695)', () => {
  it('G2 start answers 404 FEATURE_OFF as problem+json and stores no session', async () => {
    const app = build(prod);
    const before = await sessions();
    const r = await start(app, 'kyc-guard-0001');
    expect(problem(r)).toEqual({ status: 404, code: 'FEATURE_OFF', type: 'https://api.zuz.example/errors/feature-off', ct: 'application/problem+json' });
    expect(r.body).toMatchObject({ title: expect.any(String), status: 404, traceId: expect.any(String) });
    expect(JSON.stringify(r.body)).not.toContain('ct_');
    expect(await sessions()).toBe(before);
  });

  it('G3 the status read answers 404 FEATURE_OFF too, so the app can tell the surface is off', async () => {
    const r = await call(build(prod), 'GET', '/v1/kyc/status');
    expect([r.status, (r.body as { code?: string }).code]).toEqual([404, 'FEATURE_OFF']);
  });

  it('G4 a request with no bearer is still 401, not 404', async () => {
    const app = build(prod);
    const anon = await dispatch(app, { method: 'POST', url: '/v1/kyc/sessions', headers: { 'idempotency-key': 'kyc-guard-0002' }, rawBody: JSON.stringify({ tier: 'T2' }), now: NOW });
    expect(anon.status).toBe(401);
  });

  it('G5 a decision delivered to the webhook with the simulator signature is refused and approves nobody', async () => {
    const host = hostWithKycMode('sim');
    const party = uuidv7(NOW);
    const open = build({ host, party });
    const s = (await start(open, 'kyc-guard-0003')).body as { sessionId: string };
    expect(s.sessionId).toBeTruthy();
    const closed = build({ ...prod, host, party });
    const hook = (app: App) => dispatch(app, { method: 'POST', url: '/v1/hooks/kyc', headers: { 'x-sim-signature': 'sim' }, rawBody: JSON.stringify({ eventId: 'evt-guard-1', sessionId: s.sessionId, status: 'approved' }), now: NOW });
    const r = await hook(closed);
    expect(r.status).toBe(401);
    expect(await closed.services.kyc.isApproved(party, 'T1')).toBe(false);
    expect((await db.query(`select 1 from identity.kyc_session where session_id = $1 and status = 'approved'`, [s.sessionId])).rowCount).toBe(0);
    expect((await db.query(`select 1 from ops.inbound_event where provider = 'kyc' and event_id = 'evt-guard-1'`)).rowCount).toBe(0);
    // The same delivery to an app that is not production approves: the closure above is what refused it.
    expect((await hook(open)).status).toBe(200);
    expect(await open.services.kyc.isApproved(party, 'T1')).toBe(true);
  });
});

describe('everything else is unchanged (T-1695)', () => {
  it('G6 outside production a simulated adapter still starts sessions and answers the status', async () => {
    for (const appEnv of ['staging', 'preview', 'development', 'test'] as const) {
      const app = build({ appEnv });
      expect((await start(app, `kyc-guard-env-${appEnv}`)).status, appEnv).toBe(201);
      expect((await call(app, 'GET', '/v1/kyc/status')).status, appEnv).toBe(200);
    }
    expect((await start(build({}), 'kyc-guard-0004')).status).toBe(201);
  });

  it('G7 in production a port bound to a non-simulated mode keeps the routes and the webhook open', async () => {
    for (const kycMode of ['sandbox', 'live'] as const) {
      const app = build({ ...prod, kycMode });
      const r = await start(app, `kyc-guard-mode-${kycMode}`);
      expect(r.status, kycMode).toBe(201);
      const s = r.body as { sessionId: string };
      expect((await call(app, 'GET', '/v1/kyc/status')).status, kycMode).toBe(200);
      const hook = await dispatch(app, { method: 'POST', url: '/v1/hooks/kyc', headers: { 'x-sim-signature': 'sim' }, rawBody: JSON.stringify({ eventId: `evt-guard-mode-${kycMode}`, sessionId: s.sessionId, status: 'rejected' }), now: NOW });
      expect(hook.status, kycMode).toBe(200);
    }
  });

  it('G8 the service itself still answers the tier gate in production: nothing approved, nothing granted', async () => {
    const app = build(prod);
    await expect(app.services.kyc.requireApproved(uuidv7(NOW), 'T1')).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});
