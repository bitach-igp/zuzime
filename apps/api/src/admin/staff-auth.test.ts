// T-1508 staff enrolment and sessions on PGlite with the real migrations: TST-AUTH-009 (b) to (e) and (i), TST-AUTH-010 (f) to (h),
// TST-ADM-001 (j). The passkey is the staff simulator (a full AuthPort): the service is typed to reach only its registration leg.
import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Secret, uuidv7 } from '@zuz/domain';
import { AuthSimulator, SimPasskeyDevice, fixedClock, type AdvanceableClock } from '@zuz/ports';
import { AuditService } from '../audit/service.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import type { Database } from '../db.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { StaffAuthService } from './staff-auth.ts';
import { FOUNDING_INVITE_TTL_MS, INVITE_TTL_MS, REENROLMENT_INVITE_TTL_MS, inviteHash, newInviteCode } from './staff-invites.ts';
import { StaffRepository } from './staff-repository.ts';

const START = '2026-12-14T09:00:00Z';
const MIN = 60_000;
const HOUR = 60 * MIN;
const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
const NOT_VALID = { code: 'UNAUTHENTICATED', message: 'Invite code not valid' };

let db: TestDatabase;
let clock: AdvanceableClock;
let repo: StaffRepository;
let svc: StaffAuthService;
let port: AuthSimulator;
const emails = new Map<string, string>();

beforeEach(async () => {
  db = await createTestDatabase();
  clock = fixedClock(START) as AdvanceableClock;
  repo = new StaffRepository(db, pii);
  port = new AuthSimulator(clock);
  svc = new StaffAuthService({ repo, port, audit: new AuditService(db), clock });
  emails.clear();
});
afterEach(async () => db.close());

async function account(status = 'invited', via: 'founding' | 'invite' = 'founding', roles: string[] = ['admin']): Promise<string> {
  const email = `p-${uuidv7()}@zuz.example`;
  const id = await repo.createAccount({ displayName: 'Dana Staff', email, status, createdVia: via, now: clock.now() });
  emails.set(id, email);
  for (const r of roles) await db.query(`insert into identity.staff_role (id, staff_id, role, granted_at, approval_id) values ($1, $2, $3, $4, $5)`, [uuidv7(), id, r, START, via === 'founding' && r === 'admin' ? null : uuidv7()]);
  return id;
}
async function invite(staffId: string, kind: 'founding' | 'invite' | 'reenrolment', over: { ttl?: number; issuedAt?: Date } = {}): Promise<string> {
  const code = newInviteCode();
  const issuedAt = over.issuedAt ?? clock.now();
  const ttl = over.ttl ?? (kind === 'founding' ? FOUNDING_INVITE_TTL_MS : kind === 'invite' ? INVITE_TTL_MS : REENROLMENT_INVITE_TTL_MS);
  await repo.createInvite({ staffId, kind, approvalId: uuidv7(), codeHash: inviteHash(code), issuedAt, expiresAt: new Date(issuedAt.getTime() + ttl) });
  return code;
}
async function enrol(code: string) {
  const step1 = await svc.enrol({ code });
  const response = await new SimPasskeyDevice().register(step1.options!);
  return svc.enrol({ code, response });
}
const count = async (sql: string, p: unknown[] = []) => Number((await db.query<{ n: string }>(`select count(*) as n from ${sql}`, p)).rows[0]!.n);
const audits = async (action: string) => (await db.query<{ actor_id: string; subject: string; payload: Record<string, unknown> }>(`select actor_id, subject, payload from audit.entry where action = $1 order by seq`, [action])).rows;
const activeAdmins = () => count(`identity.staff_account a where a.status = 'active' and exists (select 1 from identity.staff_role r where r.staff_id = a.id and r.role = 'admin' and r.revoked_at is null)`);

describe('T-1508 (b) a founding invite enrols', () => {
  it('one passkey, account active, invite consumed, one session, one audit row; the code works once only', async () => {
    const id = await account();
    const code = await invite(id, 'founding');
    const out = await enrol(code);
    expect(out.sessionSecret).toMatch(/^zss_[A-Za-z0-9_-]{43}$/);
    expect(out.session).toMatchObject({ staffId: id, displayName: 'Dana Staff', roles: ['admin'] });
    expect(await count(`identity.staff_passkey where staff_id = $1 and revoked_at is null`, [id])).toBe(1);
    expect((await db.query<{ status: string }>(`select status from identity.staff_account where id = $1`, [id])).rows[0]!.status).toBe('active');
    expect(await count(`identity.staff_invite where staff_id = $1 and consumed_at is not null`, [id])).toBe(1);
    expect(await count(`identity.staff_session where staff_id = $1`, [id])).toBe(1);
    expect(await audits('zuz_staff.enrolled')).toEqual([{ actor_id: id, subject: id, payload: { kind: 'founding' } }]);
    await expect(svc.enrol({ code })).rejects.toMatchObject(NOT_VALID);
  });
  it('the options name the staff id, the display name and demand a resident key and user verification', async () => {
    const id = await account();
    const { options } = await svc.enrol({ code: await invite(id, 'founding') });
    expect(options).toMatchObject({ userId: id, userName: 'Dana Staff', authenticatorSelection: { residentKey: 'required', userVerification: 'required' } });
  });
});

describe('T-1508 (c) the two-admin window', () => {
  it('a founding invite is refused, audited and changes nothing when two admins are already active', async () => {
    await account('active');
    await account('active');
    const id = await account();
    const code = await invite(id, 'founding');
    const step1 = await svc.enrol({ code });
    const response = await new SimPasskeyDevice().register(step1.options!);
    await expect(svc.enrol({ code, response })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect((await db.query<{ status: string }>(`select status from identity.staff_account where id = $1`, [id])).rows[0]!.status).toBe('invited');
    expect(await count(`identity.staff_passkey`)).toBe(0);
    expect(await count(`identity.staff_session`)).toBe(0);
    expect(await count(`identity.staff_invite where consumed_at is not null`)).toBe(0);
    expect(await audits('zuz_staff.founding_refused')).toHaveLength(1);
  });
  it('two founding enrolments racing for the second slot leave exactly two active admins and one refusal (one connection; the two-connection race is staff-auth.pg.test.ts)', async () => {
    await account('active');
    const a = await invite(await account(), 'founding');
    const b = await invite(await account(), 'founding');
    const prepared = await Promise.all([a, b].map(async (code) => ({ code, response: await new SimPasskeyDevice().register((await svc.enrol({ code })).options!) })));
    const settled = await Promise.allSettled(prepared.map((p) => svc.enrol(p)));
    expect(settled.filter((s) => s.status === 'fulfilled')).toHaveLength(1);
    // The winner closes the window and revokes the loser's code in its own transaction, so the loser's code is simply not valid.
    const loser = settled.find((s) => s.status === 'rejected') as PromiseRejectedResult;
    expect(loser.reason).toMatchObject(NOT_VALID);
    expect(await count(`identity.staff_invite where revoked_at is not null and consumed_at is null`)).toBe(1);
    expect(await audits('zuz_staff.founding_refused')).toHaveLength(0);
    expect(await activeAdmins()).toBe(2);
  });
  it('an account suspended or removed after the invite row is locked is not reactivated by enrolling', async () => {
    for (const status of ['suspended', 'removed']) {
      const id = await account();
      const code = await invite(id, 'founding');
      const step1 = await svc.enrol({ code });
      const response = await new SimPasskeyDevice().register(step1.options!);
      // PGlite has one connection, so the concurrent change lands inside the transaction, right after the statement that locks the invite
      // row (`for update of i`): findLiveInvite has already passed, so only claimAccount's status condition can refuse. The throw rolls the
      // change back with everything else; the proof is that the enrolment is refused (an unconditional update would activate the account).
      const hooked: Database = {
        query: (t, p) => db.query(t, p),
        transaction: (fn) =>
          db.transaction((tx) =>
            fn({
              query: async <R,>(t: string, p?: readonly unknown[]) => {
                const r = await tx.query<R>(t, p);
                if (t.includes('for update of i')) await tx.query(`update identity.staff_account set status = $2 where id = $1`, [id, status]);
                return r;
              },
            }),
          ),
      };
      const racing = new StaffAuthService({ repo: new StaffRepository(hooked, pii), port, audit: new AuditService(db), clock });
      await expect(racing.enrol({ code, response })).rejects.toMatchObject(NOT_VALID);
      expect((await db.query<{ status: string }>(`select status from identity.staff_account where id = $1`, [id])).rows[0]!.status).toBe('invited');
      expect(await count(`identity.staff_passkey where staff_id = $1`, [id])).toBe(0);
      expect(await count(`identity.staff_session where staff_id = $1`, [id])).toBe(0);
      expect(await count(`identity.staff_invite where staff_id = $1 and consumed_at is not null`, [id])).toBe(0);
    }
  });
  it('an ordinary invite enrolment that makes the second admin active revokes an outstanding founding code', async () => {
    await account('active');
    const foundingCode = await invite(await account(), 'founding');
    const second = await account('invited', 'invite', ['admin']);
    await enrol(await invite(second, 'invite'));
    expect(await activeAdmins()).toBe(2);
    await expect(svc.enrol({ code: foundingCode })).rejects.toMatchObject(NOT_VALID);
    expect(await audits('zuz_staff.founding_closed')).toEqual([{ actor_id: second, subject: second, payload: { revoked: 1 } }]);
  });
  it('(c2) the second admin revokes the other founding codes, and a later suspension does not bring one back', async () => {
    const [a, b, c] = [await account(), await account(), await account()] as [string, string, string];
    const [ca, cb, cc] = [await invite(a, 'founding'), await invite(b, 'founding'), await invite(c, 'founding')] as [string, string, string];
    await enrol(ca);
    expect(await count(`identity.staff_invite where revoked_at is not null`)).toBe(0);
    await enrol(cb);
    expect((await db.query<{ staff_id: string }>(`select staff_id from identity.staff_invite where revoked_at is not null`)).rows).toEqual([{ staff_id: c }]);
    expect(await audits('zuz_staff.founding_closed')).toEqual([{ actor_id: b, subject: b, payload: { revoked: 1 } }]);
    await db.query(`update identity.staff_account set status = 'suspended' where id = $1`, [a]);
    expect(await activeAdmins()).toBe(1);
    await expect(svc.enrol({ code: cc })).rejects.toMatchObject(NOT_VALID);
  });
});

describe('T-1508 (d) every dead code answers the same', () => {
  it('expired, revoked, consumed, unknown and malformed codes', async () => {
    const id = await account();
    const expired = await invite(id, 'founding', { issuedAt: new Date(Date.parse(START) - 2 * HOUR), ttl: HOUR });
    const revoked = await invite(id, 'founding');
    await db.query(`update identity.staff_invite set revoked_at = $2 where code_hash = $1`, [inviteHash(revoked), START]);
    const consumed = await invite(id, 'founding');
    await db.query(`update identity.staff_invite set consumed_at = $2 where code_hash = $1`, [inviteHash(consumed), START]);
    const bodies: unknown[] = [];
    for (const code of [expired, revoked, consumed, newInviteCode(), 'nonsense', '']) {
      const e = await svc.enrol({ code }).catch((x: unknown) => x);
      expect(e).toMatchObject(NOT_VALID);
      bodies.push({ code: (e as { code: string }).code, message: (e as Error).message, extra: { ...(e as object) } });
    }
    expect(new Set(bodies.map((b) => JSON.stringify(b))).size).toBe(1);
  });
});

describe('T-1508 (e) re-enrolment and the account-state rule', () => {
  it('a re-enrolment invite enrols a new passkey for an active account and retires the old ones', async () => {
    const id = await account('active', 'invite', ['support']);
    await db.query(`insert into identity.staff_passkey (credential_id, staff_id, public_key, counter, created_at) values ('old-cred', $1, $2, 0, $3)`, [id, Buffer.from('k'), START]);
    const old = await svc.createSession(id, clock.now());
    const out = await enrol(await invite(id, 'reenrolment'));
    expect(out.session).toMatchObject({ staffId: id, roles: ['support'] });
    expect((await db.query<{ revoked_reason: string | null }>(`select revoked_reason from identity.staff_passkey where credential_id = 'old-cred'`)).rows[0]!.revoked_reason).toBe('reenrolment');
    expect(await count(`identity.staff_passkey where staff_id = $1 and revoked_at is null`, [id])).toBe(1);
    await expect(svc.resolveSession(old.sessionSecret, clock.now())).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    expect((await audits('zuz_staff.enrolled'))[0]!.payload).toEqual({ kind: 'reenrolment' });
  });
  it('an invite code for an active account, and a re-enrolment code for an invited one, are refused', async () => {
    const active = await account('active', 'invite', ['ops']);
    await expect(svc.enrol({ code: await invite(active, 'invite') })).rejects.toMatchObject(NOT_VALID);
    const invited = await account('invited', 'invite', ['ops']);
    await expect(svc.enrol({ code: await invite(invited, 'reenrolment') })).rejects.toMatchObject(NOT_VALID);
    const fresh = await account('invited', 'invite', ['ops']);
    await expect(enrol(await invite(fresh, 'invite'))).resolves.toMatchObject({ session: { staffId: fresh } });
  });
});

describe('T-1508 (f) a session resolves with the live roles', () => {
  it('a revoked role is not in the list', async () => {
    const id = await account('active', 'invite', ['finance', 'ops']);
    const s = await svc.createSession(id, clock.now());
    expect(s.session.expiresAt).toBe(new Date(Date.parse(START) + 8 * HOUR).toISOString());
    expect(await svc.resolveSession(s.sessionSecret, clock.now())).toMatchObject({ staffId: id, displayName: 'Dana Staff', roles: ['finance', 'ops'] });
    await db.query(`update identity.staff_role set revoked_at = $2 where staff_id = $1 and role = 'ops'`, [id, START]);
    expect((await svc.resolveSession(s.sessionSecret, clock.now())).roles).toEqual(['finance']);
    await expect(svc.resolveSession('zss_unknown', clock.now())).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  });
});

describe('T-1508 (g) idle and absolute lifetime', () => {
  const at = (ms: number) => new Date(Date.parse(START) + ms);
  it('30 minutes without use, or 8 hours after creation, ends it', async () => {
    const id = await account('active', 'invite', ['ops']);
    const idle = await svc.createSession(id, at(0));
    await expect(svc.resolveSession(idle.sessionSecret, at(30 * MIN - 1))).resolves.toBeTruthy();
    const idle2 = await svc.createSession(id, at(0));
    await expect(svc.resolveSession(idle2.sessionSecret, at(30 * MIN))).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    const abs = await svc.createSession(id, at(0));
    for (let t = 25 * MIN; t < 8 * HOUR; t += 25 * MIN) await svc.resolveSession(abs.sessionSecret, at(t));
    await expect(svc.resolveSession(abs.sessionSecret, at(8 * HOUR - 1))).resolves.toBeTruthy();
    await expect(svc.resolveSession(abs.sessionSecret, at(8 * HOUR))).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  });
  it('last_seen_at moves only when it is more than 60 s old', async () => {
    const id = await account('active', 'invite', ['ops']);
    const s = await svc.createSession(id, at(0));
    const seen = async () => (await db.query<{ t: Date }>(`select last_seen_at as t from identity.staff_session where staff_id = $1`, [id])).rows[0]!.t.getTime();
    await svc.resolveSession(s.sessionSecret, at(59_000));
    expect(await seen()).toBe(at(0).getTime());
    await svc.resolveSession(s.sessionSecret, at(61_000));
    expect(await seen()).toBe(at(61_000).getTime());
  });
});

describe('T-1508 (h) revocation', () => {
  it('revokeSessions ends every live session at once; signOut ends one', async () => {
    const id = await account('active', 'invite', ['ops']);
    const [s1, s2, s3] = [await svc.createSession(id, clock.now()), await svc.createSession(id, clock.now()), await svc.createSession(id, clock.now())] as const;
    await svc.signOut(s3.session.sessionId);
    await expect(svc.resolveSession(s3.sessionSecret, clock.now())).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    await svc.revokeSessions(id, 'removed', clock.now());
    for (const s of [s1, s2]) await expect(svc.resolveSession(s.sessionSecret, clock.now())).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    expect((await audits('zuz_staff.session_revoked'))[0]).toMatchObject({ subject: id, payload: { reason: 'removed', count: 2 } });
    expect((await audits('zuz_staff.signed_out'))[0]).toMatchObject({ actor_id: id });
  });
  it('a suspended account session no longer resolves even if not revoked', async () => {
    const id = await account('active', 'invite', ['ops']);
    const s = await svc.createSession(id, clock.now());
    await db.query(`update identity.staff_account set status = 'suspended' where id = $1`, [id]);
    await expect(svc.resolveSession(s.sessionSecret, clock.now())).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  });
});

describe('T-1508 (i) and (j) nothing secret is stored or audited', () => {
  it('no column of staff_session, staff_invite or staff_account holds the secret, the code or the e-mail; audit names the staff id only', async () => {
    const id = await account();
    const code = await invite(id, 'founding');
    const out = await enrol(code);
    await svc.signOut(out.session!.sessionId);
    const plain = normalise(code);
    const rows = JSON.stringify((await db.query(`select to_jsonb(s) as r from identity.staff_session s union all select to_jsonb(i) from identity.staff_invite i union all select to_jsonb(a) from identity.staff_account a`)).rows);
    for (const secret of [out.sessionSecret!, code, plain, emails.get(id)!]) expect(rows).not.toContain(secret);
    const entries = (await db.query<{ actor_id: string; subject: string; e: string }>(`select actor_id, subject, to_jsonb(e)::text as e from audit.entry e where action like 'zuz_staff.%'`)).rows;
    expect(entries.length).toBeGreaterThanOrEqual(2);
    for (const e of entries) {
      expect(e.actor_id === id || e.subject === id).toBe(true);
      for (const secret of [out.sessionSecret!, code, plain, emails.get(id)!]) expect(e.e).not.toContain(secret);
    }
  });
});

const normalise = (code: string): string => code.split('-').join('');
