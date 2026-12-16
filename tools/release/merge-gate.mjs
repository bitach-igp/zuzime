// The merge gate's answer (T-1643): what the orchestrating session does next with a PR before `PUT .../pulls/N/merge`.
// Pure: no network and no git. The caller reads the facts from the GitHub REST API and passes them in; this decides.
// The gate tests the merge result: the head contains the current base tip, and a full CI run for that exact head is green.
// A pull request on a `claude/` branch or a draft runs no CI job (T-1424, T-1407: `changes` and Semgrep carry the skip `if:`,
// every other job needs `changes`), so a money, auth or infra card gets one `workflow_dispatch` run first (ci.yml has the trigger).
// The skill text that uses this is `.claude/skills/club-autopilot/SKILL.md`, "Merge gate". Tests: tools/release/merge-gate.test.mjs.
//
// Input (all read by the caller):
//   head              the PR's head sha
//   baseTip           the base branch's current sha (read again just before the merge)
//   headContainsBase  true when baseTip is an ancestor of head (GET compare/{baseTip}...{head} has behind_by === 0)
//   jobs              the job names of the base branch's ci.yml, matrix expanded (T-0098); `changes` is always expected
//   runs              the CI runs for head: { id?, event, head_sha, status, conclusion, jobs: [{ name, conclusion }] }
//   fullRunRequired   the card's Reviewer line names `reviewer-money`, or the PR changes db/migrations/, infra/ or .github/workflows/
//   agentOrDraft      the head branch starts with `claude/` or the PR is a draft
//   localGate         'green' | 'red' | undefined: the local gate's result on this head (only read when no full run is required)
// Output: { ok, reasons, next } with next one of merge, update-branch, dispatch, wait, refuse; ok is next === 'merge'.
//
// The caller's part (the skill spells it out): `runs` are the ci.yml runs for head only, each with its jobs read with filter=latest
// (filter=all lists a re-run's jobs twice and the run then differs from the base list). The helper sees only the runs it is given: a
// run that was dispatched but is not yet listed is invisible to it, so it answers `dispatch` again. After a `dispatch` the caller must
// not call it again until a workflow_dispatch run for head is listed, and must never dispatch twice for one head (a second dispatch on
// the same ref cancels the first run). That is the caller's responsibility; nothing here can enforce it.

export const REASONS = Object.freeze({
  behind: 'the base moved since this head: merge the base in and test again',
  failed: 'a run of this head failed',
  cancelled: 'a run of this head was cancelled',
  jobsDiffer: 'a run of this head has jobs that differ from the base ci.yml list',
  unusable: 'a dispatched run of this head skipped the changes job, so it tested nothing',
  dispatch: 'no full CI run for this head: dispatch ci.yml once on the head branch',
  dispatched: 'the dispatched run of this head is not finished',
  pending: 'a run of this head is not finished',
  noRun: 'no full CI run for this head yet',
  localGateMissing: 'the local gate has not passed on this head',
  localGateRed: 'the local gate failed on this head',
  full: 'a full CI run for this head is green',
  localGreen: 'the local gate passed on this head',
});

const CHANGES = 'changes';

const verdict = (next, reasons) => ({ ok: next === 'merge', reasons, next });

const conclusionOf = (run, name) => (run.jobs ?? []).find((j) => j.name === name)?.conclusion;

/**
 * One run for head: 'skipped' | 'full' | 'failed' | 'pending' | 'unusable', plus the reason of a failed or unusable one.
 * - skipped: a `pull_request` run whose `changes` job concluded `skipped` (the claude/ and draft skip). GitHub may report it
 *   as completed without a failure. It is neither full nor failed, and no rule counts it as a run.
 * - full: `changes` succeeded and every base job succeeded, or was skipped by its own `if:` while `changes` succeeded.
 * - failed: not skipped, and the run failed or was cancelled, a job failed or was cancelled, or its jobs differ from the base list.
 * - pending: queued or in progress (not failed yet, whatever a job already reports).
 * - unusable: a run of another event whose `changes` job was skipped: it cannot be full and nothing in it failed.
 */
function classify(run, expected) {
  const changes = conclusionOf(run, CHANGES);
  if (changes === 'skipped') return run.event === 'pull_request' ? { kind: 'skipped' } : { kind: 'unusable', reason: REASONS.unusable };
  if (run.status !== 'completed') return { kind: 'pending' };
  const jobs = run.jobs ?? [];
  if (run.conclusion === 'cancelled' || jobs.some((j) => j.conclusion === 'cancelled')) return { kind: 'failed', reason: REASONS.cancelled };
  if (run.conclusion !== 'success' || changes !== 'success') return { kind: 'failed', reason: REASONS.failed };
  if (jobs.some((j) => j.conclusion !== 'success' && j.conclusion !== 'skipped')) return { kind: 'failed', reason: REASONS.failed };
  const names = jobs.map((j) => j.name);
  const same = names.length === expected.size && names.every((n) => expected.has(n)) && new Set(names).size === names.length;
  if (!same) return { kind: 'failed', reason: REASONS.jobsDiffer };
  return { kind: 'full' };
}

/** @param {object} input see the header; throws a TypeError on input that cannot be read as the facts it names */
export function mergeGate(input) {
  const { head, baseTip, headContainsBase, jobs, runs, fullRunRequired, agentOrDraft, localGate } = input ?? {};
  if (typeof head !== 'string' || head === '') throw new TypeError('mergeGate: head must be a sha');
  if (typeof baseTip !== 'string' || baseTip === '') throw new TypeError('mergeGate: baseTip must be a sha');
  if (typeof headContainsBase !== 'boolean') throw new TypeError('mergeGate: headContainsBase must be a boolean');
  if (!Array.isArray(jobs) || jobs.length === 0) throw new TypeError('mergeGate: jobs must list the base ci.yml job names');
  if (!Array.isArray(runs)) throw new TypeError('mergeGate: runs must be an array');
  if (typeof fullRunRequired !== 'boolean' || typeof agentOrDraft !== 'boolean') {
    throw new TypeError('mergeGate: fullRunRequired and agentOrDraft must be booleans');
  }

  // Rule 1: the tested head must contain the base tip, whatever its runs say.
  if (!headContainsBase) return verdict('update-branch', [REASONS.behind]);

  const expected = new Set([CHANGES, ...jobs]);
  // A run for another sha is never looked at.
  const mine = runs.filter((r) => r.head_sha === head).map((run) => ({ run, ...classify(run, expected) }));

  const failed = mine.filter((r) => r.kind === 'failed');
  if (failed.length > 0) return verdict('refuse', [...new Set(failed.map((r) => r.reason))]);
  const unusable = mine.filter((r) => r.kind === 'unusable');
  if (unusable.length > 0) return verdict('refuse', [...new Set(unusable.map((r) => r.reason))]);

  if (mine.some((r) => r.kind === 'full')) return verdict('merge', [REASONS.full]);

  const dispatched = mine.filter((r) => r.run.event === 'workflow_dispatch');
  if (fullRunRequired && agentOrDraft && dispatched.length === 0) return verdict('dispatch', [REASONS.dispatch]);
  if (dispatched.some((r) => r.kind === 'pending')) return verdict('wait', [REASONS.dispatched]);
  if (mine.some((r) => r.kind === 'pending')) return verdict('wait', [REASONS.pending]);

  // A ready PR from another branch gets its run from `synchronize` or `ready_for_review`.
  if (!agentOrDraft) return verdict('wait', [REASONS.noRun]);
  if (!fullRunRequired) {
    if (localGate === 'green') return verdict('merge', [REASONS.localGreen]);
    return verdict(localGate === 'red' ? 'refuse' : 'wait', [localGate === 'red' ? REASONS.localGateRed : REASONS.localGateMissing]);
  }
  // Unreachable with the rules above (a money agent head with a dispatched run is full, failed, unusable or pending): fail closed.
  return verdict('wait', [REASONS.noRun]);
}
