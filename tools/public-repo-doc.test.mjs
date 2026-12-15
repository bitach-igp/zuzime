// T-1569: docs/setup/public-repo.md says what may and may not be committed, logged or posted in this public
// repository, and the places that write or review text point at it.
// Node only: `node --test tools/public-repo-doc.test.mjs`. It reads files and nothing else.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const DOC = 'docs/setup/public-repo.md';
const read = (p) => readFileSync(ROOT + p, 'utf8');
const doc = () => {
  assert.ok(existsSync(ROOT + DOC), `${DOC} is missing`);
  return read(DOC);
};

// The eight sections, in the order the card gives them. The doc may gain sections later (T-1574 edits it);
// these eight must stay, in this order.
const HEADINGS = [
  'What is public',
  'Never commit, log or post',
  'Where it goes instead',
  'Allowed',
  'Logs',
  'Who to ask',
  'Reviewer checklist',
  'Already published',
];

const h2 = (text) => [...text.matchAll(/^## (.+?)\s*$/gm)].map((m) => m[1].replace(/^\d+\.\s+/, '').replace(/\.$/, ''));

// The body of one level-2 section: from its heading to the next level-2 heading.
function section(text, name) {
  const lines = text.split('\n');
  const norm = (l) => l.replace(/^## /, '').replace(/^\d+\.\s+/, '').replace(/\.\s*$/, '').trim();
  const start = lines.findIndex((l) => l.startsWith('## ') && norm(l) === name);
  assert.ok(start >= 0, `no "## ${name}" section`);
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => l.startsWith('## '));
  return (end < 0 ? rest : rest.slice(0, end)).join('\n');
}

// Numbers and strings that must not appear in the doc. Two fixture account ids are named on purpose; every other
// run of 12 digits, and any ARN, is a leak. `\barn:` so that "learn:" is not an ARN.
const FIXTURES = new Set(['111111111111', '123456789012']);
function leaks(text) {
  const found = [];
  for (const m of text.matchAll(/(?<!\d)\d{12}(?!\d)/g)) if (!FIXTURES.has(m[0])) found.push(m[0]);
  for (const m of text.matchAll(/\barn:\S*/gi)) found.push(m[0]);
  return found;
}

test('TST-PUB-001: the doc exists and has the eight headings, in order', () => {
  const found = h2(doc());
  let from = 0;
  for (const want of HEADINGS) {
    const at = found.indexOf(want, from);
    assert.ok(at >= 0, `heading "${want}" is missing or out of order (headings: ${found.join(' | ')})`);
    from = at + 1;
  }
});

test('TST-PUB-002: the "Never" section names each category', () => {
  const never = section(doc(), HEADINGS[1]);
  const categories = [
    ['account id', /account ids?/i],
    ['ARN', /\bARNs?\b/],
    ['hostname', /hostnames?/i],
    ['credential', /credentials?/i],
    ['contract', /contract/i],
    ['finding', /findings?/i],
    ['owner decision', /owner decisions?/i],
    ['personal data', /personal data/i],
  ];
  for (const [name, re] of categories) assert.match(never, re, `the "Never" section does not name: ${name}`);
});

test('TST-PUB-003: the reviewer checklist has seven numbered items', () => {
  const body = section(doc(), HEADINGS[6]);
  const numbers = [...body.matchAll(/^(\d+)\. \S/gm)].map((m) => Number(m[1]));
  assert.deepEqual(numbers, [1, 2, 3, 4, 5, 6, 7]);
});

test('TST-PUB-004: AGENTS.md, the slicer skill and both reviewer agents link the doc', () => {
  for (const f of [
    'AGENTS.md',
    '.claude/skills/club-task-slicer/SKILL.md',
    '.claude/agents/reviewer.md',
    '.claude/agents/reviewer-money.md',
  ]) {
    assert.ok(read(f).includes(DOC), `${f} does not link ${DOC}`);
  }
});

test('TST-PUB-005: the doc holds no 12-digit number besides the two fixtures and no ARN', () => {
  assert.deepEqual(leaks(doc()), []);
  // Controls: the scanner is not vacuous.
  assert.deepEqual(leaks('fixtures 111111111111 and 123456789012 are fine'), []);
  assert.deepEqual(leaks('account 210987654321 here'), ['210987654321']);
  assert.deepEqual(leaks('role arn:aws:iam::x:role/y'), ['arn:aws:iam::x:role/y']);
  assert.deepEqual(leaks('ARN:aws:s3:::b'), ['ARN:aws:s3:::b']);
  assert.deepEqual(leaks('learn: nothing; 1234567890123 is 13 digits'), []);
});
