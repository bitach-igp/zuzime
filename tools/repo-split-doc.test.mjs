// T-1584: docs/setup/repo-split.md is the map of the repository split (what stays public, what moves to the private
// repository, how the two work together), AGENTS.md links it, and no file names the private repository for real.
// Node only: `node --test tools/repo-split-doc.test.mjs`. It reads files and runs `git ls-files`, nothing else.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadCards } from './cards/graph.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const DOC = 'docs/setup/repo-split.md';
const read = (p) => readFileSync(ROOT + p, 'utf8');
const doc = () => {
  assert.ok(existsSync(ROOT + DOC), `${DOC} is missing`);
  return read(DOC);
};
// Tracked and staged files (`git add` a new file before running this test); a stray untracked local file is ignored.
const tracked = (...paths) =>
  execFileSync('git', ['ls-files', '-z', '--cached', ...paths], { cwd: ROOT, maxBuffer: 1 << 28 })
    .toString('utf8')
    .split('\0')
    .filter(Boolean);

// The ten sections, in the order the card gives them. The doc may gain sections later; these ten stay, in this order.
const HEADINGS = [
  'What lives where',
  'How the private repository reads public code',
  'Images and releases',
  'Cards across two repositories',
  'Desktop handoff',
  'Private repository settings',
  'Actions minutes',
  'Infrastructure changes during the cutover',
  'Cutover order',
  'Owner steps',
];
const norm = (l) => l.replace(/^## /, '').replace(/^\d+\.\s+/, '').replace(/\.\s*$/, '').trim();
const h2 = (text) => text.split('\n').filter((l) => l.startsWith('## ')).map(norm);

// The body of one level-2 section: from its heading to the next level-2 heading.
function section(text, name) {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => l.startsWith('## ') && norm(l) === name);
  assert.ok(start >= 0, `no "## ${name}" section`);
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => l.startsWith('## '));
  return (end < 0 ? rest : rest.slice(0, end)).join('\n');
}

// The data rows of the first table in a block of text: an array of trimmed cells per row (header and rule skipped).
function table(block) {
  const rows = block
    .split('\n')
    .filter((l) => l.trim().startsWith('|'))
    .map((l) => l.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim()));
  return { header: rows[0] ?? [], rows: rows.slice(2) };
}
const tokens = (cell) => [...cell.matchAll(/`([^`]+)`/g)].map((m) => m[1]);

test('TST-SPL-001: the doc exists and has the ten headings, in order', () => {
  const found = h2(doc());
  let from = 0;
  for (const want of HEADINGS) {
    const at = found.indexOf(want, from);
    assert.ok(at >= 0, `heading "${want}" is missing or out of order (headings: ${found.join(' | ')})`);
    from = at + 1;
  }
});

test('TST-SPL-002: every top-level directory and every workflow is in exactly one row of the table', () => {
  const { header, rows } = table(section(doc(), 'What lives where'));
  assert.deepEqual(header.slice(0, 3), ['Path', 'Repository', 'Note'], 'the table columns are Path, Repository, Note');
  assert.ok(rows.length >= 6, 'the table has a row per path class');
  for (const r of rows) {
    assert.ok(r.length >= 3, `row has fewer than three cells: ${r.join(' | ')}`);
    assert.match(r[1], /^(Public|Private|Archive)\b/, `Repository must start with Public, Private or Archive: ${r[0]}`);
  }
  const rowsWith = (match) => rows.filter((r) => tokens(r[0]).some(match));

  // A path token may appear in one row only.
  const seen = new Map();
  for (const r of rows) {
    for (const t of tokens(r[0])) {
      assert.ok(!seen.has(t), `\`${t}\` is in two rows (${seen.get(t)} and ${r[0]})`);
      seen.set(t, r[0]);
    }
  }

  // A directory is named whole in one row, or split into subpaths across rows (docs/, tools/, .github/).
  const dirs = [...new Set(tracked().filter((f) => f.includes('/')).map((f) => f.split('/')[0]))].sort();
  assert.ok(dirs.includes('apps') && dirs.includes('infra') && dirs.includes('handoff'), `expected directories not found: ${dirs}`);
  for (const d of dirs) {
    const whole = rowsWith((t) => t === `${d}/`).length;
    const parts = rowsWith((t) => t.startsWith(`${d}/`) && t !== `${d}/`).length;
    assert.ok(whole === 1 || (whole === 0 && parts > 0), `top-level directory ${d}/ is not classified in exactly one row (whole ${whole}, parts ${parts})`);
  }

  // Every tracked file is covered by a row: its exact path, or a directory token that is a prefix of it. A new file
  // under docs/ or .github/, or a new root file, has no row until someone writes one.
  const exact = new Set(seen.keys());
  const dirTokens = [...seen.keys()].filter((t) => t.endsWith('/'));
  const uncovered = tracked().filter((f) => !exact.has(f) && !dirTokens.some((t) => f.startsWith(t)));
  assert.deepEqual(uncovered.slice(0, 20), [], `${uncovered.length} tracked files have no row in the table`);

  // Where two rows cover a path the most specific row (longest prefix) wins. Overlaps across the Public and Private
  // sides are the listed exceptions only: a new one fails until it is added here and explained in the doc.
  const side = new Map();
  for (const r of rows) for (const t of tokens(r[0])) side.set(t, r[1].split(/\s/)[0]);
  const classOf = (path) => {
    const hit = [...side.keys()].filter((t) => t === path || (t.endsWith('/') && path.startsWith(t))).sort((a, b) => b.length - a.length)[0];
    return hit === undefined ? undefined : side.get(hit);
  };
  const overlaps = [];
  for (const [a, sa] of side) for (const [b, sb] of side) if (a !== b && a.endsWith('/') && b.startsWith(a) && sa !== sb) overlaps.push(`${a} > ${b}`);
  assert.deepEqual(overlaps.sort(), [
    'docs/ops/ > docs/ops/autopilot-log.md',
    'docs/ops/ > docs/ops/autopilot-log/',
    'tools/ > tools/release/deploy/',
    'tools/ > tools/release/prod/',
    'tools/ > tools/runner/',
  ]);
  assert.match(doc(), /most specific row wins/, 'the doc must state the most-specific-row rule');
  for (const [path, want] of [['tools/smoke/index.mjs', 'Public'], ['tools/runner/setup.sh', 'Private'], ['tools/release/deploy/deploy.sh', 'Private'], ['tools/release/release.test.mjs', 'Public'],
    ['docs/ops/autopilot-log.md', 'Public'], ['docs/ops/autopilot-log/T-0001.md', 'Public'], ['docs/ops/store-review-log.md', 'Private'], ['infra/terraform/main.tf', 'Private'], ['handoff/README.md', 'Archive']]) {
    assert.equal(classOf(path), want, `${path} resolves to ${classOf(path)}, expected ${want}`);
  }

  // Every workflow file is in exactly one row, by its full path.
  const workflows = tracked('.github/workflows').filter((f) => /\.ya?ml$/.test(f));
  assert.ok(workflows.length >= 5, 'workflows not found');
  for (const w of workflows) {
    const n = rowsWith((t) => t === w).length;
    assert.equal(n, 1, `workflow \`${w}\` must be in exactly one row, found ${n}`);
  }
});

test('TST-SPL-003: the cutover section names each card of the split once and in an order the `after` edges allow', () => {
  const body = section(doc(), 'Cutover order');
  const ids = [...body.matchAll(/\bT-\d{4}\b/g)].map((m) => m[0]);
  const want = Array.from({ length: 28 }, (_, i) => `T-${1584 + i}`); // T-1584 to T-1611
  for (const id of want) assert.equal(ids.filter((x) => x === id).length, 1, `${id} must appear exactly once in "Cutover order"`);
  assert.deepEqual([...new Set(ids)].sort(), want, 'the section names the cards of the split and no other card');

  const cards = new Map(loadCards(ROOT + 'specs/tasks').map((c) => [c.id, c]));
  let edges = 0;
  for (const id of want) {
    const card = cards.get(id);
    assert.ok(card, `${id} has no card file`);
    for (const dep of card.after.filter((a) => want.includes(a))) {
      edges += 1;
      assert.ok(ids.indexOf(dep) < ids.indexOf(id), `${id} is after ${dep} but the cutover order puts it first`);
    }
  }
  assert.ok(edges >= 30, `only ${edges} \`after\` edges read inside the split: the cards were not parsed`);
});

test('TST-SPL-004: AGENTS.md links the map and carries the hold line', () => {
  const agents = read('AGENTS.md').replace(/\s+/g, ' ');
  assert.ok(agents.includes(DOC), `AGENTS.md does not link ${DOC}`);
  for (const part of ['`<private-repo>`', '`infra/`', '"plan read"', 'T-1605 step 6']) assert.ok(agents.includes(part), `AGENTS.md split bullet lacks ${part}`);
  // The naming rule is its own sentence with no start time; the freeze clause follows it with its own.
  assert.match(agents, /Write the private repository's name only as `<private-repo>`, now and always\. From T-1587 on \(the freeze\) do not add a path/, 'AGENTS.md: naming rule must apply now, freeze from T-1587');
  assert.match(
    agents,
    /From this merge until the owner reports T-1604 step 2 done, leave any pull request that changes a file under `infra\/` as a draft and do not mark its card done; the owner reads its diff and writes "plan read" first/,
    'AGENTS.md must give agents the draft rule until T-1604 step 2 is reported done',
  );
  assert.doesNotMatch(agents, /automatic merges[^.]*paused|checker[^.]*obeys/, 'AGENTS.md must not claim what the checker does');
  assert.match(doc(), /agents leave such\s+a pull request a draft with its card not marked done/, 'the doc must carry the draft rule');
  assert.doesNotMatch(doc(), /one checker serves both|obeys it too|may not merge such a pull request either/, 'the doc must not state the checker capability as fact');
  assert.ok(doc().includes('T-1605 step 6'), `${DOC} must name T-1605 step 6`);
});

test('TST-SPL-005: the doc holds no account id, no ARN, no amount of money and no accepted-risk statement', () => {
  const text = doc();
  const fixtures = new Set(['111111111111', '123456789012']);
  const ids = [...text.matchAll(/(?<!\d)\d{12}(?!\d)/g)].map((m) => m[0]).filter((n) => !fixtures.has(n));
  assert.deepEqual(ids, [], '12-digit numbers in the doc');
  assert.deepEqual([...text.matchAll(/\barn:\S*/gi)].map((m) => m[0]), [], 'ARNs in the doc');
  assert.deepEqual([...text.matchAll(/[$€₪£]\s?\d[\d,.]*|\bUSD\s?\d|\b\d[\d,.]*\s?(?:dollars|USD|EUR|ILS)\b/gi)].map((m) => m[0]), [], 'amounts of money in the doc');
  assert.match(text, /not redaction/, 'the doc must say that removing a moved path is not redaction');
  assert.doesNotMatch(text, /accepted[- ]risk|risk (?:is |was )?accepted/i, 'an accepted-risk statement in the doc');
  // A GitHub plan tier ("Free plan", "Team plan", "Enterprise plan", "GitHub Team", "plan tier") is not for a public page.
  assert.doesNotMatch(text, /\b(?:free|team|pro|enterprise)\s+(?:plan|tier)\b|\bGitHub\s+(?:Free|Team|Pro|Enterprise)\b|\bplan\s+tier\b|\bpricing\s+tier\b/i, 'a plan tier in the doc');
});

// Every `bitach-igp/<name>` must name this repository (`zuzime`), its earlier name (`kesher-club`, in records) or the
// literal `<private-repo>`. `bitach-igp/<name>` (a pattern in prose) names nothing and is ignored.
const ALLOWED = new Set(['zuzime', 'kesher-club', '<private-repo>']);
// Also refused, as a bare token: one lower-case word followed by the suffix "-private" (a made-up repository name).
// It matches a single word then the suffix and nothing longer, so longer hyphenated terms already in the tree
// (a key name, a build plugin name) do not match. A bare spelling of the placeholder without its angle brackets is
// ordinary English in older cards and is not checked.
const BARE = /(?<![\w.<>-])[a-z][a-z0-9]*-private(?![\w-])/g;
export function badNames(text) {
  const bad = [];
  text.split('\n').forEach((line, i) => {
    for (const m of line.matchAll(BARE)) bad.push({ line: i + 1, name: m[0] });
    for (const m of line.matchAll(/bitach-igp\/(<private-repo>|[A-Za-z0-9._-]+)/g)) {
      const name = m[1].replace(/\.git$/, '').replace(/[.-]+$/, '');
      if (!ALLOWED.has(name)) bad.push({ line: i + 1, name });
    }
  });
  return bad;
}

test('TST-SPL-006: no tracked file names a repository other than zuzime, kesher-club or <private-repo>', () => {
  // The planted name is built at run time so that this file does not hold it.
  const planted = ['bitach-igp', 'private-looking-name'].join('/');
  assert.deepEqual(badNames(`see ${planted}.\nand ${planted}.git`).map((b) => b.line), [1, 2], 'a planted name must fail');
  assert.deepEqual(badNames('bitach-igp/zuzime and bitach-igp/zuzime.git and bitach-igp/kesher-club, bitach-igp/<private-repo>, bitach-igp/<name>.'), []);
  assert.equal(badNames(`${['bitach-igp', 'zuzime-infra'].join('/')}`).length, 1, 'a name that only starts with an allowed one must fail');
  assert.equal(badNames(`the ${['zuz', 'private'].join('-')} repository`).length, 1, 'a bare <word>-private name must fail');
  assert.deepEqual(badNames('`<private-repo>`, apple-private-key, student-spend-private, --private'), [], 'allowed spellings must pass');

  assert.ok(doc().includes('<private-repo>'), 'the doc must say <private-repo>');
  const failures = [];
  for (const file of tracked()) {
    const buf = readFileSync(ROOT + file);
    if (buf.includes(0)) continue;
    for (const b of badNames(buf.toString('utf8'))) failures.push(`${file}:${b.line} names "${b.name}"`);
  }
  assert.deepEqual(failures, [], 'a tracked file names a repository: write <private-repo> instead');
});

test('TST-SPL-007: each total of the minutes table is the exact sum of its column', () => {
  const { header, rows } = table(section(doc(), 'Actions minutes'));
  assert.match(header[0], /Private job/, 'the minutes table has "Private job" first');
  const minutes = (cell) => {
    const nums = [...cell.matchAll(/\d{1,3}(?:,\d{3})+|\d+/g)].map((m) => Number(m[0].replace(/,/g, '')));
    assert.ok(nums.length > 0, `no number in "${cell}"`);
    return nums[nums.length - 1]; // "12 runs, 204" is 204 minutes
  };
  const total = rows.filter((r) => /total/i.test(r[0]));
  const jobs = rows.filter((r) => !/total/i.test(r[0]));
  assert.equal(total.length, 1, 'exactly one total row');
  assert.ok(jobs.length >= 7, 'a row per private job');
  for (const col of [2, 3]) {
    const sum = jobs.reduce((s, r) => s + minutes(r[col]), 0);
    assert.equal(minutes(total[0][col]), sum, `${header[col]} total is ${total[0][col]}, the rows sum to ${sum}`);
  }
});
