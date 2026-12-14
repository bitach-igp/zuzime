// T-1505 staff identity schema on PGlite with the real migrations (TST-AUTH-009 (a) to (f), TST-ADM-001 (h) for the forward-only
// shape): every check refuses a bad value, one live role grant per (staff, role), one live account per e-mail index, a founding
// invite never carries an approval and the others always do, the three staff ceremony kinds, and the `zuz_staff_change` approval
// kind. The grants (no DELETE, nothing for club_jit) are staff-schema.pg.test.ts on real Postgres.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '@zuz/domain';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';

let db: TestDatabase;
beforeAll(async () => void (db = await createTestDatabase()));
afterAll(async () => db.close());

const T0 = '2026-12-14T09:00:00Z';
const T1 = '2026-12-14T10:00:00Z';
const bytes = (): Buffer => Buffer.from('0123456789abcdef');
const uniq = (): Buffer => Buffer.from(`idx-${uuidv7()}`);

async function account(over: { status?: string; via?: string; name?: string; index?: Buffer } = {}): Promise<string> {
  const id = uuidv7();
  await db.query(
    `insert into identity.staff_account (id, display_name, email_sealed, email_index, status, created_via, created_at, status_changed_at)
     values ($1, $2, $3, $4, $5, $6, $7, $7)`,
    [id, over.name ?? 'Dana', bytes(), over.index ?? uniq(), over.status ?? 'active', over.via ?? 'invite', T0],
  );
  return id;
}
const role = (staff: string, r = 'finance', revokedAt: string | null = null) =>
  db.query(`insert into identity.staff_role (id, staff_id, role, granted_at, approval_id, revoked_at) values ($1, $2, $3, $4, $5, $6)`, [uuidv7(), staff, r, T0, uuidv7(), revokedAt]);
const passkey = (staff: string, cols: { counter?: number; nickname?: string | null; revokedAt?: string | null; reason?: string | null } = {}) =>
  db.query(
    `insert into identity.staff_passkey (credential_id, staff_id, public_key, counter, nickname, created_at, revoked_at, revoked_reason) values ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [`cred-${uuidv7()}`, staff, bytes(), cols.counter ?? 0, cols.nickname ?? null, T0, cols.revokedAt ?? null, cols.reason ?? null],
  );
const session = (staff: string, cols: { revokedAt?: string | null; reason?: string | null } = {}) =>
  db.query(
    `insert into identity.staff_session (id, staff_id, secret_hash, created_at, last_seen_at, expires_at, revoked_at, revoked_reason) values ($1, $2, $3, $4, $4, $5, $6, $7)`,
    [uuidv7(), staff, `h-${uuidv7()}`, T0, T1, cols.revokedAt ?? null, cols.reason ?? null],
  );
const invite = (staff: string, cols: { kind?: string; approval?: string | null; code?: string; expires?: string } = {}) =>
  db.query(
    `insert into identity.staff_invite (id, staff_id, kind, code_hash, approval_id, issued_at, expires_at) values ($1, $2, $3, $4, $5, $6, $7)`,
    [uuidv7(), staff, cols.kind ?? 'invite', cols.code ?? `c-${uuidv7()}`, cols.approval === undefined ? uuidv7() : cols.approval, T0, cols.expires ?? T1],
  );
const ceremony = (kind: string) =>
  db.query(`insert into identity.passkey_ceremony (ceremony_id, kind, session_id, party_id, options, issued_at) values ($1, $2, $3, $4, '{}', $5)`, [uuidv7(), kind, `s-${uuidv7()}`, 'p', T0]);
const approvalKind = (kind: string) =>
  db.query(`insert into ops.approval_request (id, kind, subject, required, scope, requested_by, status, expires_at) values ($1, $2, $3, 2, 'platform', $4, 'pending', $5)`, [uuidv7(), kind, `subj-${uuidv7()}`, uuidv7(), T1]);

describe('T-1505 (a) every check refuses a bad value', () => {
  it('account: status, created_via, display name length', async () => {
    await expect(account({ status: 'deleted' })).rejects.toThrow();
    await expect(account({ via: 'sso' })).rejects.toThrow();
    await expect(account({ name: 'x'.repeat(121) })).rejects.toThrow();
    await expect(account({ name: '' })).rejects.toThrow();
    await expect(account({ name: 'x'.repeat(120) })).resolves.toBeTruthy();
    for (const s of ['invited', 'active', 'suspended', 'removed']) await expect(account({ status: s })).resolves.toBeTruthy();
    await expect(account({ via: 'founding' })).resolves.toBeTruthy();
  });
  it('account: failed_assertions defaults to 0 and is never negative', async () => {
    const id = await account();
    expect((await db.query<{ f: number }>(`select failed_assertions as f from identity.staff_account where id = $1`, [id])).rows[0]!.f).toBe(0);
    await expect(db.query(`update identity.staff_account set failed_assertions = -1 where id = $1`, [id])).rejects.toThrow();
  });
  it('role: an unknown role', async () => {
    const s = await account();
    await expect(role(s, 'owner')).rejects.toThrow();
    for (const r of ['admin', 'compliance', 'finance', 'ops', 'support']) await expect(role(s, r)).resolves.toBeTruthy();
  });
  it('passkey: reason values, a negative counter, the paired revocation, a 61-character nickname', async () => {
    const s = await account();
    await expect(passkey(s, { revokedAt: T1, reason: 'lost' })).rejects.toThrow();
    await expect(passkey(s, { counter: -1 })).rejects.toThrow();
    await expect(passkey(s, { revokedAt: T1 })).rejects.toThrow();
    await expect(passkey(s, { reason: 'self' })).rejects.toThrow();
    await expect(passkey(s, { nickname: 'n'.repeat(61) })).rejects.toThrow();
    for (const r of ['self', 'reenrolment', 'removed']) await expect(passkey(s, { revokedAt: T1, reason: r })).resolves.toBeTruthy();
    await expect(passkey(s, { nickname: 'n'.repeat(60) })).resolves.toBeTruthy();
  });
  it('session: reason values', async () => {
    const s = await account();
    await expect(session(s, { revokedAt: T1, reason: 'lost' })).rejects.toThrow();
    for (const r of ['sign_out', 'suspended', 'removed', 'reenrolment']) await expect(session(s, { revokedAt: T1, reason: r })).resolves.toBeTruthy();
  });
  it('invite: kind and an expiry not after the issue time', async () => {
    const s = await account();
    await expect(invite(s, { kind: 'magic' })).rejects.toThrow();
    await expect(invite(s, { expires: T0 })).rejects.toThrow();
    await expect(invite(s, { expires: '2026-12-14T08:00:00Z' })).rejects.toThrow();
    await expect(invite(s, { kind: 'reenrolment' })).resolves.toBeTruthy();
  });
  it('foreign keys: a role, passkey, session and invite need a real account', async () => {
    const ghost = uuidv7();
    await expect(role(ghost)).rejects.toThrow();
    await expect(passkey(ghost)).rejects.toThrow();
    await expect(session(ghost)).rejects.toThrow();
    await expect(invite(ghost)).rejects.toThrow();
  });
});

describe('T-1505 (b) one live grant per (staff, role)', () => {
  it('refuses a second live finance row, accepts one after the first is revoked, and other roles are free', async () => {
    const s = await account();
    await role(s, 'finance');
    await expect(role(s, 'finance')).rejects.toThrow();
    await role(s, 'ops');
    await db.query(`update identity.staff_role set revoked_at = $2, revoked_by = $3 where staff_id = $1 and role = 'finance'`, [s, T1, uuidv7()]);
    await expect(role(s, 'finance')).resolves.toBeTruthy();
    await expect(role(await account(), 'finance')).resolves.toBeTruthy();
  });
  it('a founding admin grant may carry no approval id', async () => {
    const s = await account({ via: 'founding' });
    await expect(db.query(`insert into identity.staff_role (id, staff_id, role, granted_at) values ($1, $2, 'admin', $3)`, [uuidv7(), s, T0])).resolves.toBeTruthy();
  });
});

describe('T-1505 (c) one non-removed account per e-mail index', () => {
  it('refuses two live accounts on one index; a removed one and a new one may share it', async () => {
    const index = uniq();
    await account({ index, status: 'active' });
    await expect(account({ index, status: 'invited' })).rejects.toThrow();
    await expect(account({ index, status: 'suspended' })).rejects.toThrow();
    await expect(account({ index, status: 'removed' })).resolves.toBeTruthy();
    const index2 = uniq();
    await account({ index: index2, status: 'removed' });
    await expect(account({ index: index2, status: 'invited' })).resolves.toBeTruthy();
  });
});

describe('T-1505 (d) invite approval shape and code uniqueness', () => {
  it('a founding invite with an approval, and an invite or reenrolment without one, are refused', async () => {
    const s = await account();
    await expect(invite(s, { kind: 'founding', approval: uuidv7() })).rejects.toThrow();
    await expect(invite(s, { kind: 'invite', approval: null })).rejects.toThrow();
    await expect(invite(s, { kind: 'reenrolment', approval: null })).rejects.toThrow();
    await expect(invite(s, { kind: 'founding', approval: null })).resolves.toBeTruthy();
    await expect(invite(s, { kind: 'invite' })).resolves.toBeTruthy();
  });
  it('code_hash is unique; announced_at is nullable and starts null', async () => {
    const s = await account();
    await invite(s, { code: 'same-code' });
    await expect(invite(s, { code: 'same-code' })).rejects.toThrow();
    await invite(s, { kind: 'founding', approval: null, code: 'f-1' });
    expect((await db.query<{ a: Date | null }>(`select announced_at as a from identity.staff_invite where code_hash = 'f-1'`)).rows[0]!.a).toBeNull();
  });
});

describe('T-1505 (e) ceremony kinds and the paired session revocation', () => {
  it('passkey_ceremony accepts the three staff kinds and the member ones, and refuses another', async () => {
    for (const k of ['staff_registration', 'staff_authentication', 'staff_step_up', 'registration', 'authentication', 'step_up']) await expect(ceremony(k)).resolves.toBeTruthy();
    await expect(ceremony('other')).rejects.toThrow();
  });
  it('a session revoked_at without a reason (or a reason without revoked_at) is refused', async () => {
    const s = await account();
    await expect(session(s, { revokedAt: T1 })).rejects.toThrow();
    await expect(session(s, { reason: 'sign_out' })).rejects.toThrow();
    await expect(session(s)).resolves.toBeTruthy();
  });
});

describe('T-1505 (f) the zuz_staff_change approval kind', () => {
  it('approval_request accepts zuz_staff_change and the older kinds, and still refuses an unknown one', async () => {
    await expect(approvalKind('zuz_staff_change')).resolves.toBeTruthy();
    for (const k of ['staff_grant', 'legal_publish', 'payout']) await expect(approvalKind(k)).resolves.toBeTruthy();
    await expect(approvalKind('zuz_unknown')).rejects.toThrow();
  });
});

describe('T-1505 (h) the migrations are forward-only and headed', () => {
  const dir = (schema: string): string => join(process.cwd(), '../../db/migrations', schema);
  it.each([
    ['identity', '0018_staff_identity.sql', /^-- T-1505 .*\(REQ-AUTH-009/],
    ['ledger', '0056_staff_change_approval_kind.sql', /^-- T-1505 .*\(REQ-/],
  ])('%s/%s has the lint header and no destructive statement', (schema, file, header) => {
    expect(readdirSync(dir(schema))).toContain(file);
    const sql = readFileSync(join(dir(schema), file), 'utf8');
    expect(sql).toMatch(header);
    expect(sql).not.toMatch(/^\s*(drop\s+(table|column|schema)|truncate|delete\s+from)/im);
  });
  it('no grant gives club_app a DELETE or club_jit anything on the staff tables', () => {
    const sql = readFileSync(join(dir('identity'), '0018_staff_identity.sql'), 'utf8');
    expect(sql).not.toMatch(/grant[^;]*\bdelete\b/i);
    expect(sql).not.toMatch(/grant[^;]*club_jit/i);
  });
});
