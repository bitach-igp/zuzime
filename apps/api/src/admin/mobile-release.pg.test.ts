// T-2069 (REQ-INS-022, REQ-PAY-001) on real Postgres, two connections as `club_app`: a release for an enrolment and a per-diem open of the same
// enrolment take the `org.member` row in turn. A release during an open is refused; an open started during a release waits for it. PGlite is one
// connection and cannot show it. Runs only when TEST_PG_URL (owner) and TEST_PG_URL_APP (club_app) name a migrated Postgres 16 (CI's postgres
// job); elsewhere it is skipped. All names and numbers are made up.
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '@zuz/domain';
import { fixedClock, MemberAccountSimulator, type OpenMemberAccountInput, type OpenedMemberAccount, type ReleaseMobileResult } from '@zuz/ports';
import { AuditService } from '../audit/service.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import type { Database } from '../db.ts';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import { makeRequest } from '../test-http.ts';
import { roundNames, tagTransaction, waitForLockWait } from '../test-pg-wait.ts';
import { freshSimulatorIds } from '../test-sim-ids.ts';
import { MemberAccountService } from '../wallet/member-accounts.ts';
import { mobileReleaseHandlers } from './mobile-release.ts';

const url = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = url && appUrl ? describe : describe.skip;

const NOW = new Date('2026-12-15T09:00:00Z');
const TEST_MS = 40_000;
const MOBILE = '+14155550123';

const gate = () => {
  let release!: () => void;
  let entered!: () => void;
  const open = new Promise<void>((r) => (release = r));
  const held = new Promise<void>((r) => (entered = r));
  return { held, release, hold: () => (entered(), open) };
};

/** A simulator whose open waits at `hold`, when there is one. */
class HeldSim extends MemberAccountSimulator {
  opens = 0;
  hold: (() => Promise<void>) | undefined;
  override async openAccount(input: OpenMemberAccountInput, key: string): Promise<OpenedMemberAccount> {
    this.opens += 1;
    await this.hold?.();
    return super.openAccount(input, key);
  }
}

run('T-2069 a release and a per-diem open of one enrolment on real Postgres', { timeout: TEST_MS }, () => {
  let owner: PgDatabase;
  let app: PgDatabase;

  beforeAll(() => {
    owner = createPgDatabase(url!, { max: 2 });
    app = createPgDatabase(appUrl!, { max: 8 });
  });
  afterAll(async () => {
    await app.close();
    await owner.close();
  });

  /** The database as one side sees it: its transactions carry `name`. */
  const side = (name: string): Database => ({
    query: (t, p) => app.query(t, p),
    transaction: (fn) =>
      app.transaction(async (tx) => {
        await tagTransaction(tx, name);
        return fn(tx);
      }),
  });

  const world = async () => {
    const institution = uuidv7();
    const enrolmentId = uuidv7();
    await owner.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [institution]);
    await owner.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, 'active')`, [enrolmentId, institution, randomUUID()]);
    const home = `h:t2069${randomBytes(6).toString('hex')}`;
    const sim = new HeldSim(fixedClock(NOW.toISOString()));
    freshSimulatorIds([sim]);
    const released: unknown[] = [];
    let holdRelease: (() => Promise<void>) | undefined;
    const port = {
      releaseMobile: async (input: unknown): Promise<ReleaseMobileResult> => {
        released.push(input);
        await holdRelease?.();
        return { released: true };
      },
    };
    const release = (db: Database) =>
      mobileReleaseHandlers({ db, audit: new AuditService(db), partyPort: undefined, enrolmentPort: port, homeOf: async () => home })['releaseAdminMobile']!(
        makeRequest({ method: 'POST', path: '/admin/mobile-releases', principal: { kind: 'staff', partyId: uuidv7(NOW), subject: uuidv7(NOW), roles: ['ops'], sessionId: 'staff:s', deviceId: 'admin-console' }, body: { enrolmentId, mobile: MOBILE, reason: 'x' }, now: NOW }),
      );
    const open = (db: Database) =>
      new MemberAccountService({
        db,
        flags: new StaticFlags(undefined, { 'wallet.perDiem': true }),
        port: sim,
        provider: `t2069-${enrolmentId}`,
        homeOf: async () => home,
        owners: { read: async () => ({ owner: { firstName: 'Test', lastName: 'Owner', email: `t2069-${enrolmentId}@example.test`, mobile: MOBILE } }) },
        eligible: async () => true,
      }).open({ enrolmentId }, NOW);
    return { sim, released, release, open, holdRelease: (hold: () => Promise<void>) => (holdRelease = hold) };
  };

  it('a release while the open holds the enrolment is 409 and asks nobody', async () => {
    const w = await world();
    const names = roundNames('t2069', 'open', 'release');
    const g = gate();
    w.sim.hold = g.hold;
    const opening = w.open(side(names.open));
    opening.catch(() => undefined);
    try {
      await Promise.race([g.held, opening]);
      const r = await w.release(side(names.release));
      expect([r.status, r.body]).toMatchObject([409, { code: 'IDEMPOTENCY_CONFLICT', reason: 'open_in_progress' }]);
      expect(w.released).toEqual([]);
    } finally {
      g.release();
    }
    await expect(opening).resolves.toMatchObject({ status: 'open', created: true });
  });

  it('an open started during a release waits for it before the provider is asked', async () => {
    const w = await world();
    const names = roundNames('t2069', 'release', 'open');
    const g = gate();
    w.holdRelease(g.hold);
    const releasing = w.release(side(names.release));
    releasing.catch(() => undefined);
    let opening: ReturnType<typeof w.open> | undefined;
    try {
      await Promise.race([g.held, releasing]);
      opening = w.open(side(names.open));
      opening.catch(() => undefined);
      await waitForLockWait(owner, { like: '%from org.member where id = $1 for update%', waiter: names.open, holder: names.release });
      expect(w.sim.opens).toBe(0);
    } finally {
      g.release();
    }
    expect((await releasing).body).toEqual({ released: true });
    await expect(opening).resolves.toMatchObject({ status: 'open', created: true });
    expect(w.sim.opens).toBe(1);
  });
});
