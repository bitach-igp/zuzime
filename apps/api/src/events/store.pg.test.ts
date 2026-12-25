// T-1823 (REQ-NOT-002): `PostgresWebhookStore` on real Postgres, connected as `club_app`. One side's transaction is held after a named
// statement while the other runs, so each interleaving is fixed. Runs only when TEST_PG_URL (owner: clears the four tables, reads
// `pg_locks`) and TEST_PG_URL_APP (`club_app`) name a migrated Postgres 16; CI's `postgres` job runs it.
import { randomUUID } from 'node:crypto';
import { RETRY_SCHEDULE_MS } from '@zuz/ports';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Database, SqlClient } from '../db.ts';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import { PostgresWebhookStore } from './store.ts';

const url = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = url && appUrl ? describe : describe.skip;

const NOW = new Date('2026-11-01T10:00:00Z');
const LEASE = 60_000;
const ladder = { leaseMs: LEASE, retryAfterMs: RETRY_SCHEDULE_MS, giveUpAfterMs: 72 * 3_600_000 };
const later = (ms: number) => new Date(NOW.getTime() + ms);

/** The database with each transaction held after its first statement that matches, until `release`. */
function held(base: Database, after: RegExp) {
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const reached = new Promise<void>((r) => (entered = r));
  let done = false;
  const db: Database = {
    query: (t, p) => base.query(t, p),
    transaction: (fn) =>
      base.transaction((tx) =>
        fn({
          query: async <R,>(t: string, p?: readonly unknown[]) => {
            const out = await tx.query<R>(t, p);
            if (!done && after.test(t)) {
              done = true;
              entered();
              await gate;
            }
            return out;
          },
        } satisfies SqlClient),
      ),
  };
  return { db, reached, release };
}

run('T-1823 PostgresWebhookStore on real Postgres as club_app', () => {
  let app: PgDatabase;
  let admin: PgDatabase;
  let store: PostgresWebhookStore;
  const endpointId = 'whe_pg';

  beforeAll(async () => {
    app = createPgDatabase(appUrl!, { max: 4, statementTimeoutMs: 10_000 });
    admin = createPgDatabase(url!, { max: 2 });
    store = new PostgresWebhookStore(app);
    expect((await app.query<{ u: string }>('select current_user as u')).rows[0]!.u).toBe('club_app');
  }, 60_000);
  afterAll(async () => {
    await app.close();
    await admin.close();
  });
  beforeEach(async () => {
    await admin.query('truncate notify.webhook_attempt, notify.webhook_delivery, notify.webhook_message, notify.webhook_endpoint');
    await store.addEndpoint({ endpointId, institutionId: 'org_pg', url: 'https://hooks.example/pg', eventTypes: ['collection.paid'], active: true });
  });

  const send = async (): Promise<string> => {
    const messageId = `msg_${randomUUID()}`;
    await store.addMessage({ messageId, key: messageId, institutionId: 'org_pg', type: 'collection.paid', body: '{}', createdAt: NOW.toISOString() });
    return messageId;
  };
  const outcome = (messageId: string) => ({ attemptId: `att_${randomUUID()}`, messageId, endpointId, status: 'succeeded' as const, at: NOW.toISOString() });
  /** Waits until a backend is queued on a lock of this type: a number lock, or the transaction that holds a row. */
  const queued = async (locktype: 'advisory' | 'transactionid' = 'advisory'): Promise<void> => {
    for (let i = 0; i < 200; i += 1) {
      const r = await admin.query<{ n: number }>('select count(*)::int as n from pg_locks where locktype = $1 and not granted', [locktype]);
      if (r.rows[0]!.n > 0) return;
      await new Promise((done) => setTimeout(done, 25));
    }
    throw new Error(`nothing queued on a ${locktype} lock`);
  };

  it('two claimers at once get disjoint deliveries, and the second does not wait', async () => {
    const sent = [await send(), await send(), await send(), await send()];
    const first = held(app, /skip locked/);
    const a = new PostgresWebhookStore(first.db).claimDue(2, NOW, ladder);
    try {
      await first.reached;
      const b = await store.claimDue(10, NOW, ladder);
      expect(b).toHaveLength(2);
      first.release();
      expect([...(await a), ...b].map((c) => c.messageId).sort()).toEqual([...sent].sort());
    } finally {
      first.release();
      await a.catch(() => undefined);
    }
  }, 20_000);

  it('two claimers at once take no delivery twice, and each takes 5 of an endpoint while another has due ones (T-2167)', async () => {
    const other = 'whe_pg_other';
    await store.addEndpoint({ endpointId: other, institutionId: 'org_other', url: 'https://hooks.example/other', eventTypes: ['collection.paid'], active: true });
    for (let i = 0; i < 12; i += 1) {
      await send();
      const messageId = `msg_${randomUUID()}`;
      await store.addMessage({ messageId, key: messageId, institutionId: 'org_other', type: 'collection.paid', body: '{}', createdAt: later(-1).toISOString() });
    }
    const first = held(app, /skip locked/);
    const a = new PostgresWebhookStore(first.db).claimDue(10, NOW, ladder);
    try {
      await first.reached;
      const b = await store.claimDue(10, NOW, ladder);
      first.release();
      const batches = [await a, b];
      for (const batch of batches) expect([endpointId, other].map((id) => batch.filter((c) => c.endpointId === id).length)).toEqual([5, 5]);
      expect(new Set(batches.flat().map((c) => c.messageId)).size).toBe(20);
    } finally {
      first.release();
      await a.catch(() => undefined);
    }
  }, 20_000);

  it('a delivery with no outcome is due again one rung after the lease ends', async () => {
    await send();
    expect(await store.claimDue(10, NOW, ladder)).toMatchObject([{ position: 1 }]);
    expect(await store.claimDue(10, later(LEASE + RETRY_SCHEDULE_MS[0]! - 1), ladder)).toEqual([]);
    expect(await store.claimDue(10, later(LEASE + RETRY_SCHEDULE_MS[0]!), ladder)).toMatchObject([{ position: 2 }]);
  });

  it('an attempt is insert-only for club_app, and none of the four tables lets it delete', async () => {
    await send();
    await store.claimDue(10, NOW, ladder);
    for (const sql of [
      `update notify.webhook_attempt set status = 'succeeded'`,
      'delete from notify.webhook_attempt',
      'delete from notify.webhook_delivery',
      'delete from notify.webhook_message',
      'delete from notify.webhook_endpoint',
      `update notify.webhook_message set body = ''`,
    ]) {
      await expect(app.query(sql), sql).rejects.toMatchObject({ code: '42501' });
    }
  });

  it('a replay made while a claim is uncommitted takes the next number; the outcome has the id and number of its claim', async () => {
    const messageId = await send();
    const first = held(app, /insert into notify\.webhook_attempt/);
    const claiming = new PostgresWebhookStore(first.db).claimDue(1, NOW, ladder);
    let replaying: Promise<unknown> | undefined;
    try {
      await first.reached;
      replaying = store.recordReplay('replay-pg-1', outcome(messageId));
      await queued();
    } finally {
      first.release();
    }
    const [claim] = await claiming;
    expect(await replaying).toMatchObject({ attemptNumber: 2 });
    const id = (await store.attempts(messageId))[0]!.attemptId;
    expect(await store.recordDelivery(claim!, outcome(messageId))).toMatchObject({ attemptId: id, attemptNumber: 1 });
    expect((await store.attempts(messageId)).map((a) => [a.attemptNumber, a.status])).toEqual([[1, 'succeeded'], [2, 'succeeded']]);
  }, 20_000);

  it('an outcome that meets an uncommitted re-claim of its delivery waits for it and writes nothing', async () => {
    const messageId = await send();
    const [claim] = await store.claimDue(1, NOW, ladder);
    const first = held(app, /update notify\.webhook_delivery/);
    const claiming = new PostgresWebhookStore(first.db).claimDue(1, later(LEASE + RETRY_SCHEDULE_MS[0]!), ladder);
    let recording: Promise<unknown> | undefined;
    try {
      await first.reached;
      recording = store.recordDelivery(claim!, outcome(messageId));
      await queued('transactionid');
    } finally {
      first.release();
    }
    expect(await claiming).toMatchObject([{ position: 2 }]);
    expect(await recording).toBeUndefined();
    expect((await store.attempts(messageId)).map((a) => [a.attemptNumber, a.status])).toEqual([[1, 'pending'], [2, 'pending']]);
  }, 20_000);

  it('one replay key used twice at the same moment makes one attempt, and both calls answer it', async () => {
    const messageId = await send();
    const first = held(app, /insert into notify\.webhook_attempt/);
    const one = new PostgresWebhookStore(first.db).recordReplay('replay-pg-same', outcome(messageId));
    let two: ReturnType<PostgresWebhookStore['recordReplay']> | undefined;
    try {
      await first.reached;
      two = store.recordReplay('replay-pg-same', outcome(messageId));
      await queued();
    } finally {
      first.release();
    }
    const kept = await one;
    expect(await two).toEqual(kept);
    expect(await store.attempts(messageId)).toEqual([kept]);
  }, 20_000);

  it('a claim made while a replay is uncommitted takes the next number', async () => {
    const messageId = await send();
    const first = held(app, /insert into notify\.webhook_attempt/);
    const replaying = new PostgresWebhookStore(first.db).recordReplay('replay-pg-2', outcome(messageId));
    let claiming: ReturnType<PostgresWebhookStore['claimDue']> | undefined;
    try {
      await first.reached;
      claiming = store.claimDue(1, NOW, ladder);
      await queued();
    } finally {
      first.release();
    }
    expect(await replaying).toMatchObject({ attemptNumber: 1 });
    expect(await claiming).toMatchObject([{ position: 1 }]);
    expect((await store.attempts(messageId)).map((a) => [a.attemptNumber, a.status])).toEqual([[1, 'succeeded'], [2, 'pending']]);
  }, 20_000);

  const row = async (messageId: string) =>
    (await admin.query<{ position: number; next: number | null; give_up: boolean }>('select position, (extract(epoch from next_attempt_at) * 1000)::float8 as next, give_up_at is not null as give_up from notify.webhook_delivery where message_id = $1', [messageId])).rows[0]!;

  it('a hand-back that meets an uncommitted re-claim of its delivery waits for it and writes nothing (T-1992)', async () => {
    const messageId = await send();
    const [claim] = await store.claimDue(1, NOW, ladder);
    const again = later(LEASE + RETRY_SCHEDULE_MS[0]!);
    const first = held(app, /update notify\.webhook_delivery/);
    const claiming = new PostgresWebhookStore(first.db).claimDue(1, again, ladder);
    let giving: Promise<boolean> | undefined;
    try {
      await first.reached;
      giving = store.giveBack(claim!, again);
      await queued('transactionid');
    } finally {
      first.release();
    }
    expect(await claiming).toMatchObject([{ position: 2 }]);
    expect(await giving).toBe(false);
    expect(await row(messageId)).toMatchObject({ position: 2, give_up: true });
  }, 20_000);

  it('a claim passes over a delivery being handed back, then takes the same place; the claim before it writes nothing (T-1992)', async () => {
    const messageId = await send();
    const [claim] = await store.claimDue(1, NOW, ladder);
    const due = later(LEASE);
    const first = held(app, /insert into notify\.webhook_attempt/);
    const giving = new PostgresWebhookStore(first.db).giveBack(claim!, due);
    try {
      await first.reached;
      expect(await store.claimDue(1, later(LEASE + RETRY_SCHEDULE_MS[0]!), ladder)).toEqual([]);
    } finally {
      first.release();
    }
    expect(await giving).toBe(true);
    expect(await row(messageId)).toEqual({ position: 0, next: due.getTime(), give_up: false });
    const [next] = await store.claimDue(1, due, ladder);
    expect(next).toMatchObject({ position: 1 });
    expect(await store.recordDelivery(claim!, outcome(messageId))).toBeUndefined();
    expect(await store.recordDelivery(next!, outcome(messageId))).toMatchObject({ attemptId: next!.attemptId, attemptNumber: 2 });
    expect(await store.attempts(messageId)).toHaveLength(1);
  }, 20_000);

  it('a deletion that meets an uncommitted claim waits for it, and then the delivery has ended (T-1992)', async () => {
    const messageId = await send();
    const first = held(app, /skip locked/);
    const claiming = new PostgresWebhookStore(first.db).claimDue(1, NOW, ladder);
    let deleting: Promise<boolean> | undefined;
    try {
      await first.reached;
      deleting = store.deactivateEndpoint(endpointId);
      await queued('transactionid');
    } finally {
      first.release();
    }
    const [claim] = await claiming;
    expect(claim).toMatchObject({ position: 1 });
    expect(await deleting).toBe(true);
    expect(await store.giveBack(claim!, NOW)).toBe(false);
    expect(await row(messageId)).toMatchObject({ position: 1, next: null });
  }, 20_000);

  it('a claim made while a deletion is uncommitted does not wait for it, and the deletion ends what it took (T-1992)', async () => {
    const messageId = await send();
    const first = held(app, /update notify\.webhook_endpoint/);
    const deleting = new PostgresWebhookStore(first.db).deactivateEndpoint(endpointId);
    try {
      await first.reached;
      expect(await store.claimDue(1, NOW, ladder)).toMatchObject([{ position: 1 }]);
      expect((await row(messageId)).next).not.toBeNull();
    } finally {
      first.release();
    }
    expect(await deleting).toBe(true);
    expect(await row(messageId)).toMatchObject({ position: 1, next: null });
  }, 20_000);

  it('a deletion that meets an uncommitted hand-back or outcome of a last place ends that delivery too (T-1992)', async () => {
    const only = { ...ladder, retryAfterMs: [] };
    for (const write of ['giveBack', 'recordDelivery'] as const) {
      await admin.query('update notify.webhook_endpoint set active = true');
      const messageId = await send();
      const [claim] = await store.claimDue(1, NOW, only);
      expect((await row(messageId)).next).toBeNull();
      const first = held(app, /update notify\.webhook_delivery/);
      const writer = new PostgresWebhookStore(first.db);
      const writing = write === 'giveBack' ? writer.giveBack(claim!, later(LEASE)) : writer.recordDelivery(claim!, { ...outcome(messageId), status: 'failed', nextRetryAt: later(LEASE).toISOString() });
      let deleting: Promise<boolean> | undefined;
      try {
        await first.reached;
        deleting = store.deactivateEndpoint(endpointId);
        await queued('transactionid');
      } finally {
        first.release();
      }
      expect(await writing, write).toBeTruthy();
      expect(await deleting).toBe(true);
      expect((await row(messageId)).next, write).toBeNull();
    }
  }, 20_000);

  it('a hand-back and an outcome that meet an uncommitted deletion wait for it and open nothing (T-1992)', async () => {
    const sent = [await send(), await send()];
    const claims = await store.claimDue(2, NOW, ladder);
    const first = held(app, /update notify\.webhook_delivery/);
    const deleting = new PostgresWebhookStore(first.db).deactivateEndpoint(endpointId);
    let giving: Promise<boolean> | undefined;
    let recording: Promise<unknown> | undefined;
    try {
      await first.reached;
      giving = store.giveBack(claims[0]!, later(LEASE));
      recording = store.recordDelivery(claims[1]!, { ...outcome(claims[1]!.messageId), status: 'failed', nextRetryAt: later(LEASE).toISOString() });
      await queued('transactionid');
    } finally {
      first.release();
    }
    expect(await deleting).toBe(true);
    expect(await giving).toBe(false);
    expect(await recording).toMatchObject({ status: 'failed' });
    for (const id of sent) expect((await row(id)).next).toBeNull();
  }, 20_000);
});
