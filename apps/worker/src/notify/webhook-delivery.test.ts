// T-1826 (REQ-NOT-002): the `outbox-publish` job delivers due webhooks after it publishes. The job is the real one, over the in-house
// adapter, its Postgres store (PGlite with the real migrations) and a receiver in memory.
import { createHmac, randomUUID } from 'node:crypto';
import { createLogger, createMetrics } from '@zuz/domain';
import { fixedClock, RETRY_SCHEDULE_MS, type AdvanceableClock, type EventsPort } from '@zuz/ports';
import { createApp } from '@zuz/api/app';
import { generateSigningKey } from '@zuz/api/auth/tokens';
import type { FeatureFlags } from '@zuz/api/billing/capabilities';
import { PostgresWebhookStore } from '@zuz/api/events/store';
import { createRegistry, type RegistryOverrides } from '@zuz/api/registry';
import { createTestDatabase, type TestDatabase } from '@zuz/api/test-db';
import { enqueue } from '@zuz/api/transfers/outbox';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildJobs, loadCatalogueConfig, OUTBOX_PUBLISH_CYCLE_MS, pgRunLog } from '../jobs.ts';
import { noLock, Scheduler, type Job } from '../scheduler.ts';
import { WebhookDelivery, WEBHOOK_DELIVERY_BATCH } from './webhook-delivery.ts';

type EventsOverride = NonNullable<RegistryOverrides['events']>;
type Transport = EventsOverride['transport'];
type Secrets = ReturnType<EventsOverride['secrets']>;

const [ORG, ORG_GONE, ORG_MANY] = [1, 2, 3].map((n) => `00000000-0000-4000-8000-00000000000${n}`) as [string, string, string];
const LEASE_MS = 60_000;
const NOTHING = { published: 0, failed: 0, delivered: 0, retried: 0, exhausted: 0, unrecorded: 0, deferred: 0 };
const TABLES = ['endpoint', 'message', 'delivery', 'attempt'].map((t) => `notify.webhook_${t}`);

let db: TestDatabase;
let signingKey: Awaited<ReturnType<typeof generateSigningKey>>;
beforeAll(async () => {
  db = await createTestDatabase();
  signingKey = await generateSigningKey();
}, 60_000);
afterAll(() => db.close());
beforeEach(async () => {
  await db.query(`truncate ${TABLES.join(', ')}`);
  await db.query('delete from ops.outbox');
});

/** Signing secrets in memory: the worker does not depend on the adapters package. */
function memorySecrets(): Secrets {
  const kept = new Map<string, string>();
  return {
    get: async (id) => (kept.has(id) ? { current: kept.get(id)! } : undefined),
    create: async (id, secret) => {
      if (!kept.has(id)) kept.set(id, secret);
      return { current: kept.get(id)! };
    },
    rotate: async () => undefined,
    remove: async (id) => void kept.delete(id),
  };
}

interface Received {
  url: string;
  headers: Record<string, string>;
  body: string;
  deadlineMs: number;
  at: number;
}

function harness() {
  const clock = fixedClock('2026-11-01T10:00:00Z') as AdvanceableClock;
  const requests: Received[] = [];
  /** `answer` overrides the receiver, which answers 500 under `/fail` and 200 elsewhere; `unreadable` makes every read of a secret fail. */
  const control: { on: boolean; answer?: (r: Received) => Promise<number> | number; unreadable?: boolean } = { on: true };
  const transport: Transport = async (url, init) => {
    const r = { url, headers: init.headers!, body: String(init.body), deadlineMs: init.deadlineMs, at: clock.now().getTime() };
    requests.push(r);
    const status = control.answer ? await control.answer(r) : url.includes('/fail') ? 500 : 200;
    return { status, headers: { get: () => null }, truncated: false, text: async () => '' };
  };
  const flags: FeatureFlags = { isOn: (key) => key === 'webhooks.outbound' && control.on, keys: () => ['webhooks.outbound'] };
  const metricLines: Record<string, unknown>[] = [];
  const metrics = createMetrics({ write: (l) => metricLines.push(JSON.parse(l) as Record<string, unknown>) });
  const warnings: string[] = [];
  const store: { current?: PostgresWebhookStore } = {};
  const events: EventsOverride = {
    provider: 'in-house',
    store: (onClaimFailed) => (store.current = new PostgresWebhookStore(db, { onClaimFailed })),
    secrets: () => {
      const kept = memorySecrets();
      return { ...kept, get: async (id) => (control.unreadable ? Promise.reject(new Error('no answer')) : kept.get(id)) };
    },
    transport,
    warn: (message) => warnings.push(message),
  };
  const { registry } = createRegistry('sandbox', clock, { events }, metrics);
  const app = createApp({ db, registry, market: 'IL', signingKey, issuer: 'https://api.zuz.example', clock: () => clock.now(), flags });
  const job: Job = buildJobs({ app, db, registry, market: 'IL', clock: () => clock.now(), runs: pgRunLog(db), catalogue: loadCatalogueConfig(), metrics }).find((j) => j.name === 'outbox-publish')!;
  const port = registry.resolve<EventsPort>('events', 'IL');
  const endpoint = (path: string, institutionId = ORG) => port.createEndpoint({ institutionId, url: `https://hooks.example/${path}`, eventTypes: ['collection.paid'] }, `ep-${institutionId}-${path}`);
  /** Due deliveries, written straight through the port. */
  const due = async (n: number, institutionId = ORG) => {
    const ids: string[] = [];
    for (let i = 0; i < n; i += 1) ids.push((await port.send({ type: 'collection.paid', institutionId, payload: { collectionItemId: 'ci_1' } }, `due-${institutionId}-${i}`)).messageId);
    return ids;
  };
  const paid = (institutionId = ORG) => enqueue(db, 'collection', randomUUID(), 'collection.paid', { institutionId, collectionItemId: 'ci_1' });
  const statuses = async (messageId: string) => (await port.listAttempts(messageId)).map((a) => a.status);
  return { clock, requests, control, metricLines, warnings, store, registry, job, port, endpoint, due, paid, statuses };
}

/** Every claim is refused while `fn` runs. */
async function withRefusedClaims(fn: () => Promise<void>): Promise<void> {
  await db.query(`create function notify.refuse_claim() returns trigger language plpgsql as $$ begin raise exception 'refused %', new.message_id using errcode = '23514'; end $$`);
  await db.query('create trigger refuse_claim before insert on notify.webhook_attempt for each row execute function notify.refuse_claim()');
  try {
    await fn();
  } finally {
    await db.query('drop trigger refuse_claim on notify.webhook_attempt');
    await db.query('drop function notify.refuse_claim');
  }
}

describe('outbox-publish delivers due webhooks (T-1826)', () => {
  it('an outbox row becomes a signed request within two cycles, and the job answers counts only', async () => {
    const h = harness();
    const ep = await h.endpoint('ok');
    await h.paid();
    const answers = [await h.job.run()];
    h.clock.advance(OUTBOX_PUBLISH_CYCLE_MS);
    answers.push(await h.job.run());
    expect(answers).toEqual([{ ...NOTHING, published: 1, delivered: 1 }, NOTHING]);
    expect(h.requests).toHaveLength(1);
    const [r] = h.requests;
    const signed = `${r!.headers['webhook-id']}.${r!.headers['webhook-timestamp']}.${r!.body}`;
    expect(r!.headers['webhook-signature']).toBe(`v1,${createHmac('sha256', Buffer.from(ep.secret.slice(6), 'base64')).update(signed).digest('base64')}`);
    expect(JSON.parse(r!.body)).toMatchObject({ type: 'collection.paid', data: { collectionItemId: 'ci_1' } });
  });

  it('a receiver that answers 500 is tried again at each rung, never before it, and ends exhausted', async () => {
    const h = harness();
    await h.endpoint('fail');
    const [id] = await h.due(1);
    expect(await h.job.run()).toEqual({ ...NOTHING, retried: 1 });
    for (const [i, wait] of RETRY_SCHEDULE_MS.entries()) {
      h.clock.advance(wait - 1);
      expect(await h.job.run()).toEqual(NOTHING);
      h.clock.advance(1);
      expect(await h.job.run()).toEqual({ ...NOTHING, ...(i === RETRY_SCHEDULE_MS.length - 1 ? { exhausted: 1 } : { retried: 1 }) });
    }
    h.clock.advance(72 * 3_600_000);
    expect(await h.job.run()).toEqual(NOTHING);
    expect(h.requests.slice(1).map((r, i) => r.at - h.requests[i]!.at)).toEqual([...RETRY_SCHEDULE_MS]);
    expect(await h.statuses(id!)).toEqual([...RETRY_SCHEDULE_MS.map(() => 'failed'), 'exhausted']);
  });

  it('a receiver that recovers stops the ladder', async () => {
    const h = harness();
    await h.endpoint('flaky');
    const [id] = await h.due(1);
    h.control.answer = () => (h.requests.length === 1 ? 500 : 200);
    await h.job.run();
    h.clock.advance(OUTBOX_PUBLISH_CYCLE_MS);
    expect(await h.job.run()).toEqual({ ...NOTHING, delivered: 1 });
    h.clock.advance(72 * 3_600_000);
    expect(await h.job.run()).toEqual(NOTHING);
    expect(await h.statuses(id!)).toEqual(['failed', 'succeeded']);
  });

  it('the flag is read at each run: off claims nothing, and turned off during a run it stops the next one', async () => {
    const h = harness();
    await h.endpoint('ok');
    await h.due(WEBHOOK_DELIVERY_BATCH + 1);
    h.control.on = false;
    const claim = vi.spyOn(h.store.current!, 'claimDue');
    expect(await h.job.run()).toEqual(NOTHING);
    expect(claim).not.toHaveBeenCalled();
    h.control.on = true;
    h.control.answer = () => {
      h.control.on = false;
      return 200;
    };
    expect(await h.job.run()).toEqual({ ...NOTHING, delivered: WEBHOOK_DELIVERY_BATCH });
    expect(await h.job.run()).toEqual(NOTHING);
    expect(h.requests).toHaveLength(WEBHOOK_DELIVERY_BATCH);
  });

  it('45 due deliveries take three runs', async () => {
    const h = harness();
    await h.endpoint('ok');
    await h.due(45);
    const delivered = [];
    for (let i = 0; i < 4; i += 1) delivered.push(((await h.job.run()) as typeof NOTHING).delivered);
    expect(delivered).toEqual([20, 20, 5, 0]);
    expect(new Set(h.requests.map((r) => r.headers['webhook-id'])).size).toBe(45);
  });

  it('one run posts ten at a time and gives each request three seconds', async () => {
    const h = harness();
    await h.endpoint('ok');
    await h.due(25);
    let open = 0;
    const seen: number[] = [];
    h.control.answer = async () => {
      seen.push((open += 1));
      await new Promise((r) => setTimeout(r, 20));
      open -= 1;
      return 200;
    };
    await h.job.run();
    expect(Math.max(...seen)).toBe(10);
    expect(h.requests.map((r) => r.deadlineMs)).toEqual(Array.from({ length: 20 }, () => 3_000));
  });

  it('a transport that throws leaves the publish counts as they are and the job successful', async () => {
    const h = harness();
    await h.endpoint('ok');
    await h.paid();
    h.control.answer = () => Promise.reject(new Error('connection refused'));
    expect(await h.job.run()).toEqual({ ...NOTHING, published: 1, retried: 1 });
  });

  it('a worker stopped after its claim leaves the delivery due one rung after the lease, and that run finishes it', async () => {
    const h = harness();
    await h.endpoint('ok');
    const [id] = await h.due(1);
    const stopped = await h.store.current!.claimDue(WEBHOOK_DELIVERY_BATCH, h.clock.now(), { leaseMs: LEASE_MS, retryAfterMs: RETRY_SCHEDULE_MS, giveUpAfterMs: 72 * 3_600_000 });
    expect(stopped).toHaveLength(1);
    h.clock.advance(LEASE_MS + RETRY_SCHEDULE_MS[0]! - 1);
    expect(await h.job.run()).toEqual(NOTHING);
    h.clock.advance(1);
    expect(await h.job.run()).toEqual({ ...NOTHING, delivered: 1 });
    expect(await h.statuses(id!)).toEqual(['pending', 'succeeded']);
  });

  it('two runs at once post each due delivery once', async () => {
    const h = harness();
    await h.endpoint('ok');
    const ids = await h.due(30);
    await Promise.all([h.job.run(), h.job.run()]);
    expect(h.requests.map((r) => r.headers['webhook-id']).sort()).toEqual([...ids].sort());
  });

  it('nothing is posted to a deleted endpoint, and its due rows take no place in a batch', async () => {
    const h = harness();
    const gone = await h.endpoint('gone', ORG_GONE);
    await h.due(WEBHOOK_DELIVERY_BATCH + 5, ORG_GONE);
    await h.port.deleteEndpoint(gone.endpointId, 'del-gone');
    h.clock.advance(1);
    await h.endpoint('ok');
    await h.due(1);
    expect(await h.job.run()).toEqual({ ...NOTHING, delivered: 1 });
    h.clock.advance(72 * 3_600_000);
    expect(await h.job.run()).toEqual(NOTHING);
    expect(h.requests.map((r) => r.url)).toEqual(['https://hooks.example/ok']);
  });

  it('45 due rows of a failing endpoint hold up a later row of another for two runs at most, retries included', async () => {
    const h = harness();
    await h.endpoint('fail', ORG_MANY);
    await h.due(45, ORG_MANY);
    h.clock.advance(1);
    await h.endpoint('ok');
    await h.due(1);
    const answers = [];
    for (let i = 0; i < 3; i += 1) {
      answers.push(await h.job.run());
      h.clock.advance(OUTBOX_PUBLISH_CYCLE_MS);
    }
    // The third run takes the last five first deliveries, the other endpoint's, and then retries.
    expect(answers).toEqual([{ ...NOTHING, retried: 20 }, { ...NOTHING, retried: 20 }, { ...NOTHING, delivered: 1, retried: 19 }]);
  });

  it('a delivery that cannot be claimed is counted and logged by its error class, and the job succeeds', async () => {
    const h = harness();
    await h.endpoint('ok');
    const [id] = await h.due(1);
    await withRefusedClaims(async () => expect(await h.job.run()).toEqual(NOTHING));
    expect(h.warnings).toEqual(['A webhook delivery could not be claimed (23-514)']);
    expect(h.metricLines.filter((l) => 'webhook.claim_failed' in l)).toMatchObject([{ 'webhook.claim_failed': 1 }]);
    h.clock.advance(LEASE_MS);
    expect(await h.job.run()).toEqual({ ...NOTHING, delivered: 1 });
    expect(await h.statuses(id!)).toEqual(['succeeded']);
  });

  it('what a run did is one metric line, and a run with nothing due writes none', async () => {
    const h = harness();
    await h.endpoint('ok');
    await h.endpoint('fail');
    const lines = () => h.metricLines.filter((l) => 'webhook.delivery_succeeded' in l);
    await h.job.run();
    expect(lines()).toEqual([]);
    await h.due(2);
    const record = h.store.current!.recordDelivery.bind(h.store.current!);
    let refused = false;
    h.store.current!.recordDelivery = async (claim, attempt) => {
      if (refused || attempt.status !== 'succeeded') return record(claim, attempt);
      refused = true;
      throw new Error('no answer from the database');
    };
    expect(await h.job.run()).toEqual({ ...NOTHING, delivered: 1, retried: 2, unrecorded: 1 });
    expect(lines()).toMatchObject([{ 'webhook.delivery_succeeded': 1, 'webhook.delivery_failed': 2, 'webhook.delivery_exhausted': 0, 'webhook.delivery_unrecorded': 1, 'webhook.delivery_deferred': 0 }]);
  });

  it('deliveries handed back while the secret store does not answer are counted, and go out when it does (T-1992)', async () => {
    const h = harness();
    await h.endpoint('ok');
    const lines = () => h.metricLines.filter((l) => 'webhook.delivery_deferred' in l);
    const [id] = await h.due(2);
    h.control.unreadable = true;
    expect(await h.job.run()).toEqual({ ...NOTHING, deferred: 2 });
    expect(lines()).toMatchObject([{ 'webhook.delivery_succeeded': 0, 'webhook.delivery_failed': 0, 'webhook.delivery_exhausted': 0, 'webhook.delivery_unrecorded': 0, 'webhook.delivery_deferred': 2 }]);
    // Nothing is due until the lease has passed: the run counts nothing and writes no metric.
    h.clock.advance(OUTBOX_PUBLISH_CYCLE_MS);
    expect(await h.job.run()).toEqual(NOTHING);
    expect(lines()).toHaveLength(1);
    h.control.unreadable = false;
    h.clock.advance(LEASE_MS);
    expect(await h.job.run()).toEqual({ ...NOTHING, delivered: 2 });
    expect(await h.statuses(id!)).toEqual(['succeeded']);
  });

  it('the job line carries the counts, and no line names an address, an institution or an endpoint', async () => {
    const h = harness();
    const ep = await h.endpoint('ok');
    await h.paid();
    const lines: string[] = [];
    const logger = createLogger({ service: 'worker', write: (l) => lines.push(l) });
    const scheduler = new Scheduler([h.job], noLock, (event, fields) => logger(event, fields));
    scheduler.start();
    await vi.waitFor(() => expect(lines).toHaveLength(1), 10_000);
    await scheduler.stop();
    expect(JSON.parse(lines[0]!)).toMatchObject({ event: 'job_ran', level: 'info', job: 'outbox-publish', published: 1, failed: 0, delivered: 1, retried: 0, exhausted: 0, unrecorded: 0, deferred: 0 });
    for (const text of ['hooks.example', ORG, ep.endpointId, 'ci_1', h.requests[0]!.headers['webhook-id']!]) expect([...lines, ...h.metricLines.map((l) => JSON.stringify(l))].join()).not.toContain(text);
  });
});

describe('WebhookDelivery', () => {
  const counts = { succeeded: 1, failed: 2, exhausted: 3, unrecorded: 4, deferred: 5 };
  const flagsOn = () => ({ isOn: vi.fn(() => true), keys: () => [] });
  const put = vi.fn();
  afterEach(() => put.mockReset());
  const NOW = new Date('2026-11-01T10:00:00Z');
  const delivery = (port: object, flags: FeatureFlags = flagsOn()) => new WebhookDelivery({ port: port as EventsPort, flags, metrics: { put }, clock: () => NOW });

  it('asks the port for twenty at the run\'s time and answers its counts', async () => {
    const deliverDue = vi.fn(async () => counts);
    expect(await delivery({ deliverDue }).run()).toEqual({ delivered: 1, retried: 2, exhausted: 3, unrecorded: 4, deferred: 5 });
    expect(deliverDue.mock.calls).toEqual([[20, NOW]]);
  });

  it('with a port that has no deliverDue it reads nothing, not even the flag', async () => {
    const flags = flagsOn();
    expect(await delivery({}, flags).run()).toEqual({ delivered: 0, retried: 0, exhausted: 0, unrecorded: 0, deferred: 0 });
    expect(flags.isOn).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  });

  it('a claim or a flag read that throws answers zeros with the error class, and is counted', async () => {
    const lost = Object.assign(new Error('relation notify.webhook_delivery, row msg_1'), { code: '23514' });
    const deliverDue = vi.fn(async () => Promise.reject(lost));
    const failed = { delivered: 0, retried: 0, exhausted: 0, unrecorded: 0, deferred: 0 };
    expect(await delivery({ deliverDue }).run()).toEqual({ ...failed, deliveryError: '23-514' });
    expect(await delivery({ deliverDue: vi.fn(async () => counts) }, { isOn: () => Promise.reject(new TypeError('x')), keys: () => [] }).run()).toEqual({ ...failed, deliveryError: 'TypeError' });
    expect(put.mock.calls).toEqual([[{ 'webhook.claim_failed': 1 }], [{ 'webhook.claim_failed': 1 }]]);
  });

  describe('on the scheduler', () => {
    beforeEach(() => void vi.useFakeTimers());
    afterEach(() => void vi.useRealTimers());

    /** Starts the job for `forMs` with deliveries that take `takesMs`; answers the second each publish and each delivery began. */
    async function cycles(takesMs: number, forMs: number) {
      const began = Date.now();
      const sinceStart = () => Math.round((Date.now() - began) / 1_000);
      const published: number[] = [];
      const delivering: number[] = [];
      let open = 0;
      let most = 0;
      const deliverDue = async () => {
        delivering.push(sinceStart());
        most = Math.max(most, (open += 1));
        await new Promise((r) => setTimeout(r, takesMs));
        open -= 1;
        return counts;
      };
      const step = delivery({ deliverDue });
      const run = async () => {
        published.push(sinceStart());
        return step.run();
      };
      const scheduler = new Scheduler([{ name: 'outbox-publish', scope: 'club', everyMs: OUTBOX_PUBLISH_CYCLE_MS, run }], noLock, () => undefined, createMetrics({ write: () => undefined }));
      scheduler.start();
      await vi.advanceTimersByTimeAsync(forMs);
      const stopping = scheduler.stop();
      await vi.advanceTimersByTimeAsync(takesMs);
      await stopping;
      return { published, delivering, most };
    }

    it('two rounds of three seconds leave the next publish on its cycle', async () => {
      expect((await cycles(6_000, 25_000)).published).toEqual([0, 10, 20]);
    });

    it('a run longer than the cycle is followed by the next, never joined by it', async () => {
      expect(await cycles(18_000, 40_000)).toEqual({ published: [0, 18, 36], delivering: [0, 18, 36], most: 1 });
    });
  });
});
