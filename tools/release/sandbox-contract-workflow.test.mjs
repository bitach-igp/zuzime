// Pins .github/workflows/sandbox-contract.yml (T-0690) and docs/setup/sandbox-contracts.md. Run with `node --test tools/release/*.test.mjs`
// (the root `pnpm test` does). The repo has no YAML dependency, so the workflow is read as text and by indentation; it must keep the
// layout asserted here. actionlint is not run in CI: this file is the guard for the properties that matter (never on a pull request,
// scheduled and manual, minimal permissions, every secret documented, every secret a test reads is wired). T-1690: a manual run picks its
// ports and can opt in to the Crowded row-link probe; the schedule never does either. The `if` expressions are EVALUATED below (a tiny
// translation of the few operators the workflow uses), not only compared as text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const workflow = read('.github/workflows/sandbox-contract.yml');
const doc = read('docs/setup/sandbox-contracts.md');
const lines = workflow.split('\n').filter((l) => !l.trimStart().startsWith('#'));
const code = lines.join('\n');
const indentOf = (l) => l.length - l.trimStart().length;

/** Lines nested under a header line at the given indent (blank lines kept out). */
function under(header, indent, from = lines) {
  const start = from.findIndex((l) => l === `${' '.repeat(indent)}${header}`);
  assert.notEqual(start, -1, `missing ${header}`);
  const out = [];
  for (let i = start + 1; i < from.length; i += 1) {
    if (from[i].trim() !== '' && indentOf(from[i]) <= indent) break;
    if (from[i].trim() !== '') out.push(from[i]);
  }
  return out;
}

const triggers = under('on:', 0).filter((l) => indentOf(l) === 2).map((l) => l.trim().replace(/:$/, ''));
const jobNames = under('jobs:', 0).filter((l) => indentOf(l) === 2).map((l) => l.trim().replace(/:$/, ''));
const portJobs = jobNames.filter((j) => j !== 'uncovered');

test('runs on a schedule and by hand, never on a pull request, push or fork-reachable event', () => {
  assert.deepEqual(triggers.sort(), ['schedule', 'workflow_dispatch']);
  assert.match(code, /cron: "\d+ \d+ \* \* \d"/);
  assert.doesNotMatch(code, /pull_request|pull_request_target|workflow_run|^\s+push:/m);
});

test('permissions are explicit: read-only by default, issues: write only on the port jobs', () => {
  assert.deepEqual(under('permissions:', 0), ['  contents: read']);
  for (const job of portJobs) {
    const body = under(`${job}:`, 2);
    assert.deepEqual(under('permissions:', 4, body), ['      contents: read', '      issues: write'], job);
  }
  assert.equal(code.match(/issues: write/g).length, portJobs.length);
  assert.doesNotMatch(code, /(contents|id-token|actions|pull-requests|packages|security-events): write|write-all/);
  assert.deepEqual(under('permissions:', 0).length, 1);
});

const PORTS = ['stripe', 'twilio', 'postmark', 'expo', 'crowded'];

/** The `if:` expression of a job (the text between `${{` and `}}`). */
function jobIf(job) {
  const line = under(`${job}:`, 2).find((l) => /^ {4}if: /.test(l));
  assert.ok(line, `${job} has no if`);
  const m = /^ {4}if: \$\{\{ (.+) \}\}$/.exec(line);
  assert.ok(m, `${job}: if is not a single \${{ }} expression`);
  return m[1];
}

/**
 * Evaluates the GitHub expressions this workflow uses: `!`, `&&`, `||`, `==`, parentheses, string literals, `contains`, `format` and the
 * four context names below. Anything else throws, so a new construct has to be added here on purpose. Like GitHub, a missing input is
 * null, `contains` and `==` ignore case, and `format` renders null as an empty string.
 */
function evaluate(expression, ctx) {
  const names = {
    'github.event.repository.fork': 'ctx.fork',
    'github.event_name': 'ctx.eventName',
    'inputs.ports': 'ctx.ports',
    'inputs.crowded_row_link_probe': 'ctx.probe',
    "steps.gate.outputs.run": 'ctx.gate',
  };
  let js = expression;
  for (const [from, to] of Object.entries(names)) js = js.replaceAll(from, to);
  js = js.replace(/'[^']*'/g, (lit) => JSON.stringify(lit.slice(1, -1))).replaceAll('==', '===');
  const leftover = js.replace(/"[^"]*"/g, '').replace(/ctx\.(fork|eventName|ports|probe|gate)\b|contains|format/g, '');
  assert.match(leftover, /^[\s()!&|=,]*$/, `unsupported construct in: ${expression}`);
  const same = (a, b) => (typeof a === 'string' && typeof b === 'string' ? a.toLowerCase() === b.toLowerCase() : a === b);
  const wrapped = js.replace(/([^\s()!&|=,]+(?:\([^()]*\))?) === ([^\s()!&|=,]+(?:\([^()]*\))?)/g, 'same($1, $2)');
  const contains = (a, b) => String(a ?? '').toLowerCase().includes(String(b ?? '').toLowerCase());
  const format = (f, ...a) => f.replace(/\{(\d)\}/g, (_, i) => String(a[Number(i)] ?? ''));
  return Boolean(new Function('ctx', 'contains', 'format', 'same', `return (${wrapped});`)(ctx, contains, format, same));
}

const dispatch = (ports, extra = {}) => ({ fork: false, eventName: 'workflow_dispatch', ports, probe: false, gate: 'true', ...extra });
const schedule = (extra = {}) => ({ fork: false, eventName: 'schedule', ports: null, probe: null, gate: 'true', ...extra });
const selected = (ctx) => PORTS.filter((p) => evaluate(jobIf(p), ctx));

test('every job refuses a forked repository and has a timeout', () => {
  for (const job of jobNames) {
    const body = under(`${job}:`, 2);
    assert.ok(/^ {4}if: \$\{\{ !github\.event\.repository\.fork( && .+)? \}\}$/.test(body.find((l) => /^ {4}if: /.test(l)) ?? ''), job);
    assert.ok(body.some((l) => /^ {4}timeout-minutes: \d+$/.test(l)), job);
    for (const ctx of [schedule({ fork: true }), dispatch('all', { fork: true }), dispatch(job, { fork: true })]) assert.equal(evaluate(jobIf(job), ctx), false, `${job} must not run in a fork`);
  }
});

// T-1690. Inputs of a manual run: `ports` picks the port jobs, `crowded_row_link_probe` opts in to the owner-run Crowded probe (T-1682).
const dispatchBlock = under('workflow_dispatch:', 2, under('on:', 0));
const scheduleBlock = under('schedule:', 2, under('on:', 0));

test('the schedule has no inputs and no probe; a manual run has exactly the two inputs with their defaults', () => {
  assert.deepEqual(scheduleBlock, ['    - cron: "17 3 * * 1"']);
  assert.equal((code.match(/^\s+inputs:/gm) ?? []).length, 1);
  assert.deepEqual(dispatchBlock.filter((l) => indentOf(l) === 4), ['    inputs:']);
  assert.deepEqual(dispatchBlock.filter((l) => indentOf(l) === 6).map((l) => l.trim()), ['ports:', 'crowded_row_link_probe:']);
  const ports = under('ports:', 6, dispatchBlock).map((l) => l.trim());
  const probe = under('crowded_row_link_probe:', 6, dispatchBlock).map((l) => l.trim());
  assert.ok(ports.includes('type: string') && ports.includes('default: all') && ports.includes('required: false'), ports.join('|'));
  assert.ok(probe.includes('type: boolean') && probe.includes('default: false') && probe.includes('required: false'), probe.join('|'));
  assert.ok(ports.some((l) => l.startsWith('description: ')) && probe.some((l) => l.startsWith('description: ')));
});

test('every port job runs on the schedule and on "all", and a manual list selects whole port names only', () => {
  for (const ctx of [schedule(), dispatch('all'), dispatch('ALL'), dispatch(PORTS.join(','))]) assert.deepEqual(selected(ctx), PORTS, JSON.stringify(ctx));
  for (const p of PORTS) assert.deepEqual(selected(dispatch(p)), [p], p);
  assert.deepEqual(selected(dispatch('crowded,expo')), ['expo', 'crowded']);
  assert.deepEqual(selected(dispatch('expo,crowded')), ['expo', 'crowded']);
  for (const none of ['crowdedx', 'xcrowded', 'crowd', 'allcrowded', 'all,', 'crowded.expo', 'crowded expo', '', 'none']) {
    assert.deepEqual(selected(dispatch(none)), [], `ports=${none}`);
  }
  assert.deepEqual(selected(dispatch('crowdedx,expo')), ['expo']);
  // The schedule never reads an input: stray inputs on a scheduled event change nothing.
  assert.deepEqual(selected(schedule({ ports: 'crowded' })), PORTS);
  // The text pins the filter too, so a rewrite cannot keep the semantics above and drop the guard unnoticed.
  for (const p of PORTS) {
    assert.equal(jobIf(p), `!github.event.repository.fork && (github.event_name == 'schedule' || inputs.ports == 'all' || contains(format(',{0},', inputs.ports), ',${p},'))`, p);
  }
});

test('the evaluator itself: it rejects a construct it does not know and tells a true filter from a false one', () => {
  assert.throws(() => evaluate("startsWith(inputs.ports, 'a')", dispatch('a')));
  assert.equal(evaluate("inputs.ports == 'all'", dispatch('all')), true);
  assert.equal(evaluate("inputs.ports == 'all'", dispatch('crowded')), false);
  assert.equal(evaluate("contains(format(',{0},', inputs.ports), ',crowded,')", dispatch('crowded,expo')), true);
  assert.equal(evaluate("contains(format(',{0},', inputs.ports), ',crowded,')", dispatch('crowdedx')), false);
});

test('the uncovered notice runs on the schedule and on "all", not when a manual run picked ports', () => {
  assert.equal(jobIf('uncovered'), "!github.event.repository.fork && (github.event_name == 'schedule' || inputs.ports == 'all')");
  assert.equal(evaluate(jobIf('uncovered'), schedule()), true);
  assert.equal(evaluate(jobIf('uncovered'), dispatch('all')), true);
  assert.equal(evaluate(jobIf('uncovered'), dispatch('crowded')), false);
  assert.equal(evaluate(jobIf('uncovered'), dispatch('all', { fork: true })), false);
});

/** The steps of a job: each is the text of one `- ` item at indent 6, header line included. */
const stepsOf = (job) => under(`${job}:`, 2).join('\n').split(/\n {6}- /).slice(1).map((s) => s.replace(/^- /, ''));
const crowdedSteps = stepsOf('crowded');
const probeStep = crowdedSteps.find((s) => /Crowded row link/.test(s));
const suiteStep = crowdedSteps.find((s) => /Run the crowded sandbox suite/.test(s));

test('the Crowded probe is its own step: workflow_dispatch AND the input, the flag in that step only, the exact command', () => {
  assert.ok(probeStep, 'no probe step');
  assert.equal((code.match(/CROWDED_SANDBOX_ROW_LINK/g) ?? []).length, 1);
  assert.match(probeStep, /^\s*(?:- )?if: steps\.gate\.outputs\.run == 'true' && github\.event_name == 'workflow_dispatch' && inputs\.crowded_row_link_probe$/m);
  assert.match(probeStep, /^ {8}env:\n {10}CROWDED_SANDBOX_ROW_LINK: "1"(\n|$)/m);
  assert.equal(probeStep.match(/CROWDED_SANDBOX_ROW_LINK: "1"/g).length, 1);
  assert.match(probeStep, /^ {8}run: pnpm --filter @zuz\/adapters exec vitest run src\/sandbox\.contract\.test\.ts -t "Crowded row link sandbox" --reporter=verbose$/m);
  // Not job-level: the job env block has no flag, and neither has any other job.
  const jobEnv = under('env:', 4, under('crowded:', 2)).join('\n');
  assert.doesNotMatch(jobEnv, /ROW_LINK/);
  // Evaluated: the step runs only on a manual run that asked for it (and only past the secrets gate).
  const stepIf = /if: (.+)$/m.exec(probeStep)[1];
  assert.equal(evaluate(stepIf, dispatch('crowded', { probe: true })), true);
  assert.equal(evaluate(stepIf, dispatch('crowded', { probe: false })), false);
  assert.equal(evaluate(stepIf, schedule({ probe: true })), false);
  assert.equal(evaluate(stepIf, schedule()), false);
  assert.equal(evaluate(stepIf, dispatch('crowded', { probe: true, gate: 'false' })), false);
  // A failed probe fails the job like the other steps (no continue-on-error anywhere) and the failure issue step follows it.
  assert.doesNotMatch(code, /continue-on-error/);
  assert.ok(crowdedSteps.indexOf(probeStep) < crowdedSteps.findIndex((s) => /^if: failure\(\)|^\s*if: failure\(\)/m.test(s)));
});

test('the crowded job outlives the probe: the job limit is above the probe test and the probe step has its own limit, so a stuck probe fails (and files the issue) instead of being cancelled', () => {
  const testSource = read('packages/adapters/src/sandbox.contract.test.ts');
  const testSeconds = Number(/}, (\d[\d_]*)\);\n\}\);\n?$/m.exec(testSource.slice(testSource.indexOf("'Crowded row link sandbox'")))?.[1].replaceAll('_', '')) / 1000;
  assert.equal(testSeconds, 600, 'the probe test timeout changed: re-check the step limit');
  const jobLimit = Number(/^ {4}timeout-minutes: (\d+)$/m.exec(under('crowded:', 2).join('\n'))[1]);
  const stepLimit = Number(/^ {8}timeout-minutes: (\d+)$/m.exec(probeStep)?.[1]);
  assert.ok(stepLimit * 60 > testSeconds, `step limit ${stepLimit} min must exceed the ${testSeconds} s test`);
  assert.ok(jobLimit > stepLimit + 10, `job limit ${jobLimit} min must leave room for install and the suite before the probe`);
  for (const job of portJobs.filter((j) => j !== 'crowded')) assert.equal(under(`${job}:`, 2).includes('    timeout-minutes: 15'), true, `${job} keeps its limit`);
  assert.equal(under('uncovered:', 2).includes('    timeout-minutes: 5'), true);
});

test('the probe fails loudly, naming the secret only, when the chapter secret is empty; it does not run the probe then', () => {
  const check = crowdedSteps.find((s) => /Check the chapter secret/.test(s));
  assert.ok(check, 'no chapter check step');
  assert.ok(crowdedSteps.indexOf(check) === crowdedSteps.indexOf(probeStep) - 1, 'the check runs right before the probe');
  assert.equal(/if: (.+)$/m.exec(check)[1], /if: (.+)$/m.exec(probeStep)[1], 'same condition as the probe');
  assert.match(check, /if test -z "\$CROWDED_SANDBOX_CHAPTER_ID"; then/);
  assert.match(check, /::error title=[^\n]*CROWDED_SANDBOX_CHAPTER_ID/);
  assert.match(check, /exit 1/);
  assert.doesNotMatch(check, /ROW_LINK|echo "?\$CROWDED_SANDBOX_CHAPTER_ID|\$\{\{/);
  assert.match(under('env:', 4, under('crowded:', 2)).join('\n'), /CROWDED_SANDBOX_CHAPTER_ID: \$\{\{ secrets\.CROWDED_SANDBOX_CHAPTER_ID \}\}/);
});

test('the probe block comment says a manual dispatch sets the flag in one step, and that the owner can still run it on a PC', () => {
  const comment = read('packages/adapters/src/sandbox.contract.test.ts').split('const rowLinkOn')[0].split('\n').slice(-12).join(' ');
  assert.match(comment, /crowded_row_link_probe/);
  assert.match(comment, /that one step/);
  assert.match(comment, /owner can still run it on a PC/);
  assert.doesNotMatch(comment, /does not set it|an agent session never runs it/);
});

test('the existing Crowded suite step cannot run the probe, and the probe pattern selects only the probe block', () => {
  assert.ok(suiteStep);
  assert.doesNotMatch(suiteStep, /ROW_LINK|row link|inputs\./i);
  assert.doesNotMatch(suiteStep, /^ {8}env:/m);
  // `-t Crowded` also matches the probe block's NAME; what keeps it from running there is the flag the block itself requires, which no
  // step but the probe step sets. Pin that: the block is skipped unless the flag is '1', and the flag appears in no other step.
  assert.match(suiteStep, /-t Crowded\s*$/m);
  const block = read('packages/adapters/src/sandbox.contract.test.ts');
  assert.match(block, /const rowLinkOn = process\.env\.CROWDED_SANDBOX_ROW_LINK === '1';/);
  assert.match(block, /describe\.skipIf\(!\(enabled && crowded\.token && crowded\.chapterId && rowLinkOn\)\)\('Crowded row link sandbox'/);
  for (const s of crowdedSteps) if (s !== probeStep) assert.doesNotMatch(s, /ROW_LINK/);
  // The probe's -t pattern is a regular expression: it matches the probe block's name and no other describe in the two suites.
  const names = [...[block, read('packages/adapters/src/crowded/sandbox.test.ts')].join('\n').matchAll(/describe(?:\.skipIf\([^\n]*?\))?\('([^']+)'/g)].map((m) => m[1]);
  assert.ok(names.includes('Crowded row link sandbox') && names.length >= 6, names.join('|'));
  const pattern = new RegExp(/-t "([^"]+)"/.exec(probeStep)[1]);
  assert.deepEqual(names.filter((n) => pattern.test(n)), ['Crowded row link sandbox']);
});

/** The text of every `run:` block of the workflow (inline value or the indented block under it). */
function runBlocks(text) {
  const all = text.split('\n');
  const out = [];
  for (let i = 0; i < all.length; i += 1) {
    const m = /^(\s*)(?:- )?run:(.*)$/.exec(all[i]);
    if (!m) continue;
    const key = m[1].length + (all[i].trimStart().startsWith('- ') ? 2 : 0);
    let body = m[2];
    for (let j = i + 1; j < all.length && (all[j].trim() === '' || indentOf(all[j]) > key); j += 1) body += `\n${all[j]}`;
    out.push(body);
  }
  return out;
}

test('no expression injection: inputs appear only in `if:` conditions, never in a run script, and no run script holds an expression at all', () => {
  const blocks = runBlocks(code);
  assert.ok(blocks.length >= 20, `found ${blocks.length} run blocks`);
  for (const b of blocks) assert.doesNotMatch(b, /\binputs\.|github\.event\.inputs|\$\{\{/, b.slice(0, 80));
  const uses = code.split('\n').filter((l) => /\binputs\.|github\.event\.inputs/.test(l));
  assert.ok(uses.length >= PORTS.length + 2);
  for (const l of uses) assert.match(l, /^\s*(?:- )?if: /, l);
  assert.doesNotMatch(code, /github\.event\.inputs/);
  // The helper sees an injection when there is one.
  assert.equal(runBlocks('  - run: echo ${{ inputs.ports }}').length, 1);
  assert.match(runBlocks('      - run: |\n          echo ${{ inputs.ports }}\n      - name: x')[0], /inputs\.ports/);
});

test('the doc names the inputs, the exact command and the sandbox-only caps, and says what is printed and that the token is not', () => {
  const raw = doc.split(/^## /m).find((s) => s.startsWith('Running one port, or the Crowded probe, on demand'));
  assert.ok(raw, 'section missing');
  const section = raw.replace(/\s+/g, ' '); // the doc wraps its lines
  assert.ok(section.includes('gh workflow run sandbox-contract.yml -f ports=crowded -f crowded_row_link_probe=true'));
  for (const w of ['`ports`', '`crowded_row_link_probe`', '`all`', 'one 1-cent', 'at most two 1-dollar', 'sandbox', 'public', 'names, booleans and counts', 'token']) assert.ok(section.includes(w), w);
  assert.match(section, /token is never printed/);
  assert.match(section, /schedule[^.]*every port/i);
});

test('actions are pinned the way ci.yml pins them and nothing is fetched from elsewhere', () => {
  const ci = read('.github/workflows/ci.yml');
  const used = [...code.matchAll(/uses: (\S+)/g)].map((m) => m[1]);
  assert.ok(used.length > 0);
  for (const u of used) {
    assert.match(u, /^[\w-]+\/[\w-]+@v\d+$/, u);
    assert.ok(ci.includes(`uses: ${u}`), `ci.yml does not use ${u}`);
  }
  assert.doesNotMatch(code, /curl |wget /);
});

test('a port without its secrets skips with a notice and a failure files an issue titled by the port, deduped by title', () => {
  for (const job of portJobs) {
    const body = under(`${job}:`, 2).join('\n');
    assert.match(body, /::notice title=/, job);
    assert.match(body, /run=false/, job);
    assert.match(body, /- if: failure\(\)/, job);
    assert.match(body, /title="Sandbox contract failing: \$PORT"/, job);
    assert.match(body, new RegExp(`PORT: ${job}\\b`), job);
    assert.match(body, /gh issue list .*--state open/, job);
    assert.match(body, /gh issue comment/, job);
    assert.match(body, /gh issue create/, job);
    assert.match(body, /SANDBOX_CONTRACTS: "1"/, job);
    // Every step after the gate is conditional on it, apart from the failure report.
    const steps = body.split(/\n {6}- /).slice(2);
    for (const s of steps) assert.ok(/^if: (steps\.gate\.outputs\.run == 'true'|failure\(\))/.test(s), `${job}: ${s.slice(0, 50)}`);
  }
});

const secretNames = [...new Set([...code.matchAll(/secrets\.([A-Z0-9_]+)/g)].map((m) => m[1]))].filter((n) => n !== 'GITHUB_TOKEN');

test('every secret the workflow references is listed in docs/setup/sandbox-contracts.md', () => {
  assert.ok(secretNames.length >= 10);
  for (const n of secretNames) assert.ok(doc.includes(`\`${n}\``), `${n} missing from the doc`);
  assert.doesNotMatch(code, /secrets\.(?!GITHUB_TOKEN\b)[A-Z0-9_]*(LIVE|PROD)/);
});

test('every environment variable the sandbox tests read is wired from a secret of the same name, and no other secret is', () => {
  const tests = [read('packages/adapters/src/sandbox.contract.test.ts'), read('packages/adapters/src/crowded/sandbox.test.ts')].join('\n');
  const read_ = new Set([...tests.matchAll(/env\('([A-Z0-9_]+)'\)/g), ...tests.matchAll(/process\.env\['([A-Z0-9_]+)'\]/g)].map((m) => m[1]));
  read_.delete('SANDBOX_CONTRACTS');
  assert.deepEqual([...read_].sort(), [...secretNames].sort());
  for (const n of secretNames) assert.match(code, new RegExp(`^\\s+${n}: \\$\\{\\{ secrets\\.${n} \\}\\}$`, 'm'));
});

test('the doc names every port job and has no value that looks like a key', () => {
  for (const job of portJobs) assert.ok(doc.includes(`\`${job}\``), job);
  assert.doesNotMatch(workflow + doc, /(sk|rk|pk)_(test|live)_[A-Za-z0-9]{8,}|whsec_[A-Za-z0-9]{8,}|AC[0-9a-f]{32}/);
});

// T-1171. The two AWS sandbox blocks (T-1152) read their names through `awsEnv('...')`, not `env('...')`, because the workflow has no AWS role
// to assume yet, so those names are not workflow secrets. That route is invisible to the env()/secret equality above, so it is pinned here
// by an explicit list: each name must be read via awsEnv, be on the list, and be absent from the workflow's secrets. Wiring AWS into the
// workflow makes the last check fail until the name leaves this list (and the test switches back to `env`); nothing can hide behind awsEnv
// unnoticed, and a name on the list cannot also be read via `env`.
const AWS_UNWIRED = ['SANDBOX_SES_REGION', 'SANDBOX_SES_FROM', 'SANDBOX_SES_TO', 'SANDBOX_EUM_REGION', 'SANDBOX_EUM_ORIGINATION_IDENTITY', 'SANDBOX_EUM_TO'];
const SECRET_LOOKING = /TOKEN|SECRET|KEY|PASSWORD/;

/** Problems with how a test source reads names through awsEnv and env, given the workflow's secrets and the allowlist. */
function awsAllowlistProblems(source, secrets, allow = AWS_UNWIRED) {
  const problems = [];
  const viaAws = new Set([...source.matchAll(/awsEnv\('([A-Z0-9_]+)'\)/g)].map((m) => m[1]));
  const viaEnv = new Set([...source.matchAll(/(?<![\w.])env\('([A-Z0-9_]+)'\)/g)].map((m) => m[1]));
  for (const n of viaAws) {
    if (!allow.includes(n)) problems.push(`${n} is read via awsEnv but is not in AWS_UNWIRED`);
    if (secrets.includes(n)) problems.push(`${n} is a workflow secret now: remove it from AWS_UNWIRED and read it with env`);
    if (SECRET_LOOKING.test(n)) problems.push(`${n} looks like a secret and must not hide behind awsEnv`);
  }
  for (const n of viaEnv) if (allow.includes(n)) problems.push(`${n} is read via env but is listed in AWS_UNWIRED`);
  for (const n of allow) if (!viaAws.has(n)) problems.push(`${n} is in AWS_UNWIRED but no test reads it via awsEnv`);
  return problems;
}

const sandboxSource = [read('packages/adapters/src/sandbox.contract.test.ts'), read('packages/adapters/src/crowded/sandbox.test.ts')].join('\n');

test('names read through awsEnv are exactly the unwired AWS allowlist and none is a workflow secret', () => {
  assert.deepEqual(awsAllowlistProblems(sandboxSource, secretNames), []);
  assert.equal(new Set(AWS_UNWIRED).size, AWS_UNWIRED.length);
});

test('the awsEnv guard fails on a new name, a wired name, an env() read of a listed name, a secret-looking name or a stale entry', () => {
  const problems = (src, secrets = secretNames) => awsAllowlistProblems(src, secrets).join('\n');
  assert.match(problems(`${sandboxSource}\nawsEnv('SANDBOX_NEW_REGION')`), /SANDBOX_NEW_REGION is read via awsEnv but is not in AWS_UNWIRED/);
  assert.match(problems(sandboxSource, [...secretNames, 'SANDBOX_SES_TO']), /SANDBOX_SES_TO is a workflow secret now/);
  assert.match(problems(`${sandboxSource}\nenv('SANDBOX_EUM_TO')`), /SANDBOX_EUM_TO is read via env but is listed/);
  assert.match(problems(`${sandboxSource}\nawsEnv('SANDBOX_SES_SECRET_KEY')`), /SANDBOX_SES_SECRET_KEY looks like a secret/);
  assert.match(problems(sandboxSource.replaceAll("awsEnv('SANDBOX_SES_TO')", 'undefined')), /SANDBOX_SES_TO is in AWS_UNWIRED but no test reads it/);
});

// T-1729. The per-diem move check moves money between two per-diem accounts: a person runs it on their own PC. No workflow sets its opt-in, and
// this workflow runs no apps/api test at all, so neither the schedule nor a manual dispatch can reach it.
test('no workflow can run the per-diem move check: its opt-in is in no workflow file and this workflow runs the adapter suites only', () => {
  const dir = path.join(root, '.github/workflows');
  for (const f of fs.readdirSync(dir)) assert.doesNotMatch(fs.readFileSync(path.join(dir, f), 'utf8'), /CROWDED_SANDBOX_PERDIEM|per-diem-move\.sandbox/, f);
  for (const b of runBlocks(code)) {
    if (/vitest/.test(b)) assert.match(b, /pnpm --filter @zuz\/adapters exec vitest run/, b);
    assert.doesNotMatch(b, /@zuz\/api|apps\/api|pnpm test/, b);
  }
  const check = read('apps/api/src/wallet/per-diem-move.sandbox.test.ts');
  assert.match(check, /const on = process\.env\.CROWDED_SANDBOX_PERDIEM_MOVE === '1';/);
  assert.match(check, /describe\.skipIf\(!on\)\('Crowded per-diem move sandbox'/);
  assert.equal(check.match(/\bdescribe\b[.(]/g).length, 1);
  assert.match(read('apps/api/src/wallet/test-per-diem-move-check.ts'), /if \(env\['CROWDED_SANDBOX_PERDIEM_MOVE'\] !== '1'\) return undefined;/);
});
