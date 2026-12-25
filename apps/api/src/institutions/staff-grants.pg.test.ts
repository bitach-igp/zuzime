// T-1932 on real Postgres (REQ-INS-020, REQ-ADM-004): an approval, or a proposal, and a removal of the same person run one after the
// other, in both orders, from both consoles: whichever comes second sees what the first wrote. PGlite is one connection and cannot show it.
// Runs only when TEST_PG_URL (owner) and TEST_PG_URL_APP (club_app) name a migrated Postgres 16 (CI's postgres job); elsewhere it is skipped.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMetrics, uuidv7 } from '@zuz/domain';
import { InstitutionAdmin } from '../admin/institutions.ts';
import { ApprovalService } from '../approvals/service.ts';
import { AuditService } from '../audit/service.ts';
import type { IdentityRepository } from '../auth/repository.ts';
import type { Database, QueryResult, SqlClient } from '../db.ts';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import { roundNames, tagTransaction, waitForLockWait } from '../test-pg-wait.ts';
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
  const side = (name: string, marker?: string) => {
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
    const team = new InstitutionTeam({ db, identity, approvals, audit, notify: undefined as never, webLinks: undefined as never });
    // Only `remove` is called: the webhook's own parts are never reached.
    const unused = undefined as never;
    const directory = new StaffDeprovisioner({ db, audit, links: new StaffIdpLinks({ db, audit }), team, tokens: { revokeAll: async () => 0 }, sessions: identity, metrics: createMetrics({ write: () => undefined }), flags: unused, port: unused, mode: unused, directories: unused, notify: unused, now: () => NOW });
    return { held, release, team, directory, console: new InstitutionAdmin(db, identity, approvals, audit) };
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
});
