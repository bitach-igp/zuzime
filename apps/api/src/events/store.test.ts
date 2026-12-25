// T-1823 (REQ-NOT-002): the in-house events adapter on its Postgres store, over PGlite with the real migrations.
import { randomUUID } from 'node:crypto';
import { InHouseEvents, LEASE_MS, MemoryWebhookSecrets, MemoryWebhookStore, type WebhookStore, type WebhookTransport } from '@zuz/adapters';
import { fixedClock, RETRY_SCHEDULE_MS, type AdvanceableClock, type DeliveryAttempt } from '@zuz/ports';
import { eventsContract } from '@zuz/ports/contracts';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { enqueue, OutboxPublisher } from '../transfers/outbox.ts';
import { PostgresWebhookStore } from './store.ts';

const TABLES = ['endpoint', 'message', 'delivery', 'attempt'].map((t) => `notify.webhook_${t}`);
const ladder = { leaseMs: LEASE_MS, retryAfterMs: RETRY_SCHEDULE_MS, giveUpAfterMs: 72 * 3_600_000 };

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
}, 60_000);
afterAll(() => db.close());
beforeEach(async () => {
  await db.query(`truncate ${TABLES.join(', ')}`);
  await db.query('delete from ops.outbox');
});

function harness() {
  const clock = fixedClock('2026-11-01T10:00:00Z') as AdvanceableClock;
  const requests: { headers: Record<string, string>; body: string }[] = [];
  const transport: WebhookTransport = async (url, init) => {
    requests.push({ headers: init.headers!, body: String(init.body) });
    return { status: url.includes('/fail') ? 500 : 200, headers: { get: () => null }, truncated: false, text: async () => '' };
  };
  const store = new PostgresWebhookStore(db);
  const recorded: DeliveryAttempt[] = [];
  const record = store.recordDelivery.bind(store);
  store.recordDelivery = async (claim, attempt) => {
    const kept = await record(claim, attempt);
    if (kept) recorded.push(kept);
    return kept;
  };
  const secrets = new MemoryWebhookSecrets();
  const port = new InHouseEvents({ store, secrets, transport, clock });
  const run = () => port.deliverDue(100, clock.now());
  const endpoint = (path = 'ok', institutionId = 'org_1') => port.createEndpoint({ institutionId, url: `https://hooks.example/${path}`, eventTypes: ['collection.paid'] }, `ep-${institutionId}-${path}`);
  const send = (key: string, institutionId = 'org_1') => port.send({ type: 'collection.paid', institutionId, payload: { collectionItemId: 'ci_1' } }, key);
  const claim = (limit = 10) => store.claimDue(limit, clock.now(), ladder);
  const listed = async (messageId: string) => (await port.listAttempts(messageId)).map((a) => [a.attemptNumber, a.status]);
  return { clock, requests, store, secrets, recorded, port, run, endpoint, send, claim, listed };
}
const count = async (table: string) => (await db.query<{ n: number }>(`select count(*)::int as n from ${table}`)).rows[0]!.n;

const contracted = new WeakMap<object, ReturnType<typeof harness>>();
eventsContract(
  'in-house on Postgres',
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

describe.each<[string, () => WebhookStore]>([
  ['in memory', () => new MemoryWebhookStore()],
  ['in Postgres', () => new PostgresWebhookStore(db)],
])('a webhook store %s (T-1826)', (_name, make) => {
  const at = '2026-11-01T10:00:00.000Z';
  const now = new Date(at);
  const endpoint = (endpointId: string) => ({ endpointId, institutionId: 'org_1', url: 'https://a.example', eventTypes: ['collection.paid' as const], active: true });
  const message = (messageId: string, createdAt = at) => ({ messageId, key: `key-${messageId}`, institutionId: 'org_1', type: 'collection.paid' as const, body: '{}', createdAt });

  it('claims the longest due first, then by message and by endpoint', async () => {
    const store = make();
    for (const id of ['whe_b', 'whe_a']) await store.addEndpoint(endpoint(id));
    for (const id of ['msg_c', 'msg_b']) await store.addMessage(message(id));
    await store.addMessage(message('msg_d', '2026-11-01T09:59:59.000Z'));
    const order: string[] = [];
    for (const limit of [3, 10]) order.push(...(await store.claimDue(limit, now, ladder)).map((c) => `${c.messageId} ${c.endpointId}`));
    expect(order).toEqual(['msg_d whe_a', 'msg_d whe_b', 'msg_b whe_a', 'msg_b whe_b', 'msg_c whe_a', 'msg_c whe_b']);
  });

  /** `n` messages for one endpoint of its own institution, one second apart from `from`, stored newest first. */
  const queue = async (store: WebhookStore, name: string, n: number, from: number) => {
    await store.addEndpoint({ ...endpoint(`whe_${name}`), institutionId: `org_${name}` });
    for (let i = n; i >= 1; i -= 1) {
      await store.addMessage({ ...message(`msg_${name}${String(i).padStart(2, '0')}`, new Date(now.getTime() - (from - i) * 1_000).toISOString()), institutionId: `org_${name}` });
    }
  };
  const ids = async (store: WebhookStore, limit: number) => (await store.claimDue(limit, now, ladder)).map((c) => c.messageId.slice(4));

  it('a fifth endpoint is in the first batch though four others have more than 5 older ones each (T-2167)', async () => {
    const store = make();
    for (const [i, name] of ['a', 'b', 'c', 'd'].entries()) await queue(store, name, 8, 500 - i * 50);
    await queue(store, 'e', 1, 10);
    const first = await ids(store, 20);
    expect(first).toContain('e01');
    // One of each endpoint, then the second of each, and so on.
    expect(first.slice(0, 9)).toEqual(['a01', 'b01', 'c01', 'd01', 'e01', 'a02', 'b02', 'c02', 'd02']);
    expect(['a', 'b', 'c', 'd'].map((name) => first.filter((id) => id.startsWith(name)).length)).toEqual([5, 5, 5, 4]);
  });

  it('takes 5 of one endpoint while others have due ones, then the oldest that remain (T-2167)', async () => {
    const store = make();
    await queue(store, 'a', 12, 100);
    await queue(store, 'b', 2, 50);
    expect(await ids(store, 10)).toEqual(['a01', 'b01', 'a02', 'b02', 'a03', 'a04', 'a05', 'a06', 'a07', 'a08']);
    expect(await ids(store, 10)).toEqual(['a09', 'a10', 'a11', 'a12']);
  });

  it('after 5 of each, the places left go by age and no longer in turn (T-2167)', async () => {
    const store = make();
    await queue(store, 'a', 12, 100);
    await queue(store, 'b', 8, 50);
    expect(await ids(store, 14)).toEqual(['a01', 'b01', 'a02', 'b02', 'a03', 'b03', 'a04', 'b04', 'a05', 'b05', 'a06', 'a07', 'a08', 'a09']);
  });

  it('a batch smaller than the shares takes one of each endpoint in turn, the longest due first (T-2167)', async () => {
    const store = make();
    await queue(store, 'a', 7, 100);
    await queue(store, 'b', 7, 50);
    await queue(store, 'c', 1, 10);
    expect(await ids(store, 7)).toEqual(['a01', 'b01', 'c01', 'a02', 'b02', 'a03', 'b03']);
    expect(await ids(store, 7)).toEqual(['a04', 'b04', 'a05', 'b05', 'a06', 'b06', 'a07']);
  });

  it('one endpoint alone fills a batch, oldest first (T-2167)', async () => {
    const store = make();
    await queue(store, 'a', 9, 100);
    expect(await ids(store, 8)).toEqual(['a01', 'a02', 'a03', 'a04', 'a05', 'a06', 'a07', 'a08']);
  });

  it('a claim tells when its message was made and how often in a row the delivery was handed back before it (T-2167)', async () => {
    const store = make();
    await store.addEndpoint(endpoint('whe_a'));
    await store.addMessage(message('msg_a', '2026-11-01T09:00:00.000Z'));
    let time = now.getTime();
    const claim = async () => {
      time += LEASE_MS + 24 * 3_600_000;
      return (await store.claimDue(1, new Date(time), ladder))[0]!;
    };
    const handBack = async () => {
      const c = await claim();
      expect(await store.giveBack(c, new Date(time))).toBe(true);
      return c.handedBack;
    };
    const first = await claim();
    expect(first).toMatchObject({ handedBack: 0, messageCreatedAt: '2026-11-01T09:00:00.000Z' });
    expect(await store.giveBack(first, new Date(time))).toBe(true);
    expect(await handBack()).toBe(1);
    // A replay is no claim: it does not end the row.
    await store.recordReplay('replay-row', { attemptId: 'att_replay', messageId: 'msg_a', endpointId: 'whe_a', status: 'exhausted', at });
    expect((await claim()).handedBack).toBe(2);
    // That claim got no outcome, so the row ended with it.
    expect(await handBack()).toBe(0);
    const recorded = await claim();
    expect(recorded.handedBack).toBe(1);
    await store.recordDelivery(recorded, { attemptId: 'att_other', messageId: 'msg_a', endpointId: 'whe_a', status: 'failed', at, nextRetryAt: new Date(time).toISOString() });
    expect((await claim()).handedBack).toBe(0);
  });

  it('writes one outcome for a claim: a second one changes neither the list nor the delivery', async () => {
    const store = make();
    await store.addEndpoint(endpoint('whe_a'));
    await store.addMessage(message('msg_a'));
    const [claim] = await store.claimDue(1, now, ladder);
    const outcome = { attemptId: 'att_other', messageId: 'msg_a', endpointId: 'whe_a', at };
    expect(await store.recordDelivery(claim!, { ...outcome, status: 'succeeded', responseStatus: 200 })).toMatchObject({ attemptNumber: 1, status: 'succeeded' });
    expect(await store.recordDelivery(claim!, { ...outcome, status: 'failed', nextRetryAt: at })).toBeUndefined();
    expect(await store.attempts('msg_a')).toMatchObject([{ attemptNumber: 1, status: 'succeeded', responseStatus: 200 }]);
    expect(await store.claimDue(1, now, ladder)).toEqual([]);
  });

  it('deleting an endpoint ends its open deliveries, and a late failure does not open one again (T-1992)', async () => {
    const store = make();
    for (const id of ['whe_a', 'whe_b']) await store.addEndpoint(endpoint(id));
    for (const id of ['msg_a', 'msg_b']) await store.addMessage(message(id));
    const [late] = await store.claimDue(1, now, ladder);
    expect(late).toMatchObject({ messageId: 'msg_a', endpointId: 'whe_a' });
    expect(await store.deactivateEndpoint('whe_a')).toBe(true);
    expect(await store.recordDelivery(late!, { attemptId: 'att_other', messageId: 'msg_a', endpointId: 'whe_a', status: 'failed', at, nextRetryAt: at })).toMatchObject({ status: 'failed' });
    if (store instanceof PostgresWebhookStore) {
      expect((await db.query('select message_id, endpoint_id from notify.webhook_delivery where next_attempt_at is not null order by message_id')).rows).toEqual(['msg_a', 'msg_b'].map((message_id) => ({ message_id, endpoint_id: 'whe_b' })));
    }
    expect((await store.claimDue(10, now, ladder)).map((c) => c.endpointId)).toEqual(['whe_b', 'whe_b']);
  });
});

const NOTHING = { succeeded: 0, failed: 0, exhausted: 0, unrecorded: 0, deferred: 0 };

describe('a signing secret that cannot be read, on Postgres (T-1992)', () => {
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

describe('PostgresWebhookStore (T-1823)', () => {
  it('a send whose transaction rolls back leaves no message and no delivery', async () => {
    const h = harness();
    await h.endpoint();
    await expect(
      db.transaction(async (tx) => {
        await h.port.send({ type: 'collection.paid', institutionId: 'org_1', payload: {} }, 'send-rollback', tx);
        throw new Error('caller failed');
      }),
    ).rejects.toThrow('caller failed');
    expect([await count('notify.webhook_message'), await count('notify.webhook_delivery')]).toEqual([0, 0]);
  });

  it('the same key twice leaves one message and one delivery for each subscribed endpoint of its institution', async () => {
    const h = harness();
    const mine = [await h.endpoint('ok'), await h.endpoint('two')];
    await h.endpoint('ok', 'org_2');
    await h.port.createEndpoint({ institutionId: 'org_1', url: 'https://hooks.example/other', eventTypes: ['member.onboarded'] }, 'ep-other');
    const one = await h.send('send-twice');
    expect((await h.send('send-twice')).messageId).toBe(one.messageId);
    expect(await count('notify.webhook_message')).toBe(1);
    expect((await h.claim()).map((c) => c.endpointId).sort()).toEqual(mine.map((e) => e.endpointId).sort());
  });

  it('a repeated endpoint id answers what is stored, and a deleted endpoint is not claimed', async () => {
    const h = harness();
    const stored = { endpointId: 'whe_a', institutionId: 'org_1', url: 'https://a.example', eventTypes: ['collection.paid' as const], active: true };
    expect(await h.store.addEndpoint(stored)).toEqual(stored);
    expect(await h.store.addEndpoint({ ...stored, institutionId: 'org_2', url: 'https://b.example' })).toEqual(stored);
    await h.send('send-gone');
    expect(await h.store.deactivateEndpoint('whe_a')).toBe(true);
    expect(await h.store.deactivateEndpoint('whe_none')).toBe(false);
    expect(await h.claim()).toEqual([]);
    await h.send('send-after');
    expect(await count('notify.webhook_delivery')).toBe(1);
  });

  it('the claim holds the next step of the ladder, and only the latest claim writes one outcome under its own id', async () => {
    const h = harness();
    const ep = await h.endpoint();
    const { messageId } = await h.send('send-claims');
    const [first] = await h.claim();
    expect(first).toMatchObject({ position: 1, giveUpAt: '2026-11-04T10:00:00.000Z' });
    h.clock.advance(LEASE_MS + RETRY_SCHEDULE_MS[0]! - 1);
    expect(await h.claim()).toEqual([]);
    h.clock.advance(1);
    const [second] = await h.claim();
    expect(second).toMatchObject({ position: 2, giveUpAt: first!.giveUpAt });
    const outcome = { attemptId: 'att_other', messageId, endpointId: ep.endpointId, status: 'failed' as const, at: h.clock.now().toISOString(), nextRetryAt: new Date(h.clock.now().getTime() + 1_000).toISOString() };
    expect(await h.store.recordDelivery(first!, outcome)).toBeUndefined();
    const id = (await h.port.listAttempts(messageId))[1]!.attemptId;
    expect(await h.store.recordDelivery(second!, outcome)).toEqual({ ...outcome, attemptId: id, attemptNumber: 2 });
    expect(await h.store.recordDelivery(second!, { ...outcome, status: 'succeeded' })).toBeUndefined();
    expect(await h.listed(messageId)).toEqual([[1, 'pending'], [2, 'failed']]);
    h.clock.advance(1_000);
    expect(await h.claim()).toMatchObject([{ position: 3 }]);
  });

  it('replays and claims share one list of numbers, also for an endpoint made after the message', async () => {
    const h = harness();
    const early = await h.endpoint('ok');
    const { messageId } = await h.send('send-late-endpoint');
    const late = await h.endpoint('late');
    await h.claim();
    expect((await h.port.replay(messageId, early.endpointId, 'replay-early')).attemptNumber).toBe(2);
    const first = await h.port.replay(messageId, late.endpointId, 'replay-late');
    expect(first.attemptNumber).toBe(1);
    expect((await h.port.replay(messageId, late.endpointId, 'replay-late-2')).attemptNumber).toBe(2);
    expect(await h.store.recordReplay('replay-late', { ...first, attemptId: 'att_other' })).toEqual(first);
    expect(await h.listed(messageId)).toEqual([[1, 'pending'], [2, 'succeeded'], [1, 'succeeded'], [2, 'succeeded']]);
  });

  it('one delivery that cannot be claimed neither holds up nor rolls back the others', async () => {
    const h = harness();
    await h.endpoint();
    const bad = (await h.send('send-bad')).messageId;
    const good = (await h.send('send-good')).messageId;
    await db.query(`create function notify.refuse_one() returns trigger language plpgsql as $$ begin if new.message_id = '${bad}' then raise exception 'refused'; end if; return new; end $$`);
    await db.query('create trigger refuse_one before insert on notify.webhook_attempt for each row execute function notify.refuse_one()');
    try {
      expect((await h.claim()).map((c) => c.messageId)).toEqual([good]);
      // It keeps its place on the ladder and waits out a lease before it is tried again.
      expect((await db.query('select position from notify.webhook_delivery where message_id = $1 and next_attempt_at > $2', [bad, h.clock.now().toISOString()])).rows).toEqual([{ position: 0 }]);
    } finally {
      await db.query('drop trigger refuse_one on notify.webhook_attempt');
      await db.query('drop function notify.refuse_one');
    }
  });

  it('a repeated message key answers the first message and keeps its content', async () => {
    const h = harness();
    const first = { messageId: 'msg_a', key: 'key-a', institutionId: 'org_1', type: 'collection.paid' as const, body: '{"n":1}', createdAt: '2026-11-01T10:00:00.000Z' };
    await h.store.addMessage(first);
    await h.store.addMessage({ ...first, body: '{"n":2}', createdAt: '2026-11-02T10:00:00.000Z' });
    expect(await h.store.message('msg_a')).toEqual(first);
  });

  it('each delivery set aside is reported once, by its error code alone, also when every claim of a batch fails', async () => {
    const h = harness();
    await h.endpoint('ok');
    await h.endpoint('two');
    await h.send('send-all-fail');
    const reported: unknown[][] = [];
    const store = new PostgresWebhookStore(db, {
      onClaimFailed: (...args) => {
        reported.push(args);
        throw new Error('the listener failed');
      },
    });
    await db.query(`create function notify.refuse_all() returns trigger language plpgsql as $$ begin raise exception 'refused %', new.message_id; end $$`);
    await db.query('create trigger refuse_all before insert on notify.webhook_attempt for each row execute function notify.refuse_all()');
    try {
      expect(await store.claimDue(10, h.clock.now(), ladder)).toEqual([]);
      expect(reported).toEqual([['P0001'], ['P0001']]);
      // Both are set aside, so the next batch has nothing to claim or to report.
      expect(await store.claimDue(10, h.clock.now(), ladder)).toEqual([]);
      expect(reported).toHaveLength(2);
    } finally {
      await db.query('drop trigger refuse_all on notify.webhook_attempt');
      await db.query('drop function notify.refuse_all');
    }
  });

  it('a batch of the outbox drains through the port, and a failing message leaves the others published', async () => {
    const h = harness();
    await h.endpoint();
    for (const n of ['one', 'bad', 'two']) await enqueue(db, 'collection', randomUUID(), 'collection.paid', { n });
    const publisher = new OutboxPublisher(db, {
      publish: async (m, tx) => {
        await h.port.send({ type: 'collection.paid', institutionId: 'org_1', payload: { collectionItemId: m.aggregateId } }, `outbox:${m.id}`, tx);
        if (m.payload['n'] === 'bad') throw new Error('refused after the write');
      },
    });
    expect(await publisher.publishBatch()).toEqual({ published: 2, failed: 1 });
    expect([await count('notify.webhook_message'), await count('notify.webhook_delivery')]).toEqual([2, 2]);
    expect(await h.run()).toMatchObject({ succeeded: 2 });
  });

  it('no column of the four tables holds a secret', async () => {
    const h = harness();
    const ep = await h.endpoint();
    const next = await h.port.rotateSecret(ep.endpointId, 'rot-1');
    const { messageId } = await h.send('send-secret');
    await h.run();
    await h.port.replay(messageId, ep.endpointId, 'replay-secret');
    for (const table of TABLES) {
      const rows = JSON.stringify((await db.query(`select * from ${table}`)).rows);
      expect(rows).not.toBe('[]');
      for (const secret of [ep.secret, next.secret]) expect(rows).not.toContain(secret.slice(6));
    }
  });
});
