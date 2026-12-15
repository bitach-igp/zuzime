// Tests for .github/workflows/terraform-plan.yml (T-0094): a pull request that touches infra/** gets a Terraform plan of staging as one
// PR comment, made with the read-only plan role. Run with `node --test tools/release/*.test.mjs` (the root `pnpm test` does).
// The repo has no YAML dependency, so the workflow is read with a small indentation parser for the layout it uses. The steps that
// decide something (the variable check, the image tag, the comment) are run for real with bash and jq, with stub `gh` and `aws` first on
// the PATH (skipped where bash or jq is missing).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const workflowPath = '.github/workflows/terraform-plan.yml';
const text = fs.readFileSync(path.join(root, workflowPath), 'utf8');
const lines = text.split('\n');
const code = lines.filter((l) => !l.trimStart().startsWith('#')).join('\n');
const doc = fs.readFileSync(path.join(root, 'docs/setup/release.md'), 'utf8');

const indentOf = (l) => l.length - l.trimStart().length;

/** Lines nested under `header` (at `indent`), comments and blank lines dropped. */
function under(header, indent, from = lines) {
  const start = from.findIndex((l) => l === `${' '.repeat(indent)}${header}`);
  assert.notEqual(start, -1, `missing ${header}`);
  const out = [];
  for (let i = start + 1; i < from.length; i += 1) {
    const l = from[i];
    if (l.trim() === '' || l.trimStart().startsWith('#')) continue;
    if (indentOf(l) <= indent) break;
    out.push(l);
  }
  return out;
}

/** A map of `key: value` lines at exactly `indent` inside `block` (values unquoted). */
function scalars(block, indent) {
  const out = {};
  for (const l of block) {
    const m = new RegExp(`^ {${indent}}([A-Za-z_][A-Za-z0-9_-]*):\\s?(.*)$`).exec(l);
    if (m && m[2] !== '' && m[2] !== '|') out[m[1]] = m[2].replace(/^"(.*)"$/, '$1');
  }
  return out;
}

function parseJobs() {
  const jobs = {};
  let current;
  for (const l of under('jobs:', 0)) {
    const m = /^ {2}([a-z][a-z0-9_-]*):\s*$/.exec(l);
    if (m) {
      current = { id: m[1], lines: [] };
      jobs[m[1]] = current;
    } else if (current) current.lines.push(l);
  }
  for (const job of Object.values(jobs)) {
    job.props = scalars(job.lines, 4);
    const raw = [];
    const start = job.lines.findIndex((l) => l === '    steps:');
    for (const l of start === -1 ? [] : job.lines.slice(start + 1)) {
      if (indentOf(l) <= 4 && l.trim() !== '') break;
      if (/^ {6}- /.test(l)) raw.push([l.replace(/^ {6}- /, '        ')]);
      else if (raw.length > 0) raw[raw.length - 1].push(l);
    }
    job.steps = raw.map((stepLines) => {
      const step = { ...scalars(stepLines, 8), env: {}, with: {} };
      for (const key of ['env', 'with']) {
        const i = stepLines.indexOf(`        ${key}:`);
        if (i !== -1) step[key] = scalars(stepLines.slice(i + 1).filter((l, j, a) => a.slice(0, j + 1).every((x) => indentOf(x) > 8)), 10);
      }
      const r = stepLines.findIndex((l) => /^ {8}run: \|$/.test(l));
      if (r !== -1) {
        const body = [];
        for (const l of stepLines.slice(r + 1)) {
          if (l.trim() !== '' && indentOf(l) <= 8) break;
          body.push(l.slice(10));
        }
        step.run = body.join('\n');
      } else if (step.run !== undefined) step.run = String(step.run);
      return step;
    });
  }
  return jobs;
}

const jobs = parseJobs();
const jobIds = Object.keys(jobs);
const plan = jobs.plan;
const steps = plan ? plan.steps : [];
const step = (name) => {
  const s = steps.find((x) => x.name === name);
  assert.ok(s, `step "${name}"`);
  return s;
};

test('runs only on pull requests that touch infra/** or this workflow', () => {
  const on = under('on:', 0);
  assert.deepEqual(on.filter((l) => indentOf(l) === 2).map((l) => l.trim()), ['pull_request:']);
  // T-1407: a draft is skipped, and marking it ready runs the plan
  assert.ok(on.some((l) => indentOf(l) === 4 && l.trim() === 'types: [opened, synchronize, reopened, ready_for_review]'), 'types include ready_for_review');
  assert.deepEqual(under('paths:', 4, on).map((l) => l.trim()), ['- "infra/**"', `- "${workflowPath}"`]);
  assert.doesNotMatch(code, /pull_request_target|workflow_run|workflow_dispatch|^\s+push:|schedule:/m);
});

test('permissions are contents: read, id-token: write and pull-requests: write, nothing else and nowhere else', () => {
  assert.deepEqual(under('permissions:', 0).map((l) => l.trim()), ['contents: read', 'id-token: write', 'pull-requests: write']);
  assert.equal(code.match(/^\s*permissions:/gm).length, 1, 'no job widens or narrows the workflow permissions');
  assert.doesNotMatch(code, /write-all|read-all|(issues|actions|packages|deployments|statuses|checks|security-events|contents): write/);
});

test('one job, no GitHub environment (staging is the read-write role), a timeout and no fork runs', () => {
  assert.deepEqual(jobIds, ['plan']);
  assert.equal(plan.props.environment, undefined);
  assert.doesNotMatch(code, /^\s+environment:/m);
  assert.match(plan.props['timeout-minutes'] ?? '', /^\d+$/);
  assert.match(plan.props.if ?? '', /github\.event\.pull_request\.head\.repo\.full_name == github\.repository/);
  assert.match(plan.props.if ?? '', /github\.event\.pull_request\.draft != true/, 'T-1407: the plan skips a draft');
});

test('the role is vars.TF_PLAN_ROLE_ARN and the region vars.AWS_REGION: no literal region, no account id', () => {
  const creds = steps.filter((s) => (s.uses ?? '').startsWith('aws-actions/configure-aws-credentials@'));
  assert.equal(creds.length, 1);
  assert.equal(creds[0].with['role-to-assume'], '${{ vars.TF_PLAN_ROLE_ARN }}');
  assert.equal(creds[0].with['aws-region'], '${{ vars.AWS_REGION }}', 'the plan role is assumed in club-shared\'s region; staging\'s parameter is read in AWS_WORKLOAD_REGION');
  assert.equal(code.match(/role-to-assume:/g).length, 1);
  assert.doesNotMatch(text, /\b(us|eu|ap|sa|ca|me|af|il|mx|cn)-(gov-)?(north|south|east|west|central|northeast|southeast|northwest|southwest)-\d\b/);
  assert.doesNotMatch(text, /(?<![0-9])[0-9]{12}(?![0-9])/);
  assert.doesNotMatch(text, /AWS_CI_ROLE_PROD_ARN|envs\/prod|\bprod\b/);
});

test('plans infra/terraform/envs/staging only, without a lock, as zuz-plan, and never applies', () => {
  assert.equal(scalars(under('run:', 6, under('defaults:', 4, plan.lines)), 8)['working-directory'], 'infra/terraform/envs/staging');
  assert.equal(steps.filter((s) => s['working-directory'] !== undefined).length, 0, 'no step leaves the staging root');
  const planStep = step('Terraform plan');
  const cmd = /terraform plan [^\n]*/.exec(planStep.run)?.[0] ?? '';
  for (const flag of ['-lock=false', '-input=false', '-no-color', '-var assume_role_name=zuz-plan', '-detailed-exitcode']) assert.ok(cmd.includes(flag), flag);
  assert.doesNotMatch(cmd, /-out\b/, 'no saved plan exists that could be applied');
  assert.equal(code.match(/^\s*terraform plan /gm).length, 1);
  assert.match(step('Terraform init').run.trim(), /^terraform init -input=false -backend-config=backend\.hcl$/);
  assert.doesNotMatch(code, /\bapply\b|terraform (import|state|taint|untaint|force-unlock|destroy|refresh)\b/);
  assert.doesNotMatch(code, /-lock=true|-lock-timeout/);
});

test('with id-token: write, every action is pinned to a full commit SHA with its release tag beside it', () => {
  const uses = lines.filter((l) => /^\s*(- )?uses:/.test(l)).map((l) => l.replace(/^\s*(- )?uses:\s*/, ''));
  assert.ok(uses.length >= 3);
  for (const u of uses) assert.match(u, /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/, u);
  for (const a of ['actions/checkout@', 'hashicorp/setup-terraform@', 'aws-actions/configure-aws-credentials@']) assert.ok(uses.some((u) => u.startsWith(a)), a);
});

test('terraform is the pinned version, without the wrapper', () => {
  const tf = steps.find((s) => (s.uses ?? '').startsWith('hashicorp/setup-terraform@'));
  assert.ok(tf);
  assert.equal(tf.with['terraform_wrapper'], 'false');
  assert.equal(tf.with['terraform_version'], '${{ env.TERRAFORM_VERSION }}');
  const deploy = fs.readFileSync(path.join(root, '.github/workflows/deploy.yml'), 'utf8');
  const pin = /TERRAFORM_VERSION: "([0-9.]+)"/.exec(deploy)?.[1];
  assert.ok(pin);
  assert.match(text, new RegExp(`TERRAFORM_VERSION: "${pin.replace(/\./g, '\\.')}"`), 'the same Terraform as deploy.yml');
});

test('every step after the check runs only when the variables are set; the comment step always runs', () => {
  const ready = "steps.check.outputs.ready == 'true'";
  const names = steps.map((s) => s.name ?? s.uses);
  const checkAt = names.indexOf('Check the repository variables');
  assert.ok(checkAt > 0, 'the check follows the checkout');
  for (const s of steps.slice(checkAt + 1)) {
    if (s.name === 'Post or update the plan comment') {
      assert.match(s.if ?? '', /always\(\)/);
      continue;
    }
    assert.ok((s.if ?? '').includes(ready), `${s.name ?? s.uses} runs only when ready`);
  }
  assert.match(step('Compose the plan comment').if, /always\(\)/);
  assert.match(step('Fail when the plan failed').if, /steps\.plan\.outputs\.exitcode != '0' && steps\.plan\.outputs\.exitcode != '2'/);
});

test('tfvars come from the repository variable TERRAFORM_VARS_STAGING and the pager endpoint from STAGING_PAGER_ENDPOINT', () => {
  assert.equal(step('Check the repository variables').env.TFVARS, '${{ vars.TERRAFORM_VARS_STAGING }}');
  assert.equal(step('Write the Terraform variables').env.TFVARS, '${{ vars.TERRAFORM_VARS_STAGING }}');
  assert.equal(step('Write the Terraform variables').env.PAGER, '${{ secrets.STAGING_PAGER_ENDPOINT }}');
  assert.doesNotMatch(code, /vars\.TERRAFORM_VARS\b(?!_STAGING)|secrets\.PAGER_ENDPOINT/);
  assert.match(step('Terraform plan').run, /-var-file="\$RUNNER_TEMP\/tfplan\/pager\.tfvars\.json"/);
});

test('the docs say fork safety rests on the repository settings, not on the job condition', () => {
  const section = doc.slice(doc.indexOf('Terraform plan on pull requests'), doc.indexOf('## Release a commit'));
  assert.match(section, /fork pull requests/i);
  assert.match(section, /not a control/i);
  assert.doesNotMatch(section, /the whole control/);
});

test('the docs name the variables, the secret and the apply order', () => {
  for (const v of ['TF_PLAN_ROLE_ARN', 'AWS_REGION', 'AWS_WORKLOAD_REGION', 'TERRAFORM_VARS_STAGING', 'STAGING_PAGER_ENDPOINT', 'plan_role_arn', 'zuz-plan', 'zuz-github-plan']) assert.ok(doc.includes(v), v);
  const shared = doc.indexOf('Apply `envs/shared`', doc.indexOf('Terraform plan on pull requests'));
  const staging = doc.indexOf('Apply `envs/staging`', shared);
  assert.ok(shared !== -1 && staging > shared, 'envs/shared is applied before envs/staging');
});

// ---- the steps, run for real --------------------------------------------------------------------------------------------------

const haveTools = ['bash', 'jq'].every((t) => spawnSync('sh', ['-c', `command -v ${t}`]).status === 0);
const MARKER = '<!-- zuz:terraform-plan:staging -->';

/** Writes executable stubs into a fresh bin directory. */
function stubs(dir, files) {
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(bin, name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
  return bin;
}

/** Runs one step's script the way the runner does (bash -e -o pipefail), with only the given env. */
function runStep(name, env, dir, bin) {
  const s = step(name);
  const script = path.join(dir, `${name.replace(/\W+/g, '-')}.sh`);
  fs.writeFileSync(script, s.run);
  for (const f of ['GITHUB_OUTPUT', 'GITHUB_STEP_SUMMARY']) if (!fs.existsSync(path.join(dir, f))) fs.writeFileSync(path.join(dir, f), '');
  const res = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', script], {
    cwd: dir,
    encoding: 'utf8',
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      HOME: dir,
      RUNNER_TEMP: dir,
      GITHUB_OUTPUT: path.join(dir, 'GITHUB_OUTPUT'),
      GITHUB_STEP_SUMMARY: path.join(dir, 'GITHUB_STEP_SUMMARY'),
      GITHUB_SERVER_URL: 'https://github.com',
      GITHUB_REPOSITORY: 'acme/club',
      GITHUB_RUN_ID: '4242',
      ...env,
    },
  });
  return { ...res, outputs: Object.fromEntries(fs.readFileSync(path.join(dir, 'GITHUB_OUTPUT'), 'utf8').split('\n').filter(Boolean).map((l) => l.split(/=(.*)/s).slice(0, 2))) };
}

/** A `gh` stub: logs every call, answers the comment list from $GH_EXISTING, saves request bodies. */
const ghStub = [
  'echo "$*" >> "$RUNNER_TEMP/gh.log"',
  'if [ "$1" = api ] && [[ "$*" == *"--paginate"* ]]; then printf "%s" "${GH_EXISTING:-}"; exit 0; fi',
  'if [ "$1" = api ] && [[ "$*" == *"--input -"* ]]; then cat > "$RUNNER_TEMP/gh-body.json"; echo "{}"; exit 0; fi',
  'exit 1',
].join('\n');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 't0094-'));
const ROLE = `arn:aws:iam::${'1'.repeat(12)}:role/zuz-github-plan`;
const ready = { ROLE, REGION: 'us-east-1', WORKLOAD_REGION: 'eu-west-1', TFVARS: `account_id = "${'2'.repeat(12)}"\n`, CI_ROLE: 'arn:aws:iam::x:role/zuz-github-ci' };

test('with TF_PLAN_ROLE_ARN, AWS_REGION or AWS_WORKLOAD_REGION unset the job ends green with a warning and a comment saying no plan was made', { skip: !haveTools }, () => {
  for (const missing of ['ROLE', 'REGION', 'WORKLOAD_REGION', 'TFVARS']) {
    const dir = tmp();
    const bin = stubs(dir, { gh: ghStub });
    const check = runStep('Check the repository variables', { ...ready, [missing]: '' }, dir, bin);
    assert.equal(check.status, 0, check.stderr);
    assert.equal(check.outputs.ready, 'false');
    assert.match(check.stdout, /::warning::/);
    const post = runStep('Post or update the plan comment', { GH_TOKEN: 't', PR_NUMBER: '7', READY: 'false' }, dir, bin);
    assert.equal(post.status, 0, post.stderr);
    const body = JSON.parse(fs.readFileSync(path.join(dir, 'gh-body.json'), 'utf8')).body;
    assert.ok(body.startsWith(MARKER), 'the hidden marker leads the body');
    assert.match(body, /No plan was made/);
    assert.match(body, new RegExp({ ROLE: 'TF_PLAN_ROLE_ARN', REGION: 'AWS_REGION', WORKLOAD_REGION: 'AWS_WORKLOAD_REGION', TFVARS: 'TERRAFORM_VARS_STAGING' }[missing]));
    assert.match(fs.readFileSync(path.join(dir, 'gh.log'), 'utf8'), /-X POST repos\/acme\/club\/issues\/7\/comments/);
  }
});

test('the check refuses the read-write CI role and a malformed region, and passes a complete set', { skip: !haveTools }, () => {
  let dir = tmp();
  let bin = stubs(dir, {});
  let r = runStep('Check the repository variables', { ...ready, CI_ROLE: ROLE }, dir, bin);
  assert.notEqual(r.status, 0);
  assert.match(r.stdout, /::error::.*TF_PLAN_ROLE_ARN/);
  dir = tmp();
  bin = stubs(dir, {});
  r = runStep('Check the repository variables', { ...ready, REGION: 'Il Central' }, dir, bin);
  assert.notEqual(r.status, 0);
  dir = tmp();
  bin = stubs(dir, {});
  r = runStep('Check the repository variables', { ...ready, WORKLOAD_REGION: 'Il Central' }, dir, bin);
  assert.notEqual(r.status, 0);
  assert.match(r.stdout, /::error::AWS_WORKLOAD_REGION is not an AWS region name/);
  dir = tmp();
  bin = stubs(dir, {});
  r = runStep('Check the repository variables', ready, dir, bin);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(r.outputs.ready, 'true');
});

test('the image tag is the one staging runs, read as zuz-plan; a missing record falls back to a placeholder the comment names', { skip: !haveTools }, () => {
  // T-1560: the stub resolves the region the way the real CLI does: --region, then AWS_REGION, then AWS_DEFAULT_REGION (both exported by
  // configure-aws-credentials), and only then the profile's own `region`, so a profile region alone loses to the environment.
  const aws = [
    'echo "$*" >> "$RUNNER_TEMP/aws.log"',
    'if [ "$1" = configure ]; then',
    '  if [[ "$3" == profile.plan.region ]]; then printf "%s" "$4" > "$RUNNER_TEMP/profile-region"; fi',
    '  exit 0',
    'fi',
    'if [ "$1" = ssm ]; then',
    '  region="" prev=""',
    '  for a in "$@"; do if [ "$prev" = --region ]; then region="$a"; fi; prev="$a"; done',
    '  region="${region:-${AWS_REGION:-${AWS_DEFAULT_REGION:-$(cat "$RUNNER_TEMP/profile-region" 2>/dev/null)}}}"',
    '  echo "ssm-region=${region}" >> "$RUNNER_TEMP/aws.log"',
    '  if [ "$region" != "${AWS_MODE_REGION:-eu-west-1}" ]; then echo "An error occurred (AccessDeniedException) ssm:GetParameter in ${region} with an explicit deny in an identity-based policy" >&2; exit 254; fi',
    '  case "${AWS_MODE}" in',
    '    ok) echo "sha-0123456789ab";;',
    '    missing) echo "An error occurred (ParameterNotFound) when calling the GetParameter operation" >&2; exit 254;;',
    '    denied) echo "An error occurred (AccessDeniedException)" >&2; exit 254;;',
    '  esac',
    'fi',
  ].join('\n');
  const tfvars = (dir) => fs.writeFileSync(path.join(dir, 'tfplan', 'plan.auto.tfvars'), ready.TFVARS);

  let dir = tmp();
  let bin = stubs(dir, { aws });
  fs.mkdirSync(path.join(dir, 'tfplan'));
  tfvars(dir);
  // T-1560: configure-aws-credentials exports AWS_REGION and AWS_DEFAULT_REGION as club-shared's region, which beat the profile's region.
  // The deny on zuz-plan spares the parameter only in the workload region, so the call itself must carry --region.
  let r = runStep('Read the image tag staging runs', { AWS_MODE: 'ok', ROLE, WORKLOAD_REGION: 'eu-west-1', AWS_REGION: 'us-east-1', AWS_DEFAULT_REGION: 'us-east-1' }, dir, bin);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(r.outputs.tag, 'sha-0123456789ab');
  const log = fs.readFileSync(path.join(dir, 'aws.log'), 'utf8');
  assert.match(log, new RegExp(`role_arn arn:aws:iam::${'2'.repeat(12)}:role/zuz-plan`), 'assumes staging\'s zuz-plan in the tfvars account');
  assert.match(log, /ssm get-parameter --profile plan --region eu-west-1 --name \/zuz\/staging\/deployed-image-tag/);
  assert.match(log, /ssm-region=eu-west-1/, 'T-1560: and runs there although the environment says us-east-1');
  // T-1309: staging's parameter is read in the workload region, not club-shared's (AWS_REGION, where the plan role is assumed).
  assert.match(log, /configure set profile\.plan\.region eu-west-1/);
  assert.equal(step('Read the image tag staging runs').env.WORKLOAD_REGION, '${{ vars.AWS_WORKLOAD_REGION }}');

  dir = tmp();
  bin = stubs(dir, { aws });
  fs.mkdirSync(path.join(dir, 'tfplan'));
  tfvars(dir);
  r = runStep('Read the image tag staging runs', { AWS_MODE: 'missing', ROLE, WORKLOAD_REGION: 'eu-west-1' }, dir, bin);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.outputs.tag, 'plan-placeholder');
  assert.match(fs.readFileSync(path.join(dir, 'tfplan', 'notes.md'), 'utf8'), /no deployed image tag/i);

  dir = tmp();
  bin = stubs(dir, { aws });
  fs.mkdirSync(path.join(dir, 'tfplan'));
  tfvars(dir);
  r = runStep('Read the image tag staging runs', { AWS_MODE: 'denied', ROLE, WORKLOAD_REGION: 'eu-west-1' }, dir, bin);
  assert.notEqual(r.status, 0, 'any other error fails the job: the plan role is misconfigured');

  // The partition comes from the plan role's ARN, never a literal.
  assert.equal(step('Read the image tag staging runs').env.ROLE, '${{ vars.TF_PLAN_ROLE_ARN }}');
  assert.doesNotMatch(step('Read the image tag staging runs').run, /arn:aws[:-]/);
  dir = tmp();
  bin = stubs(dir, { aws });
  fs.mkdirSync(path.join(dir, 'tfplan'));
  tfvars(dir);
  r = runStep('Read the image tag staging runs', { AWS_MODE: 'ok', ROLE: ROLE.replace('arn:aws:', 'arn:aws-us-gov:'), WORKLOAD_REGION: 'eu-west-1' }, dir, bin);
  assert.equal(r.status, 0, r.stderr);
  assert.match(fs.readFileSync(path.join(dir, 'aws.log'), 'utf8'), new RegExp(`role_arn arn:aws-us-gov:iam::${'2'.repeat(12)}:role/zuz-plan`));
});

// T-0088: envs/staging takes image_digests (no default). The plan role cannot read the release record, so the plan uses the digests the
// state already records for staging's task definitions (read with `terraform show -json`, no write), and a placeholder the comment names
// when the state does not hold all five; it never fails for want of them.
test('the plan passes image_digests from the digests staging runs, or a named placeholder', { skip: !haveTools }, () => {
  const hex = (c) => `sha256:${c.repeat(64)}`;
  const DIG = { admin: hex('c'), api: hex('a'), console: hex('d'), migrate: hex('e'), worker: hex('b') };
  const REG = `${'2'.repeat(12)}.dkr.ecr.region-x.amazonaws.com`;
  const tdRes = (...images) => ({ type: 'aws_ecs_task_definition', values: { container_definitions: JSON.stringify(images.map((image) => ({ image }))) } });
  const show = (images) => JSON.stringify({ values: { root_module: { child_modules: [{ resources: images.map((i) => tdRes(i)) }, { resources: [{ type: 'aws_s3_bucket', values: {} }] }] } } });
  const all = Object.entries(DIG).map(([r, d]) => `${REG}/zuz/${r}@${d}`);
  const run = (state, rc = 0) => {
    const dir = tmp();
    fs.mkdirSync(path.join(dir, 'tfplan'));
    fs.writeFileSync(path.join(dir, 'state.json'), state);
    const bin = stubs(dir, { terraform: `echo "$*" >> "$RUNNER_TEMP/tf.log"\n[ "$1 $2" = "show -json" ] || exit 9\ncat "$RUNNER_TEMP/state.json"\nexit ${rc}` });
    const r = runStep('Read the image digests staging runs', {}, dir, bin);
    const f = path.join(dir, 'tfplan', 'digests.tfvars.json');
    const notes = path.join(dir, 'tfplan', 'notes.md');
    return { ...r, vars: fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : undefined, notes: fs.existsSync(notes) ? fs.readFileSync(notes, 'utf8') : '' };
  };
  const placeholder = Object.fromEntries(Object.keys(DIG).map((k) => [k, `sha256:${'0'.repeat(64)}`]));

  let r = run(show([...all, `${REG}/zuz/api@${DIG.api}`]));
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.vars, { image_digests: DIG });
  assert.equal(r.notes, '');

  // staging still on tags (before its first deploy by digest), one repository missing, or no readable state: the placeholder, named
  for (const [state, rc] of [[show(Object.keys(DIG).map((k) => `${REG}/zuz/${k}:sha-0123456789ab`)), 0], [show(all.slice(1)), 0], ['', 1], ['not json', 0]]) {
    r = run(state, rc);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.vars, { image_digests: placeholder });
    assert.match(r.notes, /placeholder image digests/);
  }

  assert.match(step('Read the image digests staging runs').if, /steps\.check\.outputs\.ready == 'true'/);
  const names = steps.map((x) => x.name);
  assert.ok(names.indexOf('Terraform init') < names.indexOf('Read the image digests staging runs'));
  assert.ok(names.indexOf('Read the image digests staging runs') < names.indexOf('Terraform plan'));
  assert.match(step('Terraform plan').run, /-var-file="\$RUNNER_TEMP\/tfplan\/digests\.tfvars\.json"/);
});

test('the comment carries the plan, is truncated with a pointer to the run when long, and is updated in place', { skip: !haveTools }, () => {
  const compose = (dir, bin, planText, exitcode, limit) => {
    fs.mkdirSync(path.join(dir, 'tfplan'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'tfplan', 'plan.txt'), planText);
    fs.writeFileSync(path.join(dir, 'tfplan', 'notes.md'), '- The pager endpoint is a placeholder.\n');
    return runStep('Compose the plan comment', { EXITCODE: exitcode, TAG: 'sha-0123456789ab', HEAD_SHA: 'abc123', COMMENT_PLAN_LIMIT: String(limit) }, dir, bin);
  };

  // A short plan with changes, and no earlier comment: POST.
  let dir = tmp();
  let bin = stubs(dir, { gh: ghStub });
  let r = compose(dir, bin, 'Plan: 1 to add, 0 to change, 0 to destroy.\n', '2', 60000);
  assert.equal(r.status, 0, r.stderr);
  r = runStep('Post or update the plan comment', { GH_TOKEN: 't', PR_NUMBER: '9', READY: 'true' }, dir, bin);
  assert.equal(r.status, 0, r.stderr);
  let body = JSON.parse(fs.readFileSync(path.join(dir, 'gh-body.json'), 'utf8')).body;
  assert.ok(body.startsWith(MARKER));
  assert.match(body, /Plan: 1 to add/);
  assert.match(body, /sha-0123456789ab/);
  assert.match(body, /pager endpoint is a placeholder/);
  assert.match(body, /https:\/\/github\.com\/acme\/club\/actions\/runs\/4242/);
  assert.doesNotMatch(body, /truncated/i);
  let log = fs.readFileSync(path.join(dir, 'gh.log'), 'utf8');
  assert.match(log, /api --paginate repos\/acme\/club\/issues\/9\/comments/);
  assert.match(log, /-X POST repos\/acme\/club\/issues\/9\/comments/);

  // A long plan and an earlier comment of ours: PATCH that comment, the body truncated and pointing at the run.
  dir = tmp();
  bin = stubs(dir, { gh: ghStub });
  const long = Array.from({ length: 5000 }, (_, i) => `  # resource ${i} will be updated in-place`).join('\n');
  r = compose(dir, bin, long, '2', 2000);
  assert.equal(r.status, 0, r.stderr);
  r = runStep('Post or update the plan comment', { GH_TOKEN: 't', PR_NUMBER: '9', READY: 'true', GH_EXISTING: '555\n777\n' }, dir, bin);
  assert.equal(r.status, 0, r.stderr);
  body = JSON.parse(fs.readFileSync(path.join(dir, 'gh-body.json'), 'utf8')).body;
  assert.ok(body.length < 4000, `truncated (${body.length})`);
  assert.match(body, /truncated/i);
  assert.match(body, /actions\/runs\/4242/);
  log = fs.readFileSync(path.join(dir, 'gh.log'), 'utf8');
  assert.match(log, /-X PATCH repos\/acme\/club\/issues\/comments\/555/);
  assert.doesNotMatch(log, /-X POST/);
  assert.match(log, /select\(\.user\.login == "github-actions\[bot\]"\)/, 'only the bot\'s own comment is updated');
  assert.ok(log.includes(MARKER), 'found by the hidden marker');

  // A failed plan says so.
  dir = tmp();
  bin = stubs(dir, { gh: ghStub });
  r = compose(dir, bin, 'Error: AccessDenied\n', '1', 60000);
  assert.equal(r.status, 0, r.stderr);
  assert.match(fs.readFileSync(path.join(dir, 'tfplan', 'comment.md'), 'utf8'), /plan failed/i);

  // No changes says so.
  dir = tmp();
  bin = stubs(dir, { gh: ghStub });
  r = compose(dir, bin, 'No changes. Your infrastructure matches the configuration.\n', '0', 60000);
  assert.equal(r.status, 0, r.stderr);
  assert.match(fs.readFileSync(path.join(dir, 'tfplan', 'comment.md'), 'utf8'), /no changes/i);
});

test('T-1568: terraform plan exit 0 and 2 end the job green with the plan in the comment, exit 1 ends it red', { skip: !haveTools }, () => {
  // The runner starts every step as `bash -e -o pipefail`; the step's own `set -uo pipefail` does not turn -e off, so an unguarded
  // `terraform plan -detailed-exitcode` that exits 2 (changes) ended the step on the spot, before the exit code was recorded.
  const cases = [
    { rc: '0', plan: 'No changes. Your infrastructure matches the configuration.\n', status: /No changes\./, red: false },
    { rc: '2', plan: 'Plan: 1 to add, 2 to change, 0 to destroy.\n', status: /Changes planned\./, red: false },
    { rc: '1', plan: 'Error: Failed to read the state.\n', status: /\*\*The plan failed\*\* \(exit 1\)\./, red: true },
  ];
  // The job is red when any step fails; "Fail when the plan failed" runs only when its `if` holds for the recorded exit code.
  const holds = (expr, exitcode) => new Function(`return (${expr.replace(/^\$\{\{\s*|\s*\}\}$/g, '')
    .replace(/steps\.check\.outputs\.ready/g, JSON.stringify('true'))
    .replace(/steps\.plan\.outputs\.exitcode/g, JSON.stringify(exitcode))
    .replace(/==/g, '===').replace(/!=/g, '!==')});`)();
  for (const c of cases) {
    const dir = tmp();
    const bin = stubs(dir, { gh: ghStub, terraform: 'printf "%s" "$TF_PLAN_TEXT"; exit "$TF_PLAN_RC"' });
    fs.mkdirSync(path.join(dir, 'tfplan'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'tfplan', 'notes.md'), '- The pager endpoint is a placeholder.\n');
    const env = { TAG: 'sha-0123456789ab', TF_PLAN_RC: c.rc, TF_PLAN_TEXT: c.plan };
    const planned = runStep('Terraform plan', env, dir, bin);
    assert.equal(planned.status, 0, `rc ${c.rc}: the plan step itself ends green (${planned.stderr})`);
    assert.equal(planned.outputs.exitcode, c.rc, `rc ${c.rc}: the exit code is recorded for the later steps`);
    assert.match(fs.readFileSync(path.join(dir, 'GITHUB_STEP_SUMMARY'), 'utf8'), new RegExp(`\\(exit ${c.rc}\\)`));

    const composed = runStep('Compose the plan comment', { EXITCODE: planned.outputs.exitcode, TAG: env.TAG, HEAD_SHA: 'abc123', COMMENT_PLAN_LIMIT: '60000' }, dir, bin);
    assert.equal(composed.status, 0, composed.stderr);
    const comment = fs.readFileSync(path.join(dir, 'tfplan', 'comment.md'), 'utf8');
    assert.ok(comment.startsWith(MARKER));
    assert.match(comment, c.status);
    assert.doesNotMatch(comment, /failed before the plan ran/);
    assert.ok(comment.includes(c.plan.trim()), `rc ${c.rc}: the plan is in the comment`);
    const posted = runStep('Post or update the plan comment', { GH_TOKEN: 't', PR_NUMBER: '9', READY: 'true' }, dir, bin);
    assert.equal(posted.status, 0, posted.stderr);

    const failStep = step('Fail when the plan failed');
    const failRuns = holds(failStep.if, planned.outputs.exitcode);
    assert.equal(failRuns, c.red, `rc ${c.rc}: the failing step runs only for a real failure`);
    if (failRuns) assert.notEqual(runStep('Fail when the plan failed', { EXITCODE: planned.outputs.exitcode }, dir, bin).status, 0);
  }
});

test('a job that died before composing still leaves a comment pointing at the run', { skip: !haveTools }, () => {
  const dir = tmp();
  const bin = stubs(dir, { gh: ghStub });
  const r = runStep('Post or update the plan comment', { GH_TOKEN: 't', PR_NUMBER: '3', READY: 'true' }, dir, bin);
  assert.equal(r.status, 0, r.stderr);
  const body = JSON.parse(fs.readFileSync(path.join(dir, 'gh-body.json'), 'utf8')).body;
  assert.ok(body.startsWith(MARKER));
  assert.match(body, /actions\/runs\/4242/);
});

test('T-1207: the header says what the oidc module enforces, not the pre-T-0074 subjects', () => {
  assert.doesNotMatch(text, /OIDC subject `pull_request` only|is a subject the read-write CI role trusts/);
  assert.match(text, /infra\/terraform\/modules\/oidc/);
});
