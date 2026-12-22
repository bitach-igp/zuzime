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
});
