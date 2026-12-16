// T-1508 staff enrolment and sessions on PGlite with the real migrations: TST-AUTH-009 (b) to (e) and (i), TST-AUTH-010 (f) to (h),
// TST-ADM-001 (j). The passkey is the staff simulator (a full AuthPort): the service is typed to reach only its registration leg.
import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Secret, createMetrics, uuidv7, type Metrics } from '@zuz/domain';
import { AuthSimulator, NotifySimulator, SIM_OTP_CODE, SimPasskeyDevice, fixedClock, type AdvanceableClock } from '@zuz/ports';
import { AuditService } from '../audit/service.ts';
import { PostgresIdentityRepository } from '../auth/pg-repository.ts';
import { OtpService } from '../auth/otp.ts';
import { PasskeyService } from '../auth/passkeys.ts';
import { CeremonyRateLimiter } from '../auth/rate-limit.ts';
import { InMemoryIdentityRepository } from '../auth/repository.ts';
import { TokenService, generateSigningKey } from '../auth/tokens.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import type { Database } from '../db.ts';
import { makeRequest } from '../test-http.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { StaffAuthService } from './staff-auth.ts';
import { FOUNDING_INVITE_TTL_MS, INVITE_TTL_MS, REENROLMENT_INVITE_TTL_MS, inviteHash, newInviteCode } from './staff-invites.ts';
import { StaffRepository } from './staff-repository.ts';

const START = '2026-12-14T09:00:00Z';
const MIN = 60_000;
const HOUR = 60 * MIN;
const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
/** A limiter nothing reaches in these tests (the limit tests build their own). */
const openLimiter = (d: Database) => new CeremonyRateLimiter({ repo: new PostgresIdentityRepository(d, pii), index: (v, c) => pii.index(v, c), limitPerMinute: 1000, bucketContext: 'identity.auth_rate_bucket.staff' });
const NOT_VALID = { code: 'UNAUTHENTICATED', message: 'Invite code not valid' };

let db: TestDatabase;
let clock: AdvanceableClock;
let repo: StaffRepository;
let svc: StaffAuthService;
let port: AuthSimulator;
let notify: NotifySimulator;
const emails = new Map<string, string>();

beforeEach(async () => {
  db = await createTestDatabase();
  clock = fixedClock(START) as AdvanceableClock;
  repo = new StaffRepository(db, pii);
  port = new AuthSimulator(clock);
  notify = new NotifySimulator();
  svc = new StaffAuthService({ repo, port, audit: new AuditService(db), clock, limiter: openLimiter(db), notify, alertTo: 'alerts@zuz.example' });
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
      const racing = new StaffAuthService({ repo: new StaffRepository(hooked, pii), port, audit: new AuditService(db), clock, limiter: openLimiter(db) });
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

// ---- T-1509: passkey sign-in, failure alert, rate limits ----
const STAFF_ERR = { code: 'UNAUTHENTICATED', message: 'Sign-in failed' };
let attempts = 0;
const newAttempt = () => `attempt-${++attempts}-${uuidv7()}`;
async function staff(roles: string[] = ['ops']): Promise<{ id: string; device: SimPasskeyDevice }> {
  const id = await account('invited', 'invite', roles);
  const device = new SimPasskeyDevice();
  const code = await invite(id, 'invite');
  await svc.enrol({ code, response: await device.register((await svc.enrol({ code })).options!) });
  return { id, device };
}
async function signIn(device: SimPasskeyDevice, over: { svc?: StaffAuthService; attemptId?: string; req?: ReturnType<typeof from> } = {}) {
  const s = over.svc ?? svc;
  const attemptId = over.attemptId ?? newAttempt();
  const { options } = await s.signIn({ attemptId, ...(over.req ? { req: over.req } : {}) });
  return s.signIn({ attemptId, response: await device.authenticate(options!), ...(over.req ? { req: over.req } : {}) });
}
const failedCount = async (id: string) => Number((await db.query<{ n: number }>(`select failed_assertions as n from identity.staff_account where id = $1`, [id])).rows[0]!.n);
const from = (ip: string) => makeRequest({ method: 'POST', path: '/admin/auth/sign-in', headers: { 'x-forwarded-for': ip }, now: clock.now() });
/** Fails one verification for a known account: a good ceremony and a tampered signature. */
async function failOnce(device: SimPasskeyDevice) {
  const attemptId = newAttempt();
  const { options } = await svc.signIn({ attemptId });
  const bad = { ...(await device.authenticate(options!)), signature: 'AAAA' };
  return svc.signIn({ attemptId, response: bad }).catch((e: unknown) => e);
}
/** Runs `fn` right after the first statement containing `marker` (outside a transaction), the way a concurrent writer would land there. */
function after(marker: string, fn: () => Promise<unknown>): StaffAuthService {
  let done = false;
  const hooked: Database = {
    query: async <R,>(t: string, p?: readonly unknown[]) => {
      const r = await db.query<R>(t, p);
      if (!done && t.includes(marker)) {
        done = true;
        await fn();
      }
      return r;
    },
    transaction: (f) => db.transaction(f),
  };
  return new StaffAuthService({ repo: new StaffRepository(hooked, pii), port, audit: new AuditService(db), clock, limiter: openLimiter(db) });
}

describe('T-1509 (a) sign-in with a discoverable credential', () => {
  it('options have an empty allow-list and user verification; the assertion answers a session that resolves and moves the counter', async () => {
    const { id, device } = await staff();
    const { options } = await svc.signIn({ attemptId: 'attempt-options' });
    expect(options).toMatchObject({ allowCredentials: [], userVerification: 'required' });
    const out = await signIn(device);
    expect(out.session).toMatchObject({ staffId: id, roles: ['ops'] });
    expect(await svc.resolveSession(out.sessionSecret!, clock.now())).toMatchObject({ staffId: id });
    const row = (await db.query<{ counter: string; last_used_at: Date | null }>(`select counter, last_used_at from identity.staff_passkey where staff_id = $1`, [id])).rows[0]!;
    expect(Number(row.counter)).toBe(1);
    expect(row.last_used_at).not.toBeNull();
    expect(await audits('zuz_staff.signed_in')).toHaveLength(1);
  });
  it('an attempt id outside 8 to 128 characters is a 422', async () => {
    await expect(svc.signIn({ attemptId: 'short' })).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await expect(svc.signIn({ attemptId: 'x'.repeat(129) })).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  });
});

describe('T-1509 (b) every refusal is the same body', () => {
  it('unknown credential, revoked passkey, suspended and removed accounts', async () => {
    const stranger = new SimPasskeyDevice();
    await stranger.register(await port.registrationOptions({ id: 'u', name: 'n' }));
    const revoked = await staff();
    await db.query(`update identity.staff_passkey set revoked_at = $2, revoked_reason = 'self' where staff_id = $1`, [revoked.id, START]);
    const suspended = await staff();
    await db.query(`update identity.staff_account set status = 'suspended' where id = $1`, [suspended.id]);
    const removed = await staff();
    await db.query(`update identity.staff_account set status = 'removed' where id = $1`, [removed.id]);
    const sessions = await count(`identity.staff_session`);
    const bodies = new Set<string>();
    for (const d of [stranger, revoked.device, suspended.device, removed.device]) {
      const e = await signIn(d).catch((x: unknown) => x);
      expect(e).toMatchObject(STAFF_ERR);
      bodies.add(JSON.stringify({ code: (e as { code: string }).code, message: (e as Error).message, extra: { ...(e as object) } }));
    }
    expect(bodies.size).toBe(1);
    expect(await count(`identity.staff_session`)).toBe(sessions);
  });
});

describe('T-1509 (c) replay and ceremony life', () => {
  it('a replayed counter is refused; a ceremony is single-use and dies after 60 s', async () => {
    const { device } = await staff();
    await signIn(device);
    device.cloneCounterTo(0);
    await expect(signIn(device)).rejects.toMatchObject(STAFF_ERR);
    const attemptId = newAttempt();
    const { options } = await svc.signIn({ attemptId });
    const response = await device.authenticate(options!);
    await svc.signIn({ attemptId, response });
    await expect(svc.signIn({ attemptId, response })).rejects.toMatchObject(STAFF_ERR);
    const late = newAttempt();
    const o2 = (await svc.signIn({ attemptId: late })).options!;
    const r2 = await device.authenticate(o2);
    clock.advance(61_000);
    await expect(svc.signIn({ attemptId: late, response: r2 })).rejects.toMatchObject(STAFF_ERR);
  });
  it('a suspension landing after the passkey lookup still refuses, and creates no session', async () => {
    const { id, device } = await staff();
    const racing = after('from identity.staff_passkey', () => db.query(`update identity.staff_account set status = 'suspended' where id = $1`, [id]));
    await expect(signIn(device, { svc: racing })).rejects.toMatchObject(STAFF_ERR);
    expect(await count(`identity.staff_session where staff_id = $1`, [id])).toBe(1); // the enrolment's own
  });
  it('a counter raised by another assertion after the lookup makes this one a replay: no session, no counter write', async () => {
    const { id, device } = await staff();
    const racing = after('from identity.staff_passkey', () => db.query(`update identity.staff_passkey set counter = 5 where staff_id = $1`, [id]));
    await expect(signIn(device, { svc: racing })).rejects.toMatchObject(STAFF_ERR);
    expect(await count(`identity.staff_session where staff_id = $1`, [id])).toBe(1);
    expect(Number((await db.query<{ counter: string }>(`select counter from identity.staff_passkey where staff_id = $1`, [id])).rows[0]!.counter)).toBe(5);
  });
});

describe('T-1509 (d) repeated failures alert once and never lock out', () => {
  it('five in a row write one audit row and send one alert without an address; a success resets; the sixth locks nothing', async () => {
    const { id, device } = await staff();
    for (let i = 0; i < 4; i++) expect(await failOnce(device)).toMatchObject(STAFF_ERR);
    expect(await failedCount(id)).toBe(4);
    await signIn(device);
    expect(await failedCount(id)).toBe(0);
    for (let i = 0; i < 4; i++) await failOnce(device);
    expect(await audits('zuz_staff.sign_in_failures')).toHaveLength(0);
    expect(notify.sent).toHaveLength(0);
    await failOnce(device);
    await failOnce(device);
    expect(await audits('zuz_staff.sign_in_failures')).toEqual([{ actor_id: id, subject: id, payload: { failures: 5 } }]);
    expect(notify.sent).toHaveLength(1);
    expect(notify.sent[0]).toMatchObject({ channel: 'email', to: 'alerts@zuz.example', data: { staffId: id, displayName: 'Dana Staff' } });
    expect(JSON.stringify(notify.sent[0]!.data)).not.toContain('@');
    expect(JSON.stringify(notify.sent[0]!.data)).not.toContain(emails.get(id)!);
    await expect(signIn(device)).resolves.toMatchObject({ session: { staffId: id } });
  });
  it('with no alert address the audit row stands alone', async () => {
    const { id, device } = await staff();
    const quiet = new StaffAuthService({ repo, port, audit: new AuditService(db), clock, limiter: openLimiter(db) });
    for (let i = 0; i < 5; i++) {
      const attemptId = newAttempt();
      const { options } = await quiet.signIn({ attemptId });
      await quiet.signIn({ attemptId, response: { ...(await device.authenticate(options!)), signature: 'AAAA' } }).catch(() => undefined);
    }
    expect(await audits('zuz_staff.sign_in_failures')).toHaveLength(1);
    expect(await failedCount(id)).toBe(5);
    expect(notify.sent).toHaveLength(0);
  });
});

describe('T-1627 (c) the fifth failure puts zuz_staff.sign_in_failures', () => {
  const withMetrics = (metrics: Metrics, over: { mail?: boolean } = {}) =>
    new StaffAuthService({ repo, port, audit: new AuditService(db), clock, limiter: openLimiter(db), metrics, ...(over.mail === false ? {} : { notify, alertTo: 'alerts@zuz.example' }) });
  const failVia = async (s: StaffAuthService, device: SimPasskeyDevice) => {
    const attemptId = newAttempt();
    const { options } = await s.signIn({ attemptId });
    return s.signIn({ attemptId, response: { ...(await device.authenticate(options!)), signature: 'AAAA' } }).catch((e: unknown) => e);
  };
  const emitted = (lines: string[]) => lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => 'zuz_staff.sign_in_failures' in l);

  it('exactly the fifth failure puts 1, with no dimension: the fourth and the sixth do not', async () => {
    const { id, device } = await staff();
    const lines: string[] = [];
    const s = withMetrics(createMetrics({ write: (l) => lines.push(l) }));
    for (let i = 0; i < 4; i++) await failVia(s, device);
    expect(emitted(lines)).toHaveLength(0);
    expect(await failVia(s, device)).toMatchObject(STAFF_ERR);
    expect(emitted(lines)).toHaveLength(1);
    expect(emitted(lines)[0]).toMatchObject({ 'zuz_staff.sign_in_failures': 1 });
    expect(lines.join('')).not.toContain(id);
    expect(JSON.parse(lines[0]!)._aws.CloudWatchMetrics[0].Dimensions).toEqual([[]]);
    await failVia(s, device);
    expect(emitted(lines)).toHaveLength(1);
    expect(await audits('zuz_staff.sign_in_failures')).toHaveLength(1);
  });
  it('it counts whether or not the mail can go, and a success in between restarts the count', async () => {
    const { device } = await staff();
    const lines: string[] = [];
    const quiet = withMetrics(createMetrics({ write: (l) => lines.push(l) }), { mail: false });
    for (let i = 0; i < 4; i++) await failVia(quiet, device);
    await signIn(device, { svc: quiet });
    for (let i = 0; i < 4; i++) await failVia(quiet, device);
    expect(emitted(lines)).toHaveLength(0);
    await failVia(quiet, device);
    expect(emitted(lines)).toHaveLength(1);
    expect(notify.sent).toHaveLength(0);
  });
  it('a sink that throws changes neither the answer, the audit row nor the mail', async () => {
    const { id, device } = await staff();
    const boom = { put: () => { throw new Error('sink down'); } } as unknown as Metrics;
    const s = withMetrics(boom);
    for (let i = 0; i < 4; i++) await failVia(s, device);
    expect(await failVia(s, device)).toMatchObject(STAFF_ERR);
    expect(await audits('zuz_staff.sign_in_failures')).toEqual([{ actor_id: id, subject: id, payload: { failures: 5 } }]);
    expect(notify.sent).toHaveLength(1);
  });
});

describe('T-1509 (e) member and staff ceremonies never mix', () => {
  it('a member passkey does not sign in as staff, and the member service cannot take a staff ceremony', async () => {
    const mrepo = new InMemoryIdentityRepository();
    const otp = new OtpService(port, mrepo, clock);
    const tokens = new TokenService(mrepo, await generateSigningKey(), { issuer: 'https://api.zuz.example', audience: 'https://api.zuz.example', clock });
    const passkeys = new PasskeyService(port, mrepo, tokens, clock, otp);
    const { otpId } = await otp.start({ phone: '+972501234567', locale: 'en' });
    const v = await otp.verify({ otpId, code: SIM_OTP_CODE, purpose: 'register' });
    const member = new SimPasskeyDevice();
    const reg = { otpSessionToken: v.otpSessionToken!, deviceId: 'phone-1', deviceName: 'p' };
    await passkeys.register({ ...reg, response: await member.register((await passkeys.register(reg)).options!) });
    await expect(signIn(member)).rejects.toMatchObject(STAFF_ERR);
    const staffMember = await staff();
    const attemptId = newAttempt();
    const { options } = await svc.signIn({ attemptId });
    await expect(passkeys.authenticate({ deviceId: attemptId, response: await staffMember.device.authenticate(options!) })).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  });
});

const limitedFor = () => {
  const identity = new PostgresIdentityRepository(db, pii);
  const index = (v: string, c: string) => pii.index(v, c);
  const limiter = new CeremonyRateLimiter({ repo: identity, index, limitPerMinute: 10, bucketContext: 'identity.auth_rate_bucket.staff' });
  return { member: new CeremonyRateLimiter({ repo: identity, index, limitPerMinute: 10 }), svc: new StaffAuthService({ repo, port, audit: new AuditService(db), clock, limiter }) };
};
describe('T-1509 (f) rate limits', () => {
  const limited = limitedFor;
  it('the 11th ceremony call from one address in a minute is 429; member calls from that address do not count', async () => {
    const { member, svc: limitedSvc } = limited();
    for (let i = 0; i < 10; i++) await member.check(from('203.0.113.7'));
    for (let i = 0; i < 10; i++) await limitedSvc.signIn({ attemptId: newAttempt(), req: from('203.0.113.7') });
    await expect(limitedSvc.signIn({ attemptId: newAttempt(), req: from('203.0.113.7') })).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    await limitedSvc.signIn({ attemptId: newAttempt(), req: from('198.51.100.9') });
    await limitedSvc.signIn({ attemptId: newAttempt() }); // no address: not counted
  });
  it('five failed invite codes make the sixth call 429 even with a valid code; a valid code spends nothing', async () => {
    const { svc: limitedSvc } = limited();
    const good = await invite(await account(), 'founding');
    const req = from('203.0.113.7');
    for (let i = 0; i < 4; i++) await expect(limitedSvc.enrol({ code: newInviteCode(), req })).rejects.toMatchObject(NOT_VALID);
    await expect(limitedSvc.enrol({ code: good, req })).resolves.toHaveProperty('options');
    await expect(limitedSvc.enrol({ code: 'nonsense', req })).rejects.toMatchObject(NOT_VALID);
    const e = await limitedSvc.enrol({ code: good, req }).catch((x: unknown) => x);
    expect(e).toMatchObject({ code: 'RATE_LIMITED', message: 'Too many invite code attempts; try again in a minute' });
    await expect(limitedSvc.enrol({ code: good, req: from('198.51.100.9') })).resolves.toHaveProperty('options');
  });
});

describe('T-1509 (f2) a miss at the enrolment verify step counts', () => {
  it('five verify calls with no ceremony from one address make the next call 429; without an address nothing counts', async () => {
    const { svc: limitedSvc } = limitedFor();
    const req = from('203.0.113.8');
    const response = await new SimPasskeyDevice().register(await port.registrationOptions({ id: 'u', name: 'n' }));
    for (let i = 0; i < 5; i++) await expect(limitedSvc.enrol({ code: newInviteCode(), response, req })).rejects.toMatchObject(NOT_VALID);
    await expect(limitedSvc.enrol({ code: newInviteCode(), response, req })).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    for (let i = 0; i < 7; i++) await expect(limitedSvc.enrol({ code: newInviteCode(), response })).rejects.toMatchObject(NOT_VALID);
  });
  it('over budget, a verify call with a valid pending ceremony is 429 and leaves the ceremony unconsumed', async () => {
    const { svc: limitedSvc } = limitedFor();
    const code = await invite(await account(), 'founding');
    const { options } = await limitedSvc.enrol({ code }); // no address: nothing counted
    const response = await new SimPasskeyDevice().register(options!);
    const req = from('203.0.113.9');
    const junk = await new SimPasskeyDevice().register(await port.registrationOptions({ id: 'u', name: 'n' }));
    for (let i = 0; i < 5; i++) await expect(limitedSvc.enrol({ code: newInviteCode(), response: junk, req })).rejects.toMatchObject(NOT_VALID);
    await expect(limitedSvc.enrol({ code, response, req })).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    expect(await count(`identity.passkey_ceremony where kind = 'staff_registration' and consumed_at is null`)).toBe(1);
    await expect(limitedSvc.enrol({ code, response, req: from('198.51.100.9') })).resolves.toHaveProperty('session'); // a real enrolment spends 1
  });
});

describe('T-1509 (j) the sign-in audit row names the staff id only', () => {
  it('no credential id, address or e-mail', async () => {
    const { id, device } = await staff();
    const limiter = new CeremonyRateLimiter({ repo: new PostgresIdentityRepository(db, pii), index: (v, c) => pii.index(v, c), limitPerMinute: 10, bucketContext: 'identity.auth_rate_bucket.staff' });
    const limitedSvc = new StaffAuthService({ repo, port, audit: new AuditService(db), clock, limiter });
    await signIn(device, { svc: limitedSvc, req: from('203.0.113.77') });
    const rows = (await db.query<{ e: string }>(`select to_jsonb(e)::text as e from audit.entry e where action = 'zuz_staff.signed_in'`)).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.e).toContain(id);
    for (const secret of [device.credentialId, '203.0.113.77', emails.get(id)!]) expect(rows[0]!.e).not.toContain(secret);
  });
});
