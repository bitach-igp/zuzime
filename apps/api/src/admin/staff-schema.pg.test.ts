// T-1505 on real Postgres 16 (TST-AUTH-009 (g)): as `club_app`, a DELETE on each staff identity table fails with insufficient
// privilege (42501) while insert, update and select work; as `club_jit`, a select on each fails. Runs only when TEST_PG_URL (owner),
// TEST_PG_URL_APP (club_app) and TEST_PG_URL_JIT (club_jit) name a Postgres with every migration applied (the desktop handoff
// handoff/desktop/T-1505-staff-identity.md); PGlite has no role checks, so this file skips everywhere else.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '@zuz/domain';
import { createPgDatabase, type PgDatabase } from '../pg.ts';

const url = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const jitUrl = process.env['TEST_PG_URL_JIT'];
const run = url && appUrl && jitUrl ? describe : describe.skip;
const code = (e: unknown): string | undefined => (typeof e === 'object' && e !== null && 'code' in e ? String((e as { code: unknown }).code) : undefined);
const TABLES = ['staff_account', 'staff_role', 'staff_passkey', 'staff_session', 'staff_invite'];

run('T-1505 staff identity grants on Postgres 16', () => {
  let admin: PgDatabase;
  let app: PgDatabase;
  let jit: PgDatabase;
  beforeAll(() => void ((admin = createPgDatabase(url!, { max: 2 })), (app = createPgDatabase(appUrl!, { max: 2 })), (jit = createPgDatabase(jitUrl!, { max: 2 }))));
  afterAll(async () => {
    await jit.close();
    await app.close();
    await admin.close();
  });

  it.each(TABLES)('club_app cannot delete from identity.%s', async (t) => {
    await expect(app.query(`delete from identity.${t}`)).rejects.toSatisfy((e) => code(e) === '42501');
  });
  it.each(TABLES)('club_jit cannot select from identity.%s', async (t) => {
    await expect(jit.query(`select 1 from identity.${t} limit 1`)).rejects.toSatisfy((e) => code(e) === '42501');
  });
  it.each(TABLES)('club_jit holds no select privilege on identity.%s (not only the schema denial)', async (t) => {
    const r = await admin.query<{ ok: boolean }>(`select has_table_privilege('club_jit', $1, 'select') as ok`, [`identity.${t}`]);
    expect(r.rows[0]!.ok).toBe(false);
  });
  it('club_app can insert, update and select a staff account', async () => {
    const id = uuidv7();
    const idx = Buffer.from(`pg-${id}`);
    await app.query(`insert into identity.staff_account (id, display_name, email_sealed, email_index, status, created_via, created_at, status_changed_at) values ($1, 'Dana', $2, $2, 'invited', 'invite', now(), now())`, [id, idx]);
    await app.query(`update identity.staff_account set status = 'active' where id = $1`, [id]);
    expect((await admin.query<{ status: string }>(`select status from identity.staff_account where id = $1`, [id])).rows[0]!.status).toBe('active');
  });
});
