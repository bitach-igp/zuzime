// TST-INS-031 (T-2074): a join request is stored sealed, moves one way, and loses its personal data when it ends.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Secret, uuidv7 } from '@zuz/domain';
import { createPiiCipher } from '../../crypto/pii.ts';
import { createTestDatabase, type TestDatabase } from '../../test-db.ts';
import { DECISION_DAYS, JOIN_PII, JoinRequestStore, LINK_DAYS, MAX_CODE_STARTS, NOT_JOINED_NAME, SESSION_MINUTES, type JoinDetails } from './store.ts';

const NOW = new Date('2026-12-28T09:00:00.000Z');
const DAY = 86_400_000;
const after = (from: Date, ms: number) => new Date(from.getTime() + ms);
const LINK_END = after(NOW, LINK_DAYS * DAY);
const DECISION_END = after(NOW, DECISION_DAYS * DAY);
const SESSION_END = after(NOW, SESSION_MINUTES * 60_000);
const PHONE = '+972500000001';
const DETAILS: JoinDetails = { firstName: 'Dana', lastName: 'Example', email: 'dana@example.com', dateOfBirth: '2008-02-29', category: 'seminary_student', noticeVersion: 'partner-email-v1' };
const SEALED = ['phone', 'first_name', 'last_name', 'email', 'date_of_birth', 'category'] as const;
const PLAIN = { phone: PHONE, first_name: 'Dana', last_name: 'Example', email: 'dana@example.com', date_of_birth: '2008-02-29', category: 'seminary_student' };
const staff = uuidv7(NOW);
const secret = () => randomBytes(32).toString('base64url');
const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });

let db: TestDatabase;
let store: JoinRequestStore;
let inst: string;
beforeAll(async () => {
  db = await createTestDatabase();
  store = new JoinRequestStore(db, pii);
  inst = uuidv7(NOW);
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Example Seminary', 'IL')`, [inst]);
});
afterAll(() => db.close());

type Row = Record<string, unknown> & { status: string };
const row = async (id: string) => (await db.query<Row>('select * from org.join_request where id = $1', [id])).rows[0]!;
const member = async (id: string) => (await db.query<{ status: string; member_name: string }>('select status, member_name from org.member where id = $1', [id])).rows[0]!;
const personal = (r: Row) => [...SEALED, 'notice_version', 'session_hash', 'session_expires_at'].filter((c) => r[c] !== null);

async function opened(now = NOW) {
  const token = secret();
  const { request } = await store.create(db, { institutionId: inst, memberName: 'Dana E', createdBy: staff, idempotencyKey: `t2074-${uuidv7(now)}`, token }, now);
  return { ...request, token };
}
async function confirmed(now = NOW) {
  const r = await opened(now);
  const session = secret();
  expect(await store.confirmPhone(db, r.token, { phone: PHONE, session }, now)).toBe(true);
  return { ...r, session };
}
async function submitted(now = NOW) {
  const r = await confirmed(now);
  expect(await store.submit(db, r.token, r.session, DETAILS, now)).toBe(true);
  return r;
}

describe('what is stored', () => {
  it('makes one member and one open request per key, and a repeat adds nothing', async () => {
    const input = { institutionId: inst, memberName: 'Dana E', createdBy: staff, idempotencyKey: 't2074-one-key', token: secret() };
    const first = await store.create(db, input, NOW);
    const count = async () => (await db.query<{ n: number }>('select count(*)::int as n from org.member')).rows[0]!.n;
    const members = await count();
    const again = await store.create(db, { ...input, token: secret() }, after(NOW, 1000));
    expect(first).toMatchObject({ created: true, request: { institutionId: inst, status: 'open', linkExpiresAt: LINK_END } });
    expect(again).toEqual({ created: false, request: first.request });
    expect(await count()).toBe(members);
    expect(await member(first.request.memberId)).toEqual({ status: 'invited', member_name: 'Dana E' });
    expect(await store.live(db, input.token, NOW)).toMatchObject({ id: first.request.id });
  });

  it('seals every personal value under its own column name, and stores no token or session', async () => {
    const r = await submitted();
    const stored = await row(r.id);
    for (const c of SEALED) {
      const value = stored[c] as Uint8Array;
      expect(Buffer.from(value).includes(PLAIN[c])).toBe(false);
      expect(pii.open(value, `org.join_request.${c}`)).toBe(PLAIN[c]);
      for (const other of SEALED) if (other !== c) expect(() => pii.open(value, `org.join_request.${other}`)).toThrow();
    }
    expect(Object.values(JOIN_PII).sort()).toEqual(SEALED.map((c) => `org.join_request.${c}`).sort());
    const text = JSON.stringify(Object.values(stored).map((v) => (v instanceof Uint8Array ? Buffer.from(v).toString('latin1') : v)));
    for (const s of [r.token, r.session, PHONE, 'Dana', 'dana@example.com', '2008-02-29', 'seminary_student']) expect(text).not.toContain(s);
    expect(await store.details(db, inst, r.id)).toEqual({ ...DETAILS, phone: PHONE });
    expect(await store.details(db, uuidv7(NOW), r.id)).toBeUndefined();
  });
});

describe('the moves', () => {
  it('open to submitted to approved: once, with no personal column left', async () => {
    const r = await submitted();
    expect((await row(r.id)).session_hash).toBeNull();
    expect(await store.live(db, r.token, NOW)).toBeUndefined();
    expect(await store.submit(db, r.token, r.session, DETAILS, NOW)).toBe(false);
    expect(await store.approve(db, uuidv7(NOW), r.id, staff, NOW)).toBe(false);
    expect(await store.approve(db, inst, r.id, staff, NOW)).toBe(true);
    const ended = await row(r.id);
    expect(ended).toMatchObject({ status: 'approved', decided_by: staff, decided_at: NOW, submitted_at: NOW });
    expect(personal(ended)).toEqual([]);
    expect(await store.details(db, inst, r.id)).toBeUndefined();
    expect(await member(r.memberId)).toEqual({ status: 'invited', member_name: 'Dana E' });
    expect(await store.approve(db, inst, r.id, staff, after(NOW, 1))).toBe(false);
    expect(await store.refuse(db, inst, r.id, staff, after(NOW, 1))).toBe(false);
    expect(await row(r.id)).toEqual(ended);
  });

  it.each([['open', opened], ['open with a confirmed phone', confirmed], ['submitted', submitted]])('%s to refused clears the personal data and the name staff typed', async (_, make) => {
    const r = await make();
    expect(await store.refuse(db, uuidv7(NOW), r.id, staff, NOW)).toBe(false);
    expect(await store.refuse(db, inst, r.id, staff, NOW)).toBe(true);
    const ended = await row(r.id);
    expect(ended).toMatchObject({ status: 'refused', decided_by: staff });
    expect(personal(ended)).toEqual([]);
    expect(await member(r.memberId)).toEqual({ status: 'removed', member_name: NOT_JOINED_NAME });
    expect(await store.refuse(db, inst, r.id, staff, after(NOW, 1))).toBe(false);
    expect(await row(r.id)).toEqual(ended);
  });

  it('an open request is not approved, and a submitted one is not renewed', async () => {
    const o = await confirmed();
    expect(await store.approve(db, inst, o.id, staff, NOW)).toBe(false);
    const s = await submitted();
    expect(await store.renew(db, inst, s.id, secret(), NOW)).toBe(false);
    expect((await row(s.id)).status).toBe('submitted');
  });

  it('a renewal ends the earlier link, its session and its phone, and starts the count and the days again', async () => {
    const r = await confirmed();
    await store.takeCodeStart(db, r.token, NOW);
    const token = secret();
    const later = after(NOW, DAY);
    expect(await store.renew(db, uuidv7(NOW), r.id, token, later)).toBe(false);
    expect(await store.renew(db, inst, r.id, token, later)).toBe(true);
    expect(await store.live(db, r.token, later)).toBeUndefined();
    expect(await store.submit(db, token, r.session, DETAILS, later)).toBe(false);
    const renewed = await row(r.id);
    expect(renewed).toMatchObject({ code_starts: 0, link_expires_at: after(later, LINK_DAYS * DAY) });
    expect(personal(renewed)).toEqual([]);
  });

  it('gives the link five code starts', async () => {
    const r = await opened();
    const taken = [];
    for (let i = 0; i <= MAX_CODE_STARTS; i += 1) taken.push(await store.takeCodeStart(db, r.token, NOW));
    expect(taken).toEqual([true, true, true, true, true, false]);
    expect(await store.takeCodeStart(db, secret(), NOW)).toBe(false);
  });

  it('submits only with the live session of that link', async () => {
    const r = await confirmed();
    const other = await confirmed();
    expect(await store.submit(db, r.token, other.session, DETAILS, NOW)).toBe(false);
    expect(await store.submit(db, r.token, r.session, DETAILS, SESSION_END)).toBe(false);
    expect(await store.live(db, r.token, after(SESSION_END, -1), r.session)).toMatchObject({ sessionLive: true });
    expect(await store.live(db, r.token, SESSION_END, r.session)).toMatchObject({ sessionLive: false });
    expect(await store.live(db, r.token, NOW, other.session)).toMatchObject({ sessionLive: false });
    expect(await store.live(db, r.token, NOW)).toMatchObject({ sessionLive: false });
    const second = secret();
    expect(await store.confirmPhone(db, r.token, { phone: PHONE, session: second }, NOW)).toBe(true);
    expect(await store.submit(db, r.token, r.session, DETAILS, NOW)).toBe(false);
    expect(await store.submit(db, r.token, second, DETAILS, after(SESSION_END, -1))).toBe(true);
  });

  it('refuses a category outside the closed list before anything is stored, without repeating it', async () => {
    const r = await confirmed();
    const before = await row(r.id);
    const refused = await store.submit(db, r.token, r.session, { ...DETAILS, category: 'prince' }, NOW).catch((e: unknown) => e as Error);
    expect(refused).toMatchObject({ code: 'VALIDATION_FAILED', extra: { field: 'category' } });
    expect((refused as Error).message).not.toContain('prince');
    expect(await row(r.id)).toEqual(before);
  });

  it('an ended session submits nothing, and the next sweep clears its phone', async () => {
    const r = await confirmed();
    await store.endSession(db, r.token, r.session, NOW);
    expect(await store.submit(db, r.token, r.session, DETAILS, NOW)).toBe(false);
    expect(personal(await row(r.id))).toEqual(['phone', 'session_hash', 'session_expires_at']);
    await store.expireDue(NOW, 500);
    expect(await row(r.id)).toMatchObject({ status: 'open', phone: null, session_hash: null, session_expires_at: null });
  });

  it('a link past its days does nothing', async () => {
    const r = await opened();
    expect(await store.live(db, r.token, after(LINK_END, -1))).toBeDefined();
    expect(await store.live(db, r.token, LINK_END)).toBeUndefined();
    expect(await store.takeCodeStart(db, r.token, LINK_END)).toBe(false);
    expect(await store.confirmPhone(db, r.token, { phone: PHONE, session: secret() }, LINK_END)).toBe(false);
    const session = secret();
    await store.confirmPhone(db, r.token, { phone: PHONE, session }, after(LINK_END, -1));
    expect(await store.submit(db, r.token, session, DETAILS, LINK_END)).toBe(false);
  });

  it('a move of a transaction that fails leaves the request as it was', async () => {
    const r = await submitted();
    await expect(db.transaction(async (tx) => { await store.approve(tx, inst, r.id, staff, NOW); throw new Error('later step'); })).rejects.toThrow('later step');
    expect(await store.details(db, inst, r.id)).toMatchObject({ firstName: 'Dana' });
    expect(await db.transaction((tx) => store.lock(tx, inst, r.id))).toMatchObject({ status: 'submitted', memberId: r.memberId });
    expect(await db.transaction((tx) => store.lock(tx, uuidv7(NOW), r.id))).toBeUndefined();
  });
});

describe('what the database refuses', () => {
  const CLEAR = 'phone = null, first_name = null, last_name = null, email = null, date_of_birth = null, category = null, notice_version = null, session_hash = null, session_expires_at = null';
  const ends = { approved: 'decided_at = now(), decided_by = created_by', refused: 'decided_at = now(), decided_by = created_by', expired: 'decided_at = now(), decided_by = null' };
  const asApp = (sql: string, params: unknown[]) => db.asRole('club_app', (c) => c.query(sql, params));

  it('open to approved, and submitted back to open', async () => {
    const o = await opened();
    await expect(asApp(`update org.join_request set status = 'approved', submitted_at = now(), ${ends.approved} where id = $1`, [o.id])).rejects.toThrow('cannot go from open to approved');
    const s = await submitted();
    await expect(asApp(`update org.join_request set status = 'open', submitted_at = null, ${CLEAR} where id = $1`, [s.id])).rejects.toThrow('cannot go from submitted to open');
  });

  it.each(['approved', 'refused', 'expired'] as const)('any change of a request that is %s', async (status) => {
    const r = await submitted();
    await asApp(`update org.join_request set status = $2, ${CLEAR}, ${ends[status]} where id = $1`, [r.id, status]);
    for (const next of ['open', 'submitted', 'approved', 'refused', 'expired']) {
      await expect(asApp('update org.join_request set status = $2 where id = $1', [r.id, next])).rejects.toThrow('an ended request never changes');
    }
    await expect(asApp('update org.join_request set code_starts = 1 where id = $1', [r.id])).rejects.toThrow('an ended request never changes');
  });

  it('an end that keeps any personal column, a submission that lacks one, and details while open', async () => {
    const columns = [...SEALED, 'notice_version'];
    for (const kept of columns) {
      const r = await submitted();
      const cleared = columns.filter((c) => c !== kept).map((c) => `${c} = null`).join(', ');
      await expect(asApp(`update org.join_request set status = 'refused', ${cleared}, ${ends.refused} where id = $1`, [r.id])).rejects.toThrow('join_request_personal_data');
      await expect(asApp(`update org.join_request set ${kept} = null where id = $1`, [r.id])).rejects.toThrow('join_request_personal_data');
    }
    const o = await confirmed();
    await expect(asApp(`update org.join_request set category = '\\x01' where id = $1`, [o.id])).rejects.toThrow('join_request_personal_data');
    await expect(asApp('update org.join_request set session_hash = null, session_expires_at = null where id = $1', [o.id])).rejects.toThrow('join_request_personal_data');
  });

  it('a second live request of one member, and a request that does not start open', async () => {
    const r = await opened();
    const insert = (status: string) => asApp(`insert into org.join_request (id, institution_id, member_id, created_by, idempotency_key, token_hash, status, link_expires_at, created_at) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`, [uuidv7(NOW), inst, r.memberId, staff, `t2074-${uuidv7(NOW)}`, randomBytes(32), status, LINK_END, NOW]);
    await expect(insert('open')).rejects.toThrow('join_request_one_live');
    await expect(insert('submitted')).rejects.toThrow('must start open');
    await store.refuse(db, inst, r.id, staff, NOW);
    await insert('open');
  });
});

describe('expireDue', () => {
  // Each case is a year of its own, and the sweep first ends what earlier cases left, so the counts are this case's alone.
  let year = 1;
  const fresh = async () => {
    const now = after(NOW, 365 * DAY * year++);
    await store.expireDue(now, 500);
    return now;
  };

  it.each([
    ['open', opened, LINK_END],
    ['submitted', submitted, DECISION_END],
  ] as const)('ends a request that is %s at its time, not one millisecond before', async (_, make, end) => {
    const start = await fresh();
    const due = after(start, end.getTime() - NOW.getTime());
    const r = await make(start);
    expect(await store.expireDue(after(due, -1), 500)).toBe(0);
    expect((await row(r.id)).decided_at).toBeNull();
    expect(await store.expireDue(due, 500)).toBe(1);
    const ended = await row(r.id);
    expect(ended).toMatchObject({ status: 'expired', decided_at: due, decided_by: null });
    expect(personal(ended)).toEqual([]);
    expect(await member(r.memberId)).toEqual({ status: 'removed', member_name: NOT_JOINED_NAME });
    expect(await store.expireDue(after(due, 1), 500)).toBe(0);
    expect(await row(r.id)).toEqual(ended);
  });

  it('a submitted request past its 30 days is not approved, swept or not', async () => {
    const start = await fresh();
    const r = await submitted(start);
    expect(await store.approve(db, inst, r.id, staff, after(start, DECISION_DAYS * DAY))).toBe(false);
    expect(await store.approve(db, inst, r.id, staff, after(start, DECISION_DAYS * DAY - 1))).toBe(true);
  });

  it('clears the phone and session of an open request when its page session ends, and leaves the link', async () => {
    const start = await fresh();
    const end = after(start, SESSION_MINUTES * 60_000);
    const r = await confirmed(start);
    await store.expireDue(after(end, -1), 500);
    expect(personal(await row(r.id))).toEqual(['phone', 'session_hash', 'session_expires_at']);
    expect(await store.expireDue(end, 500)).toBe(0);
    const cleared = await row(r.id);
    expect(cleared.status).toBe('open');
    expect(personal(cleared)).toEqual([]);
    expect(await store.live(db, r.token, end)).toBeDefined();
    expect(await member(r.memberId)).toEqual({ status: 'invited', member_name: 'Dana E' });
    await store.expireDue(after(end, 1), 500);
    expect(await row(r.id)).toEqual(cleared);
  });

  it('takes at most `limit` rows of both kinds together', async () => {
    const start = await fresh();
    const due = after(start, LINK_DAYS * DAY);
    const three = [await opened(start), await opened(start), await opened(start)];
    const waiting = await confirmed(after(due, -DAY));
    const states = async () => (await Promise.all(three.map((r) => row(r.id)))).filter((r) => r.status === 'expired').length;
    expect(await store.expireDue(due, 2)).toBe(2);
    expect(await states()).toBe(2);
    expect((await row(waiting.id)).phone).not.toBeNull();
    expect(await store.expireDue(due, 2)).toBe(1);
    expect(await states()).toBe(3);
    expect((await row(waiting.id)).phone).toBeNull();
  });

  it('does not touch a member who has an account', async () => {
    const start = await fresh();
    const r = await opened(start);
    await db.query(`update org.member set member_party_id = $2, status = 'verified' where id = $1`, [r.memberId, uuidv7(start)]);
    expect(await store.expireDue(after(start, LINK_DAYS * DAY), 500)).toBe(1);
    expect(await member(r.memberId)).toEqual({ status: 'verified', member_name: 'Dana E' });
  });
});
