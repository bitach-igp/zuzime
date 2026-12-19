// T-1706: `docs/setup/mobile-release.md` states the sign-in requirement for a real code leg in positive terms: the
// section 0 row names `PROVIDER_AUTH_OTP` and `eum-sms`, the account settings that come first (the protect configuration's
// country rule set and the monthly spend limit) and the sender registration; the old "cannot start until a real
// `auth` adapter is bound" wording is gone from the docs that repeated it; the section numbering is unchanged.
// Node only: `node --test tools/mobile-release-doc.test.mjs`. It reads files and nothing else.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const read = (p) => readFileSync(ROOT + p, 'utf8');

const MOBILE = 'docs/setup/mobile-release.md';
const DOCS = [MOBILE, 'docs/setup/notify-aws.md', 'docs/ops/phase-1-rollout-plan.md', 'docs/ops/phase-1-decisions.md'];

// The text of one numbered "## N." section, up to the next "## " heading.
const section = (text, number) => {
  const start = text.search(new RegExp(`^## ${number}\\. `, 'm'));
  assert.ok(start >= 0, `no "## ${number}." heading`);
  const rest = text.slice(start + 3);
  const end = rest.search(/^## /m);
  return text.slice(start, end < 0 ? text.length : start + 3 + end);
};

// The one section 0 table row that talks about the `auth` port; throws unless there is exactly one.
const authRow = (text) => {
  const rows = section(text, 0)
    .split('\n')
    .filter((l) => l.startsWith('|') && /`auth`|PROVIDER_AUTH_OTP/.test(l));
  assert.equal(rows.length, 1, `expected one section 0 row about the auth port, found ${rows.length}`);
  return rows[0];
};

const STALE = [
  /cannot start at all/i,
  /production (therefore )?cannot start/i,
  /until a real `?auth`? adapter/i,
  /a real `auth` adapter \(vendor decision\)/i,
  /real `auth` adapter is bound/i,
];

test('(a) the stale "cannot start until a real auth adapter" wording is gone from the docs that repeated it', () => {
  const hits = [];
  for (const file of DOCS) for (const re of STALE) if (re.test(read(file))) hits.push(`${file}: ${re}`);
  assert.deepEqual(hits, []);
});

test('(b) the section 0 row states the requirement: the leg, the account settings, the sender, the two builds', () => {
  const row = authRow(read(MOBILE));
  assert.match(row, /`PROVIDER_AUTH_OTP=eum-sms`/);
  assert.match(row, /country rule set/i);
  assert.match(row, /monthly[^|]{0,40}spend limit/i);
  assert.match(row, /sender[^|]{0,40}regist/i);
  assert.match(row, /`production` build binds `PROVIDER_AUTH_OTP=eum-sms`/);
  assert.match(row, /staging keeps `PROVIDER_AUTH_OTP=sim`/);
  assert.match(row, /docs\/setup\/notify-aws\.md/);
  assert.match(row, /T-1692/);
  assert.match(row, /T-1700/);
  // A requirement, not a report of a present gap.
  assert.doesNotMatch(row, /\b(today|currently|at present|as of now)\b/i);
});

test('(c) the settings the row names are the ones notify-aws.md names', () => {
  const notify = read('docs/setup/notify-aws.md');
  assert.match(notify, /country rule set/);
  assert.match(notify, /MonthlySpendLimit/);
  assert.match(notify, /sender must be registered/);
});

test('(d) section 8 states the production binding in positive terms and keeps the staging hybrid', () => {
  const eight = section(read(MOBILE), 8);
  assert.match(eight, /Production binds `PROVIDER_AUTH_OTP=eum-sms`/);
  assert.match(eight, /staging runs the auth port as a hybrid|Staging runs the auth port as a hybrid/);
  assert.match(eight, /one-time-code leg stays simulated/);
});

test('(e) the section numbering is unchanged (0 to 9)', () => {
  const heads = [...read(MOBILE).matchAll(/^## (\d+)\. /gm)].map((m) => Number(m[1]));
  assert.deepEqual(heads, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
});

test('(f) the readers throw on a wrong shape (the test bites)', () => {
  assert.throws(() => section('# t\n\n## 1. One\n', 0), /no "## 0\." heading/);
  assert.throws(() => authRow('## 0. Named blockers\n\n| a | b |\n|---|---|\n| x | y |\n\n## 1. Next\n'), /found 0/);
  const two = '## 0. Named blockers\n\n| `auth` a |\n| `auth` b |\n\n## 1. Next\n';
  assert.throws(() => authRow(two), /found 2/);
});
