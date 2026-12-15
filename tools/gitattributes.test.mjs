// T-1582: the root .gitattributes carries the union merge for the autopilot log, and nothing else that sets a
// merge driver. The log is append-only (one line per card), so two branches that each append a row at the end
// would conflict on a plain `git merge`; with `merge=union` git keeps both rows. Until now the attribute lived
// only in one machine's uncommitted .git/info/attributes (T-1567 found the markers a merge elsewhere left).
// Limit, stated on purpose: this changes what a local `git merge` (and a tool that shells out to git) does
// with the log. GitHub's merge button and squash do not honour merge drivers from .gitattributes, so the
// attribute does not make those merges safer; tools/conflict-markers.test.mjs is the guard that still applies.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const ATTR_FILE = `${ROOT}/.gitattributes`;
const LINE = 'docs/ops/autopilot-log.md merge=union';
const LOG = 'docs/ops/autopilot-log.md';

const attrLines = () =>
  readFileSync(ATTR_FILE, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('#'));

test('.gitattributes holds the exact union line for the autopilot log', () => {
  assert.ok(existsSync(ATTR_FILE), '.gitattributes is missing at the repo root');
  assert.ok(attrLines().includes(LINE), `expected the line: ${LINE}`);
});

test('no other line of .gitattributes sets a merge driver', () => {
  const others = attrLines().filter((l) => l !== LINE && /(^|\s)-?merge(=|\s|$)/.test(l));
  assert.deepEqual(others, [], 'only the log may carry a merge attribute (the task index is handled elsewhere)');
});

const git = (cwd, ...args) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  });

/** A temp repo with the log on main plus two branches that each append a different last line; merges one into the other. */
const mergeTwoAppends = (withAttributes) => {
  const dir = mkdtempSync(join(tmpdir(), 'gitattr-'));
  try {
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'user.name', 'Test');
    git(dir, 'config', 'user.email', 'test@example.invalid');
    git(dir, 'config', 'commit.gpgsign', 'false');
    mkdirSync(join(dir, 'docs/ops'), { recursive: true });
    if (withAttributes) {
      copyFileSync(ATTR_FILE, join(dir, '.gitattributes'));
      git(dir, 'add', '.gitattributes');
    }
    writeFileSync(join(dir, LOG), '| 2026-12-15 | T-0001 | base row |\n');
    git(dir, 'add', LOG);
    git(dir, 'commit', '-q', '-m', 'base');
    for (const [branch, row] of [
      ['a', '| 2026-12-15 | T-0002 | row from branch a |'],
      ['b', '| 2026-12-15 | T-0003 | row from branch b |'],
    ]) {
      git(dir, 'checkout', '-q', '-b', branch, 'main');
      writeFileSync(join(dir, LOG), `${readFileSync(join(dir, LOG), 'utf8')}${row}\n`);
      git(dir, 'commit', '-q', '-am', `append ${branch}`);
    }
    git(dir, 'checkout', '-q', 'a');
    let conflicted = false;
    try {
      git(dir, 'merge', '--no-edit', 'b');
    } catch {
      conflicted = true;
    }
    return { conflicted, text: readFileSync(join(dir, LOG), 'utf8') };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

test('with the committed attribute, two branches that each append a row merge clean and keep both', () => {
  assert.ok(existsSync(ATTR_FILE), '.gitattributes is missing at the repo root');
  const { conflicted, text } = mergeTwoAppends(true);
  assert.equal(conflicted, false, `merge conflicted:\n${text}`);
  assert.ok(text.includes('row from branch a') && text.includes('row from branch b'), `a row was lost:\n${text}`);
  assert.ok(text.includes('base row'));
  assert.ok(!/^(<{7}|={7}|>{7})/m.test(text), 'conflict markers in the merged log');
});

test('control: without the attribute the same two appends conflict (the test above is not vacuous)', () => {
  const { conflicted, text } = mergeTwoAppends(false);
  assert.equal(conflicted, true, `expected a conflict:\n${text}`);
  assert.ok(/^<{7} /m.test(text), 'expected conflict markers in the control');
});
