// Tests for .github/workflows/deploy.yml and tools/release/deploy/*.sh (T-0050, T-0079). Run with `node --test tools/release/*.test.mjs` (the root `pnpm test` does).
// The repo has no YAML dependency, so the workflow is read with a small indentation parser that understands exactly the layout the file uses.
// The decisions live in small scripts that the workflow calls; those are run for real, with bash and jq and a stub `aws` first on the PATH
// (skipped where bash or jq is missing).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const text = fs.readFileSync(path.join(root, '.github/workflows/deploy.yml'), 'utf8');
const lines = text.split('\n');

const indentOf = (l) => l.length - l.trimStart().length;

/** The lines of a top-level or job-level block: everything after `header` that is indented deeper than it. */
function block(from, header, headerIndent) {
  const start = from.findIndex((l, i) => l === `${' '.repeat(headerIndent)}${header}` && i >= 0);
  assert.notEqual(start, -1, `missing ${header}`);
  const out = [];
  for (let i = start + 1; i < from.length; i += 1) {
    const l = from[i];
    if (l.trim() !== '' && !l.trimStart().startsWith('#') && indentOf(l) <= headerIndent) break;
    out.push(l);
  }
  return out;
}

function parseJobs() {
  const body = block(lines, 'jobs:', 0);
  const jobs = {};
  let current;
  for (const l of body) {
    const m = /^ {2}([a-z][a-z0-9_-]*):\s*$/.exec(l);
    if (m) {
      current = { id: m[1], lines: [] };
      jobs[m[1]] = current;
    } else if (current) current.lines.push(l);
  }
  for (const job of Object.values(jobs)) {
    const stepLines = block(job.lines, 'steps:', 4);
    job.steps = [];
    for (const l of stepLines) {
      if (/^ {6}- /.test(l)) job.steps.push({ lines: [l.replace(/^ {6}- /, '        ')] });
      else if (job.steps.length > 0) job.steps[job.steps.length - 1].lines.push(l);
    }
    for (const step of job.steps) {
      const props = {};
      for (let i = 0; i < step.lines.length; i += 1) {
        const m = /^ {8}([a-z-]+):\s?(.*)$/.exec(step.lines[i]);
        if (!m) continue;
        const [, key, rest] = m;
        if (rest === '|' || rest === '>') {
          const buf = [];
          for (let j = i + 1; j < step.lines.length; j += 1) {
            const l = step.lines[j];
            if (l.trim() !== '' && indentOf(l) <= 8) break;
            buf.push(l.slice(10));
          }
          props[key] = buf.join('\n').trimEnd();
        } else props[key] = rest.trim();
      }
      step.props = props;
      step.name = props['name'] ?? props['uses'] ?? '(unnamed)';
      step.text = step.lines.join('\n');
    }
  }
  return jobs;
}

const jobs = parseJobs();
const deploy = jobs['deploy'];
const verify = jobs['verify'];
const stepIndex = (job, re) => {
  const i = job.steps.findIndex((s) => re.test(s.name));
  assert.notEqual(i, -1, `no step matching ${re}`);
  return i;
};
const runSteps = (job) => job.steps.filter((s) => s.props['run'] !== undefined);
const commandCount = (run) => run.split('\n').filter((l) => l.trim() !== '' && !l.trim().startsWith('#')).length;

const scriptDir = path.join(root, 'tools/release/deploy');
const deployScript = fs.readFileSync(path.join(scriptDir, 'deploy.sh'), 'utf8');
const PHASES = ['previous', 'mark', 'init', 'migrate-plan', 'migrate-apply', 'migrate-run', 'plan', 'apply', 'services', 'smoke', 'record', 'on-failure'];
/** The body of one phase of deploy.sh: its `name)` arm of the case, up to the closing `;;`. */
function phaseBody(name) {
  const m = new RegExp(`^  ${name}\\)\\n([\\s\\S]*?)^    ;;$`, 'm').exec(deployScript);
  assert.ok(m, `deploy.sh has the phase ${name}`);
  return m[1];
}
const phaseStep = (name) => {
  const hits = deploy.steps.filter((st) => new RegExp(`deploy\\.sh" ${name}$`).test(st.props['run'] ?? ''));
  assert.equal(hits.length, 1, `exactly one deploy.yml step runs deploy.sh ${name}`);
  return hits[0];
};
const scripts = fs.readdirSync(scriptDir).filter((f) => f.endsWith('.sh'));

// ---- structure of the workflow -------------------------------------------------------------------------------------------

test('the workflow has the two jobs and runs deploy behind verify', () => {
  assert.deepEqual(Object.keys(jobs), ['verify', 'deploy']);
  assert.match(deploy.lines.join('\n'), /^ {4}needs: verify$/m);
});

test('deploy.yml is callable with image_tag and dispatchable by hand for staging only (T-0079)', () => {
  const on = block(lines, 'on:', 0).join('\n');
  assert.match(on, /^ {2}workflow_call:$/m);
  assert.match(on, /^ {2}workflow_dispatch:$/m);
  const call = /^ {2}workflow_call:\n((?: {4}.*\n)+)/m.exec(on);
  assert.ok(call, 'workflow_call inputs');
  assert.match(call[1], /image_tag:[\s\S]*type: string[\s\S]*required: true/);
  assert.doesNotMatch(call[1], /environment/);
  const env = /^ {6}environment:\n((?: {8}.*\n)+)/m.exec(on);
  assert.ok(env, 'environment input');
  assert.match(env[1], /type: choice/);
  assert.match(env[1], /required: true/);
  assert.deepEqual([...env[1].matchAll(/^ {10}- (\S+)$/gm)].map((m) => m[1]), ['staging']);
  const tag = /^ {6}image_tag:\n((?: {8}.*\n)+)/m.exec(on);
  assert.ok(tag, 'image_tag input');
  assert.match(tag[1], /type: string/);
  assert.match(tag[1], /required: true/);
});

test('image_tag is validated against ^sha-[0-9a-f]{12}$ in both jobs, before any AWS call', () => {
  for (const job of [verify, deploy]) {
    const i = job.steps.findIndex((s) => (s.props['run'] ?? '').includes('^sha-[0-9a-f]{12}$'));
    assert.notEqual(i, -1, `${job.id} validates the tag`);
    const aws = job.steps.findIndex((s) => (s.props['uses'] ?? '').startsWith('aws-actions/configure-aws-credentials'));
    assert.ok(i < aws, `${job.id} validates before it assumes a role`);
  }
});

test('one staging deploy at a time, never cancelling a running deploy (a cancelled apply holds the state lock)', () => {
  const c = block(lines, 'concurrency:', 0).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  assert.deepEqual(c, ['group: deploy-staging', 'cancel-in-progress: false']);
});

test('permissions are least privilege: contents read and id-token write only', () => {
  const p = block(lines, 'permissions:', 0).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  assert.deepEqual(p.sort(), ['contents: read', 'id-token: write']);
  assert.ok(!/^ {4}permissions:/m.test(text), 'no job widens the permissions');
});

test('the deploy job runs on the GitHub environment staging, and the region is the AWS_REGION repository variable', () => {
  assert.match(deploy.lines.join('\n'), /^ {4}environment: staging$/m);
  assert.match(deploy.lines.join('\n'), /^ {6}ENVIRONMENT: staging$/m);
  assert.match(block(lines, 'env:', 0).join('\n'), /^ {2}AWS_REGION: \$\{\{ vars\.AWS_REGION \}\}$/m);
  assert.doesNotMatch(text, /\b[a-z]{2}-(?:north|south|east|west|central|northeast|southeast)-\d\b/);
});

test('credentials come from OIDC; every aws call names a deploy-role profile', () => {
  assert.doesNotMatch(text, /aws-access-key-id|aws-secret-access-key|secrets\.AWS_/i);
  // T-0070: the deploy job's role is chosen by environment (see the prod-trust tests below); verify keeps the non-prod role.
  assert.match(deploy.lines.join('\n'), /role-to-assume: \$\{\{ env\.DEPLOY_CI_ROLE \}\}/);
  assert.match(verify.lines.join('\n'), /role-to-assume: \$\{\{ vars\.AWS_CI_ROLE_ARN \}\}/);
  const sources = [
    ...[verify, deploy].flatMap((j) => runSteps(j).map((s) => [s.name, s.props['run']])),
    ...scripts.map((f) => [f, fs.readFileSync(path.join(scriptDir, f), 'utf8')]),
  ];
  for (const [name, src] of sources) {
    for (const l of src.split('\n')) {
      const t = l.trim();
      if (t.startsWith('#') || t.startsWith('echo') || !/\baws (ssm|ecs|logs|sts)\b/.test(t)) continue;
      // T-0088: the one exception, verify's read of the release record in club-shared as the non-prod CI role itself.
      if (name === 'Read the release record and check every digest is in ECR' && /aws ssm get-parameter --name "\$name"/.test(t)) continue;
      // T-0090: the staging record writes go through zuz-deploy-record ("$RECORD_PROFILE", `record` on staging).
      assert.match(t, /--profile (deploy|staging|"\$profile"|"\$RECORD_PROFILE")/, `${name}: ${t}`);
    }
  }
  const profiles = fs.readFileSync(path.join(scriptDir, 'configure-profiles.sh'), 'utf8');
  assert.match(profiles, /role\/zuz-deploy/);
  assert.match(profiles, /credential_source = Environment/);
});

test('both environments need the pager secret (https://), checked before anything changes', () => {
  const check = deploy.steps[stepIndex(deploy, /Check the inputs, the variables and the secrets/)];
  assert.match(check.props['run'], /\[\[ "\$PAGER" != https:\/\/\* \]\]/);
  assert.doesNotMatch(check.props['run'], /ENVIRONMENT" = "prod" \] && \[ -z "\$PAGER"/);
  assert.ok(stepIndex(deploy, /Check the inputs, the variables and the secrets/) < stepIndex(deploy, /Plan the migrate task definition only/));
  assert.match(deploy.lines.join('\n'), /TF_VAR_pager_endpoint: \$\{\{ secrets\.PAGER_ENDPOINT \}\}/);
});

test('terraform plans go to the job summary and the saved plan is what is applied', () => {
  const plan = phaseBody('plan');
  assert.match(plan, /-out=deploy\.tfplan/);
  assert.match(plan, /\$summary/);
  assert.match(deployScript, /summary="\$\{GITHUB_STEP_SUMMARY:-\/dev\/null\}"/);
  assert.match(plan, /-var "image_tag=\$\{tag\}"/);
  const apply = phaseBody('apply');
  assert.match(apply, /terraform apply .*deploy\.tfplan\n$/);
  assert.doesNotMatch(apply, /auto-approve/);
  assert.equal(phaseStep('apply').props['id'], 'apply_all');
});

test('the migrate task runs and must exit 0 BEFORE anything that can roll a service', () => {
  const idx = {
    previous: stepIndex(deploy, /previously deployed tag/),
    mark: stepIndex(deploy, /Mark the deploy in progress/),
    planMigrate: stepIndex(deploy, /Plan the migrate task definition only/),
    applyMigrate: stepIndex(deploy, /Apply the migrate task definition/),
    runMigrate: stepIndex(deploy, /Run the migrate task and wait for exit 0/),
    planAll: stepIndex(deploy, /Plan the whole root/),
    applyAll: stepIndex(deploy, /Apply the saved plan/),
    wait: stepIndex(deploy, /Wait for every ECS service/),
    smoke: stepIndex(deploy, /Smoke suite/),
    record: stepIndex(deploy, /Record the deployed tag in SSM/),
  };
  const order = Object.values(idx);
  assert.deepEqual(order, [...order].sort((a, b) => a - b), 'steps appear in the designed order');
  // Each step is one phase of deploy.sh, and the phases run in the script's order (the guarded-set check sits between init and mark).
  const phases = deploy.steps.map((st) => /deploy\.sh" ([a-z-]+)$/.exec(st.props['run'] ?? '')?.[1]).filter(Boolean);
  // `init` runs before the guarded-set check and the mark, so the run order differs from the phase list's in those two.
  assert.deepEqual(phases, ['previous', 'init', 'mark', ...PHASES.slice(3)]);
  for (const name of PHASES) phaseBody(name);
  for (const st of deploy.steps.slice(0, idx.runMigrate + 1)) {
    const run = st.props['run'] ?? '';
    if (/terraform (plan|apply)/.test(run)) {
      // T-0090: the guarded-set check plans the whole root to guard.tfplan, which nothing applies (asserted below).
      assert.ok(/terraform plan [^\n]*-out=guard\.tfplan/.test(run) && !/terraform apply/.test(run), `${st.name} touches terraform before the migrate task ran`);
    }
  }
  const plan = phaseBody('migrate-plan');
  assert.match(plan, /-target=module\.migrate\b/);
  assert.match(plan, /-out=migrate\.tfplan/);
  assert.match(plan, /check-plan\.sh" migrate-plan\.json module\.migrate\./);
  assert.match(phaseBody('migrate-apply'), /terraform apply [^\n]*migrate\.tfplan/);
  assert.match(phaseBody('migrate-run'), /run-migrate\.sh/);
  assert.match(phaseBody('services'), /check-services\.sh/);
  // deploy.sh's order is the workflow's: the migrate phases come before the whole-root plan and apply.
  const at = (name) => deployScript.indexOf(`\n  ${name})\n`);
  assert.ok(at('migrate-run') < at('plan') && at('plan') < at('apply') && at('apply') < at('services') && at('services') < at('smoke') && at('smoke') < at('record'));
});

test('the account check, the previous-tag read and the in-progress mark come before the first change', () => {
  const account = stepIndex(deploy, /same account/);
  assert.ok(account < stepIndex(deploy, /previously deployed tag/));
  assert.ok(stepIndex(deploy, /Write the Terraform variables/) < account);
  assert.match(phaseBody('mark'), /aws ssm put-parameter .*\/zuz\/\$\{env_name\}\/deploy-in-progress.* --overwrite/);
  // T-0090: the mark is set after `terraform init` and the guarded-set check (neither changes anything), so a deploy the check refuses
  // leaves no marker behind; it is still set before the first plan that is applied.
  const at = stepIndex(deploy, /Mark the deploy in progress/);
  assert.ok(stepIndex(deploy, /Terraform init/) < at);
  assert.ok(stepIndex(deploy, /Refuse a deploy that would change the guarded set/) < at);
  assert.ok(at < stepIndex(deploy, /Plan the migrate task definition only/));
});

test('the smoke suite runs the documented non-strict command; a failure names the previous tag, or says there is none', () => {
  const s = phaseStep('smoke');
  const run = phaseBody('smoke');
  assert.match(run, /tools\/smoke\/index\.mjs/);
  assert.doesNotMatch(run, /--strict/);
  for (const flag of ['--base-url', '--jit-url', '--admin-url', '--web-url', '--expected-tag']) assert.ok(run.includes(flag), flag);
  assert.doesNotMatch(run, /--console-url|--openapi-url/);
  // T-1174: after the per-market loop, the public API host (hosts.api) is smoked once, API only, before the failure message.
  assert.match(run, /apihost="\$\(field '\.api'\)"/);
  assert.match(run, /--base-url "https:\/\/\$\{apihost\}" --expected-tag "\$tag"/);
  assert.ok(run.indexOf('done') < run.indexOf('apihost=') && run.indexOf('apihost=') < run.indexOf('The smoke suite failed'));
  assert.match(s.text, /PREVIOUS: \$\{\{ steps\.previous\.outputs\.value \}\}/);
  assert.match(run, /sha-\*\) hint=.*image_tag=\$\{previous\}/);
  assert.match(run, /nothing to roll back to/);
  assert.doesNotMatch(run, /image_tag=none/);
});

test('the tag and time are recorded last, then the in-progress mark is cleared', () => {
  const rec = phaseStep('record');
  const run = phaseBody('record');
  assert.match(run, /aws ssm put-parameter .*\/zuz\/\$\{env_name\}\/deployed-image-tag.* --overwrite/);
  assert.match(run, /\/zuz\/\$\{env_name\}\/deployed-at/);
  assert.ok(run.indexOf('deployed-image-tag') < run.indexOf('delete-parameter') && run.includes('deploy-in-progress'));
  assert.ok(!rec.props['if'], 'no if: it runs only when every earlier step passed');
  assert.equal(deploy.steps.indexOf(rec), stepIndex(deploy, /Smoke suite/) + 1);
});

test('T-0079: the prod gate script and its tests are gone, and no GitHub workflow runs a prod gate', () => {
  assert.equal(fs.existsSync(path.join(scriptDir, 'prod-gate.sh')), false);
  assert.ok(!fs.readdirSync(path.join(root, '.github/workflows')).some((f) => /prod-gate/.test(fs.readFileSync(path.join(root, '.github/workflows', f), 'utf8'))));
  assert.doesNotMatch(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').filter((l) => /^(maybe|test)\(/.test(l)).join('\n'), /prod gate:/);
  assert.equal(verify.steps.findIndex((s) => /Prod gate/i.test(s.name)), -1);
  assert.equal(deploy.steps.findIndex((s) => /Prod gate/i.test(s.name)), -1);
});

// ---- no prod path is left in GitHub (T-0070, T-0078, T-0079) -----------------------------------------------------------------

const wf = (name) => fs.readFileSync(path.join(root, '.github/workflows', name), 'utf8');
const tf = (rel) => fs.readFileSync(path.join(root, 'infra/terraform', rel), 'utf8');
const workflowFiles = fs.readdirSync(path.join(root, '.github/workflows')).filter((f) => /\.ya?ml$/.test(f));
const codeOf = (t) => t.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');

test('T-0079: no workflow references the prod CI role, declares the environment prod or production, or reads the prod account', () => {
  assert.ok(workflowFiles.includes('deploy.yml') && workflowFiles.includes('deploy-web.yml') && workflowFiles.includes('release.yml'));
  for (const f of workflowFiles) {
    const code = codeOf(wf(f));
    assert.doesNotMatch(code, /AWS_CI_ROLE_PROD_ARN/, f);
    assert.doesNotMatch(code, /^\s+environment:\s*['"]?(prod|production)\b/m, f);
    assert.doesNotMatch(code, /environment: \$\{\{[^}]*'prod'/, f);
    assert.doesNotMatch(code, /AWS_PROD_ACCOUNT_ID/, f);
  }
  // deploy-web.yml loses its prod option and its prod-only role.
  const web = wf('deploy-web.yml');
  const options = /^ {6}environment:\n(?: {8}.*\n)*? {8}options:\n((?: {10}- .*\n)+)/m.exec(web);
  assert.ok(options, 'deploy-web has an environment choice');
  assert.deepEqual([...options[1].matchAll(/- (\S+)/g)].map((m) => m[1]), ['staging']);
  assert.doesNotMatch(codeOf(web).replace(/^\s+(description:|echo "::error::).*$/gm, ''), /\bprod\b|production|PROD_ACCOUNT|CI_ROLE_PROD/);
  assert.match(web, /DEPLOY_CI_ROLE: \$\{\{ vars\.AWS_CI_ROLE_ARN \}\}/);
  // No workflow reads a pipeline variable through the #{variables.*} syntax.
  for (const f of workflowFiles) assert.doesNotMatch(wf(f), /#\{variables\./, f);
  // Verify still holds the non-prod role alone.
  assert.doesNotMatch(verify.lines.join('\n'), /AWS_CI_ROLE_PROD_ARN|DEPLOY_CI_ROLE|--profile deploy/);
  for (const name of ['preview.yml', 'release.yml', 'ci.yml']) assert.doesNotMatch(wf(name), /AWS_CI_ROLE_PROD_ARN/, name);
  const preview = wf('preview.yml');
  assert.match(preview, /^ {2}pull_request:$/m);
  assert.doesNotMatch(preview, /environment:\s*prod|AWS_PROD_ACCOUNT_ID/);
  assert.match(preview, /role-to-assume: \$\{\{ vars\.AWS_CI_ROLE_ARN \}\}/);
});

test('T-0070, T-0076: prod\'s deploy role trusts the prod CI role alone; staging trusts the non-prod, prod, staging-deploy and standing-preview roles', () => {
  const trust = (hcl) => /data "aws_iam_policy_document" "deploy_trust" \{[\s\S]*?identifiers = (\[[^\]]*\])/.exec(hcl)?.[1];
  assert.equal(trust(tf('envs/prod/main.tf')), '[local.ci_prod_role_arn]');
  assert.equal(trust(tf('envs/staging/main.tf')), '[local.ci_role_arn, local.ci_prod_role_arn, local.staging_deploy_ci_role_arn, local.preview_app_ci_role_arn]');
  assert.doesNotMatch(tf('envs/prod/main.tf'), /ci_role_arn\b/);
  assert.match(tf('envs/prod/main.tf'), /ci_prod_role_arn = "arn:aws:iam::\$\{var\.shared_account_id\}:role\/zuz-github-ci-prod"/);
  const shared = tf('envs/shared/main.tf');
  assert.match(shared, /assumable_role_arns\s+= \[local\.deploy_role_arns\["staging"\]\]/);
  assert.match(shared, /prod_deploy_role_arn\s+= local\.deploy_role_arns\["prod"\]/);
  // T-0074, T-0078: the prod CI role trusts no GitHub OIDC subject at all, whatever the repository's subject template: one Allow for
  // one AWS principal, the account root before the cut-over (overridden by a Deny of every principal) and the prod pipeline's deploy
  // build role after it. tests/oidc.tftest.hcl checks both shapes.
  const mod = tf('modules/oidc/main.tf');
  const prodTrust = /data "aws_iam_policy_document" "trust_prod" \{([\s\S]*?)\n\}/.exec(mod)?.[1] ?? '';
  assert.equal((prodTrust.match(/effect\s+= "Allow"/g) ?? []).length, 1);
  assert.match(prodTrust, /effect\s+= "Deny"/);
  assert.match(prodTrust, /identifiers = \[local\.prod_trusted_principal\]/);
  assert.match(mod, /prod_trusted_principal = var\.prod_pipeline_cutover \? var\.prod_pipeline_deploy_role_arn : local\.account_root_arn/);
  assert.match(mod, /account_root_arn\s+= "arn:\$\{data\.aws_partition\.current\.partition\}:iam::\$\{data\.aws_caller_identity\.current\.account_id\}:root"/);
  assert.doesNotMatch(prodTrust, /Federated|githubusercontent|condition/);
});

// T-1559: the called job's `secrets.PAGER_ENDPOINT` is empty unless the caller passes it (release run 49410305815: the pager check failed with
// PAGER empty while vars.TERRAFORM_VARS, a variable, printed). The job keeps `environment: staging`, which is what the OIDC trust and the
// environment's own secret value need; the declaration here makes a caller that forgets to pass it a startup error, not an empty string.
test('T-1559: workflow_call declares PAGER_ENDPOINT as a required secret; the deploy job keeps its environment and reads it once per use', () => {
  const on = block(lines, 'on:', 0).join('\n');
  const call = /^ {2}workflow_call:\n((?: {4}.*\n)+)/m.exec(on);
  assert.ok(call, 'workflow_call block');
  const secrets = /^ {4}secrets:\n((?: {6,}.*\n)+)/m.exec(call[1]);
  assert.ok(secrets, 'workflow_call declares secrets');
  assert.deepEqual([...secrets[1].matchAll(/^ {6}([A-Za-z0-9_]+):$/gm)].map((m) => m[1]), ['PAGER_ENDPOINT']);
  assert.match(secrets[1], /^ {8}required: true$/m);
  // Only workflow_call carries it: the dispatch path declares no secrets (a dispatched run reads the environment's own).
  assert.doesNotMatch(on.slice(on.indexOf('  workflow_dispatch:')), /secrets:/);
  assert.match(deploy.lines.join('\n'), /^ {4}environment: staging$/m);
  const code = codeOf(text);
  assert.deepEqual([...code.matchAll(/\$\{\{\s*secrets\.([A-Za-z0-9_]+)\s*\}\}/g)].map((m) => m[1]), ['PAGER_ENDPOINT', 'PAGER_ENDPOINT']);
});

test('T-0076, T-0079: deploy.yml is started by workflow_call and workflow_dispatch alone: no pull_request_target, no push', () => {
  // zuz-github-staging-deploy trusts deploy.yml on environment:staging from main: the subject carries the caller's ref and this file as
  // job_workflow_ref, so a release.yml run on another branch cannot assume it. pull_request_target runs the file with a pull request's
  // event and the base branch's ref; it may not appear, in the trigger block or anywhere else outside comments.
  const code = codeOf(wf('deploy.yml'));
  assert.doesNotMatch(code, /\bpull_request_target\b/);
  const on = /^on:[ \t]*\n((?:[ \t]+.*\n|[ \t]*\n)*)/m.exec(code);
  assert.ok(on, 'deploy.yml has a block-style `on:` section');
  const triggers = [...on[1].matchAll(/^ {2}([A-Za-z_]+):/gm)].map((m) => m[1]);
  assert.deepEqual(triggers, ['workflow_call', 'workflow_dispatch']);
  // The only caller is release.yml's deploy-staging job, with the release tag and nothing else.
  const callers = workflowFiles.filter((f) => /^\s*-?\s*uses:\s*['"]?[^\s'"]*workflows\/deploy\.yml(@[^\s'"]+)?['"]?\s*$/m.test(codeOf(wf(f))));
  assert.deepEqual(callers, ['release.yml']);
  // The OIDC subject does not name the caller, so this test is what keeps release.yml the only one: no workflow may start from another
  // workflow's run or from a pull request's base context.
  for (const f of workflowFiles) assert.doesNotMatch(codeOf(wf(f)), /\b(pull_request_target|workflow_run)\b/, f);
});

test('a failed deploy says how to roll back only when the services were applied', () => {
  const step = deploy.steps[stepIndex(deploy, /Say how the failed deploy stands/)];
  assert.equal(step.props['if'], '${{ failure() }}');
  assert.match(step.text, /APPLY_OUTCOME: \$\{\{ steps\.apply_all\.outcome \}\}/);
  assert.match(step.props['run'], /deploy\.sh" on-failure$/);
  const body = phaseBody('on-failure');
  assert.match(body, /\[ "\$\{APPLY_OUTCOME:-skipped\}" != "skipped" \]/);
  assert.match(body, /nothing to roll back to/);
  assert.doesNotMatch(body, /image_tag `none`/);
  assert.ok(body.indexOf('failed after the services were applied') < body.indexOf('stopped before the services were applied'));
});

test('every multi-command run step and every script sets pipefail', () => {
  for (const job of [verify, deploy]) {
    for (const s of runSteps(job)) {
      if (commandCount(s.props['run']) > 1) assert.match(s.props['run'], /^set -euo pipefail$/m, `${job.id}: ${s.name}`);
      if (/\|\s*tee\b/.test(s.props['run'])) assert.match(s.props['run'], /set -euo pipefail/, s.name);
    }
  }
  for (const f of scripts) {
    if (f === 'lib.sh') continue;
    assert.match(fs.readFileSync(path.join(scriptDir, f), 'utf8'), /^set -euo pipefail$/m, f);
  }
});

test('no expression is interpolated into a run script: inputs reach scripts only through env', () => {
  for (const job of [verify, deploy]) {
    for (const s of runSteps(job)) {
      assert.doesNotMatch(s.props['run'], /\$\{\{/, `${job.id}: ${s.name} interpolates an expression into its script`);
    }
  }
  assert.doesNotMatch(runSteps(deploy).map((s) => s.props['run']).join('\n'), /inputs\./);
  assert.match(deploy.lines.join('\n'), /^ {6}TAG: \$\{\{ inputs\.image_tag \}\}$/m);
  assert.match(deploy.lines.join('\n'), /^ {6}ENVIRONMENT: staging$/m);
});

test('actions are pinned to the major versions release.yml and preview.yml use', () => {
  const uses = [...text.matchAll(/uses: ([\w./-]+)@(\S+)/g)].map((m) => `${m[1]}@${m[2]}`).sort();
  assert.deepEqual([...new Set(uses)], ['actions/checkout@v4', 'actions/setup-node@v4', 'aws-actions/configure-aws-credentials@v4', 'hashicorp/setup-terraform@v3']);
});

test('both Terraform roots export the service names the workflow waits on', () => {
  for (const env of ['staging', 'prod']) {
    const tf = fs.readFileSync(path.join(root, 'infra/terraform/envs', env, 'main.tf'), 'utf8');
    assert.match(tf, /output "ecs_service_names"/, env);
    assert.doesNotMatch(tf, /no workflow does/, env);
  }
});

test('the docs describe the real flow and the IAM limit', () => {
  const release = fs.readFileSync(path.join(root, 'docs/setup/release.md'), 'utf8');
  assert.doesNotMatch(release, /a card of its own/);
  assert.match(release, /deploy\.yml/);
  const deployDoc = fs.readFileSync(path.join(root, 'docs/setup/deploy.md'), 'utf8');
  for (const needle of ['deploy.yml', 'deploy.sh', 'handoff', 'TERRAFORM_VARS', 'PAGER_ENDPOINT', '/zuz/<env>/deployed-image-tag', 'deploy-in-progress', 'roll back', 'AWS_STAGING_DEPLOY_ROLE_ARN', 'zuz-deploy-record', '--codebuild', 'deploy-web.yml']) assert.ok(deployDoc.includes(needle), needle);
  // T-0079: the prod environment, its role and account variable and its reviewers are gone from this page.
  assert.doesNotMatch(deployDoc, /AWS_CI_ROLE_PROD_ARN|AWS_PROD_ACCOUNT_ID|required reviewers|prod-gate/);
  const pipelineDoc = fs.readFileSync(path.join(root, 'docs/setup/prod-pipeline.md'), 'utf8');
  for (const needle of ['AWS_PROD_HANDOFF_ROLE_ARN', 'AWS_PROD_PIPELINE_STARTER_ROLE_ARN', 'PROD_PIPELINE_NAME', 'GitHub environment `prod`']) assert.ok(pipelineDoc.includes(needle), needle);
  assert.doesNotMatch(deployDoc, /No IAM change was needed/);
});

// ---- the scripts, run for real with a stub `aws` --------------------------------------------------------------------------

const haveTools = ['bash', 'jq'].every((c) => spawnSync(c, ['--version'], { stdio: 'ignore' }).status === 0) && process.platform !== 'win32';
const maybe = haveTools ? test : test.skip;

/** A scratch directory with a stub `aws` first on the PATH. `body` is bash; $STUB is the directory, every call is appended to $STUB/calls. */
function sandbox(body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-wf-'));
  fs.writeFileSync(path.join(dir, 'aws'), `#!/usr/bin/env bash\nSTUB="${dir}"\necho "$*" >> "$STUB/calls"\n${body}\n`, { mode: 0o755 });
  return {
    dir,
    write: (name, content) => fs.writeFileSync(path.join(dir, name), content),
    calls: () => (fs.existsSync(path.join(dir, 'calls')) ? fs.readFileSync(path.join(dir, 'calls'), 'utf8') : ''),
    env: (extra = {}) => ({ PATH: `${dir}${path.delimiter}${process.env['PATH']}`, HOME: dir, ...extra }),
    run(script, args, extra = {}) {
      return spawnSync('bash', [path.join(scriptDir, script), ...args], { env: this.env(extra), encoding: 'utf8', timeout: 30000 });
    },
    done: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}
const withSandbox = (body, fn) => {
  const sb = sandbox(body);
  try {
    return fn(sb);
  } finally {
    sb.done();
  }
};
const TAG = 'sha-0123456789ab';
const OTHER = 'sha-fedcba987654';
// T-0088: the release record's digests, keyed by repository.
const APPS = ['admin', 'api', 'console', 'migrate', 'worker'];
const hex = (c) => `sha256:${c.repeat(64)}`;
const DIG = { admin: hex('c'), api: hex('a'), console: hex('d'), migrate: hex('e'), worker: hex('b') };
const DIGESTS = JSON.stringify(DIG);
const RECORD = (over = {}) => JSON.stringify({ commit: '0123456789ab'.padEnd(40, '0'), images: DIG, tag: TAG, ...over });
const REG = '111111111111.dkr.ecr.us-east-1.amazonaws.com';

maybe('the input check refuses a bad tag, a ref that is not main and an unset region', () => {
  const step = verify.steps[stepIndex(verify, /Check the inputs/)];
  const base = { GITHUB_REF: 'refs/heads/main', TAG, ENVIRONMENT: 'staging', CI_ROLE: 'arn:aws:iam::111111111111:role/x', REGISTRY_ID: '111111111111', STAGING_ACCOUNT: '222222222222', AWS_REGION: 'r-1', AWS_WORKLOAD_REGION: 'eu-west-1' };
  const run = (extra) => spawnSync('bash', ['-e', '-c', step.props['run']], { env: { PATH: process.env['PATH'], ...base, ...extra }, encoding: 'utf8' }).status;
  assert.equal(run({}), 0);
  assert.equal(run({ TAG: 'sha-0123456789a' }), 1);
  assert.equal(run({ TAG: 'sha-0123456789ab; echo hi' }), 1);
  assert.equal(run({ TAG: '$(touch pwned)' }), 1);
  assert.equal(run({ TAG: 'sha-0123456789AB' }), 1);
  assert.equal(run({ GITHUB_REF: 'refs/heads/feature' }), 1);
  assert.equal(run({ REGISTRY_ID: '' }), 1);
  assert.equal(run({ AWS_REGION: '' }), 1, 'no AWS_REGION variable');
  assert.equal(run({ AWS_WORKLOAD_REGION: '' }), 1, 'no AWS_WORKLOAD_REGION variable');
  assert.equal(run({ AWS_WORKLOAD_REGION: 'Not A Region' }), 1, 'not a region name');
  assert.equal(run({ STAGING_ACCOUNT: '' }), 1);
});

// -- check-plan.sh: the migrate-only plan must not change anything else --
const planOf = (...changes) => JSON.stringify({ resource_changes: changes.map(([address, actions]) => ({ address, change: { actions } })) });

maybe('check-plan: a change outside module.migrate fails; no-op and read do not', () => {
  withSandbox('', (sb) => {
    const check = (plan) => {
      sb.write('plan.json', plan);
      return sb.run('check-plan.sh', [path.join(sb.dir, 'plan.json'), 'module.migrate.']);
    };
    assert.equal(check(planOf(['module.migrate.aws_ecs_task_definition.this', ['update']], ['module.migrate.aws_ecs_task_definition.this', ['create']])).status, 0);
    assert.equal(check(planOf(['module.migrate.aws_ecs_task_definition.this', ['delete', 'create']])).status, 0);
    assert.equal(check(planOf(['module.api["il"].aws_ecs_service.this', ['no-op']], ['data.aws_partition.current', ['read']], ['module.migrate.x', ['update']])).status, 0);
    assert.equal(check(JSON.stringify({})).status, 0, 'a plan with no changes');
    const upd = check(planOf(['module.migrate.x', ['update']], ['module.api["il"].aws_ecs_service.this', ['update']]));
    assert.equal(upd.status, 1);
    assert.match(upd.stdout, /module\.api\["il"\]\.aws_ecs_service\.this/);
    assert.equal(check(planOf(['module.rds.aws_db_instance.this', ['delete', 'create']])).status, 1);
    assert.equal(check(planOf(['module.migrator.x', ['create']])).status, 1, 'a module that only shares the prefix text');
    assert.equal(check(planOf(['aws_ecs_cluster.this', ['delete']])).status, 1);
  });
});

// -- check-account.sh --
const STS_STUB = 'cat "$STUB/account"';
maybe('check-account: Terraform, the CLI profile and the repository variables must name the same accounts', () => {
  const vars = (account, shared) => `account_id = "${account}"\nshared_account_id = "${shared}"\n`;
  const run = ({ tfvars, profile = '222222222222', expected = '222222222222', shared = '111111111111' }) =>
    withSandbox(STS_STUB, (sb) => {
      sb.write('account', profile);
      sb.write('tfvars', tfvars);
      return sb.run('check-account.sh', [path.join(sb.dir, 'tfvars')], { EXPECTED_ACCOUNT: expected, EXPECTED_SHARED: shared });
    });
  assert.equal(run({ tfvars: vars('222222222222', '111111111111') }).status, 0);
  const wrongTf = run({ tfvars: vars('999999999999', '111111111111') });
  assert.equal(wrongTf.status, 1);
  assert.match(wrongTf.stdout, /account_id \(999999999999\)/);
  const wrongProfile = run({ tfvars: vars('222222222222', '111111111111'), profile: '333333333333' });
  assert.equal(wrongProfile.status, 1);
  assert.match(wrongProfile.stdout, /answers as account 333333333333/);
  assert.equal(run({ tfvars: vars('222222222222', '888888888888') }).status, 1, 'shared account differs');
  assert.equal(run({ tfvars: 'shared_account_id = "111111111111"\n' }).status, 1, 'account_id missing');
  assert.equal(run({ tfvars: `${vars('222222222222', '111111111111')}account_id = "999999999999"\n` }).status, 1, 'account_id twice');
});

maybe('configure-profiles writes a deploy and a staging profile and refuses a bad account id', () => {
  withSandbox('', (sb) => {
    const env = { ENVIRONMENT: 'prod', STAGING_ACCOUNT: '222222222222', PROD_ACCOUNT: '333333333333', AWS_REGION: 'us-east-1', AWS_WORKLOAD_REGION: 'eu-west-1', GITHUB_RUN_ID: '7', AWS_CONFIG_FILE: path.join(sb.dir, 'cfg') };
    assert.equal(sb.run('configure-profiles.sh', [], env).status, 0);
    const cfg = fs.readFileSync(path.join(sb.dir, 'cfg'), 'utf8');
    assert.match(cfg, /\[profile deploy\]\nrole_arn = arn:aws:iam::333333333333:role\/zuz-deploy/);
    assert.match(cfg, /\[profile staging\]\nrole_arn = arn:aws:iam::222222222222:role\/zuz-deploy/);
    assert.doesNotMatch(cfg, /\[profile ci\]|EcsContainer/, 'without --codebuild there is no ci profile');
    assert.equal(sb.run('configure-profiles.sh', [], { ...env, PROD_ACCOUNT: '' }).status, 1);
    assert.equal(sb.run('configure-profiles.sh', [], { ...env, ENVIRONMENT: 'staging', STAGING_ACCOUNT: '12345' }).status, 1);
    assert.equal(sb.run('configure-profiles.sh', ['--other'], env).status, 1, 'an unknown argument');
  });
});

maybe('T-0079 configure-profiles --codebuild: a ci profile from the container credentials, with deploy and staging chained from it', () => {
  withSandbox('', (sb) => {
    const cfgFile = path.join(sb.dir, 'cfg');
    const CIROLE = 'arn:aws:iam::111111111111:role/zuz-github-ci-prod';
    const env = { ENVIRONMENT: 'prod', STAGING_ACCOUNT: '222222222222', PROD_ACCOUNT: '333333333333', PROD_CI_ROLE_ARN: CIROLE, AWS_REGION: 'us-east-1', AWS_SHARED_REGION: 'us-east-1', AWS_WORKLOAD_REGION: 'eu-west-1', GITHUB_RUN_ID: '7', AWS_CONFIG_FILE: cfgFile };
    const write = (extra = {}, args = ['--codebuild']) => {
      fs.rmSync(cfgFile, { force: true });
      const r = sb.run('configure-profiles.sh', args, { ...env, ...extra });
      return { ...r, cfg: fs.existsSync(cfgFile) ? fs.readFileSync(cfgFile, 'utf8') : '' };
    };
    const ok = write();
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    const profile = (name) => new RegExp(`\\[profile ${name}\\]\\n((?:[^\\n[]+\\n?)+)`).exec(ok.cfg)?.[1] ?? '';
    assert.match(profile('ci'), /^role_arn = arn:aws:iam::111111111111:role\/zuz-github-ci-prod$/m);
    assert.match(profile('ci'), /^credential_source = EcsContainer$/m);
    assert.match(profile('deploy'), /^role_arn = arn:aws:iam::333333333333:role\/zuz-deploy$/m);
    assert.match(profile('staging'), /^role_arn = arn:aws:iam::222222222222:role\/zuz-deploy$/m);
    for (const name of ['deploy', 'staging']) {
      assert.match(profile(name), /^source_profile = ci$/m, name);
      assert.doesNotMatch(profile(name), /credential_source/, name);
    }
    // The pipeline names the accounts STAGING_ACCOUNT_ID and PROD_ACCOUNT_ID; the run number stands in for the GitHub run id.
    const named = write({ STAGING_ACCOUNT: '', PROD_ACCOUNT: '', STAGING_ACCOUNT_ID: '444444444444', PROD_ACCOUNT_ID: '555555555555', GITHUB_RUN_ID: '', CODEBUILD_BUILD_NUMBER: '12' });
    assert.equal(named.status, 0, named.stdout);
    assert.match(named.cfg, /444444444444:role\/zuz-deploy\n/);
    assert.match(named.cfg, /555555555555:role\/zuz-deploy/);
    assert.match(named.cfg, /role_session_name = deploy-prod-12/);
    // A missing or malformed ci role, or a bad account id, fails; no value is read from anywhere but the environment.
    assert.equal(write({ PROD_CI_ROLE_ARN: '' }).status, 1);
    assert.equal(write({ PROD_CI_ROLE_ARN: 'not-an-arn' }).status, 1);
    assert.equal(write({ PROD_ACCOUNT: '' }).status, 1);
    // Without the flag the ci role is never read and nothing is chained from it.
    const plain = write({}, []);
    assert.doesNotMatch(plain.cfg, /\[profile ci\]|source_profile/);
  });
});

// -- run-migrate.sh --
const CFG = JSON.stringify({ cluster: 'zuz-staging', task_definition: 'zuz-staging-migrate', container: 'migrate', network_configuration: { subnets: ['subnet-a'], security_groups: ['sg-1'], assign_public_ip: false } });
const migrateStub = (image = `${REG}/zuz/migrate@${DIG.migrate}`) => `
case "$2" in
  describe-task-definition) echo '{"taskDefinitionArn":"arn:td/migrate:9","containerDefinitions":[{"name":"migrate","image":"${image}"}]}' ;;
  run-task) echo '{"tasks":[{"taskArn":"arn:task/1"}],"failures":[]}' ;;
  describe-tasks)
    n=$(( $(cat "$STUB/n" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$STUB/n"
    f="$STUB/describe_$n"; [ -f "$f" ] || f="$STUB/describe_last"
    if [ "$(cat "$f")" = "FAIL" ]; then echo "ThrottlingException" >&2; exit 254; fi
    cat "$f" ;;
  stop-task) echo '{}' ;;
  logs) echo "ok   roles" ;;
  *) echo "unexpected: $*" >&2; exit 2 ;;
esac
`;
const stopped = (exit) => JSON.stringify({ tasks: [{ lastStatus: 'STOPPED', stoppedReason: 'Essential container exited', containers: [{ name: 'migrate', ...(exit === undefined ? {} : { exitCode: exit }) }] }] });
const running = JSON.stringify({ tasks: [{ lastStatus: 'RUNNING', containers: [{ name: 'migrate' }] }] });

function migrate(files, extra = {}, image) {
  return withSandbox(migrateStub(image), (sb) => {
    sb.write('cfg.json', CFG);
    for (const [k, v] of Object.entries(files)) sb.write(k, v);
    const r = sb.run('run-migrate.sh', [path.join(sb.dir, 'cfg.json')], { TAG, DIGESTS, GITHUB_RUN_ID: '42', POLL_SECONDS: '0', RETRY_SECONDS: '0', ...extra });
    return { ...r, calls: sb.calls() };
  });
}

maybe('run-migrate: exit 0 passes; any other exit code, or none, fails; the task is not stopped once it stopped itself', () => {
  const ok = migrate({ describe_1: running, describe_last: stopped(0) });
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /exited 0/);
  assert.match(ok.calls, /run-task .*--task-definition arn:td\/migrate:9/);
  assert.match(ok.calls, /assignPublicIp":"DISABLED"/);
  assert.doesNotMatch(ok.calls, /stop-task/);

  const bad = migrate({ describe_last: stopped(1) });
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /exited with 1/);
  assert.doesNotMatch(bad.calls, /stop-task/);

  const none = migrate({ describe_last: stopped(undefined) });
  assert.equal(none.status, 1, 'a container that never reported an exit code');
  assert.match(none.stdout, /exited with none/);
});

maybe('run-migrate: refuses a task definition that is not the record\'s migrate digest, before running anything (T-0088)', () => {
  for (const image of [`${REG}/zuz/migrate:${OTHER}`, `${REG}/zuz/migrate:${TAG}`, `${REG}/zuz/migrate@${hex('f')}`, `${REG}/zuz/api@${DIG.migrate}`, `${REG}/zuz/migrate@${DIG.migrate}:${TAG}`]) {
    const r = migrate({ describe_last: stopped(0) }, {}, image);
    assert.equal(r.status, 1, image);
    assert.match(r.stdout, /refusing to migrate with another image/, image);
    assert.doesNotMatch(r.calls, /run-task/, image);
  }
  // DIGESTS missing or malformed: nothing runs.
  for (const digests of ['', '{}', JSON.stringify({ ...DIG, migrate: TAG })]) {
    const r = migrate({ describe_last: stopped(0) }, { DIGESTS: digests });
    assert.equal(r.status, 1, digests);
    assert.doesNotMatch(r.calls, /run-task/, digests);
  }
});

maybe('run-migrate: transient describe-tasks failures are retried; persistent ones stop the task', () => {
  const transient = migrate({ describe_1: 'FAIL', describe_2: 'FAIL', describe_3: running, describe_last: stopped(0) });
  assert.equal(transient.status, 0, transient.stdout + transient.stderr);
  assert.doesNotMatch(transient.calls, /stop-task/);

  const dead = migrate({ describe_last: 'FAIL' });
  assert.equal(dead.status, 1);
  assert.match(dead.calls, /stop-task .*--task arn:task\/1/, 'the task is stopped when polling gives up');
});

maybe('run-migrate: a task that outlives the deadline is stopped', () => {
  const r = migrate({ describe_last: running }, { DEADLINE_SECONDS: '0' });
  assert.equal(r.status, 1);
  assert.match(r.calls, /stop-task/);
});

maybe('run-migrate: a cancelled run (SIGTERM) stops the task', async () => {
  const sb = sandbox(migrateStub());
  try {
    sb.write('cfg.json', CFG);
    sb.write('describe_last', running);
    const child = spawn('bash', [path.join(scriptDir, 'run-migrate.sh'), path.join(sb.dir, 'cfg.json')], { env: sb.env({ TAG, DIGESTS, GITHUB_RUN_ID: '42', POLL_SECONDS: '1', RETRY_SECONDS: '0' }) });
    const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
    for (let i = 0; i < 100 && !/describe-tasks/.test(sb.calls()); i += 1) await sleep(50);
    assert.match(sb.calls(), /describe-tasks/, 'the script reached its wait loop');
    child.kill('SIGTERM');
    const { code } = await exited;
    assert.notEqual(code, 0);
    assert.match(sb.calls(), /stop-task/);
  } finally {
    sb.done();
  }
});

// -- check-services.sh --
const servicesStub = `
case "$2" in
  wait)
    [ -f "$STUB/wait_fails" ] && exit 255
    # T-1563: a waiter that never returns; exec so that timeout kills the sleep itself, not a shell that leaves it behind.
    [ -f "$STUB/wait_sleeps" ] && exec "$(command -v -p sleep)" 30
    exit 0 ;;
  describe-services)
    # T-1563: svc_<name>.<n> answers the n-th call for that service when it exists, svc_<name> every other call.
    name="$(printf '%s\\n' "$*" | sed -E 's/.*--services ([^ ]+).*/\\1/')"
    n=$(( $(cat "$STUB/n_$name" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$STUB/n_$name"
    f="$STUB/svc_$name.$n"; [ -f "$f" ] || f="$STUB/svc_$name"
    cat "$f" ;;
  describe-task-definition) cat "$STUB/td_$(printf '%s\\n' "$*" | sed -E 's/.*--task-definition ([^ ]+).*/\\1/' | tr '/:' '__')" ;;
  *) echo "unexpected: $*" >&2; exit 2 ;;
esac
`;
const svc = (deployments) => JSON.stringify({ services: [{ deployments }] });
const dep = (status, rolloutState, taskDefinition) => ({ status, rolloutState, taskDefinition });
const td = (...images) => JSON.stringify({ taskDefinition: { containerDefinitions: images.map((image) => ({ image })) } });
const REPO = `${REG}/zuz/api`;
const API = `${REPO}@${DIG.api}`;

// T-1563: the script polls the rollout state; unless a test says otherwise it looks once and does not wait (no sleeping in tests).
function services(files, names = { 'api-il': 'zuz-staging-api-il' }, digests = DIGESTS, env = {}) {
  return withSandbox(servicesStub, (sb) => {
    sb.write('names.json', JSON.stringify(names));
    for (const [k, v] of Object.entries(files)) sb.write(k, v);
    // T-1563: a `sleep` that only records its argument (the polling interval) and rests 0.1 s, so a test can see what the script asked for.
    fs.writeFileSync(path.join(sb.dir, 'sleep'), '#!/usr/bin/env bash\necho "sleep $*" >> "$(dirname "$0")/calls"\nexec "$(command -v -p sleep)" 0.1\n', { mode: 0o755 });
    const r = sb.run('check-services.sh', ['zuz-staging', path.join(sb.dir, 'names.json')], { TAG, DIGESTS: digests, ROLLOUT_POLL_SECONDS: '0', ROLLOUT_TIMEOUT_SECONDS: '0', ...env });
    return { ...r, calls: sb.calls() };
  });
}

maybe('check-services: one COMPLETED deployment on the record\'s digests passes; a rollback, a wrong image or two deployments fail', () => {
  const svcFile = 'svc_zuz-staging-api-il';
  const newTd = 'td_arn_td_api_2';
  const oldTd = 'td_arn_td_api_1';
  const good = services({ [svcFile]: svc([dep('PRIMARY', 'COMPLETED', 'arn:td/api:2')]), [newTd]: td(API) });
  assert.equal(good.status, 0, good.stdout + good.stderr);

  // the circuit breaker rolled back: stable, one COMPLETED deployment, but on the old task definition
  const rolledBack = services({ [svcFile]: svc([dep('PRIMARY', 'COMPLETED', 'arn:td/api:1')]), [oldTd]: td(`${REPO}:${OTHER}`) });
  assert.equal(rolledBack.status, 1);
  assert.match(rolledBack.stdout, /circuit breaker may have rolled it back/);

  assert.equal(services({ [svcFile]: svc([dep('PRIMARY', 'COMPLETED', 'arn:td/api:2')]), [newTd]: td(API, `${REPO}-sidecar:${OTHER}`) }).status, 1, 'one container on another image');
  assert.equal(services({ [svcFile]: svc([dep('PRIMARY', 'COMPLETED', 'arn:td/api:2'), dep('ACTIVE', 'COMPLETED', 'arn:td/api:1')]), [newTd]: td(API) }).status, 1, 'two deployments');
  assert.equal(services({ [svcFile]: svc([dep('PRIMARY', 'IN_PROGRESS', 'arn:td/api:2')]), [newTd]: td(API) }).status, 1, 'still rolling');
  assert.equal(services({ [svcFile]: svc([dep('PRIMARY', 'FAILED', 'arn:td/api:2')]), [newTd]: td(API) }).status, 1, 'failed rollout');
  assert.equal(services({ [svcFile]: svc([]) }).status, 1, 'no deployment');
  assert.equal(services({ [svcFile]: svc([dep('PRIMARY', 'COMPLETED', 'arn:td/api:2')]), [newTd]: td() }).status, 1, 'no containers');
  assert.equal(services({}, {}).status, 1, 'no services listed');
  assert.equal(services({ wait_fails: '1', [svcFile]: svc([dep('PRIMARY', 'COMPLETED', 'arn:td/api:2')]), [newTd]: td(API) }).status, 255, 'the stability wait times out (the CLI waiter failed)');
});

// T-1563: after services-stable the PRIMARY deployment can stay IN_PROGRESS for a while (circuit breaker on); the check polls it to COMPLETED.
const describeCalls = (r, name) => r.calls.split('\n').filter((l) => l.startsWith('ecs describe-services') && l.includes(`--services ${name} `)).length;
maybe('check-services (T-1563): IN_PROGRESS that turns COMPLETED on the third poll passes, on the same digest check', () => {
  const name = 'zuz-staging-api-il';
  const inProgress = svc([dep('PRIMARY', 'IN_PROGRESS', 'arn:td/api:2')]);
  const done = svc([dep('PRIMARY', 'COMPLETED', 'arn:td/api:2')]);
  const poll = { ROLLOUT_POLL_SECONDS: '0', ROLLOUT_TIMEOUT_SECONDS: '60' };
  const r = services({ [`svc_${name}.1`]: inProgress, [`svc_${name}.2`]: inProgress, [`svc_${name}`]: done, td_arn_td_api_2: td(API) }, undefined, DIGESTS, poll);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(describeCalls(r, name), 3, 'looked three times');
  assert.match(r.stdout, /zuz-staging-api-il: stable on/);
  // it passes only when the images are right: the same sequence on a tag fails once COMPLETED
  const wrong = services({ [`svc_${name}.1`]: inProgress, [`svc_${name}`]: done, td_arn_td_api_2: td(`${REPO}:${TAG}`) }, undefined, DIGESTS, poll);
  assert.equal(wrong.status, 1);
  assert.equal(describeCalls(wrong, name), 2);
});

maybe('check-services (T-1563): IN_PROGRESS that never reaches COMPLETED fails once the timeout is spent, naming the last state', () => {
  const name = 'zuz-staging-api-il';
  const r = services({ [`svc_${name}`]: svc([dep('PRIMARY', 'IN_PROGRESS', 'arn:td/api:2')]), td_arn_td_api_2: td(API) }, undefined, DIGESTS, { ROLLOUT_POLL_SECONDS: '0', ROLLOUT_TIMEOUT_SECONDS: '3' });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.ok(describeCalls(r, name) > 1, 'it polled before giving up');
  assert.match(r.stdout, /::error::zuz-staging-api-il: 1 deployment\(s\), rollout IN_PROGRESS \(last observed, \d+ poll\(s\)/);
  assert.match(r.stdout, /circuit breaker may have rolled it back/);
  assert.doesNotMatch(r.stdout, /stable on/);
  assert.doesNotMatch(r.stdout, /cut short/, 'the rollout window ended it, not the step budget');
  // the timeout is bounded: a window of 0 looks once
  const once = services({ [`svc_${name}`]: svc([dep('PRIMARY', 'IN_PROGRESS', 'arn:td/api:2')]), td_arn_td_api_2: td(API) });
  assert.equal(once.status, 1);
  assert.equal(describeCalls(once, name), 1);
});

maybe('check-services (T-1563): a FAILED or ROLLBACK_* rollout fails at once, without waiting out the timeout', () => {
  const name = 'zuz-staging-api-il';
  for (const state of ['FAILED', 'ROLLBACK_IN_PROGRESS', 'ROLLBACK_SUCCESSFUL']) {
    const r = services({ [`svc_${name}`]: svc([dep('PRIMARY', state, 'arn:td/api:2')]), td_arn_td_api_2: td(API) }, undefined, DIGESTS, { ROLLOUT_POLL_SECONDS: '0', ROLLOUT_TIMEOUT_SECONDS: '600' });
    assert.equal(r.status, 1, state);
    assert.equal(describeCalls(r, name), 1, `${state}: one look, no polling`);
    assert.match(r.stdout, new RegExp(`rollout ${state} \\(last observed`), state);
    assert.match(r.stdout, /circuit breaker may have rolled it back/, state);
  }
});

maybe('check-services (T-1563): COMPLETED on the wrong digest still fails, however long it took to get there', () => {
  const name = 'zuz-staging-api-il';
  const inProgress = svc([dep('PRIMARY', 'IN_PROGRESS', 'arn:td/api:1')]);
  const done = svc([dep('PRIMARY', 'COMPLETED', 'arn:td/api:1')]);
  const r = services({ [`svc_${name}.1`]: inProgress, [`svc_${name}`]: done, td_arn_td_api_1: td(`${REPO}@${hex('f')}`) }, undefined, DIGESTS, { ROLLOUT_POLL_SECONDS: '0', ROLLOUT_TIMEOUT_SECONDS: '60' });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /rollout COMPLETED/);
  assert.match(r.stdout, /circuit breaker may have rolled it back/);
});

maybe('check-services (T-1563): two deployments that settle to one COMPLETED pass; two that never settle fail', () => {
  const name = 'zuz-staging-api-il';
  const two = svc([dep('PRIMARY', 'COMPLETED', 'arn:td/api:2'), dep('ACTIVE', 'COMPLETED', 'arn:td/api:1')]);
  const one = svc([dep('PRIMARY', 'COMPLETED', 'arn:td/api:2')]);
  const poll = { ROLLOUT_POLL_SECONDS: '0', ROLLOUT_TIMEOUT_SECONDS: '60' };
  const settles = services({ [`svc_${name}.1`]: two, [`svc_${name}.2`]: two, [`svc_${name}`]: one, td_arn_td_api_2: td(API) }, undefined, DIGESTS, poll);
  assert.equal(settles.status, 0, settles.stdout + settles.stderr);
  assert.equal(describeCalls(settles, name), 3);
  const stuck = services({ [`svc_${name}`]: two, td_arn_td_api_2: td(API) }, undefined, DIGESTS, { ROLLOUT_POLL_SECONDS: '0', ROLLOUT_TIMEOUT_SECONDS: '3' });
  assert.equal(stuck.status, 1);
  assert.ok(describeCalls(stuck, name) > 1);
  assert.match(stuck.stdout, /2 deployment\(s\), rollout COMPLETED/);
});

maybe('check-services (T-1563): one timeout window for all services, each looked at least once; bad poll settings fail closed', () => {
  const names = { 'api-il': 'zuz-staging-api-il', worker: 'zuz-staging-worker' };
  const r = services(
    {
      'svc_zuz-staging-api-il': svc([dep('PRIMARY', 'IN_PROGRESS', 'arn:td/api:2')]),
      td_arn_td_api_2: td(API),
      'svc_zuz-staging-worker': svc([dep('PRIMARY', 'COMPLETED', 'arn:td/worker:1')]),
      td_arn_td_worker_1: td(`${REG}/zuz/worker@${DIG.worker}`),
    },
    names,
    DIGESTS,
    { ROLLOUT_POLL_SECONDS: '0', ROLLOUT_TIMEOUT_SECONDS: '3' },
  );
  assert.equal(r.status, 1);
  assert.match(r.stdout, /::error::zuz-staging-api-il/);
  assert.match(r.stdout, /zuz-staging-worker: stable on/, 'the second service is still judged after the first timed out');
});

const COMPLETED_API = { 'svc_zuz-staging-api-il': svc([dep('PRIMARY', 'COMPLETED', 'arn:td/api:2')]), td_arn_td_api_2: td(API) };

maybe('check-services (T-1563): each setting takes 0 or up to six digits with no leading zero; anything else fails before any AWS call, and empty means the default', () => {
  for (const key of ['ROLLOUT_POLL_SECONDS', 'ROLLOUT_TIMEOUT_SECONDS', 'STEP_BUDGET_SECONDS']) {
    for (const bad of ['soon', '1.5', '-1', '08', '00', '1000000', '99999999999999999999', ' 5', '5 ', '0x10']) {
      const r = services(COMPLETED_API, undefined, DIGESTS, { [key]: bad });
      assert.equal(r.status, 1, `${key}=${JSON.stringify(bad)}`);
      assert.match(r.stdout, /must be whole numbers of seconds/, `${key}=${JSON.stringify(bad)}`);
      assert.equal(r.calls, '', `${key}=${JSON.stringify(bad)}: nothing was called`);
    }
    for (const good of ['0', '7', '999999']) assert.equal(services(COMPLETED_API, undefined, DIGESTS, { [key]: good }).status, 0, `${key}=${good}`);
  }
  // empty is the default, not an error: all three empty, a service that is not COMPLETED yet is polled at the default interval of 15 s
  const inProgress = svc([dep('PRIMARY', 'IN_PROGRESS', 'arn:td/api:2')]);
  const r = services({ 'svc_zuz-staging-api-il.1': inProgress, ...COMPLETED_API }, undefined, DIGESTS, { ROLLOUT_POLL_SECONDS: '', ROLLOUT_TIMEOUT_SECONDS: '', STEP_BUDGET_SECONDS: '' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.calls, /^sleep 15$/m);
});

maybe('check-services (T-1563): the step budget ends the polling early and says so; every service is still looked at once', () => {
  const name = 'zuz-staging-api-il';
  const stuck = { [`svc_${name}`]: svc([dep('PRIMARY', 'IN_PROGRESS', 'arn:td/api:2')]), td_arn_td_api_2: td(API) };
  // a 3 s budget against a 600 s rollout window: the budget wins
  const r = services(stuck, undefined, DIGESTS, { ROLLOUT_POLL_SECONDS: '0', ROLLOUT_TIMEOUT_SECONDS: '600', STEP_BUDGET_SECONDS: '3' });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.ok(describeCalls(r, name) > 1, 'it polled until the budget ran out');
  assert.match(r.stdout, /rollout IN_PROGRESS \(last observed, \d+ poll\(s\) over \d+s cut short by the 3s budget of this step/);
  assert.match(r.stdout, /the 600s window was not spent/);
  assert.match(r.stdout, /circuit breaker may have rolled it back/);
  // a budget already spent: each service is looked at once; a COMPLETED one passes, an IN_PROGRESS one fails naming the budget
  const names = { 'api-il': name, worker: 'zuz-staging-worker' };
  const spent = services(
    { ...stuck, 'svc_zuz-staging-worker': svc([dep('PRIMARY', 'COMPLETED', 'arn:td/worker:1')]), td_arn_td_worker_1: td(`${REG}/zuz/worker@${DIG.worker}`) },
    names,
    DIGESTS,
    { ROLLOUT_POLL_SECONDS: '0', ROLLOUT_TIMEOUT_SECONDS: '600', STEP_BUDGET_SECONDS: '0' },
  );
  assert.equal(spent.status, 1);
  assert.equal(describeCalls(spent, name), 1);
  assert.equal(describeCalls(spent, 'zuz-staging-worker'), 1);
  assert.match(spent.stdout, /::error::zuz-staging-api-il: .*cut short by the 0s budget/);
  assert.match(spent.stdout, /zuz-staging-worker: stable on/);
});

maybe('check-services (T-1563): the step budget also bounds the stability wait, so the whole step stays inside the role session', () => {
  const r = services({ wait_sleeps: '1', ...COMPLETED_API }, undefined, DIGESTS, { STEP_BUDGET_SECONDS: '1' });
  assert.equal(r.status, 124, r.stdout + r.stderr);
  assert.match(r.stdout, /::error::zuz-staging-api-il: not stable within the 1s budget of this step/);
  assert.doesNotMatch(r.calls, /describe-services/);
});

maybe('check-services: every service must pass, not only the first', () => {
  const names = { 'api-il': 'zuz-staging-api-il', worker: 'zuz-staging-worker' };
  const r = services(
    {
      'svc_zuz-staging-api-il': svc([dep('PRIMARY', 'COMPLETED', 'arn:td/api:2')]),
      td_arn_td_api_2: td(API),
      'svc_zuz-staging-worker': svc([dep('PRIMARY', 'COMPLETED', 'arn:td/worker:1')]),
      td_arn_td_worker_1: td(`${REPO}:${OTHER}`),
    },
    names,
  );
  assert.equal(r.status, 1);
  assert.match(r.stdout, /zuz-staging-worker/);
  assert.match(r.stdout, /zuz-staging-api-il: stable on/);
});

maybe('check-services (T-1561): a service that wants no task (desired 0, nothing running) passes only on the same terms as every other', () => {
  const name = 'zuz-staging-admin';
  const idle = (deployment) => JSON.stringify({ services: [{ desiredCount: 0, runningCount: 0, pendingCount: 0, deployments: [deployment] }] });
  const run = (deployment, image) => services({ [`svc_${name}`]: idle(deployment), td_arn_td_admin_1: td(image) }, { admin: name });
  const ADMIN = `${REG}/zuz/admin@${DIG.admin}`;
  // no running task is not a reason to fail: stable, one COMPLETED deployment, the release's admin digest
  const ok = run(dep('PRIMARY', 'COMPLETED', 'arn:td/admin:1'), ADMIN);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /zuz-staging-admin: stable on/);
  // ...and no check is skipped for it: a tag, another digest, a rollout that is not COMPLETED, or a second deployment still fails
  assert.equal(run(dep('PRIMARY', 'COMPLETED', 'arn:td/admin:1'), `${REG}/zuz/admin:${TAG}`).status, 1, 'on a tag');
  assert.equal(run(dep('PRIMARY', 'COMPLETED', 'arn:td/admin:1'), `${REG}/zuz/admin@${DIG.api}`).status, 1, 'on another digest');
  assert.equal(run(dep('PRIMARY', 'IN_PROGRESS', 'arn:td/admin:1'), ADMIN).status, 1, 'still rolling');
  assert.equal(run(dep('PRIMARY', 'FAILED', 'arn:td/admin:1'), ADMIN).status, 1, 'failed rollout');
});

maybe('check-services (T-0088): containers are keyed by the repository in the image, not the service name', () => {
  const one = (image, name = 'zuz-staging-jit-il', digests = DIGESTS) =>
    services({ [`svc_${name}`]: svc([dep('PRIMARY', 'COMPLETED', 'arn:td/x:1')]), td_arn_td_x_1: td(...[image].flat()) }, { s: name }, digests).status;
  // the jit service runs the api image by the api digest: stable
  assert.equal(one(API), 0);
  assert.equal(one([`${REG}/zuz/worker@${DIG.worker}`], 'zuz-staging-worker-il'), 0);
  assert.equal(one([`${REG}/zuz/admin@${DIG.admin}`, `${REG}/zuz/console@${DIG.console}`], 'zuz-staging-admin'), 0, 'each container by its own repository');
  // wrong: a tag, another repository's digest, a repository not among the five, a digest plus a tag, a preview repository
  assert.equal(one(`${REPO}:${TAG}`), 1, 'on the tag');
  assert.equal(one(`${REPO}@${DIG.worker}`), 1, 'the api repository on the worker digest');
  assert.equal(one(`${REG}/zuz/jit@${DIG.api}`), 1, 'a jit repository is not one of the five keys');
  assert.equal(one(`${REG}/zuz/api@${hex('f')}`), 1, 'another digest');
  assert.equal(one(`${REG}/zuz-preview/api@${DIG.api}`), 1, 'a preview repository');
  assert.equal(one(`${API}:${TAG}`), 1, 'trailing text after the digest');
  assert.equal(one([API, `${REPO}:${TAG}`]), 1, 'one good container does not excuse another');
  // DIGESTS missing or malformed fails before anything is judged stable
  for (const digests of ['', '{}', JSON.stringify({ ...DIG, jit: DIG.api })]) assert.equal(one(API, 'zuz-staging-jit-il', digests), 1, digests);
});

// ---- T-0088: deploy by the digests of the release record, never by tag ---------------------------------------------------------

const recordStep = () => verify.steps[stepIndex(verify, /Read the release record and check every digest is in ECR/)];

// A stub `aws` for the verify step: `ssm get-parameter` answers from $STUB/record (NOTFOUND, DENIED or the value); `ecr describe-images`
// by digest answers when the digest is listed in $STUB/ecr_digests, by tag from $STUB/ecr_tag_<app>.
const VERIFY_STUB = `
if [ "$1" = ssm ]; then
  c="$(cat "$STUB/record" 2>/dev/null || echo NOTFOUND)"
  case "$c" in
    NOTFOUND) echo "An error occurred (ParameterNotFound) when calling the GetParameter operation" >&2; exit 254 ;;
    DENIED) echo "An error occurred (AccessDeniedException) when calling the GetParameter operation" >&2; exit 254 ;;
    THROTTLED) echo "An error occurred (ThrottlingException)" >&2; exit 254 ;;
  esac
  printf '%s\\n' "$c"; exit 0
fi
if [ "$1" = ecr ]; then
  repo=""; ids=""
  while [ $# -gt 0 ]; do case "$1" in --repository-name) repo="$2" ;; --image-ids) ids="$2" ;; esac; shift; done
  app="\${repo#zuz/}"
  case "$ids" in
    imageDigest=*) d="\${ids#imageDigest=}"
      if grep -qxF "$d" "$STUB/ecr_digests" 2>/dev/null; then echo "$d"; exit 0; fi ;;
    imageTag=*) if [ -f "$STUB/ecr_tag_$app" ]; then cat "$STUB/ecr_tag_$app"; exit 0; fi ;;
  esac
  echo "An error occurred (ImageNotFoundException) when calling the DescribeImages operation" >&2; exit 254
fi
echo "unexpected: $*" >&2; exit 2
`;

function verifyRecord({ record, ecr = Object.values(DIG), tags = {} } = {}) {
  return withSandbox(VERIFY_STUB, (sb) => {
    if (record !== undefined) sb.write('record', record);
    sb.write('ecr_digests', `${ecr.join('\n')}\n`);
    for (const [app, d] of Object.entries(tags)) if (d !== undefined) sb.write(`ecr_tag_${app}`, d);
    sb.write('out', '');
    sb.write('summary', '');
    const r = spawnSync('bash', ['-e', '-c', recordStep().props['run']], {
      env: sb.env({ TAG, REGISTRY_ID: '111111111111', AWS_REGION: 'us-east-1', GITHUB_OUTPUT: path.join(sb.dir, 'out'), GITHUB_STEP_SUMMARY: path.join(sb.dir, 'summary') }),
      encoding: 'utf8',
    });
    const out = Object.fromEntries(fs.readFileSync(path.join(sb.dir, 'out'), 'utf8').split('\n').filter(Boolean).map((l) => l.split(/=(.*)/s).slice(0, 2)));
    return { ...r, out, calls: sb.calls() };
  });
}

test('T-0088: verify reads the record with the non-prod CI role and hands the digests to deploy as a job output', () => {
  const step = recordStep();
  assert.equal(step.props['id'], 'record');
  assert.match(step.props['run'], /name="\/zuz\/release\/images\/\$\{TAG\}"/);
  // No switch turns the record off (reviewer-money, #647): nothing in the workflow reads a variable that could.
  assert.doesNotMatch(text, /RELEASE_RECORD_REQUIRED|REQUIRE_RECORD/);
  assert.doesNotMatch(step.props['run'], /imageTag=/, 'no image is resolved from the tag');
  assert.match(verify.lines.join('\n'), /^ {4}outputs:\n {6}digests: \$\{\{ steps\.record\.outputs\.digests \}\}$/m);
  assert.ok(stepIndex(verify, /Assume the CI role/) < stepIndex(verify, /Read the release record/));
  // The old "every image exists for the tag" check is gone: the record's digests are what is checked, and what is deployed.
  assert.equal(verify.steps.findIndex((s) => /Every image exists in ECR for the tag/.test(s.name)), -1);
});

maybe('T-0088 verify: a good record passes; its compact images JSON is the job output; each digest is looked up in zuz/<app>', () => {
  const r = verifyRecord({ record: RECORD() });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.out.digests, JSON.stringify(Object.fromEntries(APPS.map((a) => [a, DIG[a]]))));
  assert.match(r.calls, new RegExp(`ssm get-parameter --name /zuz/release/images/${TAG} --query Parameter\\.Value --output text --region us-east-1`));
  for (const app of APPS) assert.match(r.calls, new RegExp(`ecr describe-images --registry-id 111111111111 --repository-name zuz/${app} --image-ids imageDigest=${DIG[app]}`));
  assert.doesNotMatch(r.calls, /imageTag=/, 'no image is looked up by tag');
});

maybe('T-0088 verify: no record fails with "Run release.yml for that commit first", naming the tag and the parameter, even when the tag is in ECR', () => {
  // A release that failed its scan gate pushed its images but wrote no record: those images must never deploy.
  const tags = Object.fromEntries(APPS.map((a) => [a, DIG[a]]));
  const r = verifyRecord({ record: 'NOTFOUND', tags });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /Run release\.yml for that commit first/);
  assert.match(r.stdout, new RegExp(`/zuz/release/images/${TAG} for ${TAG}`));
  assert.equal(r.out.digests, undefined);
  assert.doesNotMatch(r.calls, /ecr describe-images/, 'nothing is looked up, by tag or otherwise');
});

maybe('T-0088 verify: a record of another tag, with other keys, or with a malformed digest fails', () => {
  const bad = [
    RECORD({ tag: OTHER }),
    RECORD({ images: { ...DIG, jit: DIG.api } }),
    RECORD({ images: Object.fromEntries(Object.entries(DIG).filter(([k]) => k !== 'console')) }),
    RECORD({ images: { ...DIG, api: 'sha256:ABC' } }),
    RECORD({ images: { ...DIG, api: hex('A') } }),
    RECORD({ images: { ...DIG, api: `${hex('a')}\n` } }),
    RECORD({ images: { ...DIG, api: TAG } }),
    RECORD({ images: { ...DIG, worker: 7 } }),
    RECORD({ images: [] }),
    'not json',
    '"just a string"',
  ];
  for (const record of bad) {
    const r = verifyRecord({ record });
    assert.equal(r.status, 1, record);
    assert.equal(r.out.digests, undefined, record);
    assert.doesNotMatch(r.calls, /ecr describe-images/, `${record}: refused before any image lookup`);
  }
});

maybe('T-0088 verify: every recorded digest must exist in its repository', () => {
  const r = verifyRecord({ record: RECORD(), ecr: Object.values(DIG).filter((d) => d !== DIG.worker) });
  assert.equal(r.status, 1);
  assert.match(r.stdout, new RegExp(`zuz/worker@${DIG.worker}`));
  assert.equal(r.out.digests, undefined);
});

maybe('T-0088 verify: an AccessDenied or any other error reading the record fails, naming the tag and the parameter', () => {
  const tags = Object.fromEntries(APPS.map((a) => [a, DIG[a]]));
  for (const record of ['DENIED', 'THROTTLED']) {
    const r = verifyRecord({ record, tags });
    assert.equal(r.status, 1, record);
    assert.match(r.stdout, new RegExp(`Could not read the release record /zuz/release/images/${TAG} for ${TAG}`), record);
    assert.equal(r.out.digests, undefined);
    assert.doesNotMatch(r.calls, /ecr describe-images/, record);
  }
});

const digestsStep = () => deploy.steps[stepIndex(deploy, /Check the release digests and write them for Terraform/)];

test('T-0088 deploy: the digests are checked again before any AWS call and written for Terraform before both plans', () => {
  assert.match(deploy.lines.join('\n'), /^ {6}DIGESTS: \$\{\{ needs\.verify\.outputs\.digests \}\}$/m);
  const at = stepIndex(deploy, /Check the release digests and write them for Terraform/);
  const firstAws = deploy.steps.findIndex((s) => (s.props['uses'] ?? '').startsWith('aws-actions/configure-aws-credentials'));
  assert.ok(at < firstAws, 'before the first role is assumed');
  assert.ok(at < stepIndex(deploy, /Plan the migrate task definition only/));
  assert.ok(at < stepIndex(deploy, /Plan the whole root/));
  assert.match(digestsStep().props['run'], /> digests\.auto\.tfvars\.json/);
  // Both plans still pass the tag (it names the release); no image is chosen by tag.
  for (const name of ['migrate-plan', 'plan']) {
    const run = phaseBody(name);
    assert.match(run, /-var "image_tag=\$\{tag\}"/);
    assert.doesNotMatch(run, /image_digests|imageTag/);
  }
  assert.doesNotMatch(runSteps(deploy).map((s) => s.props['run']).join('\n') + deployScript, /imageTag=|zuz\/[a-z]+:\$\{TAG\}/);
});

maybe('T-0088 deploy: digests.auto.tfvars.json holds {"image_digests": …}; anything else is refused', () => {
  const run = (digests) =>
    withSandbox('', (sb) => {
      const r = spawnSync('bash', ['-e', '-c', digestsStep().props['run']], { cwd: sb.dir, env: sb.env({ DIGESTS: digests }), encoding: 'utf8' });
      const f = path.join(sb.dir, 'digests.auto.tfvars.json');
      return { ...r, file: fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : undefined };
    });
  const ok = run(DIGESTS);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.deepEqual(ok.file, { image_digests: DIG });
  for (const bad of ['', '{}', 'null', JSON.stringify({ ...DIG, jit: DIG.api }), JSON.stringify({ ...DIG, api: 'sha256:x' }), JSON.stringify({ ...DIG, api: TAG }), '[]', 'not json']) {
    const r = run(bad);
    assert.equal(r.status, 1, bad);
    assert.equal(r.file, undefined, bad);
  }
});

test('T-0088: the six image lines of both roots run zuz/<repo>@image_digests[<repo>], the jit service on the api digest', () => {
  for (const env of ['staging', 'prod']) {
    const main = tf(`envs/${env}/main.tf`);
    const images = [...main.matchAll(/^\s+image\s+= "(.*)"$/gm)].map((m) => m[1]);
    assert.deepEqual(images, ['migrate', 'api', 'api', 'worker', 'admin', 'console'].map((r) => `\${var.ecr_registry}/zuz/${r}@\${var.image_digests["${r}"]}`), env);
    assert.match(main, /IMAGE_TAG = var\.image_tag/, `${env}: the tag still names the release (T-0095)`);
    assert.doesNotMatch(main, /:\$\{var\.image_tag\}/, env);
  }
});

// ---- previews push only to the preview repositories (T-0086) ------------------------------------------------------------------
// The non-prod role, which every pull-request preview job assumes, may push only to zuz-preview/<app>; release images (zuz/<app>) are
// pushed by release.yml alone, as zuz-github-release. So preview.yml and the preview stack must use the preview repositories.

test('T-0086: every image preview.yml pushes is zuz-preview/<app> at the pr-<n>-<sha> tag, and no tag names /zuz/', () => {
  const preview = wf('preview.yml');
  const tags = [...preview.matchAll(/^\s+tags: (.*)$/gm)].map((m) => m[1]);
  assert.deepEqual(tags, ['api', 'worker', 'admin'].map((app) => `\${{ steps.ecr.outputs.registry }}/zuz-preview/${app}:\${{ env.IMAGE_TAG }}`));
  for (const t of tags) assert.doesNotMatch(t, /\/zuz\//);
  assert.doesNotMatch(preview, /\/zuz\/(api|worker|admin|console|migrate)\b/);
  // The tag is unchanged: unique per pull request and head commit.
  assert.match(preview, /^ {2}IMAGE_TAG: pr-\$\{\{ github\.event\.pull_request\.number \}\}-\$\{\{ github\.event\.pull_request\.head\.sha \}\}$/m);
});

test('T-0086: the preview repositories are IMMUTABLE, so preview.yml skips the push of an image whose tag is already there', () => {
  const preview = wf('preview.yml');
  const start = preview.indexOf('- name: Which preview images are already in ECR?');
  assert.ok(start > 0, 'the existing-tag check is missing');
  const check = preview.slice(start, preview.indexOf('\n      - ', start + 1));
  assert.match(check, /id: existing/);
  assert.match(check, /for app in api worker admin; do/);
  assert.match(check, /--repository-name "zuz-preview\/\$\{app\}" --image-ids "imageTag=\$\{IMAGE_TAG\}"/);
  // Only "not found" means build; any other error fails the run rather than pushing blind.
  assert.match(check, /ImageNotFoundException[\s\S]*echo "\$\{app\}=false"[\s\S]*else[\s\S]*exit 1/);
  for (const app of ['api', 'worker', 'admin']) {
    const at = preview.indexOf(`- name: Build and push ${app} image`);
    assert.ok(at > start, `${app} is built after the check`);
    const step = preview.slice(at, preview.indexOf('\n      - ', at + 1));
    assert.match(step, new RegExp(`if: steps\\.existing\\.outputs\\.${app} == 'false'`));
  }
});

test('T-0086: the preview stack runs the api and worker images from zuz-preview/ (T-1534: zuz-preview-standing/ for the standing instance)', () => {
  const main = fs.readFileSync(path.join(root, 'infra/preview/main.tf'), 'utf8');
  const images = [...main.matchAll(/^\s+image\s+= "(.*)"$/gm)].map((m) => m[1]);
  assert.deepEqual(images, ['${local.cfg.ecr_registry}/${local.image_repository}/api:${var.image_tag}', '${local.cfg.ecr_registry}/${local.image_repository}/worker:${var.image_tag}']);
  assert.match(main, /^\s+image_repository\s+= var\.standing \? "zuz-preview-standing" : "zuz-preview"$/m);
  assert.doesNotMatch(main, /\/zuz\/(api|worker)\b/);
});

// ---- T-0090: the staging job runs as zuz-github-staging-deploy and writes the record through zuz-deploy-record -------------------

const deployText = () => deploy.lines.join('\n');
const STAGING_DEPLOY = 'arn:aws:iam::111111111111:role/zuz-github-staging-deploy';
const CI = 'arn:aws:iam::111111111111:role/zuz-github-ci';

test('T-0090: the deploy job assumes AWS_STAGING_DEPLOY_ROLE_ARN for staging; AWS_CI_ROLE_ARN is only compared, never assumed', () => {
  assert.match(deployText(), /^ {6}DEPLOY_CI_ROLE: \$\{\{ vars\.AWS_STAGING_DEPLOY_ROLE_ARN \}\}$/m);
  // The one mention of AWS_CI_ROLE_ARN in the deploy job is the check step's CI_ROLE, which the staging role must not equal.
  const mentions = deploy.lines.filter((l) => !l.trim().startsWith('#') && l.includes('AWS_CI_ROLE_ARN') && !/echo "::error::/.test(l));
  assert.deepEqual(mentions.map((l) => l.trim()), ['CI_ROLE: ${{ vars.AWS_CI_ROLE_ARN }}']);
  const check = deploy.steps[stepIndex(deploy, /Check the inputs, the variables and the secrets/)];
  assert.match(check.text, /^ {10}CI_ROLE: \$\{\{ vars\.AWS_CI_ROLE_ARN \}\}$/m);
  for (const s of deploy.steps) assert.doesNotMatch(s.props['role-to-assume'] ?? '', /AWS_CI_ROLE_ARN/, s.name);
  for (const l of deploy.lines.filter((x) => /role-to-assume:/.test(x))) assert.match(l, /role-to-assume: \$\{\{ env\.DEPLOY_CI_ROLE \}\}$/);
  // verify keeps the non-prod role.
  assert.match(verify.lines.join('\n'), /role-to-assume: \$\{\{ vars\.AWS_CI_ROLE_ARN \}\}/);
});

maybe('T-0090: the deploy job\'s input check refuses a staging run whose AWS_STAGING_DEPLOY_ROLE_ARN is unset or another CI role', () => {
  const step = deploy.steps[stepIndex(deploy, /Check the inputs, the variables and the secrets/)];
  assert.match(step.text, /^ {10}STAGING_DEPLOY_ROLE: \$\{\{ vars\.AWS_STAGING_DEPLOY_ROLE_ARN \}\}$/m);
  const base = {
    GITHUB_REF: 'refs/heads/main', TAG, ENVIRONMENT: 'staging', CI_ROLE: CI, STAGING_DEPLOY_ROLE: STAGING_DEPLOY, AWS_REGION: 'r-1', AWS_WORKLOAD_REGION: 'eu-west-1',
    STAGING_ACCOUNT: '222222222222', SHARED_ACCOUNT: '111111111111', TFVARS: 'account_id = "222222222222"', PAGER: 'https://pager.example/x',
  };
  const run = (extra) => spawnSync('bash', ['-e', '-c', step.props['run']], { env: { PATH: process.env['PATH'], ...base, ...extra }, encoding: 'utf8' });
  assert.equal(run({}).status, 0, run({}).stdout);
  for (const [why, extra] of [
    ['unset', { STAGING_DEPLOY_ROLE: '' }],
    ['equal to AWS_CI_ROLE_ARN', { STAGING_DEPLOY_ROLE: CI }],
    ['with no AWS_REGION', { AWS_REGION: '' }],
    ['with no AWS_WORKLOAD_REGION', { AWS_WORKLOAD_REGION: '' }],
    ['with a malformed AWS_WORKLOAD_REGION', { AWS_WORKLOAD_REGION: 'us east' }],
  ]) {
    const r = run(extra);
    assert.equal(r.status, 1, why);
    assert.match(r.stdout, /AWS_STAGING_DEPLOY_ROLE_ARN|AWS_REGION|AWS_WORKLOAD_REGION/, why);
  }
  // The check runs before any role is assumed.
  const firstAws = deploy.steps.findIndex((s) => (s.props['uses'] ?? '').startsWith('aws-actions/configure-aws-credentials'));
  assert.ok(deploy.steps.indexOf(step) < firstAws);
});

maybe('T-0090 configure-profiles: the record profile is opt-in, staging only, and leaves deploy and staging unchanged', () => {
  withSandbox('', (sb) => {
    const cfgFile = path.join(sb.dir, 'cfg');
    const env = { ENVIRONMENT: 'staging', STAGING_ACCOUNT: '222222222222', PROD_ACCOUNT: '333333333333', AWS_REGION: 'us-east-1', AWS_WORKLOAD_REGION: 'eu-west-1', GITHUB_RUN_ID: '7', AWS_CONFIG_FILE: cfgFile };
    const write = (extra) => {
      fs.rmSync(cfgFile, { force: true });
      const r = sb.run('configure-profiles.sh', [], { ...env, ...extra });
      return { ...r, cfg: fs.existsSync(cfgFile) ? fs.readFileSync(cfgFile, 'utf8') : '' };
    };
    const without = write({});
    assert.equal(without.status, 0, without.stderr);
    assert.doesNotMatch(without.cfg, /\[profile record\]|zuz-deploy-record/);
    const withRecord = write({ WITH_RECORD_PROFILE: '1' });
    assert.equal(withRecord.status, 0, withRecord.stdout + withRecord.stderr);
    const record = /\[profile record\]\n((?:[^\n[]+\n?)+)/.exec(withRecord.cfg);
    assert.ok(record, withRecord.cfg);
    assert.match(record[1], /^role_arn = arn:aws:iam::222222222222:role\/zuz-deploy-record$/m);
    assert.match(record[1], /^credential_source = Environment$/m);
    assert.match(record[1], /^role_session_name = \S*7\S*$/m, 'the session names the run');
    // The deploy and staging profiles are exactly what they are without the record profile.
    assert.ok(withRecord.cfg.startsWith(without.cfg.trimEnd()), 'deploy and staging profiles unchanged');
    // Prod never gets one, with or without the switch.
    const prod = write({ ENVIRONMENT: 'prod' });
    assert.equal(prod.status, 0);
    assert.doesNotMatch(prod.cfg, /\[profile record\]|zuz-deploy-record/);
    assert.equal(write({ ENVIRONMENT: 'prod', WITH_RECORD_PROFILE: '1' }).status, 1, 'WITH_RECORD_PROFILE=1 with prod fails');
  });
  // deploy.yml opts in for staging only; deploy-web.yml never does, so its job has no record profile.
  const configure = deploy.steps[stepIndex(deploy, /Configure the deploy-role profiles/)];
  assert.match(configure.text, /^ {10}WITH_RECORD_PROFILE: "1"$/m);
  assert.doesNotMatch(wf('deploy-web.yml'), /WITH_RECORD_PROFILE/);
});

test('T-0090: every record write passes --type String and goes through "$RECORD_PROFILE"; the previous-tag read stays on deploy', () => {
  assert.match(deployText(), /^ {6}RECORD_PROFILE: record$/m);
  // deploy.sh defaults it the same way (record on staging, deploy on prod, where there is no record role).
  assert.match(deployScript, /if \[ "\$env_name" = "staging" \]; then RECORD_PROFILE=record; else RECORD_PROFILE=deploy; fi/);
  const code = deployScript.split('\n').filter((l) => !l.trim().startsWith('#'));
  const writes = code.filter((l) => /aws ssm (put-parameter|delete-parameter)/.test(l));
  assert.equal(writes.length, 4, writes.join('\n'));
  for (const w of writes) {
    assert.match(w, /--profile "\$RECORD_PROFILE"/, w);
    assert.doesNotMatch(w, /--profile deploy\b/, w);
  }
  for (const name of ['deployed-image-tag', 'deployed-at', 'deploy-in-progress']) {
    const put = writes.find((w) => /put-parameter/.test(w) && w.includes(`/${name}"`));
    assert.ok(put, name);
    assert.match(put, /--type String\b/, name);
    assert.doesNotMatch(put, /SecureString/, name);
  }
  assert.ok(writes.some((w) => /delete-parameter .*deploy-in-progress/.test(w)));
  assert.doesNotMatch(text, /SecureString/);
  // The read of the previous tag stays on zuz-deploy, which may read the record.
  assert.match(phaseBody('previous'), /ssm_call get-parameter deploy "\/zuz\/\$\{env_name\}\/deployed-image-tag"/);
});

test('T-0090: the guarded-set check plans the whole root as the full plan does, before the mark and the migrate plan, and applies nothing', () => {
  const at = stepIndex(deploy, /Refuse a deploy that would change the guarded set/);
  const step = deploy.steps[at];
  const run = step.props['run'];
  assert.equal(step.props['if'], undefined, 'staging is the only environment, so the check always runs');
  assert.match(run, /terraform plan [^\n]*-lock-timeout=10m[^\n]*-var "image_tag=\$\{TAG\}"[^\n]*-out=guard\.tfplan/);
  assert.match(run, /check-plan\.sh" --refuse-guarded/);
  assert.doesNotMatch(run, /-target/);
  assert.match(run, /terraform show -json guard\.tfplan > guard-plan\.json/);
  assert.match(run, /check-plan\.sh" --refuse-guarded guard-plan\.json/);
  assert.doesNotMatch(run, /terraform apply/);
  assert.doesNotMatch(text.split('\n').filter((l) => !l.trim().startsWith('#')).join('\n'), /terraform apply[^\n]*guard\.tfplan/);
  // Same inputs as the full plan: after both variable files are written (image_digests has no default) and after init.
  assert.ok(stepIndex(deploy, /Check the release digests and write them for Terraform/) < at, 'after digests.auto.tfvars.json');
  assert.ok(stepIndex(deploy, /Write the Terraform variables/) < at, 'after deploy.auto.tfvars');
  assert.ok(stepIndex(deploy, /Terraform init/) < at);
  assert.ok(at < stepIndex(deploy, /Mark the deploy in progress/), 'a refused deploy leaves no marker');
  assert.ok(at < stepIndex(deploy, /Plan the migrate task definition only/));
  // The rule is stated beside the step.
  const head = lines.findIndex((l) => l.includes('- name: Refuse a deploy that would change the guarded set'));
  let from = head;
  while (from > 0 && lines[from - 1].trim().startsWith('#')) from -= 1;
  const comment = lines.slice(from, head).map((l) => l.trim().replace(/^#\s?/, '')).join(' ');
  assert.match(comment, /when a change to the guarded set merges, an operator applies `envs\/staging` before the next deploy/i);
});

const GUARDED = [
  ['aws_iam_role', 'deploy'],
  ['aws_iam_role_policy', 'deploy_iam'],
  ['aws_iam_role_policy', 'deploy_guard'],
  ['aws_iam_role_policy_attachment', 'deploy_power_user'],
  ['aws_iam_role', 'deploy_record'],
  ['aws_iam_role_policy', 'deploy_record'],
  ['aws_iam_policy', 'deploy_boundary'],
];

test('T-0090: every guarded address in check-plan.sh exists in envs/staging, so a rename fails here', () => {
  const script = fs.readFileSync(path.join(scriptDir, 'check-plan.sh'), 'utf8');
  const staging = fs.readdirSync(path.join(root, 'infra/terraform/envs/staging')).filter((f) => f.endsWith('.tf')).map((f) => tf(`envs/staging/${f}`)).join('\n');
  const listed = [...script.matchAll(/^\s+"?(aws_[a-z0-9_]+)\.([a-z0-9_]+)"?\s*$/gm)].map((m) => [m[1], m[2]]);
  assert.deepEqual(listed.map((x) => x.join('.')).sort(), GUARDED.map((x) => x.join('.')).sort(), 'the script lists exactly the guarded set');
  for (const [type, name] of listed) assert.match(staging, new RegExp(`^resource "${type}" "${name}" \\{`, 'm'), `${type}.${name}`);
  assert.match(script, /T-0076/);
  assert.match(script, /decision \(e\)/);
});

const changeOf = (address, type, name, actions, extra = {}) => ({ address, type, name, mode: 'managed', change: { actions }, ...extra });
const planJson = (...changes) => JSON.stringify({ resource_changes: changes });

maybe('T-0090 check-plan --refuse-guarded: a change to any guarded address fails; no-op, read and other resources pass', () => {
  withSandbox('', (sb) => {
    const check = (plan) => {
      sb.write('guard.json', plan);
      return sb.run('check-plan.sh', ['--refuse-guarded', path.join(sb.dir, 'guard.json')]);
    };
    const calm = [
      changeOf('module.api["il"].aws_ecs_service.this', 'aws_ecs_service', 'this', ['update'], { module_address: 'module.api["il"]' }),
      changeOf('module.migrate.aws_ecs_task_definition.this', 'aws_ecs_task_definition', 'this', ['delete', 'create'], { module_address: 'module.migrate' }),
      changeOf('aws_iam_role.deploy', 'aws_iam_role', 'deploy', ['no-op']),
      changeOf('aws_iam_role_policy.deploy_guard[0]', 'aws_iam_role_policy', 'deploy_guard', ['no-op'], { index: 0 }),
      changeOf('aws_iam_role.plan', 'aws_iam_role', 'plan', ['update']),
      // the prod pipeline module's own "deploy" role is not staging's zuz-deploy
      changeOf('module.x.aws_iam_role.deploy', 'aws_iam_role', 'deploy', ['update'], { module_address: 'module.x' }),
    ];
    const ok = check(planJson(...calm, { address: 'data.aws_iam_policy_document.deploy_guard', type: 'aws_iam_policy_document', name: 'deploy_guard', mode: 'data', change: { actions: ['read'] } }));
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    assert.equal(check('{}').status, 0, 'a plan with no changes');
    for (const [type, name] of GUARDED) {
      for (const actions of [['create'], ['update'], ['delete'], ['delete', 'create'], ['create', 'delete']]) {
        for (const index of [undefined, 0, 'x']) {
          const address = `${type}.${name}${index === undefined ? '' : typeof index === 'number' ? `[${index}]` : `["${index}"]`}`;
          const r = check(planJson(...calm, changeOf(address, type, name, actions, index === undefined ? {} : { index })));
          assert.equal(r.status, 1, `${address} ${actions}`);
          assert.ok(r.stdout.includes(`This deploy would change the guarded set (${address}). An operator applies envs/staging first (infra/terraform/README.md); then run this workflow again.`), r.stdout);
        }
      }
    }
    // Several at once are all named.
    const two = check(planJson(changeOf('aws_iam_role_policy.deploy_guard[0]', 'aws_iam_role_policy', 'deploy_guard', ['create'], { index: 0 }), changeOf('aws_iam_policy.deploy_boundary', 'aws_iam_policy', 'deploy_boundary', ['update'])));
    assert.equal(two.status, 1);
    assert.match(two.stdout, /\(aws_iam_role_policy\.deploy_guard\[0\], aws_iam_policy\.deploy_boundary\)|\(aws_iam_policy\.deploy_boundary, aws_iam_role_policy\.deploy_guard\[0\]\)/);
    // A missing or unreadable plan fails rather than passing.
    assert.notEqual(sb.run('check-plan.sh', ['--refuse-guarded', path.join(sb.dir, 'nope.json')]).status, 0);
    sb.write('bad.json', 'not json');
    assert.notEqual(sb.run('check-plan.sh', ['--refuse-guarded', path.join(sb.dir, 'bad.json')]).status, 0);
    assert.notEqual(sb.run('check-plan.sh', ['--refuse-guarded']).status, 0, 'no plan given');
    // The prefix mode is unchanged.
    sb.write('plan.json', planOf(['module.migrate.x', ['update']]));
    assert.equal(sb.run('check-plan.sh', [path.join(sb.dir, 'plan.json'), 'module.migrate.']).status, 0);
    sb.write('plan.json', planOf(['aws_iam_role.deploy', ['update']]));
    assert.equal(sb.run('check-plan.sh', [path.join(sb.dir, 'plan.json'), 'module.migrate.']).status, 1);
  });
});

test('T-0090: preview.yml and deploy-web.yml keep zuz-github-ci and never name the staging-deploy role or zuz-deploy-record', () => {
  for (const name of ['preview.yml', 'deploy-web.yml']) {
    const w = wf(name);
    assert.match(w, /vars\.AWS_CI_ROLE_ARN/, name);
    assert.doesNotMatch(w, /AWS_STAGING_DEPLOY_ROLE_ARN|zuz-deploy-record|zuz-github-staging-deploy/, name);
  }
  assert.match(wf('preview.yml'), /role-to-assume: \$\{\{ vars\.AWS_CI_ROLE_ARN \}\}/);
  assert.match(wf('deploy-web.yml'), /DEPLOY_CI_ROLE: \$\{\{ vars\.AWS_CI_ROLE_ARN \}\}/);
});

test('T-0090: both roots default staging_deploy_cutover to true; module.oidc in envs/shared takes the root variable', () => {
  for (const env of ['shared', 'staging']) {
    const v = /variable "staging_deploy_cutover" \{([\s\S]*?)\n\}/.exec(tf(`envs/${env}/variables.tf`))?.[1] ?? '';
    assert.match(v, /^\s+default\s+= true$/m, env);
  }
  assert.match(tf('envs/shared/main.tf'), /^\s+staging_deploy_cutover = var\.staging_deploy_cutover$/m);
});

// ---- T-0079: deploy.sh, the phases the staging job and the prod pipeline's deploy build both run ------------------------------------

const SSM_GET = `
case "$1 $2" in
  "ssm get-parameter")
    f="$STUB/previous"
    if [ ! -f "$f" ]; then echo "An error occurred (ParameterNotFound) when calling the GetParameter operation" >&2; exit 254; fi
    if [ "$(cat "$f")" = DENIED ]; then echo "An error occurred (AccessDeniedException)" >&2; exit 254; fi
    printf '{"Parameter":{"Value":"%s"}}\\n' "$(cat "$f")" ;;
  *) echo '{}' ;;
esac
`;
const deployRun = (phase, { env = {}, files = {} } = {}) =>
  withSandbox(SSM_GET, (sb) => {
    for (const [k, v] of Object.entries(files)) sb.write(k, v);
    sb.write('out', '');
    sb.write('summary', '');
    const r = sb.run('deploy.sh', [phase], { STUB: sb.dir, ENVIRONMENT: 'staging', TAG, GITHUB_OUTPUT: path.join(sb.dir, 'out'), GITHUB_STEP_SUMMARY: path.join(sb.dir, 'summary'), ...env });
    return { ...r, calls: sb.calls(), out: fs.readFileSync(path.join(sb.dir, 'out'), 'utf8'), summary: fs.readFileSync(path.join(sb.dir, 'summary'), 'utf8') };
  });

maybe('T-0079 deploy.sh refuses an unknown phase, an unknown environment and a bad tag, before any AWS call', () => {
  for (const [phase, env] of [['nope', {}], ['', {}], ['previous', { ENVIRONMENT: 'dev' }], ['previous', { ENVIRONMENT: '' }], ['previous', { TAG: 'sha-0123456789a' }], ['previous', { TAG: '$(touch x)' }]]) {
    const r = deployRun(phase, { env });
    assert.notEqual(r.status, 0, `${phase} ${JSON.stringify(env)}`);
    assert.equal(r.calls, '', 'no aws call');
  }
  assert.equal(deployRun('nope').status, 2);
  for (const name of PHASES) assert.ok(deployScript.includes(`\n  ${name})\n`), name);
});

maybe('T-0079 deploy.sh previous: the recorded tag, none when there is no record, unknown for a stray value, a failure otherwise; prod too', () => {
  for (const environment of ['staging', 'prod']) {
    const ok = deployRun('previous', { env: { ENVIRONMENT: environment }, files: { previous: OTHER } });
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(ok.out.trim(), `value=${OTHER}`);
    assert.match(ok.calls, new RegExp(`ssm get-parameter --profile deploy --name /zuz/${environment}/deployed-image-tag`));
    assert.match(ok.summary, new RegExp(`Deploying ${TAG} to ${environment}; the previous tag is ${OTHER}`));
  }
  assert.equal(deployRun('previous').out.trim(), 'value=none');
  const stray = deployRun('previous', { files: { previous: 'latest' } });
  assert.equal(stray.out.trim(), 'value=unknown');
  assert.match(stray.stdout, /::warning::/);
  assert.equal(deployRun('previous', { files: { previous: 'DENIED' } }).status, 1);
  // With no GITHUB_OUTPUT (the pipeline's build) the summary goes to stdout and nothing fails.
  const bare = deployRun('previous', { env: { GITHUB_OUTPUT: '', GITHUB_STEP_SUMMARY: '' } });
  assert.equal(bare.status, 0);
  assert.match(bare.stdout, /the previous tag is none/);
});

maybe('T-0079 deploy.sh mark and record: every write goes through the record profile on staging and the deploy profile on prod, the mark is cleared last', () => {
  for (const [environment, profile] of [['staging', 'record'], ['prod', 'deploy']]) {
    const mark = deployRun('mark', { env: { ENVIRONMENT: environment } });
    assert.equal(mark.status, 0, mark.stderr);
    assert.equal(mark.calls.trim().split('\n').length, 1);
    assert.match(mark.calls, new RegExp(`^ssm put-parameter --profile ${profile} --name /zuz/${environment}/deploy-in-progress --type String --overwrite --value ${TAG}`));
    const rec = deployRun('record', { env: { ENVIRONMENT: environment } });
    assert.equal(rec.status, 0, rec.stderr);
    const calls = rec.calls.trim().split('\n');
    assert.equal(calls.length, 3);
    assert.match(calls[0], new RegExp(`^ssm put-parameter --profile ${profile} --name /zuz/${environment}/deployed-image-tag --type String --overwrite --value ${TAG}`));
    assert.match(calls[1], new RegExp(`^ssm put-parameter --profile ${profile} --name /zuz/${environment}/deployed-at --type String --overwrite --value \\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\dZ`));
    assert.match(calls[2], new RegExp(`^ssm delete-parameter --profile ${profile} --name /zuz/${environment}/deploy-in-progress$`));
    assert.match(rec.summary, new RegExp(`Deployed ${TAG} to ${environment} at `));
  }
  // An explicit RECORD_PROFILE wins.
  assert.match(deployRun('mark', { env: { RECORD_PROFILE: 'other' } }).calls, /--profile other /);
});

maybe('T-0079 deploy.sh on-failure: how to roll back once the apply was reached, nothing rolled before it', () => {
  const applied = deployRun('on-failure', { env: { PREVIOUS: OTHER, APPLY_OUTCOME: 'failure' } });
  assert.equal(applied.status, 0);
  assert.match(applied.summary, /failed after the services were applied/);
  assert.match(applied.summary, new RegExp(`image_tag \`${OTHER}\``));
  assert.match(applied.summary, /staging/);
  const none = deployRun('on-failure', { env: { PREVIOUS: 'none', APPLY_OUTCOME: 'success' } });
  assert.match(none.summary, /nothing to roll back to/);
  assert.doesNotMatch(none.summary, /image_tag `none`/);
  const before = deployRun('on-failure', { env: { PREVIOUS: OTHER, APPLY_OUTCOME: 'skipped' } });
  assert.match(before.summary, /stopped before the services were applied/);
  assert.doesNotMatch(before.summary, /To roll back/);
  assert.match(deployRun('on-failure', { env: { PREVIOUS: OTHER, ENVIRONMENT: 'prod' } }).summary, /to prod stopped before/);
});

maybe('T-0079 deploy.sh runs the terraform phases against a stub terraform, in the working directory, for staging and prod', () => {
  for (const environment of ['staging', 'prod']) {
    withSandbox('echo \'{}\'', (sb) => {
      fs.writeFileSync(path.join(sb.dir, 'terraform'), '#!/usr/bin/env bash\necho "terraform $*" >> "$STUB/calls"\nif [ "$1" = output ]; then echo \'{}\'; fi\n', { mode: 0o755 });
      fs.writeFileSync(path.join(sb.dir, 'check-plan-ran'), '');
      const run = (phase) => spawnSync('bash', [path.join(scriptDir, 'deploy.sh'), phase], { cwd: sb.dir, env: sb.env({ STUB: sb.dir, ENVIRONMENT: environment, TAG, GITHUB_STEP_SUMMARY: path.join(sb.dir, 'summary') }), encoding: 'utf8' });
      assert.equal(run('init').status, 0);
      assert.equal(run('migrate-apply').status, 0);
      assert.equal(run('apply').status, 0);
      const calls = sb.calls().trim().split('\n');
      assert.deepEqual(calls, ['terraform init -backend-config=backend.hcl', 'terraform apply -no-color -lock-timeout=10m migrate.tfplan', 'terraform apply -no-color -lock-timeout=10m deploy.tfplan']);
    });
  }
});

test('T-0079: deploy.sh never names an account id, a region or a role, and reads no #{variables.*}', () => {
  const code = deployScript.split('\n').filter((l) => !l.trim().startsWith('#')).join('\n');
  assert.doesNotMatch(code, /\b\d{12}\b/);
  assert.doesNotMatch(code, /\b[a-z]{2}-(?:north|south|east|west|central|northeast|southeast)-\d\b/);
  assert.doesNotMatch(code, /arn:aws|#\{variables|prod-gate/);
});

// ---- T-1309: two regions, club-shared's (AWS_REGION) and the workload's (AWS_WORKLOAD_REGION) -----------------------------------

const REGION_NAME = /\b(?:us|eu|ap|sa|ca|me|af|il|mx|cn)-(?:gov-)?(?:north|south|east|west|central|northeast|southeast|northwest|southwest)-\d\b/;
/** The lines of a workflow's code (comments dropped) that write a literal region, as `key: us-east-1` or anywhere else. */
const literalRegionLines = (src) => src.split('\n').filter((l) => !l.trimStart().startsWith('#') && REGION_NAME.test(l));
/** The `run` script of the nth step called `name` in a workflow file (a block scalar). */
function runOf(file, name, nth = 0) {
  const ls = wf(file).split('\n');
  const starts = ls.flatMap((l, i) => (l.trim() === `- name: ${name}` ? [i] : []));
  assert.ok(starts[nth] !== undefined, `${file} has the step "${name}"`);
  const at = ls.findIndex((l, i) => i > starts[nth] && l.trim() === 'run: |');
  const out = [];
  for (let i = at + 1; i < ls.length && (ls[i].trim() === '' || indentOf(ls[i]) > indentOf(ls[at])); i += 1) out.push(ls[i].trim() === '' ? '' : ls[i].slice(indentOf(ls[at]) + 2));
  return out.join('\n');
}

test('T-1309: no workflow writes a literal region; the two regions are repository variables', () => {
  for (const f of workflowFiles) assert.deepEqual(literalRegionLines(wf(f)), [], `${f} names a region`);
  // The check bites: the old pin, and a region hidden in another key, are both caught.
  assert.equal(literalRegionLines('env:\n  AWS_REGION: us-east-1\n').length, 1);
  assert.equal(literalRegionLines('with:\n  aws-region: eu-west-1\n').length, 1);
  assert.equal(literalRegionLines('# staging is in eu-west-1\n').length, 0, 'a comment is not code');
  assert.match(block(lines, 'env:', 0).join('\n'), /^ {2}AWS_WORKLOAD_REGION: \$\{\{ vars\.AWS_WORKLOAD_REGION \}\}$/m);
  assert.match(wf('deploy-web.yml'), /^ {2}AWS_WORKLOAD_REGION: \$\{\{ vars\.AWS_WORKLOAD_REGION \}\}$/m);
  assert.match(wf('preview.yml'), /^ {2}AWS_REGION: \$\{\{ vars\.AWS_REGION \}\}$/m);
  assert.match(wf('preview.yml'), /^ {2}AWS_WORKLOAD_REGION: \$\{\{ vars\.AWS_WORKLOAD_REGION \}\}$/m);
  assert.match(wf('preview.yml'), /^ {2}TF_VAR_region: \$\{\{ vars\.AWS_WORKLOAD_REGION \}\}$/m, 'the preview stacks run in the workload region');
});

test('T-1309: club-shared calls run in AWS_REGION, staging calls in AWS_WORKLOAD_REGION', () => {
  // verify: the release record and ECR (club-shared).
  const verifyCreds = verify.steps.filter((s) => (s.props['uses'] ?? '').startsWith('aws-actions/configure-aws-credentials'));
  assert.deepEqual(verifyCreds.map((s) => /aws-region: (.*)$/m.exec(s.text)?.[1]), ['${{ env.AWS_REGION }}']);
  const record = recordStep().props['run'];
  assert.match(record, /aws ssm get-parameter --name "\$name" .*--region "\$AWS_REGION"/);
  assert.match(record, /aws ecr describe-images .*--region "\$AWS_REGION"/);
  // the deploy job: every role assumption (ECS waits, staging's records, the profiles' source) is in the workload region.
  const deployCreds = deploy.steps.filter((s) => (s.props['uses'] ?? '').startsWith('aws-actions/configure-aws-credentials'));
  assert.equal(deployCreds.length, 4);
  for (const s of deployCreds) assert.match(s.text, /aws-region: \$\{\{ env\.AWS_WORKLOAD_REGION \}\}$/m, s.name);
  assert.doesNotMatch(deploy.lines.join('\n'), /--region "\$AWS_REGION"/, 'the deploy job names no club-shared call');
  // deploy-web and preview.
  const web = wf('deploy-web.yml');
  assert.deepEqual([...web.matchAll(/aws-region: (.*)$/gm)].map((m) => m[1]), ['${{ env.AWS_WORKLOAD_REGION }}', '${{ env.AWS_WORKLOAD_REGION }}']); // the site job and the association job (T-1903)
  const preview = wf('preview.yml');
  assert.deepEqual([...preview.matchAll(/aws-region: (.*)$/gm)].map((m) => m[1]), ['${{ env.AWS_REGION }}', '${{ env.AWS_REGION }}'], 'ECR and the state are club-shared\'s');
  assert.match(preview, /describe-images [^\n]*--region "\$AWS_REGION"/);
  assert.match(preview, /aws s3 rm [^\n]*--region "\$AWS_REGION"/);
});

maybe('T-1309: every workflow that needs AWS_WORKLOAD_REGION refuses to start without it, naming it, and refuses a non-region value', () => {
  const runs = [
    ['deploy verify', verify.steps[stepIndex(verify, /Check the inputs/)].props['run'], { GITHUB_REF: 'refs/heads/main', TAG, CI_ROLE: 'x', REGISTRY_ID: '111111111111', STAGING_ACCOUNT: '222222222222', AWS_REGION: 'us-east-1' }],
    ['deploy', deploy.steps[stepIndex(deploy, /Check the inputs, the variables and the secrets/)].props['run'], {
      GITHUB_REF: 'refs/heads/main', TAG, ENVIRONMENT: 'staging', CI_ROLE: 'a', STAGING_DEPLOY_ROLE: 'b', AWS_REGION: 'us-east-1',
      STAGING_ACCOUNT: '222222222222', SHARED_ACCOUNT: '111111111111', TFVARS: 'account_id = "222222222222"', PAGER: 'https://pager.example/x',
    }],
    ['deploy-web', runOf('deploy-web.yml', 'Check the branch and the variables'), {
      GITHUB_REF: 'refs/heads/main', ENVIRONMENT: 'staging', CI_ROLE: 'a', STAGING_ACCOUNT: '222222222222',
      LEGAL_API_URL: 'https://api.example/v1', WEB_BUCKET: 'b', WEB_DISTRIBUTION_ID: 'd',
    }],
    ['preview', runOf('preview.yml', 'Check the region variables', 0), { AWS_REGION: 'us-east-1' }],
    ['preview destroy', runOf('preview.yml', 'Check the region variables', 1), { AWS_REGION: 'us-east-1' }],
  ];
  for (const [name, script, base] of runs) {
    const run = (extra) => spawnSync('bash', ['-e', '-c', script], { env: { PATH: process.env['PATH'], ...base, ...extra }, encoding: 'utf8' });
    assert.equal(run({ AWS_WORKLOAD_REGION: 'eu-west-1' }).status, 0, `${name}: ${run({ AWS_WORKLOAD_REGION: 'eu-west-1' }).stdout}`);
    for (const bad of ['', 'Not A Region', 'eu-west', 'eu-west-1; id', '$(id)']) {
      const r = run({ AWS_WORKLOAD_REGION: bad });
      assert.equal(r.status, 1, `${name}: ${JSON.stringify(bad)}`);
      assert.match(r.stdout, /AWS_WORKLOAD_REGION/, `${name}: names the variable`);
    }
  }
  const preview = spawnSync('bash', ['-e', '-c', runOf('preview.yml', 'Check the region variables')], { env: { PATH: process.env['PATH'], AWS_WORKLOAD_REGION: 'eu-west-1' }, encoding: 'utf8' });
  assert.equal(preview.status, 1, 'preview also needs AWS_REGION');
  assert.match(preview.stdout, /AWS_REGION/);
});

maybe('T-1309: configure-profiles writes the staging profiles in the workload region and the ci profile in club-shared\'s', () => {
  const SHARED = 'us-east-1';
  const WORKLOAD = 'eu-west-1';
  withSandbox('', (sb) => {
    const cfgFile = path.join(sb.dir, 'cfg');
    const base = { ENVIRONMENT: 'staging', STAGING_ACCOUNT: '222222222222', PROD_ACCOUNT: '333333333333', AWS_REGION: SHARED, AWS_SHARED_REGION: SHARED, AWS_WORKLOAD_REGION: WORKLOAD, GITHUB_RUN_ID: '7', AWS_CONFIG_FILE: cfgFile };
    const write = (extra = {}, args = []) => {
      fs.rmSync(cfgFile, { force: true });
      const r = sb.run('configure-profiles.sh', args, { ...base, ...extra });
      return { ...r, cfg: fs.existsSync(cfgFile) ? fs.readFileSync(cfgFile, 'utf8') : '' };
    };
    const regions = (cfg) => Object.fromEntries([...cfg.matchAll(/\[profile (\w+)\]\n(?:[^\n[]*\n)*?region = (\S+)/g)].map((m) => [m[1], m[2]]));
    /** The rule the card states: staging's profiles in the workload region, the club-shared profile in the shared region. */
    const rightRegions = (cfg) => {
      const r = regions(cfg);
      return ['deploy', 'staging', 'record'].filter((p) => r[p] !== undefined).every((p) => r[p] === WORKLOAD) && (r['ci'] === undefined || r['ci'] === SHARED);
    };
    const staging = write({ WITH_RECORD_PROFILE: '1' });
    assert.equal(staging.status, 0, staging.stdout + staging.stderr);
    assert.deepEqual(regions(staging.cfg), { deploy: WORKLOAD, staging: WORKLOAD, record: WORKLOAD });
    assert.ok(rightRegions(staging.cfg));
    const cb = write({ ENVIRONMENT: 'prod', PROD_CI_ROLE_ARN: 'arn:aws:iam::111111111111:role/zuz-github-ci-prod' }, ['--codebuild']);
    assert.equal(cb.status, 0, cb.stdout + cb.stderr);
    assert.deepEqual(regions(cb.cfg), { ci: SHARED, deploy: WORKLOAD, staging: WORKLOAD });
    assert.ok(rightRegions(cb.cfg));
    // T-1310: --codebuild has no fallback to AWS_REGION: with it set but either of the two regions unset, empty or malformed, nothing is written.
    const pipelineEnv = { ENVIRONMENT: 'prod', AWS_REGION: 'eu-central-1', PROD_CI_ROLE_ARN: 'arn:aws:iam::111111111111:role/zuz-github-ci-prod' };
    for (const [name, other] of [['AWS_SHARED_REGION', 'AWS_WORKLOAD_REGION'], ['AWS_WORKLOAD_REGION', 'AWS_SHARED_REGION']]) {
      for (const bad of ['', 'nowhere', 'us-east-1\nrole_arn = x']) {
        const r = write({ ...pipelineEnv, [name]: bad, [other]: 'eu-west-1' }, ['--codebuild']);
        assert.equal(r.status, 1, `${name}=${JSON.stringify(bad)}`);
        assert.match(r.stdout, new RegExp(name));
        assert.equal(r.cfg, '', 'no profile is written');
      }
    }
    // Broken versions: a profile written with the other region fails the rule.
    assert.ok(!rightRegions(staging.cfg.replaceAll(`region = ${WORKLOAD}`, `region = ${SHARED}`)), 'staging profiles in the shared region');
    assert.ok(!rightRegions(cb.cfg.replace(`region = ${SHARED}`, `region = ${WORKLOAD}`)), 'the ci profile in the workload region');
    // No workload region, no profiles (outside --codebuild there is no fallback to AWS_REGION); a malformed one is refused too.
    for (const bad of ['', 'us east', 'eu-west-1\nrole_arn = x']) {
      const r = write({ AWS_WORKLOAD_REGION: bad });
      assert.equal(r.status, 1, JSON.stringify(bad));
      assert.match(r.stdout, /AWS_WORKLOAD_REGION/);
      assert.equal(r.cfg, '', 'nothing is written');
    }
    assert.equal(write({ ENVIRONMENT: 'prod', AWS_SHARED_REGION: 'nope', PROD_CI_ROLE_ARN: 'arn:aws:iam::111111111111:role/x' }, ['--codebuild']).status, 1);
  });
  assert.doesNotMatch(fs.readFileSync(path.join(scriptDir, 'configure-profiles.sh'), 'utf8').split('\n').filter((l) => !l.trim().startsWith('#')).join('\n'), REGION_NAME);
  // The workflows pass the variable through env; deploy-web names no club-shared region at all.
  assert.match(block(lines, 'env:', 0).join('\n'), /AWS_WORKLOAD_REGION: \$\{\{ vars\.AWS_WORKLOAD_REGION \}\}/);
});

// ---- T-1309 (T-1319): staging waits, bounded, for every digest in the replica before it rolls ----------------------------------

const waitStep = () => verify.steps[stepIndex(verify, /Wait for every digest to reach the replica/)];
/**
 * A stub `aws ecr describe-images` for the replica wait: per digest, ImageNotFound `notYet` times and then the digest ($STUB/n_<digest>);
 * a digest listed in `never` is never there; `other` answers an AccessDenied for every call.
 */
const waitStub = (notYet, other = false) => `
if [ "$1" = ecr ]; then
  ids=""; reg=""; region=""
  while [ $# -gt 0 ]; do case "$1" in --image-ids) ids="$2" ;; --registry-id) reg="$2" ;; --region) region="$2" ;; esac; shift; done
  d="\${ids#imageDigest=}"
  echo "region=$region registry=$reg digest=$d" >> "$STUB/lookups"
  ${other ? 'echo "An error occurred (AccessDeniedException) when calling the DescribeImages operation" >&2; exit 254' : ''}
  if grep -qxF "$d" "$STUB/never"; then echo "An error occurred (ImageNotFoundException)" >&2; exit 254; fi
  n=$(( $(cat "$STUB/n_$d" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$STUB/n_$d"
  if [ "$n" -le ${notYet} ]; then echo "An error occurred (ImageNotFoundException) when calling the DescribeImages operation" >&2; exit 254; fi
  echo "$d"; exit 0
fi
echo "unexpected: $*" >&2; exit 2
`;
function waitReplica({ notYet = 0, never = [], other = false, attempts = '5' } = {}) {
  return withSandbox(waitStub(notYet, other), (sb) => {
    sb.write('never', `${never.join('\n')}\n`);
    sb.write('summary', '');
    const r = spawnSync('bash', ['-e', '-c', waitStep().props['run']], {
      env: sb.env({ TAG, DIGESTS, REGISTRY_ID: '111111111111', AWS_REGION: 'us-east-1', AWS_WORKLOAD_REGION: 'eu-west-1', REPLICA_WAIT_ATTEMPTS: attempts, REPLICA_WAIT_INTERVAL: '0', GITHUB_STEP_SUMMARY: path.join(sb.dir, 'summary') }),
      encoding: 'utf8',
    });
    const lookups = fs.existsSync(path.join(sb.dir, 'lookups')) ? fs.readFileSync(path.join(sb.dir, 'lookups'), 'utf8').split('\n').filter(Boolean) : [];
    return { ...r, lookups };
  });
}

test('T-1309: the replica wait is a step of verify, after the record and before deploy can start', () => {
  assert.ok(stepIndex(verify, /Read the release record/) < stepIndex(verify, /Wait for every digest to reach the replica/));
  assert.match(waitStep().text, /^ {10}DIGESTS: \$\{\{ steps\.record\.outputs\.digests \}\}$/m, 'the digests reach the script through env');
  assert.match(deploy.lines.join('\n'), /^ {4}needs: verify$/m, 'nothing in deploy runs before the wait');
  assert.match(waitStep().props['run'], /--region "\$AWS_WORKLOAD_REGION"/);
  assert.match(waitStep().props['run'], /--registry-id "\$REGISTRY_ID"/, 'the registry is club-shared\'s, in the replica region');
});

maybe('T-1309: the replica wait passes after "not yet" twice, looking in the workload region for each of the five digests', () => {
  const r = waitReplica({ notYet: 2 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.lookups.length, 15, 'five digests, three rounds');
  for (const l of r.lookups) assert.match(l, /^region=eu-west-1 registry=111111111111 digest=sha256:/);
  assert.match(r.stdout, /zuz\/api@sha256:a{64} is in the replica/);
  const now = waitReplica({ notYet: 0 });
  assert.equal(now.status, 0);
  assert.equal(now.lookups.length, 5, 'a digest already there costs one look');
});

maybe('T-1309: a digest still missing at the bound fails the job, naming it; the other digests are not blamed', () => {
  const r = waitReplica({ never: [DIG.worker], attempts: '3' });
  assert.equal(r.status, 1);
  assert.match(r.stdout, new RegExp(`::error::zuz/worker@${DIG.worker} did not reach the replica in eu-west-1 after 3 checks`));
  assert.doesNotMatch(r.stdout, new RegExp(`::error::zuz/api@`));
  assert.equal(r.lookups.filter((l) => l.includes(DIG.worker)).length, 3, 'bounded: three looks, not more');
  assert.equal(r.lookups.filter((l) => l.includes(DIG.api)).length, 1, 'a digest that arrived is not asked for again');
  // Not yet for longer than the bound is the same failure.
  assert.equal(waitReplica({ notYet: 4, attempts: '5' }).status, 0);
  assert.equal(waitReplica({ notYet: 5, attempts: '5' }).status, 1);
});

maybe('T-1309: the replica wait fails closed on no digests, and verify has time for the wait', () => {
  for (const digests of ['', '{}', 'null']) {
    const r = withSandbox(waitStub(0), (sb) => spawnSync('bash', ['-e', '-c', waitStep().props['run']], { env: sb.env({ TAG, DIGESTS: digests, REGISTRY_ID: '111111111111', AWS_WORKLOAD_REGION: 'eu-west-1', REPLICA_WAIT_INTERVAL: '0' }), encoding: 'utf8' }));
    assert.equal(r.status, 1, JSON.stringify(digests));
  }
  assert.match(verify.lines.join('\n'), /^ {4}timeout-minutes: 25$/m);
  assert.match(deploy.lines.join('\n'), /AWS_REGION in this job is the WORKLOAD region/);
});

maybe('T-1309: an error other than "not found" (access denied, no replica repository) fails at once instead of waiting', () => {
  const r = waitReplica({ other: true });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /AccessDeniedException/);
  assert.equal(r.lookups.length, 1, 'no retry on an error that waiting cannot cure');
});

// ---- T-1329: staging never rolls back by accident -------------------------------------------------------------------------

const orderStep = deploy.steps[stepIndex(deploy, /Refuse a deploy that would roll staging back/)];

test('T-1329 the order check sits after previous and before the guarded-set check and the mark, with full history', () => {
  const at = stepIndex(deploy, /Refuse a deploy that would roll staging back/);
  assert.ok(stepIndex(deploy, /Read the previously deployed tag/) < at);
  assert.ok(at < stepIndex(deploy, /Refuse a deploy that would change the guarded set/));
  assert.ok(at < stepIndex(deploy, /Mark the deploy in progress/));
  assert.match(deploy.steps[stepIndex(deploy, /checkout/)].text, /fetch-depth: 0/);
  assert.match(orderStep.props['run'], /check-order\.sh" "\$TAG" "\$PREVIOUS"$/);
  assert.match(text, /^concurrency:\n {2}group: deploy-staging\n {2}cancel-in-progress: false$/m);
});

test('T-1329 allow_rollback and rollback_reason are workflow_dispatch inputs only', () => {
  const on = block(lines, 'on:', 0).join('\n');
  const call = /^ {2}workflow_call:\n((?: {4}.*\n)+)/m.exec(on)[1];
  assert.doesNotMatch(call, /allow_rollback|rollback_reason/);
  const dispatch = on.slice(on.indexOf('  workflow_dispatch:'));
  assert.match(dispatch, /allow_rollback:[\s\S]*?type: boolean[\s\S]*?default: false/);
  assert.match(dispatch, /rollback_reason:[\s\S]*?type: string[\s\S]*?default: ""/);
});

const ALLOW_EXPR = /ALLOW_ROLLBACK: \$\{\{ (.*) \}\}$/m.exec(orderStep.text)?.[1] ?? '';

test('T-1329 the override reads only inputs.allow_rollback, never the caller\'s event', () => {
  assert.equal(ALLOW_EXPR, "inputs.allow_rollback == true && 'true' || 'false'");
  assert.match(orderStep.text, /^ {10}ROLLBACK_REASON: \$\{\{ inputs\.rollback_reason \}\}$/m);
  assert.doesNotMatch(orderStep.text, /github\.event_name|github\.event\.inputs|github\.event\b/);
  assert.doesNotMatch(orderStep.props['run'], /\$\{\{/, 'no expression in the script text');
  // Nothing else that could feed ALLOW_ROLLBACK: job-level env and the workflow env.
  assert.doesNotMatch(deploy.lines.join('\n') + text.slice(0, text.indexOf('\njobs:')), /ALLOW_ROLLBACK:[^\n]*github\./);
});

/** The evaluator the card allows: `inputs.<name> == true && 'true' || 'false'`, over the called workflow's own `inputs`. */
function evalAllow(expr, inputs) {
  const m = /^inputs\.([a-z_]+) == true && 'true' \|\| 'false'$/.exec(expr);
  assert.ok(m, `expression outside the supported form: ${expr}`);
  return inputs[m[1]] === true ? 'true' : 'false';
}

test('T-1329 callers: a direct dispatch can override; release.yml (push or dispatched by hand) cannot', () => {
  assert.equal(evalAllow(ALLOW_EXPR, { image_tag: TAG, allow_rollback: true }), 'true');
  // (b) release.yml on push calls deploy.yml: workflow_call declares only image_tag.
  assert.equal(evalAllow(ALLOW_EXPR, { image_tag: TAG }), 'false');
  // (c) release.yml dispatched by hand: github.event_name is workflow_dispatch and github.event.inputs is { ref }, but `inputs` in the called
  // workflow holds image_tag only.
  const ctx = { github: { event_name: 'workflow_dispatch', event: { inputs: { ref: 'main' } } }, inputs: { image_tag: TAG } };
  assert.equal(evalAllow(ALLOW_EXPR, ctx.inputs), 'false');
});

test('T-1329 release.yml is unchanged in shape: handoff needs deploy-staging, which passes no rollback input', () => {
  const release = fs.readFileSync(path.join(root, '.github/workflows/release.yml'), 'utf8');
  const dep = /^ {2}deploy-staging:\n((?: {4}.*\n|\n)+)/m.exec(release)[1];
  assert.match(dep, /uses: \.\/\.github\/workflows\/deploy\.yml/);
  assert.doesNotMatch(dep, /allow_rollback|rollback_reason/);
  const handoff = /^ {2}handoff:\n((?: {4}.*\n|\n)+)/m.exec(release)[1];
  assert.match(handoff, /needs: \[resolve, deploy-staging\]/);
});

const git = (cwd, ...args) =>
  spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8' });

/** A temporary repository: A <- B <- C, and a side commit S off A that is not on the line. Returns the tags. */
function orderRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'order-repo-'));
  git(dir, 'init', '-q', '-b', 'main');
  const commit = (name, parent) => {
    if (parent) git(dir, 'checkout', '-q', '--detach', parent);
    fs.writeFileSync(path.join(dir, 'f'), name);
    git(dir, 'add', 'f');
    git(dir, 'commit', '-q', '-m', name);
    return git(dir, 'rev-parse', 'HEAD').stdout.trim();
  };
  const a = commit('A');
  const b = commit('B');
  const c = commit('C');
  const s = commit('S', a);
  const tag = (sha) => `sha-${sha.slice(0, 12)}`;
  return { dir, A: tag(a), B: tag(b), C: tag(c), S: tag(s), NONE: 'sha-000000000000' };
}

/** Runs check-order.sh in the repo with a stub aws whose deploy-in-progress answer is $STUB/mark (NOTFOUND, DENIED or a tag). */
function order(repo, newTag, deployed, { mark = 'NOTFOUND', allow, reason, extra = {} } = {}) {
  return withSandbox(
    `case "$*" in *deploy-in-progress*) m="$(cat "$STUB/mark")"
  if [ "$m" = NOTFOUND ]; then echo "An error occurred (ParameterNotFound)" >&2; exit 254; fi
  if [ "$m" = DENIED ]; then echo "An error occurred (AccessDeniedException)" >&2; exit 254; fi
  printf '{"Parameter":{"Value":"%s"}}\\n' "$m" ;; esac`,
    (sb) => {
      sb.write('mark', mark);
      const summaryFile = path.join(sb.dir, 'summary');
      const env = { ...sb.env({ GITHUB_STEP_SUMMARY: summaryFile, GITHUB_ACTOR: 'octo', ...extra }) };
      if (allow !== undefined) env['ALLOW_ROLLBACK'] = allow;
      if (reason !== undefined) env['ROLLBACK_REASON'] = reason;
      const r = spawnSync('bash', [path.join(scriptDir, 'check-order.sh'), newTag, deployed], { cwd: repo.dir, env, encoding: 'utf8' });
      return { status: r.status, out: r.stdout + r.stderr, summary: fs.existsSync(summaryFile) ? fs.readFileSync(summaryFile, 'utf8') : '' };
    },
  );
}

const REASON = 'rollback after the bad B release';

maybe('T-1329 check-order.sh passes a first deploy, a re-deploy and a descendant', () => {
  const r = orderRepo();
  try {
    assert.equal(order(r, r.A, 'none').status, 0);
    assert.equal(order(r, r.C, r.C).status, 0);
    assert.equal(order(r, r.B, r.A).status, 0);
    assert.equal(order(r, r.C, r.A).status, 0);
    assert.equal(order(r, r.C, r.A, { mark: r.B }).status, 0, 'a mark older than the new commit is fine');
    assert.equal(order(r, r.B, r.B, { mark: r.B }).status, 0, 'retry of the deploy that died');
  } finally {
    fs.rmSync(r.dir, { recursive: true, force: true });
  }
});

maybe('T-1329 check-order.sh refuses an ancestor, an unrelated commit, unknown and a newer mark, naming both tags and the override', () => {
  const r = orderRepo();
  try {
    for (const [n, d, mark] of [[r.A, r.C], [r.S, r.C], [r.C, 'unknown'], [r.A, 'none', r.C], [r.B, r.B, r.C]]) {
      const res = order(r, n, d, mark ? { mark } : {});
      assert.equal(res.status, 1, `${n} over ${d} mark ${mark}`);
      assert.match(res.out, /::error::/);
      assert.ok(res.out.includes(n));
      assert.match(res.out, /allow_rollback/);
    }
    assert.ok(order(r, r.A, r.C).out.includes(r.C));
    assert.equal(order(r, r.A, r.C).summary, '');
  } finally {
    fs.rmSync(r.dir, { recursive: true, force: true });
  }
});

maybe('T-1329 check-order.sh never overrides an unresolvable tag, a bad tag or a failed read of deploy-in-progress', () => {
  const r = orderRepo();
  const o = { allow: 'true', reason: REASON };
  try {
    assert.equal(order(r, r.A, r.NONE, o).status, 1, 'deployed tag names no commit');
    assert.equal(order(r, r.NONE, r.A, o).status, 1, 'new tag names no commit');
    assert.equal(order(r, r.B, 'sha-XYZ', o).status, 1);
    assert.equal(order(r, r.B, r.A, { ...o, mark: 'DENIED' }).status, 1, 'AccessDenied on the mark');
    assert.equal(order(r, r.B, r.A, { ...o, mark: r.NONE }).status, 1, 'the mark names no commit');
    assert.equal(order(r, r.B, r.A, { ...o, mark: 'garbage' }).status, 1);
    assert.equal(order(r, r.B, r.A, { mark: 'DENIED' }).status, 1);
    // A ref named like a prefix and pointing elsewhere must not be followed.
    const cFull = git(r.dir, 'rev-parse', r.C.slice(4)).stdout.trim();
    git(r.dir, 'tag', r.B.slice(4), cFull);
    assert.equal(order(r, r.B, r.A, o).status, 1, 'new tag shadowed by a ref');
    assert.equal(order(r, r.A, r.B, o).status, 1, 'deployed tag shadowed by a ref');
    git(r.dir, 'tag', '-d', r.B.slice(4));
    // An ambiguous prefix: a git that cannot pick one commit answers non-zero from rev-parse.
    const shim = fs.mkdtempSync(path.join(os.tmpdir(), 'git-shim-'));
    const realGit = spawnSync('bash', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
    fs.writeFileSync(path.join(shim, 'git'), `#!/usr/bin/env bash\ncase "$*" in *"${r.C.slice(4)}^{commit}"*) echo "error: short object ID is ambiguous" >&2; exit 128;; esac\nexec "${realGit}" "$@"\n`, { mode: 0o755 });
    const amb = order(r, r.A, r.C, { ...o, extra: { PATH: `${shim}${path.delimiter}${process.env['PATH']}` } });
    assert.equal(amb.status, 1);
    fs.rmSync(shim, { recursive: true, force: true });
  } finally {
    fs.rmSync(r.dir, { recursive: true, force: true });
  }
});

maybe('T-1329 check-order.sh with ALLOW_ROLLBACK=true and a good reason passes the order refusals and writes the summary line', () => {
  const r = orderRepo();
  try {
    for (const [n, d, mark] of [[r.A, r.C], [r.S, r.C], [r.C, 'unknown'], [r.A, 'none', r.C]]) {
      const res = order(r, n, d, { allow: 'true', reason: REASON, ...(mark ? { mark } : {}) });
      assert.equal(res.status, 0, `${n} over ${d}`);
      assert.equal(res.summary.trim(), `rollback: ${d} -> ${n}, by octo: ${REASON}`);
      assert.ok(!res.out.includes(REASON), 'the reason is not echoed to the log');
    }
  } finally {
    fs.rmSync(r.dir, { recursive: true, force: true });
  }
});

maybe('T-1329 check-order.sh refuses a bad reason and counts any ALLOW_ROLLBACK other than "true" as false', () => {
  const r = orderRepo();
  try {
    for (const reason of ['', 'too short', 'x'.repeat(201), 'two\nlines of text', 'tab\there please', '::error::injected workflow command\u0007']) {
      assert.equal(order(r, r.A, r.C, { allow: 'true', reason }).status, 1, JSON.stringify(reason));
    }
    assert.equal(order(r, r.A, r.C, { allow: 'true', reason: 'x'.repeat(200) }).status, 0);
    assert.equal(order(r, r.A, r.C, { allow: 'true', reason: 'x'.repeat(10) }).status, 0);
    for (const allow of ['TRUE', 'True', '1', 'yes', 'false', '', 'true ', ' true']) {
      assert.equal(order(r, r.A, r.C, { allow, reason: REASON }).status, 1, JSON.stringify(allow));
    }
    // The reason is data: shell syntax in it does nothing.
    const marker = path.join(r.dir, 'pwned');
    assert.equal(order(r, r.A, r.C, { allow: 'true', reason: `$(touch ${marker}); \`touch ${marker}\`` }).status, 0);
    assert.equal(fs.existsSync(marker), false);
  } finally {
    fs.rmSync(r.dir, { recursive: true, force: true });
  }
});

maybe('T-1329 end to end: the step\'s ALLOW_ROLLBACK from each caller context decides A over C', () => {
  const r = orderRepo();
  try {
    const allowIn = (inputs) => evalAllow(ALLOW_EXPR, inputs);
    assert.equal(order(r, r.A, r.C, { allow: allowIn({ image_tag: r.A, allow_rollback: true }), reason: REASON }).status, 0, '(a) direct dispatch');
    assert.equal(order(r, r.A, r.C, { allow: allowIn({ image_tag: r.A }), reason: '' }).status, 1, '(b) release.yml on push');
    assert.equal(order(r, r.A, r.C, { allow: allowIn({ image_tag: r.A }), reason: REASON }).status, 1, '(c) release.yml dispatched by hand');
  } finally {
    fs.rmSync(r.dir, { recursive: true, force: true });
  }
});

test('T-1329 deploy.md documents the step and the override dispatch', () => {
  const doc = fs.readFileSync(path.join(root, 'docs/setup/deploy.md'), 'utf8');
  assert.match(doc, /check-order\.sh/);
  assert.match(doc, /gh workflow run deploy\.yml --ref main -f environment=staging -f image_tag=<tag> -f allow_rollback=true -f rollback_reason="<why>"/);
});

// T-1207: after T-0074 the OIDC subject names the workflow and the ref; comments must not describe the T-0070 shapes, and each workflow that
// assumes a role points at the one place the trust is defined.
const STALE_SUBJECT_PHRASES = [
  /trusts only the subject `environment:prod`/,
  /subject environment:prod/,
  /OIDC subject is `environment:<name>`/,
  /OIDC subject `pull_request` only/,
  /is a subject the read-write CI role trusts/,
];

test('T-1207: no workflow comment describes the pre-T-0074 OIDC subjects', () => {
  for (const f of ['deploy.yml', 'deploy-web.yml', 'preview.yml', 'terraform-plan.yml']) {
    for (const re of STALE_SUBJECT_PHRASES) assert.doesNotMatch(wf(f), re, `${f}: ${re}`);
  }
});

test('T-1207: every workflow that assumes an AWS role names infra/terraform/modules/oidc', () => {
  for (const f of workflowFiles.filter((n) => /role-to-assume|configure-aws-credentials/.test(codeOf(wf(n))))) {
    assert.match(wf(f), /infra\/terraform\/modules\/oidc/, f);
  }
});
