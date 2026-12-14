// T-1508 (added on review) TST-AUTH-009 (c) on real Postgres 16: two founding enrolments for the second admin slot on two connections as
// `club_app`, with the overlap forced: side A holds its transaction right after taking the founding lock, side B is seen blocked on that
// advisory lock (T-1433 `waitForLockWait`), then A is released. Without the lock B would not wait and the test fails. Runs only when
// TEST_PG_URL (owner) and TEST_PG_URL_APP (club_app) name a migrated Postgres, like phase1-races.pg.test.ts; it skips everywhere else.
// Shared-database constraint: this file revokes every live admin grant in identity.staff_role and then asserts global admin counts of
// exactly 1 and 2. All *.pg.test.ts files run at once on one database, so no other pg test may create staff admins or enrol staff in
// the same database; later staff cards (T-1509, T-1486) use their own database or schema, or fold their race into this file.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Secret, uuidv7 } from '@zuz/domain';
import { AuthSimulator, SimPasskeyDevice, fixedClock } from '@zuz/ports';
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

const url = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = url && appUrl ? describe : describe.skip;
const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
/** The founding lock's statement carries this literal (`lockFounding`). */
const FOUNDING_LOCK = '0x5a555a';

/** The pool, each transaction tagged with the side's name and, after the statement containing the marker, held until `gate` opens. */
const side = (base: Database, name: string, marker: string, held: () => void, gate: Promise<void>): Database => ({
  query: (t, p) => base.query(t, p),
  transaction: (fn) =>
    base.transaction(async (raw) => {
      await tagTransaction(raw, name);
      const tx: SqlClient = {
        query: async (t, p) => {
          const r = await raw.query(t, p);
          if (t.includes(marker)) {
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
