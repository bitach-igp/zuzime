// T-1487 the Zuz staff management service on PGlite with the real migrations: TST-AUTH-011 (a) to (g) and (i) to (n), TST-AUTH-012 (h),
// TST-ADM-001 (o). The concurrency cases (h2) and (m) run on real Postgres inside staff-auth.pg.test.ts (the shared database's admin count is
// that file's to own). Admins are enrolled through T-1508's invite path with the staff simulator's passkey device.
import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Secret, uuidv7 } from '@zuz/domain';
import { AuthSimulator, NotifySimulator, SimPasskeyDevice, fixedClock, type AdvanceableClock } from '@zuz/ports';
import { ApprovalService } from '../approvals/service.ts';
import { AuditService } from '../audit/service.ts';
import { PostgresIdentityRepository } from '../auth/pg-repository.ts';
import { CeremonyRateLimiter } from '../auth/rate-limit.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import type { Database } from '../db.ts';
import { SYSTEM_OWNER } from '../ledger/accounts.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { StaffAuthService } from './staff-auth.ts';
import { INVITE_TTL_MS, inviteHash, newInviteCode } from './staff-invites.ts';
import { StaffRepository } from './staff-repository.ts';
import { STAFF_FLOOR_LOCK, TeamService, type StaffActor } from './team.ts';

const START = '2026-12-14T09:00:00Z';
const DAY = 86_400_000;
const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
const REFUSED = { code: 'FORBIDDEN', message: 'Not permitted' };
const FLOOR = { code: 'FORBIDDEN', message: 'At least two active admins must remain' };
const CONFLICT = { code: 'IDEMPOTENCY_CONFLICT', message: 'This change cannot be made now' };
const UNKNOWN = { code: 'NOT_FOUND', message: 'Staff member not found' };

let db: TestDatabase;
let clock: AdvanceableClock;
let repo: StaffRepository;
let auth: StaffAuthService;
let approvals: ApprovalService;
let team: TeamService;
let notify: NotifySimulator;
const emails = new Map<string, string>();

interface Staff {
  id: string;
  actor: StaffActor;
  device: SimPasskeyDevice;
  secret: string;
  email: string;
}
const actorOf = (id: string): StaffActor => ({ subject: id, partyId: id });

beforeEach(async () => {
  db = await createTestDatabase();
  clock = fixedClock(START) as AdvanceableClock;
  repo = new StaffRepository(db, pii);
  notify = new NotifySimulator();
  const limiter = new CeremonyRateLimiter({ repo: new PostgresIdentityRepository(db, pii), index: (v, c) => pii.index(v, c), limitPerMinute: 1000, bucketContext: 'identity.auth_rate_bucket.staff' });
  auth = new StaffAuthService({ repo, port: new AuthSimulator(clock), audit: new AuditService(db), clock, limiter });
  approvals = new ApprovalService(db);
  team = new TeamService({ repo, approvals, audit: new AuditService(db), clock, notify, alertTo: 'alerts@zuz.example' });
  emails.clear();
});
afterEach(async () => db.close());

/** An active staff member enrolled through the invite path: roles, one passkey, one live session. */
async function staff(roles: string[] = ['admin']): Promise<Staff> {
  const email = `t1487-${uuidv7()}@zuz.example`;
  const id = await repo.createAccount({ displayName: 'Dana Staff', email, status: 'invited', createdVia: 'invite', now: clock.now() });
  const approvalId = uuidv7();
  for (const role of roles) await repo.grantRole({ staffId: id, role, now: clock.now(), approvalId });
  const code = newInviteCode();
  await repo.createInvite({ staffId: id, kind: 'invite', approvalId, codeHash: inviteHash(code), issuedAt: clock.now(), expiresAt: new Date(clock.now().getTime() + INVITE_TTL_MS) });
  const { device, secret } = await enrolWith(code);
  emails.set(id, email);
  return { id, actor: actorOf(id), device, secret, email };
}
async function enrolWith(code: string): Promise<{ device: SimPasskeyDevice; secret: string }> {
  const device = new SimPasskeyDevice();
  const out = await auth.enrol({ code, response: await device.register((await auth.enrol({ code })).options!) });
  return { device, secret: out.sessionSecret! };
}
async function signIn(device: SimPasskeyDevice) {
  const attemptId = `attempt-${uuidv7()}`;
  const { options } = await auth.signIn({ attemptId });
  return auth.signIn({ attemptId, response: await device.authenticate(options!) });
}
const trio = async () => ({ a: await staff(), b: await staff(), c: await staff() });
const count = async (sql: string, p: unknown[] = []) => Number((await db.query<{ n: string }>(`select count(*) as n from ${sql}`, p)).rows[0]!.n);
const audits = async (action: string) => (await db.query<{ actor_id: string; subject: string; payload: Record<string, unknown> }>(`select actor_id, subject, payload from audit.entry where action = $1 order by seq`, [action])).rows;
const status = async (id: string) => (await db.query<{ status: string }>(`select status from identity.staff_account where id = $1`, [id])).rows[0]!.status;
const rolesOf = (id: string) => repo.liveRoles(id);
const roles = (id: string, to: string[]) => ({ kind: 'roles' as const, staffId: id, roles: to });
const inviteOf = (n: string, over: { email?: string; roles?: string[] } = {}) => ({ kind: 'invite' as const, displayName: n, email: over.email ?? `${n.toLowerCase()}-${uuidv7()}@zuz.example`, roles: over.roles ?? ['admin'] });

describe('TST-AUTH-011 (a) an invite is proposed, approved by a second admin, and enrols', () => {
  it('no role and no code until B approves; the answer carries the code; it enrols exactly admin', async () => {
    const { a, b } = await trio();
    const p = await team.propose(a.actor, inviteOf('Noa'));
    expect(p).toMatchObject({ status: 'awaiting_second_approval', change: 'invite' });
    expect(await status(p.staffId)).toBe('invited');
    expect(await rolesOf(p.staffId)).toEqual([]);
    expect(await count('identity.staff_invite where staff_id = $1', [p.staffId])).toBe(0);
    const out = await team.approve(p.requestId, b.actor);
    expect(out.code).toMatch(/^[0-9A-Z]{5}(-[0-9A-Z]{5}){3}-[0-9A-Z]{6}$/);
    expect(new Date(out.codeExpiresAt!).getTime() - clock.now().getTime()).toBe(INVITE_TTL_MS);
    const { secret } = await enrolWith(out.code!);
    expect((await auth.resolveSession(secret, clock.now())).roles).toEqual(['admin']);
    expect(await status(p.staffId)).toBe('active');
  });
});

describe('TST-AUTH-011 (b) (b2) (c) who may approve', () => {
  it('(b) the proposer cannot approve their own proposal; the subject cannot approve a change about themselves', async () => {
    const { a, b, c } = await trio();
    const own = await team.propose(a.actor, roles(b.id, ['admin', 'finance']));
    await expect(team.approve(own.requestId, a.actor)).rejects.toMatchObject(REFUSED);
    await expect(team.approve(own.requestId, b.actor)).rejects.toMatchObject(REFUSED);
    expect(await rolesOf(b.id)).toEqual(['admin']);
    const self = await team.propose(c.actor, roles(c.id, ['admin', 'finance']));
    await expect(team.approve(self.requestId, c.actor)).rejects.toMatchObject(REFUSED);
    await team.approve(self.requestId, a.actor);
    expect(await rolesOf(c.id)).toEqual(['admin', 'finance']);
  });

  it('(b) neither the subject nor the proposer can reject; another admin can', async () => {
    const { a, b, c } = await trio();
    const p = await team.propose(a.actor, { kind: 'remove', staffId: c.id });
    await expect(team.reject(p.requestId, c.actor)).rejects.toMatchObject(REFUSED);
    await expect(team.reject(p.requestId, a.actor)).rejects.toMatchObject(REFUSED);
    await team.reject(p.requestId, b.actor);
    expect(await status(c.id)).toBe('active');
    expect((await approvals.get(p.requestId))!.status).toBe('rejected');
  });

  it('(b2) the comparison is by staff id: a principal whose partyId is not the proposer\'s still counts as the proposer', async () => {
    const { a, b } = await trio();
    const p = await team.propose(a.actor, roles(b.id, ['admin', 'ops']));
    const preCutover = { subject: a.id, partyId: uuidv7() };
    await expect(team.approve(p.requestId, preCutover)).rejects.toMatchObject(REFUSED);
    const asSubject = { subject: b.id, partyId: uuidv7() };
    await expect(team.approve(p.requestId, asSubject)).rejects.toMatchObject(REFUSED);
    expect(await rolesOf(b.id)).toEqual(['admin']);
  });

  it('(c) a staff member without a live admin grant can neither propose nor approve, and the refusal is one body whatever is behind it', async () => {
    const { a, b } = await trio();
    const fin = await staff(['finance']);
    const open = await team.propose(a.actor, roles(b.id, ['admin', 'ops']));
    const refusals = [
      await team.propose(fin.actor, { kind: 'remove', staffId: b.id }).catch((e: unknown) => e),
      await team.propose(fin.actor, { kind: 'remove', staffId: uuidv7() }).catch((e: unknown) => e),
      await team.approve(open.requestId, fin.actor).catch((e: unknown) => e),
      await team.approve(uuidv7(), fin.actor).catch((e: unknown) => e),
      await team.reject(open.requestId, fin.actor).catch((e: unknown) => e),
    ];
    for (const e of refusals) expect(e).toMatchObject(REFUSED);
    await db.query(`update identity.staff_account set status = 'suspended' where id = $1`, [b.id]); // a live grant, but not an active account
    await expect(team.approve(open.requestId, b.actor)).rejects.toMatchObject(REFUSED);
    expect((await approvals.get(open.requestId))!.approvals).toBe(1);
  });
});

describe('TST-AUTH-011 (d) (e) (f) (g) what an approved change does', () => {
  it('(d) a roles change revokes admin and keeps finance; a live session resolves with the new roles at once', async () => {
    const { a, b } = await trio();
    const t = await staff(['admin', 'finance']);
    expect((await auth.resolveSession(t.secret, clock.now())).roles).toEqual(['admin', 'finance']);
    const p = await team.propose(a.actor, roles(t.id, ['finance']));
    await team.approve(p.requestId, b.actor);
    expect(await rolesOf(t.id)).toEqual(['finance']);
    expect((await auth.resolveSession(t.secret, clock.now())).roles).toEqual(['finance']);
    const revoked = await db.query<{ revoked_by: string }>(`select revoked_by from identity.staff_role where staff_id = $1 and role = 'admin'`, [t.id]);
    expect(revoked.rows[0]!.revoked_by).toBe(b.id);
    expect((await audits('zuz_staff.roles_changed'))[0]).toMatchObject({ subject: t.id, payload: { from: ['admin', 'finance'], to: ['finance'] } });
  });

  it('(e) removal revokes roles, passkeys and sessions and is final; the address can be invited again as a new account', async () => {
    const { a, b } = await trio();
    const t = await staff(['admin', 'ops']);
    const p = await team.propose(a.actor, { kind: 'remove', staffId: t.id });
    await team.approve(p.requestId, b.actor);
    expect(await status(t.id)).toBe('removed');
    expect(await rolesOf(t.id)).toEqual([]);
    expect(await count(`identity.staff_passkey where staff_id = $1 and revoked_reason = 'removed' and revoked_at is not null`, [t.id])).toBe(1);
    await expect(auth.resolveSession(t.secret, clock.now())).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    await expect(signIn(t.device)).rejects.toMatchObject({ code: 'UNAUTHENTICATED', message: 'Sign-in failed' });
    expect(await count(`identity.staff_session where staff_id = $1 and revoked_reason = 'removed'`, [t.id])).toBe(1);
    await expect(team.propose(a.actor, { kind: 'reinstate', staffId: t.id })).rejects.toMatchObject(UNKNOWN);
    const again = await team.propose(a.actor, inviteOf('Again', { email: emails.get(t.id)! }));
    expect(again.staffId).not.toBe(t.id);
  });

  it('(e) removing an invited account revokes its unused code', async () => {
    const { a, b } = await trio();
    const inv = await team.propose(a.actor, inviteOf('Pending'));
    const { code } = await team.approve(inv.requestId, b.actor);
    const p = await team.propose(a.actor, { kind: 'remove', staffId: inv.staffId });
    await team.approve(p.requestId, b.actor);
    await expect(enrolWith(code!)).rejects.toMatchObject({ code: 'UNAUTHENTICATED', message: 'Invite code not valid' });
  });

  it('(f) re-enrolment: the old passkey no longer signs in, every session is gone, and the 24 hour code enrols a new passkey', async () => {
    const { a, b } = await trio();
    const t = await staff(['support']);
    const p = await team.propose(a.actor, { kind: 'reenrol', staffId: t.id });
    const out = await team.approve(p.requestId, b.actor);
    expect(new Date(out.codeExpiresAt!).getTime() - clock.now().getTime()).toBe(DAY);
    await expect(signIn(t.device)).rejects.toMatchObject({ message: 'Sign-in failed' });
    await expect(auth.resolveSession(t.secret, clock.now())).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    const fresh = await enrolWith(out.code!);
    expect((await auth.resolveSession(fresh.secret, clock.now())).roles).toEqual(['support']);
    expect((await signIn(fresh.device)).session?.staffId).toBe(t.id);
    await expect(signIn(t.device)).rejects.toMatchObject({ message: 'Sign-in failed' });
  });

  it('(f) a second re-enrolment replaces the first code', async () => {
    const { a, b } = await trio();
    const t = await staff(['support']);
    const first = await team.approve((await team.propose(a.actor, { kind: 'reenrol', staffId: t.id })).requestId, b.actor);
    const second = await team.approve((await team.propose(b.actor, { kind: 'reenrol', staffId: t.id })).requestId, a.actor);
    await expect(enrolWith(first.code!)).rejects.toMatchObject({ message: 'Invite code not valid' });
    expect((await enrolWith(second.code!)).secret).toMatch(/^zss_/);
  });

  it('(g) suspension by one admin is immediate; the reinstatement needs a second admin', async () => {
    const { a, b } = await trio();
    const t = await staff(['finance']);
    await team.suspend(a.actor, t.id, 'Lost laptop');
    expect(await status(t.id)).toBe('suspended');
    await expect(auth.resolveSession(t.secret, clock.now())).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    await expect(signIn(t.device)).rejects.toMatchObject({ message: 'Sign-in failed' });
    const p = await team.propose(a.actor, { kind: 'reinstate', staffId: t.id });
    await expect(team.approve(p.requestId, a.actor)).rejects.toMatchObject(REFUSED);
    expect(await status(t.id)).toBe('suspended');
    await team.approve(p.requestId, b.actor);
    expect(await status(t.id)).toBe('active');
    await expect(auth.resolveSession(t.secret, clock.now())).rejects.toMatchObject({ code: 'UNAUTHENTICATED' }); // the old sessions stay revoked
    expect((await signIn(t.device)).session?.roles).toEqual(['finance']);
  });

  it('(g) any admin may suspend, their own account included; a non-admin may not; an unknown or removed account is not found', async () => {
    const { a, b } = await trio();
    const fin = await staff(['finance']);
    await expect(team.suspend(fin.actor, b.id, 'no')).rejects.toMatchObject(REFUSED);
    await expect(team.suspend(a.actor, uuidv7(), 'gone')).rejects.toMatchObject(UNKNOWN);
    await team.suspend(a.actor, a.id, 'Handing in my laptop');
    expect(await status(a.id)).toBe('suspended');
    await expect(team.suspend(a.actor, b.id, 'late')).rejects.toMatchObject(REFUSED); // suspended: not an active admin any more
    await expect(team.suspend(b.actor, a.id, 'again')).rejects.toMatchObject(CONFLICT);
  });
});

describe('TST-AUTH-012 (h) the two-admin floor', () => {
  it('with two active admins, removing one or dropping their admin role is refused at proposal and nothing is written', async () => {
    const a = await staff();
    const b = await staff();
    const fin = await staff(['finance']);
    await expect(team.propose(a.actor, { kind: 'remove', staffId: b.id })).rejects.toMatchObject(FLOOR);
    await expect(team.propose(a.actor, roles(b.id, ['finance']))).rejects.toMatchObject(FLOOR);
    await expect(team.propose(a.actor, roles(a.id, ['ops']))).rejects.toMatchObject(FLOOR);
    expect(await count(`ops.approval_request where kind = 'zuz_staff_change'`)).toBe(0);
    expect(await audits('zuz_staff.change_proposed')).toHaveLength(0);
    const ok = await team.propose(a.actor, { kind: 'remove', staffId: fin.id }); // a non-admin does not count against the floor
    await team.approve(ok.requestId, b.actor);
    expect(await status(fin.id)).toBe('removed');
  });

  it('(h) three removals proposed while four admins stood: the third, whose proposer has been removed meanwhile, is refused and records nothing', async () => {
    const [a, b, c, d] = [await staff(), await staff(), await staff(), await staff()] as [Staff, Staff, Staff, Staff];
    const r1 = await team.propose(a.actor, { kind: 'remove', staffId: c.id });
    const r2 = await team.propose(a.actor, { kind: 'remove', staffId: d.id });
    const r3 = await team.propose(c.actor, { kind: 'remove', staffId: b.id });
    await team.approve(r1.requestId, b.actor);
    await team.approve(r2.requestId, b.actor);
    await expect(team.approve(r3.requestId, a.actor)).rejects.toMatchObject(CONFLICT);
    expect(await status(b.id)).toBe('active');
    expect((await approvals.get(r3.requestId))!.approvals).toBe(1); // no decision was recorded
  });

  it('(h) a proposal outlives neither its proposer\'s suspension (raw SQL, no expiry pass) nor a demotion: the approval is refused', async () => {
    const { a, b, c } = await trio();
    const t = await staff(['support']);
    const p = await team.propose(a.actor, roles(t.id, ['support', 'ops']));
    await db.query(`update identity.staff_account set status = 'suspended' where id = $1`, [a.id]);
    await expect(team.approve(p.requestId, b.actor)).rejects.toMatchObject(CONFLICT);
    await db.query(`update identity.staff_account set status = 'active' where id = $1`, [a.id]);
    await db.query(`update identity.staff_role set revoked_at = now() where staff_id = $1 and role = 'admin'`, [a.id]);
    await expect(team.approve(p.requestId, c.actor)).rejects.toMatchObject(CONFLICT);
    expect(await rolesOf(t.id)).toEqual(['support']);
    expect((await approvals.get(p.requestId))!.approvals).toBe(1);
  });

  it('(h) the approval takes the floor lock after locking the request and before it counts admins, inside the decision\'s transaction', async () => {
    const { a, b } = await trio();
    const d = await staff();
    const log: string[] = [];
    const spied: Database = {
      query: (t, p) => db.query(t, p),
      transaction: (fn) => db.transaction((tx) => fn({ query: (t, p) => (log.push(t), tx.query(t, p)) })),
    };
    const spy = new TeamService({ repo: new StaffRepository(spied, pii), approvals: new ApprovalService(spied), audit: new AuditService(spied), clock });
    const p = await team.propose(a.actor, { kind: 'remove', staffId: d.id });
    log.length = 0;
    await spy.approve(p.requestId, b.actor);
    const at = (needle: string) => log.findIndex((t) => t.includes(needle));
    expect(at(STAFF_FLOOR_LOCK)).toBeGreaterThan(at('from ops.approval_request r where r.id = $1 for update'));
    expect(at(STAFF_FLOOR_LOCK)).toBeGreaterThan(-1);
    expect(at(STAFF_FLOOR_LOCK)).toBeLessThan(log.findIndex((t) => t.includes("a.status = 'active'") && t.includes('count(*)')));
  });
});

describe('TST-AUTH-011 (i) (j) (k) (l) (m) one open change, no secrets stored, expiry', () => {
  it('(i) a second open change for the same member is a conflict; after the first is decided a new change is a new request', async () => {
    const { a, b, c } = await trio();
    const first = await team.propose(a.actor, roles(c.id, ['admin', 'ops']));
    await expect(team.propose(b.actor, { kind: 'reenrol', staffId: c.id })).rejects.toMatchObject(CONFLICT);
    expect(await count(`ops.approval_request where kind = 'zuz_staff_change'`)).toBe(1);
    await team.approve(first.requestId, b.actor);
    const next = await team.propose(a.actor, roles(c.id, ['admin']));
    expect(next.requestId).not.toBe(first.requestId);
    expect(next.status).toBe('awaiting_second_approval');
    expect((await approvals.get(first.requestId))!.status).toBe('approved');
    await team.reject(next.requestId, b.actor);
    expect((await team.propose(b.actor, { kind: 'reenrol', staffId: c.id })).requestId).not.toBe(next.requestId);
  });

  it('(i) an invite for an address that already has a live account is the same conflict as an open change', async () => {
    const { a, b } = await trio();
    const open = await team.propose(a.actor, inviteOf('Open'));
    const dup = await team.propose(b.actor, inviteOf('Dup', { email: emails.get(a.id)! })).catch((e: unknown) => e);
    expect(dup).toMatchObject(CONFLICT);
    const again = await team.propose(b.actor, roles(open.staffId, ['ops'])).catch((e: unknown) => e);
    expect(again).toMatchObject(CONFLICT); // an invited account has no roles to change, and a change is open
  });

  it('(j) (k) no approval, decision or audit row, and no table, holds the e-mail address or the code; the answer carries the code once', async () => {
    const { a, b } = await trio();
    const email = 'secret-address@zuz.example';
    const p = await team.propose(a.actor, inviteOf('Noa', { email }));
    const out = await team.approve(p.requestId, b.actor);
    const code = out.code!;
    const t = await staff();
    const r = await team.propose(a.actor, { kind: 'reenrol', staffId: t.id });
    const again = await team.approve(r.requestId, b.actor);
    await team.suspend(a.actor, t.id, 'Checking the audit payloads');
    expect(JSON.stringify(await approvals.get(p.requestId))).not.toContain(code);
    const tables = await db.query<{ s: string; t: string }>(`select table_schema as s, table_name as t from information_schema.tables where table_schema in ('identity','ops','audit','notify') and table_type = 'BASE TABLE'`);
    expect(tables.rows.length).toBeGreaterThan(10);
    for (const { s, t: table } of tables.rows) {
      for (const needle of [email, code, code.replace(/-/g, ''), again.code!, again.code!.replace(/-/g, '')]) {
        const hit = await db.query(`select 1 from ${s}.${table} x where x::text ilike $1 limit 1`, [`%${needle}%`]);
        expect(hit.rowCount, `${s}.${table} holds ${needle.slice(0, 4)}`).toBe(0);
      }
    }
    expect(JSON.stringify(notify.sent)).not.toContain(email);
  });

  it('(l) a rejected invite proposal leaves the account removed, and so does an expired one', async () => {
    const { a, b, c } = await trio();
    const p = await team.propose(a.actor, inviteOf('Nope'));
    await team.reject(p.requestId, b.actor);
    expect(await status(p.staffId)).toBe('removed');
    const q = await team.propose(a.actor, inviteOf('Late'));
    clock.advance(7 * DAY + 1000);
    await team.expireDue();
    expect(await status(q.staffId)).toBe('removed');
    expect((await approvals.get(q.requestId))!.status).toBe('expired');
    await expect(team.approve(q.requestId, b.actor)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', message: 'Request expired' });
    const live = await team.propose(a.actor, roles(b.id, ['admin', 'ops']));
    clock.advance(7 * DAY + 1000);
    await expect(team.approve(live.requestId, c.actor)).rejects.toMatchObject({ message: 'Request expired' }); // swept before the decision, so the answer is the same
    expect(await rolesOf(b.id)).toEqual(['admin']);
    expect((await team.propose(a.actor, roles(b.id, ['admin', 'ops']))).requestId).not.toBe(live.requestId); // an expired change no longer blocks a new one
  });

  it('(m) the same member cannot gain two open changes (the row lock itself is proven on real Postgres)', async () => {
    const { a, b, c } = await trio();
    const [x, y] = await Promise.allSettled([team.propose(a.actor, roles(c.id, ['admin', 'ops'])), team.propose(b.actor, roles(c.id, ['admin', 'support']))]);
    expect([x.status, y.status].sort()).toEqual(['fulfilled', 'rejected']);
    expect(await count(`ops.approval_request where kind = 'zuz_staff_change' and payload->>'staffId' = $1`, [c.id])).toBe(1);
  });
});

describe('TST-AUTH-011 (n) suspension cancels the suspended person\'s open proposals', () => {
  it('A\'s zuz_staff_change, invite and flag_flip proposals are expired, B\'s stay open, and A\'s step-up token is gone', async () => {
    const { a, b, c } = await trio();
    const d = await staff();
    const mine = await team.propose(a.actor, roles(c.id, ['admin', 'ops']));
    const invite = await team.propose(a.actor, inviteOf('Gone'));
    const flag = await approvals.request({ kind: 'flag_flip', subject: 't1487:flag:a', scope: 'platform', requestedBy: { partyId: a.id, role: 'admin' }, payload: {} }, clock.now());
    const theirs = await team.propose(b.actor, roles(d.id, ['admin', 'ops']));
    const theirFlag = await approvals.request({ kind: 'flag_flip', subject: 't1487:flag:b', scope: 'platform', requestedBy: { partyId: b.id, role: 'admin' }, payload: {} }, clock.now());
    await db.query(`insert into identity.step_up_token (session_id, token_hash, expires_at) select 'staff:' || id::text, 'h', $2 from identity.staff_session where staff_id = any($1::uuid[])`, [[a.id, b.id], new Date(clock.now().getTime() + 60_000)]);
    await team.suspend(c.actor, a.id, 'Left the building');
    for (const id of [mine.requestId, invite.requestId, flag.id]) expect((await approvals.get(id))!.status, id).toBe('expired');
    for (const id of [theirs.requestId, theirFlag.id]) expect((await approvals.get(id))!.status, id).toBe('awaiting_second_approval');
    expect(await status(invite.staffId)).toBe('removed');
    expect(await count(`identity.step_up_token where session_id like 'staff:%'`)).toBe(1); // b's stays
    expect((await audits('zuz_staff.suspended'))[0]).toMatchObject({ actor_id: c.id, subject: a.id, payload: { expired: 3 } });
    await expect(team.approve(mine.requestId, b.actor)).rejects.toMatchObject({ message: 'Request expired' });
  });

  it('the suspension alert goes to STAFF_ALERT_EMAIL with ids only', async () => {
    const { a, b } = await trio();
    await team.suspend(a.actor, b.id, 'Alert check');
    expect(notify.sent).toHaveLength(1);
    expect(notify.sent[0]).toMatchObject({ channel: 'email', to: 'alerts@zuz.example', template: 'zuz_staff.suspended', data: { staffId: b.id, actorId: a.id } });
    expect(JSON.stringify(notify.sent[0]!.data)).not.toContain('@');
  });
});

describe('TST-ADM-001 (o) every step is audited once, and the chain verifies', () => {
  it('propose, approve, reject, suspend and the effects write one row each, with staff ids and no e-mail, code or name', async () => {
    const { a, b, c } = await trio();
    const inv = await team.propose(a.actor, inviteOf('Noa'));
    const out = await team.approve(inv.requestId, b.actor);
    expect(out.code).toBeDefined();
    const rolesChange = await team.propose(a.actor, roles(c.id, ['admin', 'ops']));
    await team.approve(rolesChange.requestId, b.actor);
    const gone = await staff(['ops']);
    await team.approve((await team.propose(a.actor, { kind: 'remove', staffId: gone.id })).requestId, b.actor);
    const re = await staff(['ops']);
    await team.approve((await team.propose(a.actor, { kind: 'reenrol', staffId: re.id })).requestId, b.actor);
    const sus = await staff(['ops']);
    await team.suspend(a.actor, sus.id, 'Because');
    await team.approve((await team.propose(a.actor, { kind: 'reinstate', staffId: sus.id })).requestId, b.actor);
    const rej = await team.propose(a.actor, roles(re.id, ['ops', 'support']));
    await team.reject(rej.requestId, b.actor);
    const expected: Record<string, number> = { 'zuz_staff.change_proposed': 6, 'zuz_staff.change_approved': 5, 'zuz_staff.change_rejected': 1, 'zuz_staff.invited': 1, 'zuz_staff.roles_changed': 1, 'zuz_staff.removed': 1, 'zuz_staff.reenrolment_issued': 1, 'zuz_staff.suspended': 1, 'zuz_staff.reinstated': 1 };
    for (const [action, n] of Object.entries(expected)) expect(await audits(action), action).toHaveLength(n);
    expect((await audits('zuz_staff.change_approved'))[0]).toMatchObject({ actor_id: b.id, subject: inv.staffId });
    expect((await audits('zuz_staff.change_proposed'))[0]).toMatchObject({ actor_id: a.id, subject: inv.staffId, payload: { change: 'invite', changeId: expect.any(String), requestId: inv.requestId } });
    const all = JSON.stringify((await db.query(`select payload, reason, subject, actor_id from audit.entry where action like 'zuz_staff.%'`)).rows);
    expect(all).not.toContain('@zuz.example');
    expect(all).not.toContain(out.code!);
    expect(all).not.toContain('Noa');
    expect(await new AuditService(db).verify()).toMatchObject({ ok: true });
  });

  it('a refused step writes nothing', async () => {
    const { a, b } = await trio();
    const p = await team.propose(a.actor, roles(b.id, ['admin', 'ops']));
    const before = await count('audit.entry');
    await team.approve(p.requestId, a.actor).catch(() => undefined);
    await team.propose(a.actor, roles(b.id, ['admin', 'support'])).catch(() => undefined);
    expect(await count('audit.entry')).toBe(before);
  });
});

describe('list and input checks', () => {
  it('lists every non-removed account with a masked address, live roles, passkeys and the open changes', async () => {
    const { a, b } = await trio();
    const gone = await staff(['ops']);
    await team.approve((await team.propose(a.actor, { kind: 'remove', staffId: gone.id })).requestId, b.actor);
    const open = await team.propose(a.actor, roles(b.id, ['admin', 'ops']));
    const out = await team.list();
    expect(out.members.map((m) => m.staffId)).not.toContain(gone.id);
    const row = out.members.find((m) => m.staffId === a.id)!;
    expect(row).toMatchObject({ status: 'active', roles: ['admin'], passkeys: 1, displayName: 'Dana Staff' });
    expect(row.email).toBe(`${emails.get(a.id)![0]}***@zuz.example`);
    expect(out.changes).toEqual([expect.objectContaining({ requestId: open.requestId, staffId: b.id, change: 'roles', roles: ['admin', 'ops'], proposedBy: a.id, approvals: 1 })]);
  });

  it('refuses an unknown role, an empty role set, a no-op role change and a malformed address or id', async () => {
    const { a, b } = await trio();
    await expect(team.propose(a.actor, roles(b.id, ['root']))).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await expect(team.propose(a.actor, roles(b.id, []))).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await expect(team.propose(a.actor, roles(b.id, ['admin']))).rejects.toMatchObject(CONFLICT);
    await expect(team.propose(a.actor, inviteOf('Bad', { email: 'not-an-address' }))).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await expect(team.propose(a.actor, { kind: 'remove', staffId: 'nope' })).rejects.toMatchObject(UNKNOWN);
  });
});

describe('T-1625 TST-AUTH-011 (d) to (f), TST-ADM-001 (g): an invite expired outside the team service frees its address at the next team call', () => {
  /** What ledger/0057 and 0058 do: the request goes to `expired` in SQL, with no settleCancelled, so the account stays `invited`. */
  const expireBySql = async (requestId: string) => db.query(`update ops.approval_request set status = 'expired', decided_at = $2 where id = $1 and status in ('pending','awaiting_second_approval')`, [requestId, clock.now()]);
  const removedAudits = async () => (await audits('zuz_staff.change_rejected')).filter((e) => e.payload['cause'] === 'expired');

  it('(d) the account stays invited and keeps the address; the next team list removes it and the same address can be invited again', async () => {
    const { a } = await trio();
    const email = `late-${uuidv7()}@zuz.example`;
    const p = await team.propose(a.actor, inviteOf('Late', { email }));
    await expireBySql(p.requestId);
    expect(await status(p.staffId)).toBe('invited');
    await expect(repo.findAccountByEmail(email)).resolves.toMatchObject({ id: p.staffId, status: 'invited' });
    const listed = await team.list();
    expect(listed.members.map((m) => m.staffId)).not.toContain(p.staffId);
    expect(await status(p.staffId)).toBe('removed');
    const again = await team.propose(a.actor, inviteOf('Late', { email }));
    expect(again.staffId).not.toBe(p.staffId);
    expect(await status(again.staffId)).toBe('invited');
  });

  it('(d) any team call sweeps it: a proposal for the same address is not refused after the SQL expiry', async () => {
    const { a } = await trio();
    const email = `late-${uuidv7()}@zuz.example`;
    const p = await team.propose(a.actor, inviteOf('Late', { email }));
    await expireBySql(p.requestId);
    await expect(team.propose(a.actor, inviteOf('Late', { email }))).resolves.toMatchObject({ change: 'invite' });
    expect(await status(p.staffId)).toBe('removed');
  });

  it('(e) an approved invite whose code expired unused keeps its invited account (RUN-14 case A), and so do an open invite change and a founding account', async () => {
    const { a, b } = await trio();
    const approved = await team.propose(a.actor, inviteOf('Approved'));
    await team.approve(approved.requestId, b.actor);
    const open = await team.propose(a.actor, inviteOf('Open'));
    const founding = await repo.createAccount({ displayName: 'Founder', email: `founder-${uuidv7()}@zuz.example`, status: 'invited', createdVia: 'founding', now: clock.now() });
    await db.query(
      `insert into ops.approval_request (id, kind, subject, scope, required, requested_by, status, expires_at, created_at, decided_at, payload) values ($1, 'zuz_staff_change', $2, 'platform', 2, $3, 'expired', $4, $5, $5, $6::jsonb)`,
      [uuidv7(), `zuz_staff:${founding}:${uuidv7()}`, a.id, new Date(clock.now().getTime() + DAY), clock.now(), JSON.stringify({ staffId: founding, change: 'invite', proposedBy: a.id })],
    );
    // The two guards the cases above cannot isolate (the approved invite there also has a code row): an approved request with no code row, and an expired request whose account has one.
    const insertInviteRequest = async (staffId: string, st: string) => db.query(
      `insert into ops.approval_request (id, kind, subject, scope, required, requested_by, status, expires_at, created_at, decided_at, payload) values ($1, 'zuz_staff_change', $2, 'platform', 2, $3, $4, $5, $6, $6, $7::jsonb)`,
      [uuidv7(), `zuz_staff:${staffId}:${uuidv7()}`, a.id, st, new Date(clock.now().getTime() + DAY), clock.now(), JSON.stringify({ staffId, change: 'invite', proposedBy: a.id })],
    );
    const approvedNoCode = await repo.createAccount({ displayName: 'NoCode', email: `nocode-${uuidv7()}@zuz.example`, status: 'invited', createdVia: 'invite', now: clock.now() });
    await insertInviteRequest(approvedNoCode, 'approved');
    const hasCode = await repo.createAccount({ displayName: 'HasCode', email: `hascode-${uuidv7()}@zuz.example`, status: 'invited', createdVia: 'invite', now: clock.now() });
    await insertInviteRequest(hasCode, 'expired');
    await repo.createInvite({ staffId: hasCode, kind: 'invite', approvalId: uuidv7(), codeHash: inviteHash(newInviteCode()), issuedAt: clock.now(), expiresAt: new Date(clock.now().getTime() + INVITE_TTL_MS) });
    clock.advance(INVITE_TTL_MS + 1000); // the approved code is now past its time and was never used; the open request (7 days) is not
    await team.list();
    expect(await status(approved.staffId)).toBe('invited');
    expect(await status(open.staffId)).toBe('invited');
    expect(await status(founding)).toBe('invited');
    expect(await status(approvedNoCode)).toBe('invited');
    expect(await status(hasCode)).toBe('invited');
    expect(await removedAudits()).toHaveLength(0);
  });

  it('(f) two concurrent team calls remove the account once and write one audit row', async () => {
    const { a } = await trio();
    const p = await team.propose(a.actor, inviteOf('Late'));
    await expireBySql(p.requestId);
    await Promise.all([team.list(), team.list(), team.expireDue()]);
    expect(await status(p.staffId)).toBe('removed');
    expect((await removedAudits()).filter((e) => e.subject === p.staffId)).toHaveLength(1);
    await team.list();
    expect((await removedAudits()).filter((e) => e.subject === p.staffId)).toHaveLength(1);
    // The race itself: a sweep that read the account as orphaned before another call removed it finds it no longer `invited` once locked, and writes nothing.
    const stale = vi.spyOn(StaffRepository.prototype, 'orphanedInvites').mockResolvedValue([{ staffId: p.staffId, requestId: p.requestId }]);
    try {
      await team.expireDue();
      expect(stale).toHaveBeenCalled();
    } finally {
      stale.mockRestore();
    }
    expect((await removedAudits()).filter((e) => e.subject === p.staffId)).toHaveLength(1);
  });

  it('(g) the audit row names the account, the invite request and cause expired, acted by the system; the chain verifies', async () => {
    const { a } = await trio();
    const p = await team.propose(a.actor, inviteOf('Late'));
    await expireBySql(p.requestId);
    await team.list();
    expect((await removedAudits()).filter((e) => e.subject === p.staffId)).toEqual([{ actor_id: SYSTEM_OWNER, subject: p.staffId, payload: { change: 'invite', requestId: p.requestId, cause: 'expired' } }]);
    expect(await new AuditService(db).verify()).toMatchObject({ ok: true });
  });
});

describe('T-1638 TST-AUTH-009 (a) to (c): a failing expiry sweep never fails the team read', () => {
  const failing = () => vi.spyOn(StaffRepository.prototype, 'orphanedInvites').mockRejectedValue(Object.assign(new Error('lock timeout for ada@zuz.example'), { name: 'SweepBoom' }));

  it('(a) list() resolves with the members and the open changes and writes one warn line without an address or an id', async () => {
    const { a, b } = await trio();
    const p = await team.propose(a.actor, inviteOf('Open'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const sweep = failing();
    try {
      const listed = await team.list();
      expect(sweep).toHaveBeenCalled();
      expect(listed.members.map((m) => m.staffId)).toEqual(expect.arrayContaining([a.id, b.id]));
      expect(listed.changes.map((c) => c.requestId)).toEqual([p.requestId]);
      expect(warn).toHaveBeenCalledTimes(1);
      const line = String(warn.mock.calls[0]![0]);
      expect(JSON.parse(line)).toEqual({ level: 'warn', event: 'team.expire_due_failed', error: 'SweepBoom' });
      expect(line).not.toMatch(/@|lock timeout/);
      for (const id of [a.id, b.id, p.staffId, p.requestId]) expect(line).not.toContain(id);
    } finally {
      sweep.mockRestore();
      warn.mockRestore();
    }
  });

  it('(b) propose still rejects on the same failure: the guard is list()\'s only', async () => {
    const { a } = await trio();
    const sweep = failing();
    try {
      await expect(team.propose(a.actor, inviteOf('Nope'))).rejects.toThrow('lock timeout');
    } finally {
      sweep.mockRestore();
    }
  });

  it('(c) a failing listOpenChanges still rejects list()', async () => {
    await trio();
    const read = vi.spyOn(StaffRepository.prototype, 'listOpenChanges').mockRejectedValue(new Error('read failed'));
    try {
      await expect(team.list()).rejects.toThrow('read failed');
    } finally {
      read.mockRestore();
    }
  });
});

describe('T-1649 TST-AUTH-009 (E1) (E2): expireDue locks accounts only when an orphaned invite is to be removed', () => {
  const expireBySql = async (requestId: string) => db.query(`update ops.approval_request set status = 'expired', decided_at = $2 where id = $1 and status in ('pending','awaiting_second_approval')`, [requestId, clock.now()]);
  const locks = () => vi.spyOn(StaffRepository.prototype, 'lockAccounts');

  it('(E1) with no orphaned invite expireDue makes no lockAccounts call and returns 0', async () => {
    await trio();
    const spy = locks();
    try {
      await expect(team.expireDue()).resolves.toBe(0);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('(E2) with two orphaned invites expireDue makes one lockAccounts call holding both ids, and removes both', async () => {
    const { a } = await trio();
    const p1 = await team.propose(a.actor, inviteOf('Late1'));
    const p2 = await team.propose(a.actor, inviteOf('Late2'));
    await expireBySql(p1.requestId);
    await expireBySql(p2.requestId);
    const spy = locks();
    try {
      await expect(team.expireDue()).resolves.toBe(2);
      expect(spy).toHaveBeenCalledTimes(1);
      expect([...spy.mock.calls[0]![0]].sort()).toEqual([p1.staffId, p2.staffId].sort());
    } finally {
      spy.mockRestore();
    }
    expect(await status(p1.staffId)).toBe('removed');
    expect(await status(p2.staffId)).toBe('removed');
  });
});
