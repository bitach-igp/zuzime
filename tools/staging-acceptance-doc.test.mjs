// T-1687: docs/ops/staging-acceptance.md is the ordered record for T-0060 (staging acceptance). A person with AWS access
// fills it in; this test keeps it a record: every step names the doc section to follow (the file and the heading exist),
// has a Result line from the allowed set, a Date/By line that is a UTC date and a role (empty only for `NOT RUN`), a
// stop condition, and the file leaks nothing. T-1725 recorded the first run (2026-12-20) and relaxed the two checks that
// held the file empty.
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
const STEPS = 17; // twelve ordered steps and the five items no setup doc prescribes

const OPENING = [
  'What this is',
  'Who runs it, and where',
  'Production is out of scope',
  'What is recorded so far',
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
// The headings of a file, as plain text; a `#` line inside a fenced code block is a comment, not a heading.
function headingsIn(text) {
  const out = [];
  let fence = null;
  for (const l of text.split('\n')) {
    const f = /^\s*(`{3,}|~{3,})/.exec(l);
    if (f) {
      if (fence === null) fence = f[1][0];
      else if (f[1][0] === fence) fence = null;
      continue;
    }
    if (fence === null && /^#{1,6} /.test(l)) out.push(plain(l.replace(/^#+\s+/, '')));
  }
  return out;
}
const headingsOf = (file) => headingsIn(read(file));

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
    // A quoted heading may hold quotes of its own: the closing quote is the one followed by punctuation, a space or the end.
    const headings = [...line.slice(link.index + link[0].length).matchAll(/"(.+?)"(?=[,.;\s]|$)/g)].map((m) => m[1]);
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
  const recorded = text.slice(text.indexOf('## What is recorded so far'), text.indexOf('## What "from nothing" requires'));
  assert.match(recorded, /One run/);
  assert.match(recorded, /NOT RUN/);
  const fromNothing = text.slice(text.indexOf('## What "from nothing" requires'), text.indexOf('## How to record a step'));
  assert.match(fromNothing, /tear/i);
  assert.match(fromNothing, /owner/i);
  assert.match(fromNothing, /never[^.]*agent|agent[^.]*never/i);
});

test('TST-STG-002 the steps are numbered from 1 without a gap and carry every field', () => {
  const list = steps(doc());
  assert.equal(list.length, STEPS, 'a step was added or lost');
  assert.deepEqual(list.map((s) => s.n), list.map((_, i) => i + 1));
  for (const s of list) {
    for (const label of ['Follow', 'Where', 'Run or check', 'Expected', 'Stop when', 'Evidence']) {
      assert.ok(bullet(s, label).length >= 1, `step ${s.n} has no "${label}" line`);
    }
    assert.match(bullet(s, 'Where').join(' '), /CloudShell|PC/, `step ${s.n} does not say CloudShell or the PC`);
    assert.match(bullet(s, 'Stop when').join(' '), /stop and report\.$/i, `step ${s.n}: the stop condition does not end in "stop and report"`);
  }
});

// What a person may write on a Result line once a step is run (the file as delivered holds only NOT RUN).
const ALLOWED_RESULT = /^- Result: (?:NOT RUN|PASS|FAIL|BLOCKED: \S.*)$/;

test('TST-STG-009 the record names the Result values a person may use, and no others are accepted', () => {
  const how = doc().split('## How to record a step')[1].split('\n## ')[0];
  for (const v of ['NOT RUN', 'PASS', 'FAIL', 'BLOCKED: ']) assert.ok(how.includes(`\`${v}`), `"${v}" is not named`);
  for (const ok of ['- Result: NOT RUN', '- Result: PASS', '- Result: FAIL', '- Result: BLOCKED: flag off (wallet)']) assert.match(ok, ALLOWED_RESULT);
  for (const bad of ['- Result: BLOCKED', '- Result: BLOCKED:', '- Result: DONE', '- Result: pass', '- Result: PASS, mostly', '- Result:']) {
    assert.doesNotMatch(bad, ALLOWED_RESULT);
  }
  for (const s of steps(doc())) assert.match(s.body.split('\n').find((l) => /^- Result:/.test(l)) ?? '', ALLOWED_RESULT);
});

// A step that was not run has no date; a step that was run has a UTC date (or a range of two) and a role, never a name.
const DATE_BY = /^- Date\/By: \d{4}-\d{2}-\d{2}(?: to \d{4}-\d{2}-\d{2})?, owner with an agent session$/;

test('TST-STG-003 a Result line is one of the allowed values, and Date/By is empty only for a step that was not run', () => {
  const text = doc();
  const list = steps(text);
  for (const s of list) {
    const results = s.body.split('\n').filter((l) => /^- Result:/.test(l));
    assert.equal(results.length, 1, `step ${s.n} Result line`);
    assert.match(results[0], ALLOWED_RESULT, `step ${s.n} Result line`);
    const dates = s.body.split('\n').filter((l) => /^- Date\/By:/.test(l));
    assert.equal(dates.length, 1, `step ${s.n} Date/By line`);
    if (results[0] === '- Result: NOT RUN') assert.equal(dates[0], '- Date/By:', `step ${s.n} was not run and has a date`);
    else assert.match(dates[0], DATE_BY, `step ${s.n} Date/By line`);
    assert.ok(bullet(s, 'Recorded').length >= 1, `step ${s.n} has no Recorded line`);
  }
  const all = text.split('\n').filter((l) => /^- Result:/.test(l));
  assert.equal(all.length, list.length, 'a Result line outside a step');
  assert.equal(text.split('\n').filter((l) => /^- Date\/By:/.test(l)).length, list.length);
  // The run of 2026-12-20 (T-1725): which steps ran and how they ended.
  const at = (n) => (list.find((s) => s.n === n)?.body.split('\n').find((l) => /^- Result:/.test(l)) ?? '').slice('- Result: '.length);
  for (const n of [1, 2, 3, 5, 6, 7, 8, 12, 16, 17]) assert.equal(at(n), 'PASS', `step ${n}`);
  assert.equal(at(4), 'FAIL');
  for (const n of [9, 13, 15]) assert.equal(at(n), 'NOT RUN', `step ${n}`);
  for (const n of [10, 11, 14]) assert.match(at(n), /^BLOCKED: flag off \(/, `step ${n}`);
  // The restore drill passed on the mechanics only: its record says the proof checked nothing.
  assert.match(bullet(list.find((s) => s.n === 12), 'Recorded').join(' '), /0 accounts and 0 postings/);
  assert.match(text, /\| 4 \| T-1722[^\n]*T-1723/);
  assert.match(text, /\| 17 \| T-1724/);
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
          have.includes(plain(h)),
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

test('TST-STG-007 the file is public-safe: no ARN, account id, email, key, token, address or resource id, and only placeholder hosts', () => {
  const text = doc();
  assert.doesNotMatch(text, /\barn:/i);
  assert.deepEqual([...text.matchAll(/(?<![0-9A-Za-z])\d{12}(?![0-9A-Za-z])/g)].map((m) => m[0]), []);
  assert.deepEqual([...text.matchAll(/[\w.+-]+@[\w-]+\.[\w.-]+/g)].map((m) => m[0]), []);
  assert.doesNotMatch(text, /\b[0-9a-f]{32,}\b/i);
  assert.doesNotMatch(text, /sha256:[0-9a-f]{8}/i);
  assert.doesNotMatch(text, /\b(?:AKIA|ASIA|AIDA|AROA)[0-9A-Z]{12,}\b/);
  assert.doesNotMatch(text, /\b(?:ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9]{20,}|github_pat_|\bxox[abprs]-|\beyJ[A-Za-z0-9_-]{10,}/);
  assert.doesNotMatch(text, /-----BEGIN/);
  assert.doesNotMatch(text, /(?<![\d.])\d{1,3}(?:\.\d{1,3}){3}(?![\d.])/, 'an IPv4 address');
  assert.doesNotMatch(text, /\b(?:vpc|sg|subnet|rtb|igw|nat|eni|vol|i|ami|snap)-[0-9a-f]{8,}\b/, 'a resource id');
  assert.doesNotMatch(text, /\b[a-z0-9-]+\.(?:rds|elb|cache)\.amazonaws\.com|\.[a-z0-9-]+\.rds\./i);
  // Every URL is a staging host under the `<domain>` placeholder, a repository link or the GitHub documentation.
  const hostOk = /^https:\/\/(?:(?:[a-z0-9-]+\.)+<domain>|github\.com\/bitach-igp\/zuzime|docs\.github\.com)(?:\/[A-Za-z0-9/_.-]*)?$/;
  for (const m of text.matchAll(/\bhttps?:\/\/\S+/g)) {
    const url = m[0].replace(/[`),.;]+$/, '');
    assert.match(url, hostOk, `a URL that is not a placeholder host or a repository link: ${url}`);
    assert.doesNotMatch(url, /[?@=#]|token|secret|password|key/i, `a URL that could carry a secret: ${url}`);
  }
});

test('TST-STG-008 every card the record names exists', () => {
  const have = new Set(readdirSync(ROOT + 'specs/tasks').filter((f) => /^T-\d{4}\.md$/.test(f)).map((f) => f.replace('.md', '')));
  const named = new Set(doc().match(/\bT-\d{4}\b/g) ?? []);
  assert.ok(named.has('T-0060'), 'the record must name the card it serves');
  // T-1722, T-1723 and T-1724 were cut by cards in flight when the run was recorded (T-1725); drop this set once they merge.
  const inFlight = new Set(['T-1722', 'T-1723', 'T-1724']);
  for (const id of named) assert.ok(have.has(id) || inFlight.has(id), `${id} is not a card`);
});

// The facts the record states about the release chain are the workflow's own (T-1687 review).
// The block of one job of a workflow: from its key at two spaces of indent to the next job key.
function jobBlock(workflow, key) {
  const m = new RegExp(`^  ${key}:\\n([\\s\\S]*?)(?=^  [A-Za-z0-9_-]+:\\n|(?![\\s\\S]))`, 'm').exec(workflow);
  assert.ok(m, `release.yml has no job ${key}`);
  return m[1];
}

test('TST-STG-010 step 2 states that a release run also deploys staging, and the one switch the docs give for merges', () => {
  const step = steps(doc()).find((x) => x.n === 2);
  assert.ok(step, 'no step 2');
  for (const word of ['deploy-staging', 'RELEASE_ON_MERGE', 'handoff', 'deploy-in-progress']) assert.ok(step.body.includes(word), `step 2 does not name ${word}`);
  const wf = read('.github/workflows/release.yml');
  assert.match(jobBlock(wf, 'deploy-staging'), /^ {4}needs: \[resolve, summary\]$/m, 'release.yml no longer runs deploy-staging after summary');
  assert.match(jobBlock(wf, 'handoff'), /^ {4}needs: \[resolve, deploy-staging\]$/m, 'the handoff no longer needs staging');
  assert.ok(wf.includes("vars.RELEASE_ON_MERGE == 'true'"), 'release.yml no longer gates a push on RELEASE_ON_MERGE being true');
  assert.match(read('docs/setup/release.md'), /`RELEASE_ON_MERGE`[^\n]*unset, a push to main skips `release\.yml`/);
  // The mark: the doc the record cites still says a failed deploy leaves it and that the order check reads it.
  const deploy = read('docs/setup/deploy.md').replace(/\s+/g, ' ');
  assert.match(deploy, /A deploy that dies after the mark \(step 6\) leaves `\/zuz\/<env>\/deploy-in-progress`/);
  assert.match(deploy, /older than a deploy that died mid-way/);
  // The record asks for the value of that one variable, and of no other.
  assert.match(step.body, /gh variable get RELEASE_ON_MERGE/);
});

test('TST-STG-014 only the value of RELEASE_ON_MERGE may be read and recorded, as the word true or not set', () => {
  const text = doc();
  for (const m of text.matchAll(/gh variable get (\S+)/g)) assert.equal(m[1], 'RELEASE_ON_MERGE', `a variable value is read: ${m[0]}`);
  assert.doesNotMatch(text, /gh variable list[^\n]*--json[^\n]*value|get-secret-value|--with-decryption|gh secret get/i);
  // Every `gh variable list` or `gh secret list` prints names only.
  for (const m of text.matchAll(/gh (?:variable|secret) list[^\n]*/g)) {
    if (/gh variable list/.test(m[0])) assert.match(m[0], /--json name --jq/, `a list that may print values: ${m[0]}`);
  }
  const how = text.split('## How to record a step')[1].split('\n## ')[0].replace(/\s+/g, ' ');
  assert.match(how, /never a value/i);
  assert.match(how, /`RELEASE_ON_MERGE`, and only as the word `true` or `not set`/);
  const step = steps(text).find((x) => x.n === 2);
  assert.match(bullet(step, 'Evidence').join(' '), /`RELEASE_ON_MERGE: true` or `not set`/);
});

test('TST-STG-011 the restore drill says which RUN-08 items it skips and that no flag is flipped', () => {
  const step = steps(doc()).find((x) => x.n === 12);
  assert.ok(step, 'no step 12');
  const text = step.body.replace(/\s+/g, ' ');
  assert.match(text, /no flag is flipped/i);
  assert.match(text, /skipped/i);
  const run08 = read('docs/runbooks/RUN-08-restore-from-backup.md');
  for (const [phrase, mine] of [
    ['flip every money flag off', /flip every money flag off/],
    ['then the maintenance banner', /maintenance banner/],
    ['Tell the bank contact', /tell the bank contact/i],
    ['Rebuild the balance cache', /rebuild the balance cache|rebuildBalanceCache/i],
    ['Reconcile against every provider', /reconcile against every provider/i],
    ['Point the app at the restored instance', /point the app at the restored instance/i],
    ['re-enable flags', /re-enable flags/i],
    ['Every money flag back on', /money flag back on/i],
    ['the maintenance banner off', /maintenance banner off/i],
    ['Status page', /status page/i],
    ['Keep the old instance for 30 days', /keep the old instance for 30 days/i],
  ]) {
    assert.ok(run08.toLowerCase().includes(phrase.toLowerCase()), `RUN-08 no longer says "${phrase}"`);
    assert.match(text, mine, `step 12 does not list "${phrase}" as skipped`);
  }
});

test('TST-STG-012 each command no setup doc gives carries its own "not in the setup docs" mark, and T-0060\'s Client VPN item is replaced in the record itself', () => {
  const text = doc();
  for (const cmd of ['gh variable list', 'gh variable get', 'aws rds restore-db-instance-to-point-in-time', 'aws secretsmanager describe-secret', 'aws ecs describe-tasks']) {
    const holders = steps(text).flatMap((s) => ['Run or check', 'Expected', 'Evidence'].flatMap((l) => bullet(s, l)));
    let seen = 0;
    for (const b of holders) {
      for (let at = b.indexOf(cmd); at >= 0; at = b.indexOf(cmd, at + 1)) {
        seen += 1;
        // The mark follows the command within one sentence or a short parenthesis, not somewhere else in the step.
        assert.match(b.slice(at, at + 260), /not in the setup docs/i, `${cmd} is not marked next to it: ${b.slice(at, at + 80)}`);
      }
    }
    assert.ok(seen >= 1, `${cmd} is not in the record`);
  }
  const what = text.split('## Who runs it, and where')[0];
  assert.match(what, /Client VPN/);
  assert.match(what, /admin-public-sign-in/);
  assert.match(what, /step 13/i);
});

test('TST-STG-013 a comment line inside a fenced block is not a heading', () => {
  const text = ['# Real', '```sh', '# a comment', '## also a comment', '```', '## Next', '~~~', '# tilde comment', '~~~'].join('\n');
  assert.deepEqual(headingsIn(text), ['Real', 'Next']);
});
