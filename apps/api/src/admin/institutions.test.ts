// T-0924 institution onboarding over the HTTP dispatcher and PGlite (TST-ADM-004, REQ-ADM-004): admin A
// proposes a member as finance and nothing changes; admin B approves and the role reaches the member's
// token at the next sign-in, with an audit entry naming both; A cannot approve its own proposal; after
// removal the member's institution calls answer 403 at once, on the token they already hold.
import { createHash, randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { exportJWK, generateKeyPair } from 'jose';
import { Secret, uuidv7 } from '@zuz/domain';
import { SIM_OTP_CODE, SimPasskeyDevice } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { RECOVERY_HOLD_MS } from '../auth/recovery.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { createApp, type App } from '../app.ts';
import { PostgresIdentityRepository } from '../auth/pg-repository.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import { staffNames } from '../institutions/staff-names.ts';
import { StaffIdpLinks } from '../institutions/staff-idp-link.ts';
import { followStaffRole, InstitutionAdmin } from './institutions.ts';
import { InstitutionTeam } from '../institutions/team.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { paymentReference } from '../institutions/deposits.ts';
import { staffFor, staffOf, stepUpHeaders } from '../test-staff.ts';
import { approveOwn } from '../test-approvals.ts';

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

describe('admin console: naming a person whose account was recovered (T-2127, TST-AUTH-003)', () => {
  const PERSON = uuidv7(NOW);
  const end = new Date(NOW.getTime() + RECOVERY_HOLD_MS);
  const afterHold = new Date(end.getTime() + 1000);
  const actor = () => ({ partyId: staffOf(db, 'admin-a').staffId, role: 'admin' });
  const second = () => ({ partyId: staffOf(db, 'admin-b').staffId, role: 'admin' });
  let inst: string;

  beforeAll(async () => {
    await app.services.identity.createUser({ partyId: PERSON, phone: '+972501110077', status: 'active', roles: ['member'], createdAt: NOW.toISOString() });
    await staffToken('admin-a');
    await staffToken('admin-b');
    inst = uuidv7(NOW);
    await db.query(`insert into org.institution (id, name, market) values ($1, 'Recovered Person Yeshiva', 'IL')`, [inst]);
  });

  it('is refused during the hold, allowed from its end for a staff role and for an approval, and refused once closed', async () => {
    const admin = new InstitutionAdmin(db, app.services.identity, app.services.approvals, app.services.audit);
    const assign = (role: string, key: string, now: Date) => admin.assign({ idempotencyKey: key, institutionId: inst, partyId: PERSON, role, reason: 'Office' }, actor(), now);
    // Proposed while the account was active, so the approval asks for itself.
    const proposed = await assign('finance', 'recovered-finance-1', NOW);
    await app.services.identity.setRestriction(PERSON, end.toISOString(), 'otp_recovery');
    await app.services.identity.setUserStatus(PERSON, 'restricted');
    await expect(assign('staff', 'recovered-staff-1', NOW)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    await expect(admin.approve(proposed.grant!.id, second(), NOW)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect((await db.query('select 1 from org.staff where party_id = $1', [PERSON])).rows).toHaveLength(0);
    expect(await assign('staff', 'recovered-staff-1', afterHold)).toMatchObject({ staff: { partyId: PERSON, role: 'staff', active: true } });
    expect(await admin.approve(proposed.grant!.id, second(), afterHold)).toMatchObject({ grant: { status: 'approved' }, staff: { role: 'finance' } });
    await app.services.identity.setUserStatus(PERSON, 'closed');
    await expect(assign('staff', 'recovered-staff-2', afterHold)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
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
    expect(r.items).toEqual(expected.map((s) => ({ partyId: s.partyId, institutionId: inst, role: s.role, active: s.active, createdAt: s.createdAt.toISOString(), ssoLinked: false, ...(s.hasUser ? { phoneMasked: `•••• ${s.phone.slice(-4)}` } : {}) })));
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

describe('sso unlink: an admin ends a staff member\'s IdP link and sessions (T-1816, TST-AUTH-008)', () => {
  const inst = uuidv7(NOW);
  const other = uuidv7(NOW);
  const SUBJECT = 'directory_user_t1816_secret';
  let a: string;
  let n = 0;
  const links = () => new StaffIdpLinks({ db, audit: app.services.audit });
  const unlink = (partyId: string, opts: { institution?: string; reason?: unknown; token?: string } = {}) =>
    call('POST', `/v1/admin/institutions/${opts.institution ?? inst}/staff/${partyId}/sso-unlink`, { body: { reason: 'reason' in opts ? opts.reason : 'The link was not expected' }, token: opts.token ?? a });
  const refresh = (refreshToken: string, deviceId: string) => call('POST', '/v1/auth/token/refresh', { body: { refreshToken, deviceId } });
  const session = (partyId: string, deviceId = 'web') => app.services.tokens.issue({ partyId, deviceId });
  const live = async (partyId: string) => (await app.services.identity.listSessions(partyId)).filter((s) => !s.revokedAt).length;
  const audits = async (partyId: string, action = 'idp_unlink') => (await db.query<{ actor_id: string; reason: string; payload: Record<string, unknown> }>(`select actor_id, reason, payload from audit.entry where subject = $1 and action = $2 order by seq`, [partyId, `institution.staff.${action}`])).rows;
  const listed = async (partyId: string) => ((await call('GET', `/v1/admin/institutions/${inst}/staff`, { token: a })).body as { items: { partyId: string; ssoLinked?: boolean }[] }).items.find((i) => i.partyId === partyId);
  /** An active staff member of `inst`, with an account and, unless `subject` is null, a live link. */
  async function member(subject: string | null = `${SUBJECT}_${n}`): Promise<string> {
    const partyId = uuidv7(NOW);
    await app.services.identity.createUser({ partyId, phone: `+97250222${3000 + n++}`, status: 'active', roles: ['member', 'org_staff'], createdAt: NOW.toISOString() });
    await db.query(`insert into org.staff (party_id, institution_id, role, active) values ($1, $2, 'staff', true)`, [partyId, inst]);
    if (subject) await links().link(inst, subject, partyId, { actorId: partyId, actorRole: 'org_staff' }, NOW);
    return partyId;
  }

  beforeAll(async () => {
    a = await staffToken('admin-a');
    await db.query(`insert into org.institution (id, name, market) values ($1, 'Linked Yeshiva', 'IL'), ($2, 'Other Yeshiva', 'IL')`, [inst, other]);
  });

  it('with auth.orgSso off: 200 with the session count; the refresh token answers 401, and the passkey sign-in and the role still work', async () => {
    expect(await app.services.flags.isOn('auth.orgSso')).toBe(false);
    const s = app.services;
    const started = await s.otp.start({ phone: '+972502224999', locale: 'he' });
    const { otpSessionToken } = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
    const device = new SimPasskeyDevice();
    const input = { otpSessionToken: otpSessionToken!, deviceId: 'phone', deviceName: 'Phone' };
    const first = (await s.passkeys.register({ ...input, response: await device.register((await s.passkeys.register(input)).options!) })).tokens!;
    const { partyId } = await s.tokens.verifyAccess(first.accessToken);
    await s.identity.setUserRoles(partyId, ['member', 'org_staff']);
    await db.query(`insert into org.staff (party_id, institution_id, role, active) values ($1, $2, 'staff', true)`, [partyId, inst]);
    await links().link(inst, SUBJECT, partyId, { actorId: partyId, actorRole: 'org_staff' }, NOW);
    const second = await session(partyId);
    expect(await listed(partyId)).toMatchObject({ ssoLinked: true });

    const r = await unlink(partyId);
    expect([r.status, r.body]).toEqual([200, { unlinked: true, sessionsRevoked: 2 }]);
    expect(await refresh(first.refreshToken, 'phone')).toMatchObject({ status: 401 });
    expect(await refresh(second.refreshToken, 'web')).toMatchObject({ status: 401 });
    expect((await s.identity.listSessions(partyId)).map((x) => x.revokedReason)).toEqual(['idp_unlink', 'idp_unlink']);
    expect(await listed(partyId)).toMatchObject({ ssoLinked: false, role: 'staff', active: true });

    const { options } = await s.passkeys.authenticate({ deviceId: 'phone' });
    const again = await s.passkeys.authenticate({ deviceId: 'phone', response: await device.authenticate(options!) });
    expect((await s.tokens.verifyAccess(again.tokens!.accessToken)).roles).toEqual(['member', 'org_staff']);
  });

  it('the unlinked person\'s devices get no notice, the other staff\'s do (TST-AUTH-008, TST-NOT-001)', async () => {
    const [party, colleague] = [await member(), await member()];
    for (const [who, deviceId] of [[party, 't2151-a'], [party, 't2151-b'], [colleague, 't2151-c']] as const) {
      await app.services.identity.upsertDevice({ partyId: who, deviceId, firstSeenAt: NOW.toISOString(), lastSeenAt: NOW.toISOString(), pushToken: `ExponentPushToken[${deviceId}]` });
      await session(who, deviceId);
    }
    // A push notice goes to the devices that hold a token.
    const targets = async (who: string) => (await app.services.identity.listDevices(who)).flatMap((d) => (d.pushToken ? [d.deviceId] : []));
    expect(await unlink(party)).toMatchObject({ status: 200, body: { sessionsRevoked: 2 } });
    expect(await targets(party)).toEqual([]);
    expect(await targets(colleague)).toEqual(['t2151-c']);
  });

  it('a failed revoke is finished by calling again: a repeat that ends sessions is audited with its own actor and reason, one that ends none writes nothing', async () => {
    const party = await member();
    await session(party);
    vi.spyOn(app.services.tokens, 'revokeAll').mockRejectedValueOnce(new Error('session store down'));
    expect((await unlink(party, { reason: 'First call' })).status).toBe(500);
    expect([(await listed(party))!.ssoLinked, await live(party)]).toEqual([false, 1]);
    const b = await staffToken('admin-b');
    expect(await unlink(party, { token: b, reason: 'Second call' })).toMatchObject({ status: 200, body: { unlinked: false, sessionsRevoked: 1 } });
    expect(await live(party)).toBe(0);
    const ended = [{ actor_id: staffOf(db, 'admin-b').staffId, reason: 'Second call', payload: { institutionId: inst, sessions: 1 } }];
    expect(await audits(party, 'sessions_ended')).toEqual(ended);
    expect(await unlink(party, { reason: 'Third call' })).toMatchObject({ status: 200, body: { unlinked: false, sessionsRevoked: 0 } });
    expect(await audits(party, 'sessions_ended')).toEqual(ended);
    expect(await audits(party)).toMatchObject([{ actor_id: staffOf(db, 'admin-a').staffId, reason: 'First call' }]);
  });

  it('the call that ends the link writes its one audit row; a repeat whose audit write fails ends no session', async () => {
    const party = await member();
    await session(party);
    expect(await unlink(party)).toMatchObject({ status: 200, body: { unlinked: true, sessionsRevoked: 1 } });
    expect([(await audits(party)).length, await audits(party, 'sessions_ended')]).toEqual([1, []]);
    await session(party);
    vi.spyOn(app.services.audit, 'record').mockRejectedValueOnce(new Error('audit store down'));
    expect((await unlink(party)).status).toBe(500);
    expect([await live(party), await audits(party, 'sessions_ended')]).toEqual([1, []]);
    expect(await unlink(party)).toMatchObject({ status: 200, body: { unlinked: false, sessionsRevoked: 1 } });
    expect(await audits(party, 'sessions_ended')).toHaveLength(1);
  });

  it('another role 403, no step-up 401, no staff token 401, a member token 403, a bad reason 422: the link and the session stay', async () => {
    const party = await member();
    await session(party);
    for (const role of ['finance', 'compliance', 'ops', 'support']) {
      const token = await (await staffFor(db, `t1816-${role}`, [role], { key: privateKey, now: NOW })).token(NOW);
      expect((await unlink(party, { token })).status, role).toBe(403);
    }
    const url = `/v1/admin/institutions/${inst}/staff/${party}/sso-unlink`;
    const bare = (headers: Record<string, string>) => dispatch(app, { method: 'POST', url, headers, rawBody: JSON.stringify({ reason: 'x' }), now: NOW });
    expect(await bare({ authorization: `Bearer ${a}` })).toMatchObject({ status: 401, body: { code: 'STEP_UP_REQUIRED' } });
    expect((await bare({})).status).toBe(401);
    expect((await unlink(party, { token: await signIn(MIRIAM) })).status).toBe(403);
    for (const reason of ['', '   ', undefined, 7, 'x'.repeat(501)]) expect((await unlink(party, { reason })).status, String(reason)).toBe(422);
    expect([(await listed(party))!.ssoLinked, await live(party), await audits(party)]).toEqual([true, 1, []]);
    expect((await unlink(party, { reason: 'x'.repeat(500) })).status).toBe(200);
  });

  it('a party of another institution, one never linked and an unknown one are the same 404, and no session ends', async () => {
    const party = await member();
    const never = await member(null);
    await session(party);
    await session(never);
    for (const r of [await unlink(party, { institution: other }), await unlink(never), await unlink(uuidv7(NOW)), await unlink(party, { institution: uuidv7(NOW) }), await unlink('nope')]) {
      expect(r).toMatchObject({ status: 404, body: { code: 'NOT_FOUND' } });
    }
    expect([await live(party), await live(never), (await listed(party))!.ssoLinked, (await listed(never))!.ssoLinked]).toEqual([1, 1, true, false]);
    // A live link at another institution is not one of this list's.
    const elsewhere = await member(null);
    await db.query(`insert into org.staff_idp_link (id, institution_id, idp_subject, party_id, linked_at) values ($1, $2, $3, $4, $5)`, [uuidv7(NOW), other, `${SUBJECT}_elsewhere`, elsewhere, NOW]);
    expect((await listed(elsewhere))!.ssoLinked).toBe(false);
  });

  it('no answer, audit row or log line contains the IdP subject; the audit row names the admin and the reason', async () => {
    const party = await member();
    const logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((k) => vi.spyOn(console, k).mockImplementation(() => undefined));
    const answers = [await call('GET', `/v1/admin/institutions/${inst}/staff`, { token: a }), await unlink(party), (await session(party), await unlink(party)), await call('GET', `/v1/admin/institutions/${inst}/staff`, { token: a })];
    const printed = logs.map((l) => l.mock.calls);
    logs.forEach((l) => l.mockRestore());
    expect(answers.map((r) => r.status)).toEqual([200, 200, 200, 200]);
    const rows = await audits(party);
    expect(rows).toMatchObject([{ actor_id: staffOf(db, 'admin-a').staffId, reason: 'The link was not expected', payload: { institutionId: inst } }]);
    const chain = (await db.query('select * from audit.entry')).rows;
    expect(JSON.stringify([answers, printed, chain])).not.toContain(SUBJECT);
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

describe('TST-INS-020: a grant or an accepted invite of an account that closed while it was asked for is refused (T-2121)', () => {
  afterEach(() => void vi.restoreAllMocks());

  const actor = () => ({ partyId: staffOf(db, 'admin-a').staffId, role: 'admin' });
  const second = () => ({ partyId: staffOf(db, 'admin-b').staffId, role: 'admin' });
  const CLOSED = { code: 'IDEMPOTENCY_CONFLICT', message: "The member's account is closed" };
  let repo: PostgresIdentityRepository;
  let console_: InstitutionAdmin;
  let team: InstitutionTeam;
  let inst: string;
  let admins: string[];
  let n = 0;

  beforeAll(async () => {
    await staffToken('admin-a');
    await staffToken('admin-b');
    repo = new PostgresIdentityRepository(db, pii);
    console_ = new InstitutionAdmin(db, repo, app.services.approvals, app.services.audit);
    team = new InstitutionTeam({ db, identity: repo, approvals: app.services.approvals, audit: app.services.audit, notify: undefined as never, webLinks: undefined as never });
    inst = uuidv7(NOW);
    await db.query(`insert into org.institution (id, name, market) values ($1, 'Closing Account Yeshiva', 'IL')`, [inst]);
    admins = [await user(), await user()];
    for (const a of admins) await db.query(`insert into org.staff (party_id, institution_id, role) values ($1, $2, 'admin')`, [a, inst]);
  });

  async function user(): Promise<string> {
    const partyId = uuidv7(NOW);
    await repo.createUser({ partyId, phone: `+97250111${7000 + n++}`, status: 'active', roles: [], createdAt: NOW.toISOString() });
    return partyId;
  }
  /** The account closes after every read made before the next transaction, and before its first statement. */
  const closesMeanwhile = (partyId: string) => {
    const real = db.transaction.bind(db);
    vi.spyOn(db, 'transaction').mockImplementationOnce(async (fn) => {
      await db.query(`update identity.user_account set status = 'closed' where party_id = $1`, [partyId]);
      return real(fn);
    });
  };
  const staffRows = async (partyId: string) => (await db.query('select role, active from org.staff where party_id = $1', [partyId])).rows;
  const decisions = async (gid: string) => (await db.query('select 1 from ops.approval_decision where request_id = $1', [gid])).rows.length;
  const invite = async (role: 'staff' | 'finance') => {
    const token = `t2121-invite-${n++}`;
    const sha = (x: string) => createHash('sha256').update(x).digest('hex');
    const id = uuidv7(NOW);
    await db.query(`insert into org.staff_invite (id, institution_id, idempotency_key, role, channel, recipient_hash, token_hash, invited_by, sent_at, expires_at) values ($1, $2, $3, $4, 'email', $5, $6, $7, $8, $9)`, [id, inst, `key-${token}`, role, sha(`to-${token}`), sha(token), admins[0], NOW, new Date(NOW.getTime() + 86_400_000)]);
    return { id, token };
  };

  it('the admin console refuses a staff role and a grant proposal, and writes neither', async () => {
    for (const role of ['staff', 'finance'] as const) {
      const party = await user();
      closesMeanwhile(party);
      await expect(console_.assign({ idempotencyKey: `t2121-assign-${role}`, institutionId: inst, partyId: party, role, reason: 'Office' }, actor(), NOW)).rejects.toMatchObject(CLOSED);
      expect(await staffRows(party)).toEqual([]);
      expect((await db.query(`select 1 from ops.approval_request where payload->>'partyId' = $1`, [party])).rows).toEqual([]);
    }
  });

  it('the admin console refuses the second approval and records no decision', async () => {
    const party = await user();
    const gid = (await console_.assign({ idempotencyKey: 't2121-approve-a', institutionId: inst, partyId: party, role: 'finance', reason: 'Bursar' }, actor(), NOW)).grant!.id;
    closesMeanwhile(party);
    await expect(console_.approve(gid, second(), NOW)).rejects.toMatchObject(CLOSED);
    expect([await staffRows(party), await decisions(gid)]).toEqual([[], 1]);
  });

  it("the institution console refuses a role proposal and a second approval", async () => {
    const party = await user();
    await db.query(`insert into org.staff (party_id, institution_id, role) values ($1, $2, 'staff')`, [party, inst]);
    const gid = (await team.change(inst, admins[0]!, party, { role: 'finance' }, 't2121-change-1', NOW)).grant!.id;
    await db.query(`update identity.user_account set status = 'closed' where party_id = $1`, [party]);
    await expect(team.change(inst, admins[0]!, party, { role: 'finance' }, 't2121-change-2', NOW)).rejects.toMatchObject(CLOSED);
    await expect(team.approve(inst, admins[1]!, gid, NOW)).rejects.toMatchObject(CLOSED);
    expect([await staffRows(party), await decisions(gid)]).toEqual([[{ role: 'staff', active: true }], 1]);
  });

  it('an accepted invite is refused, by token and by id, with no acceptance and no staff row', async () => {
    const party = await user();
    await db.query(`update identity.user_account set status = 'closed' where party_id = $1`, [party]);
    const byToken = await invite('finance');
    await expect(team.accept(byToken.token, party, NOW)).rejects.toMatchObject(CLOSED);
    const byId = await invite('staff');
    await expect(db.transaction(async (raw) => team.acceptById(byId.id, party, NOW, { query: raw.query, transaction: async (fn) => fn(raw) }))).rejects.toMatchObject(CLOSED);
    expect(await staffRows(party)).toEqual([]);
    expect((await db.query('select 1 from org.staff_invite_acceptance where party_id = $1', [party])).rows).toEqual([]);
  });
});

describe('TST-INS-020, TST-ADM-001: Zuz staff leave an institution without an active admin only when the request says so (T-2155)', () => {
  const REFUSED = { status: 409, body: { code: 'IDEMPOTENCY_CONFLICT', reason: 'last_admin' } };
  let a: string;
  let b: string;
  let n = 0;

  beforeAll(async () => {
    a = await staffToken('admin-a');
    b = await staffToken('admin-b');
  });

  async function institution(): Promise<string> {
    const id = uuidv7(NOW);
    await db.query(`insert into org.institution (id, name, market) values ($1, $2, 'IL')`, [id, `Last Admin Yeshiva ${n++}`]);
    return id;
  }
  async function member(inst: string, role: 'staff' | 'finance' | 'admin' = 'admin', active = true): Promise<string> {
    const partyId = uuidv7(NOW);
    await app.services.identity.createUser({ partyId, phone: `+97250115${1000 + n++}`, status: 'active', roles: ['member', ...(active ? [`org_${role}`] : [])], createdAt: NOW.toISOString() });
    await db.query('insert into org.staff (party_id, institution_id, role, active) values ($1, $2, $3, $4)', [partyId, inst, role, active]);
    return partyId;
  }
  const remove = (inst: string, party: string, extra: Record<string, unknown> = {}) => call('POST', `/v1/admin/institutions/${inst}/staff/${party}/remove`, { body: { reason: 'Left', ...extra }, token: a });
  const assign = (inst: string, party: string, role: string, extra: Record<string, unknown> = {}, key = `la-key-${n++}`) => call('POST', `/v1/admin/institutions/${inst}/staff`, { body: { partyId: party, role, reason: 'Office', ...extra }, token: a, key });
  const approve = (gid: string) => call('POST', `/v1/admin/staff-grants/${gid}/approve`, { token: b });
  const grantId = (r: { body?: unknown }) => (r.body as { grant: { id: string } }).grant.id;
  const row = async (party: string) => (await db.query<{ role: string; active: boolean }>('select role, active from org.staff where party_id = $1', [party])).rows[0];
  const grantsOf = async (party: string) => (await db.query<{ status: string }>(`select status from ops.approval_request where payload->>'partyId' = $1 order by status`, [party])).rows.map((r) => r.status);
  const decisions = async (gid: string) => (await db.query('select 1 from ops.approval_decision where request_id = $1', [gid])).rows.length;
  /** The payloads of the removal and grant lines about a person, oldest first. */
  const lines = async (party: string) =>
    (await db.query<{ action: string; payload: { leavesNoAdmin?: boolean } }>(`select action, payload from audit.entry where subject = $1 and action in ('institution.staff.remove', 'institution.staff.grant') order by seq`, [party])).rows;
  const saysNone = async (party: string) => (await lines(party)).map((l) => [l.action.split('.').at(-1), l.payload.leavesNoAdmin]);

  it('refuses the removal of the only admin, and changes nothing', async () => {
    const inst = await institution();
    const only = await member(inst);
    // A grant of theirs that is open: it stays open.
    await assign(inst, only, 'admin');
    expect(await remove(inst, only)).toMatchObject(REFUSED);
    for (const notTrue of [false, 'true', 1]) expect(await remove(inst, only, { leavesNoAdmin: notTrue }), String(notTrue)).toMatchObject(REFUSED);
    expect([await row(only), await grantsOf(only), await roles(only), await lines(only)]).toEqual([{ role: 'admin', active: true }, ['awaiting_second_approval'], ['member', 'org_admin'], []]);
  });

  it('removes the only admin when the request says so, and the audit line says the institution has no admin', async () => {
    const inst = await institution();
    const only = await member(inst);
    expect(await remove(inst, only, { leavesNoAdmin: true })).toMatchObject({ status: 200, body: { partyId: only, active: false } });
    expect([await roles(only), await saysNone(only)]).toEqual([['member'], [['remove', true]]]);
    // Sent again without the field: they are no admin now, so nothing is asked.
    expect((await remove(inst, only)).status).toBe(200);
  });

  it('refuses a lower role for the only admin, at once for staff and as a proposal for finance', async () => {
    const inst = await institution();
    const only = await member(inst);
    for (const role of ['staff', 'finance']) expect(await assign(inst, only, role), role).toMatchObject(REFUSED);
    expect([await row(only), await grantsOf(only), await roles(only), await lines(only)]).toEqual([{ role: 'admin', active: true }, [], ['member', 'org_admin'], []]);
    // The same role asks nothing, of the proposal or of its approval.
    expect((await approve(grantId(await assign(inst, only, 'admin')))).status).toBe(200);
  });

  it('gives the only admin the staff role when the request says so, and a repeat of that request answers the same', async () => {
    const inst = await institution();
    const only = await member(inst);
    const first = await assign(inst, only, 'staff', { leavesNoAdmin: true }, 'la-staff-said');
    expect(first).toMatchObject({ status: 201, body: { staff: { role: 'staff', active: true } } });
    expect([await roles(only), await saysNone(only)]).toEqual([['member', 'org_staff'], [['grant', true]]]);
    expect(await assign(inst, only, 'staff', {}, 'la-staff-said')).toMatchObject({ status: 201, body: first.body });
  });

  it('a repeat of an earlier staff key writes nothing and is not asked, also once the person is the only admin', async () => {
    const inst = await institution();
    const party = await member(inst, 'finance');
    const first = await assign(inst, party, 'staff', {}, 'la-staff-before');
    await db.query(`update org.staff set role = 'admin' where party_id = $1`, [party]);
    expect(await assign(inst, party, 'staff', {}, 'la-staff-before')).toMatchObject({ status: 201, body: first.body });
    expect(await row(party)).toEqual({ role: 'admin', active: true });
  });

  it('applies a finance role asked with the field, and the audit line of the approval says the institution has no admin', async () => {
    const inst = await institution();
    const only = await member(inst);
    const gid = grantId(await assign(inst, only, 'finance', { leavesNoAdmin: true }));
    expect(await approve(gid)).toMatchObject({ status: 200, body: { staff: { role: 'finance', active: true } } });
    expect([await roles(only), await saysNone(only)]).toEqual([['member', 'org_finance'], [['grant', true]]]);
  });

  it('refuses the approval of a grant that did not say so, once its person is the only admin; the decision is not recorded', async () => {
    const inst = await institution();
    const [kept, leaving] = [await member(inst), await member(inst)];
    const gid = grantId(await assign(inst, kept, 'finance'));
    expect((await remove(inst, leaving)).status).toBe(200);
    expect(await approve(gid)).toMatchObject(REFUSED);
    expect([await row(kept), await grantsOf(kept), await decisions(gid), await roles(kept)]).toEqual([{ role: 'admin', active: true }, ['awaiting_second_approval'], 1, ['member', 'org_admin']]);
    // Asked again with the field, the new grant applies.
    expect(await approve(grantId(await assign(inst, kept, 'finance', { leavesNoAdmin: true })))).toMatchObject({ status: 200, body: { staff: { role: 'finance' } } });
  });

  it('refuses a Zuz approval of a role the institution console proposed, when it would leave no admin', async () => {
    const inst = await institution();
    const [proposer, target] = [await member(inst), await member(inst)];
    const team = new InstitutionTeam({ db, identity: app.services.identity, approvals: app.services.approvals, audit: app.services.audit, notify: undefined as never, webLinks: undefined as never });
    const gid = (await team.change(inst, proposer, target, { role: 'finance' }, 'la-team-1', NOW)).grant!.id;
    expect((await remove(inst, proposer)).status).toBe(200);
    // The removed proposer's approval no longer counts, so two Zuz admins decide: the second approval would apply the role.
    expect(await approve(gid)).toMatchObject({ status: 200, body: { grant: { status: 'awaiting_second_approval' } } });
    expect(await call('POST', `/v1/admin/staff-grants/${gid}/approve`, { token: await staffToken('admin-c') })).toMatchObject(REFUSED);
    expect(await row(target)).toEqual({ role: 'admin', active: true });
  });

  it('asks nothing while another active admin is left, and the field then changes nothing', async () => {
    for (const extra of [{}, { leavesNoAdmin: true }]) {
      const inst = await institution();
      const [one, two, three] = [await member(inst), await member(inst), await member(inst)];
      expect((await remove(inst, one, extra)).status).toBe(200);
      expect((await assign(inst, two, 'staff', extra)).status).toBe(201);
      expect([await saysNone(one), await saysNone(two), await row(three)]).toEqual([[['remove', undefined]], [['grant', undefined]], { role: 'admin', active: true }]);
    }
    const inst = await institution();
    const [one] = [await member(inst), await member(inst)];
    expect((await approve(grantId(await assign(inst, one, 'finance')))).status).toBe(200);
    expect(await saysNone(one)).toEqual([['grant', undefined]]);
  });

  it('asks nothing about a person who is not an admin, also in an institution with none', async () => {
    const inst = await institution();
    const [clerk, bursar] = [await member(inst, 'staff'), await member(inst, 'finance')];
    expect((await assign(inst, bursar, 'staff')).status).toBe(201);
    expect((await remove(inst, clerk)).status).toBe(200);
    expect([await saysNone(clerk), await saysNone(bursar)]).toEqual([[['remove', undefined]], [['grant', undefined]]]);
  });

  it('counts no admin who is inactive, whose account is closed, or who is another institution’s', async () => {
    const inactive = await institution();
    const closed = await institution();
    const alone = await institution();
    await member(inactive, 'admin', false);
    // The count reads the account's row, so the closed one is a stored account.
    const gone = await member(closed);
    const stored = new PostgresIdentityRepository(db, pii);
    await stored.createUser({ partyId: gone, phone: '+972501159999', status: 'active', roles: [], createdAt: NOW.toISOString() });
    await stored.setUserStatus(gone, 'closed');
    await member(await institution());
    for (const inst of [inactive, closed, alone]) {
      const only = await member(inst);
      expect(await remove(inst, only)).toMatchObject(REFUSED);
      expect(await assign(inst, only, 'staff')).toMatchObject(REFUSED);
      expect(await row(only)).toEqual({ role: 'admin', active: true });
    }
  });
});

describe('the lookup of a repeated staff assignment reads an index (TST-ADM-005, T-2181)', () => {
  it('the plan of the statement assign sends names entry_assign_key_idx, with the key hash as its condition', async () => {
    const institution = uuidv7(NOW);
    await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Ha-Mafteach', 'IL')`, [institution]);
    const token = await staffToken('admin-a');
    const spy = vi.spyOn(db, 'query');
    let sent: Parameters<TestDatabase['query']> | undefined;
    try {
      await call('POST', `/v1/admin/institutions/${institution}/staff`, { body: { partyId: uuidv7(NOW), role: 'staff', reason: 'Office manager' }, token, key: 'assign-plan-key-1' });
      sent = spy.mock.calls.find(([sql]) => sql.includes('assignKeyHash'));
    } finally {
      spy.mockRestore();
    }
    expect(sent).toBeDefined();
    await db.query('set enable_seqscan = off');
    try {
      const r = await db.query<Record<string, string>>(`explain ${sent![0]}`, sent![1]);
      const plan = r.rows.map((row) => Object.values(row).join(' ')).join('\n');
      expect(plan).toContain('entry_assign_key_idx');
      expect(plan).toMatch(/Index Cond: \(\(payload ->> 'assignKeyHash'::text\) = /);
      // The index answers the order too.
      expect(plan).not.toContain('Sort');
    } finally {
      await db.query('reset enable_seqscan');
    }
  });
});

describe('one person approves their own proposal outside production (T-2322)', () => {
  const inst = uuidv7();
  const person = uuidv7();

  it('refused where two people are needed; in staging it applies the role, a repeat answers it, and the audit says so', async () => {
    await db.query(`insert into org.institution (id, name, market) values ($1, 'Own Approval Yeshiva', 'IL')`, [inst]);
    await app.services.identity.createUser({ partyId: person, phone: '+972501112322', status: 'active', roles: ['member'], createdAt: NOW.toISOString() });
    const a = await staffToken('admin-a');
    const made = await call('POST', `/v1/admin/institutions/${inst}/staff`, { body: { partyId: person, role: 'finance', reason: 'Hired' }, token: a, key: 'own-grant-2322' });
    const id = (made.body as { grant: { id: string } }).grant.id;
    const approve = () => call('POST', `/v1/admin/staff-grants/${id}/approve`, { token: a });
    expect(await approveOwn(app, db, approve)).toMatchObject({ alone: [409, 409, 409], done: { status: 200, body: { grant: { status: 'approved' }, staff: { role: 'finance' } } }, audited: ['institution.staff.grant'] });
    expect(await approveOwn(app, db, approve)).toMatchObject({ alone: [409, 409, 409], done: { status: 200 }, audited: [] });
  });
});
