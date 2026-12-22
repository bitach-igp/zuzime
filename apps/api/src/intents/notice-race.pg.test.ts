// T-1872 (TST-NOT-001): two workers on two real connections as `club_app`. PGlite is one connection and cannot show it. Runs
// only when TEST_PG_URL and TEST_PG_URL_APP name a migrated Postgres 16 (CI's `postgres` job).
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '@zuz/domain';
import { NotifySimulator, type Notification, type NotifyPort } from '@zuz/ports';
import { InMemoryIdentityRepository } from '../auth/repository.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import type { Database, QueryResult, SqlClient } from '../db.ts';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import { roundNames, tagTransaction, waitForLockWait } from '../test-pg-wait.ts';
import { NotifyIntentsJob } from './notices.ts';

const url = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = url && appUrl ? describe : describe.skip;

const MIN = 60_000;
/** One millisecond before a ten-minute slot boundary, 11:09 in Israel. */
const NOW = new Date('2026-11-10T09:09:59.999Z');

const deferred = () => {
  let release!: () => void;
  const p = new Promise<void>((r) => (release = r));
  return { p, release };
};

run('the proposal notice under two workers (T-1872)', () => {
  let admin: PgDatabase;
  let a: PgDatabase;
  let b: PgDatabase;
  const members: string[] = [];
  const identity = new InMemoryIdentityRepository();

  beforeAll(() => {
    admin = createPgDatabase(url!);
    a = createPgDatabase(appUrl!);
    b = createPgDatabase(appUrl!);
  });
  // Nothing waiting stays behind for a later round.
  afterEach(async () => {
    await admin.query(`update agent.pending_intent set status = 'rejected' where party_id = any($1::uuid[])`, [members.splice(0)]);
  });
  afterAll(async () => Promise.all([admin.close(), a.close(), b.close()]));

  async function member(): Promise<string> {
    const partyId = uuidv7(NOW);
    members.push(partyId);
    await identity.createUser({ partyId, phone: '+972501234567', status: 'active', roles: [], createdAt: NOW.toISOString() });
    await identity.upsertDevice({ partyId, deviceId: 'd1', firstSeenAt: NOW.toISOString(), lastSeenAt: NOW.toISOString(), pushToken: 'ExponentPushToken[race]' });
    return partyId;
  }

  async function propose(partyId: string): Promise<void> {
    const grantId = randomUUID();
    const clientId = `https://assistant.example/${grantId}`;
    await admin.query(`insert into agent.client (client_id, name, metadata, fetched_at) values ($1, 'Helper', '{}', $2)`, [clientId, NOW]);
    await admin.query(`insert into agent.grant (id, client_id, party_id, scopes, created_at) values ($1, $2, $3, '{}', $4)`, [grantId, clientId, partyId, NOW]);
    await admin.query(`insert into agent.pending_intent (id, grant_id, party_id, kind, payload, status, expires_at) values ($1, $2, $3, 'p2p', '{}', 'pending', $4)`, [randomUUID(), grantId, partyId, new Date(NOW.getTime() + 3_600_000)]);
  }

  /** The job over one side's pool. Other files' members answer as closed, so this file leaves them alone. */
  const job = (db: Database, at: number, port: NotifyPort, beforeClaim: () => Promise<void> = async () => undefined) =>
    new NotifyIntentsJob({
      db,
      flags: new StaticFlags(undefined, { 'mcp.money.propose': true }),
      identity: {
        findUser: async (id) => (members.includes(id) ? identity.findUser(id) : { partyId: id, phone: '', status: 'closed', roles: [], createdAt: NOW.toISOString() }),
        listDevices: async (id) => {
          await beforeClaim();
          return identity.listDevices(id);
        },
      },
      port: () => port,
      clock: () => new Date(NOW.getTime() + at),
    });

  /** One side: its transactions carry `name`, and the first to read `holdKind` markers inside one stops there until released. */
  const side = (base: PgDatabase, name: string, holdKind?: string) => {
    const entered = deferred();
    const gate = deferred();
    let held = false;
    const db: Database = {
      query: (t, p) => base.query(t, p),
      transaction: <T,>(fn: (tx: SqlClient) => Promise<T>) =>
        base.transaction(async (raw) => {
          await tagTransaction(raw, name);
          return fn({
            query: async <R,>(t: string, p?: readonly unknown[]): Promise<QueryResult<R>> => {
              const r = await raw.query<R>(t, p);
              if (!held && holdKind && p?.[0] === holdKind && t.includes('count(*)')) {
                held = true;
                entered.release();
                await gate.p;
              }
              return r;
            },
          });
        }),
    };
    return { db, entered: entered.p, release: gate.release };
  };
  const lockWait = (waiter: string, holder: string) =>
    waitForLockWait(admin, { like: `%'agent-notice:'%`, waiter, holder, event: 'advisory' }).then(
      () => true,
      () => false,
    );

  it('sends one message when two jobs run at once', async () => {
    await propose(await member());
    const sim = new NotifySimulator();
    // Both have read the waiting member before either claims.
    const both = deferred();
    let arrived = 0;
    const meet = async () => {
      if (++arrived === 2) both.release();
      await both.p;
    };
    const [x, y] = await Promise.all([job(a, 0, sim, meet).run(), job(b, 0, sim, meet).run()]);
    expect(x.sent + y.sent).toBe(1);
    expect(sim.sent).toHaveLength(1);
  });

  it('sends one message when the second worker is already in the next slot', async () => {
    await propose(await member());
    const sim = new NotifySimulator();
    const names = roundNames('t1872', 'first', 'second');
    const first = side(a, names.first, 'agent_notice_try');
    const x = job(first.db, 0, sim).run();
    await first.entered; // holds the member lock, limits read, nothing claimed yet
    const y = job(side(b, names.second).db, 1, sim).run();
    const waited = lockWait(names.second, names.first);
    await Promise.race([waited, y]);
    first.release();
    await Promise.all([x, y]);
    expect(sim.sent).toHaveLength(1);
    expect(await waited).toBe(true);
  });

  it('gives one more SMS, not two, to two workers with 2 already counted', async () => {
    const m = await member();
    for (const seq of [1, 2]) await admin.query(`insert into ops.workflow_marker (kind, subject_id, seq, value) values ('agent_notice_sms', $1, $2, $3)`, [m, seq, String(NOW.getTime() - seq * MIN)]);
    const sim = new NotifySimulator();
    const names = roundNames('t1872', 'first', 'second');
    const first = side(a, names.first, 'agent_notice_sms');
    /** Each worker's push stays open until released, then is answered `failed`, so both come to the SMS claim. */
    const slowPush = () => {
      const entered = deferred();
      const gate = deferred();
      const port: NotifyPort = {
        async send(n: Notification, key: string) {
          if (n.channel !== 'push') return sim.send(n, key);
          entered.release();
          await gate.p;
          return { messageId: key, channel: 'push', status: 'failed' };
        },
        getDelivery: (id) => sim.getDelivery(id),
      };
      return { port, entered: entered.p, release: gate.release };
    };
    const one = slowPush();
    const two = slowPush();
    await propose(m);
    const x = job(first.db, 0, one.port).run();
    await one.entered;
    await propose(m); // a later attempt, 11 minutes on, while the first push is still open
    const y = job(side(b, names.second).db, 11 * MIN, two.port).run();
    await two.entered;
    one.release();
    await first.entered; // holds the member lock, SMS counted, not yet claimed
    two.release();
    const waited = lockWait(names.second, names.first);
    await Promise.race([waited, y]);
    first.release();
    await Promise.all([x, y]);
    expect(sim.sent.map((s) => s.channel)).toEqual(['sms']);
    expect(await waited).toBe(true);
  }, 20_000);
});
