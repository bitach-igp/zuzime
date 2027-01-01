// TST-INS-031 (T-2075): staff add one beneficiary and get a link once, renew it, list the requests and refuse one. The rate limiter runs on
// the same database here, so a refusal is seen to undo its own hit.
// T-2301 (TST-INS-031, TST-INS-002): a person who has an account already takes the place through an invite made from the request.
import { createHash, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Secret, uuidv7, type APP_ENVS } from '@zuz/domain';
import { MemberAccountSimulator, fixedClock } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../../app.ts';
import { PostgresIdentityRepository } from '../../auth/pg-repository.ts';
import { STEP_UP_TTL_MS } from '../../auth/step-up.ts';
import { generateSigningKey, type SigningKey } from '../../auth/tokens.ts';
import { StaticFlags } from '../../billing/capabilities.ts';
import { sha256Url } from '../../crypto/hash.ts';
import { createPiiCipher } from '../../crypto/pii.ts';
import { ROUTES } from '../../routes.ts';
import { dispatch } from '../../server.ts';
import { signedUp } from '../../test-accounts.ts';
import { createTestDatabase, type TestDatabase } from '../../test-db.ts';
import { decideKyb } from '../../test-institution.ts';
import { DECISION_DAYS, JoinRequestStore, LINK_DAYS, NOT_JOINED_NAME, type JoinDetails } from './store.ts';

const NOW = new Date('2026-12-28T09:00:00.000Z');
const HOUR = 3_600_000;
const at = (ms: number) => new Date(NOW.getTime() + ms);
const linkEnd = (from: Date) => new Date(from.getTime() + LINK_DAYS * 24 * HOUR).toISOString();
const PHONE = '+972500000001';
const DETAILS: JoinDetails = { firstName: 'Dana', lastName: 'Example', email: 'dana@example.com', dateOfBirth: '2001-02-03', category: 'seminary_student', noticeVersion: 'partner-email-v1' };
const LINK = /^https:\/\/app\.zuz\.example\/welcome#([A-Za-z0-9_-]{43})$/;
const OPS = ['createJoinRequest', 'listJoinRequests', 'renewJoinLink', 'refuseJoinRequest', 'inviteFromJoinRequest'] as const;
type Op = (typeof OPS)[number];
type Role = 'staff' | 'finance' | 'admin';
interface Staff { partyId: string; headers: Record<string, string> }
interface Link { id: string; memberId: string; status: string; url?: string; expiresAt: string }

const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
let db: TestDatabase;
let store: JoinRequestStore;
let signingKey: SigningKey;
let app: App;
let inst: string;
let admin: Staff;

const build = (on: boolean, appEnv: (typeof APP_ENVS)[number]): App =>
  createApp({ db, registry: new SimulatorHost().registry, market: 'IL', signingKey, issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, { 'phase1.joinPage': on }), pii, identity: new PostgresIdentityRepository(db, pii), appEnv });

async function institution(): Promise<string> {
  const id = uuidv7(NOW);
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Example Seminary', 'IL')`, [id]);
  return id;
}
/** A signed-in person whose row at `institutionId` has `role`; the token has every institution role, so only the row decides. */
async function person(role: Role, institutionId = inst, active = true): Promise<Staff> {
  const partyId = uuidv7(NOW);
  const roles = ['org_staff', 'org_finance', 'org_admin'];
  await db.query('insert into org.staff (party_id, institution_id, role, active) values ($1, $2, $3, $4)', [partyId, institutionId, role, active]);
  const { accessToken } = await app.services.tokens.issue({ partyId: await signedUp(app.services.identity, partyId, roles), deviceId: 'web', roles });
  return withStepUp({ partyId, headers: { authorization: `Bearer ${accessToken}` } });
}
/** The same person with a step-up made at `now`. */
async function withStepUp(who: Staff, now = NOW): Promise<Staff> {
  const { sessionId } = await app.services.tokens.verifyAccess(who.headers['authorization']!.slice('Bearer '.length));
  const token = `su_${randomBytes(32).toString('base64url')}`;
  await app.services.identity.putStepUp({ sessionId, tokenHash: sha256Url(token), expiresAt: new Date(now.getTime() + STEP_UP_TTL_MS).toISOString() }, now.toISOString());
  return { ...who, headers: { ...who.headers, 'x-step-up': token } };
}

interface Call { requestId?: string; body?: unknown; key?: string; query?: string; now?: Date; institutionId?: string; on?: App }
const BODY: Partial<Record<Op, unknown>> = { createJoinRequest: { name: 'Dana E' }, refuseJoinRequest: { reason: 'not_known' } };
const call = (op: Op, who: Staff, c: Call = {}) => {
  const r = ROUTES.find((x) => x.operationId === op)!;
  const body = 'body' in c ? c.body : BODY[op];
  return dispatch(c.on ?? app, {
    method: r.method,
    url: `/v1${r.path.replace('{id}', c.institutionId ?? inst).replace('{requestId}', c.requestId ?? uuidv7(NOW))}${c.query ?? ''}`,
    headers: { ...who.headers, 'idempotency-key': c.key ?? `t2075-${uuidv7()}` },
    rawBody: body === undefined ? '' : JSON.stringify(body),
    now: c.now ?? NOW,
  });
};
async function create(who = admin, c: Call = {}): Promise<Link & { url: string; token: string }> {
  const r = await call('createJoinRequest', who, c);
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  const link = r.body as Link & { url: string };
  return { ...link, token: LINK.exec(link.url)![1]! };
}
async function submitted(now = NOW) {
  const r = await create(admin, { now });
  const session = randomBytes(32).toString('base64url');
  expect(await store.confirmPhone(db, r.token, { phone: PHONE, session }, now)).toBe(true);
  expect(await store.submit(db, r.token, session, DETAILS, now)).toBe(true);
  return r;
}
/** Live requests of `inst` made past the API, so that no staff member's hourly count is used. */
const fill = async (n: number) => {
  for (let i = 0; i < n; i++) await store.create(db, { institutionId: inst, memberName: `Person ${i}`, createdBy: admin.partyId, idempotencyKey: `t2075-fill-${i}`, token: randomBytes(32).toString('base64url') }, NOW);
};

const count = async (from: string, params: unknown[] = []) => (await db.query<{ n: number }>(`select count(*)::int as n from ${from}`, params)).rows[0]!.n;
const written = async () => [await count('org.member'), await count('org.join_request'), await count('audit.entry'), await count('identity.auth_rate_bucket')];
const row = async (id: string) => (await db.query<{ status: string; token_hash: Uint8Array; code_starts: number; session_hash: unknown; phone: unknown; first_name: unknown }>('select * from org.join_request where id = $1', [id])).rows[0]!;
const member = async (id: string) => (await db.query('select institution_id, member_name, status, import_id, member_party_id from org.member where id = $1', [id])).rows[0];
const audits = async () => (await db.query<{ actor_id: string; actor_role: string; action: string; subject: string; reason: string; payload: Record<string, string> }>('select actor_id, actor_role, action, subject, reason, payload from audit.entry where subject = $1 order by seq', [`institution:${inst}`])).rows;
/** The tables that hold `text` anywhere, as itself or as the bytes of a binary column. */
async function holding(text: string): Promise<string[]> {
  const tables = await db.query<{ t: string }>(`select format('%I.%I', table_schema, table_name) as t from information_schema.tables where table_type = 'BASE TABLE' and table_schema not in ('pg_catalog', 'information_schema')`);
  expect(tables.rows.length).toBeGreaterThan(20);
  const found: string[] = [];
  for (const { t } of tables.rows) if (await count(`${t} x where position($1 in x::text) > 0 or position($2 in x::text) > 0`, [text, Buffer.from(text).toString('hex')])) found.push(t);
  return found;
}

beforeAll(async () => {
  db = await createTestDatabase();
  store = new JoinRequestStore(db, pii);
  signingKey = await generateSigningKey();
  app = build(true, 'staging');
}, 60_000);
afterAll(() => db.close());
beforeEach(async () => {
  inst = await institution();
  admin = await person('admin');
});

describe('who may act (TST-INS-031)', () => {
  it.each(['finance', 'admin'] as const)('%s adds, lists, renews and refuses', async (role) => {
    const who = await person(role);
    const made = await create(who);
    expect((await call('listJoinRequests', who)).status).toBe(200);
    expect((await call('renewJoinLink', who, { requestId: made.id })).status).toBe(200);
    expect((await call('refuseJoinRequest', who, { requestId: made.id })).status).toBe(200);
    expect((await audits()).map((a) => [a.actor_id, a.actor_role])).toEqual(Array(3).fill([who.partyId, `org_${role}`]));
  });

  it('other staff are 403; a removed person and any staff of another institution are 404; nothing is written', async () => {
    const made = await create();
    const other = await institution();
    const people: [string, Staff, number, string][] = [
      ['staff', await person('staff'), 403, 'FORBIDDEN'],
      ['removed', await person('admin', inst, false), 404, 'NOT_FOUND'],
      ['another admin', await person('admin', other), 404, 'NOT_FOUND'],
      ['another staff', await person('staff', other), 404, 'NOT_FOUND'],
    ];
    const before = await written();
    // The role comes ahead of the key and the body.
    for (const [name, who, status, code] of people) for (const op of OPS) expect([name, op, await call(op, who, { requestId: made.id, key: 'short', body: {} })]).toMatchObject([name, op, { status, body: { code } }]);
    expect(await written()).toEqual(before);
  });

  it('a request of another institution, an unknown one and a malformed id are the same 404', async () => {
    const made = await create();
    const other = await institution();
    const theirs = await person('admin', other);
    const before = await written();
    for (const op of ['renewJoinLink', 'refuseJoinRequest'] as const) {
      const answers = [];
      for (const requestId of [made.id, uuidv7(NOW), 'not-an-id']) {
        const r = await call(op, theirs, { requestId, institutionId: other });
        expect(r).toMatchObject({ status: 404, body: { code: 'NOT_FOUND' } });
        answers.push((r.body as { detail: string }).detail);
      }
      expect(new Set(answers).size).toBe(1);
    }
    expect((await call('listJoinRequests', theirs, { institutionId: other })).body).toEqual({ items: [] });
    expect(await written()).toEqual(before);
  });

  it.each([[false, 'staging'], [true, 'prod']] as const)('flag %s in %s: every operation is FEATURE_OFF, and nothing is written', async (on, appEnv) => {
    const made = await create();
    const before = await written();
    const off = build(on, appEnv);
    for (const op of OPS) expect([op, await call(op, admin, { requestId: made.id, on: off })]).toMatchObject([op, { status: 404, body: { code: 'FEATURE_OFF' } }]);
    expect(await written()).toEqual(before);
  });
});

describe('createJoinRequest (TST-INS-031)', () => {
  it('adds one invited member and one open request, and gives the link', async () => {
    const r = await create(admin, { body: { name: '  Dana E ' } });
    expect(r).toMatchObject({ status: 'open', expiresAt: linkEnd(NOW) });
    expect(Object.keys(r).sort()).toEqual(['expiresAt', 'id', 'memberId', 'status', 'token', 'url']);
    expect(await member(r.memberId)).toEqual({ institution_id: inst, member_name: 'Dana E', status: 'invited', import_id: null, member_party_id: null });
    expect(await count('org.join_request where institution_id = $1', [inst])).toBe(1);
  });

  it('stores the SHA-256 of the token, and the token nowhere', async () => {
    const first = await create();
    const renewed = (await call('renewJoinLink', admin, { requestId: first.id })).body as Link;
    const token = LINK.exec(renewed.url!)![1]!;
    expect(Buffer.from((await row(first.id)).token_hash)).toEqual(createHash('sha256').update(token).digest());
    for (const t of [first.token, token]) expect(await holding(t)).toEqual([]);
    // The search itself finds what is there.
    expect(await holding('Dana E')).toEqual(['org.member']);
  });

  it('a replay answers the first request with no url, whatever its name, and adds and counts nothing', async () => {
    const key = `t2075-${uuidv7()}`;
    const { url, token, ...first } = await create(admin, { key });
    const hits = async () => (await db.query('select * from identity.auth_rate_bucket')).rows;
    const [before, counted] = [await written(), await hits()];
    for (const name of ['Dana E', 'Someone Else']) expect(await call('createJoinRequest', admin, { key, body: { name }, now: at(HOUR / 2) })).toMatchObject({ status: 201, body: first });
    const again = await call('createJoinRequest', admin, { key });
    expect(again.body).toEqual(first);
    expect(await written()).toEqual(before);
    expect(await hits()).toEqual(counted);
    expect(url).toContain(token);
    expect(await store.live(db, token, NOW)).toMatchObject({ id: first.id });
  });

  it('takes a name of 1 to 80 characters with no control character, and nothing else', async () => {
    await create(admin, { body: { name: 'x' } });
    await create(admin, { body: { name: '\u{1F600}'.repeat(80) } });
    const before = await written();
    for (const body of [undefined, [], {}, { name: '' }, { name: '   ' }, { name: 7 }, { name: null }, { name: 'x'.repeat(81) }, { name: 'Dana\nE' }, { name: 'Dana\u0000' }, { name: 'Dana\u202e' }, { name: '\ud800' }, { name: 'Dana', phone: PHONE }]) {
      expect([body, await call('createJoinRequest', admin, { body })]).toMatchObject([body, { status: 422, body: { code: 'VALIDATION_FAILED' } }]);
    }
    expect(await call('createJoinRequest', admin, { key: 'short' })).toMatchObject({ status: 422 });
    expect(await written()).toEqual(before);
  });
});

describe('renewJoinLink (TST-INS-031)', () => {
  it('the new link works, the first does not, and the days, the code count and the session start again', async () => {
    const first = await create();
    expect(await store.takeCodeStart(db, first.token, NOW)).toBe(true);
    expect(await store.confirmPhone(db, first.token, { phone: PHONE, session: 's'.repeat(43) }, NOW)).toBe(true);
    const later = at(24 * HOUR);
    const r = await call('renewJoinLink', admin, { requestId: first.id, now: later });
    expect(r).toMatchObject({ status: 200, body: { id: first.id, memberId: first.memberId, status: 'open', expiresAt: linkEnd(later) } });
    const token = LINK.exec((r.body as Link).url!)![1]!;
    expect(await store.live(db, first.token, later)).toBeUndefined();
    expect(await store.live(db, token, later)).toMatchObject({ id: first.id, sessionLive: false });
    expect(await row(first.id)).toMatchObject({ code_starts: 0, phone: null, session_hash: null });
  });

  it('a replay answers the same request with no url and leaves the link; another key makes another link', async () => {
    const made = await create();
    const key = `t2075-${uuidv7()}`;
    const { url, ...body } = (await call('renewJoinLink', admin, { requestId: made.id, key })).body as Link;
    const before = [await written(), await row(made.id)];
    expect(await call('renewJoinLink', admin, { requestId: made.id, key, now: at(HOUR / 2) })).toMatchObject({ status: 200, body });
    expect((await call('renewJoinLink', admin, { requestId: made.id, key })).body).toEqual(body);
    expect([await written(), await row(made.id)]).toEqual(before);
    // The same key on another request is that request's own.
    const second = await create();
    expect((await call('renewJoinLink', admin, { requestId: second.id, key })).body).toHaveProperty('url');
    const next = (await call('renewJoinLink', admin, { requestId: made.id })).body as Link;
    expect(next.url).toMatch(LINK);
    expect(next.url).not.toBe(url);
  });

  it('a replay after the request has moved on still answers it; a new renewal of it is 409', async () => {
    const made = await create();
    const key = `t2075-${uuidv7()}`;
    await call('renewJoinLink', admin, { requestId: made.id, key });
    await call('refuseJoinRequest', admin, { requestId: made.id });
    const before = await written();
    const again = await call('renewJoinLink', admin, { requestId: made.id, key });
    expect(again).toMatchObject({ status: 200, body: { id: made.id, status: 'refused' } });
    expect(again.body).not.toHaveProperty('url');
    for (const id of [made.id, (await submitted()).id]) expect(await call('renewJoinLink', admin, { requestId: id })).toMatchObject({ status: 409, body: { code: 'IDEMPOTENCY_CONFLICT' } });
    expect(await count('org.join_request where institution_id = $1', [inst])).toBe(2);
    expect((await written())[2]).toBe(before[2]! + 1); // the second creation's own entry
  });
});

describe('the limits (TST-INS-031)', () => {
  it('the 50th live request is made and the 51st is 429, until one ends', async () => {
    await fill(48);
    const one = await submitted(); // a submitted one counts too: this is the 49th
    await create();
    const before = await written();
    const hits = (await db.query('select * from identity.auth_rate_bucket')).rows;
    expect(await call('createJoinRequest', admin)).toMatchObject({ status: 429, body: { code: 'RATE_LIMITED' } });
    expect(await written()).toEqual(before);
    expect((await db.query('select * from identity.auth_rate_bucket')).rows).toEqual(hits);
    // A renewal adds no request, and another institution has its own count.
    expect((await call('renewJoinLink', admin, { requestId: (await store.create(db, { institutionId: inst, memberName: 'x', createdBy: admin.partyId, idempotencyKey: 't2075-fill-0', token: 'x' }, NOW)).request.id })).status).toBe(200);
    const other = await institution();
    await create(await person('admin', other), { institutionId: other });
    expect((await call('refuseJoinRequest', admin, { requestId: one.id })).status).toBe(200);
    await create();
  }, 30_000);

  it('20 creations and renewals an hour for one person, counted together; the 21st of either is 429 and changes nothing', async () => {
    const made = await create();
    for (let i = 0; i < 9; i++) await create();
    for (let i = 0; i < 10; i++) expect((await call('renewJoinLink', admin, { requestId: made.id, now: at(HOUR - 1) })).status).toBe(200);
    const before = [await written(), await row(made.id)];
    expect(await call('createJoinRequest', admin)).toMatchObject({ status: 429, body: { code: 'RATE_LIMITED', retryAfterSeconds: 3600 } });
    expect(await call('renewJoinLink', admin, { requestId: made.id })).toMatchObject({ status: 429, body: { code: 'RATE_LIMITED' } });
    expect([await written(), await row(made.id)]).toEqual(before);
    // A colleague has a count of their own, a refusal is not counted, and the next hour starts again.
    await create(await person('finance'));
    expect((await call('refuseJoinRequest', admin, { requestId: made.id })).status).toBe(200);
    await create(admin, { now: at(HOUR) });
  }, 30_000);
});

describe('listJoinRequests (TST-INS-031)', () => {
  const list = async (query = '') => {
    const r = await call('listJoinRequests', admin, { query });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body as { items: Record<string, unknown>[]; nextCursor?: string };
  };

  it('newest first; what the person gave is there for a submitted one only, and never the email, birth date or full phone', async () => {
    const open = await create();
    const sent = await submitted(at(1000));
    const refused = await submitted(at(2000));
    await call('refuseJoinRequest', admin, { requestId: refused.id, now: at(3000) });
    const body = await list();
    const common = (r: Link, ms: number) => ({ id: r.id, memberId: r.memberId, createdAt: at(ms).toISOString(), expiresAt: linkEnd(at(ms)) });
    expect(body).toEqual({
      items: [
        { ...common(refused, 2000), name: NOT_JOINED_NAME, status: 'refused', submittedAt: at(2000).toISOString(), decidedAt: at(3000).toISOString() },
        { ...common(sent, 1000), name: 'Dana E', status: 'submitted', submittedAt: at(1000).toISOString(), given: { firstName: 'Dana', lastName: 'Example', phoneLast4: '0001', category: 'seminary_student' } },
        { ...common(open, 0), name: 'Dana E', status: 'open' },
      ],
    });
    for (const secret of [DETAILS.email, DETAILS.dateOfBirth, PHONE, PHONE.slice(1), open.token]) expect(JSON.stringify(body)).not.toContain(secret);
    expect((await list('?status=submitted')).items.map((x) => x['id'])).toEqual([sent.id]);
    expect((await list('?status=expired')).items).toEqual([]);
  });

  it('pages by 50 with no row twice or missed, also where the times are equal', async () => {
    await fill(50);
    expect((await list())).not.toHaveProperty('nextCursor');
    await store.create(db, { institutionId: inst, memberName: 'Last', createdBy: admin.partyId, idempotencyKey: 't2075-last', token: 'last' }, NOW);
    const first = await list('?status=open');
    const second = await list(`?status=open&cursor=${first.nextCursor}`);
    expect([first.items.length, second.items.length]).toEqual([50, 1]);
    expect(second).not.toHaveProperty('nextCursor');
    expect(new Set([...first.items, ...second.items].map((x) => x['id'])).size).toBe(51);
  });

  it('refuses a status or a cursor it does not know', async () => {
    const bad = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
    for (const query of ['?status=gone', '?cursor=x', `?cursor=${bad(['yesterday', uuidv7(NOW)])}`, `?cursor=${bad([NOW.toISOString(), 'x'])}`, `?cursor=${bad({})}`]) {
      expect([query, await call('listJoinRequests', admin, { query })]).toMatchObject([query, { status: 422, body: { code: 'VALIDATION_FAILED' } }]);
    }
  });
});

describe('refuseJoinRequest (TST-INS-031)', () => {
  it.each(['open', 'submitted'] as const)('ends an %s one, clears its data and removes its member; a repeat answers the same', async (from) => {
    const made = from === 'open' ? await create() : await submitted();
    const r = await call('refuseJoinRequest', admin, { requestId: made.id, body: { reason: 'duplicate' } });
    expect(r).toMatchObject({ status: 200 });
    expect(r.body).toEqual({ id: made.id, memberId: made.memberId, status: 'refused' });
    expect(await row(made.id)).toMatchObject({ status: 'refused', phone: null, first_name: null });
    expect(await member(made.memberId)).toMatchObject({ status: 'removed', member_name: NOT_JOINED_NAME });
    expect(await store.live(db, made.token, NOW)).toBeUndefined();
    const before = await written();
    expect((await call('refuseJoinRequest', admin, { requestId: made.id, body: { reason: 'not_known' }, now: at(HOUR) })).body).toEqual(r.body);
    expect(await written()).toEqual(before);
  });

  it('an approved or an expired one is 409 and stays as it is', async () => {
    const approved = await submitted();
    expect(await store.approve(db, inst, approved.id, admin.partyId, NOW)).toBe(true);
    const expired = await create();
    await store.expireDue(at(LINK_DAYS * 24 * HOUR), 1000);
    const before = await written();
    for (const [id, status] of [[approved.id, 'approved'], [expired.id, 'expired']] as const) {
      expect(await call('refuseJoinRequest', admin, { requestId: id })).toMatchObject({ status: 409, body: { code: 'IDEMPOTENCY_CONFLICT' } });
      expect((await row(id)).status).toBe(status);
    }
    expect(await written()).toEqual(before);
  });

  it('takes one of the three reasons and needs a key', async () => {
    const made = await create();
    const before = await written();
    for (const body of [undefined, {}, { reason: 'other' }, { reason: ['duplicate'] }, { reason: 'duplicate', note: 'Dana' }]) {
      expect([body, await call('refuseJoinRequest', admin, { requestId: made.id, body })]).toMatchObject([body, { status: 422, body: { code: 'VALIDATION_FAILED' } }]);
    }
    expect(await call('refuseJoinRequest', admin, { requestId: made.id, key: 'short' })).toMatchObject({ status: 422 });
    expect(await written()).toEqual(before);
  });
});

describe('the audit (TST-INS-031)', () => {
  it('one entry for each change, with ids, a hash of the renewal key and the closed reason only', async () => {
    const made = await submitted();
    const open = await create();
    const key = `Dana-${uuidv7()}`;
    await call('renewJoinLink', admin, { requestId: open.id, key });
    await call('refuseJoinRequest', admin, { requestId: made.id, body: { reason: 'wrong_details' } });
    const by = { actor_id: admin.partyId, actor_role: 'org_admin', subject: `institution:${inst}` };
    const ids = (r: Link) => ({ requestId: r.id, memberId: r.memberId });
    expect(await audits()).toEqual([
      { ...by, action: 'institution.join.create', reason: 'join_link_created', payload: ids(made) },
      { ...by, action: 'institution.join.create', reason: 'join_link_created', payload: ids(open) },
      { ...by, action: 'institution.join.renew', reason: 'join_link_renewed', payload: { ...ids(open), keyHash: createHash('sha256').update(key).digest('hex') } },
      { ...by, action: 'institution.join.refuse', reason: 'wrong_details', payload: ids(made) },
    ]);
  });
});

describe('inviteFromJoinRequest (TST-INS-031, TST-INS-002, T-2301)', () => {
  const INVITE_DAYS = 30;
  const INVITE = /^https:\/\/app\.zuz\.example\/invite\?token=([A-Za-z0-9_-]{20,})$/;
  const inviteEnd = (from: Date) => new Date(from.getTime() + INVITE_DAYS * 24 * HOUR).toISOString();
  const invite = (requestId: string, who = admin, c: Call = {}) => call('inviteFromJoinRequest', who, { requestId, ...c });
  async function invited(requestId: string, who = admin, c: Call = {}): Promise<string> {
    const r = await invite(requestId, who, c);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return INVITE.exec((r.body as Link).url!)![1]!;
  }
  /** Someone with an account of their own, signed in to the app. */
  async function member2(): Promise<Staff> {
    const partyId = uuidv7(NOW);
    const { accessToken } = await app.services.tokens.issue({ partyId: await signedUp(app.services.identity, partyId, ['member']), deviceId: 'phone', roles: ['member'] });
    return { partyId, headers: { authorization: `Bearer ${accessToken}` } };
  }
  const accept = (token: string, who: Staff, now = NOW) =>
    dispatch(app, { method: 'POST', url: `/v1/invites/${token}/accept`, headers: { ...who.headers, 'idempotency-key': `t2301-${uuidv7()}` }, rawBody: '', now });
  const preview = async (token: string, now = NOW) => ((await dispatch(app, { method: 'GET', url: `/v1/invites/${token}`, headers: {}, rawBody: '', now })).body as { status: string }).status;
  const whole = async (id: string) => (await db.query<{ x: string }>('select r::text as x from org.join_request r where id = $1', [id])).rows[0]!.x;
  const invites = async (memberId: string) => (await db.query<{ channel: string; recipient_hash: string | null; status: string }>('select channel, recipient_hash, status from org.invite where member_id = $1 order by sent_at, id', [memberId])).rows;
  /** The rows of every table about accounts, as one text. */
  async function accounts(): Promise<string> {
    const tables = await db.query<{ t: string }>(`select format('%I.%I', table_schema, table_name) as t from information_schema.tables where table_type = 'BASE TABLE' and table_schema = 'identity' and table_name not in ('auth_rate_bucket', 'step_up') order by 1`);
    expect(tables.rows.length).toBeGreaterThan(5);
    const out: string[] = [];
    for (const { t } of tables.rows) out.push(`${t}:${(await db.query<{ h: string }>(`select count(*) || ':' || coalesce(md5(string_agg(x::text, '|' order by x::text)), '') as h from ${t} x`)).rows[0]!.h}`);
    return out.join('\n');
  }

  it.each(['finance', 'admin'] as const)('%s ends a submitted request as `invited`, with no personal value left, and gets one link for its own place', async (role) => {
    const who = await person(role);
    const r = await submitted();
    const done = await invite(r.id, who);
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body).toEqual({ id: r.id, memberId: r.memberId, status: 'invited', url: expect.stringMatching(INVITE), expiresAt: inviteEnd(NOW) });
    const token = INVITE.exec((done.body as Link).url!)![1]!;
    const after = (await db.query<Record<string, unknown>>('select * from org.join_request where id = $1', [r.id])).rows[0]!;
    expect(after).toMatchObject({ status: 'invited', decided_by: who.partyId });
    expect(new Date(after['decided_at'] as string).toISOString()).toBe(NOW.toISOString());
    for (const c of ['phone', 'first_name', 'last_name', 'email', 'date_of_birth', 'category', 'notice_version', 'session_hash', 'session_expires_at']) expect([c, after[c]]).toEqual([c, null]);
    expect(await invites(r.memberId)).toEqual([{ channel: 'link', recipient_hash: null, status: 'sent' }]);
    expect(await holding(token)).toEqual([]);
    expect(await member(r.memberId)).toMatchObject({ status: 'invited', member_party_id: null, member_name: 'Dana E' });
    expect(await preview(token)).toBe('open');
    expect((await audits()).at(-1)).toEqual({ actor_id: who.partyId, actor_role: `org_${role}`, subject: `institution:${inst}`, action: 'institution.join.invite', reason: 'join_request_invited', payload: { requestId: r.id, memberId: r.memberId } });
  });

  it('the account that has the phone is not read, changed or linked, and its details are not copied over when it accepts', async () => {
    const owner = await member2();
    await app.services.fundingDetails.set(owner.partyId, { firstName: 'Own', lastName: 'Name', email: 'own@example.com', dateOfBirth: '1999-01-01' }, NOW);
    const r = await submitted();
    const was = await accounts();
    const token = await invited(r.id);
    expect(await accounts()).toBe(was);
    expect(await accept(token, owner)).toMatchObject({ status: 200, body: { memberId: r.memberId, status: 'verified' } });
    expect(await accounts()).toBe(was);
    expect(await app.services.fundingDetails.get(owner.partyId)).toMatchObject({ firstName: 'Own', lastName: 'Name', email: 'own@example.com', dateOfBirth: '1999-01-01' });
    expect(await member(r.memberId)).toMatchObject({ status: 'verified', member_party_id: owner.partyId });
  });

  it('the key comes first (422), then the step-up (401), and nothing is written', async () => {
    const r = await submitted();
    const { 'x-step-up': _stepUp, ...headers } = admin.headers;
    const bare = { ...admin, headers };
    const before = [await written(), await whole(r.id)];
    expect(await invite(r.id, bare, { key: 'short' })).toMatchObject({ status: 422, body: { code: 'VALIDATION_FAILED' } });
    expect(await invite(r.id, bare)).toMatchObject({ status: 401, body: { code: 'STEP_UP_REQUIRED' } });
    expect(await invite(r.id, await withStepUp(admin, at(-STEP_UP_TTL_MS - 1)))).toMatchObject({ status: 401, body: { code: 'STEP_UP_REQUIRED' } });
    expect([await written(), await whole(r.id)]).toEqual(before);
    expect(await invites(r.memberId)).toEqual([]);
  });

  it('the staff row is read again behind the request\'s lock: who lost the role by then is refused, and the audit has the role they have then', async () => {
    const r = await submitted();
    let to = { role: 'staff', active: true };
    const racing = createApp({
      db: {
        query: (t, p) => db.query(t, p),
        transaction: (fn) =>
          db.transaction((tx) =>
            fn({
              ...tx,
              query: async (t, p) => {
                const found = await tx.query(t, p);
                if (/from org\.join_request .*for update/.test(t)) await tx.query('update org.staff set role = $2, active = $3 where party_id = $1', [admin.partyId, to.role, to.active]);
                return found as never;
              },
            }),
          ),
      },
      registry: new SimulatorHost().registry, market: 'IL', signingKey, issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, { 'phase1.joinPage': true }), pii, identity: new PostgresIdentityRepository(db, pii), appEnv: 'staging',
    });
    expect(await invite(r.id, admin, { on: racing })).toMatchObject({ status: 403, body: { code: 'FORBIDDEN' } });
    to = { role: 'admin', active: false };
    expect(await invite(r.id, admin, { on: racing })).toMatchObject({ status: 404, body: { code: 'NOT_FOUND' } });
    expect((await row(r.id)).status).toBe('submitted');
    to = { role: 'finance', active: true };
    expect((await invite(r.id, admin, { on: racing })).status).toBe(200);
    expect((await audits()).at(-1)).toMatchObject({ action: 'institution.join.invite', actor_role: 'org_finance' });
  });

  it('a request of another institution, an unknown one and a malformed id are the same 404', async () => {
    const r = await submitted();
    const other = await institution();
    const theirs = await person('admin', other);
    for (const id of [r.id, uuidv7(NOW), 'not-an-id']) expect(await invite(id, theirs, { institutionId: other })).toMatchObject({ status: 404, body: { code: 'NOT_FOUND', detail: 'Join request not found' } });
    expect((await row(r.id)).status).toBe('submitted');
  });

  it('a request that is open, refused, approved, expired or past its days is 409, and nothing is written', async () => {
    const open = await create();
    const refused = await submitted();
    await call('refuseJoinRequest', admin, { requestId: refused.id });
    const approved = await submitted();
    expect(await store.approve(db, inst, approved.id, admin.partyId, NOW)).toBe(true);
    const late = at(DECISION_DAYS * 24 * HOUR);
    const old = await submitted();
    const expired = await submitted(at(-DECISION_DAYS * 24 * HOUR));
    await store.expireDue(NOW, 1000);
    expect((await row(expired.id)).status).toBe('expired');
    const before = await written();
    for (const r of [open, refused, approved, expired]) expect([r.id, await invite(r.id)]).toMatchObject([r.id, { status: 409, body: { code: 'IDEMPOTENCY_CONFLICT' } }]);
    expect(await invite(old.id, await withStepUp(admin, late), { now: late })).toMatchObject({ status: 409, body: { code: 'IDEMPOTENCY_CONFLICT' } });
    expect(await written()).toEqual(before);
    for (const r of [open, refused, approved, expired, old]) expect(await invites(r.memberId)).toEqual([]);
  });

  it('a repeat of the key answers the same request with no link, also once the place is taken, and writes nothing', async () => {
    const r = await submitted();
    const key = `t2301-${uuidv7()}`;
    const token = await invited(r.id, admin, { key });
    const same = { id: r.id, memberId: r.memberId, status: 'invited', expiresAt: inviteEnd(NOW) };
    const before = [await written(), await invites(r.memberId)];
    expect((await invite(r.id, admin, { key, now: at(1000) })).body).toEqual(same);
    expect([await written(), await invites(r.memberId)]).toEqual(before);
    expect(await preview(token)).toBe('open');
    expect((await accept(token, await member2())).status).toBe(200);
    expect((await invite(r.id, admin, { key })).body).toEqual(same);
  });

  it('a new key on an `invited` request answers a new link and ends the earlier one; the request row stays byte for byte', async () => {
    const r = await submitted();
    const first = await invited(r.id);
    const was = await whole(r.id);
    const colleague = await person('finance');
    const second = await invited(r.id, colleague, { now: at(1000) });
    expect(second).not.toBe(first);
    expect(await whole(r.id)).toBe(was);
    expect((await invites(r.memberId)).map((i) => i.status)).toEqual(['expired', 'sent']);
    expect([await preview(first), await preview(second)]).toEqual(['expired', 'open']);
    const dana = await member2();
    expect(await accept(first, dana)).toMatchObject({ status: 404 });
    expect((await accept(second, dana)).status).toBe(200);
    expect((await accept(second, await member2())).status).toBe(404);
    expect((await audits()).at(-1)).toMatchObject({ actor_id: colleague.partyId, action: 'institution.join.invite', reason: 'join_invite_renewed', payload: { requestId: r.id, memberId: r.memberId } });
  });

  it('a link whose days ran out is replaced by a new one', async () => {
    const r = await submitted();
    const first = await invited(r.id);
    const later = at(INVITE_DAYS * 24 * HOUR);
    expect(await accept(first, await member2(), later)).toMatchObject({ status: 404 });
    const second = await invited(r.id, await withStepUp(admin, later), { now: later });
    expect((await accept(second, await member2(), later)).status).toBe(200);
  });

  it.each([
    ['verified', `status = 'verified', member_party_id = gen_random_uuid()`],
    ['held by an account', `member_party_id = gen_random_uuid()`],
    ['removed', `status = 'removed'`],
    ['declined', `status = 'declined'`],
  ])('a place that is %s is 409 from either status, and nothing is written', async (_name, change) => {
    const sent = await submitted();
    const again = await submitted();
    await invited(again.id);
    for (const r of [sent, again]) {
      await db.query(`update org.member set ${change} where id = $1`, [r.memberId]);
      const before = [await written(), await whole(r.id), await invites(r.memberId)];
      expect(await invite(r.id)).toMatchObject({ status: 409, body: { code: 'IDEMPOTENCY_CONFLICT' } });
      expect([await written(), await whole(r.id), await invites(r.memberId)]).toEqual(before);
    }
  });

  it('an `invited` request cannot be approved, refused or renewed, and its time does not end it', async () => {
    const r = await submitted();
    const token = await invited(r.id);
    const was = await whole(r.id);
    for (const op of ['refuseJoinRequest', 'renewJoinLink'] as const) expect(await call(op, admin, { requestId: r.id })).toMatchObject({ status: 409 });
    const approve = ROUTES.find((x) => x.operationId === 'approveJoinRequest')!;
    expect(await dispatch(app, { method: 'POST', url: `/v1${approve.path.replace('{id}', inst).replace('{requestId}', r.id)}`, headers: { ...admin.headers, 'idempotency-key': `t2301-${uuidv7()}` }, rawBody: '', now: NOW })).toMatchObject({ status: 409 });
    await store.expireDue(at(365 * 24 * HOUR), 1000);
    expect(await whole(r.id)).toBe(was);
    expect(await preview(token)).toBe('open');
  });

  it('counts with the other links of the hour, and a refused one leaves the earlier link as it was', async () => {
    const r = await submitted();
    const token = await invited(r.id);
    for (let i = 0; i < 18; i++) await create();
    const before = [await written(), await invites(r.memberId)];
    expect(await invite(r.id)).toMatchObject({ status: 429, body: { code: 'RATE_LIMITED' } });
    expect([await written(), await invites(r.memberId)]).toEqual(before);
    expect(await preview(token)).toBe('open');
  }, 30_000);

  it('the list has the `invited` ones, and with place=free only those whose place nobody took, with the end of their newest link', async () => {
    const [free, taken, removed] = [await submitted(at(3)), await submitted(at(2)), await submitted(at(1))];
    await submitted();
    await invited(free.id);
    await invited(free.id, admin, { now: at(5000) });
    expect((await accept(await invited(taken.id), await member2())).status).toBe(200);
    await invited(removed.id);
    await db.query(`update org.member set status = 'removed' where id = $1`, [removed.memberId]);
    const list = async (query: string) => ((await call('listJoinRequests', admin, { query })).body as { items: Record<string, unknown>[] }).items;
    expect((await list('?status=invited')).map((x) => x['id'])).toEqual([free.id, taken.id, removed.id]);
    expect(await list('?status=invited&place=free')).toEqual([
      { id: free.id, memberId: free.memberId, name: 'Dana E', status: 'invited', createdAt: at(3).toISOString(), expiresAt: inviteEnd(at(5000)), submittedAt: at(3).toISOString(), decidedAt: NOW.toISOString() },
    ]);
    expect(await call('listJoinRequests', admin, { query: '?place=taken' })).toMatchObject({ status: 422, body: { code: 'VALIDATION_FAILED' } });
  });

  it('one person has a place at two institutions, a second place at neither, and a per-diem at each', async () => {
    const host = new SimulatorHost();
    host.registry.register('member-account', 'simulator', () => new MemberAccountSimulator(fixedClock('2026-12-01T00:00:00Z')));
    host.registry.bind({ capability: 'member-account', market: 'IL', provider: 'simulator', mode: 'sandbox' });
    const banked = createApp({
      db, registry: host.registry, market: 'IL', signingKey, issuer: 'https://api.zuz.example', clock: () => NOW, pii, identity: new PostgresIdentityRepository(db, pii), appEnv: 'staging',
      flags: new StaticFlags(undefined, { 'phase1.joinPage': true, 'wallet.perDiem': true, 'institutions.usBanking': true }),
      memberAccountOwners: { read: async () => ({ owner: { firstName: 'Dana', lastName: 'Example', email: 'dana@example.com', mobile: PHONE, dateOfBirth: '2001-02-03' } }) },
      perDiem: { crowdedBinding: 'sandbox' },
    });
    const dana = await member2();
    const places: string[] = [];
    for (let i = 0; i < 2; i++) {
      if (i) {
        inst = await institution();
        admin = await person('admin');
      }
      const r = await submitted();
      expect((await accept(await invited(r.id), dana)).status).toBe(200);
      const twice = await submitted();
      expect(await accept(await invited(twice.id), dana)).toMatchObject({ status: 409, body: { code: 'IDEMPOTENCY_CONFLICT' } });
      await decideKyb(db, inst, 'approved');
      await banked.services.usBanking.link(inst, uuidv7(NOW), { holder: 'institution', usEntity: { legalName: 'ent_ok Friends of Example', ein: `12-345678${i}` } }, `t2301-link-${uuidv7()}`, '198.51.100.4', NOW);
      const ref = (await banked.services.usBanking.account(inst))!.ref!;
      await banked.services.usBanking.onProviderApplication(ref, host.simulators['institution-banking'].decide(ref), NOW);
      const open = ROUTES.find((x) => x.operationId === 'openMemberPerDiem')!;
      const opened = await dispatch(banked, { method: open.method, url: `/v1${open.path.replace('{id}', inst).replace('{memberId}', r.memberId)}`, headers: { ...admin.headers, 'idempotency-key': `t2301-${uuidv7()}` }, rawBody: '', now: NOW });
      expect(opened, JSON.stringify(opened.body)).toMatchObject({ status: 200, body: { enrolmentId: r.memberId, status: 'open', created: true } });
      places.push(r.memberId);
    }
    expect((await db.query<{ id: string }>('select id from org.member where member_party_id = $1 order by created_at, id', [dana.partyId])).rows.map((x) => x.id).sort()).toEqual([...places].sort());
  }, 30_000);
});
