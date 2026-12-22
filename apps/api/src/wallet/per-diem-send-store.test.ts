// TST-PAY-005 and TST-PAY-001 (T-1730, REQ-PAY-001, REQ-PAY-005): the record of a member's per-diem send, over every migration in PGlite.
// PGlite runs one transaction at a time, so the two-callers case proves the `where state = from` guard, not a lock between two connections.
import { randomUUID } from 'node:crypto';
import { uuidv7 } from '@zuz/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { dueHeldSends, hasSettledSend, insertSend, lockSend, mintSendIds, moveSend, publicSend, sendById, sendByKey, startedSends, sendsOf, type NewPerDiemSend, type SendState } from './per-diem-send-store.ts';

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
}, 60_000);
afterAll(async () => {
  await db.close();
});

const NOW = new Date('2026-12-22T12:00:00Z');
const LATER = new Date('2026-12-22T14:00:00Z');
const STATES: readonly SendState[] = ['held', 'started', 'settled', 'returned', 'failed', 'cancelled'];
const ENDED: readonly SendState[] = ['settled', 'returned', 'failed', 'cancelled'];
const ALLOWED: readonly string[] = ['held>started', 'held>cancelled', 'held>failed', 'started>settled', 'started>returned', 'started>failed'];

const input = (over: Partial<NewPerDiemSend> = {}): NewPerDiemSend => ({
  fromPartyId: randomUUID(),
  idempotencyKey: `key-${randomUUID()}`,
  senderEnrolmentId: randomUUID(),
  recipientEnrolmentId: randomUUID(),
  toPartyId: randomUUID(),
  amount: { minor: 2_500n, currency: 'USD' },
  market: 'IL',
  state: 'started',
  now: NOW,
  ...over,
});
const heldInput = (over: Partial<NewPerDiemSend> = {}): NewPerDiemSend => input({ state: 'held', holdReleasesAt: LATER, ...over });
const insert = (i: NewPerDiemSend) => db.transaction((tx) => insertSend(tx, mintSendIds(i.now), i));
const move = (id: string, from: SendState, to: SendState, extra: Parameters<typeof moveSend>[4] = { now: LATER }) =>
  db.transaction((tx) => moveSend(tx, id, from, to, extra));
const rows = async (partyId: string): Promise<number> =>
  (await db.query<{ n: number }>('select count(*)::int as n from ops.per_diem_send where from_party_id = $1', [partyId])).rows[0]!.n;

/** A send in the given state, reached only through the allowed moves. */
async function sendIn(state: SendState): Promise<string> {
  const s = await insert(state === 'held' || state === 'cancelled' ? heldInput() : input());
  if (state !== s.state) expect(await move(s.id, s.state, state)).toBe(true);
  return s.id;
}

/** A raw insert that goes around the store, so that each check is seen to refuse on its own. */
function raw(over: Record<string, unknown>): Promise<unknown> {
  const row: Record<string, unknown> = {
    id: uuidv7(NOW),
    workflow_id: randomUUID(),
    from_party_id: randomUUID(),
    idempotency_key: `key-${randomUUID()}`,
    sender_enrolment_id: randomUUID(),
    recipient_enrolment_id: randomUUID(),
    to_party_id: randomUUID(),
    amount_minor: '100',
    currency: 'USD',
    market: 'IL',
    state: 'started',
    created_at: NOW,
    updated_at: NOW,
    ...over,
  };
  const cols = Object.keys(row);
  return db.query(`insert into ops.per_diem_send (${cols.join(', ')}) values (${cols.map((_, i) => `$${i + 1}`).join(', ')})`, Object.values(row));
}

describe('the record (TST-PAY-001)', () => {
  it('reads back every field by id and by the member key', async () => {
    const i = heldInput({
      note: 'lunch',
      category: 'soldier',
      israelConnection: new Uint8Array([1, 2, 3]),
      recipientName: new Uint8Array([4, 5]),
      qualificationBasis: 'military_service',
      organizationId: 'org-1',
      amount: { minor: 9_007_199_254_740_993n, currency: 'USD' },
    });
    const s = await insert(i);
    const { now, ...asked } = i;
    expect(s).toEqual({ ...asked, id: s.id, workflowId: s.workflowId, createdAt: now, updatedAt: now });
    expect(await sendById(db, s.id)).toEqual(s);
    expect(await sendByKey(db, i.fromPartyId, i.idempotencyKey)).toEqual(s);
    expect(await db.transaction((tx) => lockSend(tx, s.id))).toEqual(s);
  });

  it('leaves out what was not given, and answers nothing for an unknown id, key or member', async () => {
    const s = await insert(input());
    for (const absent of ['note', 'holdReleasesAt', 'failureCode', 'endedAt', 'category', 'israelConnection', 'recipientName', 'qualificationBasis', 'organizationId']) {
      expect(s).not.toHaveProperty(absent);
    }
    expect(await sendById(db, uuidv7(NOW))).toBeUndefined();
    expect(await sendByKey(db, s.fromPartyId, 'another-key')).toBeUndefined();
    expect(await sendByKey(db, randomUUID(), s.idempotencyKey)).toBeUndefined();
    expect(await db.transaction((tx) => lockSend(tx, uuidv7(NOW)))).toBeUndefined();
  });
});

describe('ids and keys (TST-PAY-005)', () => {
  it('one key used twice by one member is one row', async () => {
    const first = input();
    const s = await insert(first);
    await expect(insert(input({ fromPartyId: first.fromPartyId, idempotencyKey: first.idempotencyKey }))).rejects.toThrow(/duplicate key/);
    expect(await rows(first.fromPartyId)).toBe(1);
    expect((await sendByKey(db, first.fromPartyId, first.idempotencyKey))?.id).toBe(s.id);
  });

  it('the same key from two members is two rows', async () => {
    const a = await insert(input({ idempotencyKey: 'shared-key-1' }));
    const b = await insert(input({ idempotencyKey: 'shared-key-1' }));
    expect(b.id).not.toBe(a.id);
    expect((await sendByKey(db, a.fromPartyId, 'shared-key-1'))?.id).toBe(a.id);
    expect((await sendByKey(db, b.fromPartyId, 'shared-key-1'))?.id).toBe(b.id);
  });

  it('mints two different ids, neither made from the key, and inserts under them', async () => {
    const i = input();
    const ids = mintSendIds(NOW);
    const a = await db.transaction((tx) => insertSend(tx, ids, i));
    const b = await insert(input());
    expect({ id: a.id, workflowId: a.workflowId }).toEqual(ids);
    expect(a.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/); // UUIDv7: the public id
    expect(a.workflowId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4/); // random, not derived from time or the key
    expect(a.workflowId).not.toBe(a.id);
    expect(b.workflowId).not.toBe(a.workflowId);
    for (const id of [a.id, a.workflowId]) expect(id).not.toContain(i.idempotencyKey);
  });

  it('refuses a second row under one workflow id', async () => {
    const s = await insert(input());
    await expect(raw({ workflow_id: s.workflowId })).rejects.toThrow(/unique/);
  });
});

describe('checks', () => {
  const party = randomUUID();
  const enrolment = randomUUID();
  const same = randomUUID();
  it.each([
    ['ILS', { currency: 'ILS' }, /currency/],
    ['zero', { amount_minor: '0' }, /amount_minor/],
    ['a negative amount', { amount_minor: '-1' }, /amount_minor/],
    ['a self-send by party', { from_party_id: party, to_party_id: party }, /check/],
    ['a self-send by enrolment', { sender_enrolment_id: enrolment, recipient_enrolment_id: enrolment }, /check/],
    ['held with no release time', { state: 'held' }, /check/],
    ['equal ids', { id: same, workflow_id: same }, /check/],
    ['a 141-character note', { note: 'x'.repeat(141) }, /note/],
    ['an unknown market', { market: 'UK' }, /market/],
    ['an empty sealed connection', { israel_connection: new Uint8Array() }, /israel_connection/],
    ['an empty sealed name', { recipient_name: new Uint8Array() }, /recipient_name/],
    ['an unknown state', { state: 'pending' }, /check/],
    ['an end time on a started row', { ended_at: NOW }, /check/],
    ['an end time on a held row', { state: 'held', hold_releases_at: LATER, ended_at: NOW }, /check/],
    ...ENDED.map((state) => [`${state} with no end time`, { state }, /check/] as [string, Record<string, unknown>, RegExp]),
  ] as [string, Record<string, unknown>, RegExp][])('refuses %s', async (_name, over, why) => {
    await expect(raw(over)).rejects.toThrow(why);
  });

  it('takes a good row, with a note of 140 characters', async () => {
    await expect(raw({ note: 'x'.repeat(140) })).resolves.toBeDefined();
    for (const state of ENDED) await expect(raw({ state, ended_at: NOW })).resolves.toBeDefined();
  });

  it('has the four indexes', async () => {
    const r = await db.query<{ indexdef: string }>(`select indexdef from pg_indexes where schemaname = 'ops' and tablename = 'per_diem_send'`);
    const defs = r.rows.map((row) => row.indexdef).join('\n');
    expect(defs).toContain('(from_party_id, created_at DESC)');
    expect(defs).toContain('(to_party_id, created_at DESC)');
    expect(defs).toContain("(market, created_at, id) WHERE (state = ANY (ARRAY['held'::text, 'started'::text]))");
    expect(defs).toContain("(market, ended_at, id) WHERE (state = ANY (ARRAY['returned'::text, 'failed'::text, 'cancelled'::text]))");
  });
});

describe('grants (club_app)', () => {
  it('inserts, reads, locks and moves a send', async () => {
    const i = heldInput();
    const end = await db.asRole('club_app', async () => {
      const s = await insert(i);
      expect((await db.transaction((tx) => lockSend(tx, s.id)))?.state).toBe('held');
      expect(await move(s.id, 'held', 'failed', { now: LATER, failureCode: 'NOT_SENT' })).toBe(true);
      return sendById(db, s.id);
    });
    expect(end).toMatchObject({ state: 'failed', failureCode: 'NOT_SENT', updatedAt: LATER, endedAt: LATER });
  });

  it.each([
    'id',
    'workflow_id',
    'from_party_id',
    'idempotency_key',
    'sender_enrolment_id',
    'recipient_enrolment_id',
    'to_party_id',
    'amount_minor',
    'currency',
    'note',
    'market',
    'category',
    'israel_connection',
    'recipient_name',
    'qualification_basis',
    'organization_id',
    'created_at',
    'hold_releases_at',
  ])('may not change %s', async (column) => {
    await expect(db.asRole('club_app', (c) => c.query(`update ops.per_diem_send set ${column} = ${column}`))).rejects.toThrow(/permission denied/);
  });

  it('may change the state and the three columns that go with it', async () => {
    const id = await sendIn('held');
    const r = await db.asRole('club_app', (c) =>
      c.query('update ops.per_diem_send set state = state, failure_code = failure_code, updated_at = updated_at, ended_at = ended_at where id = $1', [id]),
    );
    expect(r.rowCount).toBe(1);
  });

  it.each(['delete from ops.per_diem_send', 'truncate ops.per_diem_send'])('may not %s', async (sql) => {
    await expect(db.asRole('club_app', (c) => c.query(sql))).rejects.toThrow(/permission denied/);
  });
});

describe('the guard, by direct SQL as club_app (TST-PAY-005)', () => {
  /** The row in `state`; a started one went through a hold, so it has a release time and no table check can stand in for the guard. */
  async function released(state: SendState): Promise<string> {
    if (state !== 'started') return sendIn(state);
    const id = await sendIn('held');
    await move(id, 'held', 'started');
    return id;
  }
  const set = (id: string, to: SendState) =>
    db.asRole('club_app', (c) => c.query('update ops.per_diem_send set state = $2, ended_at = $3 where id = $1', [id, to, ENDED.includes(to) ? LATER : null]));

  it.each(STATES.flatMap((from) => STATES.map((to) => [from, to] as const)))('%s to %s', async (from, to) => {
    const id = await released(from);
    const before = await sendById(db, id);
    if (ALLOWED.includes(`${from}>${to}`) || (from === to && !ENDED.includes(from))) {
      expect((await set(id, to)).rowCount).toBe(1);
      expect((await sendById(db, id))?.state).toBe(to);
      return;
    }
    await expect(set(id, to)).rejects.toThrow(ENDED.includes(from) ? /has ended and never changes/ : /cannot go from/);
    expect(await sendById(db, id)).toEqual(before);
  });

  it.each(ENDED)('changes no other column of a %s send', async (state) => {
    const id = await sendIn(state);
    for (const column of ['failure_code', 'updated_at', 'ended_at']) {
      await expect(db.asRole('club_app', (c) => c.query(`update ops.per_diem_send set ${column} = ${column} where id = $1`, [id]))).rejects.toThrow(/has ended and never changes/);
    }
  });
});

describe('moveSend (TST-PAY-005)', () => {
  it.each(STATES.flatMap((from) => STATES.map((to) => [from, to] as const)))('%s to %s', async (from, to) => {
    const id = await sendIn(from);
    const before = await sendById(db, id);
    if (!ALLOWED.includes(`${from}>${to}`)) {
      // Refused before the SQL: the client is never asked anything.
      let queries = 0;
      const spy = { query: () => ((queries += 1), Promise.reject(new Error('queried'))) };
      await expect(moveSend(spy, id, from, to, { now: LATER })).rejects.toThrow(/not an allowed move/);
      expect(queries).toBe(0);
      expect(await sendById(db, id)).toEqual(before);
      return;
    }
    expect(await move(id, from, to)).toBe(true);
    const after = await sendById(db, id);
    expect(after).toEqual({ ...before, state: to, updatedAt: LATER, ...(ENDED.includes(to) ? { endedAt: LATER } : {}) });
  });

  it('keeps the release time after the release', async () => {
    const id = await sendIn('held');
    await move(id, 'held', 'started');
    expect((await sendById(db, id))?.holdReleasesAt).toEqual(LATER);
  });

  it('changes nothing when the row is not in the state the caller named', async () => {
    const id = await sendIn('cancelled');
    const before = await sendById(db, id);
    expect(await move(id, 'held', 'started')).toBe(false);
    expect(await move(uuidv7(NOW), 'held', 'started')).toBe(false);
    expect(await sendById(db, id)).toEqual(before);
  });

  it('two callers from held, one to started and one to cancelled: exactly one wins', async () => {
    const id = await sendIn('held');
    const won = await Promise.all([move(id, 'held', 'started'), move(id, 'held', 'cancelled')]);
    expect(won.filter(Boolean)).toHaveLength(1);
    expect((await sendById(db, id))?.state).toBe(won[0] ? 'started' : 'cancelled');
  });
});

describe('PublicSend (TST-PAY-005)', () => {
  it('serialised, holds neither the workflow id, the key nor the recipient context', async () => {
    const s = await insert(
      heldInput({ note: 'rent', category: 'other', israelConnection: new Uint8Array([9]), recipientName: new Uint8Array([8]), qualificationBasis: 'other', organizationId: 'org-9' }),
    );
    const out = publicSend(s);
    const text = JSON.stringify(out, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));
    expect(text).not.toContain(s.workflowId);
    expect(text).not.toContain(s.idempotencyKey);
    expect(Object.keys(out).sort()).toEqual(
      ['amount', 'createdAt', 'fromPartyId', 'holdReleasesAt', 'id', 'market', 'note', 'recipientEnrolmentId', 'senderEnrolmentId', 'state', 'toPartyId', 'updatedAt'],
    );
  });

  it('carries the end of an ended send', async () => {
    const id = await sendIn('held');
    await move(id, 'held', 'cancelled', { now: LATER, failureCode: 'RECOVERY_HOLD' });
    expect(publicSend((await sendById(db, id))!)).toMatchObject({ state: 'cancelled', failureCode: 'RECOVERY_HOLD', endedAt: LATER });
  });
});

describe('whether a member was ever paid (T-1734)', () => {
  it('a settled send on either rail, in that direction only', async () => {
    const [from, to] = [randomUUID(), randomUUID()];
    const i = input({ fromPartyId: from, toPartyId: to });
    const s = await insert(i);
    await insert(heldInput({ fromPartyId: from, toPartyId: to }));
    expect(await hasSettledSend(db, from, to)).toBe(false);
    await move(s.id, 'started', 'settled');
    expect(await hasSettledSend(db, from, to)).toBe(true);
    expect(await hasSettledSend(db, to, from)).toBe(false);

    const [a, b] = [randomUUID(), randomUUID()];
    const ledger = (state: string) =>
      db.query(`insert into ops.transfer (id, idempotency_key, kind, from_party_id, to_party_id, amount_minor, currency, state, market, created_at, updated_at) values ($1, $2, 'p2p', $3, $4, 100, 'ILS', $5, 'IL', $6, $6)`, [uuidv7(NOW), `key-${randomUUID()}`, a, b, state, NOW]);
    await ledger('submitted');
    expect(await hasSettledSend(db, a, b)).toBe(false);
    await ledger('settled');
    expect(await hasSettledSend(db, a, b)).toBe(true);
    expect(await hasSettledSend(db, b, a)).toBe(false);
  });
});

describe('`dueHeldSends` (T-1736)', () => {
  it('held rows of the market whose hold has ended, oldest first, a page at a time by (createdAt, id)', async () => {
    const at = (ms: number) => new Date(NOW.getTime() + ms);
    // A market of its own, so the rows of the other cases stay out.
    const held = (created: number, releases: number, over: Partial<NewPerDiemSend> = {}) => insert(heldInput({ market: 'US', now: at(created), holdReleasesAt: at(releases), ...over }));
    const [second, first, third] = [await held(2, 100), await held(1, 100), await held(2, 100)];
    await held(3, 101);
    await held(0, 100, { market: 'IL' });
    await insert(input({ market: 'US', now: at(0) }));
    const tie = [second, third].sort((x, y) => (x.id < y.id ? -1 : 1));
    const one = await dueHeldSends(db, 'US', at(100), { limit: 2 });
    expect([one.sends.map((s) => s.id), one.next]).toEqual([[first.id, tie[0]!.id], { createdAt: at(2), id: tie[0]!.id }]);
    const two = await dueHeldSends(db, 'US', at(100), { limit: 2, after: one.next });
    expect([two.sends.map((s) => s.id), two.next]).toEqual([[tie[1]!.id], undefined]);
  });
});

describe("one member's sends through one enrolment (T-1924)", () => {
  it('only theirs, newest first by the creation time, ties by id, at most the limit', async () => {
    const [from, enrolment] = [randomUUID(), randomUUID()];
    const mine = { from_party_id: from, sender_enrolment_id: enrolment };
    // Ids chosen so that neither the id order nor the insert order is the answer: the newest row has the lowest id.
    const id = (n: number) => `00000000-0000-7000-8000-00000000000${n}`;
    await raw({ ...mine, id: id(3), created_at: NOW });
    await raw({ ...mine, id: id(4), created_at: NOW });
    await raw({ ...mine, id: id(1), created_at: LATER });
    await raw({ ...mine, id: id(5), created_at: new Date(NOW.getTime() - 1_000) });
    await raw({ from_party_id: from });
    await raw({ sender_enrolment_id: enrolment });
    expect((await sendsOf(db, from, enrolment, 10)).map((s) => s.id)).toEqual([id(1), id(4), id(3), id(5)]);
    expect((await sendsOf(db, from, enrolment, 2)).map((s) => s.id)).toEqual([id(1), id(4)]);
    expect(await sendsOf(db, from, randomUUID(), 10)).toEqual([]);
  });
});

describe('`startedSends` (T-1926)', () => {
  it('the started rows of the market and no other state', async () => {
    const mine = (await startedSends(db, 'US', { limit: 100 })).sends;
    expect(mine.map((s) => [s.state, s.market])).toEqual([['started', 'US']]);
  });
});
