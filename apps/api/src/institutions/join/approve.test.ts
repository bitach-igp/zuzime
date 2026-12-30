// TST-INS-031 (T-2078): an approval turns a submitted join request into an account and a `verified` roster member in one transaction, and
// goes on to the per-diem open. Every "nothing is written" here compares all the tables of the database, before and after.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Secret, uuidv7 } from '@zuz/domain';
import { MemberAccountSimulator, fixedClock } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../../app.ts';
import { PostgresIdentityRepository } from '../../auth/pg-repository.ts';
import { STEP_UP_TTL_MS } from '../../auth/step-up.ts';
import { generateSigningKey, type SigningKey } from '../../auth/tokens.ts';
import { StaticFlags } from '../../billing/capabilities.ts';
import { sha256Url } from '../../crypto/hash.ts';
import { createPiiCipher } from '../../crypto/pii.ts';
import type { Database, SqlClient } from '../../db.ts';
import { ROUTES } from '../../routes.ts';
import { dispatch } from '../../server.ts';
import { signedUp } from '../../test-accounts.ts';
import { createTestDatabase, type TestDatabase } from '../../test-db.ts';
import { decideKyb } from '../../test-institution.ts';
import type { SubAccountOwnerDetails } from '../../wallet/sub-accounts.ts';
import { DECISION_DAYS, JoinRequestStore, type JoinDetails } from './store.ts';

const NOW = new Date('2026-12-28T09:00:00.000Z');
const DAY = 86_400_000;
const before = (ms: number) => new Date(NOW.getTime() - ms);
const DETAILS: JoinDetails = { firstName: 'Dana', lastName: 'Exemplar', email: 'dana@example.com', dateOfBirth: '2001-02-03', category: 'seminary_student', noticeVersion: 'partner-email-v1' };
const secret = () => randomBytes(32).toString('base64url');
type Role = 'staff' | 'finance' | 'admin';
interface Staff { partyId: string; headers: Record<string, string> }
interface Request { id: string; memberId: string; phone: string }

const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
let real: TestDatabase;
let db: Database;
/** Runs after each statement of a transaction, on that transaction. */
let after: ((sql: string, tx: SqlClient) => Promise<void> | void) | undefined;
let identity: PostgresIdentityRepository;
let store: JoinRequestStore;
let signingKey: SigningKey;
let host: SimulatorHost;
let app: App;
let inst: string;
let admin: Staff;
let phones = 0;
/** Every method called on the simulator of the per-diem bank. */
const bankCalls: string[] = [];
const bank = new Proxy(new MemberAccountSimulator(fixedClock('2026-12-01T00:00:00Z')), {
  get(target, name) {
    const v = Reflect.get(target, name, target) as unknown;
    return typeof v === 'function' ? (...args: unknown[]) => (bankCalls.push(String(name)), (v as (...a: unknown[]) => unknown).apply(target, args)) : v;
  },
});
/** What the real reader answered, read before the per-diem open: PGlite has one connection, which that open's transaction holds. */
const owners = new Map<string, SubAccountOwnerDetails | undefined>();

const build = (o: { on?: boolean; appEnv?: 'staging' | 'prod'; enrolments?: string[]; platform?: string } = {}): App =>
  createApp({
    db, registry: host.registry, market: 'IL', signingKey, issuer: 'https://api.zuz.example', clock: () => NOW, pii, identity, appEnv: o.appEnv ?? 'staging',
    flags: new StaticFlags(undefined, { 'phase1.joinPage': o.on ?? true, 'wallet.perDiem': true, 'institutions.usBanking': true }),
    memberAccountOwners: { read: async (partyId) => owners.get(partyId) },
    ...(o.platform ? { usBankingPlatformEntityRef: o.platform } : {}),
    perDiem: { crowdedBinding: 'sandbox', ...(o.enrolments ? { enrolments: o.enrolments } : {}) },
  });

async function institution(): Promise<string> {
  const id = uuidv7(NOW);
  await real.query(`insert into org.institution (id, name, market) values ($1, 'Example Seminary', 'IL')`, [id]);
  return id;
}
async function setStepUp(headers: Record<string, string>, expiresAt = new Date(NOW.getTime() + STEP_UP_TTL_MS)): Promise<Record<string, string>> {
  const { sessionId } = await app.services.tokens.verifyAccess(headers['authorization']!.slice('Bearer '.length));
  const token = `su_${secret()}`;
  await identity.putStepUp({ sessionId, tokenHash: sha256Url(token), expiresAt: expiresAt.toISOString() }, before(DAY).toISOString());
  return { ...headers, 'x-step-up': token };
}
/** A signed-in person with a fresh step-up, whose row at `institutionId` has `role`; the token has every role, so only the row decides. */
async function person(role: Role, institutionId = inst, active = true): Promise<Staff> {
  const partyId = uuidv7(NOW);
  const roles = ['org_staff', 'org_finance', 'org_admin'];
  await real.query('insert into org.staff (party_id, institution_id, role, active) values ($1, $2, $3, $4)', [partyId, institutionId, role, active]);
  const { accessToken } = await app.services.tokens.issue({ partyId: await signedUp(identity, partyId, roles), deviceId: 'web', roles });
  return { partyId, headers: await setStepUp({ authorization: `Bearer ${accessToken}` }) };
}
const nextPhone = () => `+9725000${String(10_000 + ++phones)}`;

async function opened(at = NOW, institutionId = inst): Promise<Request & { token: string }> {
  const token = secret();
  const { request } = await store.create(real, { institutionId, memberName: 'Dana E', createdBy: uuidv7(NOW), idempotencyKey: `t2078-${uuidv7()}`, token }, at);
  return { id: request.id, memberId: request.memberId, phone: nextPhone(), token };
}
async function submitted(o: { at?: Date; phone?: string; institutionId?: string } = {}): Promise<Request> {
  const at = o.at ?? NOW;
  const { token, ...r } = await opened(at, o.institutionId);
  const [phone, session] = [o.phone ?? r.phone, secret()];
  expect(await store.confirmPhone(real, token, { phone, session }, at)).toBe(true);
  expect(await store.submit(real, token, session, DETAILS, at)).toBe(true);
  return { ...r, phone };
}

const call = (operationId: string, path: Record<string, string>, who: Staff, o: { key?: string | null; headers?: Record<string, string>; on?: App } = {}) => {
  const r = ROUTES.find((x) => x.operationId === operationId)!;
  const headers = { ...(o.headers ?? who.headers), ...(o.key === null ? {} : { 'idempotency-key': o.key ?? `t2078-${uuidv7()}` }) };
  return dispatch(o.on ?? app, { method: r.method, url: `/v1${r.path.replace(/\{(\w+)\}/g, (_m, k: string) => path[k]!)}`, headers, rawBody: '', now: NOW });
};
const approve = (r: { id: string }, who: Staff = admin, o: Parameters<typeof call>[3] & { institutionId?: string } = {}) => call('approveJoinRequest', { id: o.institutionId ?? inst, requestId: r.id }, who, o);
const answer = (r: Request) => ({ id: r.id, memberId: r.memberId, status: 'approved' });

/** Every table, as the hash of its rows. */
async function everything(): Promise<Record<string, string>> {
  const tables = await real.query<{ t: string }>(`select format('%I.%I', table_schema, table_name) as t from information_schema.tables where table_type = 'BASE TABLE' and table_schema not in ('pg_catalog', 'information_schema')`);
  expect(tables.rows.length).toBeGreaterThan(20);
  const out: Record<string, string> = {};
  for (const { t } of tables.rows) out[t] = (await real.query<{ h: string }>(`select count(*) || ':' || coalesce(md5(string_agg(x::text, '|' order by x::text)), '') as h from ${t} x`)).rows[0]!.h;
  return out;
}
const member = async (id: string) => (await real.query<{ status: string; member_party_id: string | null; member_name: string }>('select status, member_party_id, member_name from org.member where id = $1', [id])).rows[0]!;
const status = async (id: string) => (await real.query<{ status: string }>('select status from org.join_request where id = $1', [id])).rows[0]!.status;
const audits = async () => (await real.query<{ actor_id: string; actor_role: string; action: string; subject: string; reason: string; payload: Record<string, unknown> }>('select actor_id, actor_role, action, subject, reason, payload from audit.entry where subject = $1 order by seq', [`institution:${inst}`])).rows;
const auditCount = async () => (await real.query<{ n: number }>('select count(*)::int as n from audit.entry')).rows[0]!.n;

beforeAll(async () => {
  real = await createTestDatabase();
  db = {
    query: (t, p) => real.query(t, p),
    transaction: (fn) =>
      real.transaction((tx) => {
        const query: SqlClient['query'] = async (t, p) => {
          const r = await tx.query(t, p);
          await after?.(t, tx);
          return r as never;
        };
        return fn({ ...tx, query });
      }),
  };
  identity = new PostgresIdentityRepository(db, pii);
  store = new JoinRequestStore(real, pii);
  signingKey = await generateSigningKey();
  host = new SimulatorHost();
  host.registry.register('member-account', 'simulator', () => bank);
  host.registry.bind({ capability: 'member-account', market: 'IL', provider: 'simulator', mode: 'sandbox' });
  app = build();
}, 60_000);
afterAll(() => real.close());
beforeEach(async () => {
  after = undefined;
  vi.restoreAllMocks();
  inst = await institution();
  admin = await person('admin');
  bankCalls.length = 0;
});

describe('who may approve (TST-INS-031)', () => {
  it.each(['finance', 'admin'] as const)('%s approves, and the audit entry has their role', async (role) => {
    const who = await person(role);
    const r = await submitted();
    expect(await approve(r, who)).toMatchObject({ status: 200, body: answer(r) });
    expect((await audits()).map((a) => [a.actor_id, a.actor_role])).toEqual([[who.partyId, `org_${role}`]]);
  });

  it('other staff are 403; a removed person and staff of another institution are 404, before the key and the step-up; nothing is written', async () => {
    const r = await submitted();
    const other = await institution();
    const people: [string, Staff, number, string][] = [
      ['staff', await person('staff'), 403, 'FORBIDDEN'],
      ['removed', await person('admin', inst, false), 404, 'NOT_FOUND'],
      ['another admin', await person('admin', other), 404, 'NOT_FOUND'],
      ['another staff', await person('staff', other), 404, 'NOT_FOUND'],
    ];
    const was = await everything();
    for (const [name, who, code, problem] of people) {
      const { 'x-step-up': _stepUp, ...headers } = who.headers;
      expect([name, await approve(r, who, { key: null, headers })]).toMatchObject([name, { status: code, body: { code: problem } }]);
      expect([name, await approve(r, who)]).toMatchObject([name, { status: code, body: { code: problem } }]);
    }
    expect(await approve(r, admin, { headers: {} })).toMatchObject({ status: 401, body: { code: 'UNAUTHENTICATED' } });
    expect(await everything()).toEqual(was);
  });

  it('then the key (422), then the step-up (401), then the request (404); nothing is written', async () => {
    const r = await submitted();
    const unknown = { id: uuidv7(NOW) };
    const { 'x-step-up': _stepUp, ...noStepUp } = admin.headers;
    const was = await everything();
    for (const key of [null, 'short', 'k'.repeat(129)]) expect(await approve(unknown, admin, { key, headers: noStepUp })).toMatchObject({ status: 422, body: { code: 'VALIDATION_FAILED' } });
    for (const headers of [noStepUp, { ...noStepUp, 'x-step-up': 'su_wrong' }]) for (const which of [r, unknown]) expect(await approve(which, admin, { headers })).toMatchObject({ status: 401, body: { code: 'STEP_UP_REQUIRED' } });
    const elsewhere = await submitted({ institutionId: await institution() });
    const withElsewhere = await everything();
    for (const which of [unknown, elsewhere, { id: 'not-a-uuid' }]) expect([which.id, await approve(which)]).toMatchObject([which.id, { status: 404, body: { code: 'NOT_FOUND' } }]);
    expect(await everything()).toEqual(withElsewhere);
    expect({ ...withElsewhere, 'org.institution': '', 'org.member': '', 'org.join_request': '' }).toEqual({ ...was, 'org.institution': '', 'org.member': '', 'org.join_request': '' });
  });

  it('a step-up past its 5 minutes is 401', async () => {
    const r = await submitted();
    const headers = await setStepUp(admin.headers, before(1));
    expect(await approve(r, admin, { headers })).toMatchObject({ status: 401, body: { code: 'STEP_UP_REQUIRED' } });
    expect(await status(r.id)).toBe('submitted');
  });

  it('is off with the flag off, and in production', async () => {
    const r = await submitted();
    for (const on of [build({ on: false }), build({ appEnv: 'prod' })]) expect(await approve(r, admin, { on })).toMatchObject({ status: 404, body: { code: 'FEATURE_OFF' } });
    expect(await status(r.id)).toBe('submitted');
  });

  it('the staff row is read again behind the request\'s lock: who lost the role by then is refused, and the audit has the role they have then', async () => {
    const r = await submitted();
    let to: { role: Role; active: boolean } = { role: 'staff', active: true };
    after = async (sql, tx) => {
      if (/from org\.join_request .*for update/.test(sql)) await tx.query('update org.staff set role = $2, active = $3 where party_id = $1', [admin.partyId, to.role, to.active]);
    };
    const was = await everything();
    expect(await approve(r)).toMatchObject({ status: 403, body: { code: 'FORBIDDEN' } });
    to = { role: 'admin', active: false };
    expect(await approve(r)).toMatchObject({ status: 404, body: { code: 'NOT_FOUND' } });
    expect(await everything()).toEqual(was);
    to = { role: 'finance', active: true };
    expect((await approve(r)).status).toBe(200);
    expect((await audits()).map((a) => a.actor_role)).toEqual(['org_finance']);
  });
});

describe('what an approval makes (TST-INS-031)', () => {
  it('one account with no passkey, its profile and its details, and a `verified` member; the request keeps no personal value; no bank call', async () => {
    const r = await submitted();
    const done = await approve(r);
    expect(done.status).toBe(200);
    expect(done.body).toEqual(answer(r));

    const m = await member(r.memberId);
    expect(m).toMatchObject({ status: 'verified', member_name: 'Dana E' });
    const party = m.member_party_id!;
    expect(await identity.findUserByPhone(r.phone)).toEqual({ partyId: party, phone: r.phone, status: 'active', roles: ['member'], createdAt: NOW.toISOString() });
    expect(await identity.listPasskeys(party)).toEqual([]);
    expect(await identity.listSessions(party)).toEqual([]);
    expect(await app.services.recipientProfile.get(party)).toEqual({ category: DETAILS.category, program: null, israelConnection: null, updatedAt: NOW.toISOString() });
    expect(await app.services.fundingDetails.get(party)).toEqual({ firstName: DETAILS.firstName, lastName: DETAILS.lastName, email: DETAILS.email, dateOfBirth: DETAILS.dateOfBirth, updatedAt: NOW.toISOString() });

    const row = (await real.query<Record<string, unknown>>('select * from org.join_request where id = $1', [r.id])).rows[0]!;
    expect(row).toMatchObject({ status: 'approved', decided_by: admin.partyId });
    for (const c of ['phone', 'first_name', 'last_name', 'email', 'date_of_birth', 'category', 'notice_version', 'session_hash']) expect([c, row[c]]).toEqual([c, null]);
    expect(bankCalls).toEqual([]);
  });

  it('exactly one audit entry: the staff member, the ids and the names of the fields, and no value', async () => {
    const r = await submitted();
    const n = await auditCount();
    await approve(r);
    expect(await auditCount()).toBe(n + 1);
    const [entry] = await audits();
    expect(entry).toEqual({
      actor_id: admin.partyId,
      actor_role: 'org_admin',
      action: 'institution.join.approve',
      subject: `institution:${inst}`,
      reason: 'join_request_approved',
      payload: { requestId: r.id, memberId: r.memberId, fields: ['phone', 'category', 'firstName', 'lastName', 'email', 'dateOfBirth'], noticeVersion: 'partner-email-v1' },
    });
    for (const v of [r.phone, DETAILS.firstName, DETAILS.lastName, DETAILS.email, DETAILS.dateOfBirth, DETAILS.category]) expect(JSON.stringify(entry)).not.toContain(v);
    expect((await app.services.audit.verify()).ok).toBe(true);
  });

  it('a repeat answers the same and adds nothing, with the same key, another key or another approver', async () => {
    const r = await submitted();
    const key = `t2078-${uuidv7()}`;
    const other = await person('finance');
    await approve(r, admin, { key });
    const was = await everything();
    for (const [who, k] of [[admin, key], [admin, undefined], [other, undefined]] as const) expect(await approve(r, who, k ? { key: k } : {})).toMatchObject({ status: 200, body: answer(r) });
    expect(await everything()).toEqual(was);
  });

  it('takes its locks in the order of lock-order.md, the audit chain last and once', async () => {
    const r = await submitted();
    const seen: string[] = [];
    after = (sql) => void seen.push(sql.replace(/\s+/g, ' '));
    await approve(r);
    const steps: [string, RegExp][] = [
      ['request', /from org\.join_request .*for update/],
      ['staff', /from org\.staff .*for share/],
      ['member', /from org\.member .*for update/],
      ['user', /insert into identity\.user_account/],
      ['profile lock', /recipient-profile:/],
      ['profile', /insert into identity\.recipient_profile /],
      ['details', /insert into identity\.member_funding_details/],
      ['member ends', /update org\.member/],
      ['request ends', /update org\.join_request/],
      ['chain', /pg_advisory_xact_lock\(\$1::int, \$2::int\)/],
      ['entry', /insert into audit\.entry/],
    ];
    expect(seen.flatMap((s) => steps.filter(([, p]) => p.test(s)).map(([n]) => n))).toEqual(steps.map(([n]) => n));
  });
});

describe('what an approval refuses (TST-INS-031)', () => {
  it.each(['active', 'closed'] as const)('a phone with an account (%s) is 409 account_exists; every row stays byte for byte, and nothing of it is answered', async (standing) => {
    const partyId = uuidv7(NOW);
    const r = await submitted();
    await identity.createUser({ partyId, phone: r.phone, status: standing, roles: ['member'], createdAt: before(DAY).toISOString() });
    await app.services.fundingDetails.set(partyId, { firstName: 'Else', lastName: 'Body', email: 'else@example.com' }, before(DAY));
    await app.services.recipientProfile.set(partyId, { category: 'rabbi' }, before(DAY));
    const was = await everything();
    const refused = await approve(r);
    expect(refused).toMatchObject({ status: 409, body: { code: 'IDEMPOTENCY_CONFLICT', reason: 'account_exists' } });
    for (const v of [partyId, r.phone, r.phone.slice(-4), 'Else', standing]) expect(JSON.stringify({ ...(refused.body as object), traceId: '' })).not.toContain(v);
    expect(await everything()).toEqual(was);
    expect(await status(r.id)).toBe('submitted');
  });

  it('an account made after the check is found by the unique index: the same answer, and nothing is written', async () => {
    const r = await submitted();
    await identity.createUser({ partyId: uuidv7(NOW), phone: r.phone, status: 'active', roles: ['member'], createdAt: NOW.toISOString() });
    const was = await everything();
    const checked = vi.spyOn(identity, 'findUserByPhone').mockResolvedValue(undefined);
    expect(await approve(r)).toMatchObject({ status: 409, body: { code: 'IDEMPOTENCY_CONFLICT', reason: 'account_exists' } });
    expect(checked).toHaveBeenCalledTimes(1);
    expect(await everything()).toEqual(was);
  });

  it('a request that is open, refused, expired or past its days for a decision is 409, and nothing is written', async () => {
    const refused = await submitted();
    expect(await store.refuse(real, inst, refused.id, admin.partyId, NOW)).toBe(true);
    const expired = await submitted({ at: before(DECISION_DAYS * DAY) });
    await store.expireDue(NOW, 500);
    const late = await submitted({ at: before(DECISION_DAYS * DAY) });
    const cases = { open: await opened(), refused, expired, submitted: late };
    for (const [name, r] of Object.entries(cases)) expect([name, await status(r.id)]).toEqual([name, name]);
    const was = await everything();
    for (const [name, r] of Object.entries(cases)) {
      const got = await approve(r);
      expect([name, got]).toMatchObject([name, { status: 409, body: { code: 'IDEMPOTENCY_CONFLICT' } }]);
      expect(got.body).not.toHaveProperty('reason');
    }
    expect(await everything()).toEqual(was);
  });

  it.each([
    ['removed', `status = 'removed'`],
    ['taken by an account', `member_party_id = gen_random_uuid()`],
  ])('a roster place that is %s is 409, and nothing is written', async (_name, change) => {
    const r = await submitted();
    await real.query(`update org.member set ${change} where id = $1`, [r.memberId]);
    const was = await everything();
    expect(await approve(r)).toMatchObject({ status: 409, body: { code: 'IDEMPOTENCY_CONFLICT' } });
    expect(await everything()).toEqual(was);
  });

  it.each([
    ['the account', /insert into identity\.user_account/],
    ['the profile', /insert into identity\.recipient_profile /],
    ['the profile\'s history', /insert into identity\.recipient_profile_history/],
    ['the details', /insert into identity\.member_funding_details/],
    ['the member', /update org\.member/],
    ['the request', /update org\.join_request/],
    ['the audit entry', /insert into audit\.entry/],
  ])('a failure right after %s is written leaves nothing, and a new try then succeeds', async (_name, write) => {
    const r = await submitted();
    const was = await everything();
    let failed = 0;
    after = (sql) => {
      if (write.test(sql)) {
        failed += 1;
        throw new Error('the database went away');
      }
    };
    expect((await approve(r)).status).toBe(500);
    expect(failed).toBe(1);
    expect(await everything()).toEqual(was);
    after = undefined;
    expect(await approve(r)).toMatchObject({ status: 200, body: answer(r) });
  });
});

describe('from the approval to the per-diem account (TST-INS-031, TST-WAL-002)', () => {
  const open = (r: Request, on: App) => call('openMemberPerDiem', { id: inst, memberId: r.memberId }, admin, { on });
  const opens = () => bankCalls.filter((c) => c === 'openAccount').length;
  let platform: App;
  beforeEach(async () => {
    platform = build();
    await decideKyb(real, inst, 'approved');
    await platform.services.usBanking.link(inst, uuidv7(NOW), { holder: 'institution', usEntity: { legalName: 'ent_ok Friends of Example', ein: '12-3456789' } }, `t2078-link-${uuidv7()}`, '198.51.100.4', NOW);
    const ref = (await platform.services.usBanking.account(inst))!.ref!;
    await platform.services.usBanking.onProviderApplication(ref, host.simulators['institution-banking'].decide(ref), NOW);
  });
  /** A request submitted on the join page that staff approve; the details are read as the open will read them. */
  async function approved(dateOfBirth = DETAILS.dateOfBirth): Promise<Request> {
    const { token, ...r } = await opened(NOW);
    const session = secret();
    expect(await store.confirmPhone(real, token, { phone: r.phone, session }, NOW)).toBe(true);
    const rawBody = JSON.stringify({ token, session, ...DETAILS, dateOfBirth });
    expect(await dispatch(app, { method: 'POST', url: '/v1/join/submit', headers: {}, rawBody, now: NOW })).toMatchObject({ status: 200, body: { status: 'received' } });
    expect((await approve(r)).status).toBe(200);
    expect(bankCalls).toEqual([]);
    const party = (await member(r.memberId)).member_party_id!;
    owners.set(party, await app.services.fundingDetails.read(party));
    expect(owners.get(party)).toEqual({ owner: { firstName: DETAILS.firstName, lastName: DETAILS.lastName, email: DETAILS.email, mobile: r.phone, dateOfBirth } });
    return r;
  }

  it('an adult opens, and a replay makes no second account (T-2290)', async () => {
    const r = await approved();
    expect(await open(r, platform)).toMatchObject({ status: 200, body: { enrolmentId: r.memberId, status: 'open', created: true } });
    expect(await open(r, platform)).toMatchObject({ status: 200, body: { enrolmentId: r.memberId, status: 'open', created: false } });
    expect(opens()).toBe(1);
  });

  it('a holder of 16 is submitted and approved to the roster, and the open is refused with no bank call (T-2290, T-2291)', async () => {
    const r = await approved('2010-12-28');
    expect(await open(r, platform)).toMatchObject({ status: 422, body: { code: 'VALIDATION_FAILED', eligibilityRequired: true, reason: 'guardian_consent_required' } });
    expect(opens()).toBe(0);
  });

  it('while enrolments are named, an adult who is not is refused and one who is opens', async () => {
    const r = await approved();
    expect(await open(r, build({ enrolments: [uuidv7(NOW)] }))).toMatchObject({ status: 422, body: { eligibilityRequired: true } });
    expect(opens()).toBe(0);
    expect(await open(r, build({ enrolments: [r.memberId] }))).toMatchObject({ status: 200, body: { status: 'open', created: true } });
    expect(opens()).toBe(1);
  });
});
