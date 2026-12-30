// T-1488 the staff management routes over dispatch(app) on PGlite with the real migrations: TST-AUTH-011 (a) to (h), TST-AUTH-012 (floor, over the wire),
// TST-ADM-001 (the audit rows carry no code). Every staff token comes from T-1493's `staffFor` (a real account, roles and live session).
// (e)'s Spectral run is the gate's command; the contract tests here pin the route table, the methods and the MCP gateway.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { exportJWK, generateKeyPair } from 'jose';
import { Secret, uuidv7 } from '@zuz/domain';
import { fixedClock } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import { TOOLS } from '../mcp/tools/registry.ts';
import { ROUTES } from '../routes.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { staffFor, stepUpHeaders } from '../test-staff.ts';
import { inviteHash } from './staff-invites.ts';
import { StaffRepository } from './staff-repository.ts';
import { signedUp } from '../test-accounts.ts';

const START = new Date('2026-12-14T09:00:00Z');
const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
const REFUSED = { code: 'FORBIDDEN', detail: 'Not permitted' };
const UNKNOWN = { code: 'NOT_FOUND', detail: 'Staff member not found' };
const CONFLICT = { code: 'IDEMPOTENCY_CONFLICT', detail: 'This change cannot be made now' };
const NOT_A_ROLE = { code: 'VALIDATION_FAILED', detail: 'roles must be one or more of admin, compliance, finance, ops, support' };
const TEAM_OPS = ['listAdminTeam', 'proposeAdminStaffInvite', 'proposeAdminStaffRoles', 'proposeAdminStaffRemoval', 'proposeAdminStaffReenrolment', 'proposeAdminStaffReinstatement', 'suspendAdminStaff', 'approveAdminTeamChange', 'rejectAdminTeamChange'];

let db: TestDatabase;
let app: App;
let key: CryptoKey;
let seq = 0;

interface Person {
  staffId: string;
  email: string;
  token: string;
}
type Body = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** A staff account from `staffFor`; its address is re-sealed under the app's PII key so the list can open it. */
async function person(label: string, roles: string[] = ['admin']): Promise<Person> {
  const s = await staffFor(db, label, roles, { key, now: START });
  const email = `${label}@staff.zuz.example`;
  await db.query('update identity.staff_account set email_sealed = $2 where id = $1', [s.staffId, pii.seal(email, 'identity.staff_account.email_sealed')]);
  return { staffId: s.staffId, email, token: await s.token() };
}
/** One call; a write carries a fresh 8-plus character Idempotency-Key unless `idem` says otherwise (null: none). */
async function call(method: string, path: string, o: { as?: Person | string; body?: unknown; idem?: string | null } = {}) {
  const headers: Record<string, string> = {};
  const token = typeof o.as === 'string' ? o.as : o.as?.token;
  if (token) headers['authorization'] = `Bearer ${token}`;
  if (method !== 'GET' && o.idem !== null) headers['idempotency-key'] = o.idem ?? `idem-${++seq}-${uuidv7()}`;
  const r = await dispatch(app, { method, url: `/v1${path}`, headers: await stepUpHeaders(app.services.identity, headers, START), rawBody: o.body === undefined ? '' : JSON.stringify(o.body), now: START });
  return { status: r.status, body: (r.body ?? {}) as Body, headers: r.headers ?? {} };
}
const count = async (sql: string, p: unknown[] = []) => Number((await db.query<{ n: string }>(`select count(*) as n from ${sql}`, p)).rows[0]!.n);
const invite = (as: Person, email = `new-${++seq}@zuz.example`) => call('POST', '/admin/team', { as, body: { displayName: email.split('@')[0], email, roles: ['admin'] } });
const problem = (r: { body: Body }) => ({ code: r.body['code'], detail: r.body['detail'] });

beforeEach(async () => {
  db = await createTestDatabase();
  const pair = await generateKeyPair('ES256');
  key = pair.privateKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'admin-1', alg: 'ES256', use: 'sig' };
  app = createApp({ db, registry: new SimulatorHost().registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', staffJwks: [jwk], appEnv: 'test', pii, clock: () => fixedClock(START.toISOString()).now() });
}, 60_000);
afterEach(async () => {
  vi.restoreAllMocks();
  await db.close();
});

describe('(a) the invite path and the code that is shown once', () => {
  it('A proposes, B approves and gets a code; a replay answers the decision, inviteCodeShown and no code, and no row or log line holds the code', async () => {
    const logged: string[] = [];
    for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void logged.push(JSON.stringify(a)));
    const a = await person('anna');
    const b = await person('ben');
    const proposed = await invite(a);
    expect(proposed.status).toBe(201);
    expect(proposed.body['change']).toMatchObject({ change: 'invite', roles: ['admin'], status: 'awaiting_second_approval', proposedBy: a.staffId });
    expect(proposed.body['inviteCode']).toBeUndefined();
    const id = proposed.body['change'].id as string;

    const first = await call('POST', `/admin/team-changes/${id}/approve`, { as: b, idem: 'approve-key-0001' });
    expect(first.status).toBe(200);
    const code = first.body['inviteCode'] as string;
    expect(code).toMatch(/^[0-9A-Z]{5}(-[0-9A-Z]{5}){3}-[0-9A-Z]{6}$/);
    expect(first.body['change']).toMatchObject({ id, status: 'approved', staffId: proposed.body['change'].staffId });
    expect((await db.query<{ code_hash: string }>('select code_hash from identity.staff_invite where staff_id = $1', [proposed.body['change'].staffId])).rows.map((r) => r.code_hash)).toEqual([inviteHash(code)]);

    const replay = await call('POST', `/admin/team-changes/${id}/approve`, { as: b, idem: 'approve-key-0001' });
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual({ change: first.body['change'], inviteCodeShown: true });
    expect(replay.headers['Cache-Control'] ?? replay.headers['cache-control']).toBe('no-store');
    expect(await count('identity.staff_invite where staff_id = $1', [proposed.body['change'].staffId])).toBe(1);

    const tables = (await db.query<{ s: string; t: string }>(`select table_schema as s, table_name as t from information_schema.tables where table_type = 'BASE TABLE' and table_schema not in ('pg_catalog', 'information_schema')`)).rows;
    for (const { s, t } of tables) expect(await count(`"${s}"."${t}" x where x::text like $1`, [`%${code.slice(0, 11)}%`]), `${s}.${t}`).toBe(0);
    expect(logged.filter((l) => l.includes(code))).toEqual([]);
  });

  it('a replay is only ever the approver\'s own: the proposer, another admin and the subject get the service\'s refusal, never inviteCodeShown', async () => {
    const [a, b, c] = [await person('anna'), await person('ben'), await person('cora')];
    const id = (await invite(a)).body['change'].id as string;
    expect((await call('POST', `/admin/team-changes/${id}/approve`, { as: b })).status).toBe(200);
    for (const who of [a, c]) {
      const r = await call('POST', `/admin/team-changes/${id}/approve`, { as: who });
      expect(r.status).toBe(409);
      expect(r.body['inviteCodeShown']).toBeUndefined();
    }
    expect(await count(`audit.entry where action = 'zuz_staff.change_approved'`)).toBe(1);
  });

  it('a change with no code (a removal) replays without inviteCodeShown', async () => {
    const [a, b, c] = [await person('anna'), await person('ben'), await person('cora')];
    const id = (await call('POST', `/admin/team/${c.staffId}/removals`, { as: a })).body['change'].id as string;
    const first = await call('POST', `/admin/team-changes/${id}/approve`, { as: b });
    expect(first.body['inviteCode']).toBeUndefined();
    expect((await call('POST', `/admin/team-changes/${id}/approve`, { as: b })).body).toEqual({ change: first.body['change'] });
  });
});

describe('(b) no-store and masked addresses', () => {
  it('the approve answer is Cache-Control: no-store; the list carries no address in clear and masks each', async () => {
    const [a, b] = [await person('anna'), await person('ben')];
    const id = (await invite(a, 'noa@zuz.example')).body['change'].id as string;
    const approved = await call('POST', `/admin/team-changes/${id}/approve`, { as: b });
    expect(approved.headers['Cache-Control'] ?? approved.headers['cache-control']).toBe('no-store');
    const open = (await invite(a, 'omar@zuz.example')).body['change'];
    const list = await call('GET', '/admin/team', { as: b });
    expect(list.status).toBe(200);
    const text = JSON.stringify(list.body);
    for (const clear of ['anna@', 'ben@', 'noa@', 'omar@']) expect(text).not.toContain(clear);
    expect(list.body['items'].find((m: Body) => m['id'] === a.staffId)).toMatchObject({ displayName: 'anna', emailMasked: 'a***@staff.zuz.example', status: 'active', roles: ['admin'], passkeys: 1 });
    expect(list.body['items'].find((m: Body) => m['displayName'] === 'omar')).toMatchObject({ emailMasked: 'o***@zuz.example', status: 'invited' });
    expect(list.body['changes']).toEqual([expect.objectContaining({ id: open.id, change: 'invite', proposedBy: a.staffId, status: 'awaiting_second_approval' })]);
  });
});

describe('(c), (d) who may call', () => {
  const everyCall = (id: string, change: string) => [
    ['GET', '/admin/team', undefined],
    ['POST', '/admin/team', { displayName: 'X Y', email: 'xy@zuz.example', roles: ['admin'] }],
    ['PATCH', `/admin/team/${id}`, { roles: ['admin'] }],
    ['POST', `/admin/team/${id}/removals`, undefined],
    ['POST', `/admin/team/${id}/reenrolments`, undefined],
    ['POST', `/admin/team/${id}/reinstatements`, undefined],
    ['POST', `/admin/team/${id}/suspensions`, { reason: 'lost laptop' }],
    ['POST', `/admin/team-changes/${change}/approve`, undefined],
    ['POST', `/admin/team-changes/${change}/reject`, { reason: 'not now' }],
  ] as const;

  it('(c) a staff token whose account holds no live admin grant is 403 "Not permitted" on every operation, and nothing is written', async () => {
    const [a, , b] = [await person('anna'), await person('ben'), await person('cora')];
    const fin = await person('fran', ['finance']);
    const change = (await call('POST', `/admin/team/${b.staffId}/removals`, { as: a })).body['change'].id as string;
    const before = [await count('identity.staff_account'), await count('ops.approval_request'), await count('audit.entry')];
    for (const [m, p, body] of everyCall(b.staffId, change)) {
      const r = await call(m, p, { as: fin, ...(body ? { body } : {}) });
      expect([m, p, r.status, problem(r)]).toEqual([m, p, 403, REFUSED]);
    }
    expect([await count('identity.staff_account'), await count('ops.approval_request'), await count('audit.entry')]).toEqual(before);
  });

  it('(c) the gate runs before validation: a non-admin with no Idempotency-Key, a short one, or an invalid body gets the same 403 as a valid request', async () => {
    const [, , b] = [await person('anna'), await person('ben'), await person('cora')];
    const fin = await person('fran', ['finance']);
    const id = uuidv7();
    for (const [m, p, body] of everyCall(b.staffId, id)) {
      if (m === 'GET') continue;
      for (const idem of [null, 'short']) for (const bad of [{ bogus: 1 }, [1], 'x']) {
        const r = await call(m, p, { as: fin, idem, body: bad });
        expect([m, p, idem, r.status, problem(r)]).toEqual([m, p, idem, 403, REFUSED]);
      }
      const valid = await call(m, p, { as: fin, ...(body ? { body } : {}) });
      expect([m, p, valid.status, problem(valid)]).toEqual([m, p, 403, REFUSED]);
    }
  });

  it('(c) a non-admin cannot tell a known staff id, a known request, an unknown one or a malformed one apart', async () => {
    const [a, , b] = [await person('anna'), await person('ben'), await person('cora')];
    const fin = await person('fran', ['finance']);
    const change = (await call('POST', `/admin/team/${b.staffId}/removals`, { as: a })).body['change'].id as string;
    const bodies = [];
    for (const id of [b.staffId, uuidv7(), 'not-a-uuid']) bodies.push(problem(await call('POST', `/admin/team/${id}/removals`, { as: fin })), problem(await call('PATCH', `/admin/team/${id}`, { as: fin, body: { roles: ['admin'] } })));
    for (const id of [change, uuidv7(), 'not-a-uuid']) bodies.push(problem(await call('POST', `/admin/team-changes/${id}/approve`, { as: fin })), problem(await call('POST', `/admin/team-changes/${id}/reject`, { as: fin, body: { reason: 'no' } })));
    expect(new Set(bodies.map((x) => JSON.stringify(x)))).toEqual(new Set([JSON.stringify(REFUSED)]));
  });

  it('for an admin an unknown or malformed staff id is the service\'s one "Staff member not found", and a malformed request id is 404', async () => {
    const a = await person('anna');
    for (const id of [uuidv7(), 'not-a-uuid']) {
      expect(problem(await call('POST', `/admin/team/${id}/removals`, { as: a }))).toEqual(UNKNOWN);
      expect(problem(await call('POST', `/admin/team/${id}/suspensions`, { as: a, body: { reason: 'x' } }))).toEqual(UNKNOWN);
      expect((await call('POST', `/admin/team-changes/${id}/approve`, { as: a })).status).toBe(404);
      expect((await call('POST', `/admin/team-changes/${id}/reject`, { as: a, body: { reason: 'x' } })).status).toBe(404);
    }
  });

  it('(d) a member token is 403 and no token is 401, on every operation', async () => {
    const member = (await app.services.tokens.issue({ partyId: await signedUp(app.services.identity, uuidv7()), deviceId: 'phone-1', roles: ['member'] })).accessToken;
    const id = uuidv7();
    for (const [m, p, body] of everyCall(id, id)) {
      expect([m, p, (await call(m, p, { as: member, ...(body ? { body } : {}) })).status]).toEqual([m, p, 403]);
      expect([m, p, (await call(m, p, body ? { body } : {})).status]).toEqual([m, p, 401]);
    }
  });
});

describe('(f) Idempotency-Key', () => {
  it('a missing, 7-character or 129-character key is 422 on every POST and PATCH and writes nothing; 8 and 128 pass', async () => {
    const [a, b] = [await person('anna'), await person('ben')];
    const id = uuidv7();
    const writes: [string, string, unknown][] = [
      ['POST', '/admin/team', { displayName: 'X Y', email: 'xy@zuz.example', roles: ['admin'] }],
      ['PATCH', `/admin/team/${b.staffId}`, { roles: ['admin'] }],
      ['POST', `/admin/team/${b.staffId}/removals`, undefined],
      ['POST', `/admin/team/${b.staffId}/reenrolments`, undefined],
      ['POST', `/admin/team/${b.staffId}/reinstatements`, undefined],
      ['POST', `/admin/team/${b.staffId}/suspensions`, { reason: 'lost laptop' }],
      ['POST', `/admin/team-changes/${id}/approve`, undefined],
      ['POST', `/admin/team-changes/${id}/reject`, { reason: 'no' }],
    ];
    for (const [m, p, body] of writes) {
      for (const idem of [null, 'a'.repeat(7), 'a'.repeat(129)]) {
        const r = await call(m, p, { as: a, idem, ...(body ? { body } : {}) });
        expect([m, p, idem?.length, r.status, r.body['code']]).toEqual([m, p, idem?.length, 422, 'VALIDATION_FAILED']);
      }
    }
    expect([await count('identity.staff_account'), await count('ops.approval_request')]).toEqual([2, 0]);
    expect((await call('POST', '/admin/team', { as: a, idem: 'a'.repeat(8), body: { displayName: 'X Y', email: 'xy@zuz.example', roles: ['admin'] } })).status).toBe(201);
    expect((await call('POST', `/admin/team/${b.staffId}/suspensions`, { as: a, idem: 'b'.repeat(128), body: { reason: 'lost laptop' } })).status).toBe(200);
  });

  it('an unknown body field, a non-object body and a wrong type are 422', async () => {
    const [a, b] = [await person('anna'), await person('ben')];
    const bad: [string, string, unknown][] = [
      ['POST', '/admin/team', { displayName: 'X Y', email: 'xy@zuz.example', roles: ['admin'], extra: 1 }],
      ['POST', '/admin/team', { displayName: 'X Y', email: 'xy@zuz.example' }],
      ['POST', '/admin/team', { displayName: 5, email: 'xy@zuz.example', roles: ['admin'] }],
      ['POST', '/admin/team', { displayName: 'X Y', email: 'xy@zuz.example', roles: 'admin' }],
      ['POST', '/admin/team', [1]],
      ['PATCH', `/admin/team/${b.staffId}`, { roles: ['admin'], extra: 1 }],
      ['POST', `/admin/team/${b.staffId}/removals`, { extra: 1 }],
      ['POST', `/admin/team/${b.staffId}/suspensions`, {}],
      ['POST', `/admin/team/${b.staffId}/suspensions`, { reason: '' }],
      ['POST', `/admin/team/${b.staffId}/suspensions`, { reason: 'x'.repeat(501) }],
      ['POST', `/admin/team-changes/${uuidv7()}/reject`, {}],
      ['POST', `/admin/team-changes/${uuidv7()}/approve`, { extra: 1 }],
    ];
    for (const [m, p, body] of bad) expect([m, p, (await call(m, p, { as: a, body })).status]).toEqual([m, p, 422]);
    expect(await count('ops.approval_request')).toBe(0);
  });
});

describe('(g) every role is grantable (T-1494; TST-AUTH-009 (j))', () => {
  it('an invite with finance, or admin and finance, or any of the five is accepted (201) and creates the account and its request; an unknown role is 422 and creates nothing', async () => {
    const a = await person('anna');
    const accounts = await count('identity.staff_account');
    let made = 0;
    for (const roles of [['finance'], ['admin', 'finance'], ['compliance'], ['ops'], ['support'], ['admin', 'compliance', 'finance', 'ops', 'support']]) {
      const r = await call('POST', '/admin/team', { as: a, body: { displayName: 'Noa Newhire', email: `noa${++made}@zuz.example`, roles } });
      expect([roles.join(), r.status, r.body['change']?.roles]).toEqual([roles.join(), 201, [...roles].sort()]);
    }
    expect([await count('identity.staff_account'), await count('ops.approval_request')]).toEqual([accounts + made, made]);
    for (const roles of [['bogus'], ['finance', 'bogus'], ['Admin']]) {
      const r = await call('POST', '/admin/team', { as: a, body: { displayName: 'Noa Newhire', email: 'noa-x@zuz.example', roles } });
      expect([r.status, problem(r)]).toEqual([422, NOT_A_ROLE]);
    }
    expect([await count('identity.staff_account'), await count('ops.approval_request')]).toEqual([accounts + made, made]);
  });

  it('a role change may add or drop any of the five: compliance is accepted, removing roles is allowed with the floor still held, an unknown role is 422', async () => {
    const [a, b, c, d] = [await person('anna'), await person('ben'), await person('cora', ['admin', 'finance']), await person('dov', ['admin', 'finance'])];
    const adding = await call('PATCH', `/admin/team/${b.staffId}`, { as: a, body: { roles: ['admin', 'compliance'] } });
    expect([adding.status, adding.body['change']]).toEqual([201, expect.objectContaining({ change: 'roles', roles: ['admin', 'compliance'], staffId: b.staffId })]);
    const widening = await call('PATCH', `/admin/team/${d.staffId}`, { as: a, body: { roles: ['admin', 'finance', 'ops'] } });
    expect(widening.status).toBe(201);
    const bogus = await call('PATCH', `/admin/team/${c.staffId}`, { as: a, body: { roles: ['admin', 'bogus'] } });
    expect([bogus.status, problem(bogus)]).toEqual([422, NOT_A_ROLE]);
    expect(await count('ops.approval_request')).toBe(2);
    const dropping = await call('PATCH', `/admin/team/${c.staffId}`, { as: a, body: { roles: ['finance'] } });
    expect(dropping.status).toBe(201);
    expect(dropping.body['change']).toMatchObject({ change: 'roles', roles: ['finance'], staffId: c.staffId });
  });

  it('PATCH from [admin] to [admin] is accepted by the handler and refused by the service as the one conflict (409), creating nothing', async () => {
    const [a, b] = [await person('anna'), await person('ben')];
    const r = await call('PATCH', `/admin/team/${b.staffId}`, { as: a, body: { roles: ['admin'] } });
    expect([r.status, problem(r)]).toEqual([409, CONFLICT]);
    expect(await count('ops.approval_request')).toBe(0);
  });

  it('the two-admin floor holds over the wire: with two admins a removal of the other is 403 "At least two active admins must remain"', async () => {
    const [a, b] = [await person('anna'), await person('ben')];
    const r = await call('POST', `/admin/team/${b.staffId}/removals`, { as: a });
    expect([r.status, problem(r)]).toEqual([403, { code: 'FORBIDDEN', detail: 'At least two active admins must remain' }]);
  });
});

describe('the other changes, suspension and rejection', () => {
  it('re-enrolment returns a code once; suspension is immediate (200 StaffMember) and a reinstatement then needs a second admin', async () => {
    const [a, b, c] = [await person('anna'), await person('ben'), await person('cora')];
    const reenrol = (await call('POST', `/admin/team/${c.staffId}/reenrolments`, { as: a })).body['change'];
    expect(reenrol).toMatchObject({ change: 'reenrol', status: 'awaiting_second_approval' });
    const done = await call('POST', `/admin/team-changes/${reenrol.id}/approve`, { as: b });
    expect(done.body['inviteCode']).toMatch(/^[0-9A-Z-]{30}$/);

    const suspended = await call('POST', `/admin/team/${c.staffId}/suspensions`, { as: a, body: { reason: 'laptop lost' } });
    expect(suspended.status).toBe(200);
    expect(suspended.body).toMatchObject({ id: c.staffId, displayName: 'cora', status: 'suspended', roles: ['admin'], emailMasked: 'c***@staff.zuz.example' });
    expect(suspended.body['email']).toBeUndefined();
    expect((await call('POST', `/admin/team/${c.staffId}/suspensions`, { as: a, body: { reason: 'again' } })).status).toBe(409);
    const reinstate = (await call('POST', `/admin/team/${c.staffId}/reinstatements`, { as: a })).body['change'];
    expect(reinstate).toMatchObject({ change: 'reinstate', status: 'awaiting_second_approval' });
    expect((await call('POST', `/admin/team-changes/${reinstate.id}/approve`, { as: a })).status).toBe(403);
    expect((await call('POST', `/admin/team-changes/${reinstate.id}/approve`, { as: b })).body['change']).toMatchObject({ status: 'approved' });
    expect((await call('GET', '/admin/team', { as: a })).body['items'].find((m: Body) => m['id'] === c.staffId)).toMatchObject({ status: 'active' });
  });

  it('reject by another admin closes the change; the proposer and the subject are refused; a second open change is the conflict', async () => {
    const [a, b, c] = [await person('anna'), await person('ben'), await person('cora')];
    const change = (await call('POST', `/admin/team/${c.staffId}/removals`, { as: a })).body['change'];
    expect(problem(await call('POST', `/admin/team/${c.staffId}/reenrolments`, { as: b }))).toEqual(CONFLICT);
    for (const who of [a, c]) expect(problem(await call('POST', `/admin/team-changes/${change.id}/reject`, { as: who, body: { reason: 'no' } }))).toEqual(REFUSED);
    const r = await call('POST', `/admin/team-changes/${change.id}/reject`, { as: b, body: { reason: 'wrong person' } });
    expect([r.status, r.body['change']]).toEqual([200, expect.objectContaining({ id: change.id, status: 'rejected' })]);
    expect(problem(await call('POST', `/admin/team-changes/${change.id}/approve`, { as: b }))).toEqual({ code: 'IDEMPOTENCY_CONFLICT', detail: 'Request already rejected' });
  });
});

describe('(h) a change id is decided only by its own routes', () => {
  it('a zuz_staff_change id sent to the flag-flip, credit-limit and staff-grant approvals is refused and stays open; a flag_flip id sent to team-changes likewise', async () => {
    const [a, b] = [await person('anna'), await person('ben')];
    const change = (await invite(a)).body['change'].id as string;
    for (const path of ['flag-flips', 'credit-limits', 'staff-grants']) {
      const r = await call('POST', `/admin/${path}/${change}/approve`, { as: b });
      expect([path, r.status]).toEqual([path, 404]);
    }
    const open = async (id: string) => (await db.query<{ status: string; n: number }>('select status, (select count(*)::int from ops.approval_decision where request_id = r.id) as n from ops.approval_request r where id = $1', [id])).rows[0];
    expect(await open(change)).toMatchObject({ status: 'awaiting_second_approval', n: 1 });
    expect(await count('identity.staff_invite')).toBe(0);

    const flip = await call('POST', '/admin/flags/wallet.enabled/flips', { as: a, body: { to: true, reason: 'launch' } });
    expect(flip.status).toBe(201);
    const wrong = await call('POST', `/admin/team-changes/${flip.body['id']}/approve`, { as: b });
    expect([wrong.status, wrong.body['code']]).toEqual([404, 'NOT_FOUND']);
    expect((await call('POST', `/admin/team-changes/${flip.body['id']}/reject`, { as: b, body: { reason: 'no' } })).status).toBe(404);
    expect(await open(flip.body['id'])).toMatchObject({ status: expect.stringMatching(/pending|awaiting_second_approval/) as string, n: 1 });
  });
});

describe('(e) the contract', () => {
  const rows = ROUTES.filter((r) => TEAM_OPS.includes(r.operationId));
  it('the nine operations are in routes.ts with the card\'s methods and paths, none public, no PUT, and the MCP gateway wraps none', () => {
    expect(rows.map((r) => `${r.method} ${r.path} ${r.operationId}`).sort()).toEqual([
      'GET /admin/team listAdminTeam',
      'PATCH /admin/team/{id} proposeAdminStaffRoles',
      'POST /admin/team proposeAdminStaffInvite',
      'POST /admin/team-changes/{id}/approve approveAdminTeamChange',
      'POST /admin/team-changes/{id}/reject rejectAdminTeamChange',
      'POST /admin/team/{id}/reenrolments proposeAdminStaffReenrolment',
      'POST /admin/team/{id}/reinstatements proposeAdminStaffReinstatement',
      'POST /admin/team/{id}/removals proposeAdminStaffRemoval',
      'POST /admin/team/{id}/suspensions suspendAdminStaff',
    ]);
    expect(rows.every((r) => !r.public)).toBe(true);
    expect(ROUTES.some((r) => (r.method as string) === 'PUT')).toBe(false);
    expect(TOOLS.filter((t) => TEAM_OPS.includes(t.operationId))).toEqual([]);
    expect(readFileSync(new URL('../../../../contracts/mcp-tools.md', import.meta.url), 'utf8')).not.toMatch(/admin\/team|TeamChange/);
  });

  it('the contract names the same operations with an Idempotency-Key on every POST and PATCH', () => {
    const yaml = readFileSync(new URL('../../../../contracts/openapi.yaml', import.meta.url), 'utf8');
    expect(rows).toHaveLength(TEAM_OPS.length);
    for (const r of rows) {
      const at = yaml.indexOf(`operationId: ${r.operationId}\n`);
      expect(at, r.operationId).toBeGreaterThan(0);
      const rest = yaml.slice(at + 10);
      const block = rest.slice(0, rest.search(/\n {4}(get|post|put|patch|delete):|\n {2}\//));
      expect(block.includes('components/parameters/IdempotencyKey'), r.operationId).toBe(r.method !== 'GET');
      expect(block).toContain('security: [{ staff: [] }]');
    }
  });
});

describe('T-1638 TST-AUTH-009 (d): an expiry-sweep failure leaves the team answers standing', () => {
  it('suspendAdminStaff answers 200 with the suspended member, the account is suspended, and listAdminTeam answers 200', async () => {
    const [a, , c] = [await person('anna'), await person('ben'), await person('cora')];
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const sweep = vi.spyOn(StaffRepository.prototype, 'orphanedInvites').mockRejectedValue(new Error('serialisation failure'));
    const suspended = await call('POST', `/admin/team/${c.staffId}/suspensions`, { as: a, body: { reason: 'laptop lost' } });
    expect(suspended.status).toBe(200);
    expect(suspended.body).toMatchObject({ id: c.staffId, status: 'suspended' });
    expect((await db.query<{ status: string }>('select status from identity.staff_account where id = $1', [c.staffId])).rows[0]!.status).toBe('suspended');
    const listed = await call('GET', '/admin/team', { as: a });
    expect(listed.status).toBe(200);
    expect(sweep).toHaveBeenCalled();
    expect(listed.body['items'].find((m: Body) => m['id'] === c.staffId)).toMatchObject({ status: 'suspended' });
  });
});
