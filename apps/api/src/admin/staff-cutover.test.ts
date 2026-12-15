// T-1494 (TST-AUTH-009 (i)) and T-1625 (TST-AUTH-009 (a) to (c)): the cut-over migration db/migrations/ledger/0057_staff_cutover_expiry.sql, and its
// repeat 0058_staff_cutover_expiry_repeat.sql, over real rows on PGlite (every case runs against both files, and (c) pins the two statements equal). A request
// whose requester, or any decider, has the shape of the pre-cut-over staff party id (a name-based uuid, version nibble 8, variant 10) and is
// no staff account id is expired; every other open request, and every decided one, is left alone. On a fresh database the file runs before
// any request row exists, so each test inserts its rows and then runs the file's SQL itself.
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readdirSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Secret, uuidv7 } from '@zuz/domain';
import { createPiiCipher } from '../crypto/pii.ts';
import { SYSTEM_OWNER } from '../ledger/accounts.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { StaffRepository } from './staff-repository.ts';

const readMigration = (f: string): string => readFileSync(new URL(`../../../../db/migrations/ledger/${f}`, import.meta.url), 'utf8');
const MIGRATIONS = [
  ['0057', readMigration('0057_staff_cutover_expiry.sql')],
  ['0058', readMigration('0058_staff_cutover_expiry_repeat.sql')],
] as const;
const NOW = new Date('2026-12-15T09:00:00Z');
const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });

/** What the deleted staff-party-id function minted from a subject: sha256 of `zuz-staff:<subject>` as a uuid with version nibble 8 and variant 10. Kept here as the fixture of old rows. */
function oldStaffPartyId(subject: string): string {
  const h = createHash('sha256').update(`zuz-staff:${subject}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-${((parseInt(h[16]!, 16) & 0x3) | 0x8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

let db: TestDatabase;
let repo: StaffRepository;
let seq = 0;

beforeAll(async () => {
  db = await createTestDatabase();
  repo = new StaffRepository(db, pii);
}, 60_000);
afterAll(async () => db.close());
beforeEach(async () => {
  await db.query('delete from ops.approval_decision');
  await db.query('delete from ops.approval_request');
});

const staffAccount = () => repo.createAccount({ displayName: `S${++seq}`, email: `s${seq}-${uuidv7()}@staff.zuz.example`, status: 'active', createdVia: 'invite', now: NOW });
async function request(requestedBy: string, o: { status?: string; kind?: string; decisions?: string[]; decidedAt?: Date | null } = {}): Promise<string> {
  const id = uuidv7();
  await db.query(
    `insert into ops.approval_request (id, kind, subject, scope, required, requested_by, status, expires_at, created_at, decided_at) values ($1, $2, $3, 'platform', 2, $4, $5, $6, $7, $8)`,
    [id, o.kind ?? 'flag_flip', `t1494:${id}`, requestedBy, o.status ?? 'awaiting_second_approval', new Date(NOW.getTime() + 86_400_000), NOW, o.decidedAt ?? null],
  );
  for (const by of o.decisions ?? []) await db.query(`insert into ops.approval_decision (id, request_id, decided_by, role, decision, at) values ($1, $2, $3, 'admin', 'approve', $4)`, [uuidv7(), id, by, NOW]);
  return id;
}
const row = async (id: string) => (await db.query<{ status: string; decided_at: Date | null }>('select status, decided_at from ops.approval_request where id = $1', [id])).rows[0]!;
for (const [name, MIGRATION] of MIGRATIONS) {
  const run = () => db.query(MIGRATION);
  describe(`${name}: the cut-over expiry (a)`, () => {
    it('expires an open request requested by a pre-cut-over staff id, or decided by one, setting status and decided_at and nothing else', async () => {
      const old = oldStaffPartyId('zvi');
      expect(old).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      const staff = await staffAccount();
      const requestedByOld = await request(old, { status: 'pending' });
      const awaiting = await request(old);
      const decidedByOld = await request(staff, { decisions: [staff, oldStaffPartyId('dana')] });
      const before = (await db.query('select * from ops.approval_request where id = $1', [requestedByOld])).rows[0] as Record<string, unknown>;
      await run();
      for (const id of [requestedByOld, awaiting, decidedByOld]) expect(await row(id)).toMatchObject({ status: 'expired' });
      expect((await row(requestedByOld)).decided_at).toBeInstanceOf(Date);
      const after = (await db.query('select * from ops.approval_request where id = $1', [requestedByOld])).rows[0] as Record<string, unknown>;
      expect({ ...after, status: before['status'], decided_at: before['decided_at'] }).toEqual(before);
      expect((await db.query('select count(*)::int as n from ops.approval_decision')).rows[0]).toEqual({ n: 2 });
    });

    it('leaves open a request by a staff account id, a member party, SYSTEM_OWNER (a bank-feed deposit) and an institution staff member with no user_account row', async () => {
      const staff = await staffAccount();
      const member = uuidv7();
      const institutionStaff = uuidv7();
      expect((await db.query('select 1 from identity.user_account where party_id = $1', [institutionStaff])).rowCount).toBe(0);
      const open = [
        await request(staff),
        await request(member, { status: 'pending', kind: 'payout' }),
        await request(SYSTEM_OWNER, { kind: 'institution_deposit' }),
        await request(institutionStaff, { kind: 'credit_limit', decisions: [institutionStaff] }),
        await request(staff, { decisions: [staff, SYSTEM_OWNER, member] }),
      ];
      await run();
      for (const id of open) expect((await row(id)).status, id).not.toBe('expired');
      expect((await row(open[0]!)).status).toBe('awaiting_second_approval');
      expect((await row(open[1]!)).status).toBe('pending');
    });

    it('matches the shape exactly: version 8 with variant 10 only, and never an identity.staff_account id', async () => {
      const lookalike = await staffAccount();
      const asV8 = `0192f5a0-0000-8000-8000-0000${name}abcd`; // per file: the account row outlives the test
      await db.query('update identity.staff_account set id = $2 where id = $1', [lookalike, asV8]);
      const wrongVersion = '0192f5a0-0000-7000-8000-00000000abcd';
      const wrongVariant = '0192f5a0-0000-8000-c000-00000000abcd';
      const v4 = '0192f5a0-0000-4000-8000-00000000abcd';
      const staffV8 = await request(asV8);
      const notExpired = [await request(wrongVersion), await request(wrongVariant), await request(v4), await request(SYSTEM_OWNER, { decisions: [wrongVersion] })];
      const expired = [await request(oldStaffPartyId('a')), await request('0192f5a0-0000-8000-9000-00000000abcd'), await request('0192f5a0-0000-8000-a000-00000000abcd'), await request('0192f5a0-0000-8000-b000-00000000abcd')];
      await run();
      for (const id of [staffV8, ...notExpired]) expect((await row(id)).status, id).toBe('awaiting_second_approval');
      for (const id of expired) expect((await row(id)).status, id).toBe('expired');
    });

    it('never touches a decided request, whoever requested or decided it', async () => {
      const old = oldStaffPartyId('zvi');
      const decidedAt = new Date(NOW.getTime() - 3600_000);
      const done = [];
      for (const status of ['approved', 'rejected', 'expired']) done.push(await request(old, { status, decisions: [old], decidedAt }));
      await run();
      for (const id of done) expect(await row(id), id).toEqual({ status: expect.stringMatching(/^(approved|rejected|expired)$/), decided_at: decidedAt });
      expect((await db.query<{ status: string }>(`select status from ops.approval_request order by status`)).rows.map((r) => r.status)).toEqual(['approved', 'expired', 'rejected']);
    });

    it('is safe to run again: the second run changes nothing, not even decided_at', async () => {
      const id = await request(oldStaffPartyId('zvi'));
      const keep = await request(await staffAccount());
      await run();
      const first = await row(id);
      await new Promise((r) => setTimeout(r, 15));
      await run();
      expect(await row(id)).toEqual(first);
      expect((await row(keep)).status).toBe('awaiting_second_approval');
    });
  });

  describe(`${name}: the same file where identity.staff_account does not exist yet (b: ledger applied before identity in one deploy)`, () => {
    const ROOT = new URL('../../../../db/', import.meta.url);
    it('expires every legacy-shaped open request; leaves version 7, other shapes and decided requests; a rerun changes nothing', async () => {
      const pg = new PGlite();
      try {
        await pg.exec(readFileSync(new URL('roles.sql', ROOT), 'utf8'));
        const dir = new URL('migrations/ledger/', ROOT);
        for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) await pg.exec(readFileSync(new URL(f, dir), 'utf8'));
        expect((await pg.query<{ t: string | null }>(`select to_regclass('identity.staff_account')::text as t`)).rows[0]!.t).toBeNull();
        const old = oldStaffPartyId('zvi');
        const add = async (by: string, status: string, decisions: string[] = [], decidedAt: Date | null = null) => {
          const id = uuidv7();
          await pg.query(`insert into ops.approval_request (id, kind, subject, scope, required, requested_by, status, expires_at, created_at, decided_at) values ($1, 'flag_flip', $2, 'platform', 2, $3, $4, $5, $6, $7)`, [id, `t1494:${id}`, by, status, new Date(NOW.getTime() + 86_400_000), NOW, decidedAt]);
          for (const d of decisions) await pg.query(`insert into ops.approval_decision (id, request_id, decided_by, role, decision, at) values ($1, $2, $3, 'admin', 'approve', $4)`, [uuidv7(), id, d, NOW]);
          return id;
        };
        const byOld = await add(old, 'pending');
        const decidedByOld = await add(uuidv7(), 'awaiting_second_approval', [old]);
        const v7 = await add(uuidv7(), 'pending');
        const system = await add(SYSTEM_OWNER, 'awaiting_second_approval');
        const other = await add('0192f5a0-0000-8000-c000-00000000abcd', 'pending');
        const done = await add(old, 'approved', [old], new Date(NOW.getTime() - 3600_000));
        const status = async (id: string) => (await pg.query<{ status: string }>('select status from ops.approval_request where id = $1', [id])).rows[0]!.status;
        await pg.exec(MIGRATION);
        expect([await status(byOld), await status(decidedByOld)]).toEqual(['expired', 'expired']);
        expect([await status(v7), await status(system), await status(other), await status(done)]).toEqual(['pending', 'awaiting_second_approval', 'pending', 'approved']);
        const first = (await pg.query('select id, status, decided_at from ops.approval_request order by id')).rows;
        await pg.exec(MIGRATION);
        expect((await pg.query('select id, status, decided_at from ops.approval_request order by id')).rows).toEqual(first);
      } finally {
        await pg.close();
      }
    }, 60_000);
  });
}

describe('the 0058 statement equals 0057\'s (c)', () => {
  it('is the same do block, byte for byte once comments and whitespace are normalised, so the two cannot drift', () => {
    const statement = (sql: string): string => sql.replace(/^--.*$/gm, '').replace(/\s+/g, ' ').trim();
    const [a, b] = [MIGRATIONS[0][1], MIGRATIONS[1][1]].map(statement);
    expect(a).toMatch(/^do \$cutover\$ begin if to_regclass\('identity\.staff_account'\) is null then update ops\.approval_request/);
    expect(b).toBe(a);
  });
});
