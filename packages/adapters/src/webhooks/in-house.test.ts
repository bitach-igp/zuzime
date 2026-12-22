import { createHmac } from 'node:crypto';
import { isPublicAddress } from '@zuz/domain';
import { fixedClock, type AdvanceableClock, type EventsTx } from '@zuz/ports';
import { eventsContract } from '@zuz/ports/contracts';
import { describe, expect, it, vi } from 'vitest';
import { pinnedHttps } from '../https/pinned.ts';
import { InHouseEvents, LEASE_MS, type WebhookTransport } from './in-house.ts';
import { MemoryWebhookSecrets, MemoryWebhookStore } from './memory.ts';
import { ROTATION_KEYS_KEPT } from './types.ts';

interface Received {
  url: string;
  headers: Record<string, string>;
  body: string;
  deadlineMs: number;
  maxBytes: number;
}

/** A receiver in memory: `/fail` answers 500, `/moved` 302, everything else 200. `answer` overrides it. */
function harness(o: { transport?: WebhookTransport; secrets?: MemoryWebhookSecrets; store?: MemoryWebhookStore } = {}) {
  const clock = fixedClock('2026-11-01T10:00:00Z') as AdvanceableClock;
  const requests: Received[] = [];
  const control: { answer?: (r: Received) => Promise<number | undefined> } = {};
  const text = vi.fn(async () => 'receiver-text-marker');
  const receiver: WebhookTransport = async (url, init) => {
    const r = { url, headers: init.headers!, body: String(init.body), deadlineMs: init.deadlineMs, maxBytes: init.maxBytes };
    requests.push(r);
    const status = (await control.answer?.(r)) ?? (url.includes('/fail') ? 500 : url.includes('/moved') ? 302 : 200);
    return { status, headers: { get: () => null }, truncated: false, text };
  };
  const store = o.store ?? new MemoryWebhookStore();
  const secrets = o.secrets ?? new MemoryWebhookSecrets();
  const port = new InHouseEvents({ store, secrets, transport: o.transport ?? receiver, clock });
  const run = (limit = 100) => port.deliverDue(limit, clock.now());
  const endpoint = (path = 'ok', key = `ep-${path}`) => port.createEndpoint({ institutionId: 'org_1', url: `https://hooks.example/${path}`, eventTypes: ['collection.paid'] }, key);
  const send = (key: string) => port.send({ type: 'collection.paid', institutionId: 'org_1', payload: { collectionItemId: 'body-marker' } }, key);
  return { clock, requests, control, text, store, secrets, port, run, endpoint, send };
}

const contracted = new WeakMap<object, ReturnType<typeof harness>>();
eventsContract(
  'in-house',
  () => {
    const h = harness();
    contracted.set(h.port, h);
    return h.port;
  },
  {
    goodUrl: 'https://console.yeshiva.example/hooks/zuz',
    failingUrl: 'https://console.yeshiva.example/hooks/fail',
    settle: async (port) => void (await contracted.get(port)!.run()),
    lastRequest: async (port) => contracted.get(port)!.requests.at(-1)!,
    runRetriesAfter: async (port, ms) => {
      const h = contracted.get(port)!;
      h.clock.advance(ms);
      return h.run();
    },
  },
);

const signature = (secret: string, r: Received) => `v1,${createHmac('sha256', Buffer.from(secret.slice(6), 'base64')).update(`${r.headers['webhook-id']}.${r.headers['webhook-timestamp']}.${r.body}`).digest('base64')}`;
/** A promise the test resolves when it likes. */
function gate() {
  let open!: (status: number) => void;
  const wait = new Promise<number>((done) => (open = done));
  return { wait, open };
}

describe('InHouseEvents: sending and delivering', () => {
  it('send makes no request and writes through the caller transaction', async () => {
    const h = harness();
    await h.endpoint();
    const add = vi.spyOn(h.store, 'addMessage');
    const tx: EventsTx = { query: async () => ({ rows: [], rowCount: 0 }) };
    const sent = await h.port.send({ type: 'collection.paid', institutionId: 'org_1', payload: {} }, 'send-tx', tx);
    expect(sent.attempts).toEqual([]);
    expect(h.requests).toEqual([]);
    expect(add.mock.calls[0]![1]).toBe(tx);
  });

  it('posts JSON with a 3 s deadline, keeps 1 KB of the answer and never reads it', async () => {
    const h = harness();
    await h.endpoint();
    await h.send('send-shape');
    await h.run();
    expect(h.requests[0]).toMatchObject({ deadlineMs: 3_000, maxBytes: 1_024, headers: { 'content-type': 'application/json' } });
    expect(h.text).not.toHaveBeenCalled();
  });

  it('a redirect answer is a failed attempt and nothing else is requested', async () => {
    const h = harness();
    await h.endpoint('moved');
    const { messageId } = await h.send('send-moved');
    await h.run();
    expect(h.requests).toHaveLength(1);
    expect(await h.port.listAttempts(messageId)).toMatchObject([{ status: 'failed', responseStatus: 302 }]);
  });

  it('two workers claiming at once deliver each message once', async () => {
    const h = harness();
    await h.endpoint();
    const ids = [(await h.send('send-a')).messageId, (await h.send('send-b')).messageId];
    await Promise.all([h.run(), h.run()]);
    expect(h.requests.map((r) => r.headers['webhook-id']).sort()).toEqual([...ids].sort());
  });

  it('an expired lease is retried with the same webhook-id, and the late worker does not overwrite the outcome', async () => {
    const h = harness();
    await h.endpoint();
    const { messageId } = await h.send('send-lease');
    const slow = gate();
    h.control.answer = async () => (h.requests.length === 1 ? slow.wait : 200);
    const late = h.run();
    await vi.waitFor(() => expect(h.requests).toHaveLength(1));
    expect(await h.run()).toEqual([]);
    h.clock.advance(LEASE_MS);
    expect(await h.run()).toMatchObject([{ status: 'succeeded' }]);
    slow.open(500);
    expect(await late).toEqual([]);
    expect(h.requests.map((r) => r.headers['webhook-id'])).toEqual([messageId, messageId]);
    expect(await h.port.listAttempts(messageId)).toMatchObject([{ status: 'succeeded', attemptNumber: 1 }]);
    h.clock.advance(100 * 3_600_000);
    expect(await h.run()).toEqual([]);
  });

  it('a late success does not overwrite the failure the next claim recorded, and the retry still runs', async () => {
    const h = harness();
    await h.endpoint();
    const { messageId } = await h.send('send-late');
    const slow = gate();
    h.control.answer = async () => (h.requests.length === 1 ? slow.wait : 500);
    const late = h.run();
    await vi.waitFor(() => expect(h.requests).toHaveLength(1));
    h.clock.advance(LEASE_MS);
    await h.run();
    slow.open(200);
    expect(await late).toEqual([]);
    expect(await h.port.listAttempts(messageId)).toMatchObject([{ status: 'failed' }]);
    h.clock.advance(5_000);
    expect(await h.run()).toHaveLength(1);
  });

  it('a replay repeated with its key makes no second request', async () => {
    const h = harness();
    const ep = await h.endpoint();
    const { messageId } = await h.send('send-replay');
    const first = await h.port.replay(messageId, ep.endpointId, 'replay-once');
    expect(await h.port.replay(messageId, ep.endpointId, 'replay-once')).toEqual(first);
    expect(h.requests).toHaveLength(1);
  });

  it('one endpoint that hangs and fails does not delay another', async () => {
    const h = harness();
    const bad = await h.endpoint('fail');
    const good = await h.endpoint('ok');
    const { messageId } = await h.send('send-two');
    const slow = gate();
    h.control.answer = async (r) => (r.url.endsWith('/fail') ? slow.wait : 200);
    const running = h.run();
    await vi.waitFor(async () => expect(await h.port.listAttempts(messageId)).toMatchObject([{ endpointId: good.endpointId, status: 'succeeded' }]));
    slow.open(500);
    await running;
    expect((await h.port.listAttempts(messageId)).at(-1)).toMatchObject({ endpointId: bad.endpointId, status: 'failed' });
  });

  it('posts at most ten at a time', async () => {
    const h = harness();
    await h.endpoint();
    for (let i = 0; i < 15; i += 1) await h.send(`send-many-${i}`);
    const slow = gate();
    h.control.answer = async () => slow.wait;
    const running = h.run();
    await vi.waitFor(() => expect(h.requests).toHaveLength(10));
    await new Promise((done) => setImmediate(done));
    expect(h.requests).toHaveLength(10);
    slow.open(200);
    expect(await running).toHaveLength(15);
  });

  it('an attempt that fails 72 hours after the first is the last', async () => {
    const h = harness();
    await h.endpoint('fail');
    const { messageId } = await h.send('send-old');
    await h.run();
    h.clock.advance(72 * 3_600_000);
    await h.run();
    expect((await h.port.listAttempts(messageId)).at(-1)).toMatchObject({ attemptNumber: 2, status: 'exhausted' });
    h.clock.advance(100 * 3_600_000);
    expect(await h.run()).toEqual([]);
  });

  it('a refused address is a failed attempt with no response status, and nothing connects', async () => {
    const connect = vi.fn(() => {
      throw new Error('must not connect');
    });
    const h = harness({ transport: pinnedHttps({ resolve: async () => ['10.0.0.1'], isPublic: isPublicAddress, connect }) });
    await h.endpoint();
    const { messageId } = await h.send('send-refused');
    await h.run();
    const [attempt] = await h.port.listAttempts(messageId);
    expect(attempt).toMatchObject({ status: 'failed', attemptNumber: 1 });
    expect(attempt).not.toHaveProperty('responseStatus');
    expect(connect).not.toHaveBeenCalled();
  });

  it('a delivery whose outcome cannot be written does not stop the others and is claimed again', async () => {
    const h = harness();
    await h.endpoint();
    await h.send('send-w1');
    await h.send('send-w2');
    vi.spyOn(h.store, 'recordDelivery').mockRejectedValueOnce(new Error('store down'));
    expect(await h.run()).toHaveLength(1);
    h.clock.advance(LEASE_MS);
    expect(await h.run()).toHaveLength(1);
    expect(h.requests).toHaveLength(3);
  });
});

describe('InHouseEvents: secrets', () => {
  it('carries both signatures for 24 h after a rotation and only the new one after', async () => {
    const h = harness();
    const ep = await h.endpoint();
    const next = await h.port.rotateSecret(ep.endpointId, 'rot-1');
    await h.send('send-in');
    await h.run();
    expect(h.requests[0]!.headers['webhook-signature']).toBe(`${signature(next.secret, h.requests[0]!)} ${signature(ep.secret, h.requests[0]!)}`);
    h.clock.advance(24 * 3_600_000);
    await h.send('send-out');
    await h.run();
    expect(h.requests[1]!.headers['webhook-signature']).toBe(signature(next.secret, h.requests[1]!));
  });

  it('a second rotation inside 24 h stops the older secret at once', async () => {
    const h = harness();
    const ep = await h.endpoint();
    const one = await h.port.rotateSecret(ep.endpointId, 'rot-1');
    const two = await h.port.rotateSecret(ep.endpointId, 'rot-2');
    await h.send('send-twice');
    await h.run();
    expect(h.requests[0]!.headers['webhook-signature']).toBe(`${signature(two.secret, h.requests[0]!)} ${signature(one.secret, h.requests[0]!)}`);
  });

  it('a key used in the last 24 h never rotates again, though another key rotated in between', async () => {
    const h = harness();
    const ep = await h.endpoint();
    const a = await h.port.rotateSecret(ep.endpointId, 'rot-a');
    h.clock.advance(3_600_000);
    const b = await h.port.rotateSecret(ep.endpointId, 'rot-b');
    h.clock.advance(22 * 3_600_000);
    expect(await h.port.rotateSecret(ep.endpointId, 'rot-a')).toMatchObject({ secret: b.secret, previousSecretValidUntil: b.previousSecretValidUntil, repeated: true });
    await h.send('send-aba');
    await h.run();
    expect(h.requests[0]!.headers['webhook-signature']).toBe(`${signature(b.secret, h.requests[0]!)} ${signature(a.secret, h.requests[0]!)}`);
    h.clock.advance(3_600_000);
    const later = await h.port.rotateSecret(ep.endpointId, 'rot-a');
    expect(later.secret).not.toBe(b.secret);
    expect(later.repeated).toBeUndefined();
  });

  it('keeps a bounded number of rotation keys, dropping the oldest', async () => {
    const h = harness();
    const ep = await h.endpoint();
    for (let i = 0; i <= ROTATION_KEYS_KEPT; i += 1) await h.port.rotateSecret(ep.endpointId, `rot-${i}`);
    expect((await h.port.rotateSecret(ep.endpointId, 'rot-1')).repeated).toBe(true);
    expect((await h.port.rotateSecret(ep.endpointId, 'rot-0')).repeated).toBeUndefined();
  });

  it('keeps the previous-secret expiry on the endpoint', async () => {
    const h = harness();
    const ep = await h.endpoint();
    await h.port.rotateSecret(ep.endpointId, 'rot-1');
    expect((await h.store.endpoint(ep.endpointId))!.previousSecretValidUntil).toBe('2026-11-02T10:00:00.000Z');
  });

  it('writes a 32-byte secret before the endpoint, and a repeat or a racing create answers the stored one', async () => {
    const h = harness();
    const order: string[] = [];
    const create = h.secrets.create.bind(h.secrets);
    const add = h.store.addEndpoint.bind(h.store);
    vi.spyOn(h.secrets, 'create').mockImplementation(async (id, s) => (order.push('secret'), create(id, s)));
    vi.spyOn(h.store, 'addEndpoint').mockImplementation(async (e) => (order.push('endpoint'), add(e)));
    const [a, b] = await Promise.all([h.endpoint(), h.endpoint()]);
    expect(order[0]).toBe('secret');
    expect(Buffer.from(a.secret.slice(6), 'base64')).toHaveLength(32);
    expect(b).toEqual(a);
    expect((await h.endpoint()).secret).toBe(a.secret);
    expect(a.endpointId).toMatch(/^whe_[0-9a-f]{32}$/);
  });

  it('a delete while a delivery is under way: no attempt after it, and the secret is gone', async () => {
    const h = harness();
    const ep = await h.endpoint('fail');
    const { messageId } = await h.send('send-del');
    const slow = gate();
    h.control.answer = async () => slow.wait;
    const running = h.run();
    await vi.waitFor(() => expect(h.requests).toHaveLength(1));
    await h.port.deleteEndpoint(ep.endpointId, 'del-1');
    slow.open(500);
    await running;
    h.clock.advance(100 * 3_600_000);
    expect(await h.store.claimDue(10, h.clock.now(), LEASE_MS)).toEqual([]);
    expect(await h.run()).toEqual([]);
    expect(h.requests).toHaveLength(1);
    expect(await h.secrets.get(ep.endpointId)).toBeUndefined();
    expect(await h.port.listAttempts(messageId)).toHaveLength(1);
    await expect(h.endpoint('fail')).rejects.toMatchObject({ code: 'UNKNOWN_ENDPOINT' });
    expect(await h.secrets.get(ep.endpointId)).toBeUndefined();
  });

  it('a delete between the claim and the request: no request, no attempt, no error', async () => {
    const h = harness();
    const ep = await h.endpoint();
    const { messageId } = await h.send('send-mid');
    const get = h.secrets.get.bind(h.secrets);
    vi.spyOn(h.secrets, 'get').mockImplementationOnce(async (id) => {
      await h.port.deleteEndpoint(ep.endpointId, 'del-mid');
      return get(id);
    });
    expect(await h.run()).toEqual([]);
    expect(h.requests).toEqual([]);
    expect(await h.port.listAttempts(messageId)).toEqual([]);
  });

  it('a rotation or a replay that meets a delete answers UNKNOWN_ENDPOINT and writes no secret', async () => {
    const h = harness();
    const ep = await h.endpoint();
    const { messageId } = await h.send('send-race');
    const rotate = h.secrets.rotate.bind(h.secrets);
    vi.spyOn(h.secrets, 'rotate').mockImplementationOnce(async (id, next) => {
      await h.port.deleteEndpoint(id, 'del-race');
      return rotate(id, next);
    });
    await expect(h.port.rotateSecret(ep.endpointId, 'rot-race')).rejects.toMatchObject({ code: 'UNKNOWN_ENDPOINT' });
    await expect(h.port.replay(messageId, ep.endpointId, 'replay-race')).rejects.toMatchObject({ code: 'UNKNOWN_ENDPOINT' });
    expect(await h.secrets.get(ep.endpointId)).toBeUndefined();
  });

  it('a repeated delete removes a secret that an outage left behind', async () => {
    const h = harness();
    const ep = await h.endpoint();
    vi.spyOn(h.secrets, 'remove').mockRejectedValueOnce(new Error('down'));
    await expect(h.port.deleteEndpoint(ep.endpointId, 'del-1')).rejects.toThrow();
    await h.port.deleteEndpoint(ep.endpointId, 'del-1');
    expect(await h.secrets.get(ep.endpointId)).toBeUndefined();
  });

  it('no secret, body or receiver text reaches an attempt or a log', async () => {
    const logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m));
    const h = harness();
    const ep = await h.endpoint('fail');
    const { messageId } = await h.send('send-quiet');
    h.control.answer = async (r) => {
      throw new Error(`${ep.secret} ${r.body} receiver-text-marker`);
    };
    await h.run();
    vi.spyOn(h.secrets, 'get').mockRejectedValueOnce(new Error(ep.secret));
    h.clock.advance(5_000);
    await h.run();
    const kept = JSON.stringify(await h.port.listAttempts(messageId));
    for (const marker of [ep.secret, 'body-marker', 'receiver-text-marker']) expect(kept).not.toContain(marker);
    expect(await h.port.listAttempts(messageId)).toHaveLength(2);
    expect(h.requests).toHaveLength(1);
    for (const spy of logs) {
      expect(spy).not.toHaveBeenCalled();
      spy.mockRestore();
    }
  });
});
