// T-1489 (REQ-AUTH-009, ADR-020 sections 3, 5): the demo's Zuz staff are real staff accounts. The two admins enrol with founding codes;
// the other personas are seeded directly (development only) with a demo approval and enrol with their codes; every account has a
// simulator passkey, and the seed's staff tokens come from a real session. TST-AUTH-009 (a), (a2), (b), (d).
import { decodeJwt, exportJWK, generateKeyPair, type JWK } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuditService } from '@zuz/api/audit/service';
import { createTestDatabase, type TestDatabase } from '@zuz/api/test-db';
import { randomBytes } from 'node:crypto';
import { startDev, type RunningDev } from './dev.ts';
import { DEMO_PRICE_RULE, INSTITUTION, STAFF_PASSKEY_SEEDS, STAFF_PERSONAS, staffPasskeyOf } from './personas.ts';
import { assertLoopbackDatabase, seedStaff, seedStaffAccount, staffSignIn, staffToken, type StaffEnv } from './staff.ts';
import { seed, staffHandleFromEnv, type SeedTarget } from './seed.ts';

let db: TestDatabase;
let dev: RunningDev;
let target: SeedTarget;
let key: { jwk: JWK; kid: string };
let env: StaffEnv;

const count = async (sql: string): Promise<number> => ((await db.query(`select count(*)::int as n from ${sql}`)).rows[0] as { n: number }).n;
const admins = STAFF_PERSONAS.filter((p) => p.roles.includes('admin'));
const others = STAFF_PERSONAS.filter((p) => !p.roles.includes('admin'));

beforeAll(async () => {
  db = await createTestDatabase();
  const pair = await generateKeyPair('ES256', { extractable: true });
  const staffJwks = JSON.stringify({ keys: [{ ...(await exportJWK(pair.publicKey)), kid: 'local-staff-1', alg: 'ES256', use: 'sig' }] });
  dev = await startDev({ APP_ENV: 'development', DATABASE_URL: 'postgres://demo@localhost/unused', STAFF_JWKS: staffJwks, PII_DATA_KEY: randomBytes(32).toString('base64'), PII_INDEX_KEY: randomBytes(32).toString('base64') }, { db, schedule: false, ports: { api: 0, panel: 0 } });
  key = { jwk: (await exportJWK(pair.privateKey)) as JWK, kid: 'local-staff-1' };
  env = { db, pii: dev.pii, appEnv: 'development' };
  target = { apiUrl: `http://127.0.0.1:${dev.apiPort}`, panelUrl: `http://127.0.0.1:${dev.panelPort}`, staffKey: key, staff: env };
}, 60_000);
afterAll(async () => {
  await dev?.shutdown();
  await db?.close();
});

describe('the demo staff are real staff accounts (T-1489)', () => {
  it('(T-1492) the demo list is the one list: seven personas, one per role, two admins, unique keys, and the staff the seed names are in it', () => {
    expect(STAFF_PERSONAS.map((p) => p.sub)).toEqual(['staff-support-1', 'staff-compliance-1', 'staff-compliance-2', 'staff-finance-1', 'staff-finance-2', 'staff-admin-1', 'staff-admin-2']);
    expect(new Set(STAFF_PERSONAS.map((p) => p.sub)).size).toBe(STAFF_PERSONAS.length);
    expect(admins.map((p) => p.sub)).toEqual([...INSTITUTION.admins]);
    for (const sub of [INSTITUTION.compliance, INSTITUTION.secondCompliance, DEMO_PRICE_RULE.proposer, DEMO_PRICE_RULE.approver]) expect(STAFF_PERSONAS.map((p) => p.sub)).toContain(sub);
  });

  it('(a) a fresh seed makes two founding admins and every other persona as active accounts with its roles; the audit chain verifies', async () => {
    const ids = await seedStaff(env, target, key, STAFF_PERSONAS, new Date());
    expect(Object.keys(ids).sort()).toEqual(STAFF_PERSONAS.map((p) => p.sub).sort());
    expect(new Set(Object.values(ids)).size).toBe(STAFF_PERSONAS.length);
    const rows = await db.query<{ id: string; status: string; created_via: string; display_name: string }>('select id, status, created_via, display_name from identity.staff_account');
    expect(rows.rows).toHaveLength(STAFF_PERSONAS.length);
    expect(rows.rows.every((r) => r.status === 'active')).toBe(true);
    for (const p of STAFF_PERSONAS) {
      const row = rows.rows.find((r) => r.id === ids[p.sub])!;
      expect(row.created_via).toBe(p.roles.includes('admin') ? 'founding' : 'invite');
      const roles = await db.query<{ role: string }>('select role from identity.staff_role where staff_id = $1 and revoked_at is null order by role', [ids[p.sub]]);
      expect(roles.rows.map((r) => r.role)).toEqual([...p.roles].sort());
    }
    // The non-admins carry the demo's own name; each has a passkey and its invite was consumed.
    expect(rows.rows.find((r) => r.id === ids['staff-finance-1'])!.display_name).toBe('Finn Finance');
    expect(await count('identity.staff_passkey where revoked_at is null')).toBe(STAFF_PERSONAS.length);
    expect(await count("identity.staff_invite where kind = 'founding' and consumed_at is not null")).toBe(admins.length);
    expect(await count("identity.staff_invite where kind = 'invite' and consumed_at is not null and approval_id is not null")).toBe(others.length);
    // Each non-admin grant points at a demo approval that two different admins decided (the schema's founding-iff-no-approval rule).
    const approvals = await db.query<{ n: number; distinct_deciders: number; status: string }>(
      `select count(*)::int as n, (select count(distinct decided_by)::int from ops.approval_decision d where d.request_id = r.id) as distinct_deciders, r.status
         from ops.approval_request r where kind = 'zuz_staff_change' group by r.id, r.status`,
    );
    expect(approvals.rows).toHaveLength(others.length);
    expect(approvals.rows.every((r) => r.status === 'approved' && r.distinct_deciders === 2)).toBe(true);
    expect(await count('identity.staff_role r where role <> \'admin\' and approval_id is not null and exists (select 1 from ops.approval_request a where a.id = r.approval_id)')).toBe(others.length);
    expect(await new AuditService(db).verify()).toMatchObject({ ok: true });
    // Founding closed itself when the second admin enrolled.
    expect(await count("audit.entry where action = 'zuz_staff.founding_closed'")).toBe(1);
  }, 120_000);

  it('(a2) seedStaffAccount refuses unless APP_ENV is development or test, and writes nothing', async () => {
    const stranger = { sub: 'staff-ops-9', name: 'Olga Ops', email: 'olga.ops@example.test', roles: ['ops'] } as const;
    const ids = await seedStaff(env, target, key, STAFF_PERSONAS, new Date());
    const approvers = { proposer: ids['staff-admin-1']!, approver: ids['staff-admin-2']! };
    const before = [await count('identity.staff_account'), await count('identity.staff_invite'), await count('ops.approval_request'), await count('identity.staff_role')];
    for (const appEnv of ['production', 'staging', 'preview', '', undefined]) {
      await expect(seedStaffAccount({ ...env, appEnv }, stranger, stranger.roles, new Date(), approvers)).rejects.toThrow(/development or test/);
    }
    expect([await count('identity.staff_account'), await count('identity.staff_invite'), await count('ops.approval_request'), await count('identity.staff_role')]).toEqual(before);
    // The whole seed refuses the same way, before it touches an account.
    for (const appEnv of ['production', 'staging', undefined]) await expect(seedStaff({ ...env, appEnv }, target, key, STAFF_PERSONAS, new Date())).rejects.toThrow(/development or test/);
    expect(await count('identity.staff_account')).toBe(before[0]);
    // The demo approval needs two different admins, never one person twice.
    await expect(seedStaffAccount(env, stranger, stranger.roles, new Date(), { proposer: approvers.proposer, approver: approvers.proposer })).rejects.toThrow(/two different admins/);
    expect(await count('identity.staff_account')).toBe(before[0]);
    // Allowed in test: an invited account with a code, its roles and a two-admin demo approval.
    const made = await seedStaffAccount({ ...env, appEnv: 'test' }, stranger, stranger.roles, new Date(), approvers);
    expect(made.staffId).toMatch(/^[0-9a-f-]{36}$/);
    expect(made.code).toBeTypeOf('string');
    expect(await count('identity.staff_account')).toBe(before[0]! + 1);
    expect(await count(`identity.staff_account where id = '${made.staffId}' and status = 'invited'`)).toBe(1);
    expect(await count('ops.approval_request')).toBe(before[2]! + 1);
  }, 120_000);

  it('(a2b) a production or staging boot refuses to seed before it opens the founding window or writes a staff row', async () => {
    const fresh = await createTestDatabase();
    try {
      for (const appEnv of ['production', 'staging', 'preview', undefined]) {
        await expect(seedStaff({ db: fresh, pii: dev.pii, appEnv }, target, key, STAFF_PERSONAS, new Date())).rejects.toThrow(/development or test/);
      }
      const written = await fresh.query<{ n: string }>('select ((select count(*) from identity.staff_account) + (select count(*) from identity.staff_invite) + (select count(*) from audit.entry))::text as n');
      expect(written.rows[0]!.n).toBe('0');
    } finally {
      await fresh.close();
    }
  }, 60_000);

  it('(a2c) a seed aimed at an API that is not on this machine refuses before any write, whatever APP_ENV says', async () => {
    const fresh = await createTestDatabase();
    try {
      for (const apiUrl of ['https://api.staging.example.com', 'http://10.0.0.5:3000', 'http://localhost.example.com', 'not a url']) {
        await expect(seedStaff({ db: fresh, pii: dev.pii, appEnv: 'development' }, { ...target, apiUrl }, key, STAFF_PERSONAS, new Date())).rejects.toThrow(/on this machine|not a URL/);
        await expect(seed({ ...target, apiUrl })).rejects.toThrow(/on this machine|not a URL/);
      }
      const written = await fresh.query<{ n: string }>('select ((select count(*) from identity.staff_account) + (select count(*) from identity.staff_invite) + (select count(*) from audit.entry))::text as n');
      expect(written.rows[0]!.n).toBe('0');
      // Loopback in each spelling is fine up to the point of talking to it (the guard does not throw).
      for (const apiUrl of ['http://localhost:1', 'http://127.0.0.1:1', 'http://[::1]:1']) {
        await expect(seedStaff({ db: fresh, pii: dev.pii, appEnv: 'development' }, { ...target, apiUrl }, key, STAFF_PERSONAS, new Date())).rejects.not.toThrow(/on this machine/);
      }
    } finally {
      await fresh.close();
    }
  }, 60_000);

  it('(a2d) the seed CLI refuses a database that is not on this machine before it connects, query parameters and PGHOST included', async () => {
    const fresh = await createTestDatabase();
    try {
      const keys = { PII_DATA_KEY: randomBytes(32).toString('base64'), PII_INDEX_KEY: randomBytes(32).toString('base64'), APP_ENV: 'development' };
      let connected = 0;
      const connect = (): never => {
        connected++;
        throw new Error('connected');
      };
      const refused = [
        'postgres://u:p@db.staging.internal:5432/club',
        'postgres://u:p@10.1.2.3/club',
        'postgres://u@club.rds.amazonaws.com/club',
        'postgres://u:p@localhost/club?host=db.staging.internal',
        'postgres://u:p@localhost/club?hostaddr=10.1.2.3',
        'postgres://u:p@localhost/club?HOST=db.staging.internal',
        'postgres://u:p@localhost/club?sslmode=disable&HostAddr=10.1.2.3',
        'postgres://u:p@localhost/club?host=localhost',
      ];
      for (const DATABASE_URL of refused) expect(() => staffHandleFromEnv({ ...keys, DATABASE_URL }, connect)).toThrow(/on this machine|must not set host/);
      // No host in the URL: pg takes PGHOST or PGHOSTADDR from the environment.
      for (const url of ['postgres:///club', 'postgres://u:p@/club']) {
        for (const name of ['PGHOST', 'PGHOSTADDR']) {
          expect(() => assertLoopbackDatabase(url, 'DATABASE_URL', { [name]: 'db.staging.internal' })).toThrow(/names no host/);
        }
        expect(() => assertLoopbackDatabase(url, 'DATABASE_URL', { PGHOST: 'localhost' })).not.toThrow();
        expect(() => assertLoopbackDatabase(url, 'DATABASE_URL', {})).not.toThrow();
      }
      expect(connected).toBe(0);
      for (const url of ['postgres://u@localhost:5544/club', 'postgres://u@127.0.0.1/club?sslmode=disable', 'postgres://u@[::1]:5544/club']) {
        expect(() => staffHandleFromEnv({ ...keys, DATABASE_URL: url }, connect)).toThrow('connected');
      }
      expect(connected).toBe(3);
      expect(() => staffHandleFromEnv({ ...keys }, connect)).toThrow(/DATABASE_URL/);
      // Refusals wrote nothing: nothing connected, so the fresh database holds no staff row.
      const written = await fresh.query<{ n: string }>('select ((select count(*) from identity.staff_account) + (select count(*) from identity.staff_invite) + (select count(*) from audit.entry))::text as n');
      expect(written.rows[0]!.n).toBe('0');
    } finally {
      await fresh.close();
    }
  }, 60_000);

  it('(a2e) a rerun on a still-invited account keeps its approval and only replaces the code', async () => {
    const ids = await seedStaff(env, target, key, STAFF_PERSONAS, new Date());
    const approvers = { proposer: ids['staff-admin-1']!, approver: ids['staff-admin-2']! };
    const person = { sub: 'staff-ops-8', name: 'Omer Ops', email: 'omer.ops@example.test', roles: ['ops'] } as const;
    const first = await seedStaffAccount(env, person, person.roles, new Date(), approvers);
    const approvalsBefore = await count("ops.approval_request where kind = 'zuz_staff_change'");
    const second = await seedStaffAccount(env, person, person.roles, new Date(), approvers);
    expect(second.staffId).toBe(first.staffId);
    expect(second.code).toBeTypeOf('string');
    expect(second.code).not.toBe(first.code);
    expect(await count("ops.approval_request where kind = 'zuz_staff_change'")).toBe(approvalsBefore);
    const rows = await db.query<{ role_approval: string; invite_approval: string; revoked: boolean }>(
      `select r.approval_id as role_approval, i.approval_id as invite_approval, i.revoked_at is not null as revoked from identity.staff_role r join identity.staff_invite i on i.staff_id = r.staff_id where r.staff_id = $1 order by i.issued_at, i.id`,
      [first.staffId],
    );
    expect(rows.rows).toHaveLength(2);
    expect(rows.rows.map((r) => r.revoked)).toEqual([true, false]);
    expect(new Set(rows.rows.flatMap((r) => [r.role_approval, r.invite_approval])).size).toBe(1);
    // Without an approved approval behind it, the account is refused, not given a code.
    await db.query("update ops.approval_request set status = 'rejected' where kind = 'zuz_staff_change' and subject like $1", [`zuz_staff:${first.staffId}:%`]);
    await expect(seedStaffAccount(env, person, person.roles, new Date(), approvers)).rejects.toThrow(/without an approved demo approval/);
  }, 60_000);

  it('(a3) seedStaffAccount never makes an admin: admins arrive only through founding codes', async () => {
    const wrong = { sub: 'staff-admin-3', name: 'Ava Admin', email: 'ava.admin@example.test', roles: ['admin'] } as const;
    const ids = await seedStaff(env, target, key, STAFF_PERSONAS, new Date());
    const approvers = { proposer: ids['staff-admin-1']!, approver: ids['staff-admin-2']! };
    const before = await count('identity.staff_account');
    await expect(seedStaffAccount(env, wrong, wrong.roles, new Date(), approvers)).rejects.toThrow(/founding/);
    expect(await count('identity.staff_account')).toBe(before);
    expect(await count("identity.staff_account where created_via = 'invite' and id in (select staff_id from identity.staff_role where role = 'admin')")).toBe(0);
  }, 60_000);

  it('(b) a second run creates nothing and signs in with the same credentials', async () => {
    const first = await seedStaff(env, target, key, STAFF_PERSONAS, new Date());
    const tables = ['identity.staff_account', 'identity.staff_role', 'identity.staff_passkey', 'identity.staff_invite', 'ops.approval_request', 'ops.approval_decision', "audit.entry where action in ('zuz_staff.enrolled', 'zuz_staff.founding_issued')"];
    const before = await Promise.all(tables.map(count));
    const again = await seedStaff(env, target, key, STAFF_PERSONAS, new Date());
    expect(again).toEqual(first);
    expect(await Promise.all(tables.map(count))).toEqual(before);
    for (const p of STAFF_PERSONAS) {
      const s = await staffSignIn(target, key, p.sub);
      expect(s.staffId).toBe(first[p.sub]);
      expect(s.roles).toEqual(p.roles);
      expect((await staffPasskeyOf(p.sub)).credentialId).toBe((await staffPasskeyOf(p.sub)).credentialId);
      const stored = await db.query<{ credential_id: string }>('select credential_id from identity.staff_passkey where staff_id = $1 and revoked_at is null', [first[p.sub]]);
      expect(stored.rows.map((r) => r.credential_id)).toEqual([(await staffPasskeyOf(p.sub)).credentialId]);
    }
    expect(Object.keys(STAFF_PASSKEY_SEEDS).sort()).toEqual(STAFF_PERSONAS.map((p) => p.sub).sort());
    expect(new Set(Object.values(STAFF_PASSKEY_SEEDS)).size).toBe(STAFF_PERSONAS.length);
  }, 120_000);

  it('(b2) a persona whose account holds another passkey is refused, not silently re-enrolled', async () => {
    const ids = await seedStaff(env, target, key, STAFF_PERSONAS, new Date());
    const sam = ids['staff-support-1']!;
    await db.query("update identity.staff_passkey set credential_id = credential_id || 'x' where staff_id = $1", [sam]);
    try {
      await expect(seedStaff(env, target, key, STAFF_PERSONAS, new Date())).rejects.toThrow(/staff-support-1/);
    } finally {
      await db.query("update identity.staff_passkey set credential_id = left(credential_id, length(credential_id) - 1) where staff_id = $1", [sam]);
    }
  }, 120_000);

  it('(d) the staff token carries sub = staff id, sid of a live session GET /admin/auth/session resolves, and the account roles', async () => {
    const ids = await seedStaff(env, target, key, STAFF_PERSONAS, new Date());
    for (const p of [STAFF_PERSONAS.find((x) => x.sub === 'staff-finance-2')!, admins[0]!]) {
      const session = await staffSignIn(target, key, p.sub);
      const claims = decodeJwt(await staffToken(session, key));
      expect(claims.sub).toBe(ids[p.sub]);
      expect(claims['sid']).toBe(session.sessionId);
      expect(claims['roles']).toEqual(p.roles);
      expect(claims.iss).toBe('zuz-admin');
      expect(claims.aud).toBe('zuz-api:admin');
      expect(claims.exp! - claims.iat!).toBe(300);
      const resolved = await dev.app.services.staffAuthServices!.auth.resolveSession(session.sessionSecret, new Date());
      expect(resolved).toMatchObject({ sessionId: claims['sid'], staffId: claims.sub, roles: [...p.roles] });
      // The same through the wire, as the console would ask.
      const { SignJWT, importJWK } = await import('jose');
      const assertion = await new SignJWT({}).setProtectedHeader({ alg: 'ES256', kid: key.kid }).setIssuer('zuz-admin').setAudience('zuz-api:admin-auth').setSubject('console').setIssuedAt().setExpirationTime('30s').sign(await importJWK(key.jwk, 'ES256'));
      const res = await fetch(`${target.apiUrl}/v1/admin/auth/session`, { headers: { authorization: `Bearer ${assertion}`, 'x-staff-session': session.sessionSecret } });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ sessionId: claims['sid'], staffId: claims.sub });
    }
  }, 120_000);

  it('the admin API accepts the token the seed signs for a non-admin persona', async () => {
    const session = await staffSignIn(target, key, 'staff-finance-1');
    const token = await staffToken(session, key);
    const res = await fetch(`${target.apiUrl}/v1/admin/plans`, { headers: { authorization: `Bearer ${token}` } });
    expect(res.status).toBe(200);
  }, 60_000);
});
