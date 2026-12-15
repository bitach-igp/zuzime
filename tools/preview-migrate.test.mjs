// T-1556: every preview database is migrated by the release's migrate image before its api and worker start.
// The standing preview (preview_app) and the per-PR previews (preview_<n>) shared one gap: infra/preview created an EMPTY database and
// set MIGRATE_ON_BOOT=true, which no code reads (migrations moved to the separate zuz/migrate image and task, T-0044), so the api
// exited at boot with `relation "ops.flag_state" does not exist`. The fix runs staging's migrate task definition against the preview
// database with a container-environment override (PGDATABASE), from the same script as the db-tool runs (preview-db.sh, action
// `migrate`), in a null_resource between the database and the services. The override is the dangerous part (the migrate task holds the
// master credentials and its default database is staging's real one), so the script's name guard is tested here with a stub `aws`:
// nothing reaches AWS. The Terraform side is asserted from the sources, and in infra/terraform/tests (preview-standing, env-regions).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(REPO, p), 'utf8');
const SCRIPT = join(REPO, 'infra/preview/scripts/preview-db.sh');
const code = (text) => text.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');

/** The text of `resource "<type>" "<name>" {` up to its closing brace at column 0. */
function resourceBlock(hcl, type, name) {
  const head = `resource "${type}" "${name}" {`;
  const start = hcl.indexOf(head);
  assert.notEqual(start, -1, `missing ${head}`);
  return hcl.slice(start, hcl.indexOf('\n}\n', start) + 2);
}
const moduleBlock = (hcl, name) => {
  const head = `module "${name}" {`;
  const start = hcl.indexOf(head);
  assert.notEqual(start, -1, `missing ${head}`);
  return hcl.slice(start, hcl.indexOf('\n}\n', start) + 2);
};

// ---- the script, run against a stub `aws` -------------------------------------------------------------------------------------

const TASK_ARN = 'arn:aws:ecs:eu-west-1:444444444444:task/zuz-staging/0123456789abcdef';
const ROLE = 'arn:aws:iam::444444444444:role/zuz-deploy';
const SEP = '\u001f';

/**
 * A stub `aws` on a PATH of its own (plus the system's jq and coreutils). It logs every call (arguments joined by U+001F), answers
 * `sts assume-role`, echoes the `--overrides` of `ecs run-task` back in the response as ECS does (unless DROP_OVERRIDE is set: an
 * override ECS did not apply), and takes its other answers from the environment: WAIT_RC, EXIT_CODE, RUN_TASK_EMPTY.
 */
function harness() {
  const dir = mkdtempSync(join(tmpdir(), 'preview-migrate-'));
  const log = join(dir, 'calls.log');
  const stub = `#!/bin/bash
printf '%s\\x1f' "$@" >> '${log}'
echo >> '${log}'
case "$1 $2" in
  "sts assume-role") echo "AKIAFAKE SECRETFAKE TOKENFAKE" ;;
  "ecs run-task")
    overrides=""
    while [ $# -gt 0 ]; do [ "$1" = "--overrides" ] && overrides="$2"; shift; done
    if [ -n "\${RUN_TASK_EMPTY:-}" ]; then echo '{"tasks":[],"failures":[{"reason":"MISSING"}]}'; exit 0; fi
    if [ -n "\${DROP_OVERRIDE:-}" ]; then overrides='{}'; fi
    jq -cn --argjson o "$overrides" '{tasks:[{taskArn:"${TASK_ARN}", overrides:$o}], failures:[]}' ;;
  "ecs wait") exit "\${WAIT_RC:-0}" ;;
  "ecs describe-tasks")
    case "$*" in *stoppedReason*) echo "Essential container in task exited" ;; *) echo "\${EXIT_CODE:-0}" ;; esac ;;
  "ecs stop-task") exit 0 ;;
  *) echo "stub aws: unexpected call: $*" >&2; exit 97 ;;
esac
`;
  writeFileSync(join(dir, 'aws'), stub);
  chmodSync(join(dir, 'aws'), 0o755);
  const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => l.split(SEP).slice(0, -1)) : []);
  const run = (action, overrides = {}, extraEnv = {}) => {
    const env = {
      PATH: `${dir}:/usr/bin:/bin`,
      PREVIEW_DB_NAME: 'preview_12',
      PREVIEW_CLUSTER: 'zuz-staging',
      PREVIEW_TASK_DEF: 'zuz-staging-migrate',
      PREVIEW_SUBNETS: 'subnet-0a,subnet-0b',
      PREVIEW_SECURITY_GROUP: 'sg-0migrate',
      PREVIEW_REGION: 'eu-west-1',
      PREVIEW_ROLE_ARN: ROLE,
      ...overrides,
      ...extraEnv,
    };
    return spawnSync('/bin/bash', [SCRIPT, action], { env, encoding: 'utf8' });
  };
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  return { run, calls, cleanup };
}

const sub = (call, a, b) => call[0] === a && call[1] === b;
const argAfter = (call, flag) => {
  const i = call.indexOf(flag);
  assert.notEqual(i, -1, `${flag} not in: ${call.join(' ')}`);
  return call[i + 1];
};

test('migrate refuses every database name but preview_app and preview_<digits>, before any AWS call', () => {
  const h = harness();
  try {
    for (const name of ['club', 'postgres', 'preview_', 'preview_app;x', 'preview_12a', 'preview_app_x', 'PREVIEW_app', 'preview_1 club', 'club\npreview_1', 'preview_-1', 'zuz_staging', "preview_1'"]) {
      assert.equal(h.run('migrate', { PREVIEW_DB_NAME: name }).status, 2, JSON.stringify(name));
    }
    assert.notEqual(h.run('migrate', { PREVIEW_DB_NAME: '' }).status, 0, 'an empty name fails too');
    assert.deepEqual(h.calls(), [], 'no AWS call, not even sts');
  } finally {
    h.cleanup();
  }
});

test('migrate refuses a task definition that is not a migrate family, before any AWS call', () => {
  const h = harness();
  try {
    for (const family of ['zuz-staging-db-tool', 'psql', 'zuz-staging-api', 'zuz-staging-migrate;x', 'migrate', 'zuz-staging-migrate:x', 'arn:aws:ecs:eu-west-1:444444444444:task-definition/zuz-staging-db-tool:3']) {
      assert.equal(h.run('migrate', { PREVIEW_TASK_DEF: family }).status, 2, family);
    }
    assert.deepEqual(h.calls(), []);
  } finally {
    h.cleanup();
  }
});

test('migrate runs the migrate family with one container override, PGDATABASE, and nothing else (no command, no image)', () => {
  for (const name of ['preview_app', 'preview_12', 'preview_48999']) {
    const h = harness();
    try {
      const r = h.run('migrate', { PREVIEW_DB_NAME: name });
      assert.equal(r.status, 0, `${name}: ${r.stderr}`);
      assert.match(r.stdout, new RegExp(`migrate ${name}: done`));
      const calls = h.calls();
      assert.ok(sub(calls[0], 'sts', 'assume-role') && argAfter(calls[0], '--role-arn') === ROLE, 'the staging deploy role first, as the db-tool runs');
      const runTask = calls.find((c) => sub(c, 'ecs', 'run-task'));
      assert.ok(runTask, 'ecs run-task was called');
      assert.equal(argAfter(runTask, '--task-definition'), 'zuz-staging-migrate');
      assert.equal(argAfter(runTask, '--cluster'), 'zuz-staging');
      assert.equal(argAfter(runTask, '--started-by'), 'preview-migrate');
      assert.deepEqual(JSON.parse(argAfter(runTask, '--overrides')), { containerOverrides: [{ name: 'migrate', environment: [{ name: 'PGDATABASE', value: name }] }] });
      assert.deepEqual(JSON.parse(argAfter(runTask, '--network-configuration')), { awsvpcConfiguration: { subnets: ['subnet-0a', 'subnet-0b'], securityGroups: ['sg-0migrate'], assignPublicIp: 'DISABLED' } });
      assert.ok(calls.some((c) => sub(c, 'ecs', 'wait') && c[2] === 'tasks-stopped'), 'waits for the task to stop');
      assert.ok(!calls.some((c) => sub(c, 'ecs', 'stop-task')), 'a clean run stops nothing');
    } finally {
      h.cleanup();
    }
  }
});

test('migrate fails when the container exits non-zero, and says so', () => {
  const h = harness();
  try {
    const r = h.run('migrate', {}, { EXIT_CODE: '1' });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /failed \(exit 1\)/);
  } finally {
    h.cleanup();
  }
});

test('migrate fails when ECS reports no exit code (the container never ran)', () => {
  const h = harness();
  try {
    assert.equal(h.run('migrate', {}, { EXIT_CODE: 'None' }).status, 1);
  } finally {
    h.cleanup();
  }
});

test('migrate stops the task and fails when ECS did not apply the PGDATABASE override (a run never continues on the default database)', () => {
  const h = harness();
  try {
    const r = h.run('migrate', {}, { DROP_OVERRIDE: '1' });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /PGDATABASE/);
    const calls = h.calls();
    assert.ok(calls.some((c) => sub(c, 'ecs', 'stop-task') && c.includes(TASK_ARN)), 'the task is stopped');
    assert.ok(!calls.some((c) => sub(c, 'ecs', 'wait')), 'nothing waits on a task that was refused');
  } finally {
    h.cleanup();
  }
});

test('migrate stops the task when the wait gives up, so a re-run never starts a second migration beside a first', () => {
  const h = harness();
  try {
    const r = h.run('migrate', {}, { WAIT_RC: '255' });
    assert.notEqual(r.status, 0);
    assert.ok(h.calls().some((c) => sub(c, 'ecs', 'stop-task') && c.includes(TASK_ARN)));
  } finally {
    h.cleanup();
  }
});

test('a run-task that starts nothing fails, and nothing waits', () => {
  const h = harness();
  try {
    const r = h.run('migrate', {}, { RUN_TASK_EMPTY: '1' });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /started no task/);
    assert.ok(!h.calls().some((c) => sub(c, 'ecs', 'wait')));
  } finally {
    h.cleanup();
  }
});

test('create and drop keep their shape (a psql override with a command, no environment) and drop still refuses preview_app', () => {
  const h = harness();
  try {
    const create = h.run('create', { PREVIEW_DB_NAME: 'preview_app', PREVIEW_TASK_DEF: 'zuz-staging-db-tool', PREVIEW_SECURITY_GROUP: 'sg-0dbtool' });
    assert.equal(create.status, 0, create.stderr);
    const runTask = h.calls().find((c) => sub(c, 'ecs', 'run-task'));
    const overrides = JSON.parse(argAfter(runTask, '--overrides'));
    assert.equal(overrides.containerOverrides[0].name, 'psql');
    assert.ok(Array.isArray(overrides.containerOverrides[0].command));
    assert.equal(overrides.containerOverrides[0].environment, undefined, 'the db-tool runs get no environment override');
    assert.equal(argAfter(runTask, '--started-by'), 'preview-create');
    const before = h.calls().length;
    assert.equal(h.run('drop', { PREVIEW_DB_NAME: 'preview_app', PREVIEW_TASK_DEF: 'zuz-staging-db-tool' }).status, 2);
    assert.equal(h.calls().length, before, 'no AWS call');
  } finally {
    h.cleanup();
  }
});

test('the script keeps strict mode and names migrate in its action case and its usage line', () => {
  const sh = read('infra/preview/scripts/preview-db.sh');
  assert.match(sh, /^set -euo pipefail$/m);
  assert.match(sh, /^\s*migrate\)/m);
  assert.match(sh, /create\|drop\|migrate/);
});

// ---- the Terraform wiring, from the sources ------------------------------------------------------------------------------------

const preview = () => read('infra/preview/main.tf');

test('infra/preview reads the migrate task definition and group from the staging SSM exports', () => {
  const keys = /for_each = toset\(\[([\s\S]*?)\]\)/.exec(preview())?.[1] ?? '';
  assert.match(keys, /"migrate_task_definition"/);
  assert.match(keys, /"migrate_security_group_id"/);
  assert.match(keys, /"db_tool_task_definition"/, 'the db-tool keys stay');
});

test('envs/staging exports the migrate family and its group beside the db-tool ones, from module.migrate', () => {
  const tf = read('infra/terraform/envs/staging/preview.tf');
  const exports = /preview_exports = \{([\s\S]*?)\n {2}\}/.exec(tf)?.[1] ?? '';
  assert.match(exports, /migrate_task_definition\s*=\s*module\.migrate\.task_definition_family\b/);
  assert.match(exports, /migrate_security_group_id\s*=\s*module\.migrate\.security_group_id\b/);
  assert.match(exports, /db_tool_task_definition\s*=\s*aws_ecs_task_definition\.db_tool\.family/);
});

test('null_resource.migrate runs the migrate family in the migrate group, never keyed on the api/worker image tag (T-1566), and can never drop or block anything', () => {
  const block = resourceBlock(preview(), 'null_resource', 'migrate');
  assert.doesNotMatch(block, /\bcount\s*=/, 'one migrate step for the standing stack and for every per-PR stack');
  assert.match(block, /preview-db\.sh migrate/);
  assert.match(block, /task_definition\s*=\s*local\.cfg\.migrate_task_definition/);
  assert.match(block, /security_group\s*=\s*local\.cfg\.migrate_security_group_id/);
  assert.doesNotMatch(block, /db_tool/, 'the migrate step never names the db-tool task or its group');
  assert.doesNotMatch(block, /image_tag/, 'T-1566: the api/worker tag is not what the migrate task runs; see tools/preview-migrate-trigger.test.mjs for what re-runs it');
  assert.match(block, /db_name\s*=\s*local\.db_name/);
  assert.match(block, /PREVIEW_DB_NAME\s*=\s*self\.triggers\.db_name/);
  assert.doesNotMatch(block, /when\s*=\s*destroy/, 'replacing or destroying it does nothing to any database');
  assert.doesNotMatch(block, /prevent_destroy/, 'a per-PR destroy must not be blocked by it');
  assert.doesNotMatch(block, /ignore_changes/, 'unlike the standing database, a changed trigger must re-run it');
  assert.match(block, /depends_on\s*=\s*\[null_resource\.database, null_resource\.standing_database\]/, 'it runs once the database exists');
});

test('the api and the worker wait for the migration: it is in their depends_on beside the databases', () => {
  const tf = preview();
  for (const name of ['api', 'worker']) {
    assert.match(moduleBlock(tf, name), /depends_on\s*=\s*\[null_resource\.database, null_resource\.standing_database, null_resource\.migrate\]/, name);
  }
});

test('the standing database stays undroppable: create only, prevent_destroy, no destroy provisioner (T-1481 is untouched)', () => {
  const block = resourceBlock(preview(), 'null_resource', 'standing_database');
  assert.match(block, /prevent_destroy\s*=\s*true/);
  assert.match(block, /ignore_changes\s*=\s*\[triggers\]/);
  assert.doesNotMatch(block, /when\s*=\s*destroy/);
  assert.doesNotMatch(block, /preview-db\.sh migrate/, 'the migration is its own resource, so its triggers can change');
});

test('MIGRATE_ON_BOOT is gone from the preview stack and its README: no code reads it, the migrate task does the work', () => {
  for (const f of ['infra/preview/main.tf', 'infra/preview/README.md', 'infra/preview/outputs.tf', 'infra/preview/variables.tf']) {
    assert.doesNotMatch(read(f), /MIGRATE_ON_BOOT/, f);
  }
  assert.doesNotMatch(read('infra/preview/README.md'), /run migrations on boot/);
  assert.match(read('infra/preview/README.md'), /zuz-staging-migrate/, 'the README says what does migrate the database');
  const walk = (dir) => readdirSync(join(REPO, dir), { withFileTypes: true }).flatMap((e) => {
    if (['node_modules', 'dist', '.next', '.turbo', '.expo'].includes(e.name)) return [];
    const rel = `${dir}/${e.name}`;
    return e.isDirectory() ? walk(rel) : [rel];
  });
  for (const f of [...walk('apps'), ...walk('packages')].filter((p) => /\.(ts|tsx|mjs|js)$/.test(p))) {
    assert.doesNotMatch(read(f), /MIGRATE_ON_BOOT/, `${f}: the variable must not reappear without a reader`);
  }
});

test('no preview role in modules/oidc gains an ECS action: the run-task calls are made as staging zuz-deploy, which the roles assume', () => {
  assert.doesNotMatch(code(read('infra/terraform/modules/oidc/main.tf')), /"ecs:/, 'the shared-account roles only assume zuz-deploy (sts:AssumeRole); preview-db.sh runs ECS as that role');
  assert.match(read('infra/preview/scripts/preview-db.sh'), /aws sts assume-role --role-arn "\$PREVIEW_ROLE_ARN"/);
});

test('the workflows still apply first and wait for health after: nothing new to order there', () => {
  for (const f of ['.github/workflows/preview.yml', '.github/workflows/preview-app.yml']) {
    const y = read(f);
    const apply = y.indexOf('name: Terraform apply');
    const health = y.indexOf('name: Wait for the api to answer');
    assert.notEqual(apply, -1, `${f}: no Terraform apply step`);
    assert.notEqual(health, -1, `${f}: no health wait step`);
    assert.ok(apply < health, f);
  }
});
