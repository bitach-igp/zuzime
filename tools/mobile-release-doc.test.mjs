// T-1706: `docs/setup/mobile-release.md` states the sign-in requirement for a real code leg in positive terms: the
// section 0 row names `PROVIDER_AUTH_OTP` and `eum-sms`, the account settings that come first (the protect configuration's
// country rule set and the monthly spend limit) and the sender registration; the old "cannot start until a real
// `auth` adapter is bound" wording is gone from the docs that repeated it; the section numbering is unchanged.
// T-1710: the deep-link paths the runbook lists (section 0 row on the AASA file and the Android filter, the section 1
// Android row, the section 2 paragraph) are the paths of `APP_LINK_PATHS` in `apps/mobile/src/deep-links.ts`, and the
// `/link` path names the route file that answers it.
// T-2205: every flag a row of the section 7 data table names is a flag of `config/flags.json`, and the turn-on words of the
// flags whose data is declared when they go on name the store step that comes first.
// Node only: `node --test tools/mobile-release-doc.test.mjs`. It reads files and nothing else.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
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

// T-1710: the deep-link paths named in the runbook equal the paths the app claims.
const LINK_ROUTE = 'apps/mobile/app/(auth)/link.tsx';

// The paths of `APP_LINK_PATHS`, written the way the runbook writes them (a prefix path ends in `*`).
const appLinkPaths = (source) => {
  const block = source.match(/export const APP_LINK_PATHS[^=]*=\s*Object\.freeze\(\s*\[([\s\S]*?)\]\.map/);
  assert.ok(block, 'no APP_LINK_PATHS list');
  const paths = [...block[1].matchAll(/\{\s*kind:\s*'(exact|prefix)',\s*path:\s*'([^']+)'\s*\}/g)].map((m) =>
    m[1] === 'prefix' ? `${m[2]}*` : m[2],
  );
  assert.ok(paths.length > 0, 'APP_LINK_PATHS has no entries');
  return paths;
};

// The three places that list the claimed paths; each throws unless it finds exactly one.
const only = (lines, what) => {
  assert.equal(lines.length, 1, `expected one ${what}, found ${lines.length}`);
  return lines[0];
};
const aasaRow = (text) =>
  only(
    section(text, 0)
      .split('\n')
      .filter((l) => l.startsWith('|') && /AASA file/.test(l)),
    'section 0 row on the AASA file',
  );
const androidRow = (text) =>
  only(
    section(text, 1)
      .split('\n')
      .filter((l) => l.startsWith('| Android app link')),
    'section 1 Android app link row',
  );
const pathsParagraph = (text) =>
  only(
    section(text, 2)
      .split(/\n\n/)
      .filter((p) => p.includes('APP_LINK_PATHS')),
    'section 2 paragraph on APP_LINK_PATHS',
  );

// The backticked `/…` paths a text names, in order.
const namedPaths = (text) => [...text.matchAll(/`(\/[^`\s#?]*)`/g)].map((m) => m[1]);

test('(g) the runbook lists every path of APP_LINK_PATHS, and only those, where it names the claimed paths', () => {
  const claimed = appLinkPaths(read('apps/mobile/src/deep-links.ts'));
  const doc = read(MOBILE);
  const places = { 'section 0 row': aasaRow(doc), 'section 1 row': androidRow(doc), 'section 2 paragraph': pathsParagraph(doc) };
  for (const [where, text] of Object.entries(places)) {
    const named = namedPaths(text).filter((p) => p === '/r' || /^\/(r|invite|join|link|connect|auth\/social)(\/|$)/.test(p));
    assert.deepEqual([...new Set(named)].sort(), [...claimed].sort(), where);
  }
});

test('(h) the section 0 row names the route file of /link, and that file exists', () => {
  const row = aasaRow(read(MOBILE));
  assert.ok(row.includes(`\`${LINK_ROUTE}\``), `the row does not name ${LINK_ROUTE}`);
  assert.ok(existsSync(ROOT + LINK_ROUTE), `${LINK_ROUTE} does not exist`);
  assert.doesNotMatch(row, /\b(today|currently|at present|as of now)\b/i);
});

test('(i) the path readers throw on a wrong shape (the test bites)', () => {
  assert.throws(() => appLinkPaths('export const X = 1;'), /no APP_LINK_PATHS list/);
  const two = '## 0. Named blockers\n\n| the AASA file a |\n| the AASA file b |\n\n## 1. Next\n';
  assert.throws(() => aasaRow(two), /found 2/);
  assert.throws(() => androidRow('## 1. Ids\n\n| What |\n\n## 2. Next\n'), /found 0/);
  const src = "export const APP_LINK_PATHS: readonly P[] = Object.freeze(\n  [\n    { kind: 'exact', path: '/a' },\n    { kind: 'prefix', path: '/b/' },\n  ].map((e) => e),\n);";
  assert.deepEqual(appLinkPaths(src), ['/a', '/b/*']);
});

// T-2205: the data table of section 7 and the flag registry.
const dataRows = (text) => {
  const lines = section(text, 7)
    .split('\n')
    .filter((l) => l.startsWith('|'));
  const cells = (line) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
  const header = cells(lines[0] ?? '');
  const data = header.indexOf('Data');
  const when = header.indexOf('When');
  assert.ok(data >= 0 && when >= 0, 'the data table has no Data and When columns');
  return lines.slice(2).map((l) => ({ data: cells(l)[data], when: cells(l)[when] }));
};
const namedFlags = (when) => [...when.matchAll(/`([a-z0-9]+\.[A-Za-z0-9.]+)`/g)].map((m) => m[1]);
const registry = () => new Map(JSON.parse(read('config/flags.json')).map((f) => [f.key, f]));

// The rows that wait for a flag whose turn-on words carry the store step.
const STORE_FIRST = [
  { row: 'Recipient profile', flag: 'phase1.recipientProfile' },
  { row: 'Qualification review', flag: 'phase1.qualification' },
];
const STORE_STEP = /before the flag is turned on[^;]*privacy manifest entry[^;]*native build with it[^;]*both store forms/;

test('(j) every flag a row of the data table names is a flag of the registry', () => {
  const flags = registry();
  const named = dataRows(read(MOBILE)).flatMap((r) => namedFlags(r.when).map((flag) => ({ data: r.data, flag })));
  assert.ok(named.length >= 10, `only ${named.length} flags named`);
  assert.deepEqual(named.filter((n) => !flags.has(n.flag)), []);
});

test('(k) the qualification features each have a row that waits for their flag, which defaults off', () => {
  const rows = dataRows(read(MOBILE));
  const flags = registry();
  for (const { row, flag } of STORE_FIRST) {
    const found = only(rows.filter((r) => r.data.startsWith(row)), `${row} row`);
    assert.ok(found.when.startsWith(`When \`${flag}\` is on`), `${row}: ${found.when}`);
    assert.equal(flags.get(flag)?.defaultProd, false, flag);
  }
});

test('(l) the turn-on words of those flags name the store step that comes first', () => {
  const flags = registry();
  for (const { flag } of STORE_FIRST) assert.match(flags.get(flag)?.turnOnTrigger ?? '', STORE_STEP, flag);
});

test('(m) the data table reader throws on a wrong shape (the test bites)', () => {
  assert.throws(() => dataRows('## 7. Privacy\n\n| a | b |\n|---|---|\n\n## 8. Next\n'), /no Data and When columns/);
  assert.deepEqual(dataRows('## 7. Privacy\n\n| Data | When |\n|---|---|\n| x | When `a.b` is on |\n\n## 8. Next\n'), [{ data: 'x', when: 'When `a.b` is on' }]);
});
