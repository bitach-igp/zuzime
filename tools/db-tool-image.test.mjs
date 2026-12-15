// T-1558: the preview db-tool task (psql with the database's master secret) runs our own zuz/migrate image, by the release's migrate
// digest, instead of a private mirror of the official Postgres image. Owner decision: every official Debian postgres image ships a
// `gosu` binary with CVE-2026-39821 (go/stdlib) that the release gate blocks as critical-with-a-fix and no newer image fixes, so the
// mirror job (T-1546, T-1555) could not pass; zuz/migrate installs postgresql-client, has no ENTRYPOINT, sets HOME=/tmp and passes the
// same gate. Each piece is checked here from the sources (no AWS, no network):
//   1. envs/staging/preview.tf runs `${var.ecr_registry}/zuz/migrate@${var.image_digests["migrate"]}`, the expression module.migrate uses.
//   2. the mirror is gone: no pin file, no `tool-images` release job, no ignore-list image name, no wording left in live files.
//   3. the image has what the task needs (psql, no ENTRYPOINT, a non-root user, HOME=/tmp) and the task keeps its override shape.
//   4. THE DEPLOY GUARD: deploy.yml's "Plan the migrate task definition only" step plans `-target=module.migrate` and refuses any change
//      outside module.migrate. The db-tool task definition now changes with every release digest, so it must not be reachable from
//      module.migrate; the walk below computes the dependency closure of each from the .tf sources of envs/staging.
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { IMAGES } from './release/ignore-list.mjs';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(REPO, p), 'utf8');
const STAGING = 'infra/terraform/envs/staging';
const code = (text) => text.split('\n').filter((l) => !/^\s*(#|\/\/)/.test(l)).join('\n');

// ---- a small reader for the root module's blocks and what each one refers to -------------------------------------------------
// terraform fmt is enforced, so blocks open at column 0 and close with a lone `}`, and a `locals` attribute starts at two spaces.
function nodes(dir) {
  const out = new Map(); // id -> { file, text }
  for (const f of readdirSync(join(REPO, dir)).filter((n) => n.endsWith('.tf')).sort()) {
    const lines = read(`${dir}/${f}`).split('\n').filter((l) => !/^\s*(#|\/\/)/.test(l)).map((l) => (/\s#\s[^"]*$/.test(l) ? l.replace(/\s#\s[^"]*$/, '') : l));
    let id = null;
    let inLocals = false;
    let buf = [];
    const flush = () => {
      if (id !== null) out.set(id, { file: f, text: buf.join('\n') });
      id = null;
      buf = [];
    };
    for (const line of lines) {
      if (inLocals) {
        if (line === '}') { flush(); inLocals = false; continue; }
        const a = /^ {2}(\w+)\s*=/.exec(line);
        if (a) { flush(); id = `local.${a[1]}`; }
        buf.push(line);
        continue;
      }
      let m;
      if ((m = /^resource\s+"([^"]+)"\s+"([^"]+)"\s*\{/.exec(line))) { id = `${m[1]}.${m[2]}`; buf = [line]; }
      else if ((m = /^data\s+"([^"]+)"\s+"([^"]+)"\s*\{/.exec(line))) { id = `data.${m[1]}.${m[2]}`; buf = [line]; }
      else if ((m = /^module\s+"([^"]+)"\s*\{/.exec(line))) { id = `module.${m[1]}`; buf = [line]; }
      else if ((m = /^variable\s+"([^"]+)"\s*\{/.exec(line))) { id = `var.${m[1]}`; buf = [line]; }
      else if (/^locals\s*\{/.test(line)) { inLocals = true; continue; }
      else if (id !== null) { buf.push(line); if (line === '}') flush(); }
    }
    flush();
  }
  return out;
}

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Every node the node `start` depends on, directly or through others (the start itself included). */
function closure(graph, start) {
  assert.ok(graph.has(start), `${start} is a block of ${STAGING}`);
  const patterns = [...graph.keys()].map((id) => [id, new RegExp(`(?<![\\w.])${esc(id)}(?![\\w])`)]);
  const seen = new Set([start]);
  const queue = [start];
  while (queue.length) {
    const { text } = graph.get(queue.pop());
    for (const [id, re] of patterns) {
      if (!seen.has(id) && re.test(text)) { seen.add(id); queue.push(id); }
    }
  }
  return seen;
}

const block = (text, header) => {
  const start = text.split('\n').findIndex((l) => l.startsWith(header));
  assert.notEqual(start, -1, `missing ${header}`);
  const lines = text.split('\n').slice(start);
  return lines.slice(0, lines.indexOf('}') + 1).join('\n');
};

const dbToolTask = () => block(read(`${STAGING}/preview.tf`), 'resource "aws_ecs_task_definition" "db_tool"');
const IMAGE_EXPR = '"${var.ecr_registry}/zuz/migrate@${var.image_digests["migrate"]}"';

// ---- 1. the image ------------------------------------------------------------------------------------------------------------
test('preview.tf runs the db-tool from zuz/migrate by the release digest, the expression module.migrate uses', () => {
  const task = dbToolTask();
  assert.ok(task.includes(`image     = ${IMAGE_EXPR}`), `the container image is ${IMAGE_EXPR}`);
  assert.ok(block(read(`${STAGING}/main.tf`), 'module "migrate"').includes(`image                 = ${IMAGE_EXPR}`), 'module.migrate runs the same image expression');
  const src = code(read(`${STAGING}/preview.tf`));
  assert.doesNotMatch(src, /tool-images|tool_images|db_tool_pin|db_tool_image|jsondecode\(file\(/, 'no pin file is read any more');
  assert.doesNotMatch(src, /postgres-tool/);
  assert.doesNotMatch(task, /public\.ecr\.aws/);
});

test('the db-tool container keeps its shape: psql override, read-only root, PG settings from the database and its master secret', () => {
  const task = dbToolTask();
  assert.match(task, /command\s*=\s*\["psql", "--version"\]/);
  assert.match(task, /readonlyRootFilesystem\s*=\s*true/);
  assert.doesNotMatch(task, /entryPoint|\buser\s*=|mountPoints|\bvolume\b/, 'no entrypoint, user or volume of its own: the image\'s USER and HOME apply, and the task writes no file');
  for (const name of ['PGHOST', 'PGPORT', 'PGDATABASE', 'PGSSLMODE']) assert.match(task, new RegExp(`name = "${name}"`));
  assert.match(task, /name = "PGUSER", valueFrom = "\$\{module\.rds\.master_user_secret_arn\}:username::"/);
  assert.match(task, /name = "PGPASSWORD", valueFrom = "\$\{module\.rds\.master_user_secret_arn\}:password::"/);
});

test('the migrate image has what the db-tool runs: psql, no ENTRYPOINT, a non-root user, HOME=/tmp', () => {
  const docker = code(read('tools/migrate/Dockerfile'));
  assert.match(docker, /apt-get install[^\n]*postgresql-client/);
  assert.doesNotMatch(docker, /^\s*ENTRYPOINT\b/m, 'with an ENTRYPOINT the task command would be arguments to it, not a command');
  assert.match(docker, /^USER node$/m);
  assert.match(docker, /^ENV HOME=\/tmp$/m);
});

test('preview-db.sh still sends the db-tool a piped `sh -c` psql run of CREATE / GRANT / SELECT / DROP DATABASE and nothing else', () => {
  const sh = read('infra/preview/scripts/preview-db.sh');
  assert.ok(sh.includes(`command: ["sh", "-c", ("printf %s \\"$1\\" | psql -v ON_ERROR_STOP=1 -q"), "sh", $sql]`), 'the override is unchanged');
  const sql = sh.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
  assert.match(sql, /GRANT club_app TO CURRENT_USER;/);
  assert.match(sql, /CREATE DATABASE %I OWNER club_app/);
  assert.match(sql, /DROP DATABASE IF EXISTS .* WITH \(FORCE\);/);
  // The only psql meta-command is \gexec; none reads or writes a file (which a read-only root would refuse).
  const meta = [...sql.matchAll(/\\\\?([A-Za-z]+)/g)].map((m) => m[1]).filter((w) => ['gexec', 'copy', 'i', 'ir', 'o', 'w', 'e', 'g', 'gset', 'lo_import', 'lo_export', 'out', 'write', 'edit', 'include'].includes(w));
  assert.deepEqual([...new Set(meta)], ['gexec']);
});

test('the db-tool group keeps the S3 prefix-list rule for the image layers, and no 0.0.0.0/0 (the group of the task with the master credentials)', () => {
  const src = read(`${STAGING}/preview.tf`);
  const rule = block(src, 'resource "aws_vpc_security_group_egress_rule" "db_tool_s3"');
  assert.match(rule, /security_group_id\s*=\s*aws_security_group\.db_tool\.id/);
  assert.match(rule, /prefix_list_id\s*=\s*module\.network\.s3_prefix_list_id/);
  assert.match(rule, /from_port\s*=\s*443/);
  assert.match(rule, /to_port\s*=\s*443/);
  assert.match(rule, /ip_protocol\s*=\s*"tcp"/);
  assert.doesNotMatch(rule, /cidr_ipv4/);
  assert.doesNotMatch(code(src), /0\.0\.0\.0\/0/);
});

test('the db-tool execution role may pull the image: the shared repository policy names it, and the role holds the managed pull policy', () => {
  const preview = read(`${STAGING}/preview.tf`);
  assert.match(preview, /resource "aws_iam_role" "db_tool_execution" \{\n {2}name {17}= "\$\{local\.name\}-db-tool-execution"/);
  assert.match(preview, /policy_arn = "arn:\$\{data\.aws_partition\.current\.partition\}:iam::aws:policy\/service-role\/AmazonECSTaskExecutionRolePolicy"/);
  assert.match(read(`${STAGING}/main.tf`), /env\s*=\s*"staging"/);
  // zuz-staging-db-tool-execution matches the release pull pattern zuz-staging-*-execution of envs/shared, which covers zuz/migrate.
  assert.match(read('infra/terraform/envs/shared/main.tf'), /role\/zuz-staging-\*-execution"/);
});

// ---- 2. the mirror is gone ---------------------------------------------------------------------------------------------------
test('no pin file, no pin test, no mirror job, no ignore-list image name', () => {
  assert.equal(existsSync(join(REPO, `${STAGING}/tool-images.json`)), false);
  assert.equal(existsSync(join(REPO, 'tools/tool-images.test.mjs')), false);
  assert.equal(IMAGES.includes('zuz/postgres-tool'), false);
  assert.deepEqual(IMAGES, ['zuz/api', 'zuz/worker', 'zuz/admin', 'zuz/console', 'zuz/migrate', '*']);
  const yml = read('.github/workflows/release.yml');
  const jobs = [...yml.matchAll(/^ {2}([\w-]+):$/gm)].map((m) => m[1]).filter((j) => !['push', 'workflow_dispatch'].includes(j));
  assert.ok(!jobs.includes('tool-images'));
  assert.doesNotMatch(yml, /tool-images|postgres-tool|mirror/);
});

// Where the old names may still appear: the cards and the log are history, envs/shared still creates the (now unused) repository until
// its owner removes it, and the tests that pin that shared list; the release doc says why the repository is still there.
const MAY_MENTION = [
  /^specs\//,
  /^docs\/ops\/autopilot-log\.md$/,
  /^infra\/terraform\/envs\/shared\//,
  /^infra\/terraform\/tests\/(oidc|ecr-repositories|shared-ecr-replica|first-apply-known-counts-shared)\.tftest\.hcl$/,
  /^docs\/setup\/release\.md$/,
  /^tools\/db-tool-image\.test\.mjs$/,
];
function walk(dir) {
  const out = [];
  for (const e of readdirSync(join(REPO, dir))) {
    if (['.git', 'node_modules', '.terraform', 'dist'].includes(e)) continue;
    const rel = join(dir, e);
    if (statSync(join(REPO, rel)).isDirectory()) out.push(...walk(rel));
    else if (/\.(tf|hcl|mjs|js|ts|yml|yaml|json|md|sh)$/.test(e)) out.push(rel);
  }
  return out;
}

test('no live file still names the mirrored tool image, its pin file or its release job', () => {
  const hits = [];
  for (const f of walk('.')) {
    const rel = relative('.', f);
    if (MAY_MENTION.some((re) => re.test(rel))) continue;
    if (/postgres-tool|tool-images|tool_images|db_tool_image|db_tool_pin/.test(readFileSync(join(REPO, rel), 'utf8'))) hits.push(rel);
  }
  assert.deepEqual(hits, []);
});

// ---- 4. the deploy guard ------------------------------------------------------------------------------------------------------
test('deploy.sh plans only module.migrate first and check-plan.sh refuses any change outside it', () => {
  const deploy = read('tools/release/deploy/deploy.sh');
  assert.match(deploy, /terraform plan [^\n]*-target=module\.migrate [^\n]*-out=migrate\.tfplan/);
  assert.match(deploy, /check-plan\.sh" migrate-plan\.json module\.migrate\./);
  assert.match(read('tools/release/deploy/check-plan.sh'), /prefix="\$\{2:-module\.migrate\.\}"/);
});

test('the db-tool task definition is not reachable from module.migrate, so a new migrate digest cannot trip the migrate-only plan', () => {
  const graph = nodes(STAGING);
  const migrate = closure(graph, 'module.migrate');
  // The walk is not vacuous: it finds the real inputs of the migrate module.
  for (const id of ['module.rds', 'module.network', 'var.image_digests', 'var.ecr_registry']) assert.ok(migrate.has(id), `module.migrate reaches ${id}`);
  const preview = [...migrate].filter((id) => graph.get(id)?.file === 'preview.tf');
  assert.deepEqual(preview, [], 'nothing defined in preview.tf is in the targeted plan');
  assert.deepEqual([...migrate].filter((id) => /db_tool/.test(id)), []);
  // The module itself names no db-tool resource either.
  assert.doesNotMatch(read('infra/terraform/modules/migrate-task/main.tf'), /db_tool/);
});

test('the db-tool task definition depends on the migrate digest and the registry, and on no other deploy-changing input', () => {
  const graph = nodes(STAGING);
  const dbTool = closure(graph, 'aws_ecs_task_definition.db_tool');
  assert.ok(dbTool.has('var.image_digests'), 'the db-tool image follows the release digests');
  assert.ok(dbTool.has('var.ecr_registry'));
  assert.equal(dbTool.has('module.migrate'), false, 'it reads the digest from the variable, not from the migrate module');
  assert.equal(dbTool.has('var.image_tag'), false, 'the release tag is not an input of the db-tool task');
});

test('preview stacks read the db-tool task definition by family, so a new revision per release changes none of them', () => {
  const src = code(read(`${STAGING}/preview.tf`));
  assert.match(src, /db_tool_task_definition\s*=\s*aws_ecs_task_definition\.db_tool\.family/);
  assert.doesNotMatch(src, /db_tool_task_definition\s*=\s*aws_ecs_task_definition\.db_tool\.(arn|revision)/);
});
