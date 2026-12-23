// T-1823 (REQ-NOT-002): the in-house events adapter on its Postgres store, over PGlite with the real migrations.
import { randomUUID } from 'node:crypto';
import { InHouseEvents, LEASE_MS, MemoryWebhookSecrets, MemoryWebhookStore, type WebhookStore, type WebhookTransport } from '@zuz/adapters';
import { fixedClock, RETRY_SCHEDULE_MS, type AdvanceableClock, type DeliveryAttempt } from '@zuz/ports';
import { eventsContract } from '@zuz/ports/contracts';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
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
  const port = new InHouseEvents({ store, secrets: new MemoryWebhookSecrets(), transport, clock });
  const run = () => port.deliverDue(100, clock.now());
  const endpoint = (path = 'ok', institutionId = 'org_1') => port.createEndpoint({ institutionId, url: `https://hooks.example/${path}`, eventTypes: ['collection.paid'] }, `ep-${institutionId}-${path}`);
  const send = (key: string, institutionId = 'org_1') => port.send({ type: 'collection.paid', institutionId, payload: { collectionItemId: 'ci_1' } }, key);
  const claim = (limit = 10) => store.claimDue(limit, clock.now(), ladder);
  const listed = async (messageId: string) => (await port.listAttempts(messageId)).map((a) => [a.attemptNumber, a.status]);
  return { clock, requests, store, recorded, port, run, endpoint, send, claim, listed };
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
