// Tests for the merge gate helper (T-1643): tools/release/merge-gate.mjs answers what the orchestrating session does next
// with a PR (merge, update-branch, dispatch, wait, refuse), and the club-autopilot skill says how it is used.
// Run with `node --test tools/release/*.test.mjs` (the root `pnpm test` does). Fixtures are data only: no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mergeGate, REASONS } from './merge-gate.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const skillText = fs.readFileSync(path.join(root, '.claude/skills/club-autopilot/SKILL.md'), 'utf8');

const HEAD = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const BASE = 'c'.repeat(40);
const JOBS = ['changes', 'checks', 'openapi', 'semgrep', 'postgres', 'tfsec', 'audit', 'terraform'];

/** A completed run whose jobs all have `conclusion`, with overrides per job name. */
const run = ({ event = 'pull_request', sha = HEAD, status = 'completed', conclusion = 'success', jobConclusion = 'success', jobs = JOBS, over = {} } = {}) => ({
  id: 1,
  event,
  head_sha: sha,
  status,
  conclusion,
  jobs: jobs.map((name) => ({ name, conclusion: over[name] ?? jobConclusion })),
});
/** The full run: `changes` succeeded; a job whose own `if:` did not hold is skipped. */
const fullRun = (o = {}) => run({ over: { openapi: 'skipped', tfsec: 'skipped', terraform: 'skipped' }, ...o });
/** What GitHub reports for a claude/ or draft pull_request run: every job skipped, the run itself `success`. */
const skippedRun = (o = {}) => run({ conclusion: 'success', jobConclusion: 'skipped', ...o });
const dispatched = (o = {}) => fullRun({ event: 'workflow_dispatch', ...o });

const gate = (over = {}) =>
  mergeGate({ head: HEAD, baseTip: BASE, headContainsBase: true, jobs: JOBS, runs: [], fullRunRequired: false, agentOrDraft: false, ...over });

/** The caller's `agentOrDraft`: the head branch starts with `claude/` or the PR is a draft. */
const agentOrDraftOf = ({ branch, draft }) => branch.startsWith('claude/') || draft === true;

test('MG1 a head that does not contain the base tip answers update-branch, whatever its runs say', () => {
  // The #1069 and #1077 case: both heads were green alone, the base moved when the first one merged.
  const green = [fullRun()];
  for (const o of [{}, { fullRunRequired: true }, { agentOrDraft: true }, { agentOrDraft: true, fullRunRequired: true, localGate: 'green' }]) {
    const r = gate({ headContainsBase: false, runs: green, ...o });
    assert.equal(r.next, 'update-branch');
    assert.equal(r.ok, false);
    assert.deepEqual(r.reasons, [REASONS.behind]);
  }
  assert.equal(gate({ headContainsBase: false, runs: [run({ conclusion: 'failure', jobConclusion: 'failure' })] }).next, 'update-branch');
  assert.equal(gate({ headContainsBase: false, runs: [] }).next, 'update-branch');
  // The same head, once it contains the base tip, merges on its green run.
  assert.equal(gate({ runs: green }).next, 'merge');
});

test('MG1 input that cannot be read as facts throws rather than guessing', () => {
  assert.throws(() => gate({ headContainsBase: undefined }), TypeError);
  assert.throws(() => gate({ head: '' }), TypeError);
  assert.throws(() => gate({ baseTip: undefined }), TypeError);
  assert.throws(() => gate({ baseTip: '' }), TypeError);
  assert.throws(() => gate({ agentOrDraft: undefined }), TypeError);
  assert.throws(() => gate({ fullRunRequired: undefined }), TypeError);
  assert.throws(() => gate({ jobs: [] }), TypeError);
  assert.throws(() => gate({ runs: undefined }), TypeError);
  assert.throws(() => gate({ fullRunRequired: 'yes' }), TypeError);
  assert.throws(() => mergeGate(undefined), TypeError);
});

test('MG2 a full green run for another sha does not count; the same run for head does', () => {
  const other = gate({ runs: [fullRun({ sha: OTHER })] });
  assert.equal(other.next, 'wait');
  assert.equal(other.ok, false);
  assert.equal(gate({ runs: [fullRun()] }).next, 'merge');
  assert.equal(gate({ runs: [fullRun()] }).ok, true);
  // A failed run for another sha is not looked at either.
  assert.equal(gate({ runs: [run({ sha: OTHER, conclusion: 'failure', jobConclusion: 'failure' }), fullRun()] }).next, 'merge');
  // A money claude/ head with a green dispatched run for an older sha still needs its own dispatch.
  const money = { fullRunRequired: true, agentOrDraft: true };
  assert.equal(gate({ ...money, runs: [dispatched({ sha: OTHER })] }).next, 'dispatch');
  assert.equal(gate({ ...money, runs: [dispatched()] }).next, 'merge');
});

test('MG3 a skipped job counts only when changes succeeded; a skipped changes makes the run not full', () => {
  assert.equal(gate({ runs: [fullRun()] }).next, 'merge');
  // changes succeeded and jobs skipped by their own `if:`: full (fullRun skips three jobs).
  assert.equal(gate({ runs: [run({ jobConclusion: 'skipped', over: { changes: 'success' } })] }).next, 'merge');
  // changes skipped (the claude/ and draft skip): not full, even with the run reported as a success.
  const skipped = gate({ runs: [skippedRun()] });
  assert.notEqual(skipped.next, 'merge');
  assert.equal(skipped.ok, false);
  // changes failed with every other job skipped is a failed run, not a full one.
  const failedChanges = gate({ runs: [run({ conclusion: 'failure', jobConclusion: 'skipped', over: { changes: 'failure' } })] });
  assert.equal(failedChanges.next, 'refuse');
  // changes success but the run itself did not succeed: not full.
  assert.equal(gate({ runs: [fullRun({ conclusion: 'failure' })] }).next, 'refuse');
  // The base job list may omit `changes`: it is always expected, and a run that has it is not "extra".
  assert.equal(gate({ jobs: JOBS.filter((j) => j !== 'changes'), runs: [fullRun()] }).next, 'merge');
  // A run with no `changes` job cannot be full, whatever its other jobs say.
  const noChanges = JOBS.filter((j) => j !== 'changes');
  assert.equal(gate({ runs: [run({ jobs: noChanges })] }).next, 'refuse');
  assert.equal(gate({ jobs: noChanges, runs: [run({ jobs: noChanges })] }).next, 'refuse');
  // A run with no `jobs` array at all (the caller did not read them) is never full: refuse once completed, wait while pending.
  const bare = fullRun();
  delete bare.jobs;
  assert.equal(gate({ runs: [bare] }).next, 'refuse');
  assert.equal(gate({ runs: [{ ...bare, status: 'in_progress', conclusion: null }] }).next, 'wait');
  assert.equal(gate({ runs: [{ ...bare, status: 'queued', conclusion: null, jobs: [] }] }).next, 'wait');
  // an in-progress run is not full even when every job so far succeeded.
  assert.equal(gate({ runs: [fullRun({ status: 'in_progress', conclusion: null })] }).next, 'wait');
});

test('MG4 a money card on a claude/ branch whose only run is the skipped pull_request run is dispatched, then waited for, then merged', () => {
  const money = { fullRunRequired: true, agentOrDraft: true };
  const skipped = skippedRun();
  assert.equal(skipped.conclusion, 'success');
  assert.equal(skipped.jobs.find((j) => j.name === 'changes').conclusion, 'skipped');

  const first = gate({ ...money, runs: [skipped] });
  assert.equal(first.next, 'dispatch');
  assert.equal(first.ok, false);
  assert.deepEqual(first.reasons, [REASONS.dispatch]);
  // No run at all is dispatched too.
  assert.equal(gate({ ...money, runs: [] }).next, 'dispatch');

  const running = gate({ ...money, runs: [skipped, dispatched({ status: 'in_progress', conclusion: null })] });
  assert.equal(running.next, 'wait');
  assert.deepEqual(running.reasons, [REASONS.dispatched]);
  assert.equal(gate({ ...money, runs: [skipped, dispatched({ status: 'queued', conclusion: null })] }).next, 'wait');
  // A dispatched run with a job already red is not failed while it is in progress.
  assert.equal(gate({ ...money, runs: [dispatched({ status: 'in_progress', conclusion: null, over: { checks: 'failure' } })] }).next, 'wait');

  const done = gate({ ...money, runs: [skipped, dispatched()] });
  assert.equal(done.next, 'merge');
  assert.equal(done.ok, true);
  // A local gate result never replaces the dispatched run on a money card.
  assert.equal(gate({ ...money, localGate: 'green', runs: [skipped] }).next, 'dispatch');
});

test('MG4 a dispatched run that is not listed yet is invisible: the helper answers dispatch again, so the caller must wait for it to be listed', () => {
  const money = { fullRunRequired: true, agentOrDraft: true };
  const input = { ...money, runs: [skippedRun()] };
  // Same facts before and after the caller's POST .../dispatches: the answer cannot change until the run is listed.
  assert.equal(gate(input).next, 'dispatch');
  assert.equal(gate(input).next, 'dispatch');
  // Once the dispatched run is listed (queued), the answer is wait: the caller polls the list before asking again.
  assert.equal(gate({ ...money, runs: [skippedRun(), dispatched({ status: 'queued', conclusion: null, jobs: [] })] }).next, 'wait');
});

test('MG4 a ready PR from another branch is never dispatched: its run comes from synchronize or ready_for_review', () => {
  const money = { fullRunRequired: true, agentOrDraft: false };
  assert.equal(gate({ ...money, runs: [] }).next, 'wait');
  assert.equal(gate({ ...money, runs: [fullRun({ status: 'in_progress', conclusion: null })] }).next, 'wait');
  assert.equal(gate({ ...money, runs: [fullRun()] }).next, 'merge');
});

test('MG5 a non-money claude/ card answers merge only with localGate green', () => {
  const agent = { fullRunRequired: false, agentOrDraft: true };
  assert.equal(gate({ ...agent }).next, 'wait');
  assert.deepEqual(gate({ ...agent }).reasons, [REASONS.localGateMissing]);
  assert.equal(gate({ ...agent, localGate: 'red' }).next, 'refuse');
  assert.equal(gate({ ...agent, localGate: 'green' }).next, 'merge');
  assert.equal(gate({ ...agent, localGate: 'green' }).ok, true);
  assert.equal(gate({ ...agent, localGate: 'passed' }).next, 'wait');
  // localGate is read only for head: it never turns a failed run into a merge.
  assert.equal(gate({ ...agent, localGate: 'green', runs: [run({ conclusion: 'failure', jobConclusion: 'failure' })] }).next, 'refuse');
  // A non-money PR that is not a draft and not claude/ ignores localGate.
  assert.equal(gate({ fullRunRequired: false, agentOrDraft: false, localGate: 'green' }).next, 'wait');
});

test('MG6 a failed, cancelled or extra-job run answers refuse with its own reason', () => {
  const failedRun = run({ conclusion: 'failure', over: { postgres: 'failure' } });
  const failedJob = gate({ runs: [failedRun] });
  assert.equal(failedJob.next, 'refuse');
  assert.deepEqual(failedJob.reasons, [REASONS.failed]);
  assert.equal(failedJob.ok, false);

  const cancelledRun = gate({ runs: [run({ conclusion: 'cancelled', jobConclusion: 'cancelled' })] });
  assert.equal(cancelledRun.next, 'refuse');
  assert.deepEqual(cancelledRun.reasons, [REASONS.cancelled]);
  assert.equal(gate({ runs: [fullRun({ over: { audit: 'cancelled' } })] }).next, 'refuse');

  const extra = gate({ runs: [fullRun({ jobs: [...JOBS, 'surprise'] })] });
  assert.equal(extra.next, 'refuse');
  assert.deepEqual(extra.reasons, [REASONS.jobsDiffer]);
  const missing = gate({ runs: [fullRun({ jobs: JOBS.filter((j) => j !== 'audit') })] });
  assert.equal(missing.next, 'refuse');
  assert.deepEqual(missing.reasons, [REASONS.jobsDiffer]);
  assert.equal(gate({ runs: [fullRun({ jobs: [...JOBS, 'checks'] })] }).next, 'refuse');
  assert.equal(new Set([REASONS.failed, REASONS.cancelled, REASONS.jobsDiffer]).size, 3);

  // A failed run is not answered by a later full run of the same sha or by a green local gate.
  assert.equal(gate({ runs: [failedRun, fullRun()] }).next, 'refuse');
  for (const o of [{ fullRunRequired: false, agentOrDraft: true }, { fullRunRequired: true, agentOrDraft: true }, {}]) {
    assert.equal(gate({ ...o, localGate: 'green', runs: [failedRun] }).next, 'refuse');
  }
});

test('MG6 a failed dispatched run on a money claude/ head answers refuse, never a second dispatch', () => {
  const money = { fullRunRequired: true, agentOrDraft: true };
  const failedDispatch = dispatched({ conclusion: 'failure', over: { postgres: 'failure' } });
  for (const runs of [[failedDispatch], [skippedRun(), failedDispatch], [dispatched({ conclusion: 'cancelled' })]]) {
    const r = gate({ ...money, runs });
    assert.equal(r.next, 'refuse');
    assert.equal(r.ok, false);
  }
  // A completed dispatched run is also a dispatch: a green one merges, so no second one is ever asked for.
  assert.notEqual(gate({ ...money, runs: [skippedRun(), dispatched()] }).next, 'dispatch');
  // A dispatched run that skipped `changes` tested nothing: refuse, not dispatch and not merge.
  const empty = gate({ ...money, runs: [skippedRun({ event: 'workflow_dispatch' })] });
  assert.equal(empty.next, 'refuse');
  assert.deepEqual(empty.reasons, [REASONS.unusable]);
});

test('MG8 a skipped pull_request run is never full and never failed under any rule', () => {
  const skipped = skippedRun();
  // Alone on a non-money claude/ head: the answer is localGate's.
  assert.equal(gate({ fullRunRequired: false, agentOrDraft: true, runs: [skipped] }).next, 'wait');
  assert.equal(gate({ fullRunRequired: false, agentOrDraft: true, localGate: 'green', runs: [skipped] }).next, 'merge');
  assert.equal(gate({ fullRunRequired: false, agentOrDraft: true, localGate: 'red', runs: [skipped] }).next, 'refuse');
  // Alone on a non-money DRAFT from another branch (not claude/): agentOrDraft is true only because of the draft.
  const draftElsewhere = { branch: 'feature/x', draft: true };
  assert.equal(draftElsewhere.branch.startsWith('claude/'), false);
  const draft = { fullRunRequired: false, agentOrDraft: agentOrDraftOf(draftElsewhere) };
  assert.equal(draft.agentOrDraft, true);
  assert.equal(gate({ ...draft, runs: [skipped] }).next, 'wait');
  assert.equal(gate({ ...draft, runs: [skipped] }).reasons[0], REASONS.localGateMissing);
  assert.equal(gate({ ...draft, localGate: 'green', runs: [skipped] }).next, 'merge');
  // The same branch once ready (not a draft) is not agentOrDraft: a skipped run there is no answer but wait.
  const ready = { fullRunRequired: false, agentOrDraft: agentOrDraftOf({ branch: 'feature/x', draft: false }) };
  assert.equal(gate({ ...ready, localGate: 'green', runs: [skipped] }).next, 'wait');
  // And a money card on that draft is dispatched.
  assert.equal(gate({ fullRunRequired: true, agentOrDraft: draft.agentOrDraft, runs: [skipped] }).next, 'dispatch');
  // With a money card it never answers merge, with or without localGate, and is never refused as failed.
  for (const localGate of [undefined, 'green', 'red']) {
    const r = gate({ fullRunRequired: true, agentOrDraft: true, localGate, runs: [skipped] });
    assert.equal(r.next, 'dispatch');
    assert.notEqual(r.next, 'merge');
  }
  // Counting it as a failure would refuse a PR that has simply not been tested.
  assert.notEqual(gate({ fullRunRequired: false, agentOrDraft: true, localGate: 'green', runs: [skipped] }).next, 'refuse');
  // It does not stop a green run for the same head from merging.
  assert.equal(gate({ fullRunRequired: true, agentOrDraft: true, runs: [skipped, dispatched()] }).next, 'merge');
  // Several skipped runs (a new push, then ready_for_review) are still not a run.
  assert.equal(gate({ fullRunRequired: true, agentOrDraft: true, runs: [skipped, skippedRun()] }).next, 'dispatch');
});

test('MG7 the skill text names the helper, the base tip rule, the dispatch for money, auth and infra cards, and the desktop checker', () => {
  assert.ok(skillText.includes('tools/release/merge-gate.mjs'), 'names tools/release/merge-gate.mjs');
  assert.ok(skillText.includes('contains the current base tip'), 'says "contains the current base tip"');
  assert.ok(skillText.includes('workflow_dispatch'), 'names workflow_dispatch');
  assert.ok(skillText.includes('ci.yml/dispatches'), 'names the dispatch call');
  assert.match(skillText, /money, auth and infra[^\n]*(dispatch)|(dispatch)[^\n]*money, auth and infra/i, 'ties the dispatch to money, auth and infra cards');
  assert.match(skillText, /desktop checker[^\n]*outside this repository|outside this repository[^\n]*desktop checker/i, 'says the desktop checker is outside this repository');
  assert.ok(skillText.includes('never dispatch twice'), 'pins one dispatch per head');
  assert.match(skillText, /do not call `mergeGate\(\)` again until a `workflow_dispatch` run/, 'waits for the dispatched run to be listed');
  assert.ok(skillText.includes('actions/workflows/ci.yml/runs?head_sha='), 'runs: only ci.yml runs for the head');
  assert.ok(skillText.includes('filter=latest') && skillText.includes('Never `filter=all`'), 'jobs are read with filter=latest, never filter=all');
  assert.ok(skillText.includes('{o}/{r}'), 'API paths use {o}/{r} placeholders');
  assert.match(skillText, /more than 30 minutes[^\n]*stuck PR/, 'a long wait is reported as a stuck PR');
  assert.ok(!skillText.includes('repos/bitach-igp/zuzime/actions/workflows'), 'the dispatch path has no hard-coded repository');
  assert.ok(!skillText.includes('Up to date with main'), 'the old up-to-date rule is replaced');
  assert.ok(!/The local gate is the gate\./.test(skillText), 'the unconditional local-gate rule is replaced');
  assert.match(skillText, /update-branch/, 'keeps update-branch (never a rebase or force-push)');
});
