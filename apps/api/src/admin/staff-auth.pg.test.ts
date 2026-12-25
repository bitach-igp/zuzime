// T-1508 (added on review) TST-AUTH-009 (c) on real Postgres 16: two founding enrolments for the second admin slot on two connections as
// `club_app`, with the overlap forced: side A holds its transaction right after taking the founding lock, side B is seen blocked on that
// advisory lock (T-1433 `waitForLockWait`), then A is released. Without the lock B would not wait and the test fails. Runs only when
// TEST_PG_URL (owner) and TEST_PG_URL_APP (club_app) name a migrated Postgres, like phase1-races.pg.test.ts; it skips everywhere else.
// Shared-database constraint: this file revokes every live admin grant in identity.staff_role and then asserts global admin counts of
// exactly 1 and 2. All *.pg.test.ts files run at once on one database, so no other pg test may create staff admins or enrol staff in
// the same database; later staff cards (T-1509, T-1486) use their own database or schema, or fold their race into this file.
// T-1487 folds its two races into this file for that reason (TeamService, T-1487 (h2) and (m)): the describe below runs after the founding one in
// the same worker, starts by revoking every live admin grant, builds its own admins, and revokes every live admin grant again when it ends, so it
// leaves no active admin for anyone else. The non-admin staff it makes carry the `support` role, which no count here reads.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Secret, uuidv7 } from '@zuz/domain';
import { AuthSimulator, SimPasskeyDevice, fixedClock } from '@zuz/ports';
import { ApprovalService } from '../approvals/service.ts';
import { AuditService } from '../audit/service.ts';
import { PostgresIdentityRepository } from '../auth/pg-repository.ts';
import { CeremonyRateLimiter } from '../auth/rate-limit.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import type { Database, SqlClient } from '../db.ts';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import { roundNames, tagTransaction, waitForLockWait } from '../test-pg-wait.ts';
import { StaffAuthService } from './staff-auth.ts';
import { FOUNDING_INVITE_TTL_MS, inviteHash, newInviteCode } from './staff-invites.ts';
import { StaffRepository } from './staff-repository.ts';
import { StaffStepUpService, staffStepUpKey } from './staff-step-up.ts';
import { STAFF_FLOOR_LOCK, TeamService, type StaffActor } from './team.ts';

const url = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = url && appUrl ? describe : describe.skip;
const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
/** The founding lock's statement carries this literal (`lockFounding`). */
const FOUNDING_LOCK = '0x5a555a';

/**
 * The pool, each transaction tagged with the side's name and, after the statement containing the marker, held until `gate` opens. With `bind`, the statement's
 * parameters must also name it: the account-lock text `from identity.staff_account where id = any` is also sent by `expireDue` (T-1625) with the ids of the orphaned
 * invites, none when there are none, and holding there would hold side A before it has locked anything (B then never waits). `bind` is the subject's id.
 */
const side = (base: Database, name: string, marker: string, held: () => void, gate: Promise<void>, bind?: string): Database => ({
  query: (t, p) => base.query(t, p),
  transaction: (fn) =>
    base.transaction(async (raw) => {
      await tagTransaction(raw, name);
      const tx: SqlClient = {
        query: async (t, p) => {
          const r = await raw.query(t, p);
          if (t.includes(marker) && (bind === undefined || JSON.stringify(p ?? []).includes(bind))) {
            held();
            await gate;
          }
          return r as never;
        },
      };
      return fn(tx);
    }),
});

run('T-1508 the founding window on two real connections', () => {
  let owner: PgDatabase;
  let app: PgDatabase;
  beforeAll(() => void ((owner = createPgDatabase(url!, { max: 2 })), (app = createPgDatabase(appUrl!, { max: 6 }))));
  afterAll(async () => {
    await app.close();
    await owner.close();
  });

  const activeAdmins = async (): Promise<number> =>
    Number((await owner.query<{ n: string }>(`select count(*) as n from identity.staff_account a where a.status = 'active' and exists (select 1 from identity.staff_role r where r.staff_id = a.id and r.role = 'admin' and r.revoked_at is null)`)).rows[0]!.n);

  it('one admin active, two founding codes enrolling at once: the second slot goes to the lock holder, the other is refused as not valid', async () => {
    // Independent of earlier runs: no leftover live admin grant counts toward the window.
    await owner.query(`update identity.staff_role set revoked_at = now() where role = 'admin' and revoked_at is null`);
    const clock = fixedClock(new Date().toISOString());
    const port = new AuthSimulator(clock);
    const names = roundNames('t1508', 'a', 'b');
    let held!: () => void;
    const heldP = new Promise<void>((r) => (held = r));
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const mkSvc = (db: Database) => new StaffAuthService({ repo: new StaffRepository(db, pii), port, audit: new AuditService(db), clock, limiter: new CeremonyRateLimiter({ repo: new PostgresIdentityRepository(db, pii), index: (v, c) => pii.index(v, c), limitPerMinute: 1000, bucketContext: 'identity.auth_rate_bucket.staff' }) });
    const plain = new StaffRepository(app, pii);
    const svcA = mkSvc(side(app, names.a, FOUNDING_LOCK, held, gate));
    const svcB = mkSvc(side(app, names.b, '\u0000never', () => undefined, Promise.resolve()));
    const mk = async (status: string): Promise<string> => {
      const id = await plain.createAccount({ displayName: 'Race Staff', email: `race-${uuidv7()}@zuz.example`, status, createdVia: 'founding', now: clock.now() });
      await app.query(`insert into identity.staff_role (id, staff_id, role, granted_at) values ($1, $2, 'admin', $3)`, [uuidv7(), id, clock.now()]);
      return id;
    };
    await mk('active');
    expect(await activeAdmins()).toBe(1);
    const accounts = [await mk('invited'), await mk('invited')] as const;
    const codes = [newInviteCode(), newInviteCode()] as const;
    for (const i of [0, 1] as const) await plain.createInvite({ staffId: accounts[i], kind: 'founding', codeHash: inviteHash(codes[i]), issuedAt: clock.now(), expiresAt: new Date(clock.now().getTime() + FOUNDING_INVITE_TTL_MS) });
    const prepared = await Promise.all(codes.map(async (code) => ({ code, response: await new SimPasskeyDevice().register((await svcA.enrol({ code })).options!) })));

    let a: PromiseSettledResult<unknown>, b: PromiseSettledResult<unknown>;
    try {
      const pa = svcA.enrol(prepared[0]!).then((v) => ({ status: 'fulfilled' as const, value: v }), (e: unknown) => ({ status: 'rejected' as const, reason: e }));
      await Promise.race([heldP, pa]);
      const pb = svcB.enrol(prepared[1]!).then((v) => ({ status: 'fulfilled' as const, value: v }), (e: unknown) => ({ status: 'rejected' as const, reason: e }));
      await waitForLockWait(owner, { like: `%${FOUNDING_LOCK}%`, waiter: names.b, holder: names.a, event: 'advisory' });
      open();
      [a, b] = await Promise.all([pa, pb]);
    } finally {
      open();
    }
    expect(a.status).toBe('fulfilled');
    expect(b).toMatchObject({ status: 'rejected', reason: { code: 'UNAUTHENTICATED', message: 'Invite code not valid' } });
    expect(await activeAdmins()).toBe(2);
    const loser = (await owner.query<{ revoked_at: Date | null; consumed_at: Date | null }>(`select revoked_at, consumed_at from identity.staff_invite where staff_id = $1`, [accounts[1]])).rows[0]!;
    expect(loser.revoked_at).not.toBeNull();
    expect(loser.consumed_at).toBeNull();
    const refused = await owner.query(`select 1 from audit.entry where action = 'zuz_staff.founding_refused' and subject = any($1::text[])`, [[accounts[0], accounts[1]]]);
    expect(refused.rowCount).toBe(0);
  });
});

run('T-1487 team changes on two real connections', () => {
  let owner: PgDatabase;
  let app: PgDatabase;
  beforeAll(() => void ((owner = createPgDatabase(url!, { max: 2 })), (app = createPgDatabase(appUrl!, { max: 8 }))));
  afterAll(async () => {
    await owner.query(`update identity.staff_role set revoked_at = now() where role = 'admin' and revoked_at is null`);
    await app.close();
    await owner.close();
  });

  const clock = fixedClock(new Date().toISOString());
  const mkTeam = (db: Database): TeamService => new TeamService({ repo: new StaffRepository(db, pii), approvals: new ApprovalService(db), audit: new AuditService(db), clock });
  const mk = async (roles: string[]): Promise<{ id: string; actor: StaffActor }> => {
    const repo = new StaffRepository(app, pii);
    const id = await repo.createAccount({ displayName: 'Team Race', email: `team-${uuidv7()}@zuz.example`, status: 'active', createdVia: 'invite', now: clock.now() });
    for (const role of roles) await repo.grantRole({ staffId: id, role, now: clock.now(), approvalId: uuidv7() });
    return { id, actor: { subject: id, partyId: id } };
  };
  const settle = <T>(p: Promise<T>) => p.then((value) => ({ status: 'fulfilled' as const, value }), (reason: unknown) => ({ status: 'rejected' as const, reason }));
  const noAdmins = () => owner.query(`update identity.staff_role set revoked_at = now() where role = 'admin' and revoked_at is null`);

  /** Two approvals on two connections; the first holds after the floor lock until the second is seen waiting on it. */
  const raceApprovals = async (first: (t: TeamService) => Promise<unknown>, second: (t: TeamService) => Promise<unknown>) => {
    const names = roundNames('t1487f', 'a', 'b');
    let held!: () => void;
    const heldP = new Promise<void>((r) => (held = r));
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const sideA = mkTeam(side(app, names.a, STAFF_FLOOR_LOCK, held, gate));
    const sideB = mkTeam(side(app, names.b, '\u0000never', () => undefined, Promise.resolve()));
    try {
      const pa = settle(first(sideA));
      await Promise.race([heldP, pa]);
      const pb = settle(second(sideB));
      await waitForLockWait(owner, { like: `%${STAFF_FLOOR_LOCK.replace('select ', '')}%`, waiter: names.b, holder: names.a, event: 'advisory' });
      open();
      return await Promise.all([pa, pb]);
    } finally {
      open();
      await noAdmins();
    }
  };

  it('(h2) the card\'s case: A proposes removing B and C, C and B approve at once: exactly one succeeds, the loser is refused', async () => {
    await noAdmins();
    const [a, b, c] = [await mk(['admin']), await mk(['admin']), await mk(['admin'])] as const;
    const plain = mkTeam(app);
    const rb = await plain.propose(a.actor, { kind: 'remove', staffId: b.id });
    const rc = await plain.propose(a.actor, { kind: 'remove', staffId: c.id });
    const [x, y] = await raceApprovals((t) => t.approve(rb.requestId, c.actor), (t) => t.approve(rc.requestId, b.actor));
    expect([x.status, y.status]).toEqual(['fulfilled', 'rejected']);
    expect(y).toMatchObject({ reason: { code: 'FORBIDDEN' } });
    const left = await owner.query<{ id: string; status: string }>(`select id, status from identity.staff_account where id = any($1::uuid[]) and status = 'active'`, [[a.id, b.id, c.id]]);
    expect(left.rows).toHaveLength(2);
  }, 30_000);

  it('(h2) one approver on two connections approves two removals proposed by the two subjects: exactly one succeeds', async () => {
    await noAdmins();
    const [p, q, s] = [await mk(['admin']), await mk(['admin']), await mk(['admin'])] as const;
    const plain = mkTeam(app);
    const r1 = await plain.propose(s.actor, { kind: 'remove', staffId: p.id }); // each alone leaves two admins
    const r2 = await plain.propose(p.actor, { kind: 'remove', staffId: s.id });
    const [a, b] = await raceApprovals((t) => t.approve(r1.requestId, q.actor), (t) => t.approve(r2.requestId, q.actor));
    expect(a.status).toBe('fulfilled');
    expect(b).toMatchObject({ status: 'rejected', reason: { code: 'IDEMPOTENCY_CONFLICT' } }); // its proposer P was removed by the winner
    const states = await owner.query<{ id: string; status: string }>(`select id, status from identity.staff_account where id = any($1::uuid[])`, [[p.id, q.id, s.id]]);
    expect(Object.fromEntries(states.rows.map((x) => [x.id, x.status]))).toEqual({ [p.id]: 'removed', [q.id]: 'active', [s.id]: 'active' });
    expect((await new ApprovalService(owner).get(r2.requestId))!.approvals).toBe(1); // the refused approval recorded no decision
  }, 30_000);

  it('a proposal in flight when its proposer is suspended survives the expiry pass, and its approval is refused', async () => {
    await noAdmins();
    const [x, y, t] = [await mk(['admin']), await mk(['admin']), await mk(['support'])] as const;
    const names = roundNames('t1487s', 'a', 'b');
    let held!: () => void;
    const heldP = new Promise<void>((r) => (held = r));
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const LOCK = 'from identity.staff_account where id = any';
    const proposing = mkTeam(side(app, names.a, LOCK, held, gate, t.id));
    const suspending = mkTeam(side(app, names.b, '\u0000never', () => undefined, Promise.resolve()));
    let pa, sb;
    try {
      pa = settle(proposing.propose(x.actor, { kind: 'roles', staffId: t.id, roles: ['support', 'ops'] }));
      await Promise.race([heldP, pa]);
      sb = settle(suspending.suspend(y.actor, x.id, 'Suspended while proposing')); // its expiry pass cannot see the uncommitted request
      await waitForLockWait(owner, { like: `%${LOCK}%`, waiter: names.b, holder: names.a });
      open();
      expect([(await pa).status, (await sb).status]).toEqual(['fulfilled', 'fulfilled']);
      const request = (await pa as { value: { requestId: string; status: string } }).value;
      expect(request.status).toBe('awaiting_second_approval'); // still open, though its proposer is suspended
      expect((await owner.query<{ status: string }>(`select status from identity.staff_account where id = $1`, [x.id])).rows[0]!.status).toBe('suspended');
      await expect(mkTeam(app).approve(request.requestId, y.actor)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', message: 'This change cannot be made now' });
    } finally {
      open();
      await noAdmins();
    }
  }, 30_000);

  it('(m) two proposals for the same staff member on two connections: the floor lock lets one write the request and the other is a conflict', async () => {
    await noAdmins();
    const [x, y, t] = [await mk(['admin']), await mk(['admin']), await mk(['support'])] as const;
    const names = roundNames('t1487m', 'a', 'b');
    let held!: () => void;
    const heldP = new Promise<void>((r) => (held = r));
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const LOCK = 'from identity.staff_account where id = any';
    const sideA = mkTeam(side(app, names.a, LOCK, held, gate, t.id));
    const sideB = mkTeam(side(app, names.b, '\u0000never', () => undefined, Promise.resolve()));
    let a, b;
    try {
      const pa = settle(sideA.propose(x.actor, { kind: 'roles', staffId: t.id, roles: ['support', 'ops'] }));
      await Promise.race([heldP, pa]);
      const pb = settle(sideB.propose(y.actor, { kind: 'roles', staffId: t.id, roles: ['support', 'finance'] }));
      await waitForLockWait(owner, { like: `%${STAFF_FLOOR_LOCK}%`, waiter: names.b, holder: names.a }); // a proposal's first lock (T-2124)
      open();
      [a, b] = await Promise.all([pa, pb]);
    } finally {
      open();
      await noAdmins();
    }
    expect(a.status).toBe('fulfilled');
    expect(b).toMatchObject({ status: 'rejected', reason: { code: 'IDEMPOTENCY_CONFLICT', message: 'This change cannot be made now' } });
    const open1 = await owner.query(`select 1 from ops.approval_request where kind = 'zuz_staff_change' and payload->>'staffId' = $1`, [t.id]);
    expect(open1.rowCount).toBe(1);
  }, 30_000);
});

// T-2189: in this file for the shared-database constraint above (it makes an admin to suspend with). It leaves no live admin grant.
run('TST-AUTH-006, TST-ADM-002 (T-2189) a staff step-up against the end of its session on two real connections', () => {
  let owner: PgDatabase;
  let app: PgDatabase;
  beforeAll(() => void ((owner = createPgDatabase(url!, { max: 2 })), (app = createPgDatabase(appUrl!, { max: 8 }))));
  afterAll(async () => {
    await owner.query(`update identity.staff_role set revoked_at = now() where role = 'admin' and revoked_at is null`);
    await app.close();
    await owner.close();
  });

  const clock = fixedClock(new Date().toISOString());
  const port = new AuthSimulator(clock);
  const limiter = (db: Database) => new CeremonyRateLimiter({ repo: new PostgresIdentityRepository(db, pii), index: (v, c) => pii.index(v, c), limitPerMinute: 1000, bucketContext: 'identity.auth_rate_bucket.staff' });
  const settle = <T>(p: Promise<T>) => p.then((value) => ({ status: 'fulfilled' as const, value }), (reason: unknown) => ({ status: 'rejected' as const, reason }));
  const stepUps = async (key: string) => (await owner.query(`select 1 from identity.step_up_token where session_id = $1`, [key])).rowCount;

  /** An enrolled staff member with a live session and a signed step-up assertion, and an admin who can suspend them. */
  const arrange = async () => {
    const repo = new StaffRepository(app, pii);
    const account = async (status: string, role: string) => {
      const id = await repo.createAccount({ displayName: 'Step Race', email: `step-${uuidv7()}@zuz.example`, status, createdVia: 'invite', now: clock.now() });
      await repo.grantRole({ staffId: id, role, now: clock.now(), approvalId: uuidv7() });
      return id;
    };
    const staffId = await account('invited', 'support');
    const admin = await account('active', 'admin');
    const code = newInviteCode();
    await repo.createInvite({ staffId, kind: 'invite', approvalId: uuidv7(), codeHash: inviteHash(code), issuedAt: clock.now(), expiresAt: new Date(clock.now().getTime() + FOUNDING_INVITE_TTL_MS) });
    const device = new SimPasskeyDevice();
    const auth = new StaffAuthService({ repo, port, audit: new AuditService(app), clock, limiter: limiter(app) });
    await auth.enrol({ code, response: await device.register((await auth.enrol({ code })).options!) });
    const sessionId = await repo.insertSession({ staffId, secretHash: uuidv7(), now: clock.now(), expiresAt: new Date(clock.now().getTime() + 3_600_000) });
    const key = staffStepUpKey(sessionId);
    const stepUp = (db: Database, identityDb: Database = db) => new StaffStepUpService({ repo: new StaffRepository(db, pii), identity: new PostgresIdentityRepository(identityDb, pii), port, audit: new AuditService(db), clock, limiter: limiter(app) });
    const { options } = await stepUp(app).start({ staffId, key });
    const response = await device.authenticate(options);
    return { staffId, admin, sessionId, key, stepUp, complete: (s: StaffStepUpService) => s.complete({ staffId, key }, response) };
  };

  const ends = {
    suspension: {
      run: (db: Database, w: { admin: string; staffId: string }) => new TeamService({ repo: new StaffRepository(db, pii), approvals: new ApprovalService(db), audit: new AuditService(db), clock }).suspend({ subject: w.admin, partyId: w.admin }, w.staffId, 'Suspended during a step-up'),
      holdAfter: 'delete from identity.step_up_token',
      waitsOn: 'from identity.staff_account where id = $1 for update',
    },
    'sign-out': {
      run: (db: Database, w: { sessionId: string }) => new StaffAuthService({ repo: new StaffRepository(db, pii), port, audit: new AuditService(db), clock, limiter: limiter(app) }).signOut(w.sessionId),
      holdAfter: 'update identity.staff_session set revoked_at',
      waitsOn: 'from identity.staff_session where id = $1 and staff_id',
    },
  };

  it.each(['suspension', 'sign-out'] as const)('the %s goes first: the step-up waits for it, is refused and writes nothing', async (kind) => {
    const w = await arrange();
    const end = ends[kind];
    const names = roundNames('t2189e', 'a', 'b');
    let held!: () => void;
    const heldP = new Promise<void>((r) => (held = r));
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    let a, b;
    try {
      const pa = settle(end.run(side(app, names.a, end.holdAfter, held, gate), w));
      await Promise.race([heldP, pa]);
      const pb = settle(w.complete(w.stepUp(side(app, names.b, '\u0000never', () => undefined, Promise.resolve()), app)));
      await waitForLockWait(owner, { like: `%${end.waitsOn}%`, waiter: names.b, holder: names.a });
      open();
      [a, b] = await Promise.all([pa, pb]);
    } finally {
      open();
    }
    expect(a.status).toBe('fulfilled');
    expect(b).toMatchObject({ status: 'rejected', reason: { code: 'UNAUTHENTICATED', message: 'Step-up failed' } });
    expect(await stepUps(w.key)).toBe(0);
  }, 30_000);

  it('the step-up goes first: the suspension waits for it and removes what it wrote', async () => {
    const w = await arrange();
    const names = roundNames('t2189s', 'a', 'b');
    let held!: () => void;
    const heldP = new Promise<void>((r) => (held = r));
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    let ended!: () => void;
    const endedP = new Promise<void>((r) => (ended = r));
    // Holds any step-up insert sent on the pool until the suspension commits.
    const outside: Database = {
      query: async (t, p) => {
        if (t.includes('insert into identity.step_up_token')) await endedP;
        return app.query(t, p);
      },
      transaction: (f) => app.transaction(f),
    };
    let a, b;
    try {
      const pa = settle(w.complete(w.stepUp(side(app, names.a, 'insert into audit.entry', held, gate), outside)));
      await Promise.race([heldP, pa]);
      const pb = settle(ends.suspension.run(side(app, names.b, '\u0000never', () => undefined, Promise.resolve()), w)).finally(ended);
      await waitForLockWait(owner, { like: '%from identity.staff_account where id = any%', waiter: names.b, holder: names.a });
      open();
      [a, b] = await Promise.all([pa, pb]);
    } finally {
      open();
      ended();
    }
    expect([a.status, b.status]).toEqual(['fulfilled', 'fulfilled']);
    expect(await stepUps(w.key)).toBe(0);
  }, 30_000);
});
