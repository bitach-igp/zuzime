// T-2071: the runbook for a stuck phone number (RUN-18) and the turn-on condition of `wallet.perDiem`. The audit actions, routes, reasons,
// wait time, tables and columns the runbook names are the ones the code and the migrations have. Node only:
// `node --test tools/runbook-stuck-number-doc.test.mjs`. It reads files and nothing else.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const read = (p) => readFileSync(ROOT + p, 'utf8');

const RUN_FILE = 'docs/runbooks/RUN-18-stuck-phone-number.md';
const release = () => read('apps/api/src/admin/mobile-release.ts');
const service = () => read('apps/api/src/wallet/member-accounts.ts');
const sqlBlocks = (t) => [...t.matchAll(/```sql\n([\s\S]*?)```/g)].map((m) => m[1]);

test('RUN-18 has the runbook header, sections and index row', () => {
  const t = read(RUN_FILE);
  assert.match(t, /^# RUN-18 \S/m);
  assert.match(t, /^Owner: .+Severity: SEV[123].*Last tested: /m);
  assert.match(t, /^Alert: /m);
  assert.match(t, /^Related: .*`wallet\.perDiem`/m);
  for (const h of ['How to recognise it', 'First five minutes', 'Stop before any release', 'Resolution path', 'Read-only SQL check', 'Member message', 'Verify it is over']) {
    assert.match(t, new RegExp(`^## ${h}$`, 'm'), `no "## ${h}" section`);
  }
  const row = read('docs/runbooks/README.md').split('\n').find((l) => l.startsWith('| [RUN-18 '));
  assert.ok(row?.includes('(RUN-18-stuck-phone-number.md)'), 'no RUN-18 index row');
  assert.equal(row.split('|').slice(1, -1).length, 5);
});

test('every audit action, reason and route RUN-18 names is in the code', () => {
  const t = read(RUN_FILE);
  const actions = new Set([...t.matchAll(/`(mobile\.[a-z_]+)`/g)].map((m) => m[1]));
  for (const a of ['mobile.release_requested', 'mobile.released', 'mobile.release_nothing_held', 'mobile.release_refused']) assert.ok(actions.has(a), `${a} is not named`);
  for (const a of actions) assert.ok(release().includes(`'${a}'`), `${a} is not an audit action of the release`);
  for (const reason of ['mobile_in_use', 'open_in_progress', 'open_settling']) {
    assert.ok(t.includes(`\`${reason}\``), `${reason} is not named`);
    assert.ok(release().includes(`'${reason}'`), `${reason} is not a reason of the release`);
  }
  const routes = read('apps/api/src/routes.ts');
  for (const [method, path] of [['POST', '/admin/mobile-releases'], ['GET', '/admin/audit'], ['POST', '/institutions/{id}/members/{memberId}/per-diem']]) {
    assert.ok(t.includes(`\`${method} ${path}`), `${method} ${path} is not named`);
    assert.ok(routes.includes(`method: '${method}', path: '${path}'`), `${method} ${path} is not a route`);
  }
  for (const detail of ['A per-diem account could not be opened for these details', 'The mobile is still in use at the provider and was not released']) {
    assert.ok(t.includes(detail), `"${detail}" is not quoted`);
    assert.ok(release().includes(detail) || service().includes(detail), `"${detail}" is not an answer of the code`);
  }
});

test('the wait RUN-18 states is OPEN_SETTLE_MS', () => {
  const s = service();
  const ms = (name) => Number(new RegExp(`export const ${name} = ([\\d_]+);`).exec(s)[1].replaceAll('_', ''));
  const total = ms('OPEN_CALL_WINDOW_MS') + ms('OPEN_PORT_TIMEOUT_MS') + ms('OPEN_SETTLE_MARGIN_MS');
  assert.ok(read(RUN_FILE).includes(`${total / 1000} seconds`));
});

test('every stop condition of RUN-18 comes before the first release', () => {
  const t = read(RUN_FILE);
  const start = t.indexOf('## Stop before any release');
  const end = t.indexOf('## Resolution path');
  const firstRelease = t.indexOf('`POST /admin/mobile-releases`');
  assert.ok(start >= 0 && start < end && end < firstRelease, 'a release is named before the stop checks end');
  const stop = t.slice(start, end);
  for (const needed of [
    /If one says stop: stop, send no release, change nothing/,
    /previous holder no longer uses it and that the new holder does/,
    /Stop if both claim it, or if the institution cannot confirm both/,
    /Stop on any row, from either statement/,
    /begin transaction read only;/,
    /No row does not prove that there is no account/,
    /kind=per_diem_open_unconfirmed/,
    /Stop if there is an account, or if Crowded cannot say/,
  ]) assert.match(stop, needed);
  assert.ok(service().includes("'per_diem_open_unconfirmed'"));
  assert.match(t, /ever had a claim \(a released claim counts\)/);
});

test('RUN-18 forbids a PATCH of the contact and names no other write at the provider', () => {
  const t = read(RUN_FILE);
  assert.match(t, /Never PATCH the contact/);
  assert.ok(!/`PATCH /.test(t));
});

test('the SQL check is read only and uses the tables, columns and keys the code writes', () => {
  const t = read(RUN_FILE);
  const blocks = sqlBlocks(t);
  assert.ok(blocks.length >= 2);
  for (const sql of blocks) {
    assert.match(sql, /^begin transaction read only;$/m);
    assert.match(sql, /^rollback;$/m);
    assert.ok(!/\b(insert|update|delete|truncate|alter|drop|create|grant)\b/i.test(sql));
  }
  const all = blocks.join('\n');
  const vendor = read('db/migrations/ledger/0026_vendor_idempotency.sql');
  const markers = read('db/migrations/ledger/0033_workflow_marker.sql');
  for (const c of ['kind', 'subject_id', 'value']) assert.match(markers, new RegExp(`^  ${c} `, 'm'));
  assert.ok(all.includes("'perdiem_open_bank_answered'") && service().includes("'perdiem_open_bank_answered'"));
  for (const c of ['provider', 'key', 'result']) assert.match(vendor, new RegExp(`^  ${c} `, 'm'));
  const refs = read('db/migrations/ledger/0001_init.sql');
  for (const c of ['entity_type', 'entity_id', 'provider']) assert.match(refs, new RegExp(`\\b${c} `));
  for (const table of new Set([...all.matchAll(/\bops\.[a-z_]+/g)].map((m) => m[0]))) {
    assert.ok([vendor, refs, markers].some((sql) => sql.includes(`create table ${table} `)), `${table} is not a table these migrations create`);
  }
  const adapter = read('packages/adapters/src/crowded/per-diem-accounts.ts');
  for (const k of ['perdiem:subject:', 'perdiem:mobile:']) assert.ok(all.includes(`'${k}%'`) && adapter.includes(`\`${k}`), k);
  assert.ok(all.includes("'%:released:%'") && read('packages/adapters/src/crowded/mobile-hold.ts').includes('`${k}:released:${n}`'));
  assert.ok(all.includes("result->>'contactId'") && adapter.includes('binding = { contactId }'));
  for (const ref of ['perdiem_owner', 'perdiem_account']) assert.ok(all.includes(`'${ref}'`) && service().includes(`'${ref}'`), ref);
});

test('the wallet.perDiem turn-on condition names the cards and the SQL check', () => {
  const trigger = JSON.parse(read('config/flags.json')).find((f) => f.key === 'wallet.perDiem').turnOnTrigger;
  for (const card of ['T-2050', 'T-2051', 'T-2052', 'T-2068', 'T-2069', 'T-2070']) assert.ok(trigger.includes(card), `${card} is not named`);
  assert.match(trigger, /the SQL check .*answers 0 and 0/);
  assert.ok(trigger.includes(RUN_FILE));
});

test('RUN-18 keeps the public-repository rules: no id, number, address or host', () => {
  const t = read(RUN_FILE);
  assert.ok(!/\b\d{12}\b|arn:aws|[\w.+-]+@[\w-]+\.\w+|https?:\/\/|\+\d{6,}|PRV-\d/i.test(t));
  assert.ok(!/\b[0-9a-f]{8}-[0-9a-f]{4}-/i.test(t));
});
