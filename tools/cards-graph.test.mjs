// The card graph (tools/cards/graph.mjs): which cards are ready and which may run side by side.
// Fixture cards are written to a temp directory; only the final smoke test reads the real specs/tasks (read-only).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { analyse, classify, doneFromLog, taggedSubjects, filesOverlap, loadCards, parseCard, parseIndex } from './cards/graph.mjs';

const REAL_TASKS = fileURLToPath(new URL('../specs/tasks', import.meta.url));

const GRAPH = fileURLToPath(new URL('./cards/graph.mjs', import.meta.url));

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

function card(id, { head = '[P] [API]', title = `Title of ${id}`, req = '— (enabling)', status = 'open (sliced)', files = 'a.ts', extra = [] } = {}) {
  const lines = [`# ${id} ${head} ${title}`, `REQ: ${req} · Sprint: 1`, status === null ? '' : `STATUS${status.startsWith('(') ? ' ' : ': '}${status}`];
  lines.push(...extra);
  if (files !== null) lines.push(`Files: ${files}`);
  lines.push('Done when: it works.');
  return lines.join('\n') + '\n';
}

function fixture(cards, readmeRows = []) {
  const dir = mkdtempSync(join(tmpdir(), 'cards-graph-'));
  for (const [id, text] of Object.entries(cards)) writeFileSync(join(dir, `${id}.md`), text);
  writeFileSync(join(dir, 'README.md'), ['| not a card |', '| Card | Family | Title | REQ | Status |', '|---|---|---|---|---|', ...readmeRows, ''].join('\n'));
  return dir;
}

test('parseCard reads the header, every after form, the Files list and both STATUS forms', () => {
  const c = parseCard(
    '# T-0098 [P] [SETUP] Autopilot v2: three lanes\n' +
      'REQ: — (enabling; owner decision; after T-0091..T-0093, T-0078 and T-0079) · Sprint: 17\n' +
      'STATUS (2026-11-18, ADR-018 option 2): BLOCKED on D2\n' +
      'Files: tools/a.mjs, `packages/x/**`, apps/api/src/routes.ts (shared), db/migrations/ledger/0001_x.sql (new), src/*.ts (tabs)\n',
  );
  assert.equal(c.id, 'T-0098');
  assert.equal(c.parallel, true);
  assert.equal(c.module, 'SETUP');
  assert.equal(c.title, 'Autopilot v2: three lanes');
  assert.deepEqual(c.after, ['T-0078', 'T-0079', 'T-0091', 'T-0092', 'T-0093']);
  assert.deepEqual(c.files, ['tools/a.mjs', 'packages/x/**', 'apps/api/src/routes.ts', 'db/migrations/ledger/0001_x.sql', 'src/*.ts']);
  assert.match(c.status, /^BLOCKED on D2/);

  const plain = parseCard('# T-0002 [DB] Plain\nREQ: REQ-1 after T-0001 · Sprint: 1\nSTATUS: DONE 2026-11-22\nFiles: x.ts\n');
  assert.equal(plain.parallel, false);
  assert.equal(plain.module, 'DB');
  assert.deepEqual(plain.after, ['T-0001']);
  assert.match(plain.status, /^DONE/);

  const none = parseCard('# T-0003 [DB] No files\nREQ: — · Sprint: 1\n');
  assert.equal(none.files, null);
  assert.equal(none.status, '');
  assert.deepEqual(none.after, []);
});

test('loadCards reads only T-NNNN.md files', () => {
  const dir = fixture({ 'T-0001': card('T-0001'), 'T-0002': card('T-0002') });
  try {
    assert.deepEqual(loadCards(dir).map((c) => c.id), ['T-0001', 'T-0002']);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('doneFromLog accepts a trailing [T-NNNN] with an optional (#N), and nothing looser', () => {
  const done = doneFromLog(
    [
      'feat(a): one [T-0001] (#12)',
      'feat(b): two [T-0002]',
      'docs: slice [T-0091..T-0098] (#496)',
      'feat(c): mentions [T-0003] in the middle (and more)',
      'feat(d): three [T-0004] extra',
    ].join('\n'),
  );
  assert.deepEqual([...done].sort(), ['T-0001', 'T-0002']);
});

test('doneFromLog marks every card in the trailing run of tags, and only the trailing run', () => {
  const done = doneFromLog(
    [
      'feat(auth): OTP sign-up, passkeys, device list [T-0110] [T-0111] [T-0112] [T-0114] [T-0115]',
      'feat(ledger): post, balance, reverse [T-0204] [T-0205] [T-0206] (#99)',
      'feat(x): two tags no space [T-0301][T-0302]',
      'feat(y): range then tag [T-0401..T-0403] [T-0404]',
      'feat(z): tag then text [T-0501] [T-0502] and more',
      'feat(w): mention [T-0601], then [T-0602, T-0603]',
      'docs(tasks): fix cards [T-0312, T-0539..T-0546, T-0657]',
    ].join('\n'),
  );
  assert.deepEqual(
    [...done].sort(),
    ['T-0110', 'T-0111', 'T-0112', 'T-0114', 'T-0115', 'T-0204', 'T-0205', 'T-0206', 'T-0301', 'T-0302', 'T-0404'],
  );
});

test('doneFromLog ignores a range and a slicing commit', () => {
  assert.deepEqual([...doneFromLog('docs(specs): slice the unattended pipeline [T-0091..T-0098] (#496)')], []);
  assert.deepEqual([...doneFromLog('feat(a): x [T-0091..T-0098]')], []);
});

test('doneFromLog skips spec and scoping merges, but not code merges that merely resemble them', () => {
  const log = [
    'feat(CRD): scope US-only shipping for Crowded-issued cards [T-1190] (#502)',
    'spec: Crowded sandbox binding for per-diem and card adapters [T-1192] (#518)',
    'docs(spec): record the 2026-12-07 fee findings on the platform charge card [T-1145] (#519)',
    'docs(specs): slice the unattended pipeline [T-0091..T-0098] (#496)',
    'feat(PAY): record the deferred scope of the v1 send wizard [T-1187] (#510)',
    'feat(FX): Scope provider on FxPort [T-1193]',
    'refactor(x): slice the loader into two files [T-0764]',
    'docs(tasks): tighten the demo-recording cards after review [T-0920]',
    'docs(specs): T-0550 decision A, split into T-0554 and T-0555 [T-0550]',
    'feat(wallet): scoped balances read [T-0701]',
    'feat(wallet): slicer output is validated [T-0702]',
    'docs(setup): record first-admin and legal-draft decisions [T-0072] (#449)',
    'feat(auth): real code [T-0001] (#1)',
    'feat(x): scope-down tokens [T-9999]',
    'feat(x): slice/dice the rows [T-9998]',
    'feat(x): scope: tokens [T-9997]',
  ].join('\n');
  // "scope " and "slice " are matched as whole words at the start of the description; "scoped" and "slicer" are code.
  assert.deepEqual([...doneFromLog(log)].sort(), ['T-0001', 'T-0072', 'T-0701', 'T-0702', 'T-9997', 'T-9998', 'T-9999']);
});

test('taggedSubjects counts subjects with a trailing tag run, spec merges included', () => {
  assert.equal(taggedSubjects('a [T-0001] [T-0002]\nb [T-0003] (#4)\nc no tag\nspec: d [T-0005]\ne [T-0006..T-0007]'), 3);
});

test('ready: done by log or STATUS, held statuses, unmet after, and in-flight are excluded', () => {
  const dir = fixture({
    'T-0001': card('T-0001'),
    'T-0002': card('T-0002', { req: 'REQ-1 after T-0001' }),
    'T-0003': card('T-0003', { status: 'DONE 2026-11-22' }),
    'T-0004': card('T-0004', { status: 'RETIRED 2026-12-02 by ADR-019' }),
    'T-0005': card('T-0005', { status: 'DECIDED 2026-11-23' }),
    'T-0006': card('T-0006', { status: 'SCOPING CARD, NOT BUILD-READY' }),
    'T-0007': card('T-0007', { status: '(2026-11-18, ADR-018 option 2): BLOCKED on D2' }),
    'T-0008': card('T-0008', { status: 'needs the OWNER DECISIONS below' }),
    'T-0009': card('T-0009', { status: 'RETIRE UNLESS fund holding is re-opened' }),
    'T-0010': card('T-0010', { status: 'open; needs-human' }),
    'T-0011': card('T-0011', { req: '— (after T-0003, T-0004)' }),
    'T-0012': card('T-0012', { req: '— (after T-0001)' }),
    'T-0013': card('T-0013'),
  });
  try {
    const cards = loadCards(dir);
    const first = analyse(cards, { log: '' });
    assert.deepEqual(first.ready.map((c) => c.id), ['T-0001', 'T-0011', 'T-0013']);
    const reasons = Object.fromEntries([...first.blocked, ...first.held].map((b) => [b.id, b.reason]));
    assert.match(reasons['T-0002'], /after T-0001/);
    assert.match(reasons['T-0006'], /SCOPING/);
    assert.match(reasons['T-0007'], /BLOCKED/);
    const held = Object.fromEntries(first.held.map((b) => [b.id, b]));
    assert.match(held['T-0008'].reason, /OWNER DECISION/);
    assert.match(held['T-0009'].reason, /RETIRE UNLESS/);
    assert.match(held['T-0010'].reason, /needs-human/);
    assert.equal(reasons['T-0003'], undefined, 'a done card is not blocked');

    const merged = analyse(cards, { log: 'feat(x): y [T-0001] (#5)\n' });
    assert.deepEqual(merged.ready.map((c) => c.id), ['T-0002', 'T-0011', 'T-0012', 'T-0013']);

    const flying = analyse(cards, { log: '', inFlight: ['T-0013'] });
    assert.deepEqual(flying.ready.map((c) => c.id), ['T-0001', 'T-0011']);
    assert.match(flying.blocked.find((b) => b.id === 'T-0013').reason, /in flight/);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('filesOverlap: equal paths, globs against paths and globs, directories', () => {
  assert.equal(filesOverlap('a/b.ts', 'a/b.ts'), true);
  assert.equal(filesOverlap('a/b.ts', 'a/c.ts'), false);
  assert.equal(filesOverlap('packages/x/**', 'packages/x/src/a.ts'), true);
  assert.equal(filesOverlap('packages/x/**', 'packages/y/src/a.ts'), false);
  assert.equal(filesOverlap('packages/x/**', 'packages/x/src/**'), true);
  assert.equal(filesOverlap('packages/x/src/*.ts', 'packages/y/src/*.ts'), false);
  assert.equal(filesOverlap('packages/x/', 'packages/x/a.ts'), true);
  assert.equal(filesOverlap('packages/xy/a.ts', 'packages/x/**'), false);
});

test('lanes: greedy in id order, at most max, no shared file, glob or shared plumbing', () => {
  const dir = fixture({
    'T-0001': card('T-0001', { files: 'packages/x/**, specs/tasks/T-0001.md, specs/tasks/README.md' }),
    'T-0002': card('T-0002', { files: 'packages/x/src/a.ts' }),
    'T-0003': card('T-0003', { files: 'db/migrations/ledger/0001_a.sql, specs/tasks/README.md' }),
    'T-0004': card('T-0004', { files: 'db/migrations/ops/0002_b.sql' }),
    'T-0005': card('T-0005', { files: 'apps/web/a.ts, docs/ops/autopilot-log.md' }),
    'T-0006': card('T-0006', { files: 'apps/mobile/a.ts, docs/ops/autopilot-log.md' }),
    'T-0007': card('T-0007', { files: 'apps/admin/a.ts' }),
    'T-0008': card('T-0008', { files: 'apps/other/a.ts' }),
    'T-0009': card('T-0009', { files: null }),
  });
  try {
    const cards = loadCards(dir);
    const r = analyse(cards, { log: '', max: 3 });
    assert.equal(r.ready.length, 9, 'a card without Files is ready, only never laned');
    // T-0001 (x), T-0002 clashes with T-0001, T-0003 (migration), T-0004 clashes with T-0003, T-0005 (log).
    assert.deepEqual(r.lanes.map((c) => c.id), ['T-0001', 'T-0003', 'T-0005']);
    assert.deepEqual(analyse(cards, { log: '', max: 2 }).lanes.map((c) => c.id), ['T-0001', 'T-0003']);
    assert.deepEqual(analyse(cards, { log: '', max: 5 }).lanes.map((c) => c.id), ['T-0001', 'T-0003', 'T-0005', 'T-0007', 'T-0008']);
    assert.ok(!analyse(cards, { log: '', max: 9 }).lanes.some((c) => c.id === 'T-0009'));
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('shared plumbing: the same routes.ts, openapi.yaml, app.ts, client.ts conflict', () => {
  for (const f of ['contracts/openapi.yaml', 'apps/api/src/routes.ts', 'apps/api/src/app.ts', 'packages/sdk/src/client.ts']) {
    const dir = fixture({ 'T-0001': card('T-0001', { files: `a/one.ts, ${f}` }), 'T-0002': card('T-0002', { files: `b/two.ts, ${f}` }), 'T-0003': card('T-0003', { files: 'c/three.ts' }) });
    try {
      assert.deepEqual(analyse(loadCards(dir), { log: '' }).lanes.map((c) => c.id), ['T-0001', 'T-0003'], f);
    } finally {
      rmSync(dir, { recursive: true });
    }
  }
});

test('a dependency cycle is an error naming the cards', () => {
  const dir = fixture({
    'T-0001': card('T-0001', { req: '— (after T-0003)' }),
    'T-0002': card('T-0002', { req: '— (after T-0001)' }),
    'T-0003': card('T-0003', { req: '— (after T-0002)' }),
    'T-0004': card('T-0004'),
  });
  try {
    assert.throws(() => analyse(loadCards(dir), { log: '' }), (e) => /cycle/i.test(e.message) && ['T-0001', 'T-0002', 'T-0003'].every((id) => e.message.includes(id)) && !e.message.includes('T-0004'));
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('the CLI: ready, lanes --json, --git-log file and --in-flight', () => {
  const dir = fixture({
    'T-0001': card('T-0001', { files: 'a.ts' }),
    'T-0002': card('T-0002', { req: '— (after T-0001)', files: 'b.ts' }),
    'T-0003': card('T-0003', { files: 'c.ts' }),
  });
  const log = join(dir, 'log.txt');
  writeFileSync(log, 'feat(a): done [T-0001] (#3)\n');
  try {
    const run = (...args) => spawnSync(process.execPath, [GRAPH, ...args, '--tasks', dir], { encoding: 'utf8' });
    const text = run('ready', '--git-log', log);
    assert.equal(text.status, 0, text.stderr);
    assert.match(text.stdout, /T-0002/);
    assert.match(text.stdout, /T-0003/);
    assert.doesNotMatch(text.stdout, /T-0001 /);

    const json = run('lanes', '--max', '3', '--json', '--git-log', log, '--in-flight', 'T-0003');
    assert.equal(json.status, 0, json.stderr);
    const out = JSON.parse(json.stdout);
    assert.deepEqual(out.ready.map((c) => c.id), ['T-0002']);
    assert.deepEqual(out.lanes.map((c) => c.id), ['T-0002']);
    assert.ok(out.blocked.some((b) => b.id === 'T-0003' && /in flight/.test(b.reason)));

    const bad = spawnSync(process.execPath, [GRAPH, 'nope', '--tasks', dir], { encoding: 'utf8' });
    assert.notEqual(bad.status, 0);
    const noValue = spawnSync(process.execPath, [GRAPH, 'ready', '--tasks'], { encoding: 'utf8' });
    assert.notEqual(noValue.status, 0);
    assert.match(noValue.stderr, /--tasks needs a value/);
    const badId = spawnSync(process.execPath, [GRAPH, 'ready', '--tasks', dir, '--git-log', log, '--in-flight', 'T-0003x'], { encoding: 'utf8' });
    assert.notEqual(badId.status, 0);
    assert.match(badId.stderr, /card ids/);
    const assumed = run('ready', '--git-log', log, '--assume-done', 'T-0003');
    assert.equal(assumed.status, 0, assumed.stderr);
    assert.doesNotMatch(assumed.stdout, /T-0003 /);
    assert.match(text.stderr, /only 1 subject/, 'a log with almost no [T-NNNN] subjects is called out');
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('a T-T- header parses, and the doubled prefix is dropped', () => {
  const c = parseCard('# T-T-1102 [UX] Doubled\nREQ: — · Sprint: 1\nFiles: a.ts\n');
  assert.equal(c.id, 'T-1102');
  assert.equal(c.title, 'Doubled');
});

test('parseAfter stops at an opening parenthesis too', () => {
  const c = parseCard('# T-0009 [X] t\nREQ: — (after T-0001 (not T-0002), T-0003) · Sprint: 1\n');
  assert.deepEqual(c.after, ['T-0001']);
});

test('a prose Files entry keeps only its path-like tokens and warns about the rest', () => {
  const warnings = [];
  const c = parseCard('# T-0009 [X] t\nREQ: — · Sprint: 1\nFiles: a.ts, apps/x/a.ts  and   apps/x/b.ts\n', (m) => warnings.push(m));
  assert.deepEqual(c.files, ['a.ts', 'apps/x/a.ts', 'apps/x/b.ts']);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /T-0009.*whitespace/);
  const prose = [];
  const d = parseCard('# T-0010 [X] t\nREQ: — · Sprint: 1\nFiles: specs/tasks/README.md; added with the passkey decision : apps/m/index.tsx, handoff/done/x-*.png, none\n', (m) => prose.push(m));
  assert.deepEqual(d.files, ['specs/tasks/README.md', 'apps/m/index.tsx', 'handoff/done/x-*.png', 'none']);
  assert.equal(prose.length, 1);
  assert.match(prose[0], /ignored added with the passkey decision/);
});

test('a card after itself is a cycle; a cycle among done cards is history, one touching an open card is an error', () => {
  const self = [parseCard(card('T-0001', { req: '— (after T-0001)' }))];
  assert.throws(() => analyse(self, { log: '' }), /cycle.*T-0001/i);

  const loop = (extra) => [
    parseCard(card('T-0001', { req: '— (after T-0002)', status: 'DONE 2026-11-01' })),
    parseCard(card('T-0002', { req: '— (after T-0001)', status: 'DONE 2026-11-01' })),
    parseCard(card('T-0003', { req: `— (after T-0001${extra})`, files: 'z.ts' })),
  ];
  const r = analyse(loop(''), { log: '' });
  assert.deepEqual(r.ready.map((c) => c.id), ['T-0003']);

  const mixed = [
    parseCard(card('T-0001', { req: '— (after T-0002)', status: 'DONE 2026-11-01' })),
    parseCard(card('T-0002', { req: '— (after T-0001)' })),
  ];
  assert.throws(() => analyse(mixed, { log: '' }), (e) => /cycle/i.test(e.message) && e.message.includes('T-0002'));
});

test('in-flight cards reserve their files and shared plumbing against new lanes', () => {
  const cards = [
    parseCard(card('T-0001', { files: 'packages/x/src/a.ts' })),
    parseCard(card('T-0002', { files: 'packages/x/src/b.ts, apps/api/src/routes.ts' })),
    parseCard(card('T-0003', { files: 'apps/api/src/routes.ts, other/c.ts' })),
    parseCard(card('T-0004', { files: 'packages/x/**' })),
    parseCard(card('T-0005', { files: 'elsewhere/e.ts' })),
  ];
  const r = analyse(cards, { log: '', inFlight: ['T-0001', 'T-0002'], max: 3 });
  assert.deepEqual(r.ready.map((c) => c.id), ['T-0003', 'T-0004', 'T-0005']);
  assert.deepEqual(r.lanes.map((c) => c.id), ['T-0005'], 'T-0003 shares routes.ts, T-0004 overlaps T-0001');
  assert.deepEqual(analyse(cards, { log: '', max: 3 }).lanes.map((c) => c.id), ['T-0001', 'T-0002', 'T-0005']);
});

test('STATUS built, PR open or PR pending counts as in flight: not ready, and its files are reserved', () => {
  for (const status of ['built 2026-12-07 (branch x)', 'PR open', 'PR pending #5']) {
    const cards = [parseCard(card('T-0001', { status, files: 'a/one.ts' })), parseCard(card('T-0002', { files: 'a/one.ts' })), parseCard(card('T-0003', { files: 'b/two.ts' }))];
    const r = analyse(cards, { log: '' });
    assert.deepEqual(r.ready.map((c) => c.id), ['T-0002', 'T-0003'], status);
    assert.match(r.blocked.find((b) => b.id === 'T-0001').reason, /in flight/);
    assert.deepEqual(r.lanes.map((c) => c.id), ['T-0003'], status);
  }
  const merged = analyse([parseCard(card('T-0001', { status: 'built 2026-12-07' }))], { log: 'feat(a): b [T-0001] (#9)' });
  assert.deepEqual(merged.ready, []);
  assert.deepEqual(merged.blocked, []);
});

test('a directory without a trailing slash, and a directory glob, overlap what is under them', () => {
  assert.equal(filesOverlap('packages/x', 'packages/x/a.ts'), true);
  assert.equal(filesOverlap('packages/x/a.ts', 'packages/x'), true);
  assert.equal(filesOverlap('packages/x', 'packages/xy/a.ts'), false);
  assert.equal(filesOverlap('packages/x', 'packages/x/**'), true);
  assert.equal(filesOverlap('db/migrations/*', 'db/migrations/ledger'), true);
  assert.equal(filesOverlap('db/migrations/*', 'apps/a.ts'), false);
  assert.equal(filesOverlap('a/*.ts', 'a/b.md'), false);
  assert.equal(filesOverlap('a/*.ts', 'a/b.ts'), true);
  assert.equal(filesOverlap('a/*.ts', 'a'), true, 'a may be the directory holding the .ts files');
  assert.equal(filesOverlap('a/*.ts', 'a/b/c.ts'), false);

  const cards = [
    parseCard(card('T-0001', { files: 'db/migrations/*' })),
    parseCard(card('T-0002', { files: 'db/migrations' })),
    parseCard(card('T-0003', { files: 'apps/api/src' })),
    parseCard(card('T-0004', { files: 'apps/api/src/routes.ts' })),
    parseCard(card('T-0005', { files: 'q/q.ts' })),
  ];
  assert.deepEqual(analyse(cards, { log: '', max: 5 }).lanes.map((c) => c.id), ['T-0001', 'T-0003', 'T-0005']);
});

test('closure: a card after a done card is done too, listed as inferred; --assume-done adds more', () => {
  const cards = [
    parseCard(card('T-0001')),
    parseCard(card('T-0002', { req: '— (after T-0001)' })),
    parseCard(card('T-0003', { req: '— (after T-0002)' })),
    parseCard(card('T-0004', { req: '— (after T-0003, T-0001)' })),
    parseCard(card('T-0005', { req: '— (after T-0009)' })),
    parseCard(card('T-0009')),
  ];
  const r = analyse(cards, { log: 'feat(a): b [T-0004] (#1)\n' });
  assert.deepEqual(r.inferredDone, ['T-0001', 'T-0002', 'T-0003']);
  assert.deepEqual(r.ready.map((c) => c.id), ['T-0009']);
  const warnings = [];
  const a = analyse(cards, { log: '', assumeDone: ['T-0009', 'T-0099'], warn: (m) => warnings.push(m) });
  assert.ok(a.ready.some((c) => c.id === 'T-0005'));
  assert.match(warnings.join('\n'), /T-0099/);
});

test('the CLI refuses a shallow clone without --git-log unless --allow-shallow, and warns', () => {
  const root = mkdtempSync(join(tmpdir(), 'cards-graph-git-'));
  const run = (cwd, args) => spawnSync(args[0], args.slice(1), { cwd, encoding: 'utf8' });
  try {
    const origin = join(root, 'origin');
    mkdirSync(origin);
    const id = ['-c', 'user.name=t', '-c', 'user.email=t@example.com'];
    run(origin, ['git', 'init', '-q', '-b', 'main']);
    writeFileSync(join(origin, 'f'), '1');
    run(origin, ['git', 'add', '.']);
    run(origin, ['git', ...id, 'commit', '-q', '-m', 'one [T-0001]']);
    writeFileSync(join(origin, 'f'), '2');
    run(origin, ['git', ...id, 'commit', '-q', '-am', 'two [T-0002]']);
    const shallow = join(root, 'shallow');
    run(root, ['git', 'clone', '-q', '--depth', '1', `file://${origin}`, shallow]);
    const dir = fixture({ 'T-0001': card('T-0001'), 'T-0002': card('T-0002') });
    try {
      const refused = run(shallow, [process.execPath, GRAPH, 'ready', '--tasks', dir]);
      assert.notEqual(refused.status, 0);
      assert.match(refused.stderr, /shallow/);
      const allowed = run(shallow, [process.execPath, GRAPH, 'ready', '--tasks', dir, '--allow-shallow']);
      assert.equal(allowed.status, 0, allowed.stderr);
      assert.match(allowed.stderr, /WARNING: shallow/);
      assert.match(allowed.stdout, /T-0001/);
      assert.doesNotMatch(allowed.stdout, /T-0002 /);
      const full = run(origin, [process.execPath, GRAPH, 'ready', '--tasks', dir]);
      assert.equal(full.status, 0, full.stderr);
      assert.doesNotMatch(full.stdout, /T-000[12] /);
      const outside = run(root, [process.execPath, GRAPH, 'ready', '--tasks', dir]);
      assert.equal(outside.status, 0, outside.stderr);
      assert.match(outside.stderr, /not inside a git repository/);
    } finally {
      rmSync(dir, { recursive: true });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('smoke: the real specs/tasks parses, finishes and has a sane shape', () => {
  const warnings = [];
  const cards = loadCards(REAL_TASKS, (m) => warnings.push(m));
  assert.ok(cards.length > 400);
  const r = analyse(cards, { log: '', max: 3 });
  assert.ok(r.ready.length > 0 && r.ready.length + r.blocked.length <= cards.length);
  assert.ok(r.lanes.length <= 3);
  for (const l of r.lanes) assert.ok(r.ready.includes(l));
  const ids = new Set(cards.map((c) => c.id));
  assert.equal(ids.size, cards.length, 'ids are unique');
  const t98 = cards.find((c) => c.id === 'T-0098');
  assert.ok(t98.after.includes('T-0097'), 'T-0097 has its dependant');
});

test('closure is seeded only from built cards: a RETIRED or DECIDED card after X leaves X not done', () => {
  const cards = [
    parseCard(card('T-0001')),
    parseCard(card('T-0002', { req: '— (after T-0001)', status: 'RETIRED 2026-12-02' })),
    parseCard(card('T-0003')),
    parseCard(card('T-0004', { req: '— (after T-0003)', status: 'DECIDED 2026-11-23' })),
    parseCard(card('T-0005')),
    parseCard(card('T-0006', { req: '— (after T-0005)', status: 'DONE 2026-11-23' })),
  ];
  const r = analyse(cards, { log: '' });
  assert.deepEqual(r.inferredDone, ['T-0005']);
  assert.deepEqual(r.ready.map((c) => c.id), ['T-0001', 'T-0003']);
});

// Fixtures below are the real first STATUS lines (shortened) and README rows of the cards that misled the autopilot.
const REAL = {
  'T-0723': { title: 'A send between mirrored members checks both Crowded accounts first', req: 'REQ-PAY-001 (after T-0698, T-0722) · Sprint: later', status: 'RESCOPED 2026-12-02 by ADR-019: folded into P7, transfer instructions bank first (T-1148). The body below is not rewritten.', extra: ['STATUS (2026-11-18, ADR-018 option 2): BLOCKED ON COUNSEL (and still held).'], row: 'later · option 2: blocked on counsel, held · RESCOPED by ADR-019', want: 'superseded' },
  'T-0706': { title: 'A closure refund of a load Crowded cannot refund goes to a case', req: 'REQ-WAL-005 (after T-0700) · Sprint: later', status: 'RESCOPED 2026-12-02 by ADR-019: closure is a bank action; the card refund within 30 days stays; the rest stays blocked on counsel (T-0759).', extra: [], row: 'later · option 2: re-scope, non-card closure blocked on counsel · RESCOPED by ADR-019', want: 'superseded' },
  'T-0707': { title: 'The nightly partner reconciliation can read Crowded collect payments', req: 'REQ-LED-004 (after T-0700, T-0704) · Sprint: later', status: 'RESCOPED 2026-12-02 by ADR-019: folded into P3, the nightly projection reconciliation (T-1144).', extra: [], row: 'later · option 2: re-scope (per chapter), held · RESCOPED by ADR-019', want: 'superseded' },
  'T-0714': { title: 'POST /loads accepts a hosted method', req: 'REQ-WAL-002 (after T-0705, T-0709) · Sprint: later', status: 'RESCOPED 2026-12-02 by ADR-019: pay into the sub-account; the app shows the bank status.', extra: [], row: 'later · option 2: re-scope, waits on counsel wording · RESCOPED by ADR-019', want: 'superseded' },
  'T-1162': { title: 'MemberAccountService and the flag `wallet.perDiem`', req: 'REQ-WAL-002 (after T-1159, T-0738) · Sprint: later', status: "WAITING ON THE STRUCTURE QUESTION: where an institution's `homeRef` comes from. Until the owner and Crowded answer, NOT build-ready.", extra: [], row: 'later · WAITING on the structure question (where `homeRef` comes from, T-1115) and T-1159', want: 'blocked' },
  'T-0739': { title: 'Terraform and setup docs for Crowded funding', req: '— (enabling; after T-0709) · Sprint: later', status: 'RESCOPED 2026-12-02 by ADR-019: Terraform and setup docs carry the nonprofit chapter values only.', extra: ['STATUS (2026-11-18, ADR-018 option 2): RE-SCOPE. Still after T-0709, so still waiting with it.'], row: 'later · option 2: re-scope (nonprofit chapter value) · RESCOPED by ADR-019', want: 'superseded' },
  'T-0693': { title: 'Institution staff are deprovisioned within 15 minutes by a SCIM call', req: 'REQ-AUTH-008 · Sprint: later', status: 'SUPERSEDED 2026-11-23 by T-0790 (decision on T-0785). Not built.', extra: [], row: 'later · SUPERSEDED by T-0790 (decision on T-0785), not built', want: 'superseded' },
  'T-1119': { title: 'A partial index for the drift sweep resume scan (migration card)', req: 'REQ-AUTH-008 · Sprint: later', status: 'open (scoped 2026-11-25). SCOPE ONLY: this card is a plan; the migration and the handoff request are written when the card is built.', extra: [], row: 'later · dark/before `auth.orgSso` is turned on', want: 'ready' },
};

function realFixture(ids) {
  const cards = {};
  const rows = [];
  for (const id of ids) {
    const r = REAL[id];
    cards[id] = card(id, { title: r.title, req: r.req, status: r.status, extra: r.extra, files: `${id.toLowerCase()}.ts` });
    rows.push(`| [${id}](${id}.md) | X | ${r.title} | REQ | ${r.row} |`);
  }
  return fixture(cards, rows);
}

test('status: the real cards that misled the autopilot classify as their prose says, ready excludes them', () => {
  const ids = Object.keys(REAL);
  const dir = realFixture(ids);
  try {
    const cards = loadCards(dir);
    const r = analyse(cards, { log: '' });
    for (const id of ids) assert.equal(cards.find((c) => c.id === id).classification.status, REAL[id].want, id);
    // T-0693, T-0723 and T-0739 depend on cards that are not in the fixture: their after list must not matter here.
    assert.deepEqual(r.ready.map((c) => c.id), ['T-1119']);
    assert.deepEqual(r.lanes.map((c) => c.id), ['T-1119']);
    assert.deepEqual(r.blocked.filter((b) => ids.includes(b.id)).map((b) => b.id), ['T-1162']);
    assert.deepEqual(r.held.map((h) => h.id), ['T-0693', 'T-0706', 'T-0707', 'T-0714', 'T-0723', 'T-0739']);
    const h = r.held.find((x) => x.id === 'T-0723');
    assert.equal(h.status, 'superseded');
    assert.equal(h.phrase, 'RESCOPED');
    assert.match(h.reason, /superseded.*RESCOPED/);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('status: the first STATUS line wins, not a later one', () => {
  const c = parseCard(card('T-0001', { status: 'KEEP, valid as written', extra: ['STATUS (2026-11-18): BLOCKED ON COUNSEL'] }));
  assert.equal(classify(c).status, 'ready');
  const d = parseCard(card('T-0002', { status: 'RESCOPED 2026-12-02 by ADR-019', extra: ['STATUS: open (sliced)'] }));
  assert.equal(classify(d).status, 'superseded');
});

test('status: title prefixes classify, and the status line may contradict a stale one only when it is done or decided', () => {
  const cases = [
    ['BLOCKED on D3 and ADR-006: ingest authorisations', 'blocked'],
    ['NEEDS OWNER DECISION: what ships in phase 1', 'needs-owner'],
    ['NEEDS OWNER AND COUNSEL DECISION: ambassador compensation', 'needs-owner'],
    ['OWNER DECISION: link-flow hardening', 'needs-owner'],
    ['WIRE OR DELETE: `canTransition` is test-only', 'needs-owner'],
    ['SCOPING: a card on a member sub-account', 'scoping'],
    ['SCOPING (P2): Crowded transaction ingest', 'scoping'],
    ['DEFERRED, scope marker only: what the v1 send wizard does not include', 'deferred'],
    ['DESIGN: replace provider-name branching in `registry.ts`', 'scoping'],
    ['Plain title that mentions blocked and design in lower case', 'ready'],
  ];
  for (const [title, want] of cases) {
    const c = parseCard(card('T-0001', { title }));
    assert.equal(classify(c).status, want, title);
    assert.equal(classify(c).evidence[0]?.source ?? 'none', want === 'ready' ? 'none' : 'title');
  }
  // A stale title on a decided card is not a hold: the card says nothing is left to build.
  const decided = parseCard(card('T-0002', { title: 'OWNER DECISION: link-flow hardening', status: 'decided (owner, 2026-12-02): options D + A for the pilot.' }));
  const r = analyse([decided], { log: '' });
  assert.deepEqual(r.ready, []);
  assert.deepEqual(r.held, []);
  assert.deepEqual(r.blocked, []);
});

test('status: every category from the STATUS line, with the matched phrase; SCOPE ONLY and SCOPED stay ready', () => {
  const cases = [
    ['SCOPING CARD, NOT BUILD-READY. WAITING ON CROWDED', 'blocked', 'WAITING'],
    ['SCOPING CARD, NOT BUILD-READY.', 'scoping', 'SCOPING'],
    ['BLOCKED on D2', 'blocked', 'BLOCKED'],
    ['(2026-11-18, ADR-018 option 2): BLOCKED on D2', 'blocked', 'BLOCKED'],
    ['SUPERSEDED 2026-11-23 by T-0790', 'superseded', 'SUPERSEDED'],
    ['open; folded into T-0900', 'superseded', 'folded into'],
    ['needs the OWNER DECISIONS below', 'needs-owner', 'OWNER DECISION'],
    ['RETIRE UNLESS fund holding is re-opened', 'needs-owner', 'RETIRE UNLESS'],
    ['open; needs-human', 'needs-owner', 'needs-human'],
    ['DEFERRED 2026-12-07 by the founder decision; no build work', 'deferred', 'DEFERRED'],
    ['open; still waiting for T-0709', 'blocked', 'still waiting'],
    ['open (scoped 2026-11-25). SCOPE ONLY: this card is a plan', 'ready', null],
    ['SCOPED 2026-11-25, spec only (no code)', 'ready', null],
    ['open (sliced).', 'ready', null],
  ];
  for (const [status, want, phrase] of cases) {
    const c = classify(parseCard(card('T-0001', { status })));
    assert.equal(c.status, want, status);
    assert.equal(c.evidence.find((e) => e.category === want)?.phrase ?? null, phrase, status);
  }
  assert.equal(classify(parseCard(card('T-0001', { status: null }))).status, 'ready', 'no STATUS line is ready');
});

test('status: the README index row classifies too, and its matched phrase is reported', () => {
  const rows = (cell) => parseIndex(`| Card | Family | Title | REQ | Status |\n|---|---|---|---|---|\n| [T-0001](T-0001.md) | X | t | REQ | ${cell} |\n| [T-0002](T-0002.md) | X | t | REQ | later · SCOPED, build-ready after T-1100 |\n`);
  const idx = rows('later · WAITING on Crowded');
  assert.equal(idx.get('T-0001'), 'later · WAITING on Crowded');
  assert.equal(idx.get('T-0002'), 'later · SCOPED, build-ready after T-1100');
  const cases = [
    ['later · WAITING on Crowded', 'blocked'],
    ['later · option 2: blocked on counsel, held', 'blocked'],
    ['later · held', 'deferred'],
    ['later · SCOPING, NOT BUILD-READY', 'scoping'],
    ['later (scoping, from T-0058 review)', 'scoping'],
    ['needs owner decision', 'needs-owner'],
    ['later · RETIRED by ADR-019', 'superseded'],
    ['later · SUPERSEDED by T-0790', 'superseded'],
    ['later · RESCOPED by ADR-019', 'superseded'],
    ['later · SCOPED, build-ready after T-1100', 'ready'],
    ['later · dark/before `auth.orgSso` is turned on', 'ready'],
    ['9', 'ready'],
  ];
  for (const [cell, want] of cases) {
    const c = { ...parseCard(card('T-0001')), index: cell };
    const k = classify(c);
    assert.equal(k.status, want, cell);
    if (want !== 'ready') assert.ok(k.evidence.every((e) => e.source === 'README'), cell);
  }
});

test('status: the strongest category wins across sources, in a fixed order', () => {
  const c = { ...parseCard(card('T-0001', { title: 'SCOPING: x', status: 'BLOCKED on D2' })), index: 'later · RESCOPED by ADR-019' };
  const k = classify(c);
  assert.equal(k.status, 'superseded');
  assert.deepEqual(k.evidence.map((e) => `${e.source}:${e.category}`), ['STATUS:blocked', 'title:scoping', 'README:superseded']);
  assert.deepEqual(classify(c), classify(c), 'deterministic');
});

test('status: T-0910 style, a card that says it was delivered with a merged planning PR is done, listed as delivered', () => {
  const c = parseCard(card('T-0910', { extra: ['Out of scope: the alert definitions. Delivered with the Sprint 9 planning PR.'], files: 'docs/runbooks/README.md' }));
  const r = analyse([c, parseCard(card('T-0911', { req: '— (after T-0910)' }))], { log: 'docs(plan): Sprint 9 cards, runbooks [T-0910]\n' });
  assert.deepEqual(r.ready.map((x) => x.id), ['T-0911']);
  assert.deepEqual(r.delivered.map((x) => x.id), ['T-0910']);
});

test('the CLI: blocked and held list one line per card with the phrase; ready and lanes drop them; --why prints the evidence', () => {
  const ids = Object.keys(REAL);
  const dir = realFixture(ids);
  const log = join(dir, 'log.txt');
  writeFileSync(log, 'feat(a): done [T-0001] (#3)\n');
  try {
    const run = (...args) => spawnSync(process.execPath, [GRAPH, ...args, '--tasks', dir, '--git-log', log], { encoding: 'utf8' });
    const lanes = run('lanes', '--max', '12');
    assert.equal(lanes.status, 0, lanes.stderr);
    assert.match(lanes.stdout, /T-1119/);
    for (const id of ids.filter((x) => x !== 'T-1119')) assert.doesNotMatch(lanes.stdout, new RegExp(`${id}[ \\[]`), id);
    const held = run('held');
    assert.equal(held.status, 0, held.stderr);
    const lines = held.stdout.split('\n').filter((l) => /^T-\d{4}/.test(l));
    assert.equal(lines.length, 6);
    assert.match(lines.find((l) => l.startsWith('T-0693')), /superseded: "SUPERSEDED" in STATUS/);
    const blocked = run('blocked');
    assert.match(blocked.stdout, /T-1162 blocked: "WAITING" in STATUS/);
    const json = JSON.parse(run('ready', '--json').stdout);
    assert.deepEqual(json.ready.map((c) => c.id), ['T-1119']);
    assert.equal(json.held.length, 6);
    const why = run('--why', 'T-0723');
    assert.equal(why.status, 0, why.stderr);
    assert.match(why.stdout, /T-0723: superseded/);
    assert.match(why.stdout, /STATUS: .*RESCOPED/);
    assert.match(why.stdout, /README: .*RESCOPED/);
    assert.match(why.stdout, /ignored later STATUS line|first STATUS line wins/);
    const ok = run('--why', 'T-1119');
    assert.match(ok.stdout, /T-1119: ready/);
    const nope = run('--why', 'T-9999');
    assert.notEqual(nope.status, 0);
    assert.match(nope.stderr, /no such card/);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

const BODY = {
  // Real card bodies (shortened): no STATUS line, the hold sits in prose.
  'T-0066': { title: 'A member who has not accepted the current terms is stopped at money routes (behind a flag)', extra: ['Test first: T-0061 lets a member see and accept the documents. **Decision for the owner before coding:** `LegalService.pending` reports every document as `first`, so an unconditional gate would stop every member.', 'Out of scope: the consent screen (T-0062). Stop and ask on conflict with the spec.'], status: null },
  'T-0076': { title: 'The staging deploy record the prod gate reads cannot be written by a pull request job', extra: ['Out of scope: the break-glass role. Scoping card, not built: stop and ask on conflict with the spec.'], status: null },
};

test('status: a hold phrase in the card body keeps the card out of ready (T-0066, T-0076)', () => {
  for (const [id, b] of Object.entries(BODY)) {
    const c = parseCard(card(id, { title: b.title, extra: b.extra, status: b.status }));
    const k = classify(c);
    assert.notEqual(k.status, 'ready', id);
    assert.ok(k.evidence.every((e) => e.source === 'body'), id);
  }
  assert.equal(classify(parseCard(card('T-0066', { title: 'x', extra: BODY['T-0066'].extra, status: null }))).evidence[0].phrase, 'Decision for the owner');
  const phrases = [
    ['Scoping card, not built.', 'scoping'],
    ['Decision for the owner before coding.', 'needs-owner'],
    ['Stop and ask before you build this.', 'needs-owner'],
    ['NOT build-ready until the counsel answers.', 'scoping'],
    ['WAITING ON Crowded for the field list.', 'blocked'],
  ];
  for (const [line, want] of phrases) assert.equal(classify(parseCard(card('T-0001', { extra: [line] }))).status, want, line);
  // The boilerplate every card ends with is not a hold.
  assert.equal(classify(parseCard(card('T-0001', { extra: ['Out of scope: x. Stop and ask on conflict with the spec.'] }))).status, 'ready');
  // A built or decided STATUS line outranks body prose written before the build.
  for (const status of ['built (PR pending); the first slice', 'DONE 2026-11-22', 'decided (owner, 2026-12-02): option A', 'BUILT (branch `claude/x`)']) {
    assert.equal(classify(parseCard(card('T-0001', { status, extra: ['Decision for the owner before coding.'] }))).status, 'ready', status);
  }
});

test('status: T-0066 and T-0076 are held, T-1119 is ready, in one fixture', () => {
  const cards = { ...Object.fromEntries(Object.entries(BODY).map(([id, b]) => [id, card(id, { title: b.title, extra: b.extra, status: b.status, files: `${id}.ts` })])), 'T-1119': card('T-1119', { title: REAL['T-1119'].title, status: REAL['T-1119'].status, files: 'db/x.sql' }) };
  const dir = fixture(cards);
  try {
    const r = analyse(loadCards(dir), { log: '' });
    assert.deepEqual(r.ready.map((c) => c.id), ['T-1119']);
    assert.deepEqual(r.held.map((h) => h.id), ['T-0066', 'T-0076']);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('done by prose (decided, done, delivered) never overrides a README hold or an unmet after', () => {
  const rows = (id, cell) => `| [${id}](${id}.md) | X | t | REQ | ${cell} |`;
  const cards = {
    'T-0001': card('T-0001'),
    'T-0002': card('T-0002', { status: 'decided (owner, 2026-12-02): option A' }),
    'T-0003': card('T-0003', { status: 'decided (owner, 2026-12-02): option A' }),
    'T-0004': card('T-0004', { req: '— (after T-0001)', status: 'decided (owner, 2026-12-02): option A' }),
    'T-0005': card('T-0005', { extra: ['Delivered with the Sprint 9 planning PR.'] }),
    'T-0006': card('T-0006', { req: '— (after T-0099)', extra: ['Delivered with the Sprint 9 planning PR.'] }),
    'T-0007': card('T-0007', { req: '— (after T-0002)' }),
    'T-0008': card('T-0008', { req: '— (after T-0003)' }),
    'T-0009': card('T-0009', { req: '— (after T-0004)' }),
    'T-0010': card('T-0010', { status: 'done 2026-11-22 (built)' }),
  };
  const dir = fixture(cards, [rows('T-0003', 'later · option 2: blocked on counsel, held'), rows('T-0005', 'later · WAITING on Crowded'), rows('T-0010', 'later · RESCOPED by ADR-019')]);
  try {
    const r = analyse(loadCards(dir), { log: '' });
    assert.deepEqual(r.delivered.map((c) => c.id), [], 'T-0005 is on hold in the README, T-0006 has an unmet after');
    // T-0002 is decided (done): T-0007 is ready. T-0003 is held by the README, so it is not done and T-0008 waits.
    // T-0004 is decided but after T-0001 (not done), so it is not done and T-0009 waits.
    assert.deepEqual(r.ready.map((c) => c.id), ['T-0001', 'T-0007']);
    const why = Object.fromEntries([...r.blocked, ...r.held].map((b) => [b.id, b.reason]));
    assert.match(why['T-0003'], /blocked/);
    assert.match(why['T-0008'], /after T-0003/);
    assert.match(why['T-0009'], /after T-0004/);
    assert.match(why['T-0010'], /superseded/);
    // Once T-0001 merges, T-0004 and then T-0009 follow.
    const later = analyse(loadCards(dir), { log: 'feat(x): y [T-0001] (#5)\n' });
    assert.deepEqual(later.ready.map((c) => c.id), ['T-0007', 'T-0009']);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('a Delivered with line that is not a planning or spec PR does not mark the card done', () => {
  for (const line of ['Delivered with the build PR of T-0911.', 'Delivered with PR #12, the code change.', 'Delivered with the Sprint 9 planning work, merged later.']) {
    const c = parseCard(card('T-0001', { extra: [line] }));
    assert.equal(c.delivered, false, line);
    assert.deepEqual(analyse([c], { log: '' }).ready.map((x) => x.id), ['T-0001'], line);
  }
  assert.equal(parseCard(card('T-0001', { extra: ['Delivered with the Sprint 9 planning PR.'] })).delivered, true);
  assert.equal(parseCard(card('T-0001', { extra: ['Delivered with the spec PR (#430).'] })).delivered, true);
});

test('the --json shape: blocked excludes held cards; held and delivered are new', () => {
  const dir = fixture({ 'T-0001': card('T-0001', { status: 'BLOCKED on D2' }), 'T-0002': card('T-0002', { status: 'RESCOPED 2026-12-02 by ADR-019' }), 'T-0003': card('T-0003', { req: '— (after T-0001)' }), 'T-0004': card('T-0004', { extra: ['Delivered with the spec PR.'] }) });
  try {
    const out = JSON.parse(spawnSync(process.execPath, [GRAPH, 'ready', '--json', '--tasks', dir, '--git-log', '/dev/null'], { encoding: 'utf8' }).stdout);
    assert.deepEqual(Object.keys(out), ['ready', 'lanes', 'blocked', 'held', 'delivered', 'inferredDone']);
    assert.deepEqual(out.blocked.map((b) => b.id), ['T-0001', 'T-0003']);
    assert.deepEqual(out.held.map((h) => [h.id, h.status, h.phrase, h.source]), [['T-0002', 'superseded', 'RESCOPED', 'STATUS']]);
    assert.deepEqual(out.delivered, ['T-0004']);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

// T-1653: `stale` lists cards whose STATUS or README row still says the PR is pending, open or a draft after the merge
// is in the log; a card SLICED into children is done when its children are, never ready.
const row = (id, status) => `| [${id}](${id}.md) | SETUP | Title of ${id} | — | later · ${status} |`;
const MERGED = 'feat(x): y [T-0001] (#12)\n';
const runGraph = (dir, log, ...args) => {
  const file = join(dir, 'log.txt');
  writeFileSync(file, log);
  return spawnSync(process.execPath, [GRAPH, ...args, '--tasks', dir, '--git-log', file], { encoding: 'utf8' });
};
const staleIds = (dir, log) => analyse(loadCards(dir), { log }).stale;

test('S1 stale: a "PR pending" card whose merge is in the log is listed with the merge subject\'s (#N); a slicing merge alone is not a merge', () => {
  const dir = fixture({ 'T-0001': card('T-0001', { status: 'BUILT 2026-12-08, PR pending' }) });
  try {
    const stale = staleIds(dir, `docs(tasks): cut cards [T-0001] (#11)\n${MERGED}`);
    assert.deepEqual(stale.map((s) => [s.id, s.pr, s.hits.map((h) => [h.source, h.phrase])]), [['T-0001', 12, [['STATUS', 'PR pending']]]]);
    assert.deepEqual(staleIds(dir, 'docs(tasks): cut cards [T-0001] (#11)\nspec: more cards [T-0001] (#13)\n'), []);
    const cli = runGraph(dir, `${MERGED}`, 'stale');
    assert.equal(cli.status, 0, cli.stderr);
    assert.match(cli.stdout, /^stale \(1\):$/m);
    assert.match(cli.stdout, /^T-0001 {2}STATUS {2}"PR pending" {2}merged as \(#12\)$/m);
    // The lowest PR number of the card's code merges is the one reported, whatever the log order.
    assert.equal(staleIds(dir, 'fix(x): later follow-up [T-0001] (#40)\nfeat(x): y [T-0001] (#12)\n')[0].pr, 12);
    // A merge with no (#N) is still a merge.
    assert.equal(staleIds(dir, 'feat(x): y [T-0001]\n')[0].pr, null);
    assert.match(runGraph(dir, 'feat(x): y [T-0001]\n', 'stale').stdout, /merged \(no PR number\)/);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('S2 stale: the README cell form, the "PR open" form and the draft form are each listed, from their own source', () => {
  const dir = fixture(
    {
      'T-0001': card('T-0001', { status: 'BUILT 2026-12-08 (#12)' }),
      'T-0002': card('T-0002', { status: 'BUILT 2026-12-16 (#83, draft)' }),
      'T-0003': card('T-0003', { status: 'PR open (#5)' }),
      'T-0004': card('T-0004', { status: 'BUILT 2026-12-08, PR pending' }),
    },
    [row('T-0001', 'BUILT, PR pending'), row('T-0002', 'BUILT 2026-12-16 (#83)'), row('T-0004', 'BUILT 2026-12-08, PR pending')],
  );
  try {
    const log = ['feat(a): a [T-0001] (#12)', 'feat(b): b [T-0002] (#83)', 'feat(c): c [T-0003] (#5)', 'feat(d): d [T-0004] (#6)'].join('\n');
    const stale = staleIds(dir, log);
    const by = Object.fromEntries(stale.map((s) => [s.id, s.hits.map((h) => `${h.source}:${h.phrase}`)]));
    assert.deepEqual(by, { 'T-0001': ['README:PR pending'], 'T-0002': ['STATUS:(#83, draft'], 'T-0003': ['STATUS:PR open'], 'T-0004': ['STATUS:PR pending', 'README:PR pending'] });
    const text = runGraph(dir, log, 'stale').stdout;
    assert.match(text, /^T-0001 {2}README {2}"PR pending" {2}merged as \(#12\)$/m);
    assert.match(text, /^T-0002 {2}STATUS {2}"\(#83, draft" {2}merged as \(#83\)$/m);
    assert.match(text, /^T-0004 {2}STATUS\+README /m);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('S3 stale: a card with a PR number is not listed, nor is "PR pending" with no merge in the log, nor a Was: tail', () => {
  const dir = fixture(
    {
      'T-0001': card('T-0001', { status: 'BUILT 2026-12-08 (#12)' }),
      'T-0002': card('T-0002', { status: 'BUILT 2026-12-08, PR pending' }),
      'T-0003': card('T-0003', { status: 'BUILT 2026-12-16 (#14). Was: BUILT, PR pending' }),
    },
    [row('T-0003', 'BUILT (#14). Was: PR open')],
  );
  try {
    assert.deepEqual(staleIds(dir, 'feat(a): a [T-0001] (#12)\nfeat(c): c [T-0003] (#14)\n'), []);
    const cli = runGraph(dir, 'feat(a): a [T-0001] (#12)\n', 'stale');
    assert.match(cli.stdout, /^stale \(0\):$/m);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('S4 stale: --check exits 1 with a stale card and 0 without; --json has one object per stale card; the other commands ignore stale cards', () => {
  const dir = fixture({ 'T-0001': card('T-0001', { status: 'BUILT, PR pending' }), 'T-0002': card('T-0002', { status: 'BUILT (#9, draft)' }), 'T-0003': card('T-0003', { status: 'BUILT (#10)' }) });
  try {
    const log = 'feat(a): a [T-0001] (#12)\nfeat(b): b [T-0002] (#9)\nfeat(c): c [T-0003] (#10)\n';
    const checked = runGraph(dir, log, 'stale', '--check');
    assert.equal(checked.status, 1);
    assert.match(checked.stdout, /^T-0001 /m, 'the list is still printed');
    const plain = runGraph(dir, log, 'stale');
    assert.equal(plain.status, 0, 'without --check the command only lists');
    const json = runGraph(dir, log, 'stale', '--json');
    assert.equal(json.status, 0, json.stderr);
    const out = JSON.parse(json.stdout);
    assert.ok(Array.isArray(out));
    assert.deepEqual(out.map((s) => [s.id, s.pr]), [['T-0001', 12], ['T-0002', 9]]);
    assert.deepEqual(out[0].hits, [{ source: 'STATUS', phrase: 'PR pending' }]);
    const both = runGraph(dir, log, 'stale', '--check', '--json');
    assert.equal(both.status, 1, '--check with --json still exits 1');
    assert.equal(JSON.parse(both.stdout).length, 2);
    const bothClean = runGraph(dir, 'feat(c): c [T-0003] (#10)\n', 'stale', '--check', '--json');
    assert.equal(bothClean.status, 0, bothClean.stderr);
    assert.deepEqual(JSON.parse(bothClean.stdout), []);
    const clean = runGraph(dir, 'feat(c): c [T-0003] (#10)\n', 'stale', '--check');
    assert.equal(clean.status, 0, clean.stderr);
    assert.match(clean.stdout, /^stale \(0\):$/m);
    const bad = spawnSync(process.execPath, [GRAPH, 'ready', '--check', '--tasks', dir, '--git-log', '/dev/null'], { encoding: 'utf8' });
    assert.notEqual(bad.status, 0, '--check belongs to stale');
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('S4b stale: --why prints the stale evidence and the merge', () => {
  const dir = fixture({ 'T-0001': card('T-0001', { status: 'BUILT, PR pending' }), 'T-0002': card('T-0002', { status: 'BUILT (#10)' }) });
  try {
    const why = runGraph(dir, MERGED, '--why', 'T-0001');
    assert.equal(why.status, 0, why.stderr);
    assert.match(why.stdout, /^stale: STATUS "PR pending", merged as \(#12\)$/m);
    assert.match(runGraph(dir, MERGED, '--why', 'T-0002').stdout, /^stale: no$/m);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('S5 sliced: a parent SLICED into children is done when every child is, held (naming the open ones) otherwise, and never ready', () => {
  const parent = (status) => ({
    'T-0010': card('T-0010', { status, files: 'p.ts' }),
    'T-0011': card('T-0011', { files: 'a.ts' }),
    'T-0012': card('T-0012', { files: 'b.ts' }),
    'T-0013': card('T-0013', { files: 'c.ts' }),
  });
  const dir = fixture({ ...parent('SLICED 2026-12-07 into T-0011 to T-0013 (build cards below).'), 'T-0014': card('T-0014', { req: '— (after T-0010)', files: 'd.ts' }) });
  try {
    const all = ['feat(a): a [T-0011] (#1)', 'feat(b): b [T-0012] (#2)', 'feat(c): c [T-0013] (#3)'].join('\n');
    const done = analyse(loadCards(dir), { log: all });
    assert.ok(!done.ready.some((c) => c.id === 'T-0010') && !done.held.some((h) => h.id === 'T-0010') && !done.blocked.some((b) => b.id === 'T-0010'));
    assert.deepEqual(done.ready.map((c) => c.id), ['T-0014'], 'a card after the done parent is ready');
    assert.deepEqual(done.slicedDone, ['T-0010']);

    const open = analyse(loadCards(dir), { log: 'feat(a): a [T-0011] (#1)\nfeat(b): b [T-0012] (#2)\n' });
    assert.ok(!open.ready.some((c) => c.id === 'T-0010'), 'never ready');
    assert.deepEqual(open.held.filter((h) => h.id === 'T-0010').map((h) => [h.status, h.reason]), [['sliced', 'sliced: T-0013 not done']]);
    assert.ok(open.blocked.some((b) => b.id === 'T-0014'), 'a card after the held parent waits');
    assert.deepEqual(open.slicedDone, []);

    const none = analyse(loadCards(dir), { log: '' });
    assert.match(none.held.find((h) => h.id === 'T-0010').reason, /T-0011, T-0012, T-0013 not done/);

    const cli = runGraph(dir, 'feat(a): a [T-0011] (#1)\nfeat(b): b [T-0012] (#2)\n', 'held');
    assert.match(cli.stdout, /^T-0010 sliced: T-0013 not done /m);
    const ready = runGraph(dir, 'feat(a): a [T-0011] (#1)\n', 'ready');
    assert.doesNotMatch(ready.stdout, /^T-0010 /m);
    const why = runGraph(dir, 'feat(a): a [T-0011] (#1)\nfeat(b): b [T-0012] (#2)\n', '--why', 'T-0010');
    assert.match(why.stdout, /^T-0010: sliced/m);
    assert.match(why.stdout, /T-0011 done/);
    assert.match(why.stdout, /T-0013 not done/);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('S5b sliced: the child list forms, a child done by its own STATUS, a chain of parents, and the cases that keep today\'s class', () => {
  const kids = (c) => parseCard(`# T-0020 [SETUP] P\nREQ: — · Sprint: 1\nSTATUS: ${c}\nFiles: a.ts\n`).children;
  assert.deepEqual(kids('SLICED 2026-12-07 into T-0021 to T-0023 (build cards below). Design scouted.'), ['T-0021', 'T-0022', 'T-0023']);
  assert.deepEqual(kids('SLICED 2026-12-09 into T-0021, T-0023 and T-0025. T-0099 is merged.'), ['T-0021', 'T-0023', 'T-0025']);
  assert.deepEqual(kids('SLICED 2026-12-10 (review applied) into six build cards: [T-0031](T-0031.md), [T-0032](T-0032.md). T-0001 is merged. Was: SCOPING CARD'), ['T-0031', 'T-0032']);
  assert.deepEqual(kids('SLICED 2026-12-07 into T-0021..T-0022; later'), ['T-0021', 'T-0022']);
  assert.deepEqual(kids('SLICED 2026-12-16'), []);
  assert.equal(kids('BUILT 2026-12-16 (#3). Was: SLICED into T-0021 to T-0022'), null, 'only a first STATUS line that starts with SLICED');

  // A parent that names itself is not its own child.
  assert.deepEqual(parseCard('# T-0010 [SETUP] P\nREQ: — · Sprint: 1\nSTATUS: SLICED 2026-12-07 into T-0011, built after T-0010\nFiles: a.ts\n').children, ['T-0011']);
  assert.deepEqual(parseCard('# T-0010 [SETUP] P\nREQ: — · Sprint: 1\nSTATUS: SLICED 2026-12-07 into T-0010\nFiles: a.ts\n').children, []);

  // A SLICED line with no child is warned about while its card is open, and not once its merge is in the log.
  const noKids = fixture({ 'T-0001': card('T-0001', { status: 'SLICED 2026-12-16' }), 'T-0002': card('T-0002', { status: 'SLICED 2026-12-16' }), 'T-0003': card('T-0003', { status: 'SLICED 2026-12-07 into T-0003' }) });
  try {
    const warnings = [];
    analyse(loadCards(noKids, (m) => warnings.push(m)), { log: 'feat(x): y [T-0002] (#4)\n', warn: (m) => warnings.push(m) });
    assert.equal(warnings.length, 2, warnings.join('\n'));
    assert.match(warnings[0], /T-0001.*SLICED.*no child/);
    assert.match(warnings[1], /T-0003.*SLICED.*no child/);
    const cli = runGraph(noKids, 'feat(x): y [T-0002] (#4)\n', 'ready');
    assert.match(cli.stderr, /T-0001/);
    assert.doesNotMatch(cli.stderr, /T-0002/);
  } finally {
    rmSync(noKids, { recursive: true });
  }

  const dir = fixture({
    'T-0001': card('T-0001', { status: 'SLICED 2026-12-07 into T-0002 to T-0003.' }),
    'T-0002': card('T-0002', { status: 'SLICED 2026-12-07 into T-0004.' }),
    'T-0003': card('T-0003', { status: 'DONE 2026-12-08' }),
    'T-0004': card('T-0004'),
    'T-0005': card('T-0005', { status: 'SLICED 2026-12-16' }),
    'T-0006': card('T-0006', { status: 'SLICED 2026-12-08 into T-0004 (folded into that build card; this card is not built itself).' }),
    'T-0007': card('T-0007', { status: 'SLICED 2026-12-08 into T-0008 and T-0099.' }),
    'T-0008': card('T-0008', { status: 'DONE 2026-12-08' }),
  });
  try {
    const open = analyse(loadCards(dir), { log: '' });
    assert.deepEqual(open.held.filter((h) => h.status === 'sliced').map((h) => [h.id, h.reason]), [
      ['T-0001', 'sliced: T-0002 not done'],
      ['T-0002', 'sliced: T-0004 not done'],
      ['T-0007', 'sliced: T-0099 (no such card) not done'],
    ]);
    assert.ok(open.held.some((h) => h.id === 'T-0006' && h.status === 'superseded'), '"folded into" keeps the superseded class');
    assert.ok(open.ready.some((c) => c.id === 'T-0005'), 'a SLICED line with no child stays as today');

    const closed = analyse(loadCards(dir), { log: 'feat(x): y [T-0004] (#7)\n' });
    assert.deepEqual(closed.slicedDone, ['T-0001', 'T-0002']);
    assert.ok(!closed.ready.some((c) => c.id === 'T-0001' || c.id === 'T-0002'), 'a chain resolves through the grandchild');
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('S6 stale: the CLI smoke on the real tree runs and prints a count (no assertion on the count)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cards-graph-log-'));
  try {
    writeFileSync(join(dir, 'log.txt'), '');
    const real = spawnSync(process.execPath, [GRAPH, 'stale', '--tasks', REAL_TASKS, '--git-log', join(dir, 'log.txt')], { encoding: 'utf8' });
    assert.equal(real.status, 0, real.stderr);
    assert.match(real.stdout, /^stale \(\d+\):/m);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

// T-1655: a stale card is a warning, never a failure, so an unrelated PR cannot turn red on one. `staleWarnings` turns
// the JSON of `stale --json` into the lines the real-tree test prints; `stale --check` is for a person or a status PR.
/** One printed line per stale card: `graph: stale T-0001  STATUS+README  "PR pending"  merged as (#12)`. Warnings only. */
function staleWarnings(stale) {
  return stale.map((s) => {
    const phrases = [...new Set(s.hits.map((h) => h.phrase))].map((p) => `"${p}"`).join(', ');
    const merged = s.pr === null ? 'merged (no PR number)' : `merged as (#${s.pr})`;
    return `graph: stale ${s.id}  ${s.hits.map((h) => h.source).join('+')}  ${phrases}  ${merged}`;
  });
}

test('W1 stale warnings: one stale card is named in the warning list, and a test that only prints still passes', () => {
  const dir = fixture({ 'T-0001': card('T-0001', { status: 'BUILT 2026-12-08, PR pending' }), 'T-0002': card('T-0002', { status: 'BUILT 2026-12-08 (#13)' }) });
  try {
    const cli = runGraph(dir, MERGED + 'feat(x): z [T-0002] (#13)\n', 'stale', '--json');
    assert.equal(cli.status, 0, cli.stderr);
    const warnings = staleWarnings(JSON.parse(cli.stdout));
    assert.deepEqual(warnings, ['graph: stale T-0001  STATUS  "PR pending"  merged as (#12)']);
    assert.equal(staleWarnings([]).length, 0);
    // The warning is printed and is not an assertion: nothing here throws for a non-empty list.
    for (const w of warnings) console.warn(w);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('W2 stale warnings: the real tree prints each stale card as a warning and never fails on one (it still fails if graph.mjs crashes or its JSON shape changes)', (t) => {
  const git = (...args) => spawnSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const shallow = git('rev-parse', '--is-shallow-repository');
  if (shallow.status !== 0) return t.skip('graph: stale check skipped: not inside a git repository');
  if (shallow.stdout.trim() === 'true') return t.skip('graph: stale check skipped: shallow clone, merged cards are hidden (git fetch --unshallow)');
  const log = git('log', '--format=%s', 'HEAD');
  if (log.status !== 0) return t.skip('graph: stale check skipped: git log failed');
  const dir = mkdtempSync(join(tmpdir(), 'cards-graph-real-'));
  try {
    writeFileSync(join(dir, 'log.txt'), log.stdout);
    const real = spawnSync(process.execPath, [GRAPH, 'stale', '--json', '--tasks', REAL_TASKS, '--git-log', join(dir, 'log.txt')], { encoding: 'utf8' });
    assert.equal(real.status, 0, real.stderr);
    const stale = JSON.parse(real.stdout);
    assert.ok(Array.isArray(stale));
    for (const s of stale) {
      assert.match(s.id, /^T-\d{4}$/);
      assert.ok(Array.isArray(s.hits) && s.hits.length > 0);
      assert.ok(s.pr === null || Number.isInteger(s.pr));
    }
    // Warnings only: `graph: stale T-NNNN ...` lines on stderr, one per card; the count is never asserted.
    for (const w of staleWarnings(stale)) console.warn(w);
    if (stale.length > 0) console.warn(`graph: ${stale.length} stale card(s); set them right in the next status PR (node tools/cards/graph.mjs stale --git-log <file>)`);
  } finally {
    rmSync(dir, { recursive: true });
  }
});
