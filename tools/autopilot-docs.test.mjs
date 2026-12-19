// T-0098: the autopilot docs and agent files say one consistent thing. Node only, reads files:
// `node --test tools/autopilot-docs.test.mjs`.
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const read = (p) => readFileSync(ROOT + p, 'utf8');
const skill = () => read('.claude/skills/club-autopilot/SKILL.md');
const DOCS = ['.claude/skills/club-autopilot/SKILL.md', 'AGENTS.md', 'CLAUDE.md', 'handoff/README.md', 'docs/setup/repo-split.md'];
const agentFiles = () => readdirSync(ROOT + '.claude/agents').filter((f) => f.endsWith('.md'));
const flat = (t) => t.replace(/\s+/g, ' ');

test('no live instruction waits for the desktop checker to merge, or sends a migration, race or Docker build to the desktop', () => {
  for (const f of DOCS) {
    const t = read(f);
    assert.doesNotMatch(t, /ready-to-merge/, `${f} still mentions the ready-to-merge label`);
    assert.doesNotMatch(flat(t), /checker[^.]{0,80}(?<!not )(?<!never )\bmerges\b/i, `${f} still has the desktop checker merging`);
    assert.doesNotMatch(flat(t), /wait for the checker/i, `${f} still waits for the checker`);
    for (const line of t.split('\n').filter((l) => /handoff\/desktop/.test(l))) {
      assert.doesNotMatch(line, /migration|Postgres|\brace\b|Docker build|docker \|/i, `${f}: a handoff/desktop line still covers CI work: ${line.trim()}`);
    }
  }
  assert.doesNotMatch(read('CLAUDE.md'), /apply happens on the desktop/i);
  assert.doesNotMatch(read('AGENTS.md'), /\(Docker, /, 'AGENTS.md still lists Docker as a desktop step');
  assert.match(read('CLAUDE.md'), /`postgres` (CI )?job/, 'CLAUDE.md says the postgres CI job proves the migration apply');
});

test('nothing calls autopilot/review a required check or status', () => {
  for (const f of [...DOCS, ...agentFiles().map((a) => `.claude/agents/${a}`)]) {
    assert.doesNotMatch(flat(read(f)), /required[^.]{0,40}autopilot\/review|autopilot\/review[^.]{0,40}\brequired\b(?! ?\bby\b)/i, `${f} calls autopilot/review required`);
  }
  assert.match(flat(skill()), /not enforced|does not enforce|GitHub does not enforce/i);
});

test('the skill names the status, the card graph, the log directory, the identity variables and the agents', () => {
  const s = skill();
  for (const needle of ['autopilot/review', 'tools/cards/graph.mjs', 'docs/ops/autopilot-log/', 'AUTOPILOT_GIT_NAME', 'AUTOPILOT_GIT_EMAIL', '`coder`', '`triage`', 'lanes --max 3', 'main-audit']) {
    assert.ok(s.includes(needle), `the skill does not name ${needle}`);
  }
  assert.doesNotMatch(s, /user\.name="Zvi|spl13@/, 'the skill still commits as the owner');
});

test('the skill names the GitHub App as the only identity, the key variables and the transition rule', () => {
  const s = flat(skill());
  assert.match(s, /GitHub App `zuz-autopilot`/);
  assert.match(s, /only identity/i);
  assert.ok(s.includes('zuz-autopilot[bot]'));
  for (const v of ['AUTOPILOT_APP_KEY_B64', 'AUTOPILOT_APP_ID', 'PASTE_BASE64_OF_PEM_HERE']) assert.ok(s.includes(v), `the skill does not name ${v}`);
  assert.match(s, /record, not an independent control/);
  assert.match(s, /installation token/);
  assert.match(s, /<app-user-id>\+zuz-autopilot\[bot\]@users\.noreply\.github\.com/);
  assert.match(s, /the only transition state is the exact placeholder `PASTE_BASE64_OF_PEM_HERE`/);
  assert.match(s, /An unset variable, or any other value that cannot decode and mint an installation token, stops the session \(no fallback attribution\)/);
  assert.match(s, /gate accepts it from that identity/);
  assert.match(s, /after the transition only `zuz-autopilot\[bot\]` counts/i);
  assert.match(s, /`GH_TOKEN` in the process environment only: never written to a file, never echoed/);
  assert.match(s, /says so in the PR body/i);
});

test('the skill states what GitHub does not stop, where the job list comes from, and the added revert triggers', () => {
  const s = flat(skill());
  assert.match(s, /never pushes to `main` directly and merges only when the gate below holds/);
  assert.doesNotMatch(s, /does not stop|no branch protection/i, 'the skill states a missing control');
  assert.match(s, /job list comes from the base branch's `ci\.yml`/);
  assert.match(s, /red staging smoke/i);
  assert.match(s, /open `main-audit` issue[^.]*when that audit exists/i);
  assert.match(s, /never approves the AWS pipeline's manual approval/);
  assert.match(s, /no AWS credentials/i);
  assert.match(s, /serial merges: one PR at a time/i);
  assert.doesNotMatch(s, /code one card at a time|One card at a time\. Autopilot/);
});

test('the skill and CLAUDE.md point at the per-card log directory, not the shared file', () => {
  for (const f of ['.claude/skills/club-autopilot/SKILL.md', 'CLAUDE.md', 'AGENTS.md']) {
    const t = flat(read(f));
    assert.doesNotMatch(t, /append(ed)?( one line)?[^.]{0,60}autopilot-log\.md/i, `${f} still appends to the shared log`);
    assert.doesNotMatch(t, /fourth (permitted )?(shared|exception)/i, `${f} still counts the log as a shared file`);
  }
  assert.ok(existsSync(ROOT + 'docs/ops/autopilot-log/README.md'), 'docs/ops/autopilot-log/README.md is missing');
  assert.ok(existsSync(ROOT + 'docs/ops/autopilot-log/T-0098.md'), 'docs/ops/autopilot-log/T-0098.md is missing');
  assert.match(read('docs/ops/autopilot-log.md').split('\n').slice(0, 6).join('\n'), /frozen[^\n]*docs\/ops\/autopilot-log\//i, 'the old log has no pointer line at the top');
});

test('each agent file has a model line; the reviewer description, coder and triage are as the card says', () => {
  const files = agentFiles();
  for (const want of ['coder.md', 'triage.md', 'reviewer.md', 'reviewer-money.md']) assert.ok(files.includes(want), `${want} is missing`);
  const fm = (f) => read(`.claude/agents/${f}`).match(/^---\n([\s\S]*?)\n---/)?.[1] ?? '';
  for (const f of files) assert.match(fm(f), /^model: \w+$/m, `${f} has no model: line`);
  assert.match(fm('reviewer.md'), /^description: .*neither move money, touch auth nor change infra/m);
  assert.match(fm('reviewer-money.md'), /^model: opus$/m);
  assert.match(fm('coder.md'), /^model: sonnet$/m);
  assert.match(fm('coder.md'), /^tools: Read, Edit, Write, Bash, Grep, Glob$/m);
  assert.match(fm('triage.md'), /^model: opus$/m);
  assert.match(fm('triage.md'), /^tools: Read, Grep, Glob$/m);
  assert.match(flat(read('.claude/agents/triage.md')), /the card, the diff and both review reports/i);
});

// T-1709: the command a person types to start the loop does not send a session to the frozen log.
test('the /autopilot command reads the per-card log directory, not the frozen log', () => {
  const cmd = read('.claude/commands/autopilot.md');
  assert.match(cmd, /docs\/ops\/autopilot-log\//);
  assert.doesNotMatch(cmd.replace(/the older `docs\/ops\/autopilot-log\.md` is frozen/, ''), /docs\/ops\/autopilot-log\.md/);
});
