// NotifyIntentsJob (T-1872, REQ-AGT-006, REQ-AGT-007, REQ-NOT-001): a member hears that proposals are waiting, by one
// notice that covers all of them, in fixed words, inside per-member limits.
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { uuidv7 } from '@zuz/domain';
import { NotifyError, NotifySimulator, type Notification, type NotifyPort } from '@zuz/ports';
import { InMemoryIdentityRepository } from '../auth/repository.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import type { Database } from '../db.ts';
import { PostgresPreferenceStore } from '../notify/preferences.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { NOTIFY_INTENTS_CYCLE_MS, NotifyIntentsJob } from './notices.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** 11:07 in Israel, three minutes before a ten-minute slot boundary. */
const NOW = new Date('2026-11-10T09:07:00Z');
let now = NOW;
const at = (ms: number) => new Date(NOW.getTime() + ms);

let db: TestDatabase;
let identity: InMemoryIdentityRepository;
let sim: NotifySimulator;
let calls: { n: Notification; key: string }[];
/** Set by a test to answer a send instead of the simulator. */
let answer: ((n: Notification) => Promise<Awaited<ReturnType<NotifyPort['send']>> | undefined>) | undefined;

const port: NotifyPort = {
  async send(n, key) {
    calls.push({ n, key });
    return (await answer?.(n)) ?? sim.send(n, key);
  },
  getDelivery: (id) => sim.getDelivery(id),
};

const job = (over: { db?: Database; flags?: Record<string, boolean>; max?: number; port?: () => NotifyPort | undefined } = {}) =>
  new NotifyIntentsJob({ db: over.db ?? db, flags: new StaticFlags(undefined, over.flags ?? { 'mcp.money.propose': true }), identity, port: over.port ?? (() => port), clock: () => now }, over.max);
const zero = { sent: 0, suppressed: 0, failed: 0, gaveUp: 0, limited: 0 };

let phones = 0;
async function member(o: { phone?: string; token?: string | null; seen?: Date; status?: 'active' | 'closed' } = {}): Promise<string> {
  const partyId = uuidv7(NOW);
  phones += 1;
  await identity.createUser({ partyId, phone: o.phone ?? `+97250${String(1_000_000 + phones)}`, status: o.status ?? 'active', roles: [], createdAt: NOW.toISOString() });
  if (o.token !== null) {
    const seen = (o.seen ?? NOW).toISOString();
    await identity.upsertDevice({ partyId, deviceId: 'd1', firstSeenAt: seen, lastSeenAt: seen, pushToken: o.token ?? `ExponentPushToken[t${phones}]` });
  }
  return partyId;
}

async function grant(partyId: string, o: { grant?: 'active' | 'revoked'; client?: 'active' | 'blocked'; name?: string } = {}): Promise<string> {
  const id = uuidv7(NOW);
  const clientId = `https://assistant.example/${id}`;
  await db.query(`insert into agent.client (client_id, name, metadata, fetched_at, status) values ($1, $2, '{}', $3, $4)`, [clientId, o.name ?? 'Helper', NOW, o.client ?? 'active']);
  await db.query(`insert into agent.grant (id, client_id, party_id, scopes, status, created_at) values ($1, $2, $3, '{}', $4, $5)`, [id, clientId, partyId, o.grant ?? 'active', NOW]);
  return id;
}

async function propose(partyId: string, o: { grantId?: string; kind?: 'p2p' | 'load' | 'limit_change'; payload?: Record<string, unknown>; status?: string; expiresAt?: Date } = {}): Promise<string> {
  const id = uuidv7(now);
  await db.query(`insert into agent.pending_intent (id, grant_id, party_id, kind, payload, status, expires_at) values ($1, $2, $3, $4, $5, $6, $7)`, [
    id,
    o.grantId ?? (await grant(partyId)),
    partyId,
    o.kind ?? 'p2p',
    JSON.stringify(o.payload ?? {}),
    o.status ?? 'pending',
    o.expiresAt ?? new Date(now.getTime() + DAY),
  ]);
  return id;
}

const sentTo = () => sim.sent.map((s) => s.channel);
const markers = async (kind: string) => (await db.query<{ n: number }>('select count(*)::int as n from ops.workflow_marker where kind = $1', [kind])).rows[0]!.n;

/** `db` with a hook on every statement, inside transactions too. */
const hooked = (hook: (text: string, params: readonly unknown[], inTx: boolean) => void): Database => {
  const wrap = (c: Pick<Database, 'query'>, inTx: boolean): Pick<Database, 'query'> => ({
    query: async <R>(text: string, params?: readonly unknown[]) => {
      hook(text, params ?? [], inTx);
      return c.query<R>(text, params);
    },
  });
  return { ...wrap(db, false), transaction: (fn) => db.transaction((tx) => fn(wrap(tx, true))) };
};

beforeAll(async () => {
  db = await createTestDatabase();
}, 60_000);
afterAll(async () => db.close());
beforeEach(async () => {
  await db.query('truncate agent.pending_intent, agent.call, agent.grant, agent.client, ops.workflow_marker, notify.preference cascade');
  identity = new InMemoryIdentityRepository();
  sim = new NotifySimulator();
  calls = [];
  answer = undefined;
  now = NOW;
});

describe('the proposal notice job (TST-AGT-006, TST-NOT-001)', () => {
  it('sends one push for a waiting proposal, in fixed words, and nothing on the next run', async () => {
    expect(NOTIFY_INTENTS_CYCLE_MS).toBe(MIN);
    const m = await member();
    await propose(m);
    expect(await job().run()).toEqual({ ...zero, sent: 1 });
    expect(calls).toEqual([{ n: { channel: 'push', to: expect.any(String), template: 'agent.intent', locale: 'en', data: {}, category: 'money' }, key: `agent-notice:${createHash('sha256').update(m).digest('hex')}:${Math.floor(NOW.getTime() / (10 * MIN))}:push` }]);
    now = at(HOUR);
    expect(await job().run()).toEqual(zero);
    expect(calls).toHaveLength(1);
  });

  it('sends the same words for every kind, and takes a card purchase that has no grant', async () => {
    for (const [kind, payload] of [['p2p', {}], ['load', {}], ['limit_change', { action: 'unfreeze' }]] as const) await propose(await member(), { kind, payload });
    await propose(await member(), { grantId: uuidv7(NOW), kind: 'limit_change', payload: { action: 'agent_purchase' } });
    expect(await job().run()).toEqual({ ...zero, sent: 4 });
    expect(new Set(calls.map((c) => JSON.stringify([c.n.template, c.n.data, c.n.category]))).size).toBe(1);
  });

  it('sends nothing for a proposal that cannot be approved or a closed account', async () => {
    for (const status of ['approved', 'rejected', 'expired']) await propose(await member(), { status });
    await propose(await member(), { expiresAt: NOW });
    const revoked = await member();
    await propose(revoked, { grantId: await grant(revoked, { grant: 'revoked' }) });
    const blocked = await member();
    await propose(blocked, { grantId: await grant(blocked, { client: 'blocked' }) });
    await propose(await member(), { grantId: uuidv7(NOW) }); // no grant row, not a card purchase
    await propose(await member({ status: 'closed' }));
    expect(await job().run()).toEqual(zero);
    expect(calls).toEqual([]);
  });

  it('queries nothing with all three flags off, and each flag alone turns it on', async () => {
    await propose(await member());
    const none = hooked(() => {
      throw new Error('queried');
    });
    expect(await job({ db: none, flags: {} }).run()).toEqual(zero);
    expect(await job({ flags: {}, port: () => port }).run()).toEqual(zero);
    expect(calls).toEqual([]);
    for (const flag of ['mcp.write.enabled', 'mcp.money.propose', 'card.agentic']) {
      await propose(await member());
      expect((await job({ flags: { [flag]: true } }).run()).sent).toBeGreaterThan(0);
    }
  });

  it('sends nothing and claims nothing with no notify binding', async () => {
    await propose(await member());
    expect(await job({ port: () => undefined }).run()).toEqual(zero);
    expect(await markers('agent_notice_try')).toBe(0);
  });

  it('sends one SMS with no push device, a stale one, or a push refused at once', async () => {
    await propose(await member({ token: null }));
    await propose(await member({ seen: at(-91 * DAY) }));
    await propose(await member({ token: 'ExponentPushToken[refused]' }));
    answer = async (n) => (n.to === 'ExponentPushToken[refused]' ? { messageId: 'x', channel: n.channel, status: 'failed', failureCode: 'INVALID_RECIPIENT' } : undefined);
    expect(await job().run()).toEqual({ ...zero, sent: 3 });
    expect(sentTo()).toEqual(['sms', 'sms', 'sms']);
  });

  it('sends a push to the most recently seen device seen within 90 days', async () => {
    const m = await member({ seen: at(-89 * DAY), token: 'ExponentPushToken[older]' });
    await identity.upsertDevice({ partyId: m, deviceId: 'd2', firstSeenAt: NOW.toISOString(), lastSeenAt: NOW.toISOString(), pushToken: 'ExponentPushToken[newer]' });
    await propose(m);
    await job().run();
    expect(calls.map((c) => c.n.to)).toEqual(['ExponentPushToken[newer]']);
  });

  it('gives up after 3 failed attempts for a member with no phone and no token', async () => {
    await propose(await member({ token: null, phone: '' }));
    for (const [i, gaveUp] of [[0, 0], [1, 0], [2, 1]] as const) {
      now = at(i * 11 * MIN);
      expect(await job().run()).toEqual({ ...zero, failed: 1, gaveUp });
    }
    now = at(HOUR);
    expect(await job().run()).toEqual(zero);
    expect(await markers('agent_notice_try')).toBe(3);
  });

  /** 23:30 and 07:00 in Israel, inside and at the end of the default quiet hours. */
  const NIGHT = new Date('2026-11-10T21:30:00Z');
  const MORNING = new Date('2026-11-11T05:00:00Z');
  const failed = async (n: Notification) => ({ messageId: 'x', channel: n.channel, status: 'failed' as const });
  const down = async (): Promise<never> => {
    throw new NotifyError('PROVIDER_UNAVAILABLE', 'down');
  };
  const pushFails = async (n: Notification) => (n.channel === 'push' ? failed(n) : undefined);

  it('sends the push at once in quiet hours', async () => {
    now = NIGHT;
    await propose(await member());
    expect(await job().run()).toEqual({ ...zero, sent: 1 });
    expect(calls.map((c) => c.n.channel)).toEqual(['push']);
    now = MORNING;
    expect(await job().run()).toEqual(zero);
    expect(calls).toHaveLength(1);
  });

  it('claims nothing in quiet hours for a member with no usable push, and sends one SMS when they end', async () => {
    now = NIGHT;
    const smsOnly = await member();
    await new PostgresPreferenceStore(db).set(smsOnly, { channels: { money: ['sms'] } }, NOW);
    for (const m of [await member({ token: null }), await member({ seen: new Date(NIGHT.getTime() - 91 * DAY) }), smsOnly]) await propose(m);
    expect(await job().run()).toEqual(zero);
    expect(calls).toEqual([]);
    expect(await markers('agent_notice_try')).toBe(0);
    now = MORNING;
    expect(await job().run()).toEqual({ ...zero, sent: 3 });
    expect(sentTo()).toEqual(['sms', 'sms', 'sms']);
  });

  it('follows New York time for a +1 member who chose no zone, on one read of the account (T-2010)', async () => {
    const m = await member({ token: null, phone: '+12125552010' });
    const find = identity.findUser.bind(identity);
    let reads = 0;
    identity.findUser = (id) => ((reads += 1), find(id));
    await propose(m, { expiresAt: at(5 * DAY) });
    now = new Date('2026-11-11T04:30:00Z'); // 23:30 in New York
    expect(await job().run()).toEqual(zero);
    expect(reads).toBe(1);
    now = new Date('2026-11-11T11:59:00Z');
    expect(await job().run()).toEqual(zero);
    now = new Date('2026-11-11T12:00:00Z'); // 07:00
    expect(await job().run()).toEqual({ ...zero, sent: 1 });
    now = new Date('2026-11-11T22:00:00Z'); // 17:00, and midnight in Israel
    await propose(m, { expiresAt: at(5 * DAY) });
    expect(await job().run()).toEqual({ ...zero, sent: 1 });
    expect(sentTo()).toEqual(['sms', 'sms']);
  });

  it('sends no SMS after a push refused in quiet hours, tries no more that night, and sends one message when they end', async () => {
    now = NIGHT;
    await propose(await member());
    answer = pushFails;
    expect(await job().run()).toEqual({ ...zero, failed: 1 });
    expect(await markers('agent_notice_sms')).toBe(0);
    for (let t = NIGHT.getTime() + 10 * MIN; t < MORNING.getTime(); t += 10 * MIN) {
      now = new Date(t);
      expect(await job().run()).toEqual(zero);
    }
    expect(calls.map((c) => c.n.channel)).toEqual(['push']);
    now = MORNING;
    expect(await job().run()).toEqual({ ...zero, sent: 1 });
    expect(sentTo()).toEqual(['sms']);
    now = new Date(MORNING.getTime() + HOUR);
    expect(await job().run()).toEqual(zero);
  });

  it('keeps the other two attempts for the morning after a night of failed runs', async () => {
    now = NIGHT;
    await propose(await member({ phone: '' }));
    answer = failed;
    for (let t = NIGHT.getTime(); t < MORNING.getTime(); t += 10 * MIN) {
      now = new Date(t);
      await job().run();
    }
    expect(calls).toHaveLength(1);
    for (const [i, gaveUp] of [[0, 0], [1, 1]] as const) {
      now = new Date(MORNING.getTime() + i * 11 * MIN);
      expect(await job().run()).toEqual({ ...zero, failed: 1, gaveUp });
    }
    expect(calls).toHaveLength(3);
  });

  /** A first push refused at 23:30, then a second proposal at 23:41. */
  const refusedThenAnother = async (): Promise<string> => {
    now = NIGHT;
    const m = await member({ phone: '' });
    await propose(m);
    answer = failed;
    expect(await job().run()).toEqual({ ...zero, failed: 1 });
    answer = undefined;
    now = new Date(NIGHT.getTime() + 11 * MIN);
    await propose(m);
    return m;
  };
  const oneMessageCoversBoth = async (): Promise<void> => {
    now = MORNING;
    expect(await job().run()).toEqual({ ...zero, sent: 1 });
    expect(await markers('agent_intent_notice')).toBe(2);
    now = new Date(MORNING.getTime() + HOUR);
    expect(await job().run()).toEqual(zero);
    expect(sim.sent).toHaveLength(1);
  };

  it('holds a later proposal after a refused push at night, though the channel would now not answer, and sends one message for both', async () => {
    await refusedThenAnother();
    answer = down;
    expect(await job().run()).toEqual(zero);
    expect(calls).toHaveLength(1);
    expect(await markers('agent_notice_try')).toBe(1);
    answer = undefined;
    await oneMessageCoversBoth();
  });

  it('holds a later proposal after a refused push at night, so a stopped run cannot part the two', async () => {
    await refusedThenAnother();
    const crashing = hooked((_t, params) => {
      if (params[0] === 'agent_intent_notice') throw new Error('crash');
    });
    expect(await job({ db: crashing }).run()).toEqual(zero);
    expect(calls).toHaveLength(1);
    await oneMessageCoversBoth();
  });

  it('makes no more attempts that night after a refused push, however many proposals arrive, then sends one message', async () => {
    const m = await refusedThenAnother();
    for (let i = 0; i < 3; i += 1) {
      now = new Date(NIGHT.getTime() + (i + 2) * 11 * MIN);
      await propose(m);
      expect(await job().run()).toEqual(zero);
    }
    expect(await markers('agent_notice_try')).toBe(1);
    now = MORNING;
    expect(await job().run()).toEqual({ ...zero, sent: 1 });
    expect(await markers('agent_intent_notice')).toBe(5);
    expect(calls).toHaveLength(2);
  });

  it('gives a proposal that arrives after an unknown outcome at night its own push, and never repeats the first', async () => {
    now = NIGHT;
    const m = await member();
    await propose(m);
    answer = down;
    expect(await job().run()).toEqual({ ...zero, failed: 1 });
    answer = undefined;
    now = new Date(NIGHT.getTime() + 11 * MIN);
    await propose(m);
    expect(await job().run()).toEqual({ ...zero, sent: 1 });
    expect(await markers('agent_intent_notice')).toBe(1);
    now = MORNING;
    expect(await job().run()).toEqual(zero);
    expect(calls).toHaveLength(2);
  });

  it('sends an SMS at 22:59 and at 07:00, and none at 23:00 or 06:59', async () => {
    for (const [time, sent] of [['2026-11-10T20:59:00Z', 1], ['2026-11-10T21:00:00Z', 0], ['2026-11-11T04:59:00Z', 0], ['2026-11-11T05:00:00Z', 1]] as const) {
      await db.query('truncate agent.pending_intent, ops.workflow_marker cascade');
      now = new Date(time);
      await propose(await member({ token: null }));
      expect((await job().run()).sent, time).toBe(sent);
    }
  });

  it('tries a refused proposal again at 22:59 and at 07:00, and not at 23:00 or 06:59', async () => {
    for (const [time, tried] of [['2026-11-10T20:59:00Z', 1], ['2026-11-10T21:00:00Z', 0], ['2026-11-11T04:59:00Z', 0], ['2026-11-11T05:00:00Z', 1]] as const) {
      await db.query('truncate agent.pending_intent, ops.workflow_marker cascade');
      now = new Date('2026-11-10T20:40:00Z'); // 22:40
      await propose(await member({ phone: '' }));
      answer = failed;
      await job().run();
      answer = undefined;
      now = new Date(time);
      expect((await job().run()).sent, time).toBe(tried);
    }
  });

  it('sends no SMS when quiet hours begin while the push is being refused, and sends it when they end', async () => {
    now = new Date('2026-11-10T20:59:00Z'); // 22:59
    await propose(await member());
    answer = async (n) => {
      now = new Date('2026-11-10T21:00:01Z');
      return pushFails(n);
    };
    expect(await job().run()).toEqual({ ...zero, failed: 1 });
    expect(await markers('agent_notice_sms')).toBe(0);
    expect(sim.sent).toEqual([]);
    answer = pushFails;
    now = MORNING;
    expect(await job().run()).toEqual({ ...zero, sent: 1 });
    expect(sentTo()).toEqual(['sms']);
  });

  it('leaves the SMS to a later run when quiet hours end while a night push is being refused', async () => {
    now = new Date('2026-11-11T04:59:00Z'); // 06:59
    await propose(await member());
    answer = async (n) => {
      now = new Date('2026-11-11T05:00:01Z');
      return pushFails(n);
    };
    expect(await job().run()).toEqual({ ...zero, failed: 1 });
    expect(await markers('agent_notice_sms')).toBe(0);
    answer = pushFails;
    now = new Date('2026-11-11T05:10:00Z');
    expect(await job().run()).toEqual({ ...zero, sent: 1 });
    expect(sentTo()).toEqual(['sms']);
  });

  it('asks for no SMS when quiet hours begin before a member with no push is reached', async () => {
    now = new Date('2026-11-10T20:59:00Z');
    await propose(await member({ token: null }));
    const slow = hooked((_t, params) => {
      if (params[0] === 'agent_intent_notice_try') now = new Date('2026-11-10T21:00:01Z');
    });
    expect(await job({ db: slow }).run()).toEqual({ ...zero, failed: 1 });
    expect(calls).toEqual([]);
    now = MORNING;
    expect(await job().run()).toEqual({ ...zero, sent: 1 });
  });

  it('marks the waiting proposals finished for a member who turned money messages off', async () => {
    const m = await member();
    await new PostgresPreferenceStore(db).set(m, { optOut: ['money'] }, NOW);
    await propose(m);
    await propose(m);
    expect(await job().run()).toEqual({ ...zero, suppressed: 1 });
    await new PostgresPreferenceStore(db).set(m, { optOut: [] }, NOW);
    expect(await job().run()).toEqual(zero);
    expect(calls).toEqual([]);
  });

  it('keeps to the channels the member allows', async () => {
    const prefs = new PostgresPreferenceStore(db);
    const smsOnly = await member();
    await prefs.set(smsOnly, { channels: { money: ['sms'] } }, NOW);
    const neither = await member();
    await prefs.set(neither, { channels: { money: ['email'] } }, NOW);
    await propose(smsOnly);
    await propose(neither);
    expect(await job().run()).toEqual({ ...zero, sent: 1, suppressed: 1 });
    expect(sentTo()).toEqual(['sms']);
  });

  it('covers 60 proposals from two assistants with one notice, and holds the next for 10 minutes', async () => {
    const m = await member();
    const grants = [await grant(m), await grant(m)];
    for (let i = 0; i < 60; i += 1) await propose(m, { grantId: grants[i % 2]! });
    expect(await job().run()).toEqual({ ...zero, sent: 1 });
    expect(await markers('agent_intent_notice')).toBe(60);
    now = at(5 * MIN); // the next slot already
    await propose(m);
    expect(await job().run()).toEqual({ ...zero, limited: 1 });
    now = at(10 * MIN - 1);
    expect(await job().run()).toEqual({ ...zero, limited: 1 });
    now = at(10 * MIN);
    expect(await job().run()).toEqual({ ...zero, sent: 1 });
    expect(calls).toHaveLength(2);
  });

  it('makes at most 10 attempts for a member in 24 hours', async () => {
    const m = await member();
    for (let i = 0; i < 10; i += 1) {
      now = at(i * 11 * MIN);
      await propose(m);
      expect((await job().run()).sent).toBe(1);
    }
    now = at(2 * HOUR);
    await propose(m);
    expect(await job().run()).toEqual({ ...zero, limited: 1 });
    now = at(DAY - 1);
    expect(await job().run()).toEqual({ ...zero, limited: 1 });
    now = at(DAY);
    expect(await job().run()).toEqual({ ...zero, sent: 1 });
    expect(calls).toHaveLength(11);
  });

  it('sends at most 3 SMS to a member in 24 hours, and finishes what only that limit holds', async () => {
    const m = await member({ token: null });
    for (let i = 0; i < 3; i += 1) {
      now = at(i * 11 * MIN);
      await propose(m);
      expect((await job().run()).sent).toBe(1);
    }
    now = at(HOUR);
    await propose(m);
    expect(await job().run()).toEqual({ ...zero, limited: 1 });
    now = at(2 * HOUR);
    expect(await job().run()).toEqual(zero);
    expect(calls).toHaveLength(3);
    now = at(DAY);
    await propose(m);
    expect(await job().run()).toEqual({ ...zero, sent: 1 });
    expect(calls).toHaveLength(4);
  });

  /** A member with the simulator's outage number, for whom it is day. */
  const outage = async (): Promise<string> => {
    const m = await member({ token: null, phone: '+15550000001' });
    await new PostgresPreferenceStore(db).set(m, { timeZone: 'Asia/Jerusalem' }, NOW);
    return m;
  };

  it('counts a failed SMS against the SMS limit', async () => {
    const m = await outage();
    for (let i = 0; i < 3; i += 1) {
      now = at(i * 11 * MIN);
      await propose(m);
      await job().run();
    }
    now = at(HOUR);
    await propose(m);
    await job().run();
    expect(calls).toHaveLength(3);
  });

  it('retries a failed push whose SMS fallback is at the limit', async () => {
    const m = await member({ token: null });
    for (let i = 0; i < 3; i += 1) {
      now = at(i * 11 * MIN);
      await propose(m);
      await job().run();
    }
    now = at(HOUR);
    await identity.upsertDevice({ partyId: m, deviceId: 'd1', firstSeenAt: now.toISOString(), lastSeenAt: now.toISOString(), pushToken: 'ExponentPushToken[late]' });
    answer = async (n) => ({ messageId: 'x', channel: n.channel, status: 'failed' });
    await propose(m);
    expect(await job().run()).toEqual({ ...zero, failed: 1 });
    answer = undefined;
    now = at(HOUR + 11 * MIN);
    expect(await job().run()).toEqual({ ...zero, sent: 1 });
  });

  it('reads on past a member at a limit and serves the next', async () => {
    const limited = await member();
    await propose(limited, { expiresAt: at(2 * HOUR) });
    await job().run();
    await propose(limited, { expiresAt: at(2 * HOUR) });
    await propose(await member());
    expect(await job({ max: 1 }).run()).toEqual({ ...zero, sent: 1, limited: 1 });
  });

  it('serves up to the run cap, soonest deadline first', async () => {
    const later = await member({ token: 'ExponentPushToken[later]' });
    const sooner = await member({ token: 'ExponentPushToken[sooner]' });
    await propose(later, { expiresAt: at(5 * HOUR) });
    await propose(sooner, { expiresAt: at(4 * HOUR) });
    expect(await job({ max: 1 }).run()).toEqual({ ...zero, sent: 1 });
    expect(calls.map((c) => c.n.to)).toEqual(['ExponentPushToken[sooner]']);
  });

  it('is not held up by 200 members with no usable push in quiet hours', async () => {
    now = new Date('2026-11-10T21:30:00Z');
    await db.query(
      `insert into agent.pending_intent (id, grant_id, party_id, kind, payload, status, expires_at)
       select gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'limit_change', '{"action":"agent_purchase"}', 'pending', $1::timestamptz from generate_series(1, 200)`,
      [new Date(now.getTime() + HOUR)],
    );
    await propose(await member());
    expect(await job().run()).toEqual({ ...zero, sent: 1 });
  }, 60_000);

  it('writes in Hebrew for a Hebrew member, and in English when the language cannot be read', async () => {
    const m = await member();
    await new PostgresPreferenceStore(db).set(m, { language: 'he' }, NOW);
    await propose(m);
    await job().run();
    now = at(11 * MIN);
    await propose(m);
    const broken = hooked((text, _p, inTx) => {
      expect(inTx && text.includes('legal.consent')).toBe(false);
      if (text.includes('legal.consent')) throw new Error('read failed');
    });
    await job({ db: broken }).run();
    expect(calls.map((c) => c.n.locale)).toEqual(['he', 'en']);
  });

  it('sends one message when two jobs race over one member', async () => {
    await propose(await member());
    const [a, b] = await Promise.all([job().run(), job().run()]);
    expect(a.sent + b.sent).toBe(1);
    expect(calls).toHaveLength(1);
  });

  it('takes the member lock before it reads the limits, for the attempt and for the SMS', async () => {
    await propose(await member({ token: null }));
    const inTx: string[] = [];
    await job({ db: hooked((text, _p, tx) => void (tx && inTx.push(text))) }).run();
    const locks = inTx.flatMap((t, i) => (t.includes('pg_advisory_xact_lock') ? [i] : []));
    expect(locks).toHaveLength(2);
    expect(locks[0]).toBe(0);
    expect(inTx[locks[1]! + 1]).toContain('count(*)');
  });

  it('sends nothing more after a crash between the send and its marker', async () => {
    await propose(await member());
    const crashing = hooked((_t, params) => {
      if (params[0] === 'agent_intent_notice') throw new Error('crash');
    });
    expect(await job({ db: crashing }).run()).toEqual({ ...zero, failed: 1 });
    now = at(HOUR);
    expect(await job().run()).toEqual(zero);
    expect(calls).toHaveLength(1);
  });

  it('never repeats an attempt that ended in an unexpected error, and sends no SMS after it', async () => {
    await propose(await member());
    answer = async () => {
      throw new Error('socket');
    };
    expect(await job().run()).toEqual({ ...zero, failed: 1 });
    answer = undefined;
    now = at(HOUR);
    expect(await job().run()).toEqual(zero);
    expect(calls).toHaveLength(1);
  });

  it('sends once after a definite failure answered twice', async () => {
    await propose(await member({ phone: '' }));
    let failures = 2;
    answer = async (n) => (failures-- > 0 ? { messageId: 'x', channel: n.channel, status: 'failed' } : undefined);
    expect(await job().run()).toEqual({ ...zero, failed: 1 });
    now = at(11 * MIN);
    expect(await job().run()).toEqual({ ...zero, failed: 1 });
    now = at(22 * MIN);
    expect(await job().run()).toEqual({ ...zero, sent: 1 });
    now = at(HOUR);
    expect(await job().run()).toEqual(zero);
    expect(sim.sent).toHaveLength(1);
  });

  it('takes a refusal of the message or the channel as definite, and falls back to SMS', async () => {
    for (const code of ['VALIDATION_FAILED', 'UNSUPPORTED_CHANNEL'] as const) {
      await propose(await member());
      answer = async (n) => {
        if (n.channel === 'push') throw new NotifyError(code, 'refused');
        return undefined;
      };
      expect(await job().run()).toEqual({ ...zero, sent: 1 });
    }
    expect(sentTo()).toEqual(['sms', 'sms']);
  });

  it('sends no SMS and never repeats after a push that was accepted and then answered PROVIDER_UNAVAILABLE', async () => {
    await propose(await member());
    answer = async (n) => {
      await sim.send(n, 'accepted-push');
      throw new NotifyError('PROVIDER_UNAVAILABLE', 'response lost');
    };
    expect(await job().run()).toEqual({ ...zero, failed: 1 });
    answer = undefined;
    now = at(HOUR);
    expect(await job().run()).toEqual(zero);
    expect(sentTo()).toEqual(['push']);
    expect(calls).toHaveLength(1);
    expect(await markers('agent_notice_failed')).toBe(0);
  });

  it('never repeats an SMS whose outcome is unknown', async () => {
    await propose(await outage());
    expect(await job().run()).toEqual({ ...zero, failed: 1 });
    now = at(HOUR);
    expect(await job().run()).toEqual(zero);
    expect(calls).toHaveLength(1);
  });

  it('stops a run after 5 unknown outcomes in a row and leaves the rest for the next one', async () => {
    for (let i = 0; i < 7; i += 1) await propose(await member());
    answer = down;
    expect(await job().run()).toEqual({ ...zero, failed: 5 });
    expect(calls).toHaveLength(5);
    expect(await markers('agent_notice_try')).toBe(5);
    answer = undefined;
    expect(await job().run()).toEqual({ ...zero, sent: 2 });
  });

  it('starts the count of unknown outcomes again after an answer', async () => {
    for (let i = 0; i < 9; i += 1) await propose(await member(), { expiresAt: at((i + 1) * HOUR) });
    let n = 0;
    answer = async () => (++n === 5 ? undefined : down());
    expect(await job().run()).toEqual({ ...zero, sent: 1, failed: 8 });
    expect(calls).toHaveLength(9);
  });

  it('a member the port was never asked about does not start that count again', async () => {
    for (let i = 0; i < 8; i += 1) await propose(await member(i === 2 ? { token: null, phone: '' } : {}), { expiresAt: at((i + 1) * HOUR) });
    answer = down;
    expect(await job().run()).toEqual({ ...zero, failed: 6 });
    expect(calls).toHaveLength(5);
  });

  it('counts an attempt that did not end towards the run cap', async () => {
    for (let i = 0; i < 3; i += 1) await propose(await member());
    answer = down;
    expect(await job({ max: 2 }).run()).toEqual({ ...zero, failed: 2 });
    expect(calls).toHaveLength(2);
  });

  it('goes on to the next member when one fails', async () => {
    const bad = await member();
    await propose(bad, { expiresAt: at(HOUR) });
    await propose(await member());
    const find = identity.findUser.bind(identity);
    identity.findUser = async (id) => {
      if (id === bad) throw new Error('read failed');
      return find(id);
    };
    expect(await job({ max: 1 }).run()).toEqual({ ...zero, sent: 1, failed: 1 });
  });

  it('passes no proposal, merchant or assistant text to the channel, and no phone or token to the report', async () => {
    const m = await member({ token: 'ExponentPushToken[secret]', phone: '+972501234567' });
    const grantId = await grant(m, { name: 'CLIENT-TEXT' });
    await propose(m, { grantId, payload: { note: 'NOTE-TEXT https://x.example', amount: { minor: '98765', currency: 'ILS' } } });
    await propose(m, { grantId: uuidv7(NOW), kind: 'limit_change', payload: { action: 'agent_purchase', merchantName: 'MERCHANT-TEXT' } });
    answer = async (n) => (n.channel === 'push' ? { messageId: 'x', channel: 'push', status: 'failed' } : undefined);
    const report = await job().run();
    expect(calls).toHaveLength(2);
    for (const c of calls) {
      expect(c.n.data).toEqual({});
      expect(JSON.stringify(c)).not.toMatch(/CLIENT-TEXT|NOTE-TEXT|MERCHANT-TEXT|98765|https/);
    }
    expect(JSON.stringify(report)).not.toMatch(/972501234567|ExponentPushToken/);
  });
});
