// T-1687: docs/ops/staging-acceptance.md is the empty, ordered record for T-0060 (staging acceptance). A person with AWS
// access fills it in; this test keeps it a fill-in: every step names the doc section to follow (the file and the heading
// exist), has its Result line at `NOT RUN` and an empty Date/By line, a stop condition, and the file leaks nothing.
// Node only: `node --test tools/staging-acceptance-doc.test.mjs`. It reads files and nothing else.
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const DOC = 'docs/ops/staging-acceptance.md';
const read = (p) => readFileSync(ROOT + p, 'utf8');
const doc = () => {
  assert.ok(existsSync(ROOT + DOC), `${DOC} is missing`);
  return read(DOC);
};

// The sections that open the record, in this order (more may follow; these come first).
const OPENING = [
  'What this is',
  'Who runs it, and where',
  'Production is out of scope',
  'Nothing is recorded yet',
  'What "from nothing" requires',
  'How to record a step',
];

const h2 = (text) => [...text.matchAll(/^## (.+?)\s*$/gm)].map((m) => m[1]);

// Every step: its heading, and its body up to the next heading of level 2 or 3.
function steps(text) {
  const out = [];
  const parts = text.split(/^(?=##? |### )/m);
  for (const part of parts) {
    const m = /^### Step (\d+)\. (.+)$/m.exec(part.split('\n')[0] ?? '');
    if (m) out.push({ n: Number(m[1]), title: m[2].trim(), body: part });
  }
  return out;
}

const plain = (s) => s.replace(/`/g, '').replace(/\s+/g, ' ').trim();
const headingsOf = (file) =>
  read(file)
    .split('\n')
    .filter((l) => /^#{1,6} /.test(l))
    .map((l) => plain(l.replace(/^#+\s+/, '')));

// The `- **Follow:**` lines of a step: the file each link names (resolved from docs/ops) and the quoted headings after it.
function follows(step) {
  const refs = [];
  for (const line of step.body.split('\n').filter((l) => l.startsWith('- **Follow:**'))) {
    const link = /\[[^\]]+\]\(([^)]+)\)/.exec(line);
    if (!link) {
      refs.push({ line, file: undefined, headings: [] });
      continue;
    }
    const file = resolve(ROOT, dirname(DOC), link[1]).slice(ROOT.length).replaceAll('\\', '/');
    const headings = [...line.slice(link.index + link[0].length).matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    refs.push({ line, file, headings });
  }
  return refs;
}

// The `- **Label:**` bullets of a step, each with its indented continuation lines (a nested list under it).
function bullet(step, label) {
  const lines = step.body.split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (!lines[i].startsWith(`- **${label}:**`)) continue;
    let text = lines[i];
    while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1])) text += ` ${lines[(i += 1)].trim()}`;
    out.push(text);
  }
  return out;
}

test('TST-STG-001 the record opens with what it is, who runs it, that production is out, and that nothing is recorded', () => {
  const text = doc();
  assert.match(text.split('\n')[0], /^# Staging acceptance record/);
  const got = h2(text);
  const at = OPENING.map((h) => got.indexOf(h));
  assert.ok(at.every((i) => i >= 0), `missing sections: ${OPENING.filter((_, i) => at[i] < 0).join(', ')}`);
  assert.deepEqual([...at].sort((a, b) => a - b), at, 'the opening sections are out of order');
  const who = text.slice(text.indexOf('## Who runs it, and where'), text.indexOf('## Production is out of scope'));
  assert.match(who, /AWS administrator/i);
  assert.match(who, /CloudShell/);
  const nothing = text.slice(text.indexOf('## Nothing is recorded yet'), text.indexOf('## What "from nothing" requires'));
  assert.match(nothing, /no result, date or pass/i);
  const fromNothing = text.slice(text.indexOf('## What "from nothing" requires'), text.indexOf('## How to record a step'));
  assert.match(fromNothing, /tear/i);
  assert.match(fromNothing, /owner/i);
  assert.match(fromNothing, /never[^.]*agent|agent[^.]*never/i);
});

test('TST-STG-002 the steps are numbered from 1 without a gap and carry every field', () => {
  const list = steps(doc());
  assert.ok(list.length >= 12, `expected at least the twelve ordered steps, got ${list.length}`);
  assert.deepEqual(list.map((s) => s.n), list.map((_, i) => i + 1));
  for (const s of list) {
    for (const label of ['Follow', 'Where', 'Run or check', 'Expected', 'Stop when', 'Evidence']) {
      assert.ok(bullet(s, label).length >= 1, `step ${s.n} has no "${label}" line`);
    }
    assert.match(bullet(s, 'Where').join(' '), /CloudShell|PC/, `step ${s.n} does not say CloudShell or the PC`);
    assert.match(bullet(s, 'Stop when').join(' '), /stop and report/i, `step ${s.n} has no stop-and-report condition`);
  }
});

test('TST-STG-003 every Result line says NOT RUN and every Date/By line is empty', () => {
  const text = doc();
  const list = steps(text);
  for (const s of list) {
    const results = s.body.split('\n').filter((l) => /^- Result:/.test(l));
    assert.deepEqual(results, ['- Result: NOT RUN'], `step ${s.n} Result line`);
    const dates = s.body.split('\n').filter((l) => /^- Date\/By:/.test(l));
    assert.deepEqual(dates, ['- Date/By:'], `step ${s.n} Date/By line`);
  }
  const all = text.split('\n').filter((l) => /^- Result:/.test(l));
  assert.equal(all.length, list.length, 'a Result line outside a step');
  assert.equal(text.split('\n').filter((l) => /^- Date\/By:/.test(l)).length, list.length);
  assert.doesNotMatch(text, /\b20\d\d-\d\d-\d\d\b/, 'a date is filled in');
  assert.doesNotMatch(text, /Result:\s*(PASS|FAIL|BLOCKED|DONE|OK)\b/);
});

test('TST-STG-004 every Follow line names a file that exists and a heading that exists in it', () => {
  for (const s of steps(doc())) {
    const refs = follows(s);
    assert.ok(refs.length >= 1, `step ${s.n} has no Follow line`);
    for (const r of refs) {
      if (r.file === undefined) {
        // The only Follow line without a link says so in words (a step no setup doc prescribes yet).
        assert.match(r.line, /no setup doc prescribes/i, `step ${s.n}: a Follow line with no link: ${r.line}`);
        continue;
      }
      assert.ok(existsSync(ROOT + r.file), `step ${s.n}: ${r.file} does not exist`);
      assert.ok(r.headings.length >= 1, `step ${s.n}: ${r.file} is named with no heading`);
      const have = headingsOf(r.file);
      for (const h of r.headings) {
        assert.ok(
          have.some((x) => x.includes(plain(h))),
          `step ${s.n}: no heading "${h}" in ${r.file}`,
        );
      }
    }
  }
});

test('TST-STG-005 the first twelve steps follow the setup docs in their order', () => {
  const list = steps(doc());
  const firstStepFollowing = (file, heading) =>
    list.findIndex((s) => follows(s).some((r) => r.file === file && (!heading || r.headings.some((h) => plain(h).includes(heading)))));
  const order = [
    firstStepFollowing('docs/setup/release.md', 'Release a commit'),
    firstStepFollowing('docs/setup/secrets.md'),
    firstStepFollowing('docs/setup/database.md'),
    firstStepFollowing('docs/setup/bootstrap.md', 'Run it'),
    firstStepFollowing('docs/setup/deploy.md', 'What a run does'),
    firstStepFollowing('docs/setup/deploy.md', 'Smoke test of a deployed environment'),
    firstStepFollowing('docs/runbooks/RUN-08-restore-from-backup.md'),
  ];
  assert.ok(order.every((i) => i >= 0), `a setup doc is not followed by any step: ${order}`);
  assert.deepEqual([...order].sort((a, b) => a - b), order, 'release, secrets, database, bootstrap, deploy, smoke, restore are out of order');
  assert.equal(new Set(order).size, order.length, 'two of the seven share one step');
  // One sign-in, one add-money and one P2P send sit between the smoke suite and the restore drill, in that order.
  const titles = list.map((s) => s.title.toLowerCase());
  const at = (re) => titles.findIndex((t) => re.test(t));
  const [signIn, addMoney, p2p] = [at(/sign-in/), at(/add-money|add money/), at(/p2p/)];
  assert.ok(order[5] < signIn && signIn < addMoney && addMoney < p2p && p2p < order[6], 'sign-in, add-money, P2P are out of place');
});

test('TST-STG-006 a step that runs Terraform or moves services names delete and replace in its stop condition', () => {
  const touched = steps(doc()).filter((s) => /terraform|deploy\.yml|run-task|restore-db/i.test(bullet(s, 'Run or check').join(' ')));
  assert.ok(touched.length >= 4, `expected the Terraform, task and restore steps, got ${touched.length}`);
  for (const s of touched) {
    const stop = bullet(s, 'Stop when').join(' ');
    assert.match(stop, /delete/i, `step ${s.n}`);
    assert.match(stop, /replace/i, `step ${s.n}`);
  }
});

test('TST-STG-007 the file is public-safe: no ARN, account id, email, key, token or URL with a secret', () => {
  const text = doc();
  assert.doesNotMatch(text, /\barn:/i);
  assert.deepEqual([...text.matchAll(/(?<![0-9A-Za-z])\d{12}(?![0-9A-Za-z])/g)].map((m) => m[0]), []);
  assert.deepEqual([...text.matchAll(/[\w.+-]+@[\w-]+\.[\w.-]+/g)].map((m) => m[0]), []);
  assert.doesNotMatch(text, /\b[0-9a-f]{32,}\b/i);
  assert.doesNotMatch(text, /sha256:[0-9a-f]{8}/i);
  assert.doesNotMatch(text, /\bAKIA[0-9A-Z]{12,}\b/);
  assert.doesNotMatch(text, /-----BEGIN/);
  for (const m of text.matchAll(/\bhttps?:\/\/\S+/g)) {
    const url = m[0].replace(/[`),.;]+$/, '');
    assert.doesNotMatch(url, /[?@=#]|token|secret|password|key/i, `a URL that could carry a secret: ${url}`);
    assert.match(url, /<[a-z ]+>|docs\.|github\.com\/bitach-igp\//, `a concrete host that is not a placeholder: ${url}`);
  }
});

test('TST-STG-008 every card the record names exists', () => {
  const have = new Set(readdirSync(ROOT + 'specs/tasks').filter((f) => /^T-\d{4}\.md$/.test(f)).map((f) => f.replace('.md', '')));
  const named = new Set(doc().match(/\bT-\d{4}\b/g) ?? []);
  assert.ok(named.has('T-0060'), 'the record must name the card it serves');
  for (const id of named) assert.ok(have.has(id), `${id} is not a card`);
});
