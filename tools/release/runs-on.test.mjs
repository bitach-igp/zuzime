// T-1203: every job of every workflow picks its runner from the repository variable CI_RUNS_ON, falling back to ubuntu-latest when
// the variable is unset, so the owner moves CI to the self-hosted runner (tools/runner/setup.sh) by setting one variable and back by
// deleting it. Two ci.yml jobs use a fixed host port or path, so on the self-hosted machine they go to the one instance labelled
// `zuz-serial` (one job at a time) whenever CI_RUNS_ON is set to anything. The jobs listed in EXCEPTIONS stay on GitHub-hosted runners
// for the reason beside each; docs/setup/self-hosted-runner.md repeats them. No job that may run self-hosted can mint an OIDC token
// (`id-token: write`), configure AWS credentials, or write to /usr/local/bin. Run by the root `pnpm test`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const workflowsDir = path.join(root, '.github/workflows');

const VARIABLE_FORM = `\${{ fromJSON(vars.CI_RUNS_ON || '"ubuntu-latest"') }}`;
const SERIAL_FORM = `\${{ vars.CI_RUNS_ON && fromJSON('["self-hosted","linux","x64","zuz-serial"]') || 'ubuntu-latest' }}`;

/** ci.yml jobs that must not run twice at once on one machine. */
const SERIAL = {
  'ci.yml:postgres': 'its Postgres service publishes host port 5432',
  'ci.yml:openapi': 'oasdiff reads the base contract from the fixed host path /tmp/base-openapi.yaml',
};

/** Jobs that stay on GitHub-hosted runners: a fresh VM per run, never shared with pull-request code. */
const EXCEPTIONS = {
  'preview.yml:deploy': 'mints an AWS OIDC token (non-prod CI role) and builds and pushes preview images',
  'preview.yml:destroy': 'mints an AWS OIDC token (non-prod CI role) and destroys the preview',
  'preview-app.yml:deploy': 'mints an AWS OIDC token (the standing preview role) and builds, pushes and applies the standing preview API (T-1482)',
  'terraform-plan.yml:plan': 'mints an AWS OIDC token (the plan role) and reads staging state',
  'deploy.yml:verify': 'first job of the staging deploy chain: its result gates the job that assumes the staging-deploy role',
  'deploy.yml:deploy': 'assumes the staging-deploy role (OIDC subject environment:staging) and applies Terraform to staging',
  'deploy-web.yml:deploy': 'assumes the non-prod CI role and its staging deploy role and publishes the staging web site',
  'deploy-web.yml:associations': 'assumes the non-prod CI role and its staging deploy role and publishes the staging association files (T-1903)',
  'release.yml:resolve': 'decides which commit becomes a release image; a tampered host could hand the build a commit not on main',
  'release.yml:image': 'builds and pushes the images prod runs; a shared Docker daemon and layer cache could poison them',
  'release.yml:record': 'mints an AWS OIDC token (the release role) and writes the release record of digests deploys trust (T-0087)',
  'release.yml:summary': 'part of the release chain; kept with it so release.yml is one trust domain',
  'release.yml:handoff': 'mints an AWS OIDC token (the prod handoff role, then the pipeline starter role) to start the prod pipeline (T-0079)',
  'release.yml:remigrate-preview': 'holds the repository\'s only `actions: write` token, to dispatch preview-app, a workflow that assumes an AWS role (T-1583); part of the release chain',
  'mobile-build.yml:build': 'reads the mobile-prod environment EXPO_TOKEN and submits store builds',
};

const indentOf = (l) => l.length - l.trimStart().length;
const isContent = (l) => l.trim() !== '' && !l.trimStart().startsWith('#');

/** The lines of the top-level or job-level `permissions:` block that starts at `i`, as one string. */
function permissionsAt(lines, i, indent) {
  const inline = lines[i].split('permissions:')[1].trim();
  if (inline) return inline;
  const out = [];
  for (let j = i + 1; j < lines.length && (!isContent(lines[j]) || indentOf(lines[j]) > indent); j += 1) out.push(lines[j].trim());
  return out.join('\n');
}

/** jobs.<id> -> its runs-on values (four-space indentation), its lines and its effective permissions, for the two-space layout. */
function jobsOf(text) {
  const lines = text.split('\n');
  const start = lines.indexOf('jobs:');
  assert.notEqual(start, -1, 'workflow has no jobs:');
  const top = lines.findIndex((l) => /^permissions:/.test(l));
  const workflowPermissions = top === -1 ? 'write-all' : permissionsAt(lines, top, 0);
  const jobs = {};
  let current;
  for (let i = start + 1; i < lines.length; i += 1) {
    const l = lines[i];
    if (isContent(l) && indentOf(l) === 0) break;
    const job = /^ {2}([A-Za-z][\w-]*):\s*$/.exec(l);
    if (job) {
      current = jobs[job[1]] = { runsOn: [], lines: [], permissions: workflowPermissions, calls: false };
      continue;
    }
    if (!current) continue;
    current.lines.push(l);
    const runsOn = /^ {4}runs-on:\s*(.*?)\s*$/.exec(l);
    if (runsOn) current.runsOn.push(runsOn[1]);
    if (/^ {4}uses: \.\/\.github\/workflows\//.test(l)) current.calls = true;
    if (/^ {4}permissions:/.test(l)) current.permissions = permissionsAt(lines, i, 4);
  }
  return jobs;
}

const workflows = fs.readdirSync(workflowsDir).filter((f) => /\.ya?ml$/.test(f)).sort();
const everyJob = workflows.flatMap((f) =>
  Object.entries(jobsOf(fs.readFileSync(path.join(workflowsDir, f), 'utf8'))).map(([job, j]) => ({ key: `${f}:${job}`, values: j.runsOn, ...j })),
);
// A job that calls a reusable workflow of this repository (`uses: ./.github/workflows/...`, T-0079) has no runner of its own: the called
// workflow's jobs are in the list under their own file, and are held to these rules there.
const all = everyJob.filter((j) => !j.calls);

test('the workflows were read and every job has exactly one runs-on', () => {
  assert.ok(workflows.includes('ci.yml'));
  assert.ok(all.length >= 20, `found only ${all.length} jobs`);
  for (const { key, values } of all) assert.equal(values.length, 1, `${key} has ${values.length} runs-on lines`);
});

test('every job takes its runner from CI_RUNS_ON, or is a documented exception', () => {
  for (const { key, values } of all) {
    const [value] = values;
    if (key in EXCEPTIONS) assert.equal(value, 'ubuntu-latest', `${key} is an exception (${EXCEPTIONS[key]}) and stays on ubuntu-latest`);
    else if (key in SERIAL) assert.equal(value, SERIAL_FORM, `${key} must use the zuz-serial form (${SERIAL[key]})`);
    else assert.equal(value, VARIABLE_FORM, `${key} must use runs-on: ${VARIABLE_FORM}`);
  }
});

test('no job that may run self-hosted can mint an OIDC token, assume an AWS role or write /usr/local/bin', () => {
  for (const { key, lines, permissions } of all) {
    if (key in EXCEPTIONS) continue;
    assert.doesNotMatch(permissions, /id-token:\s*write|write-all/, `${key} may run self-hosted, so it must not hold id-token: write`);
    const body = lines.filter(isContent).join('\n');
    assert.doesNotMatch(body, /configure-aws-credentials|amazon-ecr-login/, `${key} may run self-hosted, so it must not assume an AWS role`);
    assert.doesNotMatch(body, /\/usr\/local\/bin/, `${key} may run self-hosted, where the runner user cannot write /usr/local/bin`);
  }
});

test('a job that calls a reusable workflow declares no runner, no permissions of its own and no AWS step', () => {
  const callers = everyJob.filter((j) => j.calls);
  assert.deepEqual(callers.map((j) => j.key), ['release.yml:deploy-staging']);
  for (const { key, values, lines } of callers) {
    assert.equal(values.length, 0, `${key} calls a workflow, so it has no runs-on`);
    assert.doesNotMatch(lines.filter(isContent).join('\n'), /configure-aws-credentials|runs-on|steps:/, key);
  }
});

test('the exception and serial lists name only jobs that exist', () => {
  const keys = new Set(all.map((j) => j.key));
  for (const key of [...Object.keys(EXCEPTIONS), ...Object.keys(SERIAL)]) assert.ok(keys.has(key), `${key} is listed but is not a job`);
});

test('the fallback is ubuntu-latest and the self-hosted labels match the bootstrap script', () => {
  assert.match(VARIABLE_FORM, /'"ubuntu-latest"'/);
  assert.match(SERIAL_FORM, /\|\| 'ubuntu-latest' }}$/);
  const setup = fs.readFileSync(path.join(root, 'tools/runner/setup.sh'), 'utf8');
  assert.match(setup, /^SERIAL_LABEL="zuz-serial"$/m);
  assert.match(setup, /^LABELS="zuz"$/m);
  const doc = fs.readFileSync(path.join(root, 'docs/setup/self-hosted-runner.md'), 'utf8');
  assert.ok(doc.includes('["self-hosted","linux","x64","zuz"]'), 'the doc gives the CI_RUNS_ON value');
  assert.doesNotMatch(doc, /grants? (a branch author )?nothing new|no AWS credential/i);
  assert.match(doc, /root-equivalent/);
  for (const key of Object.keys(EXCEPTIONS)) assert.ok(doc.includes(key), `the doc lists the exception ${key}`);
});
