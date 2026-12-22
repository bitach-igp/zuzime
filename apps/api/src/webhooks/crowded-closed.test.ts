// TST-INS-1928 (T-1928, REQ-INS-025): what the sender of a Crowded delivery hears when we cannot take it. It retries 429 and most 5xx
// answers and does not retry 403 or 404, so a closed route and our own failures answer a retryable 5xx.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import { computeCrowdedSignature } from '@zuz/adapters';
import type { InstitutionBankingPort } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { generateSigningKey } from '../auth/tokens.ts';
import { createApp, type App } from '../app.ts';
import { StaticFlags, type FeatureFlags } from '../billing/capabilities.ts';
import { DatabaseUnavailableError } from '../db.ts';
import type { HttpRequest } from '../http.ts';
import { createServer, dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { CrowdedWebhook, type CrowdedWebhookDeps } from './crowded.ts';
import { InboundEventStore } from './store.ts';

const SECRET = 'crowded_endpoint_secret_0123456789abcdef';
const now = new Date('2026-11-03T10:00:00Z');
const event = (eventId: string, eventType: string, data: Record<string, unknown> = {}) => ({ eventId, eventType, context: { chapterId: 'ch1' }, data });
const batch = (...events: ReturnType<typeof event>[]) => JSON.stringify({ events });
const signed = (rawBody: string) => ({ 'x-webhook-signature': computeCrowdedSignature(SECRET, rawBody) });

let db: TestDatabase;
let off: App;
beforeAll(async () => {
  db = await createTestDatabase();
  off = createApp({ db, registry: new SimulatorHost().registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', flags: new StaticFlags(), crowdedWebhookSecrets: [SECRET] });
}, 60_000);
afterAll(async () => db.close());

const post = (app: App, url: string, rawBody: string, headers: Record<string, string> = {}, method = 'POST') => dispatch(app, { method, url, headers, rawBody, now });
const stored = async () => Number((await db.query<{ n: string }>(`select ((select count(*) from ops.inbound_event) + (select count(*) from ops.inbound_rejected))::text as n`)).rows[0]!.n);
const withoutTrace = (body: unknown) => ({ ...(body as Record<string, unknown>), traceId: '-' });

const CLOSED_BODY = { type: 'about:blank', title: 'US banking is not available', status: 503, code: 'PROVIDER_UNAVAILABLE', traceId: '-' };

/** The receiver on its own, every dependency watched. */
function watched(flags: FeatureFlags, over: Partial<CrowdedWebhookDeps> = {}) {
  const store = new InboundEventStore(db);
  const record = vi.spyOn(store, 'record');
  const secrets = vi.fn(() => [SECRET]);
  const handler = new CrowdedWebhook({ store, flags, secrets, port: () => ({}) as InstitutionBankingPort, ...over }).handler();
  return { handler, record, secrets };
}
const request = (rawBody: string, headers: Record<string, string> = signed(rawBody)): HttpRequest => ({ method: 'POST', path: '/webhooks/crowded', params: {}, query: {}, headers, body: undefined, rawBody, traceId: 't', now });

describe('the closed route (both flags off)', () => {
  it('answers a signed delivery 503 with Retry-After and a fixed body, and stores nothing', async () => {
    const before = await stored();
    const body = batch(event('closed-1', 'finance.application.approved'));
    const r = await post(off, '/v1/webhooks/crowded', body, signed(body));
    expect(r.status).toBe(503);
    expect(r.headers).toMatchObject({ 'retry-after': '300', 'content-type': 'application/problem+json' });
    expect(withoutTrace(r.body)).toEqual(CLOSED_BODY);
    expect(await stored()).toBe(before);
  });

  it('answers a good, a bad and a missing signature and a body that is not JSON alike, without looking at any of them', async () => {
    const body = batch(event('closed-2', 'platform.ping'));
    const { handler, record, secrets } = watched(new StaticFlags());
    const unreadable = (): HttpRequest => {
      const req = { method: 'POST' as const, path: '/webhooks/crowded', params: {}, query: {}, traceId: 't', now } as HttpRequest;
      for (const key of ['headers', 'body', 'rawBody', 'rawBytes']) {
        Object.defineProperty(req, key, {
          get: () => {
            throw new Error(`the closed route read ${key}`);
          },
        });
      }
      return req;
    };
    const answers = [await handler(request(body)), await handler(request(body, { 'x-webhook-signature': 'sha256=' + '0'.repeat(64) })), await handler(request(body, {})), await handler(request('not json', {})), await handler(unreadable())];
    for (const a of answers) {
      expect(a.status).toBe(503);
      expect(withoutTrace(a.body)).toEqual(CLOSED_BODY);
      expect(a.headers).toEqual(answers[0]!.headers);
    }
    expect(secrets).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
  });

  it('sends Retry-After over HTTP', async () => {
    const server = createServer(off).listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    try {
      const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/webhooks/crowded`, { method: 'POST', body: '{}' });
      expect([res.status, res.headers.get('retry-after')]).toEqual([503, '300']);
    } finally {
      server.close();
    }
  });

  it('another closed route stays 404 FEATURE_OFF', async () => {
    const r = await post(off, '/v1/auth/social/sign-in', JSON.stringify({ provider: 'google', idToken: 'x'.repeat(20), nonce: 'n'.repeat(32), deviceId: 'device-0001' }));
    expect(r.status).toBe(404);
    expect(r.body).toMatchObject({ code: 'FEATURE_OFF' });
  });
});

describe('our own failures answer a retryable 5xx', () => {
  const on = new StaticFlags(undefined, { 'institutions.usBanking': true });
  const failing = (error: Error): FeatureFlags => ({
    isOn: () => Promise.reject(error),
    keys: () => [],
  });

  it('a flag store that cannot be read: 503 for a lost database, 500 for any other error', async () => {
    const body = batch(event('flag-1', 'platform.ping'));
    for (const [error, status] of [[new DatabaseUnavailableError(new Error('gone')), 503], [new Error('boom'), 500]] as const) {
      const { handler, record, secrets } = watched(failing(error));
      expect((await handler(request(body))).status).toBe(status);
      expect(secrets).not.toHaveBeenCalled();
      expect(record).not.toHaveBeenCalled();
    }
  });

  it('one flag that cannot be read while the other is off is a failure, not a closed route', async () => {
    for (const broken of ['institutions.usBanking', 'wallet.enabled']) {
      const { handler, record } = watched({ isOn: (key) => (key === broken ? Promise.reject(new Error('boom')) : false), keys: () => [] });
      expect((await handler(request(batch(event('flag-2', 'platform.ping'))))).status).toBe(500);
      expect(record).not.toHaveBeenCalled();
    }
  });

  it('a database that fails while an event is stored, or while a refused delivery is set aside: 503', async () => {
    const body = batch(event('db-1', 'platform.ping'));
    const { handler, record } = watched(on);
    record.mockRejectedValue(new DatabaseUnavailableError(new Error('gone')));
    expect((await handler(request(body))).status).toBe(503);
    expect((await handler(request(body, {}))).status).toBe(503);
    record.mockRejectedValue(new Error('boom'));
    expect((await handler(request(body))).status).toBe(500);
  });

  it('with the route open a bad signature is still 401', async () => {
    const { handler } = watched(on);
    expect((await handler(request(batch(event('sig-1', 'platform.ping')), {}))).status).toBe(401);
  });
});

describe('what another spelling of the path answers', () => {
  it('404 for a trailing slash, other letter case, a doubled prefix and another method: register the exact path', async () => {
    const body = batch(event('path-1', 'platform.ping'));
    for (const [url, method] of [['/v1/webhooks/crowded/', 'POST'], ['/webhooks/Crowded', 'POST'], ['/v1/v1/webhooks/crowded', 'POST'], ['/webhooks', 'POST'], ['/v1/webhooks/crowded', 'GET']] as const) {
      const r = await post(off, url, body, signed(body), method);
      expect([url, method, r.status]).toEqual([url, method, 404]);
      expect(r.body).toMatchObject({ code: 'NOT_FOUND' });
    }
    // Both supported spellings reach the receiver.
    for (const url of ['/webhooks/crowded', '/v1/webhooks/crowded']) expect((await post(off, url, body, signed(body))).status).toBe(503);
  });

  it('422 for the generic /hooks/crowded route, which never takes a Crowded delivery', async () => {
    const body = batch(event('path-2', 'platform.ping'));
    expect((await post(off, '/v1/hooks/crowded', body, signed(body))).status).toBe(422);
  });
});

describe('the handler only verifies and stores, so it answers well inside the 30 seconds the sender waits', () => {
  it('answers 200 while every later step would never finish, and calls none of them', async () => {
    const never = vi.fn((): Promise<never> => new Promise(() => undefined));
    const port = vi.fn(() => new Proxy({}, { get: () => never }) as InstitutionBankingPort);
    const { handler, record } = watched(new StaticFlags(undefined, { 'institutions.usBanking': true, 'wallet.enabled': true }), {
      port,
      handlers: { application: never, ach: never, collected: never, funding: never, projection: never, authorization: never },
      memberChapterId: 'ch1',
      isMemberChapter: never,
      isLinkedLoad: never,
      projectionAccountOf: never,
    });
    const body = batch(
      event('fast-1', 'finance.application.approved'),
      event('fast-2', 'finance.ach_payment.sent', { id: 'p1' }),
      event('fast-3', 'collect.payment.succeeded', { paymentId: 'p2', intentId: 'i1' }),
      event('fast-4', 'finance.transaction.created', { accountId: 'a1' }),
      event('fast-5', 'finance.authorization.created', { cardId: 'c1' }),
    );
    const r = await handler(request(body));
    expect(r.status).toBe(200);
    expect(record).toHaveBeenCalledTimes(5);
    expect(never).not.toHaveBeenCalled();
    expect(port).not.toHaveBeenCalled();
    const rows = (await db.query<{ processed_at: unknown }>(`select processed_at from ops.inbound_event where event_id like 'fast-%'`)).rows;
    expect(rows.map((x) => x.processed_at)).toEqual([null, null, null, null, null]);
  });
});
