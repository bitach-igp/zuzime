// T-2027 (REQ-WAL-001, REQ-ESIM-001): every request to the payment, eSIM, insurance and concierge providers ends at its time limit, as a lost
// connection does. The clients run their real transport against a local server that says nothing, or sends its headers and stops.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as wait } from 'node:timers/promises';
import { money } from '@zuz/domain';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AiraloClient, AiraloTransportError } from './airalo/client.ts';
import { AiraloEsimAdapter } from './airalo/esim.ts';
import { AppleFederatedIdPAdapter } from './apple/apple.ts';
import { PartnerConciergeAdapter } from './concierge/concierge.ts';
import { XCoverClient, XCoverTransportError } from './cover-genius/client.ts';
import { CoverGeniusInsuranceAdapter } from './cover-genius/insurance.ts';
import { StripeClient, StripeTransportError } from './stripe/client.ts';
import { FakeStripe } from './stripe/fake-stripe.ts';
import { appleTestKeyPem } from './federated-idp.fake.ts';
import { StripeFundingAdapter } from './stripe/funding.ts';
import { MONEY_TIMEOUT_MS, SEND_TIMEOUT_MS } from './time-limit.ts';

const LIMIT = 500;
vi.setConfig({ testTimeout: 20_000 });
const SECRET = 'fake-secret-for-tests';
const TEXT = 'words-of-the-request';
const TOKEN_PATH = '/v2/token';
const TOKEN = { data: { access_token: 'fake-token-for-tests', expires_in: 86_400 } };

type Mode = 'answer' | 'silent' | 'stalled' | 'dropped';
let server: Server;
let base = '';
let mode: Mode = 'answer';
let status = 200;
let answer: unknown = {};
/** One entry for each request but Airalo's token: `cut` resolves when its connection ends before an answer did. */
let requests: { url: string; cut: Promise<void> }[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    const token = req.url === TOKEN_PATH;
    if (!token) requests.push({ url: req.url ?? '', cut: new Promise((done) => res.on('close', () => !res.writableFinished && done())) });
    req.resume().on('end', () => {
      if (token) return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(TOKEN));
      if (mode === 'silent') return;
      if (mode === 'dropped') return void res.destroy();
      res.writeHead(status, { 'content-type': 'application/json' });
      if (mode === 'stalled') return void res.write('{');
      res.end(JSON.stringify(answer));
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});
beforeEach(() => {
  [mode, status, answer, requests] = ['answer', 200, {}, []];
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

interface Options {
  timeoutMs?: number;
  fetch?: typeof fetch;
}
interface Client {
  name: string;
  make(o: Options): () => Promise<unknown>;
  request: string;
  lost: { type?: new (message: string) => Error; code?: string };
  good: unknown;
  result: unknown;
}
const CASE = { id: 'pc_1', kind: 'help', status: 'new', reference: 'R1', created_at: '2026-12-23T00:00:00.000Z', member_ref: 'm1' };
const clients: Client[] = [
  { name: 'stripe', make: (o) => { const c = new StripeClient({ secretKey: SECRET, baseUrl: base, ...o }); return () => c.post('/v1/refunds', { note: TEXT }, 'key-limit-1'); }, request: 'POST /v1/refunds', lost: { type: StripeTransportError }, good: { id: 're_1' }, result: { id: 're_1' } },
  { name: 'airalo', make: (o) => { const c = new AiraloClient({ clientId: 'id', clientSecret: SECRET, baseUrl: base, ...o }); return () => c.post('/v2/orders', { description: TEXT }); }, request: 'POST /v2/orders', lost: { type: AiraloTransportError }, good: { data: { id: 1 } }, result: { data: { id: 1 } } },
  { name: 'cover-genius', make: (o) => { const c = new XCoverClient({ partnerCode: 'ZUZ', apiKey: 'id', apiSecret: SECRET, baseUrl: base, ...o }); return () => c.post('/bookings/q1/', { note: TEXT }); }, request: 'POST /bookings/q1/', lost: { type: XCoverTransportError }, good: { id: 'q1' }, result: { id: 'q1' } },
  { name: 'concierge', make: (o) => { const c = new PartnerConciergeAdapter({ apiKey: SECRET, baseUrl: base, ...o }); return () => c.openCase({ kind: 'help', memberId: 'm1', summary: TEXT, locale: 'en' }, 'key-limit-1'); }, request: 'POST /cases', lost: { code: 'PROVIDER_UNAVAILABLE' }, good: CASE, result: { caseId: 'pc_1', kind: 'help', memberId: 'm1', status: 'open', externalRef: 'R1', openedAt: CASE.created_at, callbackSlaMinutes: 60 } },
];
/** The concierge client judges an error reply by its status alone and does not read its body. */
const readsErrors = clients.filter((c) => c.name !== 'concierge');

const failure = (p: Promise<unknown>): Promise<Error & { code?: string }> => p.then(() => expect.unreachable('expected a rejection'), (e: unknown) => e as Error);

async function endsAtLimit(c: Client): Promise<void> {
  const from = performance.now();
  const e = await failure(c.make({ timeoutMs: LIMIT })());
  const took = performance.now() - from;
  expect(took).toBeGreaterThanOrEqual(LIMIT - 5);
  expect(took).toBeLessThan(LIMIT + 1_500);
  const [now, how] = [mode, status];
  const [made] = requests;
  mode = 'dropped';
  const lost = await failure(c.make({ timeoutMs: LIMIT })());
  [mode, status] = [now, how];
  expect([e.constructor, e.name, e.code]).toEqual([lost.constructor, lost.name, lost.code]);
  if (c.lost.type) expect(e).toBeInstanceOf(c.lost.type);
  if (c.lost.code) expect(e.code).toBe(c.lost.code);
  expect(e.message).toMatch(/\btimeout\b/);
  expect(e.message).toContain(c.request);
  for (const secret of [SECRET, TEXT, TOKEN.data.access_token, base]) expect(`${String(e)} ${JSON.stringify(e)} ${e.stack} ${String(e.cause)}`).not.toContain(secret);
  await made!.cut;
  await wait(50);
  // The one that ended at the limit, and the lost one it is compared with.
  expect(requests).toHaveLength(2);
}

describe.each(clients)('$name: a request has a time limit (T-2027)', (c) => {
  it.each(['silent', 'stalled'] as const)('a %s provider: the call ends at the limit as a lost connection does, its one request is aborted', async (how) => {
    mode = how;
    await endsAtLimit(c);
  });

  it('an answer inside the limit is as before', async () => {
    answer = c.good;
    expect(await c.make({ timeoutMs: LIMIT })()).toEqual(c.result);
    expect(requests).toHaveLength(1);
  });

  it('its timer never keeps the process alive, and none is left after the answer', async () => {
    const real = globalThis.setTimeout;
    const made: NodeJS.Timeout[] = [];
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number, ...rest: unknown[]) => {
      const t = real(fn, ms, ...rest);
      if (ms === 4_321) made.push(t as unknown as NodeJS.Timeout);
      return t;
    }) as typeof setTimeout);
    const cleared = vi.spyOn(globalThis, 'clearTimeout');
    answer = c.good;
    await c.make({ timeoutMs: 4_321 })();
    // Airalo asks for its token first: a limit for each request.
    expect(made.map((t) => t.hasRef())).toEqual(c.name === 'airalo' ? [false, false] : [false]);
    for (const t of made) expect(cleared).toHaveBeenCalledWith(t);
  });

  it('the limit it has when it is given none is fifteen seconds, also over a transport that ignores its signal', async () => {
    const stops = { ok: true, status: 200, json: () => new Promise(() => undefined) } as unknown as Response;
    for (const reply of [() => new Promise<Response>(() => undefined), () => Promise.resolve(stops)]) {
      const fetch = ((url: string) => (url.endsWith(TOKEN_PATH) ? Promise.resolve(Response.json(TOKEN)) : reply())) as unknown as typeof globalThis.fetch;
      vi.useFakeTimers();
      const ended = vi.fn();
      const calling = c.make({ fetch })().catch(ended);
      await vi.advanceTimersByTimeAsync(MONEY_TIMEOUT_MS - 1);
      expect(ended).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await calling;
      expect(ended).toHaveBeenCalledOnce();
      vi.useRealTimers();
    }
    expect(MONEY_TIMEOUT_MS).toBe(15_000);
  });
});

it.each(readsErrors.flatMap((c) => [400, 404, 503].map((s) => ({ name: c.name, s, c }))))('$name: a $s whose body never ends is a request with no answer, not a refusal (T-2027)', async ({ s, c }) => {
  [mode, status] = ['stalled', s];
  await endsAtLimit(c);
});

it.each([404, 409, 422, 503])('concierge: a %s whose body never ends is answered at once, and its connection is let go (T-2027)', async (s) => {
  [mode, status] = ['stalled', s];
  const call = clients.find((c) => c.name === 'concierge')!.make({ timeoutMs: 15_000 });
  await failure(call());
  await requests[0]!.cut;
  expect(requests).toHaveLength(1);
}, 5_000);

/** A reply that sends its status and headers, and never its body. */
const stopsAfter = (s: number): Response => new Response(new ReadableStream({ start: (body) => body.enqueue(new TextEncoder().encode('{')) }), { status: s });
/** The answer of a call that ends at the limit the adapter has by default. */
async function atDefaultLimit(call: () => Promise<unknown>): Promise<Error> {
  vi.useFakeTimers();
  const ended = failure(call());
  await vi.advanceTimersByTimeAsync(MONEY_TIMEOUT_MS);
  vi.useRealTimers();
  return ended;
}

describe('a Stripe charge and refund that end at the limit (T-2027)', () => {
  const amount = money(10_000n, 'USD');
  const setup = () => {
    const fake = new FakeStripe({ secretKey: SECRET, webhookSecret: 'whsec_fake' });
    const keys: (string | null)[] = [];
    const on: { post?: (real: () => Promise<Response>) => Promise<Response> } = {};
    const fetch = (async (input: string, init?: RequestInit) => {
      if (init?.method !== 'POST') return fake.fetch(input, init);
      keys.push(new Headers(init.headers).get('idempotency-key'));
      return on.post ? on.post(() => fake.fetch(input, init)) : fake.fetch(input, init);
    }) as typeof globalThis.fetch;
    const port = new StripeFundingAdapter({ secretKey: SECRET, webhookSecret: 'whsec_fake', fetch });
    return { keys, on, port, load: (key: string) => port.createLoad({ customerId: 'c', method: 'card', amount, paymentMethodId: 'pm_card_ok' }, key) };
  };
  const never = () => new Promise<Response>(() => undefined);

  it.each([
    ['no headers', never],
    ['a 402 that stops', () => Promise.resolve(stopsAfter(402))],
    ['a 400 that stops', () => Promise.resolve(stopsAfter(400))],
  ])('%s: PROVIDER_UNAVAILABLE, and the same key is sent when it is asked again', async (_name, post) => {
    const { keys, on, port, load } = setup();
    on.post = post;
    expect(await atDefaultLimit(() => load('charge-key-1'))).toMatchObject({ name: 'FundingError', code: 'PROVIDER_UNAVAILABLE' });
    expect(keys).toEqual(['charge-key-1']);
    delete on.post;
    const made = await load('charge-key-1');
    expect(made.status).toBe('succeeded');
    on.post = post;
    const refund = () => port.refund({ loadId: made.loadId, amount }, 'refund-key-1');
    expect(await atDefaultLimit(refund)).toMatchObject({ name: 'FundingError', code: 'PROVIDER_UNAVAILABLE' });
    delete on.post;
    expect((await refund()).status).toBe('succeeded');
    expect(keys).toEqual(['charge-key-1', 'charge-key-1', 'refund-key-1', 'refund-key-1']);
  });

  it('one that Stripe made is found when it is asked again, and nothing more is sent', async () => {
    const { keys, on, port, load } = setup();
    on.post = async (real) => (await real(), never());
    expect(await atDefaultLimit(() => load('charge-key-1'))).toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    const made = await load('charge-key-1');
    const refund = () => port.refund({ loadId: made.loadId, amount }, 'refund-key-1');
    expect(await atDefaultLimit(refund)).toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect((await refund()).status).toBe('succeeded');
    expect(keys).toEqual(['charge-key-1', 'refund-key-1']);
  });
});

describe('an eSIM order and an insurance purchase that end at the limit (T-2027)', () => {
  it.each([undefined, 422])('an order (status %s) has no known outcome, and its key is not sent again', async (s) => {
    const sent: string[] = [];
    const fetch = (async (url: string) => {
      sent.push(new URL(url).pathname);
      if (url.endsWith(TOKEN_PATH)) return Response.json(TOKEN);
      return s === undefined ? new Promise<Response>(() => undefined) : stopsAfter(s);
    }) as unknown as typeof globalThis.fetch;
    const port = new AiraloEsimAdapter({ clientId: 'id', clientSecret: SECRET, fetch });
    const unknown = { name: 'EsimError', code: 'PROVIDER_UNAVAILABLE', outcome: 'unknown' };
    expect(await atDefaultLimit(() => port.order('sku', 'order-key-1'))).toMatchObject(unknown);
    expect(await failure(port.order('sku', 'order-key-1'))).toMatchObject(unknown);
    expect(sent).toEqual([TOKEN_PATH, '/v2/orders']);
  });

  it('an order whose token request ends at the limit was never sent, so it is refused', async () => {
    const sent: string[] = [];
    const fetch = ((url: string) => (sent.push(new URL(url).pathname), new Promise(() => undefined))) as unknown as typeof globalThis.fetch;
    const port = new AiraloEsimAdapter({ clientId: 'id', clientSecret: SECRET, fetch });
    expect(await atDefaultLimit(() => port.order('sku', 'order-key-1'))).toMatchObject({ code: 'PROVIDER_UNAVAILABLE', outcome: 'refused' });
    expect(sent).toEqual([TOKEN_PATH]);
  });

  it.each([400, 404])('a purchase answered %i with a body that never ends is PROVIDER_UNAVAILABLE', async (s) => {
    const fetch = (async () => stopsAfter(s)) as unknown as typeof globalThis.fetch;
    const port = new CoverGeniusInsuranceAdapter({ partnerCode: 'ZUZ', apiKey: 'id', apiSecret: SECRET, products: {}, disclosures: { licensedEntity: 'L', commissionDisclosure: 'commission' }, fetch });
    expect(await atDefaultLimit(() => port.bind('q1', 'bind-key-1'))).toMatchObject({ name: 'InsuranceError', code: 'PROVIDER_UNAVAILABLE' });
  });
});

// T-2169: the sign-in adapter. Its endpoints are fixed, so the injected transport sends each path to the local server.
describe('Sign in with Apple: a request has a time limit (T-2169, TST-AUTH-004, TST-AUTH-005)', () => {
  const calls: [string, string, (a: AppleFederatedIdPAdapter) => Promise<unknown>][] = [
    ['the token request', '/auth/token', (a) => a.exchangeCode('apple', { code: 'c', nonce: 'n', redirectUri: 'https://app.zuz.example/cb' })],
    ['the revocation', '/auth/revoke', (a) => a.revoke('apple', TEXT, 'key-limit-1')],
    ['the keys', '/auth/keys', (a) => a.verifyIdentityToken('apple', { idToken: 'a.b.c', nonce: 'n' })],
  ];
  const cases = calls.flatMap(([what, path, call]) => (['silent', 'stalled'] as const).map((how) => ({ what, path, call, how })));

  it.each(cases)('$what of a $how provider ends at the limit as no answer, and its connection is let go', async ({ path, call, how }) => {
    const { pem } = await appleTestKeyPem();
    const local = (url: string | URL, init?: RequestInit) => globalThis.fetch(base + new URL(url).pathname, init);
    const adapter = new AppleFederatedIdPAdapter({ clientId: 'com.zuzime.app', teamId: 'TEAM123456', keyId: 'KEY1234567', privateKeyPem: pem, fetch: local });
    mode = how;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const ended = vi.fn();
    const calling = failure(call(adapter)).then((e) => (ended(), e));
    while (requests.length === 0) await new Promise((r) => setImmediate(r));
    await vi.advanceTimersByTimeAsync(SEND_TIMEOUT_MS - 1);
    expect(ended).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    const e = await calling;
    vi.useRealTimers();
    expect(e).toMatchObject({ name: 'FederatedIdPError', code: 'PROVIDER_UNAVAILABLE' });
    expect(`${String(e)} ${e.stack}`).not.toContain(TEXT);
    await requests[0]!.cut;
    expect(requests.map((r) => r.url)).toEqual([path]);
  });

  it.each([408, 429, 503])('a revocation answered %i got no answer; another refusal is definite', async (s) => {
    const answered = (st: number) => new AppleFederatedIdPAdapter({ clientId: 'c', teamId: 't', keyId: 'k', privateKeyPem: pemText, fetch: async () => new Response('{"error":"invalid_request"}', { status: st }) });
    const { pem: pemText } = await appleTestKeyPem();
    await expect(answered(s).revoke('apple', 't', `k-${s}`)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    await expect(answered(400).revoke('apple', 't', 'k-400')).rejects.toMatchObject({ code: 'INVALID_CODE' });
  });

  it.each([400, 401])('invalid_client (%i) refuses our own credentials and says nothing about the token: no answer', async (s) => {
    const { pem } = await appleTestKeyPem();
    const adapter = new AppleFederatedIdPAdapter({ clientId: 'c', teamId: 't', keyId: 'k', privateKeyPem: pem, fetch: async () => new Response('{"error":"invalid_client"}', { status: s }) });
    await expect(adapter.revoke('apple', 't', `k-${s}`)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
  });
});
