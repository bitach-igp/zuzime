// T-0924 institution onboarding over the HTTP dispatcher and PGlite (TST-ADM-004, REQ-ADM-004): admin A
// proposes a member as finance and nothing changes; admin B approves and the role reaches the member's
// token at the next sign-in, with an audit entry naming both; A cannot approve its own proposal; after
// removal the member's institution calls answer 403 at once, on the token they already hold.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { exportJWK, generateKeyPair } from 'jose';
import { Secret, uuidv7 } from '@zuz/domain';
import { SimulatorHost } from '@zuz/simulators';
import { generateSigningKey } from '../auth/tokens.ts';
import { createApp, type App } from '../app.ts';
import { PostgresIdentityRepository } from '../auth/pg-repository.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import { staffNames } from '../institutions/staff-names.ts';
import { followStaffRole, InstitutionAdmin } from './institutions.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { paymentReference } from '../institutions/deposits.ts';
import { staffFor, staffOf, stepUpHeaders } from '../test-staff.ts';

let db: TestDatabase;
let app: App;
let privateKey: CryptoKey;
const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
const NOW = new Date('2026-11-01T09:00:00Z');
const MIRIAM = uuidv7(NOW);
const YOSEF = uuidv7(NOW);
const staffToken = (sub: string) =>
  staffFor(db, sub, ['admin'], { key: privateKey, now: NOW }).then((x) => x.token(NOW));
const call = async (method: string, url: string, opts: { body?: unknown; token?: string; key?: string } = {}) =>
  dispatch(app, { method, url, headers: await stepUpHeaders(app.services.identity, { ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}), ...(opts.key ? { 'idempotency-key': opts.key } : {}) }, NOW), rawBody: opts.body === undefined ? '' : JSON.stringify(opts.body), now: NOW });
/** What authenticate issues: the roles stored on the account at sign-in time. */
const signIn = async (partyId: string) => {
  const u = (await app.services.identity.findUser(partyId))!;
  return (await app.services.tokens.issue({ partyId, deviceId: 'web', roles: u.roles })).accessToken;
};
const roles = async (partyId: string) => (await app.services.identity.findUser(partyId))!.roles;

beforeAll(async () => {
  db = await createTestDatabase();
  const pair = await generateKeyPair('ES256');
  privateKey = pair.privateKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'admin-1', alg: 'ES256', use: 'sig' };
  app = createApp({ db, registry: new SimulatorHost().registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', staffJwks: [jwk], clock: () => NOW });
  await app.services.identity.createUser({ partyId: MIRIAM, phone: '+972501110001', status: 'active', roles: ['member'], createdAt: NOW.toISOString() });
  await app.services.identity.createUser({ partyId: YOSEF, phone: '+972501110002', status: 'active', roles: ['member'], createdAt: NOW.toISOString() });
}, 60_000);
afterAll(async () => db.close());

describe('admins onboard institutions and staff (T-0924, TST-ADM-004)', () => {
  let yeshiva: string;

  it('creates an institution once per key, audited; a member token is refused', async () => {
    const a = await staffToken('admin-a');
    const body = { name: 'Yeshivat Har Zuz', market: 'IL', reason: 'Signed the pilot agreement' };
    const r = await call('POST', '/v1/admin/institutions', { body, token: a, key: 'onboard-yeshiva-1' });
    expect(r.status).toBe(201);
    yeshiva = (r.body as { id: string }).id;
    expect(r.body).toMatchObject({ name: 'Yeshivat Har Zuz', market: 'IL', activeStaff: 0 });
    const again = await call('POST', '/v1/admin/institutions', { body, token: a, key: 'onboard-yeshiva-1' });
    expect((again.body as { id: string }).id).toBe(yeshiva);
    expect((await call('POST', '/v1/admin/institutions', { body: { ...body, name: 'Other' }, token: a, key: 'onboard-yeshiva-1' })).status).toBe(409);
    expect((await call('POST', '/v1/admin/institutions', { body: { ...body, reason: ' ' }, token: a, key: 'onboard-yeshiva-2' })).status).toBe(422);
    const list = await call('GET', '/v1/admin/institutions', { token: a });
    expect((list.body as { items: { id: string }[] }).items.map((i) => i.id)).toEqual([yeshiva]);
    const trail = await app.services.audit.list(yeshiva, 10);
    expect(trail.map((e) => [e.action, e.actorId])).toEqual([['institution.create', staffOf(db, 'admin-a').staffId]]);
    expect((await call('GET', '/v1/admin/institutions', { token: await signIn(MIRIAM) })).status).toBe(403);
  });

  it('the staff role applies at once and a retry writes nothing more', async () => {
    const a = await staffToken('admin-a');
    const r = await call('POST', `/v1/admin/institutions/${yeshiva}/staff`, { body: { partyId: YOSEF, role: 'staff', reason: 'Office manager' }, token: a, key: 'staff-yosef-1' });
    expect(r.status).toBe(201);
    expect(r.body).toEqual({ staff: { partyId: YOSEF, institutionId: yeshiva, role: 'staff', active: true, createdAt: NOW.toISOString(), phoneMasked: '•••• 0002' } });
    await call('POST', `/v1/admin/institutions/${yeshiva}/staff`, { body: { partyId: YOSEF, role: 'staff', reason: 'Office manager' }, token: a, key: 'staff-yosef-1' });
    expect(await roles(YOSEF)).toEqual(['member', 'org_staff']);
    expect((await app.services.audit.list(YOSEF, 10)).filter((e) => e.action === 'institution.staff.grant')).toHaveLength(1);
  });

  it('finance needs a second admin: A proposes, nothing changes; A cannot approve; B approves and the role lands at next sign-in', async () => {
    const a = await staffToken('admin-a');
    const b = await staffToken('admin-b');
    const before = await signIn(MIRIAM);
    const proposed = await call('POST', `/v1/admin/institutions/${yeshiva}/staff`, { body: { partyId: MIRIAM, role: 'finance', reason: 'Bursar' }, token: a, key: 'finance-miriam-1' });
    expect(proposed.status).toBe(201);
    const grant = (proposed.body as { grant: { id: string; kind: string; status: string; approvals: number } }).grant;
    expect(grant).toMatchObject({ kind: 'staff_grant', status: 'awaiting_second_approval', approvals: 1 });
    expect(proposed.body).not.toHaveProperty('staff');
    expect(await roles(MIRIAM)).toEqual(['member']);
    expect((await call('GET', `/v1/institutions/${yeshiva}/collections?month=2026-11`, { token: before })).status).toBe(403);
    const pending = await call('GET', `/v1/admin/institutions/${yeshiva}/staff`, { token: b });
    expect((pending.body as { pendingGrants: { id: string }[] }).pendingGrants.map((g) => g.id)).toEqual([grant.id]);

    const self = await call('POST', `/v1/admin/staff-grants/${grant.id}/approve`, { token: a });
    expect([self.status, (self.body as { code: string }).code]).toEqual([409, 'IDEMPOTENCY_CONFLICT']);

    const approved = await call('POST', `/v1/admin/staff-grants/${grant.id}/approve`, { token: b });
    expect(approved.status).toBe(200);
    expect(approved.body).toMatchObject({ grant: { status: 'approved', approvals: 2 }, staff: { partyId: MIRIAM, role: 'finance', active: true } });
    expect(await roles(MIRIAM)).toEqual(['member', 'org_finance']);
    // The institution console's landing (T-0608): her institution and role, only once her token carries it.
    expect((await call('GET', '/v1/me/institution', { token: before })).status).toBe(403);
    const mine = await call('GET', '/v1/me/institution', { token: await signIn(MIRIAM) });
    expect(mine.body).toEqual({ institution: { id: yeshiva, name: 'Yeshivat Har Zuz', market: 'IL' }, role: 'finance', paymentReference: paymentReference(yeshiva) });
    // The token from before the grant still carries only `member`; the next sign-in carries the role.
    expect((await call('GET', `/v1/institutions/${yeshiva}/collections?month=2026-11`, { token: before })).status).toBe(403);
    expect((await call('GET', `/v1/institutions/${yeshiva}/collections?month=2026-11`, { token: await signIn(MIRIAM) })).status).toBe(200);
    const grantEntry = (await app.services.audit.list(MIRIAM, 10)).find((e) => e.action === 'institution.staff.grant')!;
    expect(grantEntry).toMatchObject({ actorId: staffOf(db, 'admin-b').staffId, payload: { institutionId: yeshiva, role: 'finance', proposedBy: staffOf(db, 'admin-a').staffId, approvedBy: staffOf(db, 'admin-b').staffId } });
    expect((await call('POST', `/v1/admin/staff-grants/${grant.id}/approve`, { token: await staffToken('admin-c') })).status).toBe(409);
  });

  it('a member is staff of one institution at a time', async () => {
    const a = await staffToken('admin-a');
    const other = (await call('POST', '/v1/admin/institutions', { body: { name: 'Seminary', market: 'IL', reason: 'Pilot two' }, token: a, key: 'onboard-seminary-1' })).body as { id: string };
    const r = await call('POST', `/v1/admin/institutions/${other.id}/staff`, { body: { partyId: MIRIAM, role: 'staff', reason: 'Moving' }, token: a, key: 'staff-miriam-2' });
    expect([r.status, (r.body as { code: string }).code]).toEqual([409, 'IDEMPOTENCY_CONFLICT']);
    expect((await call('POST', `/v1/admin/institutions/${other.id}/staff`, { body: { partyId: uuidv7(NOW), role: 'staff', reason: 'Nobody' }, token: a, key: 'staff-nobody-1' })).status).toBe(404);
  });

  it('removing a member stops their institution calls at once, on the token they hold, and is audited', async () => {
    const a = await staffToken('admin-a');
    const held = await signIn(MIRIAM);
    expect((await call('GET', `/v1/institutions/${yeshiva}/collections?month=2026-11`, { token: held })).status).toBe(200);
    const r = await call('POST', `/v1/admin/institutions/${yeshiva}/staff/${MIRIAM}/remove`, { body: { reason: 'Left the yeshiva' }, token: a });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ partyId: MIRIAM, active: false, role: 'finance' });
    expect((await call('GET', `/v1/institutions/${yeshiva}/collections?month=2026-11`, { token: held })).status).toBe(403);
    expect((await call('GET', '/v1/me/institution', { token: held })).status).toBe(403);
    expect(await roles(MIRIAM)).toEqual(['member']);
    expect((await app.services.audit.list(MIRIAM, 10)).map((e) => e.action)).toContain('institution.staff.remove');
    const list = await call('GET', '/v1/admin/institutions', { token: a });
    expect((list.body as { items: { id: string; activeStaff: number }[] }).items.find((i) => i.id === yeshiva)!.activeStaff).toBe(1);
  });
});

// T-0775: the staff list reads its users in one identity query, and answers byte for byte what it
// answered when it read them one by one. Expectations below are written out, not computed by the code
// under test.
describe('the staff list and staff labels read users in one query (T-0775)', () => {
  const inst = uuidv7(NOW);
  const T = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);
  const ROLES = ['staff', 'finance', 'admin'] as const;
  const last4 = (i: number) => String(1000 + i);
  const staff = Array.from({ length: 25 }, (_, i) => ({
    partyId: uuidv7(NOW),
    role: ROLES[i % 3]!,
    active: i % 5 !== 0,
    createdAt: T(i % 7), // seven distinct times across 25 rows: the party id breaks the ties
    phone: `+97250200${last4(i)}`,
    hasUser: i !== 3 && i !== 11, // two staff rows whose account is gone
  }));
  /** The order the list promises: active first, then oldest first, then party id. */
  const expected = [...staff].sort((a, b) => Number(b.active) - Number(a.active) || a.createdAt.getTime() - b.createdAt.getTime() || (a.partyId < b.partyId ? -1 : 1));
  const listed = async () => ((await call('GET', `/v1/admin/institutions/${inst}/staff`, { token: await staffToken('admin-a') })).body as { items: unknown[]; pendingGrants: unknown[] });

  /** How many times the staff code went to the identity repository: one batched read, or one per user. */
  const identityReads = async (fn: () => Promise<unknown>): Promise<number> => {
    const spies = [vi.spyOn(app.services.identity, 'findUser'), vi.spyOn(app.services.identity, 'findUsers')];
    await fn();
    const n = spies.reduce((sum, sp) => sum + sp.mock.calls.length, 0);
    spies.forEach((sp) => sp.mockRestore());
    return n;
  };

  beforeAll(async () => {
    await db.query(`insert into org.institution (id, name, market) values ($1, 'Staff List Yeshiva', 'IL')`, [inst]);
    for (const s of staff) {
      await db.query('insert into org.staff (party_id, institution_id, role, active, created_at) values ($1, $2, $3, $4, $5)', [s.partyId, inst, s.role, s.active, s.createdAt]);
      if (s.hasUser) await app.services.identity.createUser({ partyId: s.partyId, phone: s.phone, status: 'active', roles: ['member'], createdAt: NOW.toISOString() });
    }
  });

  it('lists every staff row in its order, with the masked phone of each one that still has an account', async () => {
    const r = await listed();
    expect(r.items).toEqual(expected.map((s) => ({ partyId: s.partyId, institutionId: inst, role: s.role, active: s.active, createdAt: s.createdAt.toISOString(), ...(s.hasUser ? { phoneMasked: `•••• ${s.phone.slice(-4)}` } : {}) })));
    expect(r.items).toHaveLength(25);
    expect(r.pendingGrants).toEqual([]);
    expect(JSON.stringify(r)).not.toContain('+97250200');
  });

  it('keeps an empty institution and an unknown one as they were', async () => {
    const empty = uuidv7(NOW);
    await db.query(`insert into org.institution (id, name, market) values ($1, 'No Staff Yeshiva', 'IL')`, [empty]);
    const a = await staffToken('admin-a');
    expect((await call('GET', `/v1/admin/institutions/${empty}/staff`, { token: a })).body).toEqual({ items: [], pendingGrants: [] });
    expect((await call('GET', `/v1/admin/institutions/${uuidv7(NOW)}/staff`, { token: a })).status).toBe(404);
  });

  it('reads the 25 users of a staff list in one identity read, not one per row', async () => {
    expect(await identityReads(() => listed())).toBe(1);
  });

  it('sends one query to identity.user_account for the 25 staff on Postgres', async () => {
    const pg = new PostgresIdentityRepository(db, pii);
    for (const s of staff) if (s.hasUser) await pg.createUser({ partyId: s.partyId, phone: s.phone, status: 'active', roles: ['member'], createdAt: NOW.toISOString() });
    const admin = new InstitutionAdmin(db, pg, app.services.approvals, app.services.audit);
    const spy = vi.spyOn(db, 'query');
    const r = await admin.staff(inst, NOW);
    const users = spy.mock.calls.filter((c) => /identity\.user_account/.test(String(c[0])));
    spy.mockRestore();
    expect(users).toHaveLength(1);
    expect(r.items.map((x) => x.partyId)).toEqual(expected.map((s) => s.partyId));
    expect(r.items.map((x) => x.phoneMasked)).toEqual(expected.map((s) => (s.hasUser ? `•••• ${s.phone.slice(-4)}` : undefined)));
  });

  it('findUsers sends no query for an empty list and each distinct id once, as one uuid array', async () => {
    const pg = new PostgresIdentityRepository(db, pii);
    const [x, y] = [staff[1]!.partyId, staff[2]!.partyId];
    const spy = vi.spyOn(db, 'query');
    expect((await pg.findUsers([])).size).toBe(0);
    expect(spy).not.toHaveBeenCalled();
    await pg.findUsers([x, y, x, y, x]);
    const calls = [...spy.mock.calls];
    spy.mockRestore();
    expect(calls).toHaveLength(1);
    expect(calls[0]![0]).toMatch(/party_id = any\(\$1::uuid\[\]\)/);
    expect(calls[0]![1]).toEqual([[x, y]]);
  });

  describe('staffNames', () => {
    const [a, b, c] = [staff[1]!, staff[2]!, staff[0]!]; // active finance, active admin, a removed (inactive) staff
    const gone = staff[3]!; // active staff row, account gone: only the role label
    const stranger = uuidv7(NOW); // on no staff list and no account
    const names = (ids: string[]) => staffNames(db, app.services.identity, ids);

    it('labels the role they hold now with the last four digits, and "Former staff" once they have left or never were', async () => {
      const m = await names([a.partyId, b.partyId, c.partyId, gone.partyId, stranger]);
      expect([...m]).toEqual([
        [a.partyId, { displayName: 'Finance •••• 1001' }],
        [b.partyId, { displayName: 'Institution admin •••• 1002' }],
        [c.partyId, { displayName: 'Former staff •••• 1000' }],
        [gone.partyId, { displayName: 'Staff' }],
        [stranger, { displayName: 'Former staff' }],
      ]);
    });

    it('answers each distinct id once, in the order first asked, and nothing for an empty list', async () => {
      const spy = vi.spyOn(app.services.identity, 'findUsers');
      const m = await names([b.partyId, a.partyId, b.partyId, a.partyId]);
      expect(spy.mock.calls).toEqual([[[b.partyId, a.partyId]]]);
      spy.mockRestore();
      expect([...m.keys()]).toEqual([b.partyId, a.partyId]);
      const none = vi.spyOn(db, 'query');
      expect((await names([])).size).toBe(0);
      expect(none).not.toHaveBeenCalled();
      none.mockRestore();
    });

    it('reads 25 staff names in one identity read and prints nothing', async () => {
      const logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((k) => vi.spyOn(console, k).mockImplementation(() => undefined));
      let m = new Map<string, unknown>();
      const reads = await identityReads(async () => {
        m = await names(staff.map((s) => s.partyId));
      });
      const printed = logs.reduce((n, l) => n + l.mock.calls.length, 0);
      logs.forEach((l) => l.mockRestore());
      expect(reads).toBe(1);
      expect(printed).toBe(0);
      expect(m.size).toBe(25);
      expect(m.get(staff[4]!.partyId)).toEqual({ displayName: 'Finance •••• 1004' });
    });
  });
});

describe('admin console: removing and changing a role are whole (T-1932, TST-ADM-004)', () => {
  const inst = uuidv7(NOW);
  const second = uuidv7(NOW);
  let a: string;
  let b: string;
  let n = 0;
  async function user(): Promise<string> {
    const partyId = uuidv7(NOW);
    await app.services.identity.createUser({ partyId, phone: `+97250111${2000 + n++}`, status: 'active', roles: ['member'], createdAt: NOW.toISOString() });
    return partyId;
  }
  const assign = (partyId: string, role: string, key: string, institution = inst) => call('POST', `/v1/admin/institutions/${institution}/staff`, { body: { partyId, role, reason: 'Hired' }, token: a, key });
  const remove = (partyId: string) => call('POST', `/v1/admin/institutions/${inst}/staff/${partyId}/remove`, { body: { reason: 'Left' }, token: a });
  const approve = (gid: string) => call('POST', `/v1/admin/staff-grants/${gid}/approve`, { token: b });
  const grantOf = (r: { body?: unknown }) => (r.body as { grant: { id: string; status: string } }).grant;
  const status = async (gid: string) => (await db.query<{ status: string }>('select status from ops.approval_request where id = $1', [gid])).rows[0]!.status;
  const decisions = async (gid: string) => (await db.query('select 1 from ops.approval_decision where request_id = $1', [gid])).rows.length;
  const row = async (party: string) => (await db.query<{ role: string; active: boolean }>('select role, active from org.staff where party_id = $1', [party])).rows[0];
  const orgRoles = async (party: string) => (await roles(party)).filter((r) => r.startsWith('org_'));
  const audits = async (party: string, action: string) => (await db.query('select 1 from audit.entry where subject = $1 and action = $2', [party, `institution.staff.${action}`])).rows.length;
  const requestsOf = async (party: string) => (await db.query(`select 1 from ops.approval_request where payload->>'partyId' = $1`, [party])).rows.length;
  const failAudit = () => vi.spyOn(app.services.audit, 'record').mockRejectedValueOnce(new Error('between the steps'));
  const failRole = () => vi.spyOn(app.services.identity, 'setUserRoles').mockRejectedValueOnce(new Error('between the steps'));

  beforeAll(async () => {
    a = await staffToken('admin-a');
    b = await staffToken('admin-b');
    await db.query(`insert into org.institution (id, name, market) values ($1, 'Whole Yeshiva', 'IL'), ($2, 'Second Yeshiva', 'IL')`, [inst, second]);
  });

  it('a removal ends the open grants; a person never staff can be granted; after a removal only a new grant works', async () => {
    const party = await user();
    const first = grantOf(await assign(party, 'finance', 'wa-never-1')).id;
    expect((await approve(first)).status).toBe(200);
    const stale = grantOf(await assign(party, 'admin', 'wa-never-2')).id;
    const other = await user();
    const others = grantOf(await assign(other, 'finance', 'wa-never-3')).id;
    const elsewhere = grantOf(await assign(party, 'finance', 'wa-never-4')).id;
    await db.query(`update ops.approval_request set payload = jsonb_set(payload, '{institutionId}', to_jsonb($2::text)) where id = $1`, [elsewhere, second]);
    expect((await remove(party)).status).toBe(200);
    expect([await status(stale), await status(others), await status(elsewhere)]).toEqual(['expired', 'awaiting_second_approval', 'awaiting_second_approval']);
    const before = await decisions(stale);
    expect(await approve(stale)).toMatchObject({ status: 409 });
    expect([await decisions(stale), (await row(party))!.active]).toEqual([before, false]);
    expect(await approve(grantOf(await assign(party, 'finance', 'wa-never-5')).id)).toMatchObject({ status: 200, body: { staff: { role: 'finance', active: true } } });
    expect(await orgRoles(party)).toEqual(['org_finance']);
  });

  it('a removal is one step with its audit line; a repeat answers the row, clears a role still there and audits nothing more', async () => {
    const party = await user();
    await assign(party, 'staff', 'wa-remove-1');
    const gid = grantOf(await assign(party, 'finance', 'wa-remove-2')).id;
    failAudit();
    expect((await remove(party)).status).toBe(500);
    expect([(await row(party))!.active, await status(gid)]).toEqual([true, 'awaiting_second_approval']);
    failRole();
    expect((await remove(party)).status).toBe(500);
    expect([(await row(party))!.active, await status(gid)]).toEqual([false, 'expired']);
    expect(await remove(party)).toMatchObject({ status: 200, body: { partyId: party, active: false } });
    expect(await orgRoles(party)).toEqual([]);
    expect(await audits(party, 'remove')).toBe(1);
  });

  it('assign and approve are one step each; the same request completes the token role', async () => {
    const party = await user();
    failAudit();
    expect((await assign(party, 'staff', 'wa-assign-1')).status).toBe(500);
    expect(await row(party)).toBeUndefined();
    failRole();
    expect((await assign(party, 'staff', 'wa-assign-1')).status).toBe(500);
    expect((await assign(party, 'staff', 'wa-assign-1')).status).toBe(201);
    expect([await orgRoles(party), await audits(party, 'grant')]).toEqual([['org_staff'], 1]);
    failAudit();
    expect((await assign(party, 'finance', 'wa-assign-2')).status).toBe(500);
    expect(await requestsOf(party)).toBe(0);
    const gid = grantOf(await assign(party, 'finance', 'wa-assign-2')).id;
    failAudit();
    expect((await approve(gid)).status).toBe(500);
    expect([await status(gid), await decisions(gid), (await row(party))!.role]).toEqual(['awaiting_second_approval', 1, 'staff']);
    failRole();
    expect((await approve(gid)).status).toBe(500);
    expect([await status(gid), (await row(party))!.role]).toEqual(['approved', 'finance']);
    expect(await approve(gid)).toMatchObject({ status: 200, body: { grant: { status: 'approved' }, staff: { role: 'finance' } } });
    expect([await orgRoles(party), await audits(party, 'grant'), await audits(party, 'propose')]).toEqual([['org_finance'], 2, 1]);
    expect((await call('POST', `/v1/admin/staff-grants/${gid}/approve`, { token: await staffToken('admin-c') })).status).toBe(409);
    // a change back to staff
    failRole();
    expect((await assign(party, 'staff', 'wa-assign-3')).status).toBe(500);
    expect((await assign(party, 'staff', 'wa-assign-3')).status).toBe(201);
    expect([(await row(party))!.role, await orgRoles(party), await audits(party, 'grant')]).toEqual(['staff', ['org_staff'], 3]);
  });

  it('the staff role honours its Idempotency-Key after a removal or a role change, and the key is stored only hashed', async () => {
    const party = await user();
    const first = await assign(party, 'staff', 'wa-key-first');
    // a key first used when the person already holds the role is remembered too
    const noop = await assign(party, 'staff', 'wa-key-noop');
    expect([first.status, noop.status]).toEqual([201, 201]);
    await remove(party);
    for (const [key, was] of [['wa-key-first', first], ['wa-key-noop', noop]] as const) {
      const again = await assign(party, 'staff', key);
      expect([again.status, again.body]).toEqual([was.status, was.body]);
    }
    expect([(await row(party))!.active, await orgRoles(party)]).toEqual([false, []]);
    await approve(grantOf(await assign(party, 'finance', 'wa-key-fin')).id);
    expect((await assign(party, 'staff', 'wa-key-first')).body).toEqual(first.body);
    expect([(await row(party))!.role, await orgRoles(party), await audits(party, 'grant')]).toEqual(['finance', ['org_finance'], 2]);
    const other = await user();
    for (const r of [await assign(other, 'staff', 'wa-key-first'), await assign(party, 'finance', 'wa-key-first'), await assign(party, 'staff', 'wa-key-fin'), await assign(party, 'staff', 'wa-key-first', second)]) {
      expect([r.status, (r.body as { code: string }).code]).toEqual([409, 'IDEMPOTENCY_CONFLICT']);
    }
    expect(await row(other)).toBeUndefined();
    expect(JSON.stringify((await db.query('select * from audit.entry')).rows)).not.toContain('wa-key-');
  });

  it('a repeat of a staff key answers for its own institution, also once the person is staff of another', async () => {
    const party = await user();
    const first = await assign(party, 'staff', 'wa-moved-1');
    await remove(party);
    expect((await assign(party, 'staff', 'wa-moved-2', second)).status).toBe(201);
    const again = await assign(party, 'staff', 'wa-moved-1');
    expect([again.status, again.body]).toEqual([201, first.body]);
    expect(JSON.stringify(again.body)).not.toContain(second);
    expect((await db.query('select institution_id, active from org.staff where party_id = $1', [party])).rows).toEqual([{ institution_id: second, active: true }]);
    expect(await orgRoles(party)).toEqual(['org_staff']);
  });

  it('a repeat of a removal ends the grants still open, with an audit line only when it ended one', async () => {
    const party = await user();
    await assign(party, 'staff', 'wa-left-1');
    await remove(party);
    expect((await remove(party)).status).toBe(200);
    expect(await audits(party, 'grants_ended')).toBe(0);
    const open = grantOf(await assign(party, 'finance', 'wa-left-2')).id;
    expect(await remove(party)).toMatchObject({ status: 200, body: { active: false } });
    expect([await status(open), await audits(party, 'grants_ended'), await audits(party, 'remove')]).toEqual(['expired', 1, 1]);
    expect((await approve(open)).status).toBe(409);
    expect((await row(party))!.active).toBe(false);
    // never staff here: nothing to remove, and their grant stays
    const never = await user();
    const theirs = grantOf(await assign(never, 'finance', 'wa-left-3')).id;
    expect((await remove(never)).status).toBe(404);
    expect(await status(theirs)).toBe('awaiting_second_approval');
  });

  it('an approval is refused when the person was removed after the grant was proposed, whatever the request says', async () => {
    const party = await user();
    await assign(party, 'staff', 'wa-since-1');
    const open = grantOf(await assign(party, 'finance', 'wa-since-2')).id;
    await remove(party);
    await db.query(`update ops.approval_request set status = 'awaiting_second_approval', decided_at = null where id = $1`, [open]);
    const before = await decisions(open);
    expect(await approve(open)).toMatchObject({ status: 409 });
    expect([await decisions(open), await status(open), (await row(party))!.active]).toEqual([before, 'awaiting_second_approval', false]);
  });
});

describe('the token role follows the row until the row holds still (T-1932)', () => {
  /** `rows` are the roles successive reads of the staff row find (undefined: no active row); the last one repeats. */
  const follow = async (rows: (string | undefined)[]) => {
    let reads = 0;
    let held: readonly string[] = ['member'];
    const sql = { query: async () => { const r = rows[Math.min(reads++, rows.length - 1)]; return { rows: r ? [{ role: r }] : [], rowCount: r ? 1 : 0 }; } } as never;
    const identity = { findUser: async () => ({ roles: held }) as never, setUserRoles: async (_: string, r: readonly string[]) => void (held = r) };
    const out = await followStaffRole(sql, identity, uuidv7(NOW)).then((v) => ({ active: v }), (e: { code: string }) => ({ code: e.code }));
    return { ...out, held: [...held] };
  };

  it('two changes while it writes: the last row wins', async () => {
    expect(await follow(['finance', 'admin', undefined])).toEqual({ active: false, held: ['member'] });
    expect(await follow(['admin', 'finance', 'staff'])).toEqual({ active: true, held: ['member', 'org_staff'] });
  });

  it('a row that keeps changing past the bound leaves no institution role and answers a conflict', async () => {
    expect(await follow(['finance', 'admin', 'finance', 'admin', 'finance', 'admin'])).toEqual({ code: 'IDEMPOTENCY_CONFLICT', held: ['member'] });
  });
});
