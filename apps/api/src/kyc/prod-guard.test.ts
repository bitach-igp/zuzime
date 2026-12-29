// T-1695: in production no member can complete identity verification through a simulated KYC adapter. The KYC routes and the
// provider's decision webhook answer FEATURE_OFF (404, problem+json) unless the kyc port is bound to a non-simulated adapter.
// Outside production nothing changes.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { uuidv7 } from '@zuz/domain';
import { SIM_PROVIDER, SimulatorHost } from '@zuz/simulators';
import { generateSigningKey } from '../auth/tokens.ts';
import { createApp, type App, type AppOptions } from '../app.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { kycAvailable } from './service.ts';
import { signedUp, testPii } from '../test-accounts.ts';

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
  const t = (await app.services.tokens.issue({ partyId: await signedUp(app.services.identity, parties.get(app)!), roles: ['member'], deviceId: 'd1' })).accessToken;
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
  base = { db, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, pii: testPii };
}, 60_000);
// Every simulator host numbers its sessions from the start, so rows of an earlier test would collide with a new host's ids.
beforeEach(async () => {
  await db.query(`delete from identity.kyc_session`);
  await db.query(`delete from ops.inbound_event where provider = 'kyc'`);
  await db.query(`delete from ops.inbound_rejected where provider = 'kyc'`);
});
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
    // The refused delivery is kept for forensics, as any unverified delivery is.
    expect((await db.query(`select 1 from ops.inbound_rejected where provider = 'kyc' and event_id = 'evt-guard-1'`)).rowCount).toBe(1);
    // The same delivery to an app that is not production approves: the closure above is what refused it.
    expect((await hook(open)).status).toBe(200);
    expect(await open.services.kyc.isApproved(party, 'T1')).toBe(true);
  });
});

// A verified decision stored while the surface was open and still waiting: the replay tool (`replay` with a provider) and the
// worker's sweep (`replay` with none) both apply stored events without running the verifier, so the closure holds in `applyDecision`.
async function pendingDecision(host: SimulatorHost, party: string, tag: string): Promise<{ sessionId: string; eventId: string }> {
  const opener = build({ host, party });
  const started = (await start(opener, `kyc-guard-${tag}`)).body as { sessionId: string };
  const eventId = `evt-${tag}`;
  await opener.services.inbound.record({ provider: 'kyc', eventId, signatureOk: true, payload: { eventId, sessionId: started.sessionId, status: 'approved', tier: 'T2', reasons: [] }, receivedAt: NOW });
  return { sessionId: started.sessionId, eventId };
}
const eventRow = async (eventId: string) => (await db.query<{ processed_at: unknown; error: string | null }>(`select processed_at, error from ops.inbound_event where provider = 'kyc' and event_id = $1`, [eventId])).rows[0]!;
const sessionStatus = async (sessionId: string) => (await db.query<{ status: string }>(`select status from identity.kyc_session where session_id = $1`, [sessionId])).rows[0]!.status;

describe('stored decisions are not applied while the surface is closed (T-1695)', () => {
  const replays: [string, (app: App) => Promise<{ attempted: number; succeeded: number }>][] = [
    ['G9 the replay tool (with a provider)', (app) => app.services.webhooks.replay({ provider: 'kyc', now: NOW })],
    ['G10 the worker sweep (no provider)', (app) => app.services.webhooks.replay({ now: NOW })],
  ];
  for (const [name, replay] of replays) {
    it(`${name}: in a prod app on the simulator the session and the member stay as they were, and the event waits with its error`, async () => {
      const host = hostWithKycMode('sim');
      const party = uuidv7(NOW);
      const tag = name.slice(0, 3).toLowerCase();
      const { sessionId, eventId } = await pendingDecision(host, party, `${tag}-closed`);
      const closed = build({ ...prod, host, party });
      const r = await replay(closed);
      expect(r.succeeded).toBe(0);
      expect(r.attempted).toBeGreaterThanOrEqual(1);
      expect(await sessionStatus(sessionId)).toBe('pending');
      expect(await closed.services.kyc.isApproved(party, 'T1')).toBe(false);
      expect(await eventRow(eventId)).toMatchObject({ processed_at: null, error: expect.stringContaining('not available') });
      // Once the surface is open the same stored event is applied by the next run: nothing was lost.
      const open = build({ host, party });
      expect((await replay(open)).succeeded).toBeGreaterThanOrEqual(1);
      expect(await sessionStatus(sessionId)).toBe('approved');
      expect(await open.services.kyc.isApproved(party, 'T1')).toBe(true);
    });

    it(`${name}: a prod app with a non-simulated binding applies the stored event`, async () => {
      const host = hostWithKycMode('sandbox');
      const party = uuidv7(NOW);
      const { sessionId } = await pendingDecision(host, party, `${name.slice(0, 3).toLowerCase()}-sandbox`);
      const app = build({ ...prod, host, party });
      expect((await replay(app)).succeeded).toBeGreaterThanOrEqual(1);
      expect(await sessionStatus(sessionId)).toBe('approved');
    });
  }

  it('G11 the service refuses a decision directly while closed, and changes nothing', async () => {
    const host = hostWithKycMode('sim');
    const party = uuidv7(NOW);
    const { sessionId, eventId } = await pendingDecision(host, party, 'g11');
    const closed = build({ ...prod, host, party });
    const ev = { provider: 'kyc', eventId, receivedAt: NOW.toISOString(), signatureOk: true, payload: { eventId, sessionId, status: 'approved', reasons: [] } };
    await expect(closed.services.kyc.applyDecision(ev)).rejects.toMatchObject({ code: 'FEATURE_OFF' });
    expect(await sessionStatus(sessionId)).toBe('pending');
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
