// TST-DB-PROBE on a real Postgres (T-0099): the probes of the desktop handoff results (handoff/done/*.md) for the ledger, billing and
// addons migrations, as regression tests. Each result ran `psql -c` statements as a role and a person read the outcome; here the same
// statements run as the same role (SET LOCAL ROLE on a superuser connection, the same privilege checks as in grants.test.mjs) and
// the outcome is asserted: rows affected, rows returned, SQLSTATE and constraint name or message.
//
//  - db/it/probes/<handoff name>.sql, one file per source handoff, statements only. Directives are comments:
//      -- case: <title>            starts a test case: one transaction, rolled back at the end, so cases share no rows
//      -- role: <name>             the role of the following statements (club_app, club_jit, club_readonly, or superuser, the default)
//      -- expect: ok [N]          the next statement succeeds (and affects N rows)
//      -- expect: error CODE [constraint=NAME] [message=TEXT]   it fails with that SQLSTATE (and constraint, or message containing TEXT)
//      -- expect: rows [[...]]    it returns exactly these rows, as JSON arrays of text (cast in the SQL)
//    A failing statement runs inside a savepoint, so the case goes on, as each statement of the handoff ran alone against the
//    committed state of the earlier ones. The statement after `-- expect` ends at the first line that ends with `;`.
//  - The probes that need two live connections (a lock wait, a conflict, SKIP LOCKED, a snapshot) cannot run in one rolled-back
//    transaction: they are written in this file (section "two sessions"), with unique ids per run, and wait on pg_stat_activity
//    instead of the handoffs' sleeps. They commit rows and leave them, like races.test.mjs.
//  - Not ported (T-0099): migrations-applied counts, atlas hash and lint, Docker, the vitest runs the handoffs also did
//    (apps/api jit.pg.test.ts and memberships.pg.test.ts drive the app) and the superseded T-0768-workflow-marker-apply.md.
// Needs TEST_PG_URL (see harness.mjs); skipped without it.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { SKIP_REASON, connect, closeAll, lockSuite, uuidv7 } from './harness.mjs';

const PROBES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'probes');

/** The cases of one fixture: { title, steps: [{ role, expect, sql }] }. */
export function parseProbe(text) {
  const cases = [];
  let current;
  let role = 'superuser';
  let expectation = { kind: 'ok' };
  let buffer = [];
  for (const line of text.split('\n')) {
    const directive = /^--\s*(case|role|expect):\s*(.*)$/.exec(line);
    if (directive && buffer.length === 0) {
      const [, key, value] = directive;
      if (key === 'case') {
        current = { title: value.trim(), steps: [] };
        cases.push(current);
        role = 'superuser';
        expectation = { kind: 'ok' };
      } else if (key === 'role') {
        role = value.trim();
      } else {
        expectation = parseExpect(value.trim());
      }
      continue;
    }
    if (line.startsWith('--') || (buffer.length === 0 && line.trim() === '')) continue;
    buffer.push(line);
    if (line.trimEnd().endsWith(';')) {
      assert.ok(current, 'a statement before the first -- case:');
      current.steps.push({ role, expect: expectation, sql: buffer.join('\n') });
      buffer = [];
      expectation = { kind: 'ok' };
    }
  }
  assert.equal(buffer.length, 0, `unterminated statement: ${buffer.join(' ')}`);
  return cases;
}

function parseExpect(value) {
  let m = /^ok(?:\s+(\d+))?$/.exec(value);
  if (m) return { kind: 'ok', ...(m[1] === undefined ? {} : { rowCount: Number(m[1]) }) };
  m = /^error\s+(\w{5})(?:\s+constraint=(\S+))?(?:\s+message=(.*))?$/.exec(value);
  if (m) return { kind: 'error', code: m[1], ...(m[2] ? { constraint: m[2] } : {}), ...(m[3] ? { message: m[3] } : {}) };
  m = /^rows\s+(.*)$/.exec(value);
  if (m) return { kind: 'rows', rows: JSON.parse(m[1]) };
  throw new Error(`unknown expectation: ${value}`);
}

async function runCase(client, c, label) {
  await client.query('begin');
  try {
    for (const [i, step] of c.steps.entries()) {
      const where = `${label} step ${i + 1}: ${step.sql.slice(0, 90).replace(/\s+/g, ' ')}`;
      await client.query('reset role');
      if (step.role !== 'superuser') await client.query(`set local role ${step.role}`);
      await client.query('savepoint probe');
      let result;
      let error;
      try {
        result = await client.query({ text: step.sql, rowMode: 'array' });
      } catch (e) {
        error = e;
        await client.query('rollback to savepoint probe');
      }
      if (step.expect.kind === 'error') {
        assert.ok(error, `${where}: expected SQLSTATE ${step.expect.code}, the statement succeeded`);
        assert.equal(error.code, step.expect.code, `${where}: ${error.message}`);
        if (step.expect.constraint) assert.equal(error.constraint, step.expect.constraint, `${where}: ${error.message}`);
        if (step.expect.message) assert.ok(error.message.includes(step.expect.message), `${where}: message was ${error.message}`);
      } else {
        assert.equal(error, undefined, `${where}: ${error?.code} ${error?.message}`);
        if (step.expect.kind === 'rows') assert.deepEqual(result.rows, step.expect.rows, where);
        if (step.expect.rowCount !== undefined) assert.equal(result.rowCount, step.expect.rowCount, where);
      }
      await client.query('release savepoint probe');
    }
  } finally {
    await client.query('rollback');
    await client.query('reset role');
  }
}

describe('handoff probes: one rolled-back transaction per case (real Postgres)', { skip: SKIP_REASON }, () => {
  let admin;
  before(async () => {
    await lockSuite();
    admin = await connect();
  });
  after(closeAll);

  for (const file of fs.existsSync(PROBES) ? fs.readdirSync(PROBES).filter((f) => f.endsWith('.sql')).sort() : []) {
    const handoff = file.replace(/\.sql$/, '');
    const cases = parseProbe(fs.readFileSync(path.join(PROBES, file), 'utf8'));
    for (const c of cases) {
      test(`${handoff}.md: ${c.title}`, async () => runCase(admin, c, handoff));
    }
  }
});

// ---- two sessions ---------------------------------------------------------------------------------------------------------

const scalar = async (c, sql, params = []) => (await c.query(sql, params)).rows[0].v;
const settle = (p) => p.then((value) => ({ value }), (error) => ({ error }));
const hex32 = () => crypto.randomBytes(32);

/** Resolves once `pid`'s backend waits for a lock (seen from `admin`): the second session really contends with the first. */
async function waitingOnLock(admin, pid) {
  for (let i = 0; i < 400; i += 1) {
    if ((await scalar(admin, "select wait_event_type = 'Lock' as v from pg_stat_activity where pid = $1", [pid])) === true) return;
    await sleep(25);
  }
  assert.fail(`backend ${pid} never waited for a lock`);
}

const isolation = (c) => scalar(c, "select current_setting('transaction_isolation') as v");
const pidOf = (c) => scalar(c, 'select pg_backend_pid() as v');

const INVITE_INSERT = `insert into ops.recipient_invite (id, sender_party_id, phone_index, phone_sealed, status, created_at, expires_at, updated_at)
  values ($1, $2, $3, decode('01', 'hex'), 'open', now(), now() + interval '14 days', now())`;

describe('handoff probes: two sessions (real Postgres)', { skip: SKIP_REASON }, () => {
  let admin;
  before(async () => {
    await lockSuite();
    admin = await connect();
  });
  after(closeAll);

  const pair = async () => {
    const [a, b] = [await connect('club_app'), await connect('club_app')];
    return { a, b, pidB: await pidOf(b) };
  };

  // ---- T-0064: club_jit -------------------------------------------------------------------------------------------------

  // table -> privileges club_jit holds on it (S select, I insert, U update); anything not listed holds none, and nothing holds D.
  const JIT = {
    'cards.card': 'S', 'cards.card_token': 'S',
    'ledger.account': 'S', 'ledger.journal': 'SI', 'ledger.posting': 'SI',
    'ops.account_balance': 'SIU', 'ops.fx_rate': 'S', 'ops.flag_state': 'S',
    'agent.pending_intent': 'SIU',
    'billing.membership': 'S', 'billing.plan_version': 'S', 'billing.entitlement_usage': 'SIU', 'billing.entitlement_consumption': 'SI',
  };
  const PRIV = { S: 'select', I: 'insert', U: 'update', D: 'delete' };

  test('T-0064-jit-grants.md: club_jit holds exactly the owner-approved privileges on every table and sequence, and no DELETE anywhere', async () => {
    const tables = (await admin.query("select schemaname || '.' || tablename as t from pg_tables where schemaname not in ('pg_catalog','information_schema') order by 1")).rows.map((r) => r.t);
    const wrong = [];
    for (const t of tables) {
      const got = [];
      for (const k of Object.keys(PRIV)) if (await scalar(admin, 'select has_table_privilege($1, $2, $3) as v', ['club_jit', t, PRIV[k]])) got.push(k);
      const want = (JIT[t] ?? '').split('').sort().join('');
      if (got.sort().join('') !== want) wrong.push({ table: t, got: got.sort().join(''), want });
    }
    assert.deepEqual(wrong, []);
    for (const t of Object.keys(JIT)) assert.ok(tables.includes(t), `${t} is in the matrix but no longer exists`);
    for (const { s } of (await admin.query("select schemaname || '.' || sequencename as s from pg_sequences")).rows) {
      assert.equal(await scalar(admin, "select has_sequence_privilege('club_jit', $1, 'usage') as v", [s]), false, `club_jit has USAGE on ${s}`);
    }
  });

  test('T-0064-jit-grants.md: club_jit is refused each of the six forbidden statements with 42501', async () => {
    const jit = await connect('club_jit');
    assert.equal(await scalar(jit, 'select current_user as v'), 'club_jit');
    for (const sql of [
      'update ledger.posting set amount_minor = 0',
      'delete from ledger.journal',
      'insert into ledger.account (id) values ($1)',
      "update ledger.account set currency = 'USD'",
      'select 1 from identity.user_account limit 1',
      'update ops.flag_state set value = true',
    ]) {
      const e = (await settle(jit.query(sql, sql.includes('$1') ? [uuidv7()] : []))).error;
      assert.equal(e?.code, '42501', `${sql}: ${e?.message}`);
    }
  });

  // ---- T-0687: ops.outbox -----------------------------------------------------------------------------------------------

  test('T-0687-outbox-attempts.md: attempts is integer not null default 0 and last_error_class is nullable text', async () => {
    const rows = (await admin.query("select column_name::text, data_type::text, is_nullable::text, column_default::text from information_schema.columns where table_schema = 'ops' and table_name = 'outbox' and column_name in ('attempts', 'last_error_class') order by 1")).rows;
    assert.deepEqual(rows.map((r) => Object.values(r)), [['attempts', 'integer', 'NO', '0'], ['last_error_class', 'text', 'YES', null]]);
  });

  test('T-0687-outbox-attempts.md: two claimers with FOR UPDATE SKIP LOCKED take different rows', async () => {
    const aggregateId = uuidv7();
    const { a, b } = await pair();
    await admin.query("insert into ops.outbox (aggregate, aggregate_id, type, payload) select 'test', $1, 'claim.' || g, '{}' from generate_series(1, 4) g", [aggregateId]);
    const claim = (c) => c.query("select id::text from ops.outbox where aggregate_id = $1 and published_at is null order by ops.outbox.id limit 2 for update skip locked", [aggregateId]);
    try {
      await a.query('begin');
      await b.query('begin');
      const first = (await claim(a)).rows.map((r) => r.id);
      const second = (await claim(b)).rows.map((r) => r.id);
      assert.equal(first.length, 2);
      assert.equal(second.length, 2);
      assert.equal(new Set([...first, ...second]).size, 4, 'the second claimer took a row the first holds');
      assert.equal(await scalar(admin, 'select count(*)::int as v from ops.outbox where aggregate_id = $1 and published_at is null', [aggregateId]), 4);
    } finally {
      await a.query('rollback');
      await b.query('rollback');
      await admin.query('delete from ops.outbox where aggregate_id = $1', [aggregateId]);
    }
  });

  test('T-0687-outbox-attempts.md: after a failed statement, the transaction is aborted (25P02) until a rollback to the savepoint, then an update commits', async () => {
    const aggregateId = uuidv7();
    await admin.query('begin');
    try {
      const id = await scalar(admin, "insert into ops.outbox (aggregate, aggregate_id, type, payload) values ('test', $1, 'attempt', '{}') returning id::text as v", [aggregateId]);
      await admin.query('savepoint outbox_msg');
      const bad = await settle(admin.query("insert into ops.outbox (aggregate, aggregate_id, type, payload) values (null, $1, 'bad', '{}')", [aggregateId]));
      assert.equal(bad.error?.code, '23502');
      const aborted = await settle(admin.query('update ops.outbox set attempts = attempts + 1 where id = $1', [id]));
      assert.equal(aborted.error?.code, '25P02');
      await admin.query('rollback to savepoint outbox_msg');
      await admin.query("update ops.outbox set attempts = attempts + 1, last_error_class = 'ConstraintError' where id = $1", [id]);
      const row = (await admin.query('select attempts::int as attempts, last_error_class from ops.outbox where id = $1', [id])).rows[0];
      assert.deepEqual(row, { attempts: 1, last_error_class: 'ConstraintError' });
    } finally {
      await admin.query('rollback');
    }
  });

  // ---- T-1104: recipient invites ----------------------------------------------------------------------------------------

  test('T-1104-recipient-invite.md: two invites by one sender at once, with the sender lock: the second waits, finds the first and inserts nothing', async () => {
    const { a, b, pidB } = await pair();
    const [sender, phone] = [uuidv7(), hex32()];
    const lock = "select pg_advisory_xact_lock(hashtextextended('recipient-invite:' || $1::text, 0))";
    const guarded = `${INVITE_INSERT.replace('values (', 'select ').replace(/\)$/, '')} where not exists (select 1 from ops.recipient_invite where sender_party_id = $2 and phone_index = $3 and status in ('open', 'claimable'))`;
    await a.query('begin');
    await b.query('begin');
    assert.equal(await isolation(a), 'read committed');
    assert.equal(await isolation(b), 'read committed');
    await a.query(lock, [sender]);
    const waiting = settle(b.query(lock, [sender]));
    await waitingOnLock(admin, pidB);
    assert.equal((await a.query(guarded, [uuidv7(), sender, phone])).rowCount, 1);
    await a.query('commit');
    assert.equal((await waiting).error, undefined);
    assert.equal((await b.query(guarded, [uuidv7(), sender, phone])).rowCount, 0);
    await b.query('commit');
    assert.equal(await scalar(admin, "select count(*)::int as v from ops.recipient_invite where sender_party_id = $1 and status in ('open', 'claimable')", [sender]), 1);
  });

  test('T-1104-recipient-invite.md: without the lock the unique index recipient_invite_live is the backstop (23505 for the second)', async () => {
    const { a, b, pidB } = await pair();
    const [sender, phone] = [uuidv7(), hex32()];
    await a.query('begin');
    await b.query('begin');
    assert.equal((await a.query(INVITE_INSERT, [uuidv7(), sender, phone])).rowCount, 1);
    const second = settle(b.query(INVITE_INSERT, [uuidv7(), sender, phone]));
    await waitingOnLock(admin, pidB);
    await a.query('commit');
    const { error } = await second;
    assert.equal(error?.code, '23505');
    assert.equal(error?.constraint, 'recipient_invite_live');
    await b.query('rollback');
  });

  test('T-1104-recipient-invite.md: a claim race on one claimable invite: one claim and one history row, the other updates nothing', async () => {
    const { a, b, pidB } = await pair();
    const id = uuidv7();
    await a.query("insert into ops.recipient_invite (id, sender_party_id, phone_index, phone_sealed, status, recipient_party_id, created_at, expires_at, updated_at) values ($1, $2, $3, decode('01', 'hex'), 'claimable', $4, now(), now() + interval '14 days', now())", [id, uuidv7(), hex32(), uuidv7()]);
    const claim = `with won as (update ops.recipient_invite set status = 'claimed', phone_sealed = null, updated_at = now() where id = $1 and status = 'claimable' returning id)
      insert into ops.recipient_invite_event (invite_id, from_status, to_status, at) select id, 'claimable', 'claimed', now() from won`;
    await a.query('begin');
    await b.query('begin');
    assert.equal(await isolation(b), 'read committed');
    assert.equal((await a.query(claim, [id])).rowCount, 1);
    const second = settle(b.query(claim, [id]));
    await waitingOnLock(admin, pidB);
    await a.query('commit');
    assert.equal((await second).value?.rowCount, 0);
    await b.query('commit');
    assert.deepEqual((await admin.query("select to_status::text, count(*)::int as n from ops.recipient_invite_event where invite_id = $1 group by to_status", [id])).rows, [{ to_status: 'claimed', n: 1 }]);
    assert.deepEqual((await admin.query('select status::text, (phone_sealed is null) as sealed_cleared from ops.recipient_invite where id = $1', [id])).rows, [{ status: 'claimed', sealed_cleared: true }]);
  });

  // ---- T-1105: transfer recipient context -------------------------------------------------------------------------------

  test('T-1105-send-context.md: a replay race, insert on conflict do nothing from two sessions: the first context stands, the second adds nothing', async () => {
    const { a, b, pidB } = await pair();
    const transfer = uuidv7();
    await admin.query("insert into ops.transfer (id, idempotency_key, kind, from_party_id, to_party_id, amount_minor, currency, state, market) values ($1, $2, 'p2p', $3, $4, 100, 'ILS', 'created', 'IL')", [transfer, `it-probe-${transfer}`, uuidv7(), uuidv7()]);
    const insert = 'insert into ops.transfer_recipient_context (transfer_id, category, israel_connection, created_at) values ($1, $2, $3, now()) on conflict (transfer_id) do nothing';
    await a.query('begin');
    await b.query('begin');
    assert.equal(await isolation(b), 'read committed');
    assert.equal((await a.query(insert, [transfer, 'soldier', Buffer.from([0x0a])])).rowCount, 1);
    const second = settle(b.query(insert, [transfer, 'rabbi', Buffer.from([0x0b])]));
    await waitingOnLock(admin, pidB);
    await a.query('commit');
    assert.equal((await second).value?.rowCount, 0);
    await b.query('commit');
    assert.deepEqual((await admin.query("select category::text, encode(israel_connection, 'hex') as statement from ops.transfer_recipient_context where transfer_id = $1", [transfer])).rows, [{ category: 'soldier', statement: '0a' }]);
  });

  // ---- T-1109: request links --------------------------------------------------------------------------------------------

  const LINK_INSERT = `insert into ops.request_link (id, requester_party_id, token_hash, amount_minor, currency, status, created_at, expires_at, updated_at)
    select $1::uuid, $2::uuid, decode(md5($1::uuid::text) || md5($1::uuid::text), 'hex'), 100, 'ILS', 'open', now(), now() + interval '14 days', now()
    where (select count(*) from ops.request_link where requester_party_id = $2::uuid and created_at > now() - interval '24 hours') < 10`;
  const nineLinks = (requester) => admin.query(`insert into ops.request_link (id, requester_party_id, token_hash, amount_minor, currency, status, created_at, expires_at, updated_at)
    select gen_random_uuid(), $1::uuid, decode(md5($1::uuid::text || i) || md5($1::uuid::text || i), 'hex'), 100, 'ILS', 'open', now(), now() + interval '14 days', now() from generate_series(1, 9) i`, [requester]);

  test('T-1109-request-link.md: two creates at the cap of 10 with the requester lock: the second waits, counts the first and inserts nothing', async () => {
    const { a, b, pidB } = await pair();
    const requester = uuidv7();
    await nineLinks(requester);
    const lock = "select pg_advisory_xact_lock(hashtextextended('request-link:' || $1::text, 0))";
    await a.query('begin');
    await b.query('begin');
    assert.equal(await isolation(a), 'read committed');
    await a.query(lock, [requester]);
    const waiting = settle(b.query(lock, [requester]));
    await waitingOnLock(admin, pidB);
    assert.equal((await a.query(LINK_INSERT, [uuidv7(), requester])).rowCount, 1);
    await a.query('commit');
    assert.equal((await waiting).error, undefined);
    assert.equal((await b.query(LINK_INSERT, [uuidv7(), requester])).rowCount, 0);
    await b.query('commit');
    assert.equal(await scalar(admin, 'select count(*)::int as v from ops.request_link where requester_party_id = $1', [requester]), 10);
  });

  test('T-1109-request-link.md: the same race without the lock overshoots the cap (11 links), which is what the lock is for', async () => {
    const { a, b } = await pair();
    const requester = uuidv7();
    await nineLinks(requester);
    await a.query('begin');
    await b.query('begin');
    assert.equal((await a.query(LINK_INSERT, [uuidv7(), requester])).rowCount, 1);
    assert.equal((await b.query(LINK_INSERT, [uuidv7(), requester])).rowCount, 1);
    await a.query('commit');
    await b.query('commit');
    assert.equal(await scalar(admin, 'select count(*)::int as v from ops.request_link where requester_party_id = $1', [requester]), 11);
  });

  test('T-1109-request-link.md: two claims of one open link: the second waits on the row lock, finds it claimed, creates no request', async () => {
    const { a, b, pidB } = await pair();
    const [link, requester, payerA, payerB] = [uuidv7(), uuidv7(), uuidv7(), uuidv7()];
    await a.query("insert into ops.request_link (id, requester_party_id, token_hash, amount_minor, currency, status, created_at, expires_at, updated_at) values ($1, $2, $3, 900, 'ILS', 'open', now(), now() + interval '14 days', now())", [link, requester, hex32()]);
    const key = `request-link:${link}:claim`;
    const claim = (request, payer) => `with l as (select id from ops.request_link where id = '${link}' and status = 'open' for update),
      pr as (insert into ops.payment_request (id, idempotency_key, requester_party_id, payer_party_id, amount_minor, currency, status, created_at, expires_at, updated_at) select '${request}', '${key}', '${requester}', '${payer}', 900, 'ILS', 'open', now(), now() + interval '14 days', now() from l returning id)
      update ops.request_link set status = 'claimed', payment_request_id = (select id from pr), claimed_by_party_id = '${payer}', updated_at = now() where id in (select id from l) and status = 'open'`;
    await a.query('begin');
    await b.query('begin');
    assert.equal(await isolation(b), 'read committed');
    assert.equal((await a.query(claim(uuidv7(), payerA))).rowCount, 1);
    const second = settle(b.query(claim(uuidv7(), payerB)));
    await waitingOnLock(admin, pidB);
    await a.query('commit');
    assert.equal((await second).value?.rowCount, 0);
    await b.query('commit');
    assert.deepEqual((await admin.query('select status::text, claimed_by_party_id::text as by, (select count(*)::int from ops.payment_request where idempotency_key = $2) as requests from ops.request_link where id = $1', [link, key])).rows, [{ status: 'claimed', by: payerA, requests: 1 }]);
  });

  // ---- T-1135: invite hardening -----------------------------------------------------------------------------------------

  const WITHHOLD = `insert into ops.recipient_invite (id, sender_party_id, phone_index, phone_sealed, status, text_withheld, created_at, expires_at, updated_at)
    select $1, $2, $3, decode('01', 'hex'), 'open', case when (select count(distinct sender_party_id) from ops.recipient_invite where phone_index = $3 and created_at > now() - interval '7 days' and text_withheld is null and sender_party_id <> $2) >= 3 then 'phone_cap' end, now(), now() + interval '14 days', now()`;
  const twoSenders = async (phone) => {
    const ids = [uuidv7(), uuidv7()];
    for (const id of ids) await admin.query(INVITE_INSERT, [id, uuidv7(), phone]);
    return ids;
  };
  const withheld = async (phone) => (await admin.query('select id::text, text_withheld from ops.recipient_invite where phone_index = $1 order by created_at, id', [phone])).rows;
  const phoneLock = (phone) => ['select pg_advisory_xact_lock(hashtextextended(\'invite-phone:\' || encode($1::bytea, \'hex\'), 0))', [phone]];

  test('T-1135-invite-hardening.md: the phone cap of 3 holds under the phone lock: the fourth sender, who waited, is held back (phone_cap)', async () => {
    const { a, b, pidB } = await pair();
    const phone = hex32();
    await twoSenders(phone);
    await a.query('begin');
    await b.query('begin');
    assert.equal(await isolation(b), 'read committed');
    await a.query(...phoneLock(phone));
    const waiting = settle(b.query(...phoneLock(phone)));
    await waitingOnLock(admin, pidB);
    assert.equal((await a.query(WITHHOLD, [uuidv7(), uuidv7(), phone])).rowCount, 1);
    await a.query('commit');
    assert.equal((await waiting).error, undefined);
    assert.equal((await b.query(WITHHOLD, [uuidv7(), uuidv7(), phone])).rowCount, 1);
    await b.query('commit');
    assert.deepEqual((await withheld(phone)).map((r) => r.text_withheld), [null, null, null, 'phone_cap']);
  });

  test('T-1135-invite-hardening.md: the same race without the lock texts a fourth sender past the cap of 3', async () => {
    const { a, b } = await pair();
    const phone = hex32();
    await twoSenders(phone);
    await a.query('begin');
    await b.query('begin');
    assert.equal((await a.query(WITHHOLD, [uuidv7(), uuidv7(), phone])).rowCount, 1);
    assert.equal((await b.query(WITHHOLD, [uuidv7(), uuidv7(), phone])).rowCount, 1);
    await a.query('commit');
    await b.query('commit');
    assert.deepEqual((await withheld(phone)).map((r) => r.text_withheld), [null, null, null, null]);
  });

  test('T-1135-invite-hardening.md: under REPEATABLE READ the snapshot predates the lock, so the waiter still counts 2 senders (why READ COMMITTED is required)', async () => {
    const { a, b, pidB } = await pair();
    const phone = hex32();
    await twoSenders(phone);
    const third = uuidv7();
    const fourth = uuidv7();
    await a.query('begin');
    await b.query('begin isolation level repeatable read');
    assert.equal(await isolation(a), 'read committed');
    await a.query(...phoneLock(phone));
    assert.equal(await scalar(b, 'select count(*)::int as v from ops.recipient_invite where phone_index = $1', [phone]), 2);
    const waiting = settle(b.query(...phoneLock(phone)));
    await waitingOnLock(admin, pidB);
    assert.equal((await a.query(WITHHOLD, [uuidv7(), third, phone])).rowCount, 1);
    await a.query('commit');
    assert.equal((await waiting).error, undefined);
    assert.equal(await scalar(b, 'select count(distinct sender_party_id)::int as v from ops.recipient_invite where phone_index = $1 and text_withheld is null and sender_party_id <> $2', [phone, fourth]), 2);
    await b.query('commit');
    assert.deepEqual((await withheld(phone)).map((r) => r.text_withheld), [null, null, null]);
  });

  const expiredLink = async () => {
    const [request, link] = [uuidv7(), uuidv7()];
    const requester = uuidv7();
    const payer = uuidv7();
    await admin.query("insert into ops.payment_request (id, idempotency_key, requester_party_id, payer_party_id, amount_minor, currency, status, created_at, expires_at, updated_at) values ($1, $2, $3, $4, 100, 'ILS', 'open', now(), now() + interval '14 days', now())", [request, `it-probe-${request}`, requester, payer]);
    await admin.query("insert into ops.request_link (id, requester_party_id, token_hash, amount_minor, currency, status, created_at, expires_at, updated_at) values ($1, $2, $3, 5000, 'ILS', 'open', now() - interval '15 days', now() - interval '1 day', now() - interval '15 days')", [link, requester, hex32()]);
    return { request, link, payer };
  };
  const CLAIM_DUE = "update ops.request_link set status = 'claimed', payment_request_id = $2, claimed_by_party_id = $3, updated_at = now() where id = $1 and status = 'open'";

  test('T-1135-invite-hardening.md: the request-link sweep racing a claim, with the outer status = open test: it waits, then skips the claimed link without an error', async () => {
    const { a, b, pidB } = await pair();
    const { request, link, payer } = await expiredLink();
    await a.query('begin');
    await b.query('begin');
    assert.equal((await a.query(CLAIM_DUE, [link, request, payer])).rowCount, 1);
    const sweep = settle(b.query("update ops.request_link set status = 'expired', updated_at = now() where status = 'open' and id in (select id from ops.request_link where status = 'open' and expires_at <= now() order by expires_at limit 500)"));
    await waitingOnLock(admin, pidB);
    await a.query('commit');
    const { value, error } = await sweep;
    assert.equal(error, undefined);
    assert.equal(value.rowCount, 0);
    await b.query('commit');
    assert.equal(await scalar(admin, 'select status::text as v from ops.request_link where id = $1', [link]), 'claimed');
  });

  test('T-1135-invite-hardening.md: the sweep without the outer status test is refused by request_link_guard once the claim commits (what the outer test prevents)', async () => {
    const { a, b, pidB } = await pair();
    const { request, link, payer } = await expiredLink();
    await a.query('begin');
    await b.query('begin');
    assert.equal((await a.query(CLAIM_DUE, [link, request, payer])).rowCount, 1);
    const sweep = settle(b.query("update ops.request_link set status = 'expired', updated_at = now() where id in (select id from ops.request_link where status = 'open' and expires_at <= now() order by expires_at limit 500)"));
    await waitingOnLock(admin, pidB);
    await a.query('commit');
    const { error } = await sweep;
    assert.equal(error?.code, '23514');
    assert.ok(error?.message.includes('is claimed, and a link that has left open never changes'), `got ${error?.code} ${error?.message}`);
    await b.query('rollback');
    assert.equal(await scalar(admin, 'select status::text as v from ops.request_link where id = $1', [link]), 'claimed');
  });

  test('T-1135-invite-hardening.md: the invite sweep racing the sender claim of a claimable invite past its 14 days: the claim stands, the sweep writes no history row', async () => {
    const { a, b, pidB } = await pair();
    const id = uuidv7();
    await admin.query("insert into ops.recipient_invite (id, sender_party_id, phone_index, phone_sealed, status, recipient_party_id, created_at, expires_at, updated_at) values ($1, $2, $3, decode('01', 'hex'), 'claimable', $4, now() - interval '15 days', now() - interval '1 day', now() - interval '15 days')", [id, uuidv7(), hex32(), uuidv7()]);
    const claim = `with won as (update ops.recipient_invite set status = 'claimed', phone_sealed = null, updated_at = now() where id = $1 and status = 'claimable' returning id)
      insert into ops.recipient_invite_event (invite_id, from_status, to_status, at) select id, 'claimable', 'claimed', now() from won`;
    const sweep = `with won as (update ops.recipient_invite set status = 'expired', phone_sealed = null, updated_at = now() where id = $1 and status in ('open', 'claimable') returning id)
      insert into ops.recipient_invite_event (invite_id, from_status, to_status, at) select id, 'claimable', 'expired', now() from won`;
    await a.query('begin');
    await b.query('begin');
    assert.equal((await a.query(claim, [id])).rowCount, 1);
    const swept = settle(b.query(sweep, [id]));
    await waitingOnLock(admin, pidB);
    await a.query('commit');
    assert.equal((await swept).value?.rowCount, 0);
    await b.query('commit');
    assert.deepEqual((await admin.query('select to_status::text, count(*)::int as n from ops.recipient_invite_event where invite_id = $1 group by to_status', [id])).rows, [{ to_status: 'claimed', n: 1 }]);
    assert.deepEqual((await admin.query('select status::text, (phone_sealed is null) as sealed_cleared from ops.recipient_invite where id = $1', [id])).rows, [{ status: 'claimed', sealed_cleared: true }]);
  });
});
