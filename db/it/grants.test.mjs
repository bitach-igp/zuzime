// TST-LED-INS on a real Postgres (T-0092; constitution art. 3, db/roles.sql header): ledger.* is insert-only for every service
// role, and nothing is granted to PUBLIC. Needs TEST_PG_URL (see harness.mjs); skipped without it.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { SKIP_REASON, connect, closeAll, lockSuite, makeAccount, insertJournal, uuidv7 } from './harness.mjs';

describe('ledger grants and PUBLIC (real Postgres)', { skip: SKIP_REASON }, () => {
  let admin;
  let tables = [];
  const firstColumn = {};

  before(async () => {
    // Serialised with the other suite files: constraints.test.mjs holds AccessExclusive locks for seconds, and club_jit has
    // lock_timeout = 50ms (db/roles.sql), so without the lock a denial could surface as 55P03 instead of 42501.
    await lockSuite();
    admin = await connect();
    tables = (await admin.query("select table_name from information_schema.tables where table_schema = 'ledger' and table_type = 'BASE TABLE' order by 1")).rows.map((r) => r.table_name);
    for (const t of tables) {
      firstColumn[t] = (await admin.query("select column_name from information_schema.columns where table_schema = 'ledger' and table_name = $1 and is_identity = 'NO' and is_generated = 'NEVER' order by ordinal_position limit 1", [t])).rows[0].column_name;
    }
  });
  after(closeAll);

  test('the suite sees the ledger tables (a schema that lost them must not pass vacuously)', () => {
    for (const t of ['account', 'journal', 'posting']) assert.ok(tables.includes(t), `ledger.${t} exists, got ${tables.join(', ')}`);
  });

  for (const role of ['club_app', 'club_jit', 'club_readonly']) {
    test(`${role}: UPDATE, DELETE and TRUNCATE on every ledger.* table answer permission denied (42501)`, async () => {
      const c = await connect(role);
      assert.equal((await c.query('select current_user as u')).rows[0].u, role);
      // Without USAGE on the schema every statement would answer 42501 for a different reason; the message names the table.
      const reachable = (await c.query("select has_schema_privilege('ledger', 'USAGE') as u")).rows[0].u;
      if (role !== 'club_readonly') assert.equal(reachable, true, `${role} has USAGE on schema ledger, so the denial below is the table's`);
      for (const t of tables) {
        const col = firstColumn[t];
        for (const sql of [`update ledger.${t} set ${col} = ${col}`, `delete from ledger.${t}`, `truncate ledger.${t}`]) {
          // READ WRITE: club_readonly sessions default to read-only transactions, which would answer 25006 before the privilege check.
          await c.query('begin read write');
          await assert.rejects(c.query(sql), (e) => {
            assert.equal(e.code, '42501', `${role}: ${sql} -> ${e.code} ${e.message}`);
            if (reachable) assert.match(e.message, new RegExp(`permission denied for table ${t}`), `${role}: ${sql} is denied on the table`);
            return true;
          });
          await c.query('rollback');
        }
      }
    });
  }

  test('the service roles can insert into the ledger (the denials above are not a role that cannot reach it)', async () => {
    for (const [role, table] of [['club_app', 'journal'], ['club_app', 'posting'], ['club_app', 'account'], ['club_jit', 'journal'], ['club_jit', 'posting']]) {
      const ok = (await admin.query('select has_table_privilege($1, $2, $3) as ok', [role, `ledger.${table}`, 'INSERT'])).rows[0].ok;
      assert.equal(ok, true, `${role} may INSERT into ledger.${table}`);
    }
  });

  test('information_schema.role_table_grants lists no UPDATE, DELETE or TRUNCATE on ledger.* for any role but the table owner', async () => {
    const r = await admin.query(
      `select g.grantee, g.table_name, g.privilege_type
         from information_schema.role_table_grants g
         join pg_tables t on t.schemaname = g.table_schema and t.tablename = g.table_name
        where g.table_schema = 'ledger' and g.privilege_type in ('UPDATE', 'DELETE', 'TRUNCATE') and g.grantee <> t.tableowner
        order by 1, 2, 3`,
    );
    assert.deepEqual(r.rows, [], `unexpected grants: ${JSON.stringify(r.rows)}`);
    // The owner is the migration role (club_migrator in production, the applying superuser in CI): never a service role.
    const owners = (await admin.query("select distinct tableowner from pg_tables where schemaname = 'ledger'")).rows.map((x) => x.tableowner);
    assert.ok(!owners.some((o) => ['club_app', 'club_jit', 'club_readonly'].includes(o)), `ledger tables owned by ${owners.join(', ')}`);
  });

  test('no column-level UPDATE grant on ledger.* for any role but the table owner (role_table_grants does not show those)', async () => {
    const r = await admin.query(
      `select g.grantee, g.table_name, g.column_name
         from information_schema.column_privileges g
         join pg_tables t on t.schemaname = g.table_schema and t.tablename = g.table_name
        where g.table_schema = 'ledger' and g.privilege_type = 'UPDATE' and g.grantee <> t.tableowner
        order by 1, 2, 3`,
    );
    assert.deepEqual(r.rows, [], `unexpected column grants: ${JSON.stringify(r.rows)}`);
  });

  test('nothing in any schema is granted to PUBLIC (relations, sequences, schemas, types, the database)', async () => {
    // Functions have their own tests below (T-1205): PostgreSQL gives PUBLIC EXECUTE on every new function unless revoked.
    const q = async (sql) => (await admin.query(sql)).rows.map((r) => r.what);
    const system = "('pg_catalog', 'information_schema', 'pg_toast')";
    const found = [
      ...(await q(`select n.nspname || '.' || c.relname || ' (' || a.privilege_type || ')' as what from pg_class c join pg_namespace n on n.oid = c.relnamespace, aclexplode(c.relacl) a where a.grantee = 0 and n.nspname not in ${system} and n.nspname not like 'pg_temp%' and n.nspname not like 'pg_toast%'`)),
      ...(await q(`select 'schema ' || n.nspname || ' (' || a.privilege_type || ')' as what from pg_namespace n, aclexplode(n.nspacl) a where a.grantee = 0 and n.nspname not in ${system}`)),
      ...(await q(`select 'type ' || n.nspname || '.' || t.typname || ' (' || a.privilege_type || ')' as what from pg_type t join pg_namespace n on n.oid = t.typnamespace, aclexplode(t.typacl) a where a.grantee = 0 and n.nspname not in ${system}`)),
      ...(await q(`select 'database ' || d.datname || ' (' || a.privilege_type || ')' as what from pg_database d, aclexplode(d.datacl) a where a.grantee = 0 and d.datname = current_database()`)),
      ...(await q(`select table_schema || '.' || table_name || ' (' || privilege_type || ')' as what from information_schema.role_table_grants where grantee = 'PUBLIC' and table_schema not in ${system}`)),
    ];
    assert.deepEqual(found, [], `granted to PUBLIC: ${found.join(', ')}`);
  });

  // Functions (T-1205): PostgreSQL gives PUBLIC EXECUTE on every new function, so ledger/NNNN_revoke_public_execute.sql revokes it from the
  // existing ones and alters the default privileges for club_migrator (also db/roles.sql) and for the migrating role (CI's superuser).
  // The allowlist is therefore empty, and trigger functions are no longer exempt.
  const PUBLIC_EXECUTE_ALLOWLIST = new Set([]);
  const SYSTEM = "('pg_catalog', 'information_schema', 'pg_toast')";

  test('no function, trigger functions included, is executable by PUBLIC, and a SECURITY DEFINER one never is', async () => {
    const r = await admin.query(
      `select n.nspname || '.' || p.proname as name, p.prosecdef
         from pg_proc p
         join pg_namespace n on n.oid = p.pronamespace
        where n.nspname not in ${SYSTEM} and n.nspname not like 'pg_temp%'
          and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')
          and has_function_privilege('public', p.oid, 'EXECUTE')
        order by 1`,
    );
    const definer = r.rows.filter((f) => f.prosecdef).map((f) => f.name);
    assert.deepEqual(definer, [], `SECURITY DEFINER functions executable by PUBLIC: ${definer.join(', ')}`);
    const unlisted = r.rows.filter((f) => !PUBLIC_EXECUTE_ALLOWLIST.has(f.name)).map((f) => f.name);
    assert.deepEqual(unlisted, [], `functions executable by PUBLIC: ${unlisted.join(', ')}`);
    // Not vacuous: the five functions of the migrations exist.
    const names = (await admin.query(`select n.nspname || '.' || p.proname as name from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname in ('ledger', 'ops', 'org')`)).rows.map((x) => x.name);
    for (const f of ['ledger.assert_balanced', 'ops.workflow_marker_delete_guard', 'ops.request_link_guard', 'org.balance_band', 'org.staff_idp_link_unlink_once']) {
      assert.ok(names.includes(f), `${f} exists`);
    }
  });

  /** The role that ran the migrations (club_migrator in production, the applying superuser in CI): the owner of ledger.assert_balanced. */
  async function migratingRole() {
    return (await admin.query(`select proowner::regrole::text as r from pg_proc where oid = 'ledger.assert_balanced()'::regprocedure`)).rows[0].r;
  }

  test('pg_default_acl revokes PUBLIC EXECUTE on functions for club_migrator and for the migrating role', async () => {
    const owner = await migratingRole();
    for (const role of new Set(['club_migrator', owner])) {
      const rows = (await admin.query(
        `select a.grantee, a.privilege_type
           from pg_default_acl d, aclexplode(d.defaclacl) a
          where d.defaclobjtype = 'f' and d.defaclnamespace = 0 and d.defaclrole = $1::regrole`,
        [role],
      )).rows;
      const entries = (await admin.query(`select count(*)::int as n from pg_default_acl where defaclobjtype = 'f' and defaclnamespace = 0 and defaclrole = $1::regrole`, [role])).rows[0].n;
      assert.equal(entries, 1, `${role} has a global function entry in pg_default_acl`);
      assert.deepEqual(rows.filter((x) => Number(x.grantee) === 0), [], `${role}'s function defaults grant nothing to PUBLIC: ${JSON.stringify(rows)}`);
    }
  });

  test('a function the migrating role creates now is not executable by PUBLIC (rolled back)', async () => {
    const owner = await migratingRole();
    const c = await connect();
    await c.query('begin');
    try {
      await c.query(`set local role ${owner}`);
      await c.query(`create function ops.t1205_probe() returns integer language sql immutable as 'select 1'`);
      const ok = (await c.query(`select has_function_privilege('public', 'ops.t1205_probe()', 'EXECUTE') as ok`)).rows[0].ok;
      assert.equal(ok, false, 'PUBLIC cannot EXECUTE a new function');
    } finally {
      await c.query('rollback');
    }
  });

  test('the grant list: org.balance_band(bigint) to club_app only', async () => {
    const expected = { club_app: true, club_jit: false, club_readonly: false, public: false };
    for (const [role, want] of Object.entries(expected)) {
      const ok = (await admin.query(`select has_function_privilege($1, 'org.balance_band(bigint)', 'EXECUTE') as ok`, [role])).rows[0].ok;
      assert.equal(ok, want, `${role} EXECUTE on org.balance_band(bigint)`);
    }
    // The ACL itself: besides the owner (the migrating role), club_app is the only grantee, and nobody holds EXECUTE through PUBLIC.
    const acl = (await admin.query(
      `select case when a.grantee = 0 then 'PUBLIC' else a.grantee::regrole::text end as grantee
         from pg_proc p, aclexplode(p.proacl) a
        where p.oid = 'org.balance_band(bigint)'::regprocedure and a.privilege_type = 'EXECUTE' and a.grantee <> p.proowner
        order by 1`,
    )).rows.map((x) => x.grantee);
    assert.deepEqual(acl, ['club_app'], `EXECUTE on org.balance_band(bigint) is held by ${acl.join(', ')}`);
    const app = await connect('club_app');
    assert.equal((await app.query('select org.balance_band(42000) as band')).rows[0].band, 'ok');
  });

  test('a role with USAGE on schema org but no grant is denied by the function itself (rolled back)', async () => {
    // club_jit has no USAGE on org, so its 42501 would be the schema's; a scratch role with USAGE isolates the function's ACL.
    const c = await connect();
    await c.query('begin');
    try {
      await c.query('create role t1205_probe nologin');
      await c.query('grant usage on schema org to t1205_probe');
      await c.query('set local role t1205_probe');
      await assert.rejects(c.query('select org.balance_band(42000)'), (e) => {
        assert.equal(e.code, '42501', `${e.code} ${e.message}`);
        assert.match(e.message, /permission denied for function balance_band/);
        assert.doesNotMatch(e.message, /schema/);
        return true;
      });
    } finally {
      await c.query('rollback');
    }
  });

  test('identity.social_flow: club_app may select, insert, delete and update only what the flow changes; no other service role reaches it (T-1914)', async () => {
    for (const [role, want] of Object.entries({ club_app: ['DELETE', 'INSERT', 'SELECT'], club_jit: [], club_readonly: [] })) {
      const held = [];
      for (const p of ['DELETE', 'INSERT', 'SELECT', 'TRUNCATE', 'UPDATE']) {
        if ((await admin.query(`select has_table_privilege($1, 'identity.social_flow', $2) as ok`, [role, p])).rows[0].ok) held.push(p);
      }
      assert.deepEqual(held, want, `${role} on identity.social_flow`);
    }
    const updatable = (await admin.query(
      `select column_name from information_schema.column_privileges where table_schema = 'identity' and table_name = 'social_flow' and grantee = 'club_app' and privilege_type = 'UPDATE' order by 1`,
    )).rows.map((x) => x.column_name);
    assert.deepEqual(updatable, ['code_expires_at', 'code_hash', 'refresh_token_sealed', 'state_taken_at', 'subject', 'wrong_verifiers']);
  });

  test('identity.end_social_link is SECURITY DEFINER with a pinned search_path, executable by club_app only, and ops.external_ref gives no DELETE (T-1914)', async () => {
    const fn = 'identity.end_social_link(uuid, text, bytea, boolean)';
    for (const [role, want] of Object.entries({ club_app: true, club_jit: false, club_readonly: false, public: false })) {
      const ok = (await admin.query(`select has_function_privilege($1, $2, 'EXECUTE') as ok`, [role, fn])).rows[0].ok;
      assert.equal(ok, want, `${role} EXECUTE on ${fn}`);
    }
    const p = (await admin.query(`select prosecdef, proconfig from pg_proc where oid = $1::regprocedure`, [fn])).rows[0];
    assert.equal(p.prosecdef, true);
    assert.deepEqual(p.proconfig, ['search_path=pg_catalog, pg_temp']);
    for (const role of ['club_app', 'club_jit', 'club_readonly']) {
      const ok = (await admin.query(`select has_table_privilege($1, 'ops.external_ref', 'DELETE') as ok`, [role])).rows[0].ok;
      assert.equal(ok, false, `${role} has no DELETE on ops.external_ref`);
    }
  });

  test('trigger functions still fire with EXECUTE revoked: an unbalanced journal is refused as club_app', async () => {
    const app = await connect('club_app');
    await app.query('begin');
    const account = await makeAccount(app);
    await insertJournal(app, { key: `t1205-unbalanced-${uuidv7()}`, postings: [[account, 100n]] });
    await assert.rejects(app.query('commit'), (e) => {
      assert.notEqual(e.code, '42501', `the trigger ran, not a privilege check: ${e.message}`);
      assert.match(e.message, /UNBALANCED journal/);
      return true;
    });
  });

  test('trigger functions still fire with EXECUTE revoked: a write-once workflow marker delete is refused as club_app', async () => {
    const app = await connect('club_app');
    await app.query('begin');
    try {
      const subject = uuidv7();
      await app.query(`insert into ops.workflow_marker (kind, subject_id, value) values ('t1205_write_once', $1, 'x')`, [subject]);
      await assert.rejects(app.query(`delete from ops.workflow_marker where kind = 't1205_write_once' and subject_id = $1`, [subject]), (e) => {
        assert.notEqual(e.code, '42501', `the guard ran, not a privilege check: ${e.message}`);
        assert.match(e.message, /only a failed-owner marker may be deleted/);
        return true;
      });
    } finally {
      await app.query('rollback');
    }
  });

  test('help message markers: club_app deletes one 12 months old and is refused a younger one (T-2131)', async () => {
    const app = await connect('club_app');
    await app.query('begin');
    try {
      const put = (kind, subject, age) => app.query(`insert into ops.workflow_marker (kind, subject_id, value, created_at) values ($1, $2, 'x', now() - $3::interval)`, [kind, subject, age]);
      const del = (subject) => app.query('delete from ops.workflow_marker where subject_id = $1', [subject]);
      const old = uuidv7();
      const young = uuidv7();
      for (const kind of ['help_message', 'help_message_sent']) {
        await put(kind, old, '12 months 1 day');
        await put(kind, young, '11 months 27 days');
      }
      assert.equal((await del(old)).rowCount, 2);
      await assert.rejects(del(young), (e) => {
        assert.notEqual(e.code, '42501', `the guard ran, not a privilege check: ${e.message}`);
        assert.match(e.message, /a help message marker may be deleted only after 12 months/);
        return true;
      });
    } finally {
      await app.query('rollback');
    }
  });
});
