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
});
