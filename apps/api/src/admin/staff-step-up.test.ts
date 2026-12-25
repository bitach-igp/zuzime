// T-1509 staff step-up on PGlite with the real migrations: TST-AUTH-006 (g) to (i), TST-ADM-001 (j). The key is `staff:` + the staff
// session id and nothing else builds it; a token is bound to that key, so another session of the same account cannot use it.
import { randomBytes, randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Secret, uuidv7 } from '@zuz/domain';
import { AuthSimulator, SimPasskeyDevice, fixedClock, type AdvanceableClock } from '@zuz/ports';
import { AuditService } from '../audit/service.ts';
import { PostgresIdentityRepository } from '../auth/pg-repository.ts';
import { CeremonyRateLimiter } from '../auth/rate-limit.ts';
import { InMemoryIdentityRepository } from '../auth/repository.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import type { Database } from '../db.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { StaffAuthService } from './staff-auth.ts';
import { INVITE_TTL_MS, inviteHash, newInviteCode } from './staff-invites.ts';
import { StaffRepository } from './staff-repository.ts';
import { StaffStepUpService, staffStepUpKey } from './staff-step-up.ts';

const START = '2026-12-14T09:00:00Z';
const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
const DENIED = { code: 'UNAUTHENTICATED', message: 'Step-up failed' };

let db: TestDatabase;
let clock: AdvanceableClock;
let repo: StaffRepository;
let auth: StaffAuthService;
let su: StaffStepUpService;
let identity: InMemoryIdentityRepository;
let port: AuthSimulator;
let limiter: CeremonyRateLimiter;

beforeEach(async () => {
  db = await createTestDatabase();
  clock = fixedClock(START) as AdvanceableClock;
  repo = new StaffRepository(db, pii);
  port = new AuthSimulator(clock);
  identity = new InMemoryIdentityRepository();
  limiter = new CeremonyRateLimiter({ repo: identity, index: (v, c) => pii.index(v, c), limitPerMinute: 1000, bucketContext: 'identity.auth_rate_bucket.staff' });
  auth = new StaffAuthService({ repo, port, audit: new AuditService(db), clock, limiter });
  su = new StaffStepUpService({ repo, identity, port, audit: new AuditService(db), clock, limiter });
});
afterEach(async () => db.close());

async function staff(): Promise<{ id: string; device: SimPasskeyDevice; email: string }> {
  const email = `p-${uuidv7()}@zuz.example`;
  const id = await repo.createAccount({ displayName: 'Dana Staff', email, status: 'invited', createdVia: 'invite', now: clock.now() });
  const code = newInviteCode();
  await repo.createInvite({ staffId: id, kind: 'invite', approvalId: uuidv7(), codeHash: inviteHash(code), issuedAt: clock.now(), expiresAt: new Date(clock.now().getTime() + INVITE_TTL_MS) });
  const device = new SimPasskeyDevice();
  await auth.enrol({ code, response: await device.register((await auth.enrol({ code })).options!) });
  return { id, device, email };
}
/** The key of a real, live session of this account. */
const keyOf = async (who: { id: string }) => staffStepUpKey(await repo.insertSession({ staffId: who.id, secretHash: randomUUID(), now: clock.now(), expiresAt: new Date(clock.now().getTime() + 3_600_000) }));
async function stepUp(who: { id: string; device: SimPasskeyDevice }, key?: string, service = su) {
  key ??= await keyOf(who);
  const { options } = await service.start({ staffId: who.id, key });
  return service.complete({ staffId: who.id, key }, await who.device.authenticate(options));
}
/** Runs `fn` right after the first statement containing `marker`, the way a concurrent writer would land there. */
function racing(marker: string, fn: () => Promise<unknown>): StaffStepUpService {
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
  return new StaffStepUpService({ repo: new StaffRepository(hooked, pii), identity, port, audit: new AuditService(db), clock, limiter });
}

describe('T-1509 (g) a fresh assertion mints a 5-minute token', () => {
  it('fresh through 5 minutes, refused at 5 minutes and one second; the token is stored as a hash under the key', async () => {
    const who = await staff();
    const key = await keyOf(who);
    const { stepUpToken, expiresAt } = await stepUp(who, key);
    const ctx = { staffId: who.id, key };
    const at = (ms: number) => new Date(clock.now().getTime() + ms);
    expect((await identity.findStepUp(key))!.tokenHash).not.toContain(stepUpToken);
    expect(expiresAt).toBe(at(300_000).toISOString());
    expect(await su.isFresh(ctx, stepUpToken, at(300_000))).toBe(true);
    expect(await su.isFresh(ctx, stepUpToken, at(301_000))).toBe(false);
    expect(await su.isFresh(ctx, 'su_wrong', at(0))).toBe(false);
    expect(await su.isFresh(ctx, undefined, at(0))).toBe(false);
  });
  it('the counter moves, the ceremony is single-use, and a suspension after the lookup refuses', async () => {
    const who = await staff();
    const key = await keyOf(who);
    const { options } = await su.start({ staffId: who.id, key });
    const response = await who.device.authenticate(options);
    await su.complete({ staffId: who.id, key }, response);
    expect(Number((await db.query<{ counter: string }>(`select counter from identity.staff_passkey where staff_id = $1`, [who.id])).rows[0]!.counter)).toBe(1);
    await expect(su.complete({ staffId: who.id, key }, response)).rejects.toMatchObject(DENIED);
    const key2 = await keyOf(who);
    const { options: o2 } = await su.start({ staffId: who.id, key: key2 });
    const r2 = await who.device.authenticate(o2);
    const late = racing('from identity.staff_passkey', () => db.query(`update identity.staff_account set status = 'suspended' where id = $1`, [who.id]));
    await expect(late.complete({ staffId: who.id, key: key2 }, r2)).rejects.toMatchObject(DENIED);
    expect(await identity.findStepUp(key2)).toBeUndefined();
  });
  it('a counter raised after the lookup makes the assertion a replay: no token', async () => {
    const who = await staff();
    const key = await keyOf(who);
    const { options } = await su.start({ staffId: who.id, key });
    const response = await who.device.authenticate(options);
    const late = racing('from identity.staff_passkey', () => db.query(`update identity.staff_passkey set counter = 9 where staff_id = $1`, [who.id]));
    await expect(late.complete({ staffId: who.id, key }, response)).rejects.toMatchObject(DENIED);
    expect(await identity.findStepUp(key)).toBeUndefined();
  });
});

describe('T-1509 (h) the token is bound to the staff session', () => {
  it('a token of one session is refused for another session of the same account; malformed keys are refused everywhere', async () => {
    const who = await staff();
    const a = await keyOf(who);
    const b = await keyOf(who);
    const { stepUpToken } = await stepUp(who, a);
    expect(await su.isFresh({ staffId: who.id, key: a }, stepUpToken, clock.now())).toBe(true);
    expect(await su.isFresh({ staffId: who.id, key: b }, stepUpToken, clock.now())).toBe(false);
    for (const key of [`staff:${await keyOf(who)}`, randomUUID(), `staff:${randomUUID()}x`, 'staff:', '']) {
      const ctx = { staffId: who.id, key };
      await expect(su.start(ctx)).rejects.toMatchObject({ code: 'UNAUTHENTICATED', message: 'Step-up key not valid' });
      await expect(su.isFresh(ctx, stepUpToken, clock.now())).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
      await expect(su.complete(ctx, await who.device.authenticate((await su.start({ staffId: who.id, key: a })).options))).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    }
  });
  it('staffStepUpKey is staff: plus the session id', () => {
    const sid = randomUUID();
    expect(staffStepUpKey(sid)).toBe(`staff:${sid}`);
  });
});

describe('T-1509 (h2) the key names a live session of the account', () => {
  it('a revoked, expired or idle session, another account\'s session and a session that does not exist are refused with the step-up error', async () => {
    const who = await staff();
    const other = await staff();
    const run = async (key: string) => {
      const { options } = await su.start({ staffId: who.id, key });
      return su.complete({ staffId: who.id, key }, await who.device.authenticate(options)).catch((e: unknown) => e);
    };
    const revoked = await keyOf(who);
    await db.query(`update identity.staff_session set revoked_at = $2, revoked_reason = 'sign_out' where id = $1`, [revoked.slice(6), START]);
    for (const key of [revoked, await keyOf(other), staffStepUpKey(randomUUID())]) {
      expect(await run(key)).toMatchObject(DENIED);
      expect(await identity.findStepUp(key)).toBeUndefined();
    }
    const expired = await keyOf(who);
    await db.query(`update identity.staff_session set expires_at = $2 where id = $1`, [expired.slice(6), START]);
    const idle = await keyOf(who);
    await db.query(`update identity.staff_session set last_seen_at = $2 where id = $1`, [idle.slice(6), new Date(Date.parse(START) - 31 * 60_000)]);
    for (const key of [expired, idle]) expect(await run(key)).toMatchObject(DENIED);
    await expect(run(await keyOf(who))).resolves.toHaveProperty('stepUpToken');
  });
});

describe('T-1509 (i) another member passkey is refused', () => {
  it("staff B's assertion on staff A's step-up mints nothing; a suspended account cannot start one", async () => {
    const a = await staff();
    const b = await staff();
    const key = await keyOf(a);
    const { options } = await su.start({ staffId: a.id, key });
    await expect(su.complete({ staffId: a.id, key }, await b.device.authenticate(options))).rejects.toMatchObject(DENIED);
    expect(await identity.findStepUp(key)).toBeUndefined();
    await db.query(`update identity.staff_account set status = 'suspended' where id = $1`, [a.id]);
    await expect(su.start({ staffId: a.id, key: await keyOf(a) })).rejects.toMatchObject(DENIED);
  });
});

describe('T-1509 (j) the step-up audit row names the staff id only', () => {
  it('no credential id, e-mail or token', async () => {
    const who = await staff();
    const { stepUpToken } = await stepUp(who);
    const rows = (await db.query<{ e: string }>(`select to_jsonb(e)::text as e from audit.entry e where action = 'zuz_staff.step_up'`)).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.e).toContain(who.id);
    for (const secret of [who.device.credentialId, who.email, stepUpToken]) expect(rows[0]!.e).not.toContain(secret);
  });
});

describe('TST-AUTH-006, TST-ADM-002 (T-2189) the step-up is written with its session check and its audit entry', () => {
  it.each(['memory', 'postgres'] as const)('%s identity store: a failed write leaves no entry and the counter as it was, and the next try works', async (kind) => {
    const who = await staff();
    const store = kind === 'memory' ? identity : new PostgresIdentityRepository(db, pii);
    const service = new StaffStepUpService({ repo, identity: store, port, audit: new AuditService(db), clock, limiter });
    let restore: () => Promise<void>;
    if (kind === 'memory') {
      const put = identity.putStepUp;
      identity.putStepUp = async () => Promise.reject(new Error('step-up store down'));
      restore = async () => void (identity.putStepUp = put);
    } else {
      await db.query(`create function identity.t2189_down() returns trigger language plpgsql as $$ begin raise exception 'step-up store down'; end $$`);
      await db.query(`create trigger t2189_down before insert on identity.step_up_token for each row execute function identity.t2189_down()`);
      restore = async () => void (await db.query(`drop trigger t2189_down on identity.step_up_token`));
    }
    const counter = async () => Number((await db.query<{ counter: string }>(`select counter from identity.staff_passkey where staff_id = $1`, [who.id])).rows[0]!.counter);
    const entries = async () => (await db.query(`select 1 from audit.entry where action = 'zuz_staff.step_up'`)).rows.length;
    const key = await keyOf(who);
    const before = await counter();
    await expect(stepUp(who, key, service)).rejects.toThrow('step-up store down');
    expect(await entries()).toBe(0);
    expect(await counter()).toBe(before);
    expect(await store.findStepUp(key)).toBeUndefined();
    await restore();
    const { stepUpToken } = await stepUp(who, key, service);
    expect(await service.isFresh({ staffId: who.id, key }, stepUpToken, clock.now())).toBe(true);
    expect(await entries()).toBe(1);
    expect(await counter()).toBeGreaterThan(before);
  });
});
