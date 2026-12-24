// Tests for .github/workflows/ci.yml (T-0091): the `postgres` job applies db/roles.sql and every migration twice on a real
// Postgres 16 service, validates each schema's atlas.sum with the Atlas version the migrate image pins, and no workflow runs a
// container image that is `:latest` or untagged. Run with `node --test tools/release/*.test.mjs` (the root `pnpm test` does).
// The repo has no YAML dependency, so the workflows are read with a small indentation parser for the layout they use.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SCHEMA_ORDER } from '../../db/migrate.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const workflowsDir = path.join(root, '.github/workflows');
const ciText = fs.readFileSync(path.join(workflowsDir, 'ci.yml'), 'utf8');

const indentOf = (l) => l.length - l.trimStart().length;
const isContent = (l) => l.trim() !== '' && !l.trimStart().startsWith('#');

/** The lines after the line at `start`, while they are blank, comments or indented deeper than `indent`. */
function childLines(lines, start, indent) {
  const out = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    if (isContent(lines[i]) && indentOf(lines[i]) <= indent) break;
    out.push(lines[i]);
  }
  return out;
}

/** jobs.<id> -> its lines, for a workflow laid out with two-space indentation. */
function jobsOf(text) {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => l === 'jobs:');
  assert.notEqual(start, -1, 'workflow has no jobs:');
  const jobs = {};
  let current;
  for (const l of childLines(lines, start, 0)) {
    const m = /^ {2}([A-Za-z][A-Za-z0-9_-]*):\s*$/.exec(l);
    if (m) jobs[m[1]] = current = [];
    else if (current) current.push(l);
  }
  return jobs;
}

/** The value of `key:` directly at `indent` within `lines`, inline or as a `|` block. */
function scalar(lines, key, indent) {
  const i = lines.findIndex((l) => new RegExp(`^ {${indent}}${key}:`).test(l));
  if (i === -1) return undefined;
  const rest = lines[i].slice(indent + key.length + 1).trim();
  if (rest === '|' || rest === '>') return childLines(lines, i, indent).map((l) => l.trim()).join('\n');
  return rest.replace(/^["']|["']$/g, '');
}

function section(lines, key, indent) {
  const i = lines.findIndex((l) => l === `${' '.repeat(indent)}${key}:`);
  return i === -1 ? undefined : childLines(lines, i, indent);
}

/** Steps of a job (`steps:` at four spaces, items at six) as { name, run, text, env }. */
function stepsOf(jobLines) {
  const body = section(jobLines, 'steps', 4) ?? [];
  const steps = [];
  for (const l of body) {
    if (/^ {6}- /.test(l)) steps.push([l.replace(/^ {6}- /, '        ')]);
    else if (steps.length > 0) steps.at(-1).push(l);
  }
  return steps.map((s) => ({
    name: scalar(s, 'name', 8) ?? scalar(s, 'uses', 8) ?? scalar(s, 'run', 8) ?? '',
    run: scalar(s, 'run', 8) ?? '',
    text: s.join('\n'),
  }));
}

/** Job-level `env:` as a plain object. */
function envOf(jobLines) {
  const env = {};
  for (const l of section(jobLines, 'env', 4) ?? []) {
    const m = /^ {6}([A-Z0-9_]+):\s*(.*)$/.exec(l);
    if (m) env[m[1]] = m[2].trim().replace(/^["']|["']$/g, '');
  }
  return env;
}

/** A reference carries an explicit tag that is not `latest`, or an `@sha256:` digest. */
function isPinnedImage(ref) {
  if (/@sha256:[0-9a-f]{64}$/.test(ref)) return true;
  if (ref.includes('${{')) return false;
  const last = ref.split('/').at(-1);
  const colon = last.indexOf(':');
  if (colon === -1) return false;
  const tag = last.slice(colon + 1);
  return tag !== '' && tag !== 'latest';
}

const VALUE_FLAGS = new Set(['-v', '--volume', '-e', '--env', '--env-file', '-w', '--workdir', '-u', '--user', '-p', '--publish', '--name', '--network', '--entrypoint', '--platform', '--mount', '-l', '--label', '--add-host', '--cpus', '-m', '--memory', '--pull', '--shm-size']);

/** Splits a shell command line into words, honouring single and double quotes (enough for the workflows' docker lines). */
function words(command) {
  return [...command.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]);
}

/** The image argument of every `docker run` in a workflow's text (continuation lines joined). */
function dockerRunImages(text) {
  const joined = text.split('\n').filter((l) => !l.trimStart().startsWith('#')).join('\n').replace(/\\\n/g, ' ');
  const images = [];
  for (const line of joined.split('\n')) {
    const at = line.indexOf('docker run ');
    if (at === -1) continue;
    const argv = words(line.slice(at + 'docker run '.length));
    for (let i = 0; i < argv.length; i += 1) {
      const a = argv[i];
      if (a.startsWith('-')) {
        if (!a.includes('=') && VALUE_FLAGS.has(a)) i += 1;
        continue;
      }
      images.push(a);
      break;
    }
  }
  return images;
}

/** Every `container:` image and `services.<name>.image` of every job in a workflow's text. */
function jobImages(text) {
  const images = [];
  for (const [id, jobLines] of Object.entries(jobsOf(text))) {
    const inline = jobLines.find((l) => /^ {4}container:\s*\S/.test(l));
    if (inline) images.push({ where: `${id}.container`, ref: inline.replace(/^ {4}container:\s*/, '').trim() });
    const container = section(jobLines, 'container', 4);
    if (container) images.push({ where: `${id}.container.image`, ref: scalar(container, 'image', 6) ?? '' });
    const services = section(jobLines, 'services', 4) ?? [];
    services.forEach((l, i) => {
      const m = /^ {6}([A-Za-z0-9_-]+):\s*$/.exec(l);
      if (m) images.push({ where: `${id}.services.${m[1]}.image`, ref: scalar(childLines(services, i, 6), 'image', 8) ?? '' });
    });
  }
  return images;
}

const ciJobs = jobsOf(ciText);
const pg = ciJobs['postgres'];
const pgSteps = pg ? stepsOf(pg) : [];
const pgEnv = pg ? envOf(pg) : {};
const atlasPin = /^ARG ATLAS_IMAGE=arigaio\/atlas:(\d+\.\d+\.\d+)(?:@sha256:[0-9a-f]{64})?$/m.exec(fs.readFileSync(path.join(root, 'tools/migrate/Dockerfile'), 'utf8'))?.[1];

test('the image checks refuse :latest and untagged references and accept tags and digests', () => {
  assert.ok(isPinnedImage('postgres:16'));
  assert.ok(isPinnedImage('ghcr.io/zaproxy/zaproxy:2.16.0'));
  assert.ok(isPinnedImage(`semgrep/semgrep@sha256:${'a'.repeat(64)}`));
  assert.ok(isPinnedImage('localhost:5000/team/tool:1.2'));
  for (const bad of ['semgrep/semgrep', 'tufin/oasdiff:latest', 'localhost:5000/team/tool', 'x:', '${{ inputs.image }}']) assert.ok(!isPinnedImage(bad), bad);
  assert.deepEqual(dockerRunImages('run: |\n  docker run --rm -v "/a b:/c:ro" \\\n    -e X=1 --add-host=h:g tufin/oasdiff:latest breaking a b\n  # docker run commented:latest\n'), ['tufin/oasdiff:latest']);
  const sample = 'jobs:\n  a:\n    container:\n      image: semgrep/semgrep\n  b:\n    container: node:22\n  c:\n    services:\n      db:\n        image: postgres\n        ports:\n          - 5432:5432\n';
  assert.deepEqual(jobImages(sample).map((x) => `${x.where}=${x.ref}`), ['a.container.image=semgrep/semgrep', 'b.container=node:22', 'c.services.db.image=postgres']);
});

test('no workflow runs a container image that is :latest or untagged', () => {
  const files = fs.readdirSync(workflowsDir).filter((f) => /\.ya?ml$/.test(f));
  assert.ok(files.includes('ci.yml'));
  const seen = [];
  for (const f of files) {
    const text = fs.readFileSync(path.join(workflowsDir, f), 'utf8');
    for (const { where, ref } of jobImages(text)) seen.push({ where: `${f} ${where}`, ref });
    for (const ref of dockerRunImages(text)) seen.push({ where: `${f} docker run`, ref });
  }
  assert.ok(seen.some((s) => s.where.includes('semgrep')), 'the semgrep container is checked');
  assert.ok(seen.some((s) => s.ref.startsWith('tufin/oasdiff')), 'the oasdiff docker run is checked');
  for (const s of seen) assert.ok(isPinnedImage(s.ref), `${s.where}: ${s.ref} must carry a version tag or an @sha256: digest`);
});

test('no workflow installs Atlas through the atlasgo.sh script', () => {
  for (const f of fs.readdirSync(workflowsDir)) assert.doesNotMatch(fs.readFileSync(path.join(workflowsDir, f), 'utf8'), /atlasgo\.sh/, f);
});

test('ci.yml has a postgres job with a Postgres 16 service and a health check', () => {
  assert.ok(pg, 'ci.yml has a job `postgres`');
  const services = section(pg, 'services', 4);
  assert.ok(services, 'postgres job has services:');
  const i = services.findIndex((l) => /^ {6}postgres:\s*$/.test(l));
  assert.notEqual(i, -1, 'services.postgres');
  const svc = childLines(services, i, 6);
  const image = scalar(svc, 'image', 8);
  assert.match(image, /^postgres:16(\.\d+)?(-[a-z0-9.]+)?(@sha256:[0-9a-f]{64})?$|^postgres@sha256:[0-9a-f]{64}$/, 'a major-pinned postgres:16 tag or a digest');
  const options = svc.join('\n');
  assert.match(options, /--health-cmd[ =]"?pg_isready/, 'a pg_isready health check');
  assert.match(options, /POSTGRES_PASSWORD:\s*\S+/, 'a throwaway literal password');
  assert.doesNotMatch(options, /secrets\./, 'no secret: the password is a throwaway literal');
});

test('the job applies db/roles.sql with ON_ERROR_STOP, then migrates twice and requires nothing pending the second time', () => {
  const roles = pgSteps.findIndex((s) => /\bpsql\b/.test(s.run) && s.run.includes('db/roles.sql'));
  assert.notEqual(roles, -1, 'a step runs psql -f db/roles.sql');
  assert.match(pgSteps[roles].run, /-v ON_ERROR_STOP=1/);
  const migrates = pgSteps.map((s, i) => ({ s, i })).filter(({ s }) => /node db\/migrate\.mjs --url /.test(s.run));
  assert.equal(migrates.length, 2, 'node db/migrate.mjs --url runs in exactly two steps');
  assert.ok(migrates[0].i > roles, 'roles come before the first apply');
  const second = migrates[1].s.run;
  assert.match(second, /No migration files to execute/, 'the second run is checked for "nothing pending"');
  assert.match(second, /Migrating to version/, 'and fails on any migration it applied');
  assert.match(second, /\$SCHEMAS|\$\{SCHEMAS\}/, 'one "nothing pending" line per schema');
});

test('the job validates every schema directory in SCHEMA_ORDER with atlas migrate validate', () => {
  assert.deepEqual((pgEnv.SCHEMAS ?? '').split(/\s+/).filter(Boolean), SCHEMA_ORDER, 'job env SCHEMAS lists SCHEMA_ORDER');
  const validate = pgSteps.find((s) => /atlas migrate validate/.test(s.run));
  assert.ok(validate, 'a step runs atlas migrate validate');
  assert.match(validate.run, /for \w+ in \$SCHEMAS/);
  assert.match(validate.run, /--dir "?file:\/\/db\/migrations\/\$\{?\w+\}?"?/);
});

test('Atlas is the Dockerfile version, downloaded from the release site and checked against a SHA-256', () => {
  assert.ok(atlasPin, 'tools/migrate/Dockerfile pins ARG ATLAS_IMAGE=arigaio/atlas:<version>');
  const install = pgSteps.find((s) => /install atlas/i.test(s.name));
  assert.ok(install, 'an "Install Atlas" step');
  assert.match(install.text, new RegExp(`ATLAS_VERSION:\\s*v${atlasPin.replace(/\./g, '\\.')}\\s*$`, 'm'), 'same version as the migrate image');
  assert.match(install.text, /ATLAS_SHA256:\s*[0-9a-f]{64}\s*$/m, 'the expected digest is pinned in the workflow');
  assert.match(install.run, /https:\/\/release\.ariga\.io\/atlas\b/);
  assert.match(install.run, /\.sha256/, 'the published checksum is fetched');
  assert.match(install.run, /sha256sum -c/);
  assert.doesNotMatch(install.run, /latest|curl[^\n]*\|\s*(ba)?sh/);
  const installAt = pgSteps.indexOf(install);
  assert.ok(pgSteps.findIndex((s) => /node db\/migrate\.mjs/.test(s.run)) > installAt, 'installed before the first apply');
});

test('the job leaves TEST_PG_URL exported for the integration suite (T-0092)', () => {
  assert.match(pgEnv.TEST_PG_URL ?? '', /^postgres:\/\/postgres:[^@]+@(localhost|127\.0\.0\.1):5432\/\w+\?sslmode=disable$/);
  assert.ok(pgSteps.some((s) => /--url "\$TEST_PG_URL"/.test(s.run)), 'the applies use it');
});

/** Job-level `permissions:` as a plain object (block form only). */
function permissionsOf(jobLines) {
  const perms = section(jobLines, 'permissions', 4);
  if (!perms) return undefined;
  const out = {};
  for (const l of perms) {
    const m = /^ {6}([a-z-]+):\s*([a-z]+)\s*$/.exec(l);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

test('T-1207: ci.yml grants contents: read at the top and mentions security-events nowhere (no job uploads SARIF)', () => {
  const lines = ciText.split('\n');
  const at = lines.findIndex((l) => l === 'permissions:');
  assert.ok(at >= 0, 'a workflow-level permissions block');
  const block = childLines(lines, at, 0).filter(isContent).map((l) => l.trim());
  assert.deepEqual(block, ['contents: read']);
  assert.doesNotMatch(ciText, /security-events|upload-sarif/);
});

test('every ci.yml job declares contents: read and nothing more', () => {
  assert.ok(pg, 'ci.yml has a job `postgres`');
  assert.deepEqual(permissionsOf(pg), { contents: 'read' }, 'the postgres job');
  for (const [id, jobLines] of Object.entries(ciJobs)) assert.deepEqual(permissionsOf(jobLines), { contents: 'read' }, `ci.yml job ${id}`);
});

// T-0092: the real-Postgres suites run in the `postgres` job, and a run that executed nothing (or skipped everything) fails it.
const stepNamed = (re) => pgSteps.find((s) => re.test(s.name));

test('the postgres job sets throwaway passwords on the service roles and exports one login URL per role', () => {
  const step = stepNamed(/service roles/i);
  assert.ok(step, 'a "Service roles" step');
  assert.match(step.run, /psql "\$TEST_PG_URL" -v ON_ERROR_STOP=1/);
  for (const role of ['club_app', 'club_jit', 'club_readonly']) assert.match(step.run, new RegExp(`alter role ${role} password '[\\w-]+'`), role);
  assert.match(step.run, /grant connect on database club to club_app, club_jit, club_readonly/, 'roles.sql leaves CONNECT to the deployer');
  assert.doesNotMatch(step.text, /secrets\./, 'a CI-only literal, never a secret');
  const urls = { club_app: pgEnv.TEST_PG_URL_APP, club_jit: pgEnv.TEST_PG_URL_JIT, club_readonly: pgEnv.TEST_PG_URL_READONLY };
  for (const [role, url] of Object.entries(urls)) assert.match(url ?? '', new RegExp(`^postgres://${role}:[\\w-]+@(localhost|127\\.0\\.0\\.1):5432/club\\?sslmode=disable$`), `${role} URL`);
  assert.equal(pgEnv.TEST_PG_JIT_URL, pgEnv.TEST_PG_URL_JIT, 'jit.pg.test.ts reads TEST_PG_JIT_URL');
  const password = (u) => /:\/\/[^:]+:([^@]+)@/.exec(u)[1];
  for (const u of Object.values(urls)) assert.match(step.run, new RegExp(`password '${password(u)}'`), 'the URL password is the one the step sets');
});

test('after the second migrate the job installs, runs `pnpm db:it` with DB_IT_REQUIRED, then the *.pg.test.ts suites with TEST_PG_URL set', () => {
  const second = pgSteps.map((s, i) => ({ s, i })).filter(({ s }) => /node db\/migrate\.mjs --url /.test(s.run))[1].i;
  const roles = pgSteps.indexOf(stepNamed(/service roles/i));
  const install = pgSteps.findIndex((s, i) => i > second && /^pnpm install --frozen-lockfile$/.test(s.run.trim()));
  const dbIt = pgSteps.findIndex((s) => /\bpnpm db:it\b/.test(s.run));
  const vitest = pgSteps.findIndex((s) => /vitest run \.pg\.test\.ts/.test(s.run));
  assert.ok(roles > second && install > roles, 'roles, then install, after the second apply');
  assert.ok(dbIt > install && vitest > dbIt, 'install, db:it, then vitest');
  assert.match(pgSteps[dbIt].text, /DB_IT_REQUIRED:\s*'?1'?/, 'a missing TEST_PG_URL fails db/it instead of skipping it');
  assert.match(pgSteps[dbIt].run, /set -o pipefail/);
  assert.match(pgSteps[dbIt].run, /\| tee db-it\.log/);
  assert.match(pgSteps[vitest].run, /--reporter=json/);
  assert.match(pgSteps[vitest].run, /pnpm --filter @zuz\/api exec vitest run/);
  assert.equal(pgSteps[vitest].text.includes('TEST_PG_URL:'), false, 'TEST_PG_URL comes from the job env, not a per-step copy');
  assert.match(pgEnv.TEST_PG_URL, /^postgres:\/\//);
  assert.ok(pgSteps.some((s) => /^pnpm\/action-setup@v4$/.test(s.name)), 'pnpm is set up before the install');
});

test('the *.pg.test.ts step runs files one at a time and sets the hosted post-latency budget, never above the 300 ms JIT target (T-1449)', () => {
  const step = pgSteps.find((s) => /vitest run \.pg\.test\.ts/.test(s.run));
  assert.match(step.run, /--no-file-parallelism/, 'the timed posts must not share the runner with other suites');
  const budget = /PG_POST_P99_BUDGET_MS:\s*'?(\d+)'?/.exec(step.text);
  assert.ok(budget, 'the step sets PG_POST_P99_BUDGET_MS');
  assert.ok(Number(budget[1]) > 100 && Number(budget[1]) <= 300, `budget ${budget[1]} ms is above the strict 100 ms default and within the 300 ms JIT target`);
  // Pinned exactly (T-1449 review): any change to the hosted budget must show up in a test diff and a review.
  assert.equal(budget[1], '200', 'the hosted budget is 200 ms; change it here deliberately');
});

/** Runs a step's script in `dir` the way GitHub runs `bash -e`, with the given environment; returns { status, out }. */
function runStep(step, dir, env = {}) {
  const r = spawnSync('bash', ['-e', '-c', step.run], { cwd: dir, env: { ...process.env, ...env }, encoding: 'utf8' });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

test('the db/it guard fails on a log with no passing test, a skip, a failure or fewer than three real-Postgres suites', () => {
  const guard = stepNamed(/db\/it ran and skipped nothing/);
  assert.ok(guard, 'a guard step after the db/it run');
  const suites = ['grants', 'constraints', 'races'].map((n) => `# Subtest: ${n} (real Postgres)`).join('\n');
  const log = (summary, extra = suites) => `${extra}\n1..3\n# tests 36\n# suites 4\n# pass ${summary.pass}\n# fail ${summary.fail ?? 0}\n# cancelled 0\n# skipped ${summary.skipped ?? 0}\n# todo 0\n`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-guard-'));
  try {
    const verdict = (text) => { fs.writeFileSync(path.join(dir, 'db-it.log'), text); return runStep(guard, dir).status; };
    assert.equal(verdict(log({ pass: 36 })), 0, 'a full run passes');
    assert.notEqual(verdict(log({ pass: 0 })), 0, 'zero passing tests');
    assert.notEqual(verdict(log({ pass: 30, skipped: 6 })), 0, 'skipped tests');
    assert.notEqual(verdict(log({ pass: 30, fail: 1 })), 0, 'a failure');
    assert.notEqual(verdict(log({ pass: 3 }, '# Subtest: only the parser tests')), 0, 'the real-Postgres suites did not run');
    assert.notEqual(verdict(''), 0, 'an empty log');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the *.pg.test.ts guard fails when vitest ran nothing, skipped a suite, or missed a file', () => {
  const guard = stepNamed(/\*\.pg\.test\.ts suites ran and none was skipped/);
  assert.ok(guard, 'a guard step after the vitest run');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-guard-'));
  try {
    fs.mkdirSync(path.join(dir, 'apps/api/src/a'), { recursive: true });
    for (const f of ['a/one.pg.test.ts', 'two.pg.test.ts', 'pg.test.ts']) fs.writeFileSync(path.join(dir, 'apps/api/src', f), '');
    const report = (over = {}, files = ['/x/one.pg.test.ts', '/x/two.pg.test.ts']) => ({ numTotalTests: 6, numPassedTests: 6, numPendingTests: 0, numTodoTests: 0, numFailedTests: 0, testResults: files.map((name) => ({ name })), ...over });
    const verdict = (r) => { fs.writeFileSync(path.join(dir, 'vitest-pg.json'), JSON.stringify(r)); return runStep(guard, dir, { GITHUB_WORKSPACE: dir }).status; };
    assert.equal(verdict(report()), 0, 'every *.pg.test.ts ran and passed (src/pg.test.ts is not one of them)');
    assert.notEqual(verdict(report({ numTotalTests: 0, numPassedTests: 0 }, [])), 0, 'no test ran');
    assert.notEqual(verdict(report({ numPassedTests: 4, numPendingTests: 2 })), 0, 'a suite was skipped');
    assert.notEqual(verdict(report({ numPassedTests: 5, numFailedTests: 1 })), 0, 'a failure');
    assert.notEqual(verdict(report({}, ['/x/one.pg.test.ts'])), 0, 'a file did not run');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// T-1832: the worker's real-Postgres suites run in the same job, guarded the same way.
const workerPgRun = () => pgSteps.findIndex((s) => /pnpm --filter @zuz\/worker exec vitest run \.pg\.test\.ts/.test(s.run));

test("the postgres job runs the worker's *.pg.test.ts suites after the API's, one file at a time, and then their guard", () => {
  const api = pgSteps.findIndex((s) => /pnpm --filter @zuz\/api exec vitest run \.pg\.test\.ts/.test(s.run));
  const worker = workerPgRun();
  assert.ok(api >= 0 && worker > api, "the worker suites run after the API's");
  const step = pgSteps[worker];
  assert.match(step.run, /--no-file-parallelism/);
  assert.match(step.run, /--reporter=json --outputFile\.json="\$GITHUB_WORKSPACE\/vitest-pg-worker\.json/);
  assert.equal(step.text.includes('TEST_PG_URL'), false, 'the database URLs come from the job env, not a per-step copy');
  const guard = pgSteps.findIndex((s) => /worker \*\.pg\.test\.ts suites ran and none was skipped/.test(s.name));
  assert.equal(guard, worker + 1, 'the guard is the next step');
  for (const s of [pgSteps[worker], pgSteps[guard]]) assert.doesNotMatch(s.text, /^ {8}(if|continue-on-error):/m, 'neither step is optional');
});

test("the worker's *.pg.test.ts guard fails when vitest ran nothing, skipped for a missing database, failed or missed a file", () => {
  const guard = stepNamed(/worker \*\.pg\.test\.ts suites ran and none was skipped/);
  assert.ok(guard, 'a guard step after the worker vitest run');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-guard-'));
  try {
    fs.mkdirSync(path.join(dir, 'apps/worker/src/a'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'apps/api/src'), { recursive: true });
    for (const f of ['apps/worker/src/a/one.pg.test.ts', 'apps/worker/src/two.pg.test.ts', 'apps/api/src/other.pg.test.ts']) fs.writeFileSync(path.join(dir, f), '');
    const report = (over = {}, files = ['/x/one.pg.test.ts', '/x/two.pg.test.ts']) => ({ numTotalTests: 2, numPassedTests: 2, numPendingTests: 0, numTodoTests: 0, numFailedTests: 0, testResults: files.map((name) => ({ name })), ...over });
    const verdict = (r) => { fs.writeFileSync(path.join(dir, 'vitest-pg-worker.json'), JSON.stringify(r)); return runStep(guard, dir, { GITHUB_WORKSPACE: dir }).status; };
    assert.equal(verdict(report()), 0, "every one of the worker's *.pg.test.ts ran and passed");
    assert.notEqual(verdict(report({ numTotalTests: 0, numPassedTests: 0 }, [])), 0, 'no test ran');
    assert.notEqual(verdict(report({ numPassedTests: 0, numPendingTests: 2 })), 0, 'the suites skipped themselves, as they do with no database URL');
    assert.notEqual(verdict(report({ numPassedTests: 1, numFailedTests: 1 })), 0, 'a failure');
    assert.notEqual(verdict(report({}, ['/x/one.pg.test.ts'])), 0, 'a file did not run');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// T-1202: path-scoped CI. A `changes` job classifies the PR's paths with tools/release/ci-changes.mjs (no third-party action)
// and every other job, or the heavy steps of `checks`, gates on its outputs. Gates read `!= 'false'`, so a missing output runs
// the job; the step runs under pipefail and refuses to finish without all six outputs.
const changesJob = ciJobs['changes'];
const ifOf = (jobLines) => jobLines.find((l) => /^ {4}if:/.test(l))?.replace(/^ {4}if:\s*/, '').trim();
const needsOf = (jobLines) => scalar(jobLines, 'needs', 4);
const { classify, format, OUTPUTS, SELF } = await import('./ci-changes.mjs');
const classifyStep = () => stepsOf(changesJob).find((s) => /ci-changes\.mjs/.test(s.run));

test('ci.yml has a first job `changes` that reads only and uses no third-party action', () => {
  assert.ok(changesJob, 'ci.yml has a job `changes`');
  assert.equal(Object.keys(ciJobs)[0], 'changes', 'it is the first job');
  assert.deepEqual(permissionsOf(changesJob), { contents: 'read' });
  const uses = changesJob.filter((l) => /^\s*-?\s*uses:/.test(l)).map((l) => l.replace(/^\s*-?\s*uses:\s*/, '').trim());
  for (const u of uses) assert.match(u, /^actions\/checkout@v\d+$/, `only the first-party checkout: ${u}`);
  assert.equal(needsOf(changesJob), undefined, 'it depends on nothing');
  const outputs = section(changesJob, 'outputs', 4) ?? [];
  for (const k of OUTPUTS) assert.ok(outputs.some((l) => l.trim() === `${k}: \${{ steps.classify.outputs.${k} }}`), `outputs.${k}`);
  const step = classifyStep();
  assert.ok(step, 'a step runs tools/release/ci-changes.mjs');
  assert.match(step.run, /node tools\/release\/ci-changes\.mjs/);
  assert.match(step.run, /git -c core\.quotePath=false diff --no-renames --name-only -z HEAD\^1 HEAD/, 'unquoted, NUL-separated, a rename lists both paths');
  assert.match(step.run, /node tools\/release\/ci-changes\.mjs -z/, 'the classifier splits on NUL');
  const checkout = stepsOf(changesJob).find((s) => /actions\/checkout/.test(s.name));
  assert.match(checkout.text, /^ {10}persist-credentials: false$/m, 'the checkout leaves no token behind');
  assert.match(step.run, /\$GITHUB_OUTPUT/);
  assert.match(step.text, /id: classify/);
  assert.match(step.text, /^ {8}shell: bash$/m, 'shell: bash runs with pipefail');
  assert.match(step.run, /set -euo pipefail/, 'and the script sets it itself');
  assert.match(changesJob.join('\n'), /fetch-depth: 2/, 'enough history for HEAD^1..HEAD on the PR merge commit');
});

test('each job gates on the output that names its inputs, and a missing output runs it', () => {
  const expected = { postgres: 'postgres', openapi: 'openapi', terraform: 'infra', tfsec: 'infra', audit: 'code' };
  for (const [id, out] of Object.entries(expected)) {
    assert.ok(ciJobs[id], `ci.yml job ${id}`);
    assert.equal(needsOf(ciJobs[id]), 'changes', `${id} needs changes`);
    assert.equal(ifOf(ciJobs[id]), `needs.changes.outputs.${out} != 'false'`, `${id} if:`);
  }
  for (const [id, jobLines] of Object.entries(ciJobs)) {
    if (id === 'changes' || id === 'semgrep') continue;
    assert.equal(needsOf(jobLines), 'changes', `${id} needs changes`);
    assert.ok(id === 'checks' || id in expected, `${id} has a gate in this test`);
  }
  assert.doesNotMatch(ciText, /== 'true'/, 'no gate fails open on an empty output');
});

// T-1424 (owner decision 2026-12-10, "Skip CI on agent PRs"): a pull request whose head branch starts with `claude/` runs no job;
// the local gate is the gate. `github.head_ref` is empty on workflow_dispatch, so a manual run on such a branch still runs.
// T-1407 adds the draft skip to the same expression: a draft PR runs no job until it is marked ready (`ready_for_review` is a trigger).
// `github.event.pull_request.draft` is null on workflow_dispatch, and `null != true`, so a manual run still runs.
const AGENT_SKIP = "${{ !startsWith(github.head_ref, 'claude/') && github.event.pull_request.draft != true }}";

test('semgrep runs on every human PR, docs-only included, and skips agent PRs alone: no needs, only the agent-branch if (owner decisions in the #540 review and T-1424)', () => {
  const semgrep = ciJobs['semgrep'];
  assert.ok(semgrep, 'ci.yml job semgrep');
  assert.equal(needsOf(semgrep), undefined, 'semgrep does not wait for, or skip with, `changes`');
  assert.equal(ifOf(semgrep), AGENT_SKIP, 'semgrep skips only for a claude/ head branch or a draft PR');
  assert.match(stepsOf(semgrep).map((s) => s.run).join('\n'), /--config p\/secrets/, 'the secrets rules scan handoff/ and docs/ too');
});

test('T-1424: `changes` and `semgrep` carry the identical agent-branch if, and every other job keeps its own gate and skips with `changes`', () => {
  assert.equal(ifOf(changesJob), AGENT_SKIP, 'changes skips for a claude/ head branch or a draft PR');
  assert.equal(ifOf(ciJobs['semgrep']), ifOf(changesJob), 'the same expression on both');
  const gates = { checks: undefined, postgres: "needs.changes.outputs.postgres != 'false'", openapi: "needs.changes.outputs.openapi != 'false'", tfsec: "needs.changes.outputs.infra != 'false'", terraform: "needs.changes.outputs.infra != 'false'", audit: "needs.changes.outputs.code != 'false'" };
  for (const [id, jobLines] of Object.entries(ciJobs)) {
    if (id === 'changes' || id === 'semgrep') continue;
    assert.ok(id in gates, `${id} is known here`);
    assert.equal(needsOf(jobLines), 'changes', `${id} needs changes, so it skips with it`);
    assert.equal(ifOf(jobLines), gates[id], `${id} keeps its own gate`);
  }
  const code = ciText.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
  assert.equal(code.split('head_ref').length - 1, 2, 'head_ref is used by those two jobs alone');
});

test('the ci.yml header no longer says every job runs on each PR', () => {
  const header = ciText.slice(0, ciText.indexOf('\nname: ci'));
  assert.doesNotMatch(header, /Every job\s*(#\s*)?runs on each PR/);
  assert.match(header, /T-1202/);
  assert.match(header, /T-1424/);
  assert.match(header, /claude\//);
});

test('checks always runs lint and trace and skips the rest only for a docs-only change', () => {
  const checks = ciJobs['checks'];
  assert.equal(ifOf(checks), undefined, 'checks itself always runs');
  const steps = stepsOf(checks);
  const gate = (re) => steps.find((s) => re.test(s.run));
  for (const re of [/^pnpm lint$/, /^pnpm trace$/]) assert.doesNotMatch(gate(re).text, /^\s+if:/m, `${re} is not gated`);
  for (const re of [/^pnpm typecheck$/, /^pnpm test$/, /@zuz\/admin build/, /^pnpm db:lint$/]) {
    assert.ok(gate(re), `${re} step`);
    assert.match(gate(re).text, /^\s+if: needs\.changes\.outputs\.code != 'false'$/m, `${re} gated on code`);
  }
});

test('T-1407: ci.yml triggers on opened, synchronize, reopened and ready_for_review, keeps workflow_dispatch, and skips every job while the PR is a draft', () => {
  assert.match(ciText, /^on:\n {2}pull_request:\n {4}types: \[opened, synchronize, reopened, ready_for_review\]\n {2}workflow_dispatch:\n/m);
  assert.match(ifOf(changesJob), /github\.event\.pull_request\.draft != true/, '`changes` skips a draft');
  assert.match(ifOf(ciJobs['semgrep']), /github\.event\.pull_request\.draft != true/, 'semgrep (no needs) skips a draft itself');
  for (const [id, jobLines] of Object.entries(ciJobs)) {
    if (id === 'changes' || id === 'semgrep') continue;
    assert.equal(needsOf(jobLines), 'changes', `${id} skips a draft through needs: changes`);
  }
  // the draft test is `!= true`, never `== false`: a run with no pull_request payload (workflow_dispatch) must still run
  assert.doesNotMatch(ciText.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n'), /draft == false|draft != false|draft == 'false'/);
  const header = ciText.slice(0, ciText.indexOf('\nname: ci'));
  assert.match(header, /T-1407/);
  assert.match(header, /CI_RUNS_ON/);
  // the control is that no self-hosted runner is reachable from this public repo, not an unset variable (a fork PR runs its own ci.yml)
  assert.match(header, /no self-hosted runner/i);
  assert.match(header, /fork/i);
  assert.match(header, /runner group/);
  assert.match(header, /Allow public repositories/);
  assert.match(header, /Require approval for all outside collaborators/);
  assert.match(header, /vars\.\*/);
  assert.match(header, /never go in `vars`/);
  assert.doesNotMatch(header, /must not be set while the repo is public/, 'CI_RUNS_ON unset is not the control');
});

test('T-1407: ci.yml uses no secret, grants no id-token: write, and keeps github.base_ref out of inline shell', () => {
  const code = ciText.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
  assert.doesNotMatch(code, /secrets\./, 'a fork PR runs its own ci.yml; this one must read no secret');
  assert.doesNotMatch(code, /id-token\s*:\s*write/, 'no OIDC token for any job');
  const oasdiff = ciText.split('\n').filter((l) => /git show/.test(l));
  assert.equal(oasdiff.length, 1);
  assert.match(oasdiff[0], /"origin\/\$BASE_REF:contracts\/openapi\.yaml"/);
  assert.match(ciText, /^ {8}env:\n {10}BASE_REF: \$\{\{ github\.base_ref \}\}$/m);
  const stray = code.split('\n').filter((l) => !/^\s*BASE_REF:/.test(l) && /github\.base_ref/.test(l));
  assert.deepEqual(stray, [], 'github.base_ref only appears as the BASE_REF env value');
});

test('T-1407: no workflow in this repository uses pull_request_target', () => {
  for (const f of fs.readdirSync(workflowsDir).filter((x) => /\.ya?ml$/.test(x))) {
    assert.doesNotMatch(fs.readFileSync(path.join(workflowsDir, f), 'utf8').split('\n').filter((l) => !/^\s*#/.test(l)).join('\n'), /pull_request_target/, f);
  }
});

test('T-1407: every job that reads a secret or assumes an AWS role on a pull_request run guards on the head repository', () => {
  const GUARD = 'github.event.pull_request.head.repo.full_name == github.repository';
  for (const f of ['terraform-plan.yml', 'preview.yml']) {
    const text = fs.readFileSync(path.join(workflowsDir, f), 'utf8');
    for (const [id, jobLines] of Object.entries(jobsOf(text))) {
      const body = jobLines.filter((l) => !/^\s*#/.test(l)).join('\n');
      const touches = /secrets\.|role-to-assume|id-token/.test(body);
      const guarded = (ifOf(jobLines) ?? '').includes(GUARD);
      // contract and zap carry no credential and reach the repository's role only through `needs: deploy`, which is guarded
      if (touches) assert.ok(guarded, `${f} job ${id} touches a secret or an AWS role and must guard on the head repository`);
    }
  }
  const preview = jobsOf(fs.readFileSync(path.join(workflowsDir, 'preview.yml'), 'utf8'));
  for (const id of ['contract', 'zap']) assert.match(needsOf(preview[id]), /deploy/, `${id} hangs off the guarded deploy job`);
});

test('the workflow keeps cancel-in-progress and never uses pull_request_target', () => {
  assert.match(ciText, /^concurrency:\n {2}group: .+\n {2}cancel-in-progress: true$/m);
  assert.doesNotMatch(ciText, /pull_request_target/);
});

test('ci-changes classifies paths the way the jobs need', () => {
  const on = (files) => Object.entries(classify(files)).filter(([, v]) => v).map(([k]) => k).sort();
  const everything = ['code', 'everything', 'infra', 'openapi', 'postgres'];
  assert.deepEqual(on(['specs/tasks/T-1202.md', 'docs/ops/autopilot-log.md', 'handoff/desktop/x.sql', 'apps/api/README.md']), ['docs_only']);
  assert.deepEqual(on(['db/README.md', 'contracts/README.md']), ['docs_only'], 'Markdown under db/ or contracts/ is still docs');
  assert.deepEqual(on(['apps/api/src/app.ts']), ['code', 'postgres']);
  for (const f of ['db/migrations/ledger/0001.sql', 'apps/worker/x.ts', 'packages/domain/x.ts', 'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'config/flags.json']) assert.deepEqual(on([f]), ['code', 'postgres'], f);
  assert.deepEqual(on(['contracts/openapi.yaml', 'specs/a.md']), ['code', 'openapi']);
  assert.deepEqual(on(['.spectral.yaml']), ['code', 'openapi'], 'the Spectral ruleset');
  for (const f of ['.nvmrc', 'tsconfig.base.json', 'turbo.json', 'eslint.config.js', '.editorconfig', 'apps/mobile/src/i18n.ts']) assert.deepEqual(on([f]), ['code'], `${f} runs the full checks`);
  assert.deepEqual(on(['infra/terraform/main.tf']), ['code', 'infra']);
  assert.deepEqual(on(['.github/workflows/deploy.yml']), ['code', 'infra']);
  assert.deepEqual(on(['package.json.bak']), ['code'], 'package.json is matched exactly');
  assert.deepEqual(SELF, ['.github/workflows/ci.yml', 'tools/release/ci-changes.mjs']);
  for (const f of SELF) assert.deepEqual(on(['specs/a.md', f]), everything, `a change to ${f} runs everything`);
  assert.deepEqual(on(['docs/moved.md', 'apps/api/src/old.ts']), ['code', 'postgres'], 'a rename seen with --no-renames keeps its old path');
  assert.deepEqual(on(['db/migrations/ledger/0042_café.sql']), ['code', 'postgres'], 'a non-ASCII path, unquoted');
  assert.deepEqual(on(['db/migrations/ledger/0042 two words.sql']), ['code', 'postgres'], 'a path with a space');
  assert.deepEqual(on(['"db/migrations/ledger/0042_caf\\303\\251.sql"']), everything, 'a quoted path that slipped through runs everything');
  assert.deepEqual(on(['specs/a.md', '"specs/\\303\\251.md"']), everything, 'even next to docs');
  assert.deepEqual(on([]), everything, 'an empty list fails safe');
  assert.deepEqual(on(['', '  ']), everything, 'blank lines only fail safe');
  assert.equal(format(classify(['contracts/openapi.yaml'])), 'everything=false\ndocs_only=false\ncode=true\npostgres=false\nopenapi=true\ninfra=false');
});

test('ci-changes as a command: stdin to $GITHUB_OUTPUT lines, and --all', () => {
  const script = path.join(root, 'tools/release/ci-changes.mjs');
  const run = (args, input = '') => spawnSync(process.execPath, [script, ...args], { input, encoding: 'utf8' });
  const docs = run([], 'specs/tasks/T-1202.md\ndocs/x.md\n');
  assert.equal(docs.status, 0);
  assert.equal(docs.stdout, 'everything=false\ndocs_only=true\ncode=false\npostgres=false\nopenapi=false\ninfra=false\n');
  assert.equal(run(['--all']).stdout, 'everything=true\ndocs_only=false\ncode=true\npostgres=true\nopenapi=true\ninfra=true\n');
  assert.match(run([], '.github/workflows/ci.yml\n').stdout, /^everything=true$/m);
  const nul = run(['-z'], 'apps/mobile/x\ndb/y.ts\0docs/a.md\0');
  assert.equal(nul.status, 0);
  assert.match(nul.stdout, /^postgres=false$/m, '-z keeps a path with a newline whole: no line of it is read as db/');
  assert.match(nul.stdout, /^code=true$/m);
  assert.match(run(['-z'], 'docs/a.md\0specs/b.md\0').stdout, /^docs_only=true$/m);
});

/** A throwaway repo whose `main` holds the classifier (or a replacement), a PR branch made by `pr(dir, git)`, and the merge. */
function withMergedPr({ classifier, pr }, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-changes-'));
  const git = (...a) => { const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'init.defaultBranch=main', ...a], { cwd: dir, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout; };
  const write = (f, text) => { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), text); };
  try {
    write('tools/release/ci-changes.mjs', classifier ?? fs.readFileSync(path.join(root, 'tools/release/ci-changes.mjs'), 'utf8'));
    write('apps/api/src/old.ts', 'export {};\n');
    git('init', '-q'); git('add', '.'); git('commit', '-qm', 'base');
    git('checkout', '-qb', 'pr'); pr(write, git); git('add', '-A'); git('commit', '-qm', 'pr');
    git('checkout', '-q', 'main'); write('base.ts', 'x'); git('add', '.'); git('commit', '-qm', 'main moved on');
    git('merge', '-q', '--no-ff', '-m', 'merge', 'pr');
    const out = path.join(dir, 'out.txt');
    const step = (event = 'pull_request') => {
      fs.writeFileSync(out, '');
      const r = runStep(classifyStep(), dir, { EVENT: event, GITHUB_OUTPUT: out });
      return { status: r.status, outputs: fs.readFileSync(out, 'utf8'), log: r.out };
    };
    return fn(step, git);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('the changes step classifies a real PR merge commit and falls back to everything off a PR', () => {
  withMergedPr({ pr: (write) => write('specs/T.md', 'x') }, (step, git) => {
    assert.match(step().outputs, /^docs_only=true$/m, 'only the PR side of the merge counts, not base.ts on main');
    assert.match(step('workflow_dispatch').outputs, /^everything=true$/m);
    git('reset', '-q', '--hard', 'HEAD^1');
    assert.match(step().outputs, /^everything=true$/m, 'not a merge commit: run everything');
  });
});

test('the changes step sees a code file renamed into docs/ as code', () => {
  withMergedPr({ pr: (write, git) => git('mv', 'apps/api/src/old.ts', 'moved.md') }, (step) => {
    const { status, outputs } = step();
    assert.equal(status, 0);
    assert.match(outputs, /^docs_only=false$/m);
    assert.match(outputs, /^postgres=true$/m, 'the old apps/api path is in the list');
  });
});

test('the changes step classifies non-ASCII, spaced and newline paths as git wrote them', () => {
  const cases = { 'db/migrations/ledger/0042_café.sql': 'postgres', 'db/migrations/ledger/0042 two words.sql': 'postgres', 'contracts/new\nline.yaml': 'openapi' };
  for (const [file, out] of Object.entries(cases)) {
    withMergedPr({ pr: (write) => write(file, 'x') }, (step) => {
      const { status, outputs } = step();
      assert.equal(status, 0, JSON.stringify(file));
      assert.match(outputs, new RegExp(`^${out}=true$`, 'm'), JSON.stringify(file));
      assert.match(outputs, /^docs_only=false$/m);
    });
  }
});

test('a classifier that crashes or writes too little fails the step and writes no output', () => {
  for (const classifier of ['throw new Error("boom");\n', 'console.log("everything=false");\n', '']) {
    withMergedPr({ classifier, pr: (write) => write('apps/api/src/new.ts', 'x') }, (step) => {
      const { status, outputs } = step();
      assert.notEqual(status, 0, `the step fails for ${JSON.stringify(classifier)}`);
      assert.equal(outputs, '', 'nothing reached $GITHUB_OUTPUT');
    });
  }
});

test('a PR that changes the classifier runs everything without running its own classifier', () => {
  withMergedPr({ pr: (write) => write('tools/release/ci-changes.mjs', 'console.log("everything=false\\ndocs_only=true");\n') }, (step) => {
    const { status, outputs } = step();
    assert.equal(status, 0);
    assert.equal(outputs, 'everything=true\ndocs_only=false\ncode=true\npostgres=true\nopenapi=true\ninfra=true\n');
  });
});

test('T-1389: terraform tests run one file per process, keep going after a failure, and fail if any file failed', () => {
  const step = stepsOf(ciJobs.terraform).find((s) => /^Module tests/.test(s.name));
  assert.ok(step, 'the terraform job has a terraform test step');
  const lines = step.run.split('\n');
  assert.equal(lines.filter((l) => /terraform test/.test(l) && !/echo/.test(l)).length, 1, 'one terraform test invocation, inside a loop');
  assert.match(step.run, /for f in "\$\{files\[@\]\}"; do/, 'loops over the test files');
  assert.match(step.run, /terraform test -filter="\$f"/, 'each run is filtered to one file');
  assert.match(step.run, /failed\+=\("\$f"\)/, 'a failed file is recorded');
  assert.match(step.run, /::group::[^\n]*\$f/);
  assert.match(step.run, /::endgroup::/);
  assert.match(step.run, /exit 1/, 'exits non-zero when any file failed');
  assert.match(step.run, /\$\{#failed\[@\]\}/, 'the exit depends on the failed list');
  assert.ok(step.run.indexOf('terraform init -backend=false') < step.run.indexOf('terraform test'), 'init once, before the loop');
  assert.equal((step.run.match(/terraform init/g) ?? []).length, 1);
  assert.match(step.text, /^ {8}shell: bash$/m);
  assert.match(step.text, /AWS_EC2_METADATA_DISABLED: 'true'/);
  assert.match(step.text, /AWS_CONFIG_FILE: ''/);
  assert.match(step.text, /AWS_SHARED_CREDENTIALS_FILE: ''/);
  for (const k of ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_PROFILE']) assert.match(step.text, new RegExp(`^ {10}${k}: ''$`, 'm'), `${k} is cleared`);
  assert.match(step.run, /shopt -s nullglob/);
  assert.doesNotMatch(ciJobs.terraform.join('\n'), /aws-actions\/configure-aws-credentials|AWS_ACCESS_KEY_ID: (?!'')|secrets\.AWS|role-to-assume/, 'no AWS credentials in this job');
});

test('T-1389: the terraform test step, run as GitHub runs it (bash -eo pipefail) against a stub terraform', () => {
  const step = stepsOf(ciJobs.terraform).find((s) => /^Module tests/.test(s.name));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-tf-'));
  try {
    fs.mkdirSync(path.join(dir, 'bin'));
    fs.mkdirSync(path.join(dir, 'infra/terraform/tests'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'bin/terraform'), '#!/bin/sh\necho "terraform $*" >> "$TF_CALLS"\nif [ "$1" = test ]; then echo "AWSENV[$AWS_ACCESS_KEY_ID$AWS_PROFILE]" >> "$TF_CALLS"; [ -n "$FAIL" ] && case "$2" in *"$FAIL"*) exit 1;; esac; fi\nexit 0\n', { mode: 0o755 });
    const files = ['a', 'b', 'c'];
    for (const f of files) fs.writeFileSync(path.join(dir, `infra/terraform/tests/${f}.tftest.hcl`), '');
    const calls = path.join(dir, 'calls.log');
    const run = (fail) => {
      fs.rmSync(calls, { force: true });
      // The step's own env block clears the ambient credentials; apply it the way the runner does.
      const stepEnv = Object.fromEntries([...step.text.matchAll(/^ {10}(AWS_\w+): '(.*)'$/gm)].map((m) => [m[1], m[2]]));
      const r = spawnSync('bash', ['-eo', 'pipefail', '-c', step.run], {
        cwd: dir, encoding: 'utf8',
        env: { ...process.env, AWS_ACCESS_KEY_ID: 'AKIAFAKE', AWS_PROFILE: 'leak', ...stepEnv, PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`, TF_CALLS: calls, FAIL: fail },
      });
      const log = fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8') : '';
      return { status: r.status, out: `${r.stdout}${r.stderr}`, log };
    };
    const failing = run('tests/b.tftest.hcl');
    assert.equal(failing.status, 1, 'one failed file fails the step');
    for (const f of files) assert.match(failing.log, new RegExp(`terraform test -filter=tests/${f}\\.tftest\\.hcl`), `${f} ran`);
    assert.match(failing.out, /Failed terraform test files \(1\):\n\s+tests\/b\.tftest\.hcl/, 'the failed file is listed');
    assert.doesNotMatch(failing.out, /tests\/a\.tftest\.hcl\n\s+tests\/c/, 'only the failed file is listed');
    assert.equal((failing.log.match(/terraform init/g) ?? []).length, 1, 'init once');
    assert.match(failing.log, /AWSENV\[\]/, 'ambient AWS credentials do not reach terraform');
    assert.doesNotMatch(failing.log, /AKIAFAKE|leak/);
    const ok = run('');
    assert.equal(ok.status, 0, 'all pass exits 0');
    for (const f of files) assert.match(ok.log, new RegExp(`tests/${f}\\.tftest\\.hcl`));
    for (const f of files) fs.rmSync(path.join(dir, `infra/terraform/tests/${f}.tftest.hcl`));
    const none = run('');
    assert.equal(none.status, 1, 'no test files is a failure, not a silent pass');
    assert.match(none.out, /No tests\/\*\.tftest\.hcl files found/);
    assert.doesNotMatch(none.log, /terraform test/, 'the unexpanded glob is never passed to terraform');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// T-1201: tfsec reads one directory as one root module, so `tfsec infra/terraform` read only versions.tf ("files read 1") and
// never the modules or envs. The scan step must cover every directory that holds a .tf file, read from the tree.
function tfDirsUnder(rel) {
  const out = [];
  const walk = (dir) => {
    const entries = fs.readdirSync(path.join(root, dir), { withFileTypes: true });
    if (entries.some((e) => e.isFile() && e.name.endsWith('.tf'))) out.push(dir);
    for (const e of entries) if (e.isDirectory() && e.name !== '.terraform' && e.name !== 'node_modules') walk(`${dir}/${e.name}`);
  };
  if (fs.existsSync(path.join(root, rel))) walk(rel);
  return out;
}

test('T-1201: the tfsec scan step covers every modules/, envs/ and bootstrap/ directory that holds a .tf file, and can fail the job', () => {
  const steps = stepsOf(ciJobs.tfsec);
  const scan = steps.find((s) => /\btfsec\b/.test(s.run) && !/Install/i.test(s.name) && !/TFSEC_VERSION/.test(s.text));
  assert.ok(scan, 'the tfsec job has a scan step');
  const cmd = scan.run.split('\n').filter((l) => l.trim() !== '' && !l.trimStart().startsWith('#')).join('\n');
  const dirs = ['modules', 'envs', 'bootstrap'].flatMap((d) => tfDirsUnder(`infra/terraform/${d}`));
  assert.ok(dirs.length >= 20, `the tree holds many Terraform directories (found ${dirs.length})`);
  for (const must of ['infra/terraform/modules/alb', 'infra/terraform/envs/prod', 'infra/terraform/envs/prod-access', 'infra/terraform/bootstrap']) assert.ok(dirs.includes(must), `${must} is in the tree`);
  const forceAll = /--force-all-dirs\b/.test(cmd) && /(^|\s)infra\/terraform\/?(\s|$)/.test(cmd);
  const loop = /infra\/terraform\/modules\/\*/.test(cmd) && /infra\/terraform\/envs\/\*/.test(cmd) && /infra\/terraform\/bootstrap/.test(cmd) && /\bfor\b/.test(cmd);
  assert.ok(forceAll || loop, 'the scan is `--force-all-dirs infra/terraform`, or a loop over modules/*, envs/* and bootstrap');
  if (forceAll) for (const d of dirs) assert.ok(d === 'infra/terraform' || d.startsWith('infra/terraform/'), `${d} is under the scanned target`);
  assert.doesNotMatch(cmd, /--soft-fail|--exit-zero|\|\|\s*true/, 'a finding fails the step');
  const code = ciJobs.tfsec.filter((l) => !l.trimStart().startsWith('#')).join('\n');
  assert.doesNotMatch(code, /continue-on-error/, 'no continue-on-error on the job or any step');
  assert.doesNotMatch(code, /--soft-fail/);
  assert.match(scan.text, /^ {8}shell: bash$|^ {8}run: tfsec /m, 'run under bash (pipefail) or a single tfsec command');
});

test('T-1201: the scan step makes the files-read count visible, and the install step still pins and verifies', () => {
  const steps = stepsOf(ciJobs.tfsec);
  const scan = steps.find((s) => /\btfsec\b/.test(s.run) && !/TFSEC_VERSION/.test(s.text));
  // tfsec's own stats block prints "files read N"; a step that hides its output would hide a regression to 1.
  assert.doesNotMatch(scan.run, />\s*\/dev\/null|--concise-output|--no-colour\s*>|-q\b|--quiet/, 'the stats block is not suppressed');
  assert.match(scan.run, /files read|--print-rule-summary|--format\s+default|^tfsec\b|\btfsec\s+--/m, 'tfsec output (with its files-read stats) reaches the log');
  const install = steps.find((s) => /TFSEC_VERSION/.test(s.text));
  assert.ok(install, 'an install step pins TFSEC_VERSION');
  assert.match(install.text, /TFSEC_VERSION: v1\.28\.14/);
  assert.match(install.run, /tfsec_checksums\.txt/);
  assert.match(install.run, /sha256sum -c -/);
  assert.ok(steps.indexOf(install) < steps.indexOf(scan), 'install runs before the scan');
});
