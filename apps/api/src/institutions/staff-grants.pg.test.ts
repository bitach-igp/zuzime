// T-1932 on real Postgres (REQ-INS-020, REQ-ADM-004): an approval, or a proposal, and a removal of the same person run one after the
// other, in both orders, from both consoles: whichever comes second sees what the first wrote. PGlite is one connection and cannot show it.
// T-2121: a closure against the second approval of a grant, against an accepted invite and against a self-serve application, in both
// orders: no closed account keeps an active staff row.
// T-2155: two Zuz staff changes to an institution's last two admins at once leave one admin.
// T-2250: a directory removal takes turns with another one, and with a closure, at the institution's admin lock.
// Runs only when TEST_PG_URL (owner) and TEST_PG_URL_APP (club_app) name a migrated Postgres 16 (CI's postgres job); elsewhere it is skipped.
import { createHash, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMetrics, Secret, uuidv7 } from '@zuz/domain';
import { InstitutionAdmin } from '../admin/institutions.ts';
import { ApprovalService } from '../approvals/service.ts';
import { AuditService } from '../audit/service.ts';
import { PostgresIdentityRepository } from '../auth/pg-repository.ts';
import type { IdentityRepository } from '../auth/repository.ts';
import { generateSigningKey, TokenService } from '../auth/tokens.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import type { Database, QueryResult, SqlClient } from '../db.ts';
import { AccountService } from '../ledger/accounts.ts';
import { PostgresLedger } from '../ledger/post.ts';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import { roundNames, tagTransaction, waitForLockWait } from '../test-pg-wait.ts';
import { TransferService } from '../transfers/service.ts';
import { ClosureService } from '../wallet/closure.ts';
import { InstitutionApplications } from './application.ts';
import { StaffDeprovisioner } from './staff-deprovision.ts';
import { StaffIdpLinks } from './staff-idp-link.ts';
import { InstitutionTeam } from './team.ts';

const url = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = url && appUrl ? describe : describe.skip;

const NOW = new Date('2026-12-07T10:00:00Z');
const INST = uuidv7(NOW);
const BY = uuidv7(NOW);
const SECOND = uuidv7(NOW);
/** A test here makes one session wait for another, so the suite sets its own limit: a slow runner does not fail it. */
const TEST_MS = 40_000;

run('a removal and a grant of one person on real Postgres (T-1932)', { timeout: TEST_MS }, () => {
  let app: PgDatabase;
  let admin: PgDatabase;
  const roles = new Map<string, string[]>();
  const identity = {
    findUser: async (partyId: string) => ({ partyId, phone: '+972500000000', status: 'active' as const, roles: roles.get(partyId) ?? ['member'], createdAt: NOW.toISOString() }),
    findUsers: async () => new Map(),
    setUserRoles: async (partyId: string, r: readonly string[]) => void roles.set(partyId, [...r]),
    lockUserByPhone: async () => undefined,
    withTransaction: async <T,>(fn: (repo: IdentityRepository, sql: undefined) => Promise<T>): Promise<T> => fn(identity, undefined),
  } as unknown as IdentityRepository;

  /** The pool; each transaction carries `name`, and the first one to run a statement containing `marker` waits there until released. */
  const side = (name: string, marker?: string, who: IdentityRepository = identity) => {
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const held = new Promise<void>((r) => (entered = r));
    let armed = marker !== undefined;
    const db: Database = {
      query: (t, p) => app.query(t, p),
      transaction: <T,>(fn: (tx: SqlClient) => Promise<T>): Promise<T> =>
        app.transaction(async (raw) => {
          await tagTransaction(raw, name);
          return fn({
            query: async <R,>(t: string, p?: readonly unknown[]): Promise<QueryResult<R>> => {
              const r = await raw.query<R>(t, p);
              if (armed && t.includes(marker!)) {
                armed = false;
                entered();
                await gate;
              }
              return r;
            },
          });
        }),
    };
    const approvals = new ApprovalService(db);
    const audit = new AuditService(db);
    const team = new InstitutionTeam({ db, identity: who, approvals, audit, notify: undefined as never, webLinks: undefined as never });
    // Only `remove` is called: the webhook's own parts are never reached.
    const unused = undefined as never;
    const directory = new StaffDeprovisioner({ db, audit, links: new StaffIdpLinks({ db, audit }), team, tokens: { revokeAll: async () => 0 }, sessions: who, metrics: createMetrics({ write: () => undefined }), flags: unused, port: unused, mode: unused, directories: unused, notify: unused, now: () => NOW });
    return { db, held, release, team, directory, console: new InstitutionAdmin(db, who, approvals, audit) };
  };
  type Side = ReturnType<typeof side>;

  /** Starts `first` and holds it at its marker, starts `second`, proves it waits for the first, then lets both finish. */
  const race = async <A, B>(names: { first: string; second: string }, first: Side, a: () => Promise<A>, b: () => Promise<B>) => {
    const one = a();
    one.catch(() => undefined);
    let two: Promise<B> | undefined;
    try {
      await Promise.race([first.held, one]);
      two = b();
      two.catch(() => undefined);
      await waitForLockWait(admin, { like: '%institution-staff:%', waiter: names.second, holder: names.first, event: 'advisory' });
    } finally {
      first.release();
    }
    return Promise.allSettled([one, two!] as const);
  };

  const staffer = async (): Promise<string> => {
    const party = uuidv7();
    await admin.query(`insert into org.staff (party_id, institution_id, role, active) values ($1, $2, 'staff', true)`, [party, INST]);
    roles.set(party, ['member', 'org_staff']);
    return party;
  };
  const active = async (party: string) => (await admin.query<{ active: boolean }>('select active from org.staff where party_id = $1', [party])).rows[0]!.active;
  const open = async (party: string) => (await admin.query<{ status: string }>(`select status from ops.approval_request where payload->>'partyId' = $1`, [party])).rows.map((r) => r.status);
  const actor = { partyId: BY, role: 'admin' };

  const consoles = {
    'admin console': {
      propose: (s: Side, party: string) => s.console.assign({ idempotencyKey: `t1932-${party}`, institutionId: INST, partyId: party, role: 'finance', reason: 'r' }, actor, NOW).then((r) => r.grant!.id),
      approve: (s: Side, _party: string, gid: string) => s.console.approve(gid, { partyId: SECOND, role: 'admin' }, NOW) as Promise<unknown>,
      remove: (s: Side, party: string) => s.console.remove({ institutionId: INST, partyId: party, reason: 'r' }, actor, NOW) as Promise<unknown>,
    },
    'institution console': {
      propose: (s: Side, party: string) => s.team.change(INST, BY, party, { role: 'finance' }, `t1932-${party}`, NOW).then((r) => r.grant!.id),
      approve: (s: Side, _party: string, gid: string) => s.team.approve(INST, SECOND, gid, NOW),
      remove: (s: Side, party: string) => s.team.change(INST, BY, party, { active: false }, `t1932-rm-${party}`, NOW),
    },
  };

  beforeAll(async () => {
    app = createPgDatabase(appUrl!, { max: 8 });
    admin = createPgDatabase(url!, { max: 2 });
    await admin.query(`insert into org.institution (id, name, market) values ($1, 'T-1932 Yeshiva', 'IL')`, [INST]);
    // Another admin stays, so a removal is never of the last one.
    await admin.query(`insert into org.staff (party_id, institution_id, role, active) values ($1, $2, 'admin', true)`, [BY, INST]);
  });
  afterAll(async () => {
    await app.close();
    await admin.close();
  });

  for (const [which, c] of Object.entries(consoles)) {
    it(`${which}: the removal first, then the approval: refused, the person stays removed`, async () => {
      const party = await staffer();
      const gid = await c.propose(side('t1932-setup'), party);
      const names = roundNames('t1932', 'first', 'second');
      const first = side(names.first, 'update org.staff set active = false');
      const second = side(names.second);
      const [removed, approved] = await race(names, first, () => c.remove(first, party), () => c.approve(second, party, gid));
      expect(removed.status).toBe('fulfilled');
      expect(approved).toMatchObject({ status: 'rejected', reason: { code: 'IDEMPOTENCY_CONFLICT' } });
      expect([await active(party), await open(party), roles.get(party)]).toEqual([false, ['expired'], ['member']]);
    });

    it(`${which}: the approval first, then the removal: the removal wins and no role outlives it`, async () => {
      const party = await staffer();
      const gid = await c.propose(side('t1932-setup'), party);
      const names = roundNames('t1932', 'first', 'second');
      const first = side(names.first, 'insert into org.staff');
      const second = side(names.second);
      const [approved, removed] = await race(names, first, () => c.approve(first, party, gid), () => c.remove(second, party));
      expect(removed.status).toBe('fulfilled');
      // The approval committed before the removal; its answer is the grant, or the refusal if the removal landed before its role was written.
      if (approved.status === 'rejected') expect(approved.reason).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
      expect([await active(party), await open(party), roles.get(party)]).toEqual([false, ['approved'], ['member']]);
    });

    it(`${which}: a proposal and a removal in both orders leave no open grant`, async () => {
      const early = await staffer();
      let names = roundNames('t1932', 'first', 'second');
      let first = side(names.first, 'insert into ops.approval_request');
      let second = side(names.second);
      const [proposed, removed] = await race(names, first, () => c.propose(first, early), () => c.remove(second, early));
      expect([proposed.status, removed.status]).toEqual(['fulfilled', 'fulfilled']);
      expect([await active(early), await open(early)]).toEqual([false, ['expired']]);
      // The removal first: a proposal of the institution console is then refused; the admin console opens a grant proposed after the removal.
      const late = await staffer();
      names = roundNames('t1932', 'first', 'second');
      first = side(names.first, 'update org.staff set active = false');
      second = side(names.second);
      // The institution console reads the member before its transaction, so it is past that read when it waits.
      const [, after] = await race(names, first, () => c.remove(first, late), () => c.propose(second, late));
      if (which === 'institution console') {
        expect(after).toMatchObject({ status: 'rejected', reason: { code: 'IDEMPOTENCY_CONFLICT' } });
        expect(await open(late)).toEqual([]);
      } else expect(await open(late)).toEqual(['awaiting_second_approval']);
    });
  }

  it('a directory removal that arrives during an approval waits for it, then removes the person', async () => {
    const party = await staffer();
    const gid = await consoles['institution console'].propose(side('t1932-setup'), party);
    const subject = `idp-t1932-${party}`;
    await new StaffIdpLinks({ db: admin, audit: new AuditService(admin) }).link(INST, subject, party, { actorId: BY, actorRole: 'system' }, NOW);
    const names = roundNames('t1932', 'first', 'second');
    const first = side(names.first, 'insert into org.staff');
    const second = side(names.second);
    const [approved, removed] = await race(names, first, () => first.team.approve(INST, SECOND, gid, NOW), () => second.directory.remove(INST, subject, `evt-t1932-${party}`, NOW, { reason: 'Directory event' }));
    expect(removed).toMatchObject({ status: 'fulfilled', value: true });
    if (approved.status === 'rejected') expect(approved.reason).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect([await active(party), await open(party), roles.get(party)]).toEqual([false, ['approved'], ['member']]);
  });

  it('a directory removal first, then an approval: refused, the person stays removed', async () => {
    const party = await staffer();
    const gid = await consoles['institution console'].propose(side('t1932-setup'), party);
    const subject = `idp-t1932-first-${party}`;
    await new StaffIdpLinks({ db: admin, audit: new AuditService(admin) }).link(INST, subject, party, { actorId: BY, actorRole: 'system' }, NOW);
    const names = roundNames('t1932', 'first', 'second');
    const first = side(names.first, 'update org.staff set active = false');
    const second = side(names.second);
    const [removed, approved] = await race(names, first, () => first.directory.remove(INST, subject, `evt-t1932-first-${party}`, NOW, { reason: 'Directory event' }), () => second.team.approve(INST, SECOND, gid, NOW));
    expect(removed).toMatchObject({ status: 'fulfilled', value: true });
    expect(approved).toMatchObject({ status: 'rejected', reason: { code: 'IDEMPOTENCY_CONFLICT' } });
    expect([await active(party), await open(party), roles.get(party)]).toEqual([false, ['expired'], ['member']]);
  });

  it('two assignments with one key at once: one row, one audit line, one answer', async () => {
    const party = uuidv7();
    const names = roundNames('t1932', 'first', 'second');
    const first = side(names.first, 'insert into org.staff');
    const second = side(names.second);
    const assign = (s: Side) => s.console.assign({ idempotencyKey: `t1932-twice-${party}`, institutionId: INST, partyId: party, role: 'staff', reason: 'r' }, actor, NOW);
    const [a, b] = await race(names, first, () => assign(first), () => assign(second));
    expect([a.status, b.status]).toEqual(['fulfilled', 'fulfilled']);
    expect((b as PromiseFulfilledResult<unknown>).value).toEqual((a as PromiseFulfilledResult<unknown>).value);
    expect((await admin.query('select 1 from org.staff where party_id = $1', [party])).rows).toHaveLength(1);
    expect((await admin.query(`select 1 from audit.entry where subject = $1 and action like 'institution.staff.%'`, [party])).rows).toHaveLength(1);
  });

  it('one key for two people at once: the second waits and is refused', async () => {
    const [one, two] = [uuidv7(), uuidv7()];
    const names = roundNames('t1932', 'first', 'second');
    const first = side(names.first, 'insert into org.staff');
    const second = side(names.second);
    const assign = (s: Side, partyId: string) => s.console.assign({ idempotencyKey: `t1932-shared-${one}`, institutionId: INST, partyId, role: 'staff', reason: 'r' }, actor, NOW);
    const [a, b] = await race(names, first, () => assign(first, one), () => assign(second, two));
    expect(a.status).toBe('fulfilled');
    expect(b).toMatchObject({ status: 'rejected', reason: { code: 'IDEMPOTENCY_CONFLICT' } });
    expect((await admin.query('select 1 from org.staff where party_id = $1', [two])).rows).toHaveLength(0);
  });

  describe('TST-INS-020, TST-ADM-001: changes to the last two admins at once leave one admin (T-2155)', () => {
    /** A new institution with two admins, and no other. */
    const twoAdmins = async (): Promise<{ inst: string; one: string; two: string }> => {
      const [inst, one, two] = [uuidv7(), uuidv7(), uuidv7()];
      await admin.query(`insert into org.institution (id, name, market) values ($1, 'T-2155 Yeshiva', 'IL')`, [inst]);
      for (const party of [one, two]) {
        await admin.query(`insert into org.staff (party_id, institution_id, role, active) values ($1, $2, 'admin', true)`, [party, inst]);
        roles.set(party, ['member', 'org_admin']);
      }
      return { inst, one, two };
    };
    const admins = async (inst: string) => (await admin.query(`select 1 from org.staff where institution_id = $1 and active and role = 'admin'`, [inst])).rows.length;
    const LAST = { status: 'rejected', reason: { code: 'IDEMPOTENCY_CONFLICT', extra: { reason: 'last_admin' } } };
    const names = () => roundNames('t2155', 'first', 'second');
    const remove = (s: Side, inst: string, partyId: string) => s.console.remove({ institutionId: inst, partyId, reason: 'r' }, actor, NOW) as Promise<unknown>;
    const lower = (s: Side, inst: string, partyId: string) => s.console.assign({ idempotencyKey: `t2155-lower-${partyId}`, institutionId: inst, partyId, role: 'staff', reason: 'r' }, actor, NOW) as Promise<unknown>;
    const propose = async (inst: string, partyId: string) =>
      (await side('t2155-setup').console.assign({ idempotencyKey: `t2155-fin-${partyId}`, institutionId: inst, partyId, role: 'finance', reason: 'r' }, actor, NOW)).grant!.id;
    const approve = (s: Side, gid: string) => s.console.approve(gid, { partyId: SECOND, role: 'admin' }, NOW) as Promise<unknown>;

    it('two removals: one is refused', async () => {
      const { inst, one, two } = await twoAdmins();
      const n = names();
      const first = side(n.first, 'update org.staff set active = false');
      const second = side(n.second);
      const [a, b] = await race(n, first, () => remove(first, inst, one), () => remove(second, inst, two));
      expect(a.status).toBe('fulfilled');
      expect(b).toMatchObject(LAST);
      expect(await admins(inst)).toBe(1);
    });

    it('a change of role and then a removal: the removal is refused', async () => {
      const { inst, one, two } = await twoAdmins();
      const n = names();
      const first = side(n.first, 'insert into org.staff (');
      const second = side(n.second);
      const [a, b] = await race(n, first, () => lower(first, inst, one), () => remove(second, inst, two));
      expect(a.status).toBe('fulfilled');
      expect(b).toMatchObject(LAST);
      expect(await admins(inst)).toBe(1);
    });

    it('a removal and then a change of role: the change is refused', async () => {
      const { inst, one, two } = await twoAdmins();
      const n = names();
      const first = side(n.first, 'update org.staff set active = false');
      const second = side(n.second);
      const [a, b] = await race(n, first, () => remove(first, inst, one), () => lower(second, inst, two));
      expect(a.status).toBe('fulfilled');
      expect(b).toMatchObject(LAST);
      expect(await admins(inst)).toBe(1);
    });

    it('the approval of a lower role and then a removal: the removal is refused', async () => {
      const { inst, one, two } = await twoAdmins();
      const gid = await propose(inst, one);
      const n = names();
      const first = side(n.first, 'insert into org.staff (');
      const second = side(n.second);
      const [a, b] = await race(n, first, () => approve(first, gid), () => remove(second, inst, two));
      expect(a.status).toBe('fulfilled');
      expect(b).toMatchObject(LAST);
      expect(await admins(inst)).toBe(1);
    });

    it('a removal and then the approval of a lower role: the approval is refused', async () => {
      const { inst, one, two } = await twoAdmins();
      const gid = await propose(inst, two);
      const n = names();
      const first = side(n.first, 'update org.staff set active = false');
      const second = side(n.second);
      const [a, b] = await race(n, first, () => remove(first, inst, one), () => approve(second, gid));
      expect(a.status).toBe('fulfilled');
      expect(b).toMatchObject(LAST);
      expect(await admins(inst)).toBe(1);
      expect(await open(two)).toEqual(['awaiting_second_approval']);
    });

    it('the approval that makes a person the only admin and then their removal: the removal is refused', async () => {
      const inst = uuidv7();
      await admin.query(`insert into org.institution (id, name, market) values ($1, 'T-2155 Kollel', 'IL')`, [inst]);
      const party = uuidv7();
      await admin.query(`insert into org.staff (party_id, institution_id, role, active) values ($1, $2, 'finance', true)`, [party, inst]);
      const gid = (await side('t2155-setup').console.assign({ idempotencyKey: `t2155-admin-${party}`, institutionId: inst, partyId: party, role: 'admin', reason: 'r' }, actor, NOW)).grant!.id;
      const n = names();
      const first = side(n.first, 'insert into org.staff (');
      const second = side(n.second);
      const [a, b] = await race(n, first, () => approve(first, gid), () => remove(second, inst, party));
      expect(a.status).toBe('fulfilled');
      expect(b).toMatchObject(LAST);
      expect(await admins(inst)).toBe(1);
    });
  });

  describe('a closure and a grant of the closing person (T-2121)', () => {
    const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
    let signing: Awaited<ReturnType<typeof generateSigningKey>>;
    let phones = 0;
    const real = (db: Database = app) => new PostgresIdentityRepository(db, pii);
    const sha = (x: string) => createHash('sha256').update(x).digest('hex');

    beforeAll(async () => {
      signing = await generateSigningKey();
    });

    /** A real account with no money; with `staff`, also finance's `staff` row at this institution. */
    const account = async (staff: boolean): Promise<string> => {
      const partyId = uuidv7();
      phones += 1;
      await real(admin).createUser({ partyId, phone: `+97250131${String(1000 + phones)}`, status: 'active', roles: staff ? ['member', 'org_staff'] : ['member'], createdAt: NOW.toISOString() });
      if (staff) await admin.query(`insert into org.staff (party_id, institution_id, role, active) values ($1, $2, 'staff', true)`, [partyId, INST]);
      return partyId;
    };
    /** The closure service over one side's database, with nothing to refund: no provider is reached. */
    const closing = (s: Side) => {
      const identity_ = real(s.db);
      return new ClosureService({
        db: s.db,
        port: undefined as never,
        ledger: new PostgresLedger(s.db),
        accounts: new AccountService(s.db, new PostgresLedger(s.db)),
        transfers: new TransferService(s.db),
        identity: identity_,
        audit: new AuditService(s.db),
        provider: 'simulator',
        revoker: { revokeForClosure: async () => undefined } as never,
        tokens: new TokenService(identity_, signing, { issuer: 'https://api.zuz.example', audience: 'https://api.zuz.example' }),
        approvals: new ApprovalService(s.db),
      });
    };
    const ended = async (party: string) => ({
      active: (await admin.query('select 1 from org.staff where party_id = $1 and active', [party])).rows.length,
      open: (await admin.query(`select 1 from ops.approval_request where payload->>'partyId' = $1 and status in ('pending','awaiting_second_approval')`, [party])).rows.length,
      roles: (await real().findUser(party))!.roles,
      status: (await real().findUser(party))!.status,
    });
    const NOTHING_LEFT = { active: 0, open: 0, roles: ['member'], status: 'closed' };
    const REFUSED = { status: 'rejected', reason: { code: 'IDEMPOTENCY_CONFLICT', message: "The member's account is closed" } };
    const CLOSED = { status: 'fulfilled', value: { state: 'closed' } };
    const names = () => roundNames('t2121', 'first', 'second');

    for (const [which, c] of Object.entries(consoles)) {
      it(`${which}: the closure first, then the second approval: it waits and is refused`, async () => {
        const party = await account(true);
        const gid = await c.propose(side('t2121-setup', undefined, real()), party);
        const n = names();
        const first = side(n.first, "set status = 'closed'", real());
        const second = side(n.second, undefined, real());
        const [closed, approved] = await race(n, first, () => closing(first).close(party, NOW), () => c.approve(second, party, gid));
        expect(closed).toMatchObject(CLOSED);
        expect(approved).toMatchObject(REFUSED);
        expect(await ended(party)).toEqual(NOTHING_LEFT);
      });

      it(`${which}: the second approval first, then the closure: it waits and ends the row the approval wrote`, async () => {
        const party = await account(true);
        const gid = await c.propose(side('t2121-setup', undefined, real()), party);
        const n = names();
        const first = side(n.first, 'insert into org.staff (', real());
        const second = side(n.second, undefined, real());
        const [approved, closed] = await race(n, first, () => c.approve(first, party, gid), () => closing(second).close(party, NOW));
        expect(closed).toMatchObject(CLOSED);
        // The approval committed before the closure; its answer is the grant, or the refusal if the row ended before its role was written.
        if (approved.status === 'rejected') expect(approved.reason).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
        expect(await ended(party)).toEqual(NOTHING_LEFT);
      });
    }

    const invite = async (): Promise<string> => {
      const token = `t2121-${uuidv7()}`;
      await admin.query(`insert into org.staff_invite (id, institution_id, idempotency_key, role, channel, recipient_hash, token_hash, invited_by, sent_at, expires_at) values ($1, $2, $3, 'finance', 'email', $4, $5, $6, $7, $8)`, [uuidv7(), INST, `key-${token}`, sha(`to-${token}`), sha(token), BY, NOW, new Date(NOW.getTime() + 86_400_000)]);
      return token;
    };

    it('the closure first, then the accepted invite: it waits and is refused, with no acceptance and no staff row', async () => {
      const party = await account(false);
      const token = await invite();
      const n = names();
      const first = side(n.first, "set status = 'closed'", real());
      const second = side(n.second, undefined, real());
      const [closed, accepted] = await race(n, first, () => closing(first).close(party, NOW), () => second.team.accept(token, party, NOW));
      expect(closed).toMatchObject(CLOSED);
      expect(accepted).toMatchObject(REFUSED);
      expect((await admin.query('select 1 from org.staff where party_id = $1', [party])).rows).toHaveLength(0);
      expect((await admin.query('select 1 from org.staff_invite_acceptance where party_id = $1', [party])).rows).toHaveLength(0);
      expect(await ended(party)).toEqual(NOTHING_LEFT);
    });

    it('the accepted invite first, then the closure: it waits and ends the row the invite made', async () => {
      const party = await account(false);
      const token = await invite();
      const n = names();
      const first = side(n.first, 'insert into org.staff (', real());
      const second = side(n.second, undefined, real());
      const [accepted, closed] = await race(n, first, () => first.team.accept(token, party, NOW), () => closing(second).close(party, NOW));
      expect(closed).toMatchObject(CLOSED);
      if (accepted.status === 'rejected') expect(accepted.reason).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
      expect(await ended(party)).toEqual(NOTHING_LEFT);
    });

    const OHR = { legalName: 'Yeshivat Ohr T-2121', market: 'IL', registrationNumber: '580123456', address: { line1: '12 HaRav Kook', city: 'Jerusalem', postalCode: '9422712' } };
    /** The self-serve applications over one side's database. */
    const applications = (s: Side, who: Pick<IdentityRepository, 'findUser' | 'setUserRoles'> = real(s.db)) =>
      new InstitutionApplications({ db: s.db, identity: who, flags: { isOn: async () => true } as never, audit: new AuditService(s.db), kyb: undefined as never });
    const written = async (party: string) =>
      Promise.all(['select 1 from org.staff where party_id = $1', 'select 1 from org.institution_application where applicant_party_id = $1', 'select 1 from org.institution_onboarding where created_by = $1'].map(async (q) => (await admin.query(q, [party])).rows.length));

    it('the closure first, then a self-serve application: it waits and is refused, and writes nothing', async () => {
      const party = await account(false);
      const n = names();
      const first = side(n.first, "set status = 'closed'", real());
      const second = side(n.second, undefined, real());
      const [closed, applied] = await race(n, first, () => closing(first).close(party, NOW), () => applications(second).create(party, OHR, `t2121-apply-${party}`, NOW));
      expect(closed).toMatchObject(CLOSED);
      expect(applied).toMatchObject(REFUSED);
      expect(await written(party)).toEqual([0, 0, 0]);
      expect(await ended(party)).toEqual(NOTHING_LEFT);
    });

    it('a self-serve application first, then the closure: it waits, and the new only admin stays open', async () => {
      const party = await account(false);
      const n = names();
      const first = side(n.first, 'insert into org.staff (', real());
      const second = side(n.second, undefined, real());
      const [applied, closed] = await race(n, first, () => applications(first).create(party, OHR, `t2121-apply-${party}`, NOW), () => closing(second).close(party, NOW));
      expect(applied.status).toBe('fulfilled');
      expect(closed).toMatchObject({ status: 'fulfilled', value: { state: 'open' } });
      // The next Close reads the row and answers as for any only admin.
      expect(await closing(side('t2121-again', undefined, real())).close(party, NOW)).toMatchObject({ state: 'blocked', blockedReason: 'LAST_INSTITUTION_ADMIN' });
      expect(await ended(party)).toEqual({ active: 1, open: 0, roles: ['member', 'org_admin'], status: 'active' });
    });

    it("an application's role follows the row: one ended after the commit leaves no institution role", async () => {
      const party = await account(false);
      const repo = real();
      let ending = true;
      // The row ends between the read of it and the role write.
      const who = {
        findUser: async (p: string) => {
          const user = await repo.findUser(p);
          if (ending) {
            ending = false;
            await admin.query('update org.staff set active = false where party_id = $1', [p]);
          }
          return user;
        },
        setUserRoles: (p: string, r: Parameters<IdentityRepository['setUserRoles']>[1]) => repo.setUserRoles(p, r),
      };
      await applications(side('t2121-follow'), who).create(party, OHR, `t2121-apply-${party}`, NOW);
      expect((await repo.findUser(party))!.roles).toEqual(['member']);
    });

    it("a directory removal that holds the link's row, then the closure: the closure waits for it and both finish", async () => {
      const party = await account(true);
      const subject = `idp-t2121-${party}`;
      await new StaffIdpLinks({ db: admin, audit: new AuditService(admin) }).link(INST, subject, party, { actorId: BY, actorRole: 'system' }, NOW);
      const n = names();
      const first = side(n.first, 'linked_at from org.staff_idp_link', real());
      const second = side(n.second, undefined, real());
      const removing = first.directory.remove(INST, subject, `evt-t2121-${party}`, NOW, { reason: 'Directory event' });
      removing.catch(() => undefined);
      let closer: Promise<unknown> | undefined;
      try {
        await Promise.race([first.held, removing]);
        closer = closing(second).close(party, NOW);
        closer.catch(() => undefined);
        await waitForLockWait(admin, { like: '%update org.staff_idp_link%', waiter: n.second, holder: n.first });
      } finally {
        first.release();
      }
      const [removed, closed] = await Promise.allSettled([removing, closer!] as const);
      expect(removed).toMatchObject({ status: 'fulfilled', value: true });
      expect(closed).toMatchObject(CLOSED);
      expect(await ended(party)).toEqual(NOTHING_LEFT);
    });

    describe("TST-AUTH-008, TST-INS-020, TST-WAL-005: a directory removal takes turns with the other changes to an institution's admins (T-2250)", () => {
      /** A new institution with two admins and no other; each has a real account and a directory link. */
      const linkedAdmins = async () => {
        const inst = uuidv7();
        await admin.query(`insert into org.institution (id, name, market) values ($1, 'T-2250 Yeshiva', 'IL')`, [inst]);
        const linked = async () => {
          const party = await account(false);
          await admin.query(`insert into org.staff (party_id, institution_id, role, active) values ($1, $2, 'admin', true)`, [party, inst]);
          const subject = `idp-t2250-${party}`;
          await new StaffIdpLinks({ db: admin, audit: new AuditService(admin) }).link(inst, subject, party, { actorId: BY, actorRole: 'system' }, NOW);
          return { party, subject };
        };
        return { inst, one: await linked(), two: await linked() };
      };
      const remove = (s: Side, inst: string, who: { party: string; subject: string }) => s.directory.remove(inst, who.subject, `evt-t2250-${who.party}`, NOW, { reason: 'Directory event' });
      const admins = async (inst: string) => (await admin.query(`select 1 from org.staff where institution_id = $1 and active and role = 'admin'`, [inst])).rows.length;
      const noAdminEntries = async (inst: string) => (await admin.query(`select 1 from audit.entry where action = 'institution.admin.none' and subject = $1`, [inst])).rows.length;
      const DONE = { status: 'fulfilled', value: true };
      const rounds = () => roundNames('t2250', 'first', 'second');

      it('removals of the last two admins at once: both are done, with one institution.admin.none entry', async () => {
        const { inst, one, two } = await linkedAdmins();
        const n = rounds();
        const first = side(n.first, 'update org.staff set active = false', real());
        const second = side(n.second, undefined, real());
        const [a, b] = await race(n, first, () => remove(first, inst, one), () => remove(second, inst, two));
        expect([a, b]).toEqual([DONE, DONE]);
        expect([await admins(inst), await noAdminEntries(inst)]).toEqual([0, 1]);
      });

      it('the removal of one admin first, then the closure of the other: the closure waits and is blocked', async () => {
        const { inst, one, two } = await linkedAdmins();
        const n = rounds();
        const first = side(n.first, 'update org.staff set active = false', real());
        const second = side(n.second, undefined, real());
        const [removed, closed] = await race(n, first, () => remove(first, inst, one), () => closing(second).close(two.party, NOW));
        expect(removed).toEqual(DONE);
        expect(closed).toMatchObject({ status: 'fulfilled', value: { state: 'blocked', blockedReason: 'LAST_INSTITUTION_ADMIN' } });
        expect((await real().findUser(two.party))!.status).toBe('active');
        expect([await admins(inst), await noAdminEntries(inst)]).toEqual([1, 0]);
      });

      it('the closure of one admin first, then the removal of the other: the removal waits, is done and writes the entry', async () => {
        const { inst, one, two } = await linkedAdmins();
        const n = rounds();
        const first = side(n.first, "set status = 'closed'", real());
        const second = side(n.second, undefined, real());
        const [closed, removed] = await race(n, first, () => closing(first).close(two.party, NOW), () => remove(second, inst, one));
        expect(closed).toMatchObject(CLOSED);
        expect(removed).toEqual(DONE);
        expect([await admins(inst), await noAdminEntries(inst)]).toEqual([0, 1]);
      });
    });
  });
});
