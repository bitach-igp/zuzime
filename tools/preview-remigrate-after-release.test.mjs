// T-1583: a release that changes db/ or tools/migrate/Dockerfile re-runs the standing preview's migration by itself.
// T-1566 made preview-app's `null_resource.migrate` re-run only when its own triggers change, and left one lag: a push to main that adds a
// migration is migrated by the PREVIOUS release's migrate image (the preview-app run on that push reads the migrate task family staging still
// runs). The cure was a by-hand `preview-app` run with `remigrate` ticked once the release had deployed to staging. This card makes it automatic:
// release.yml's last job `remigrate-preview` needs `deploy-staging`, compares the tag deployed before with the one just deployed (deploy.yml hands
// the previous tag out as a workflow_call output; release.yml itself never touches AWS) and, when `db/` or the migrate Dockerfile differ,
// dispatches preview-app.yml on main with remigrate=true. It fails open: a release never fails because of it.
// The repo has no YAML dependency, so the workflow is read as text; the step's script is run for real in bash against a stub `gh`, and a real
// `git` in a temporary repository for the pathspec.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(REPO, p), 'utf8');
const code = (text) => text.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
const releaseYml = () => read('.github/workflows/release.yml');

const JOB = 'remigrate-preview';
const NEW = 'b'.repeat(40);
const PREV = 'a'.repeat(40);

/** The lines under `header` (at `indent` spaces) up to the next line at that indent or shallower; comments and blanks skipped. */
function yamlBlock(text, header, indent) {
  const lines = text.split('\n');
  const start = lines.indexOf(`${' '.repeat(indent)}${header}`);
  assert.notEqual(start, -1, `missing ${header}`);
  const out = [];
  for (const l of lines.slice(start + 1)) {
    if (l.trim() === '' || l.trimStart().startsWith('#')) continue;
    if (l.length - l.trimStart().length <= indent) break;
    out.push(l);
  }
  return out;
}
const jobText = () => yamlBlock(releaseYml(), `${JOB}:`, 2).join('\n');
const stepText = (job, name) => {
  const start = job.indexOf(`- name: ${name}`);
  assert.notEqual(start, -1, `step "${name}" is missing`);
  const next = job.indexOf('\n      - ', start + 1);
  return job.slice(start, next > 0 ? next : undefined);
};
const DISPATCH_STEP = 'Dispatch preview-app with remigrate when the release changed the migration set';
const scriptOf = (step) => /run: \|\n((?:\s{10}.*\n|\n)+)/.exec(`${step}\n`)?.[1] ?? '';

// ---- the job: where it sits, when it runs, what it may do --------------------------------------------------------------------

test('release.yml has a job remigrate-preview that needs the staging deploy (and so only runs once "Record the deployed tag in SSM" passed)', () => {
  const jobs = yamlBlock(releaseYml(), 'jobs:', 0).filter((l) => /^ {2}[\w-]+:$/.test(l)).map((l) => l.trim().slice(0, -1));
  assert.ok(jobs.includes(JOB), `jobs: ${jobs}`);
  assert.match(jobText(), /^ {4}needs: \[resolve, deploy-staging\]$/m);
  // No `if` that could run it after a failed deploy: the default (success of every needed job) stays, and no status function overrides it.
  assert.doesNotMatch(jobText().split('\n').filter((l) => /^ {4}if:/.test(l)).join('\n'), /always\(\)|failure\(\)|cancelled\(\)|!cancelled/);
  assert.match(read('.github/workflows/deploy.yml'), /Record the deployed tag in SSM/);
});

test('it runs only on main, never for a fork, and has no environment', () => {
  const ifLine = jobText().split('\n').find((l) => /^ {4}if:/.test(l)) ?? '';
  assert.match(ifLine, /github\.ref == 'refs\/heads\/main'/);
  assert.match(ifLine, /github\.event\.repository\.fork == false/);
  assert.doesNotMatch(jobText(), /^ {4}environment:/m);
});

test('its token is explicit and minimal: job-level permissions are exactly actions: write and contents: read, and no other job or the workflow gets actions: write', () => {
  assert.deepEqual(yamlBlock(jobText(), 'permissions:', 4).map((l) => l.trim()).sort(), ['actions: write', 'contents: read']);
  const y = code(releaseYml());
  assert.equal([...y.matchAll(/actions:\s*write/g)].length, 1, 'actions: write appears once in the whole workflow');
  assert.deepEqual(yamlBlock(releaseYml(), 'permissions:', 0).map((l) => l.trim()).sort(), ['contents: read', 'id-token: write'], 'the workflow default is unchanged');
  assert.doesNotMatch(jobText(), /id-token/, 'no OIDC exchange in this job');
});

test('it touches no AWS and no secret: no credentials action, no aws call, no secrets context, no role', () => {
  const j = code(jobText());
  assert.doesNotMatch(j, /configure-aws-credentials|role-to-assume|\baws\b|AWS_|\bsecrets\./i);
  assert.doesNotMatch(j, /terraform/);
  // The token is the workflow's own, handed to gh through the environment.
  assert.match(j, /GH_TOKEN: \$\{\{ github\.token \}\}/);
  assert.doesNotMatch(j, /\bPAT\b|personal access|GITHUB_TOKEN:/);
});

test('it fails open at the job level too: continue-on-error, and a timeout so a hung call cannot hold the run', () => {
  assert.match(jobText(), /^ {4}continue-on-error: true$/m);
  assert.match(jobText(), /^ {4}timeout-minutes: \d+$/m);
});

test('the checkout is of the released commit, with full history, and does not keep the token in git config', () => {
  const co = yamlBlock(jobText(), 'steps:', 4).join('\n');
  assert.match(co, /uses: actions\/checkout@v4/);
  assert.match(co, /ref: \$\{\{ needs\.resolve\.outputs\.sha \}\}/);
  assert.match(co, /fetch-depth: 0/);
  assert.match(co, /persist-credentials: false/);
});

// ---- the step's script ---------------------------------------------------------------------------------------------------------

test('the step takes its inputs only through the environment: the new commit, the previous tag, the token and the repository; no expression in the script', () => {
  const step = stepText(jobText(), DISPATCH_STEP);
  assert.match(step, /NEW_SHA: \$\{\{ needs\.resolve\.outputs\.sha \}\}/);
  assert.match(step, /PREVIOUS_TAG: \$\{\{ needs\.deploy-staging\.outputs\.previous_tag \}\}/);
  assert.match(step, /GH_REPO: \$\{\{ github\.repository \}\}/);
  assert.doesNotMatch(scriptOf(step), /\$\{\{/);
});

test('the script validates both commits as 40 lowercase hex and keeps them away from options: they are checked, then passed before `--` and the pathspecs after it', () => {
  const s = scriptOf(stepText(jobText(), DISPATCH_STEP));
  assert.ok(s, 'the step has a run block');
  assert.match(s, /\^\[0-9a-f\]\{40\}\$/);
  assert.match(s, /\^sha-\[0-9a-f\]\{12\}\$/);
  assert.match(s, /git diff --name-only "\$prev" "\$NEW_SHA" -- ':\(top\)db' ':\(top\)tools\/migrate\/Dockerfile'/);
  // the diff is only reached after the validations
  assert.ok(s.indexOf('git diff') > s.lastIndexOf('[0-9a-f]{40}'));
  // a ref named like the prefix must not stand in for the commit: the resolved name has to start with the recorded hex
  assert.match(s, /!= "\$hex"\*/);
});

test('it dispatches preview-app.yml on main with remigrate=true and nothing else', () => {
  const s = code(scriptOf(stepText(jobText(), DISPATCH_STEP)));
  const all = [...s.matchAll(/\bgh [^\n]*/g)].map((m) => m[0].trim());
  const calls = all.filter((c) => /^gh workflow/.test(c));
  assert.equal(calls.length, 1, all.join(' | '));
  assert.deepEqual(all.filter((c) => !/^gh workflow/.test(c)).map((c) => c.split(' ').slice(0, 3).join(' ')), ['gh run list', 'gh run view'], 'after the dispatch gh only lists and views runs');
  assert.match(calls[0], /^gh workflow run preview-app\.yml --ref main -f remigrate=true(;| |$)/);
  assert.equal([...calls[0].matchAll(/ -f /g)].length, 1, 'one input only');
  assert.doesNotMatch(s, /gh api|gh run (cancel|rerun|delete)|--ref "?\$|-f remigrate=false|--field|--raw-field|-F /);
});

test('every path of the script ends 0: no `exit 1`, no `set -e`, the failures warn', () => {
  const s = code(scriptOf(stepText(jobText(), DISPATCH_STEP)));
  assert.doesNotMatch(s, /exit [1-9]|set -[a-z]*e/);
  assert.match(s, /::warning::/);
  assert.match(s, /exit 0/);
});

// ---- deploy.yml hands the previous tag out -----------------------------------------------------------------------------------

test('deploy.yml exposes the previously deployed tag as the workflow_call output previous_tag, read from the step that already reads it, and nothing else changes in its triggers', () => {
  const y = read('.github/workflows/deploy.yml');
  const on = yamlBlock(y, 'on:', 0).join('\n');
  const call = /^ {2}workflow_call:\n((?: {4}.*\n)+)/m.exec(`${on}\n`)?.[1] ?? '';
  const outputs = /^ {4}outputs:\n((?: {6,}.*\n)+)/m.exec(call)?.[1] ?? '';
  assert.match(outputs, /^ {6}previous_tag:\n(?: {8}description:.*\n)? {8}value: \$\{\{ jobs\.deploy\.outputs\.previous_tag \}\}$/m);
  const deployJob = yamlBlock(y, 'deploy:', 2).join('\n');
  assert.match(deployJob, /^ {4}outputs:\n {6}previous_tag: \$\{\{ steps\.previous\.outputs\.value \}\}$/m);
  assert.match(deployJob, /- name: Read the previously deployed tag\n {8}id: previous\n/);
  assert.deepEqual([...call.matchAll(/^ {4}([a-z]+):/gm)].map((m) => m[1]), ['inputs', 'secrets', 'outputs']);
  assert.deepEqual(yamlBlock(y, 'permissions:', 0).map((l) => l.trim()).sort(), ['contents: read', 'id-token: write']);
});

// ---- the script, run for real ---------------------------------------------------------------------------------------------------

const hasBash = spawnSync('bash', ['-c', 'true']).status === 0;
const maybe = hasBash ? test : test.skip;

/** Runs the step's script. `git` and `gh` are stubs that log their argv; `git rev-parse` answers RESOLVE, `git diff` answers DIFF with DIFF_RC. */
function run({ prev, newSha = NEW, resolve = PREV, diff = '', diffRc = '0', ghRc = '0', list, views, listRc = '0', realGit = false, cwd }) {
  const dir = mkdtempSync(join(tmpdir(), 'remigrate-'));
  try {
    const log = join(dir, 'calls.log');
    const summary = join(dir, 'summary.md');
    if (!realGit) {
      writeFileSync(join(dir, 'git'), `#!/bin/bash
printf 'git %s\\n' "$*" >> '${log}'
case "$1" in
  rev-parse) if [ -n "\${RESOLVE:-}" ]; then printf '%s\\n' "$RESOLVE"; exit 0; else exit 1; fi ;;
  diff) printf '%s' "\${DIFF:-}"; exit "\${DIFF_RC:-0}" ;;
  *) echo "stub git: unexpected $*" >&2; exit 97 ;;
esac
`);
      chmodSync(join(dir, 'git'), 0o755);
    }
    writeFileSync(join(dir, 'gh'), `#!/bin/bash
printf 'gh %s\\n' "$*" >> '${log}'
case "$1 $2" in
  "workflow run") exit "\${GH_WF_RC:-0}" ;;
  "run list")
    if [ "\${GH_LIST_RC:-0}" != 0 ]; then exit 1; fi
    printf '%s' "$GH_LIST"
    exit 0 ;;
  "run view")
    n=$(cat '${join(dir, 'views.n')}' 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > '${join(dir, 'views.n')}'
    IFS=, read -ra seq <<< "\${GH_VIEWS:-completed:success}"
    i=$((n - 1)); if [ "$i" -ge "\${#seq[@]}" ]; then i=$((\${#seq[@]} - 1)); fi
    entry="\${seq[$i]}"
    if [ "$entry" = error ]; then exit 1; fi
    printf '{"status":"%s","conclusion":"%s"}' "\${entry%%:*}" "\${entry#*:}"
    exit 0 ;;
  *) echo "stub gh: unexpected $*" >&2; exit 97 ;;
esac
`);
    chmodSync(join(dir, 'gh'), 0o755);
    const script = scriptOf(stepText(jobText(), DISPATCH_STEP));
    assert.ok(script, 'the step has a run block');
    const env = {
      PATH: `${dir}:/usr/bin:/bin`,
      GITHUB_STEP_SUMMARY: summary,
      NEW_SHA: newSha,
      PREVIOUS_TAG: prev,
      GH_TOKEN: 'unused',
      GH_REPO: 'o/r',
      RESOLVE: resolve,
      DIFF: diff,
      DIFF_RC: diffRc,
      GH_WF_RC: ghRc,
      GH_LIST_RC: listRc,
      GH_LIST: list ?? DEFAULT_LIST,
      ...(views === undefined ? {} : { GH_VIEWS: views }),
      REMIGRATE_POLLS: '3',
      REMIGRATE_INTERVAL: '0',
      ...(realGit ? { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } : {}),
    };
    // a step without `shell:` gets `bash -e {0}` on a Linux runner (no pipefail; only an explicit `shell: bash` adds it), so a path that fell through on an error would show here
    const r = spawnSync('/bin/bash', ['-e', '-c', script], { env, encoding: 'utf8', ...(cwd ? { cwd } : {}) });
    // with the real git the stub dir only holds gh: the calls log then has the gh lines
    return { ...r, calls: existsSync(log) ? readFileSync(log, 'utf8') : '', summary: existsSync(summary) ? readFileSync(summary, 'utf8') : '' };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const DEFAULT_LIST = JSON.stringify([
  { databaseId: 4242, status: 'queued', conclusion: '', createdAt: '2999-01-01T00:00:00Z' },
  { databaseId: 1, status: 'completed', conclusion: 'success', createdAt: '2000-01-01T00:00:00Z' },
]);
const PREV_TAG = `sha-${'a'.repeat(12)}`;

maybe('a release that changed db/ dispatches preview-app on main with remigrate=true, once, and compares exactly previous to new, limited to what the image ships', () => {
  const r = run({ prev: PREV_TAG, diff: 'db/migrations/ledger/0058_x.sql\ndb/migrations/ledger/atlas.sum\n' });
  assert.equal(r.status, 0, r.stderr);
  const lines = r.calls.split('\n').filter(Boolean);
  assert.deepEqual(lines.filter((l) => l.startsWith('gh workflow')), ['gh workflow run preview-app.yml --ref main -f remigrate=true']);
  assert.ok(lines.includes(`git diff --name-only ${PREV} ${NEW} -- :(top)db :(top)tools/migrate/Dockerfile`), r.calls);
  assert.match(r.summary, /remigrate/);
  assert.doesNotMatch(r.stdout, /::warning::/);
});

maybe('a release that changed only the migrate Dockerfile dispatches too', () => {
  const r = run({ prev: PREV_TAG, diff: 'tools/migrate/Dockerfile\n' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.calls, /^gh workflow run preview-app\.yml --ref main -f remigrate=true$/m);
});

maybe('a release that changed nothing the migrate image ships does not dispatch and does not warn', () => {
  const r = run({ prev: PREV_TAG, diff: '' });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.calls, /^gh /m);
  assert.doesNotMatch(r.stdout, /::warning::/);
});

maybe('fail open: no previous tag (none, unknown, empty, garbage, an option) cannot be compared, so it warns, never calls git diff or gh, and exits 0', () => {
  for (const prev of ['none', 'unknown', '', 'sha-xyz', '--output=/tmp/x', `sha-${'a'.repeat(13)}`, `sha-${'A'.repeat(12)}`]) {
    const r = run({ prev, diff: 'db/x.sql\n' });
    assert.equal(r.status, 0, `${prev}: ${r.stderr}`);
    assert.match(r.stdout, /::warning::/, prev);
    assert.doesNotMatch(r.calls, /git diff|^gh /m, prev);
    assert.match(r.stdout, /preview-app/, 'the warning names the manual run');
    if (prev && !['none', 'unknown'].includes(prev)) assert.ok(!r.stdout.includes(prev) && !r.summary.includes(prev), `the unvalidated tag is not echoed: ${prev}`);
  }
});

maybe('fail open: a previous tag no commit answers to, or that a ref of the same name answers for, or a malformed new commit: warn, no diff, no dispatch, exit 0', () => {
  const cases = [
    { prev: PREV_TAG, resolve: '' }, // unknown or ambiguous prefix
    { prev: PREV_TAG, resolve: 'c'.repeat(40) }, // a ref named like the prefix: the answer does not start with the recorded hex
    { prev: PREV_TAG, resolve: 'abc' }, // not 40 hex
    { prev: PREV_TAG, newSha: '' },
    { prev: PREV_TAG, newSha: 'b'.repeat(39) },
    { prev: PREV_TAG, newSha: '--output=/tmp/x' },
    { prev: PREV_TAG, newSha: `${'b'.repeat(40)} --stat` },
    { prev: PREV_TAG, newSha: 'B'.repeat(40) },
  ];
  for (const c of cases) {
    const r = run({ diff: 'db/x.sql\n', ...c });
    assert.equal(r.status, 0, `${JSON.stringify(c)}: ${r.stderr}`);
    assert.match(r.stdout, /::warning::/, JSON.stringify(c));
    assert.doesNotMatch(r.calls, /git diff|^gh /m, JSON.stringify(c));
  }
});

maybe('fail open: a failed diff (shallow history, a missing commit) warns and exits 0 without dispatching', () => {
  const r = run({ prev: PREV_TAG, diffRc: '128', diff: 'db/x.sql\n' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /::warning::/);
  assert.doesNotMatch(r.calls, /^gh /m);
  assert.match(r.summary, /preview-app/);
});

maybe('fail open: a refused dispatch (no permission, no such workflow, the API down) warns, names the manual run, and exits 0', () => {
  const r = run({ prev: PREV_TAG, diff: 'db/x.sql\n', ghRc: '1' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /::warning::.*remigrate/);
  assert.match(r.summary, /remigrate/);
});

maybe('the pathspec is anchored at the top of the repository and matches db/ and the one Dockerfile only, with a real git (also from a subdirectory)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'remigrate-git-'));
  try {
    const git = (...a) => {
      const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } });
      assert.equal(r.status, 0, `${a.join(' ')}: ${r.stderr}`);
      return r.stdout.trim();
    };
    const commit = (files, msg) => {
      for (const [f, c] of Object.entries(files)) {
        mkdirSync(dirname(join(dir, f)), { recursive: true });
        writeFileSync(join(dir, f), c);
      }
      git('add', '-A');
      git('commit', '-q', '-m', msg);
      return git('rev-parse', 'HEAD');
    };
    git('init', '-q', '-b', 'main');
    const base = commit({ 'db/migrations/ledger/0001.sql': 'a', 'tools/migrate/Dockerfile': 'f', 'apps/api/x.ts': '1' }, 'base');
    const unrelated = commit({ 'apps/api/x.ts': '2', 'docs/db/notes.md': 'n', 'tools/migrate/README.md': 'r', 'db.md': 'x' }, 'unrelated');
    const migration = commit({ 'db/migrations/ledger/0002.sql': 'b' }, 'migration');
    const docker = commit({ 'tools/migrate/Dockerfile': 'g' }, 'dockerfile');
    const tagOf = (sha) => `sha-${sha.slice(0, 12)}`;
    const dispatched = (r) => /^gh workflow run/m.test(r.calls);
    const withReal = (prev, sha, cwd) => run({ prev: tagOf(prev), newSha: sha, realGit: true, cwd: cwd ?? dir });
    // nothing the image ships changed between base and unrelated: docs/db, tools/migrate/README.md and db.md do not count
    let r = withReal(base, unrelated);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!dispatched(r), 'docs/db/, tools/migrate/README.md and db.md are not the migrate image');
    // a new migration, and then a Dockerfile change
    r = withReal(unrelated, migration);
    assert.ok(dispatched(r), r.stdout + r.stderr);
    r = withReal(migration, docker);
    assert.ok(dispatched(r), r.stdout + r.stderr);
    // the whole released range counts, not just its last commit
    r = withReal(base, docker);
    assert.ok(dispatched(r));
    // run from a subdirectory (a job whose working directory is not the root): the pathspec is still the repository's db/
    r = withReal(unrelated, migration, join(dir, 'apps/api'));
    assert.ok(dispatched(r), 'anchored at the top, not at the working directory');
    r = withReal(base, unrelated, join(dir, 'apps/api'));
    assert.ok(!dispatched(r));
    // a rerun of the same commit: previous equals new, nothing differs
    r = withReal(docker, docker);
    assert.ok(!dispatched(r));
    // a tag whose prefix is not in this history: warn, exit 0
    r = run({ prev: `sha-${'1'.repeat(12)}`, newSha: docker, realGit: true, cwd: dir });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /::warning::/);
    assert.ok(!dispatched(r));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- the dispatched run is followed: a pending run can be superseded by the next push (fix round 1) -------------------------------

const followScript = () => code(scriptOf(stepText(jobText(), DISPATCH_STEP)));

test('after the dispatch the job finds the run it started and polls it, with validated ids, for a bounded time that fits the job timeout', () => {
  const s = followScript();
  assert.match(s, /gh run list --workflow preview-app\.yml --event workflow_dispatch --branch main --limit 10 --json databaseId,status,conclusion,createdAt/);
  assert.match(s, /gh run view "\$run_id" --json status,conclusion/);
  assert.match(s, /\^\[0-9\]\+\$/, 'the run id is digits only before it reaches gh');
  assert.ok(s.indexOf('[0-9]+$') < s.indexOf('gh run view'), 'validated before it is passed to gh');
  assert.match(s, /createdAt >= \$since/, 'only a run created at or after the dispatch');
  const polls = Number(/REMIGRATE_POLLS:-(\d+)/.exec(s)?.[1]);
  const interval = Number(/REMIGRATE_INTERVAL:-(\d+)/.exec(s)?.[1]);
  assert.equal(polls, 20);
  assert.equal(interval, 30);
  const timeout = Number(/^ {4}timeout-minutes: (\d+)$/m.exec(jobText())?.[1]);
  assert.ok(timeout >= 15, `timeout-minutes ${timeout}`);
  assert.ok(timeout * 60 >= polls * interval + 240, 'the polling plus checkout, fetch and the calls fit inside the job timeout');
  // still no write call beyond the dispatch
  assert.doesNotMatch(s, /gh run (cancel|rerun|delete)|gh api/);
});

maybe('a dispatched run that completes with success is followed to the end and reported, with no warning', () => {
  const r = run({ prev: PREV_TAG, diff: 'db/x.sql\n', views: 'queued:,in_progress:,completed:success' });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /::warning::/);
  assert.equal([...r.calls.matchAll(/^gh run view 4242 --json status,conclusion$/gm)].length, 3, r.calls);
  assert.match(r.calls, /^gh run list --workflow preview-app\.yml --event workflow_dispatch --branch main --limit 10 --json databaseId,status,conclusion,createdAt$/m);
  assert.match(r.summary, /4242/);
  assert.match(r.summary, /success/);
});

maybe('the newest run created at or after the dispatch is the one followed, an older one is not', () => {
  const list = JSON.stringify([
    { databaseId: 7, status: 'completed', conclusion: 'success', createdAt: '2000-01-01T00:00:00Z' },
    { databaseId: 9, status: 'queued', conclusion: '', createdAt: '2999-01-01T00:00:00Z' },
    { databaseId: 8, status: 'queued', conclusion: '', createdAt: '2998-01-01T00:00:00Z' },
  ]);
  const r = run({ prev: PREV_TAG, diff: 'db/x.sql\n', list });
  assert.match(r.calls, /^gh run view 9 /m);
  assert.doesNotMatch(r.calls, /^gh run view (7|8) /m);
});

maybe('a run only older than the dispatch, or none yet, is not followed: after the polls the job warns that the outcome is unknown and exits 0', () => {
  for (const list of ['[]', JSON.stringify([{ databaseId: 7, status: 'completed', conclusion: 'success', createdAt: '2000-01-01T00:00:00Z' }])]) {
    const r = run({ prev: PREV_TAG, diff: 'db/x.sql\n', list });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /::warning::.*unknown/i);
    assert.match(r.stdout, /remigrate/);
    assert.doesNotMatch(r.calls, /^gh run view/m);
    assert.match(r.summary, /unknown/i);
  }
});

maybe('a dispatched run that is cancelled (superseded by a later push), fails, times out or is skipped makes the job warn, name the by-hand run, and still exit 0', () => {
  for (const conclusion of ['cancelled', 'failure', 'timed_out', 'skipped', 'startup_failure']) {
    const r = run({ prev: PREV_TAG, diff: 'db/x.sql\n', views: `queued:,completed:${conclusion}` });
    assert.equal(r.status, 0, `${conclusion}: ${r.stderr}`);
    assert.match(r.stdout, new RegExp(`::warning::.*${conclusion}`), conclusion);
    assert.match(r.stdout, /preview-app/, conclusion);
    assert.match(r.stdout, /remigrate/, conclusion);
    assert.match(r.summary, new RegExp(conclusion), conclusion);
  }
  const c = run({ prev: PREV_TAG, diff: 'db/x.sql\n', views: 'completed:cancelled' });
  assert.match(c.stdout, /later push|superseded/i, 'a cancelled run is explained: the next push replaces a pending one');
});

maybe('a run that never completes within the polls warns that the outcome is unknown, and exits 0', () => {
  const r = run({ prev: PREV_TAG, diff: 'db/x.sql\n', views: 'in_progress:' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /::warning::.*unknown/i);
  assert.equal([...r.calls.matchAll(/^gh run view /gm)].length, 3, 'bounded by the number of polls');
});

maybe('a failing run list or run view is retried, then ends as an unknown outcome with a warning and exit 0', () => {
  let r = run({ prev: PREV_TAG, diff: 'db/x.sql\n', listRc: '1' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /::warning::.*unknown/i);
  r = run({ prev: PREV_TAG, diff: 'db/x.sql\n', views: 'error,error,completed:success' });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /::warning::/, 'a transient error is retried');
  r = run({ prev: PREV_TAG, diff: 'db/x.sql\n', views: 'error' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /::warning::.*unknown/i);
});

maybe('ids and conclusions that are not what gh documents never reach a command or a log line: non-digit run ids are ignored, an odd conclusion is not echoed', () => {
  const evil = JSON.stringify([{ databaseId: '1; echo pwned', status: 'queued', conclusion: '', createdAt: '2999-01-01T00:00:00Z' }]);
  let r = run({ prev: PREV_TAG, diff: 'db/x.sql\n', list: evil });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.calls, /^gh run view/m);
  assert.doesNotMatch(r.stdout + r.summary, /pwned/);
  r = run({ prev: PREV_TAG, diff: 'db/x.sql\n', views: 'completed:::error::injected' });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout + r.summary, /injected/);
  assert.match(r.stdout, /::warning::/);
});

// ---- docs: the manual step is now the fallback -----------------------------------------------------------------------------------

test('preview-app.yml says the run is automatic after a release and the by-hand run is only for when it did not happen or failed', () => {
  const y = read('.github/workflows/preview-app.yml');
  const warnStep = y.slice(y.indexOf('- name: Warn when this push changes the migration set'), y.indexOf('# apply only'));
  const waitStep = y.slice(y.indexOf('name: Wait for the api to answer'));
  const input = /remigrate:\n\s+description: ("[^\n]*")/.exec(y)?.[1] ?? '';
  for (const [name, text] of [['the warning', warnStep], ['the wait failure', waitStep], ['the input description', input]]) {
    assert.match(text, /automatic|on its own|dispatches preview-app/i, `${name} says it is automatic`);
    assert.match(text, /only if|only when|unless/i, `${name} says by hand is the fallback`);
    assert.match(text, /remigrate/, name);
    assert.match(text, /T-1583|release\.yml/, `${name} names where it comes from`);
  }
  // a later push can replace the pending automatic run: say so, and never tell the reader there is nothing to do
  for (const [name, text] of [['the warning', warnStep], ['the wait failure', waitStep], ['the input description', input]]) {
    assert.match(text, /supersed|later push/i, `${name} says the automatic run can be superseded`);
    assert.doesNotMatch(text, /nothing to do/i, name);
  }
  assert.match(warnStep, /warns/, 'the release job warns when it sees that');
  // the words the T-1566 tests pin stay
  assert.match(warnStep, /deployed to staging/);
  assert.match(waitStep, /deployed to staging/);
  assert.doesNotMatch(y, /run preview-app by hand with remigrate ticked(?!.{0,80}only)/s, 'no unconditional "by hand" instruction is left');
  // the lever is unchanged: still a boolean, default false
  assert.match(y, /remigrate:\s*\n\s+description:[^\n]*\n\s+type: boolean\s*\n\s+default: false/);
});

test('docs/setup/deploy.md describes the new job: after deploy-staging, actions write only, fail open, and the by-hand run as the fallback', () => {
  const d = read('docs/setup/deploy.md');
  assert.match(d, /T-1583/);
  assert.ok(d.includes('remigrate-preview'), 'the job is named');
  const para = d.slice(d.indexOf('remigrate-preview'));
  assert.match(para, /deploy-staging/);
  assert.match(para, /actions: write/);
  assert.match(para, /contents: read/);
  assert.match(para, /previous_tag|previous tag/);
  assert.match(para, /fails open|fail open|never fails the release/i);
  assert.match(para, /remigrate/);
  assert.match(para, /only (needed )?(if|when) the automatic run/i);
  assert.match(para, /no AWS|never touches AWS|holds no AWS/i);
  const item = para.slice(0, para.indexOf('\n'));
  assert.match(item, /supersed/i, 'the automatic run can be superseded by a later push');
  assert.match(item, /gh run list/);
  assert.match(item, /20 polls of 30 s|20 x 30 s|20 times 30/i, 'the bounded wait is stated');
  assert.match(item, /re-run(ning)? only (the )?`?remigrate-preview`? job/i, 're-running only this job reuses the original previous_tag');
  assert.match(item, /previous_tag/);
  assert.doesNotMatch(item, /nothing to do/i);
});

test('docs/setup/release.md and infra/preview/README.md say the lag is closed by the release, with the by-hand run kept as the fallback', () => {
  const rel = read('docs/setup/release.md');
  const sec = rel.slice(rel.indexOf('## The preview database is not re-migrated on every deploy (T-1566)'), rel.indexOf('## Scan exceptions'));
  assert.match(sec, /T-1583/);
  assert.match(sec, /automatic/i);
  assert.match(sec, /only if the automatic run/i);
  assert.match(sec, /supersed/i);
  assert.doesNotMatch(sec, /nothing to do/i);
  const readme = read('infra/preview/README.md');
  const lag = readme.slice(readme.indexOf('**The one lag.**'), readme.indexOf('**After a manual database drop.**'));
  assert.match(lag, /T-1583/);
  assert.match(lag, /automatic/i);
  assert.match(lag, /only (needed )?(if|when) the automatic run/i);
  assert.match(lag, /remigrate/);
  assert.match(lag, /supersed/i);
  assert.doesNotMatch(readme, /there is nothing to do/i);
  assert.doesNotMatch(lag, /nothing to do/i);
  assert.doesNotMatch(lag, /now nothing does until `db\/` changes\s+again\. Heal it by hand once/, 'the old "heal it by hand" is no longer the first answer');
});

test('release.yml documents the job in its header and the reason for its token', () => {
  const y = releaseYml();
  assert.match(y.slice(0, y.indexOf('\nname: release')), /T-1583/);
  const above = y.slice(0, y.indexOf(`  ${JOB}:`));
  const comment = above.slice(above.lastIndexOf('\n\n') + 2);
  assert.match(comment, /T-1583/);
  assert.match(comment, /actions: write/);
  assert.match(comment, /fail/i);
});

// ---- the card, the index, the log --------------------------------------------------------------------------------------------------

test('card T-1583 exists in the card format, names the Opus reviewer, lists the files it touches, and has an index row and a log row', () => {
  const card = read('specs/tasks/T-1583.md');
  assert.match(card, /^# T-1583 \[SETUP\]/);
  const reqLine = /^REQ:.*$/m.exec(card)?.[0] ?? '';
  assert.ok(reqLine.length > 0);
  assert.doesNotMatch(reqLine, /\bafter\b/i, 'the card graph reads "after" as a dependency');
  assert.match(card, /^Reviewer: `reviewer-money` \(Opus\)/m);
  const files = /^Files:\s*(.*)$/m.exec(card)?.[1] ?? '';
  for (const f of [
    '.github/workflows/release.yml',
    '.github/workflows/deploy.yml',
    '.github/workflows/preview-app.yml',
    'tools/preview-remigrate-after-release.test.mjs',
    'tools/release/release.test.mjs',
    'tools/release/runs-on.test.mjs',
    'docs/setup/self-hosted-runner.md',
    'docs/setup/deploy.md',
    'docs/setup/release.md',
    'infra/preview/README.md',
    'specs/tasks/T-1583.md',
    'specs/tasks/README.md',
    'docs/ops/autopilot-log.md',
  ]) assert.ok(files.includes(f), f);
  assert.match(card, /## Not in this card/);
  assert.match(card, /## Unverified/);
  assert.match(read('specs/tasks/README.md'), /\| \[T-1583\]\(T-1583\.md\) \| SETUP \|/);
  assert.match(read('docs/ops/autopilot-log.md'), /\| T-1583 \|/);
});
