// T-1384: .github/workflows/preview.yml runs only for pull requests that carry the `preview` label (CI minutes and AWS cost), tears a
// preview down on close or when the label is removed (when a state object exists), never cancels a running apply or destroy, and
// serialises deploy and teardown of one PR in one concurrency group; sandbox-contract.yml runs weekly. The repo has no YAML dependency,
// so the workflow is read as text (comments stripped). Run with `node --test tools/release/*.test.mjs` (the root `pnpm test` does).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const code = (t) => t.split('\n').filter((l) => !l.trimStart().startsWith('#')).join('\n');
const preview = code(read('.github/workflows/preview.yml'));

/** The text of job `id` (two-space layout) up to the next job. */
function job(id) {
  const m = new RegExp(`^ {2}${id}:\\n((?: {4}.*\\n|\\n)*)`, 'm').exec(preview);
  assert.ok(m, `job ${id}`);
  return m[1];
}
const ifOf = (id) => /^ {4}if: (.*)$/m.exec(job(id))?.[1] ?? '';

const HAS_LABEL = "contains(github.event.pull_request.labels.*.name, 'preview')";

test('preview.yml listens to labeled and unlabeled as well as the old types', () => {
  assert.match(preview, /^ {2}pull_request:\n {4}types: \[opened, synchronize, reopened, ready_for_review, closed, labeled, unlabeled\]$/m);
  assert.doesNotMatch(preview, /pull_request_target|workflow_run|workflow_dispatch/);
});

test('deploy runs only with the preview label, never on closed or unlabeled, and a labeled event only for the preview label', () => {
  const cond = ifOf('deploy');
  assert.ok(cond.includes(HAS_LABEL), 'deploy requires the label on the pull request');
  assert.match(cond, /github\.event\.action != 'closed'/);
  assert.match(cond, /github\.event\.action != 'unlabeled'/);
  assert.match(cond, /github\.event\.action != 'labeled' \|\| github\.event\.label\.name == 'preview'/);
  assert.match(cond, /head\.repo\.full_name == github\.repository/);
  assert.match(cond, /vars\.AWS_CI_ROLE_ARN != ''/);
});

test('contract and zap hang off deploy, so they run only when a preview was deployed', () => {
  assert.match(job('contract'), /^ {4}needs: deploy$/m);
  assert.match(job('zap'), /^ {4}needs: \[deploy, contract\]$/m);
  // T-1407: and they skip while the PR is a draft; they run when it is marked ready_for_review. The draft test is `!= true`.
  for (const id of ['contract', 'zap']) assert.equal(ifOf(id), 'github.event.pull_request.draft != true', `${id} skips a draft`);
});

test('destroy runs on closed (label or not) and on removal of the preview label, behind the same guards', () => {
  const cond = ifOf('destroy');
  assert.match(cond, /github\.event\.action == 'closed'/);
  assert.match(cond, /github\.event\.action == 'unlabeled' && github\.event\.label\.name == 'preview'/);
  assert.doesNotMatch(cond, /labels\.\*\.name/, 'closed is not gated on the label: a removed label must not leak a preview');
  assert.match(cond, /head\.repo\.full_name == github\.repository/);
  assert.match(cond, /vars\.AWS_CI_ROLE_ARN != ''/);
  assert.doesNotMatch(cond, /\|\| true|always\(\)/);
});

test('destroy first checks that a per-PR state object exists; every terraform and comment step waits for it', () => {
  const d = job('destroy');
  const steps = d.split(/^ {6}- /m).slice(1);
  const check = steps.find((x) => /id: state\b/.test(x));
  assert.ok(check, 'a step with id: state');
  assert.match(check, /aws s3api head-object --bucket "\$bucket" --key "preview\/pr-\$\{PR_NUMBER\}\.tfstate"/);
  assert.match(check, /exists=false/);
  assert.match(check, /exists=true/);
  // only "not found" means no state; any other error (permissions) fails the job rather than skipping a needed destroy
  assert.match(check, /Not Found|404|NoSuchKey/);
  assert.match(check, /exit 1/);
  // the check comes after the credentials, before init
  assert.ok(d.indexOf('id: state') > d.indexOf('configure-aws-credentials'));
  assert.ok(d.indexOf('id: state') < d.indexOf('terraform init'));
  for (const marker of ['hashicorp/setup-terraform', 'terraform init', 'terraform destroy', 'aws s3 rm', 'github-script']) {
    const step = steps.find((x) => x.includes(marker));
    assert.ok(step, marker);
    assert.match(step, /if: steps\.state\.outputs\.exists == 'true'/, `${marker} runs only when state exists`);
  }
});

test('teardown keeps its guarantees: per-PR state key, the same role, a bounded lock wait, no failure swallowed', () => {
  const d = job('destroy');
  assert.match(d, /key=preview\/pr-\$\{PR_NUMBER\}\.tfstate/);
  assert.match(d, /role-to-assume: \$\{\{ vars\.AWS_CI_ROLE_ARN \}\}/);
  assert.match(d, /terraform destroy -auto-approve -lock-timeout=30m/);
  assert.match(read('.github/workflows/preview.yml'), /why 30m|a full preview apply can run past 10 minutes/);
  assert.match(preview, /terraform apply -auto-approve -lock-timeout=30m/);
  assert.doesNotMatch(d, /continue-on-error|\|\| true/);
});

/** Evaluate a workflow `if:`/group expression fragment (the subset used here) for one event. */
function evaluate(expr, { action, label, hasLabel, merged = false }) {
  const js = expr
    .replace(/github\.event\.pull_request\.head\.repo\.full_name == github\.repository/g, 'true')
    .replace(/vars\.AWS_CI_ROLE_ARN != ''/g, 'true')
    .replace(/contains\(github\.event\.pull_request\.labels\.\*\.name, 'preview'\)/g, 'hasLabel')
    .replace(/github\.event\.pull_request\.merged/g, 'merged')
    .replace(/github\.event\.action/g, 'action')
    .replace(/github\.event\.label\.name/g, 'label')
    .replace(/!=/g, '!==')
    .replace(/(?<![!=])==(?!=)/g, '===');
  assert.doesNotMatch(js, /github\.|vars\./, `unhandled context in: ${expr}`);
  return new Function('action', 'label', 'hasLabel', 'merged', `return Boolean(${js});`)(action, label, hasLabel, merged);
}

test('concurrency: deploy and teardown of one PR share ONE group, nothing in flight is cancelled, other events cannot replace them', () => {
  const m = /^concurrency:\n {2}group: \$\{\{ (.*) \}\}\n {2}cancel-in-progress: (.*)$/m.exec(preview);
  assert.ok(m, 'workflow-level concurrency');
  const [, expr, cancel] = m;
  // a running apply or destroy is never cancelled (a stuck state lock, a half-applied stack); at most one run waits per group
  assert.equal(cancel, 'false');
  const split = /^\((.*)\) && format\('preview-\{0\}', github\.event\.pull_request\.number\) \|\| format\('preview-\{0\}-ignore-\{1\}', github\.event\.pull_request\.number, github\.run_id\)$/.exec(expr);
  assert.ok(split, 'group is: (<shared condition>) && preview-<pr> || preview-<pr>-ignore-<run id>');
  const shared = split[1];
  assert.doesNotMatch(expr, /deploy|teardown/, 'no separate groups per kind');
  const deployIf = ifOf('deploy');
  const destroyIf = ifOf('destroy');
  let sharedCount = 0;
  let ignored = 0;
  for (const action of ['opened', 'synchronize', 'reopened', 'ready_for_review', 'closed', 'labeled', 'unlabeled']) {
    for (const label of ['preview', 'bug']) {
      for (const hasLabel of [true, false]) {
        const ev = { action, label, hasLabel };
        const runsDeploy = evaluate(deployIf, ev);
        const runsDestroy = evaluate(destroyIf, ev);
        const inShared = evaluate(shared, ev);
        if (runsDeploy || runsDestroy) { assert.ok(inShared, `${JSON.stringify(ev)} runs a job, so it must be in the shared group`); sharedCount += 1; }
        else { assert.ok(!inShared, `${JSON.stringify(ev)} runs nothing, so it must not queue behind or replace a deploy or teardown`); ignored += 1; }
      }
    }
  }
  assert.ok(sharedCount > 0 && ignored > 0);
});

// T-1531: a merged pull request never deploys. Its token carries ref refs/heads/main (the base), the subject only the destroy path is
// meant to use; and labelling a merged PR `preview` (a `labeled` event still fires after the merge) would otherwise deploy from main's
// file and leave an orphan preview. The concurrency group must still be exactly deploy U destroy, or a do-nothing run in `preview-N`
// could replace a pending teardown (GitHub keeps one pending run per group).
test('a merged pull request never deploys; its teardown is unchanged and the group is still deploy U destroy', () => {
  assert.match(ifOf('deploy'), /github\.event\.pull_request\.merged != true/, 'the deploy `if` refuses a merged pull request');
  assert.doesNotMatch(ifOf('destroy'), /merged/, 'the destroy `if` does not look at merged: a merged PR is torn down like any other');
  const m = /^concurrency:\n {2}group: \$\{\{ \((.*)\) && format\('preview-\{0\}'/m.exec(preview);
  assert.ok(m, 'concurrency group');
  const shared = m[1];
  assert.match(shared, /github\.event\.pull_request\.merged != true/, 'the deploy half of the group condition has the same guard');
  const deployIf = ifOf('deploy');
  const destroyIf = ifOf('destroy');
  let mergedDeploys = 0;
  let mergedDestroys = 0;
  for (const action of ['opened', 'synchronize', 'reopened', 'ready_for_review', 'labeled', 'unlabeled', 'closed']) {
    for (const label of ['preview', 'bug']) {
      for (const hasLabel of [true, false]) {
        for (const merged of [true, false]) {
          const ev = { action, label, hasLabel, merged };
          const runsDeploy = evaluate(deployIf, ev);
          const runsDestroy = evaluate(destroyIf, ev);
          const inShared = evaluate(shared, ev);
          assert.equal(inShared, runsDeploy || runsDestroy, `${JSON.stringify(ev)}: the group is exactly deploy U destroy`);
          if (merged) {
            assert.equal(runsDeploy, false, `${JSON.stringify(ev)}: a merged pull request never deploys`);
            assert.equal(runsDestroy, evaluate(destroyIf, { ...ev, merged: false }), `${JSON.stringify(ev)}: the destroy condition ignores merged`);
            if (runsDestroy) mergedDestroys += 1;
            else assert.equal(inShared, false, `${JSON.stringify(ev)}: a do-nothing run on a merged PR falls through to the per-run -ignore- group`);
          } else {
            // unmerged: the pre-T-1531 table, unchanged (deploy needs the label and not closed/unlabeled; labeled only for `preview`)
            const expected = action !== 'closed' && action !== 'unlabeled' && (action !== 'labeled' || label === 'preview') && hasLabel;
            assert.equal(runsDeploy, expected, `${JSON.stringify(ev)}: unmerged deploy unchanged`);
          }
          if (merged && runsDeploy) mergedDeploys += 1;
        }
      }
    }
  }
  assert.equal(mergedDeploys, 0);
  assert.ok(mergedDestroys > 0);
  // The failing case on main: a `preview` label added to a merged pull request.
  assert.equal(evaluate(deployIf, { action: 'labeled', label: 'preview', hasLabel: true, merged: true }), false);
});

test('the preview comment tells how to get a preview', () => {
  assert.match(code(read('.github/workflows/preview.yml')), /`preview` label/);
});

test('sandbox-contract.yml runs weekly (Monday 03:17 UTC) and by hand, no longer nightly', () => {
  const wf = code(read('.github/workflows/sandbox-contract.yml'));
  assert.match(wf, /^ {4}- cron: "17 3 \* \* 1"$/m);
  assert.doesNotMatch(wf, /cron: "17 3 \* \* \*"/);
  assert.match(wf, /^ {2}workflow_dispatch:$/m);
});
