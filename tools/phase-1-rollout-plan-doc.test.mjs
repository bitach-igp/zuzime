// T-1703: the phase 1 rollout plan says what the merged cards made true, and the sentences they made false are
// gone. Section 3 and the workstream tables name the staging record, the sign-in and KYC bindings, the Home and
// web pages, the label table, the icon and splash and the halt runbook; the old "does not exist" and "open"
// wording does not come back; the one rule an agent session keeps (it does not contact Crowded) is still there.
// Node only: `node --test tools/phase-1-rollout-plan-doc.test.mjs`. It reads files and nothing else.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const read = (p) => readFileSync(ROOT + p, 'utf8');

const PLAN = 'docs/ops/phase-1-rollout-plan.md';

// The text of one numbered "## N." section, up to the next "## " heading.
const section = (text, number) => {
  const start = text.search(new RegExp(`^## ${number}\\. `, 'm'));
  assert.ok(start >= 0, `no "## ${number}." heading`);
  const rest = text.slice(start + 3);
  const end = rest.search(/^## /m);
  return text.slice(start, end < 0 ? text.length : start + 3 + end);
};

// One table row of a section: the line that starts with `| <first cell>` (a bold or plain cell), as one string.
const row = (sectionText, firstCell) => {
  const line = sectionText.split('\n').find((l) => l.replace(/\*/g, '').startsWith(`| ${firstCell}`));
  assert.ok(line, `no table row starting "${firstCell}"`);
  return line;
};

// A bullet (a line starting "- " and its indented continuation lines) as one string.
const bullet = (sectionText, start) => {
  const lines = sectionText.split('\n');
  const from = lines.findIndex((l) => l.startsWith(`- ${start}`));
  assert.ok(from >= 0, `no bullet starting "${start}"`);
  let to = from + 1;
  while (to < lines.length && /^\s+\S/.test(lines[to])) to += 1;
  return lines.slice(from, to).join(' ').replace(/\s+/g, ' ');
};

const plan = () => read(PLAN);

test('(a) the files the plan now points at exist', () => {
  for (const file of [
    'docs/ops/staging-acceptance.md',
    'docs/runbooks/RUN-15-mobile-release-halt.md',
    'docs/setup/notify-aws.md',
    'handoff/done/T-1692-otp-challenge-apply.md',
    'handoff/done/T-1700-otp-start-release-apply.md',
    'apps/web/app/delete-account/page.tsx',
    'apps/mobile/assets/README.md',
  ]) {
    assert.ok(existsSync(ROOT + file), `${file} does not exist`);
  }
});

test('(b) the staging acceptance record is said to exist, with every result not run', () => {
  const text = plan();
  const three = row(section(text, 3), 'Staging acceptance (T-0060)');
  assert.match(three, /`docs\/ops\/staging-acceptance\.md`/);
  assert.match(three, /T-1687/);
  assert.match(three, /NOT RUN/);
  const onePointThree = row(section(text, 5), '1.3');
  assert.match(onePointThree, /T-1687/);
  assert.match(onePointThree, /NOT RUN/);
  // The record holds a fill-in form and nothing run: the plan must not claim a run.
  assert.doesNotMatch(three, /\bPASS(ED)?\b/);
});

test('(c) the old "no record file" wording is gone', () => {
  const text = plan();
  assert.doesNotMatch(text, /There is no `docs\/ops\/staging-acceptance\.md`/);
  assert.doesNotMatch(text, /no such file on `main`/);
  assert.doesNotMatch(text, /T-0060 has no record file/);
  assert.doesNotMatch(text, /\*\*Not recorded\.\*\*/);
});

test('(d) the reviewer path row points at the setup doc and no longer waits on an engineering answer', () => {
  const d4 = row(section(plan(), 4), 'D4');
  assert.match(d4, /docs\/setup\/mobile-release\.md/);
  assert.match(d4, /`review` build/);
  assert.doesNotMatch(d4, /Needs an engineering answer/);
  assert.doesNotMatch(d4, /that I found/);
});

test('(e) the identifiers row no longer calls the bundle id proposed', () => {
  const d1 = row(section(plan(), 4), 'D1');
  assert.doesNotMatch(d1, /Proposed identifiers/);
  assert.doesNotMatch(d1, /to confirm before T-0058 is built/);
  assert.match(d1, /`com\.zuzime\.app`/);
  assert.match(d1, /docs\/setup\/mobile-release\.md/);
  assert.doesNotMatch(row(section(plan(), 5), '0.1'), /Confirm the bundle id/);
});

test('(f) T-1632 is not called open anywhere', () => {
  const text = plan();
  assert.doesNotMatch(text, /T-1632\*{0,2} open/);
  assert.doesNotMatch(text, /open card on the projection feed is T-1632/);
  assert.match(row(section(text, 3), 'Money design'), /T-1632/);
});

test('(g) section 3 states the sign-in, KYC, flag-pin, Home, web, label, art and halt facts', () => {
  const three = section(plan(), 3);
  const signIn = row(three, 'Sign-in in production');
  for (const needle of [/PROVIDER_AUTH_OTP/, /`eum-sms`/, /T-1692/, /T-1700/, /0019/, /0020/, /fresh Postgres/, /staging keeps/i]) {
    assert.match(signIn, needle, String(needle));
  }
  const kyc = row(three, 'KYC in production');
  for (const needle of [/T-1695/, /non-simulated/, /identity banner/]) assert.match(kyc, needle, String(needle));
  assert.match(row(three, 'Production boots with money flags off'), /T-1694/);
  assert.match(row(three, 'Phase 1 features'), /T-1696/);
  const web = row(three, 'Site pages and store assets');
  for (const needle of [/\/delete-account/, /T-1697/, /`terms`/, /`privacy`/, /T-1698/, /T-1691/, /T-1701/]) {
    assert.match(web, needle, String(needle));
  }
  const halt = row(three, 'Release halt');
  for (const needle of [/RUN-15/, /T-1699/]) assert.match(halt, needle, String(needle));
});

test('(h) section 2 says Home shows no money surface while every money capability is off', () => {
  const two = section(plan(), 2);
  const onFromDayOne = bullet(two, '**On from day one');
  assert.match(onFromDayOne, /no money surface/);
  assert.match(onFromDayOne, /T-1696/);
});

test('(i) the workstream rows 3.2, 3.3, 3.7 and 4.4 and the KYC gate carry the new facts', () => {
  const five = section(plan(), 5);
  assert.match(row(five, '3.2'), /\/delete-account/);
  assert.match(row(five, '3.2'), /T-1697/);
  assert.match(row(five, '3.3'), /T-1698/);
  assert.match(row(five, '3.7'), /icon/i);
  assert.match(row(five, '3.7'), /T-1701/);
  assert.match(row(five, '4.4'), /RUN-15/);
  assert.match(row(five, 'KYC'), /T-1695/);
});

test('(j) the rule that an agent session does not contact Crowded stays', () => {
  assert.match(plan(), /An agent session does not contact Crowded, Apple, Google or counsel/);
});

// The repository holds no machine-readable list of PRV ids (the items live in the private ZuZ Project docs), so the
// check is on form and on prose, not on a hard-coded set of ids: a new id is allowed the day it is numbered.
// Form: PRV- and exactly three digits, on a word boundary, and an id is written once per line.
const prvIdProblems = (text) => {
  const problems = [];
  for (const m of text.matchAll(/PRV-\w*/gi)) {
    if (!/^PRV-\d{3}$/.test(m[0])) problems.push(`malformed id ${m[0]}`);
  }
  text.split('\n').forEach((line, i) => {
    const ids = [...line.matchAll(/PRV-\d{3}\b/g)].map((m) => m[0]);
    if (new Set(ids).size !== ids.length) problems.push(`line ${i + 1} repeats an id`);
  });
  return problems;
};

// Prose: a sentence that states an owner decision (made or pending) or an open owner or vendor question. The plan
// points at one with a PRV id instead.
const DECISION_PROSE = [
  /\b(open|unanswered|unresolved|pending) (owner|vendor) (question|decision|answer)/i,
  /\b(owner|vendor)['\u2019]s (answer|decision|reply) (is|was|remains) (pending|open|awaited|missing)/i,
  /\bthe (owner|vendor) (has|have) (not )?(yet )?(decided|answered|confirmed|chosen|replied)/i,
  /\bthe owner (decided|chose|accepted|approved|declined|agreed)/i,
  /\b(wait|waits|waiting|await|awaits|awaiting) (on |for )?(the |an? )?(owner|vendor)/i,
  /\bowner to (decide|confirm|answer)/i,
  /\bneeds? an (owner|vendor) (decision|answer)/i,
  /\b(not yet decided|undecided|to be decided)\b/i,
];

// The plan is hard-wrapped, so a sentence can run over two lines. Units are joined first: a paragraph is the lines up
// to a blank line, except that a table row, a heading and a list item each start a unit of their own (a bullet does
// not run into the next one); every other line continues the unit before it. Then each unit is cut into sentences.
const UNIT_START = /^(\||#|\s*[-*]\s|\s*\d+\.\s)/;
const sentences = (text) => {
  const units = [];
  let open = false;
  for (const line of text.split('\n')) {
    if (line.trim() === '') {
      open = false;
    } else if (open && !UNIT_START.test(line)) {
      units[units.length - 1] += ` ${line.trim()}`;
    } else {
      units.push(line.trim());
      open = true;
    }
  }
  return units.flatMap((unit) => unit.replace(/\s+/g, ' ').split(/(?<=[.!?])\s+/));
};
const decisionProse = (text) => sentences(text).filter((sentence) => DECISION_PROSE.some((re) => re.test(sentence)));

test('(k) every PRV id in the plan is well formed and no sentence states an owner decision or an open owner question', () => {
  const text = plan();
  assert.ok(/PRV-\d{3}/.test(text), 'the plan points at a private item by id at least once');
  assert.deepEqual(prvIdProblems(text), []);
  assert.deepEqual(decisionProse(text), []);
});

test('(k2) the form check reads a bad id and a decision sentence as wrong (the test bites)', () => {
  assert.deepEqual(prvIdProblems('see PRV-203 and PRV-250'), []);
  assert.deepEqual(prvIdProblems('see PRV-12'), ['malformed id PRV-12']);
  assert.deepEqual(prvIdProblems('see prv-12'), ['malformed id prv-12']);
  assert.deepEqual(prvIdProblems('see PRV-2031'), ['malformed id PRV-2031']);
  assert.deepEqual(prvIdProblems('see PRV-x'), ['malformed id PRV-x']);
  assert.deepEqual(prvIdProblems('PRV-203 and PRV-203'), ['line 1 repeats an id']);
  for (const sentence of [
    'The owner has not yet decided whether to hold the reserve.',
    'This is an open owner question about the launch date.',
    'The vendor has not answered the per-diem question.',
    'The row is waiting for the owner.',
    'The row is awaiting owner input.',
    'The vendor\u2019s answer is pending.',
    'The owner decided to ship USD only.',
    'The sender name is for the owner to decide.',
    'This needs an owner decision before launch.',
    'The launch date is to be decided.',
    // The same sentences wrapped over two lines, the way the plan is written.
    'The owner has not\nyet decided the sender.',
    'This is an open\nowner question about the launch date.',
    'The row is waiting\nfor the owner.',
    'The sender name is for the owner\nto decide.',
  ]) {
    assert.equal(decisionProse(`Fine sentence. ${sentence} Another fine one.`).length, 1, sentence);
  }
  // Wrapped sentences that state no decision, a bullet that does not run into the next one, and a table row.
  assert.deepEqual(decisionProse('The first submission waits on T-1656 (NEEDS OWNER, PRV-203).'), []);
  assert.deepEqual(decisionProse('The first row is done by the\nowner of the store account.\n\nThe vendor sends\nthe file.'), []);
  assert.deepEqual(decisionProse('- The vendor\n  has not\n- the owner decided nothing here'), ['- the owner decided nothing here']);
  assert.deepEqual(decisionProse('- The owner has\n- not yet decided'), ['- not yet decided']);
  assert.deepEqual(decisionProse('| 1 | The owner has not\n| yet decided |'), []);
});

test('(m) no table header in section 5 carries a date: the date of a column lives in the note at the top', () => {
  const headers = section(plan(), 5)
    .split('\n')
    .filter((l) => /^\| #\s/.test(l));
  assert.ok(headers.length >= 5, 'the workstream tables each have a "| # |" header row');
  for (const h of headers) assert.doesNotMatch(h, /\b20\d\d-\d\d-\d\d\b/, h);
  // The three tables that carry a status column name it plainly.
  const withStatus = headers.filter((h) => /Status/.test(h));
  assert.ok(withStatus.length >= 3);
  for (const h of withStatus) assert.match(h, /\| Status \|$/, h);
});

test('(l) the checker reads a wrong row as wrong (the test bites)', () => {
  assert.throws(() => row('| a | b |', 'Staging acceptance (T-0060)'));
  assert.throws(() => bullet('- x', '**On from day one'));
  assert.throws(() => section('## 1. a\n', 3));
});
