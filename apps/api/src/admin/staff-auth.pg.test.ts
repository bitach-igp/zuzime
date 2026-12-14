// T-1508 (added on review) TST-AUTH-009 (c) on real Postgres 16: two founding enrolments for the second admin slot on two connections as
// `club_app`. PGlite is one connection and cannot show the lock. Runs only when TEST_PG_URL (owner) and TEST_PG_URL_APP (club_app) name a
// migrated Postgres, like phase1-races.pg.test.ts; it skips everywhere else.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Secret, uuidv7 } from '@zuz/domain';
import { AuthSimulator, SimPasskeyDevice, fixedClock } from '@zuz/ports';
import { AuditService } from '../audit/service.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import { StaffAuthService } from './staff-auth.ts';
import { FOUNDING_INVITE_TTL_MS, inviteHash, newInviteCode } from './staff-invites.ts';
import { StaffRepository } from './staff-repository.ts';

const url = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = url && appUrl ? describe : describe.skip;
const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });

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

  it('one admin active, two founding codes enrolling at once: the second slot goes to one of them, the other is refused', async () => {
    const clock = fixedClock(new Date().toISOString());
    const repo = new StaffRepository(app, pii);
    const svc = new StaffAuthService({ repo, port: new AuthSimulator(clock), audit: new AuditService(app), clock });
    const mk = async (status: string): Promise<string> => {
      const id = await repo.createAccount({ displayName: 'Race Staff', email: `race-${uuidv7()}@zuz.example`, status, createdVia: 'founding', now: clock.now() });
      await app.query(`insert into identity.staff_role (id, staff_id, role, granted_at) values ($1, $2, 'admin', $3)`, [uuidv7(), id, clock.now()]);
      return id;
    };
    await mk('active');
    const base = await activeAdmins();
    const codes: string[] = [];
    for (let i = 0; i < 2; i++) {
      const code = newInviteCode();
      await repo.createInvite({ staffId: await mk('invited'), kind: 'founding', codeHash: inviteHash(code), issuedAt: clock.now(), expiresAt: new Date(clock.now().getTime() + FOUNDING_INVITE_TTL_MS) });
      codes.push(code);
    }
    const prepared = await Promise.all(codes.map(async (code) => ({ code, response: await new SimPasskeyDevice().register((await svc.enrol({ code })).options!) })));
    const settled = await Promise.allSettled(prepared.map((p) => svc.enrol(p)));
    const won = settled.filter((s) => s.status === 'fulfilled').length;
    expect(won).toBe(Math.max(0, Math.min(2, 2 - base)));
    for (const s of settled) if (s.status === 'rejected') expect(['UNAUTHENTICATED', 'FORBIDDEN']).toContain((s.reason as { code?: string }).code);
    expect(await activeAdmins()).toBe(Math.max(base, 2));
  });
});
