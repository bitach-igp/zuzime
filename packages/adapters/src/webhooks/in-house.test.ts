import { createHmac } from 'node:crypto';
import { isPublicAddress } from '@zuz/domain';
import { fixedClock, type AdvanceableClock, type EventsTx } from '@zuz/ports';
import { eventsContract } from '@zuz/ports/contracts';
import { RETRY_SCHEDULE_MS, type DeliveryAttempt } from '@zuz/ports';
import { describe, expect, it, vi } from 'vitest';
import { pinnedHttps } from '../https/pinned.ts';
import { InHouseEvents, LEASE_MS, MAX_BATCH, type WebhookTransport } from './in-house.ts';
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
function harness(o: { transport?: WebhookTransport } = {}) {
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
  const store = new MemoryWebhookStore();
  const secrets = new MemoryWebhookSecrets();
  const recorded: DeliveryAttempt[] = [];
  const record = store.recordDelivery.bind(store);
  store.recordDelivery = async (claim, attempt) => {
    const kept = await record(claim, attempt);
    if (kept) recorded.push(kept);
    return kept;
  };
  const port = new InHouseEvents({ store, secrets, transport: o.transport ?? receiver, clock });
  const run = (limit = 100) => port.deliverDue(limit, clock.now());
  const endpoint = (path = 'ok', key = `ep-${path}`) => port.createEndpoint({ institutionId: 'org_1', url: `https://hooks.example/${path}`, eventTypes: ['collection.paid'] }, key);
  const send = (key: string) => port.send({ type: 'collection.paid', institutionId: 'org_1', payload: { collectionItemId: 'body-marker' } }, key);
  const claim = () => store.claimDue(100, clock.now(), { leaseMs: LEASE_MS, retryAfterMs: RETRY_SCHEDULE_MS, giveUpAfterMs: 72 * 3_600_000 });
  return { clock, requests, control, text, store, secrets, recorded, port, run, endpoint, send, claim };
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
      const before = h.recorded.length;
      await h.run();
      return h.recorded.slice(before);
    },
  },
);

const signature = (secret: string, r: Received) => `v1,${createHmac('sha256', Buffer.from(secret.slice(6), 'base64')).update(`${r.headers['webhook-id']}.${r.headers['webhook-timestamp']}.${r.body}`).digest('base64')}`;
const NOTHING = { succeeded: 0, failed: 0, exhausted: 0, unrecorded: 0, deferred: 0 };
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
    expect(await h.run()).toEqual(NOTHING);
    h.clock.advance(LEASE_MS + RETRY_SCHEDULE_MS[0]!);
    expect(await h.run()).toEqual({ ...NOTHING, succeeded: 1 });
    slow.open(500);
    expect(await late).toEqual({ ...NOTHING, unrecorded: 1 });
    expect(h.requests.map((r) => r.headers['webhook-id'])).toEqual([messageId, messageId]);
    expect(await h.port.listAttempts(messageId)).toMatchObject([{ status: 'pending', attemptNumber: 1 }, { status: 'succeeded', attemptNumber: 2 }]);
    h.clock.advance(100 * 3_600_000);
    expect(await h.run()).toEqual(NOTHING);
  });

  it('a late success does not overwrite the failure the next claim recorded, and the retry still runs', async () => {
    const h = harness();
    await h.endpoint();
    const { messageId } = await h.send('send-late');
    const slow = gate();
    h.control.answer = async () => (h.requests.length === 1 ? slow.wait : 500);
    const late = h.run();
    await vi.waitFor(() => expect(h.requests).toHaveLength(1));
    h.clock.advance(LEASE_MS + RETRY_SCHEDULE_MS[0]!);
    await h.run();
    slow.open(200);
    expect(await late).toEqual({ ...NOTHING, unrecorded: 1 });
    expect(await h.port.listAttempts(messageId)).toMatchObject([{ status: 'pending' }, { status: 'failed' }]);
    h.clock.advance(RETRY_SCHEDULE_MS[1]!);
    expect(await h.run()).toEqual({ ...NOTHING, failed: 1 });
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
    const of = async (endpointId: string) => (await h.port.listAttempts(messageId)).filter((a) => a.endpointId === endpointId);
    await vi.waitFor(async () => expect(await of(good.endpointId)).toMatchObject([{ status: 'succeeded' }]));
    slow.open(500);
    await running;
    expect(await of(bad.endpointId)).toMatchObject([{ status: 'failed' }]);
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
    expect(await running).toEqual({ ...NOTHING, succeeded: 15 });
  });

  it('an attempt that fails 72 hours after the first is the last', async () => {
    const h = harness();
    await h.endpoint('fail');
    const { messageId } = await h.send('send-old');
    await h.run();
    h.clock.advance(72 * 3_600_000);
    expect(await h.run()).toEqual({ ...NOTHING, exhausted: 1 });
    expect((await h.port.listAttempts(messageId)).at(-1)).toMatchObject({ attemptNumber: 2, status: 'exhausted' });
    h.clock.advance(100 * 3_600_000);
    expect(await h.run()).toEqual(NOTHING);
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

  it('claims no more than a lease covers', async () => {
    const h = harness();
    await h.endpoint();
    for (let i = 0; i <= MAX_BATCH; i += 1) await h.send(`send-batch-${i}`);
    expect(await h.run(1_000)).toEqual({ ...NOTHING, succeeded: MAX_BATCH });
    expect((MAX_BATCH / 10) * 3_000).toBeLessThan(LEASE_MS / 2);
  });

  it('200 due for one endpoint do not keep the one of another out of the first batch (T-2167)', async () => {
    const h = harness();
    await h.endpoint();
    await h.port.createEndpoint({ institutionId: 'org_2', url: 'https://hooks.example/other', eventTypes: ['collection.paid'] }, 'ep-other');
    for (let i = 0; i < 200; i += 1) await h.send(`send-busy-${i}`);
    h.clock.advance(1_000);
    await h.port.send({ type: 'collection.paid', institutionId: 'org_2', payload: {} }, 'send-other');
    expect(await h.run(20)).toEqual({ ...NOTHING, succeeded: 20 });
    expect(h.requests.filter((r) => r.url.endsWith('/other'))).toHaveLength(1);
  });

  it('one endpoint alone fills a batch (T-2167)', async () => {
    const h = harness();
    await h.endpoint();
    for (let i = 0; i < 25; i += 1) await h.send(`send-alone-${i}`);
    expect(await h.run(20)).toEqual({ ...NOTHING, succeeded: 20 });
  });

  it('posts at most seven times when no outcome can ever be written', async () => {
    const h = harness();
    await h.endpoint();
    await h.send('send-unwritable');
    vi.spyOn(h.store, 'recordDelivery').mockRejectedValue(new Error('store down'));
    for (const wait of [...RETRY_SCHEDULE_MS, 24 * 3_600_000, 24 * 3_600_000]) {
      await h.run();
      h.clock.advance(LEASE_MS + wait);
    }
    expect(h.requests).toHaveLength(7);
    expect(await h.run()).toEqual(NOTHING);
  });

  it('posts once more after 72 hours of unwritten outcomes and then stops', async () => {
    const h = harness();
    await h.endpoint();
    await h.send('send-unwritable-old');
    vi.spyOn(h.store, 'recordDelivery').mockRejectedValue(new Error('store down'));
    for (let i = 0; i < 4; i += 1) {
      await h.run();
      h.clock.advance(72 * 3_600_000);
    }
    expect(h.requests).toHaveLength(2);
  });

  it('a claim whose worker stopped counts as a failed attempt and follows the ladder', async () => {
    const h = harness();
    await h.endpoint();
    const { messageId } = await h.send('send-stopped');
    const claim = () => h.store.claimDue(10, h.clock.now(), { leaseMs: LEASE_MS, retryAfterMs: RETRY_SCHEDULE_MS, giveUpAfterMs: 72 * 3_600_000 });
    expect(await claim()).toMatchObject([{ position: 1 }]);
    h.clock.advance(LEASE_MS + RETRY_SCHEDULE_MS[0]! - 1);
    expect(await h.run()).toEqual(NOTHING);
    h.clock.advance(1);
    expect(await h.run()).toEqual({ ...NOTHING, succeeded: 1 });
    expect(await h.port.listAttempts(messageId)).toMatchObject([{ attemptNumber: 1, status: 'pending' }, { attemptNumber: 2, status: 'succeeded' }]);
  });

  it('claim, replay, claim: one list of numbers, and the second claim is still accepted', async () => {
    const h = harness();
    const ep = await h.endpoint();
    const { messageId } = await h.send('send-numbered');
    expect(await h.store.claimDue(10, h.clock.now(), { leaseMs: LEASE_MS, retryAfterMs: RETRY_SCHEDULE_MS, giveUpAfterMs: 72 * 3_600_000 })).toMatchObject([{ position: 1 }]);
    expect((await h.port.replay(messageId, ep.endpointId, 'replay-numbered')).attemptNumber).toBe(2);
    h.clock.advance(LEASE_MS + RETRY_SCHEDULE_MS[0]!);
    expect(await h.run()).toEqual({ ...NOTHING, succeeded: 1 });
    expect((await h.port.listAttempts(messageId)).map((a) => [a.attemptNumber, a.status])).toEqual([[1, 'pending'], [2, 'succeeded'], [3, 'succeeded']]);
  });

  it('a replay made while a claim is in flight does not stop its outcome', async () => {
    const h = harness();
    const ep = await h.endpoint();
    const { messageId } = await h.send('send-flight');
    const slow = gate();
    h.control.answer = async () => (h.requests.length === 1 ? slow.wait : 200);
    const running = h.run();
    await vi.waitFor(() => expect(h.requests).toHaveLength(1));
    expect((await h.port.replay(messageId, ep.endpointId, 'replay-flight')).attemptNumber).toBe(2);
    slow.open(500);
    expect(await running).toEqual({ ...NOTHING, failed: 1 });
    expect((await h.port.listAttempts(messageId)).map((a) => [a.attemptNumber, a.status])).toEqual([[1, 'failed'], [2, 'succeeded']]);
  });

  it('an unrecorded seventh attempt is listed with no outcome and no time to come', async () => {
    const h = harness();
    await h.endpoint('fail');
    const { messageId } = await h.send('send-seventh');
    for (const wait of RETRY_SCHEDULE_MS) {
      await h.run();
      h.clock.advance(wait);
    }
    vi.spyOn(h.store, 'recordDelivery').mockRejectedValue(new Error('store down'));
    expect(await h.run()).toEqual({ ...NOTHING, unrecorded: 1 });
    const listed = await h.port.listAttempts(messageId);
    expect(listed).toHaveLength(7);
    expect(listed.at(-1)).toMatchObject({ attemptNumber: 7, status: 'pending' });
    expect(listed.at(-1)).not.toHaveProperty('nextRetryAt');
    expect(listed.at(-1)).not.toHaveProperty('responseStatus');
  });

  it('an attempt keeps its id from the claim to its outcome', async () => {
    const h = harness();
    const ep = await h.endpoint();
    const { messageId } = await h.send('send-same-id');
    const [claim] = await h.store.claimDue(1, h.clock.now(), { leaseMs: LEASE_MS, retryAfterMs: RETRY_SCHEDULE_MS, giveUpAfterMs: 72 * 3_600_000 });
    const [listed] = await h.port.listAttempts(messageId);
    const kept = await h.store.recordDelivery(claim!, { attemptId: 'att_other', messageId, endpointId: ep.endpointId, status: 'succeeded', at: h.clock.now().toISOString() });
    expect(kept).toMatchObject({ attemptId: listed!.attemptId, status: 'succeeded' });
  });

  it('counts what succeeded, what failed and what was not recorded', async () => {
    const h = harness();
    await h.endpoint('ok');
    await h.endpoint('fail');
    await h.send('send-c1');
    await h.send('send-c2');
    const record = h.store.recordDelivery.bind(h.store);
    let refused = false;
    vi.spyOn(h.store, 'recordDelivery').mockImplementation(async (claim, attempt) => {
      if (refused || attempt.status !== 'succeeded') return record(claim, attempt);
      refused = true;
      throw new Error('store down');
    });
    expect(await h.run()).toEqual({ succeeded: 1, failed: 2, exhausted: 0, unrecorded: 1, deferred: 0 });
  });

  it('a delivery whose outcome cannot be written does not stop the others and is claimed again', async () => {
    const h = harness();
    await h.endpoint();
    await h.send('send-w1');
    await h.send('send-w2');
    vi.spyOn(h.store, 'recordDelivery').mockRejectedValueOnce(new Error('store down'));
    expect(await h.run()).toEqual({ ...NOTHING, succeeded: 1, unrecorded: 1 });
    h.clock.advance(LEASE_MS + RETRY_SCHEDULE_MS[0]!);
    expect(await h.run()).toEqual({ ...NOTHING, succeeded: 1 });
    expect(h.requests).toHaveLength(3);
  });
});

describe('InHouseEvents: a signing secret that cannot be read (T-1992)', () => {
  /** One due delivery whose endpoint's secret cannot be read until `answer`. */
  async function outage(path = 'ok', key = 'send-outage') {
    const h = harness();
    const ep = await h.endpoint(path);
    const { messageId } = await h.send(key);
    const get = vi.spyOn(h.secrets, 'get').mockRejectedValue(new Error('no answer'));
    return { ...h, ep, messageId, get, answer: () => get.mockRestore(), statuses: async () => (await h.port.listAttempts(messageId)).map((a) => a.status) };
  }

  it('an unreadable secret costs no place and no give-up time', async () => {
    const h = await outage();
    expect(await h.run()).toEqual({ ...NOTHING, deferred: 1 });
    expect([h.requests, await h.statuses()]).toEqual([[], []]);
    h.clock.advance(LEASE_MS - 1);
    expect(await h.run()).toEqual(NOTHING);
    h.clock.advance(1);
    expect(await h.claim()).toMatchObject([{ position: 1, giveUpAt: new Date(h.clock.now().getTime() + 72 * 3_600_000).toISOString() }]);
  });

  it('a hand-back of a later place keeps the give-up time', async () => {
    const h = await outage();
    h.answer();
    const [first] = await h.claim();
    vi.spyOn(h.secrets, 'get').mockRejectedValueOnce(new Error('no answer'));
    h.clock.advance(LEASE_MS + RETRY_SCHEDULE_MS[0]!);
    expect(await h.run()).toEqual({ ...NOTHING, deferred: 1 });
    h.clock.advance(LEASE_MS);
    expect(await h.claim()).toMatchObject([{ position: 2, giveUpAt: first!.giveUpAt }]);
  });

  it('a delivery in its last place is posted once the store answers', async () => {
    const h = await outage('fail');
    h.answer();
    for (const wait of RETRY_SCHEDULE_MS) {
      expect(await h.run()).toEqual({ ...NOTHING, failed: 1 });
      h.clock.advance(wait);
    }
    vi.spyOn(h.secrets, 'get').mockRejectedValueOnce(new Error('no answer'));
    h.clock.advance(30 * 3_600_000);
    expect(await h.run()).toEqual({ ...NOTHING, deferred: 1 });
    // Its give-up time passes meanwhile.
    h.clock.advance(10 * 3_600_000);
    expect(await h.run()).toEqual({ ...NOTHING, exhausted: 1 });
    expect(h.requests).toHaveLength(7);
    expect(await h.statuses()).toEqual([...RETRY_SCHEDULE_MS.map(() => 'failed'), 'exhausted']);
    h.clock.advance(100 * 3_600_000);
    expect(await h.run()).toEqual(NOTHING);
  });

  it('seven outages then an answer: one request, one success', async () => {
    const h = await outage();
    for (const minutes of [1, 5, 30, 120, 120, 120, 120]) {
      expect(await h.run()).toEqual({ ...NOTHING, deferred: 1 });
      h.clock.advance(minutes * 60_000);
    }
    h.answer();
    expect(await h.run()).toEqual({ ...NOTHING, succeeded: 1 });
    expect(h.requests).toHaveLength(1);
    // A number given to a claim that was handed back is not given again.
    expect(await h.port.listAttempts(h.messageId)).toMatchObject([{ status: 'succeeded', attemptNumber: 8 }]);
    h.clock.advance(100 * 3_600_000);
    expect(await h.run()).toEqual(NOTHING);
  });

  const MINUTE = 60_000;
  /** Runs `ms` later, after checking that nothing is due a millisecond before. */
  const runAt = async (h: Awaited<ReturnType<typeof outage>>, ms: number) => {
    h.clock.advance(ms - 1);
    expect(await h.run()).toEqual(NOTHING);
    h.clock.advance(1);
    return h.run();
  };

  it('is tried after 1, 5, 30 and then every 120 minutes, and ends once, 72 hours after its message (T-2167)', async () => {
    const h = await outage();
    expect(await h.run()).toEqual({ ...NOTHING, deferred: 1 });
    // The last wait is cut at the end of the 72 hours.
    const waits = [1, 5, 30, ...Array<number>(35).fill(120), 84];
    expect(waits.reduce((a, b) => a + b)).toBe(72 * 60);
    for (const [i, minutes] of waits.entries()) expect(await runAt(h, minutes * MINUTE)).toEqual({ ...NOTHING, [i === waits.length - 1 ? 'exhausted' : 'deferred']: 1 });
    expect(h.get).toHaveBeenCalledTimes(waits.length + 1);
    const listed = await h.port.listAttempts(h.messageId);
    expect(listed).toMatchObject([{ status: 'exhausted', attemptNumber: waits.length + 1 }]);
    expect(listed[0]).not.toHaveProperty('responseStatus');
    expect(listed[0]).not.toHaveProperty('nextRetryAt');
    h.clock.advance(100 * 3_600_000);
    expect(await h.run()).toEqual(NOTHING);
    expect(h.requests).toEqual([]);
    h.answer();
    expect(await h.port.replay(h.messageId, h.ep.endpointId, 'replay-ended')).toMatchObject({ status: 'succeeded' });
    expect(h.requests).toHaveLength(1);
  });

  it('readable after an hour: one request, from the first place on the ladder (T-2167)', async () => {
    const h = await outage('fail');
    expect(await h.run()).toEqual({ ...NOTHING, deferred: 1 });
    for (const minutes of [1, 5, 30]) expect(await runAt(h, minutes * MINUTE)).toEqual({ ...NOTHING, deferred: 1 });
    h.clock.advance(24 * MINUTE);
    h.answer();
    // An hour in: the next try is 120 minutes after the last.
    expect(await runAt(h, 96 * MINUTE)).toEqual({ ...NOTHING, failed: 1 });
    expect(h.requests).toHaveLength(1);
    const [attempt] = await h.port.listAttempts(h.messageId);
    expect(Date.parse(attempt!.nextRetryAt!) - Date.parse(attempt!.at)).toBe(RETRY_SCHEDULE_MS[0]);
  });

  it('the 72 hours run from the message, also for a delivery first claimed later or already sent (T-2167)', async () => {
    for (const sentOnce of [false, true]) {
      const h = await outage('fail');
      h.clock.advance(10 * 3_600_000);
      if (sentOnce) {
        h.get.mockResolvedValueOnce({ current: `whsec_${'A'.repeat(43)}=` });
        expect(await h.run()).toEqual({ ...NOTHING, failed: 1 });
      }
      h.clock.advance(62 * 3_600_000 - 30_000);
      expect(await h.run()).toEqual({ ...NOTHING, deferred: 1 });
      expect(await runAt(h, 30_000)).toEqual({ ...NOTHING, exhausted: 1 });
      expect(await h.statuses()).toEqual(sentOnce ? ['failed', 'exhausted'] : ['exhausted']);
      expect(h.requests).toHaveLength(sentOnce ? 1 : 0);
    }
  });

  it('the waits start over after a claim that read the secret (T-2167)', async () => {
    const h = await outage('fail');
    expect(await h.run()).toEqual({ ...NOTHING, deferred: 1 });
    expect(await runAt(h, MINUTE)).toEqual({ ...NOTHING, deferred: 1 });
    h.get.mockResolvedValueOnce({ current: `whsec_${'A'.repeat(43)}=` });
    expect(await runAt(h, 5 * MINUTE)).toEqual({ ...NOTHING, failed: 1 });
    expect(await runAt(h, RETRY_SCHEDULE_MS[0]!)).toEqual({ ...NOTHING, deferred: 1 });
    expect(await runAt(h, MINUTE)).toEqual({ ...NOTHING, deferred: 1 });
  });

  it('a missing secret is a failed attempt', async () => {
    const h = await outage();
    h.get.mockResolvedValue(undefined);
    expect(await h.run()).toEqual({ ...NOTHING, failed: 1 });
    expect([h.requests, await h.statuses()]).toEqual([[], ['failed']]);
    h.clock.advance(RETRY_SCHEDULE_MS[0]!);
    expect(await h.claim()).toMatchObject([{ position: 2 }]);
  });

  it('one failed read serves the batch', async () => {
    const h = await outage();
    h.get.mockImplementation(async (id) => (id === h.ep.endpointId ? Promise.reject(new Error('no answer')) : { current: `whsec_${'A'.repeat(43)}=` }));
    await h.endpoint('two');
    for (let i = 0; i < 14; i += 1) await h.send(`send-more-${i}`);
    expect(await h.run()).toEqual({ ...NOTHING, succeeded: 14, deferred: 15 });
    expect(h.get.mock.calls.filter(([id]) => id === h.ep.endpointId)).toHaveLength(1);
    h.clock.advance(LEASE_MS);
    h.answer();
    expect(await h.run()).toEqual({ ...NOTHING, succeeded: 15 });
  });

  it('a replay answers 503, records nothing, and the same key works later', async () => {
    const h = await outage();
    await expect(h.port.replay(h.messageId, h.ep.endpointId, 'replay-outage')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE', message: 'The webhook secret store is unavailable' });
    expect([h.requests, await h.statuses()]).toEqual([[], []]);
    h.answer();
    expect(await h.port.replay(h.messageId, h.ep.endpointId, 'replay-outage')).toMatchObject({ status: 'succeeded', attemptNumber: 1 });
    expect(h.requests).toHaveLength(1);
  });

  it('an endpoint deleted meanwhile is not brought back', async () => {
    const h = await outage();
    const giveBack = vi.spyOn(h.store, 'giveBack');
    h.get.mockImplementationOnce(async (id) => {
      await h.port.deleteEndpoint(id, 'del-outage');
      throw new Error('no answer');
    });
    expect(await h.run()).toEqual(NOTHING);
    expect(giveBack).not.toHaveBeenCalled();
    const next = await outage('two', 'send-outage-2');
    const [claim] = await next.claim();
    await next.port.deleteEndpoint(next.ep.endpointId, 'del-outage');
    expect(await next.store.giveBack(claim!, next.clock.now())).toBe(false);
    expect(await next.statuses()).toEqual(['pending']);
  });

  it('a claim that is no longer the latest cannot be handed back', async () => {
    const h = await outage();
    const [first] = await h.claim();
    h.clock.advance(LEASE_MS + RETRY_SCHEDULE_MS[0]!);
    const [second] = await h.claim();
    expect(await h.store.giveBack(first!, h.clock.now())).toBe(false);
    expect(await h.store.giveBack(second!, h.clock.now())).toBe(true);
    expect(await h.store.giveBack(second!, h.clock.now())).toBe(false);
    const [third] = await h.claim();
    expect([second!.position, third!.position]).toEqual([2, 2]);
    // The place is the same, the claim is not: only the latest one writes.
    const outcome = { attemptId: 'att_other', messageId: h.messageId, endpointId: h.ep.endpointId, status: 'succeeded' as const, at: h.clock.now().toISOString() };
    expect(await h.store.giveBack(second!, h.clock.now())).toBe(false);
    expect(await h.store.recordDelivery(second!, outcome)).toBeUndefined();
    expect(await h.store.recordDelivery(third!, outcome)).toMatchObject({ attemptId: third!.attemptId, attemptNumber: 3, status: 'succeeded' });
    expect(await h.store.giveBack(third!, h.clock.now())).toBe(false);
    expect(await h.statuses()).toEqual(['pending', 'succeeded']);
  });

  it('a hand-back that cannot be written leaves the claim its place', async () => {
    const h = await outage();
    vi.spyOn(h.store, 'giveBack').mockRejectedValueOnce(new Error('store down'));
    expect(await h.run()).toEqual({ ...NOTHING, unrecorded: 1 });
    h.clock.advance(LEASE_MS + RETRY_SCHEDULE_MS[0]!);
    expect(await h.claim()).toMatchObject([{ position: 2 }]);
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
    expect(await h.port.rotateSecret(ep.endpointId, 'rot-a')).toMatchObject({ secret: b.secret, previousSecretValidUntil: b.previousSecretValidUntil, rotatedAt: b.rotatedAt });
    await h.send('send-aba');
    await h.run();
    expect(h.requests[0]!.headers['webhook-signature']).toBe(`${signature(b.secret, h.requests[0]!)} ${signature(a.secret, h.requests[0]!)}`);
    h.clock.advance(3_600_000);
    const later = await h.port.rotateSecret(ep.endpointId, 'rot-a');
    expect(later.secret).not.toBe(b.secret);
    expect(later.rotatedAt).toBe(h.clock.now().toISOString());
  });

  it('keeps a bounded number of rotation keys, dropping the oldest', async () => {
    const h = harness();
    const ep = await h.endpoint();
    let latest = '';
    for (let i = 0; i <= ROTATION_KEYS_KEPT; i += 1) latest = (await h.port.rotateSecret(ep.endpointId, `rot-${i}`)).secret;
    expect((await h.port.rotateSecret(ep.endpointId, 'rot-1')).secret).toBe(latest);
    expect((await h.port.rotateSecret(ep.endpointId, 'rot-0')).secret).not.toBe(latest);
  });

  it('a new secret does not follow from the idempotency key', async () => {
    const one = await harness().endpoint('ok', 'same-key');
    const two = await harness().endpoint('ok', 'same-key');
    expect(two.endpointId).toBe(one.endpointId);
    expect(two.secret).not.toBe(one.secret);
  });

  it('a delete that completes while a repeated create is writing leaves no secret and no endpoint', async () => {
    const h = harness();
    const ep = await h.endpoint();
    const create = h.secrets.create.bind(h.secrets);
    vi.spyOn(h.secrets, 'create').mockImplementationOnce(async (id, secret) => {
      await h.port.deleteEndpoint(id, 'del-create');
      return create(id, secret);
    });
    await expect(h.endpoint()).rejects.toMatchObject({ code: 'UNKNOWN_ENDPOINT' });
    expect(await h.secrets.get(ep.endpointId)).toBeUndefined();
  });

  it('two replays at once with one key make one request', async () => {
    const h = harness();
    const ep = await h.endpoint();
    const { messageId } = await h.send('send-replay-two');
    const [one, two] = await Promise.all([h.port.replay(messageId, ep.endpointId, 'replay-two'), h.port.replay(messageId, ep.endpointId, 'replay-two')]);
    expect(two).toEqual(one);
    expect(h.requests).toHaveLength(1);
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
    expect(await h.store.claimDue(10, h.clock.now(), { leaseMs: LEASE_MS, retryAfterMs: RETRY_SCHEDULE_MS, giveUpAfterMs: 72 * 3_600_000 })).toEqual([]);
    expect(await h.run()).toEqual(NOTHING);
    expect(h.requests).toHaveLength(1);
    expect(await h.secrets.get(ep.endpointId)).toBeUndefined();
    expect(await h.port.listAttempts(messageId)).toHaveLength(1);
    const create = vi.spyOn(h.secrets, 'create');
    await expect(h.endpoint('fail')).rejects.toMatchObject({ code: 'UNKNOWN_ENDPOINT' });
    expect(create).not.toHaveBeenCalled();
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
    expect(await h.run()).toEqual(NOTHING);
    expect(h.requests).toEqual([]);
    expect(await h.port.listAttempts(messageId)).toMatchObject([{ status: 'pending' }]);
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
    vi.spyOn(h.secrets, 'get').mockRejectedValueOnce(new Error(ep.secret));
    const refused: unknown = await h.port.replay(messageId, ep.endpointId, 'replay-quiet').catch((e: unknown) => e);
    const kept = `${JSON.stringify(await h.port.listAttempts(messageId))} ${String(refused)} ${JSON.stringify(refused)}`;
    for (const marker of [ep.secret, 'body-marker', 'receiver-text-marker']) expect(kept).not.toContain(marker);
    expect((await h.port.listAttempts(messageId)).map((x) => x.status)).toEqual(['failed']);
    expect(h.requests).toHaveLength(1);
    for (const spy of logs) {
      expect(spy).not.toHaveBeenCalled();
      spy.mockRestore();
    }
  });
});
