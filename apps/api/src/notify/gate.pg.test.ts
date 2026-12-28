// T-1851 (REQ-NOT-001): `NoticeGate.release` on real Postgres, connected as `club_app`: two workers share the queue and no transaction is open while the
// provider is asked. Runs only when TEST_PG_URL (owner) and TEST_PG_URL_APP (`club_app`) name a migrated Postgres 16; CI's `postgres` job runs it.
// No other test file writes `notify.queued_notice` there, so this one empties it.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import type { Notification, NotifyPort } from '@zuz/ports';
import type { Database } from '../db.ts';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import { NoticeGate, type GateNotice } from './gate.ts';

const url = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = url && appUrl ? describe : describe.skip;

const NIGHT = new Date('2026-11-01T21:30:00Z'); // 23:30 in Israel
const MORNING = new Date('2026-11-02T05:00:00Z'); // 07:00
const TEST_MS = 30_000;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

run('T-1851 NoticeGate on real Postgres as club_app', () => {
  let app: PgDatabase;
  let admin: PgDatabase;
  /** The key of each message asked for, by whichever gate; the provider remembers none. */
  let asked: string[];
  let duringSend: () => Promise<void>;
  const port: NotifyPort = {
    send: async (n: Notification, key: string) => {
      asked.push(key);
      await duringSend();
      return { messageId: `m-${asked.length}`, channel: n.channel, status: 'sent' };
    },
    getDelivery: () => Promise.reject(new Error('not used')),
  };
  const identity = {
    findUser: async (partyId: string) => ({ partyId, phone: '+972501234567', status: 'active' as const, roles: [], createdAt: NIGHT.toISOString() }),
    listDevices: async () => [],
  };
  /** The members whose number is on the opt-out list; the number itself is the same for everyone here. */
  const LISTED = '+972507654321';
  const optedOut = new Set<string>();
  const members = { ...identity, findUser: async (partyId: string) => ({ ...(await identity.findUser(partyId)), ...(optedOut.has(partyId) ? { phone: LISTED } : {}) }) };
  const optOuts = { isOptedOut: async (phone: string) => (await sleep(5), phone === LISTED) };
  const gate = (db: Database = app) => new NoticeGate({ db, identity: members, port, optOuts, clock: () => new Date(0) });
  const notice: GateNotice = { channel: 'sms', template: 'money.p2p_received', category: 'money', data: { transferId: uuidv7() }, amount: money(500n, 'USD') };
  const queue = async (n: number): Promise<string[]> => {
    const keys = Array.from({ length: n }, () => `pg-${uuidv7()}`);
    for (const key of keys) expect(await gate().send(uuidv7(), notice, key, NIGHT)).toMatchObject({ action: 'queued' });
    return keys;
  };

  beforeAll(async () => {
    app = createPgDatabase(appUrl!, { max: 6, statementTimeoutMs: 10_000 });
    admin = createPgDatabase(url!, { max: 2 });
    expect((await app.query<{ u: string }>('select current_user as u')).rows[0]!.u).toBe('club_app');
  }, TEST_MS);
  afterAll(async () => {
    await admin.query('truncate notify.queued_notice');
    await app.close();
    await admin.close();
  }, TEST_MS);
  beforeEach(async () => {
    await admin.query('truncate notify.queued_notice');
    asked = [];
    duringSend = () => sleep(5);
  }, TEST_MS);

  const ENDED = new Date('2026-06-01T00:00:00Z');
  const daysAfter = (n: number) => new Date(ENDED.getTime() + n * 86_400_000);
  /** `n` rows as they stand after an end at `doneAt`, or still queued with none. */
  const insert = async (n: number, state: 'queued' | 'sent' | 'dropped', doneAt: Date | null): Promise<string[]> => {
    const r = await admin.query<{ id: string }>(
      `insert into notify.queued_notice (id, party_id, channel, template, category, data, idempotency_key, release_at, give_up_at, state, done_at, created_at)
       select i, gen_random_uuid(), 'sms', 'a.b', 'money', '{}', 'pg-' || i, $2, $2, $3::notify.notice_state, $4, $2
         from (select gen_random_uuid() as i from generate_series(1, $1::int)) g returning id`,
      [n, ENDED, state, doneAt],
    );
    return r.rows.map((x) => x.id);
  };
  const ids = async () => (await admin.query<{ id: string }>('select id from notify.queued_notice')).rows.map((r) => r.id).sort();

  it('a purge deletes at most 500 notices that ended more than 90 days ago, and keeps the younger and the queued (T-2175)', async () => {
    await insert(300, 'sent', ENDED);
    await insert(201, 'dropped', ENDED);
    const kept = [...(await insert(1, 'sent', daysAfter(1))), ...(await insert(1, 'dropped', daysAfter(30))), ...(await insert(1, 'queued', null))].sort();
    // The first to be young enough to stay ended exactly 90 days before this time.
    const now = daysAfter(91);
    expect(await gate().purge(now)).toBe(500);
    expect(await gate().purge(now)).toBe(1);
    expect(await gate().purge(now)).toBe(0);
    expect(await ids()).toEqual(kept);
  }, TEST_MS);

  it('the database refuses to delete a queued notice, whatever its age, and lets a finished one go (T-2175)', async () => {
    const [queued] = await insert(1, 'queued', null);
    const [sent] = await insert(1, 'sent', ENDED);
    for (const db of [app, admin]) await expect(db.query('delete from notify.queued_notice where id = $1', [queued])).rejects.toThrow('a queued notice is never deleted');
    // One statement over both deletes neither.
    await expect(app.query('delete from notify.queued_notice')).rejects.toThrow('a queued notice is never deleted');
    expect(await ids()).toEqual([queued, sent].sort());
    expect((await app.query('delete from notify.queued_notice where id = $1', [sent])).rowCount).toBe(1);
  }, TEST_MS);

  it('two releases at once send each notice once', async () => {
    const keys = await queue(40);
    const [a, b] = await Promise.all([gate().release(MORNING, 100), gate().release(MORNING, 100)]);
    expect([...asked].sort()).toEqual([...keys].sort());
    expect(a.length).toBeGreaterThan(0);
    expect(b.length).toBeGreaterThan(0);
    expect([...a, ...b].every((r) => r.outcome === 'sent')).toBe(true);
    expect(await gate().release(MORNING, 100)).toEqual([]);
    const left = await admin.query<{ n: number }>(`select count(*)::int as n from notify.queued_notice where state <> 'sent' or data <> '{}' or amount_minor is not null`);
    expect(left.rows[0]!.n).toBe(0);
  }, TEST_MS);

  it('two releases at once over one opted-out and one open notice give one drop and one send (T-2007)', async () => {
    const [off, open] = [uuidv7(), uuidv7()];
    optedOut.add(off);
    const request: GateNotice = { ...notice, template: 'p2p.request_received', data: { requestId: uuidv7() } };
    const keys = { [off]: `pg-${uuidv7()}`, [open]: `pg-${uuidv7()}` };
    for (const p of [off, open]) expect(await gate().send(p, request, keys[p]!, NIGHT)).toMatchObject({ action: 'queued' });
    const [a, b] = await Promise.all([gate().release(MORNING, 1), gate().release(MORNING, 1)]);
    expect([a.length, b.length]).toEqual([1, 1]);
    expect([...a, ...b].map((r) => r.outcome).sort()).toEqual(['dropped', 'sent']);
    expect(asked).toEqual([keys[open]]);
    const left = await admin.query<{ state: string; data: unknown; amount_minor: string | null }>('select state, data, amount_minor from notify.queued_notice where party_id = $1', [off]);
    expect(left.rows).toEqual([{ state: 'dropped', data: {}, amount_minor: null }]);
  }, TEST_MS);

  it('a row another worker is claiming is passed over without a wait', async () => {
    const keys = await queue(2);
    await admin.query('update notify.queued_notice set release_at = release_at - interval \'1 minute\' where idempotency_key = $1', [keys[0]]);
    await app.transaction(async (tx) => {
      await tx.query('select 1 from notify.queued_notice where idempotency_key = $1 for update', [keys[0]]);
      expect(await gate().release(MORNING, 10)).toHaveLength(1);
      expect(asked).toEqual([keys[1]]);
    });
    expect(await gate().release(MORNING, 10)).toHaveLength(1);
    expect(asked).toEqual([keys[1], keys[0]]);
  }, TEST_MS);

  it('while the provider is asked the claim is committed and no row is locked', async () => {
    const [key] = await queue(1);
    const seen: { attempts: number; due: boolean }[] = [];
    duringSend = async () => {
      // `nowait` refuses at once when any transaction holds the row.
      const r = await admin.query<{ attempts: number; due: boolean }>('select attempts, release_at <= $2 as due from notify.queued_notice where idempotency_key = $1 for update nowait', [key, MORNING]);
      seen.push(...r.rows);
      expect(await gate().release(MORNING, 10)).toEqual([]);
    };
    expect((await gate().release(MORNING, 10)).map((r) => r.outcome)).toEqual(['sent']);
    expect(seen).toEqual([{ attempts: 1, due: false }]);
  }, TEST_MS);

  it('calls at once with one key, by day, send one text', async () => {
    const key = `pg-${uuidv7()}`;
    const party = uuidv7();
    const all = await Promise.all(Array.from({ length: 5 }, () => gate().send(party, notice, key, MORNING)));
    expect(asked).toEqual([key]);
    expect(all.filter((o) => o.action === 'sent').length).toBeGreaterThan(0);
    expect(await gate().send(party, notice, key, MORNING)).toEqual({ action: 'sent' });
  }, TEST_MS);

  describe('one email is asked for at most once (T-2097)', () => {
    const emails = { emailOf: async () => (await sleep(5), 'member@example.test') };
    const mailGate = (o: { db?: Database; emails?: typeof emails } = {}) => new NoticeGate({ db: o.db ?? app, identity: members, port, optOuts, emails: o.emails ?? emails, clock: () => new Date(0) });
    const mail: GateNotice = { ...notice, channel: 'email' };
    const queueMail = async (): Promise<string> => {
      const key = `pg-${uuidv7()}`;
      expect(await mailGate().send(uuidv7(), mail, key, NIGHT)).toMatchObject({ action: 'queued' });
      return key;
    };
    const after = (min: number) => new Date(MORNING.getTime() + min * 60_000);
    const row = async (key: string) => (await admin.query<{ state: string; asked: boolean }>('select state, asked_at is not null as asked from notify.queued_notice where idempotency_key = $1', [key])).rows[0];
    const LOST = [{ outcome: 'dropped', undelivered: true }];

    it('a process that stops after `asked_at` and before the outcome is never followed by a second request', async () => {
      const key = await queueMail();
      let stopped = false;
      const dying: Database = { query: (t, v) => (stopped ? Promise.reject(new Error('stopped')) : app.query(t, v)), transaction: app.transaction.bind(app) };
      duringSend = async () => {
        expect(await row(key)).toEqual({ state: 'queued', asked: true });
        stopped = true;
      };
      await mailGate({ db: dying }).release(MORNING, 1);
      expect(await row(key)).toEqual({ state: 'queued', asked: true });
      expect(await mailGate().release(after(5), 10)).toMatchObject(LOST);
      expect(await mailGate().release(after(600), 10)).toEqual([]);
      expect(asked).toEqual([key]);
      expect(await row(key)).toMatchObject({ state: 'dropped' });
    }, TEST_MS);

    it('of two releases at once, one asks', async () => {
      const keys = [await queueMail()];
      const both = await Promise.all([mailGate().release(MORNING, 10), mailGate().release(MORNING, 10)]);
      expect(both.flat().map((r) => r.outcome)).toEqual(['sent']);
      expect(asked).toEqual(keys);
    }, TEST_MS);

    it('a claim that was overtaken before its request does not ask', async () => {
      const key = await queueMail();
      const slow = { emailOf: async () => (await mailGate().release(after(5), 10), 'member@example.test') };
      expect((await mailGate({ emails: slow }).release(MORNING, 1)).map((r) => r.outcome)).toEqual(['sent']);
      expect(asked).toEqual([key]);
    }, TEST_MS);

    it('the `sent` of a slow send and the drop by a later claim leave one request', async () => {
      // The drop comes first: the row was still queued while the send ran.
      const dropped = await queueMail();
      duringSend = async () => expect(await mailGate().release(after(5), 10)).toMatchObject(LOST);
      expect((await mailGate().release(MORNING, 1)).map((r) => r.outcome)).toEqual(['dropped']);
      expect(await row(dropped)).toMatchObject({ state: 'dropped' });
      // Both end it at the same time.
      const raced = await queueMail();
      let later: Promise<unknown> = Promise.resolve();
      duringSend = async () => void (later = mailGate().release(after(5), 10));
      await mailGate().release(MORNING, 1);
      await later;
      expect(['sent', 'dropped']).toContain((await row(raced))!.state);
      expect(await mailGate().release(after(600), 10)).toEqual([]);
      expect(asked).toEqual([dropped, raced]);
    }, TEST_MS);
  });
});
