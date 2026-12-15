// T-1574: tools/public-text.mjs fails CI on new account ids, ARNs, internal hostnames and gap or
// credential-location phrases in tracked files. Fixtures live in a temp git repository. Every planted value is
// assembled at run time from short parts, so this file holds no real-looking id, ARN or host of its own.
// Node only: `node --test tools/public-text.test.mjs`.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const TOOL = join(ROOT, 'tools/public-text.mjs');
const REAL_ALLOW = join(ROOT, 'tools/public-text-allow.json');
const ALLOW = 'tools/public-text-allow.json';
const RULES = ['account-id', 'arn-account', 'credential-location', 'gap-phrase', 'internal-host'];

const j = (...parts) => parts.join('');
const ACC = j('9876', '5432', '1098'); // a 12-digit id that is not a fixture
const ACC2 = j('8765', '4321', '0987');
const HOST = j('db1.cluster-abc.eu-west-1.', 'rds', '.amazonaws.com');
const PRIVATE_IP = j('10.', '0.', '12.', '7');
const GAP = 'The risk is accepted for now.';
const CRED = 'The root password is kept in a drawer.';

const dirs = [];
test.after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));

// files: { path: text }. allow: the allow file's object (or undefined for none).
function repo(files, allow = { allow: [], baseline: {} }) {
  const dir = mkdtempSync(join(tmpdir(), 'public-text-'));
  dirs.push(dir);
  execFileSync('git', ['init', '-q'], { cwd: dir, env: cleanEnv() });
  const put = (p, text) => {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), text);
  };
  for (const [p, text] of Object.entries(files)) put(p, text);
  if (allow !== undefined) put(ALLOW, `${JSON.stringify(allow, null, 2)}\n`);
  execFileSync('git', ['add', '-A'], { cwd: dir, env: cleanEnv() });
  return dir;
}

function run(dir, args = []) {
  const r = spawnSync(process.execPath, [TOOL, ...args], { cwd: dir, encoding: 'utf8', env: cleanEnv() });
  return { status: r.status, out: `${r.stdout}${r.stderr}`, stdout: r.stdout, stderr: r.stderr };
}

// `--list` as a sorted array of "file:line rule" lines.
const list = (dir, args = []) => {
  const r = run(dir, ['--list', ...args]);
  assert.equal(r.status, 0, r.out);
  return r.stdout.split('\n').filter(Boolean).sort();
};

const zeros = Object.fromEntries(RULES.map((r) => [r, 0]));

test('TST-PUB-050: each rule fires on a planted line, seen through --list without the matched text', () => {
  const dir = repo({
    'a.txt': `account ${ACC} here\n`,
    'b.json': `{"role": "${j('arn', ':aws:iam::')}${ACC2}:role/x"}\n`,
    'c.md': `see ${HOST} and ${PRIVATE_IP} now\n`,
    'd.md': `line one\n${GAP}\n`,
    'e.md': `${CRED}\n`,
  });
  const lines = list(dir);
  assert.deepEqual(lines, [
    'a.txt:1 account-id',
    'b.json:1 arn-account',
    'c.md:1 internal-host',
    'c.md:1 internal-host',
    'd.md:2 gap-phrase',
    'e.md:1 credential-location',
  ]);
  // An id inside an ARN is the arn-account rule's hit alone, never counted twice.
  assert.ok(!lines.includes('b.json:1 account-id'));
  const all = lines.join('\n');
  for (const secret of [ACC, ACC2, HOST, PRIVATE_IP, 'drawer', 'accepted']) assert.ok(!all.includes(secret), 'list leaked text');
});

test('TST-PUB-050: more shapes of each rule fire, and prose that only names the topics does not', () => {
  const hits = (text, file = 'x.md') => list(repo({ [file]: `${text}\n` })).map((l) => l.split(' ')[1]);
  assert.deepEqual(hits(`ECR ${ACC}.dkr.ecr.eu-west-1.amazonaws.com/img`, 'x.txt'), ['account-id']);
  assert.deepEqual(hits(`arn:aws-cn:s3::${ACC}:bucket`, 'x.tf'), ['arn-account']);
  for (const h of [
    j('lb-1.eu-west-1.', 'elb', '.amazonaws.com'),
    j('cache-1.abc.0001.euw1.', 'cache', '.amazonaws.com'),
    j('ip-10-1-2-3.eu-west-1.', 'compute', '.internal'),
    j('ledger.', 'internal'),
    '172.16.4.9',
    '192.168.1.20',
  ]) {
    assert.deepEqual(hits(`host ${h}`), ['internal-host'], h);
  }
  for (const g of [
    'This finding is open.',
    'The gap remains unresolved.',
    'We accept the risk.',
    'There is no rate limiting in place.',
    'Encryption is not enforced on the queue.',
    'This is an accepted risk.',
  ]) {
    assert.deepEqual(hits(g), ['gap-phrase'], g);
  }
  for (const c of [
    'The recovery code is stored in a safe.',
    'A copy of the signing key sits on a laptop.',
    'The API token was saved on a shared drive.',
  ]) {
    assert.deepEqual(hits(c), ['credential-location'], c);
  }
  for (const ok of [
    'Cards and docs state what the code does; open risks, security findings and owner decisions go elsewhere.',
    'Secret names are fine.',
    'The test fails if a row is missing.',
    'A public host such as example.com and 8.8.8.8 and 10.2 are fine.',
  ]) {
    assert.deepEqual(hits(ok), [], ok);
  }
});

test('TST-PUB-051: fixtures pass: UUID tail, repeated digits, 123456789012, E.164 phone digits, a 64-hex digest', () => {
  const digest = `${'f'.repeat(26)}123456789012${'e'.repeat(26)}`;
  assert.equal(digest.length, 64);
  const dir = repo({
    'f.txt': [
      '0192f3a4-5b6c-7d8e-9f01-123456789012',
      '111111111111',
      '123456789012',
      '000000000001',
      '+972501234567',
      '972501234567',
      digest,
      'arn:aws:iam::123456789012:root',
      'arn:aws:iam::111111111111:role/x',
      '1234567890123 and 12345678901',
      'price 0.123456789012',
    ].join('\n'),
  });
  assert.deepEqual(list(dir), []);
  const r = run(dir);
  assert.equal(r.status, 0, r.out);
});

test('TST-PUB-052: internal-host, gap-phrase and credential-location fire in .md only; a CIDR in a .tf passes', () => {
  const text = `${HOST}\n${PRIVATE_IP}\n${GAP}\n${CRED}\n`;
  const dir = repo({
    'notes.md': text,
    'notes.txt': text,
    'main.tf': 'cidr_blocks = ["10.0.0.0/16"]\nprivate = "10.0.12.7"\n',
    'a.test.mjs': `const cidr = '172.16.0.0/12'; // ${GAP}\n`,
  });
  const lines = list(dir);
  assert.deepEqual(
    lines.map((l) => l.split(':')[0]),
    ['notes.md', 'notes.md', 'notes.md', 'notes.md'],
  );
  assert.deepEqual(
    [...new Set(lines.map((l) => l.split(' ')[1]))].sort(),
    ['credential-location', 'gap-phrase', 'internal-host'],
  );
});

test('TST-PUB-053: an allow entry needs a reason; an entry without one fails the run', () => {
  const files = { 'a.txt': `account ${ACC}\n` };
  const entry = { path: 'a.txt', rule: 'account-id' };
  for (const bad of [{ ...entry }, { ...entry, reason: '' }, { ...entry, reason: '   ' }]) {
    const r = run(repo(files, { allow: [bad], baseline: zeros }));
    assert.notEqual(r.status, 0);
    assert.match(r.out, /reason/i);
    assert.ok(!r.out.includes(ACC));
  }
  // With a reason the hit is exempt and the run passes against a zero baseline.
  const ok = run(repo(files, { allow: [{ ...entry, reason: 'a fixture of this test' }], baseline: zeros }));
  assert.equal(ok.status, 0, ok.out);
  // Rule `*` exempts every rule for a path; a glob exempts a directory.
  const dir = repo(
    { 'docs/x.md': `${GAP}\n${ACC}\n`, 'docs/deep/y.md': `${GAP}\n` },
    { allow: [{ path: 'docs/**', rule: '*', reason: 'describes the lint rules' }], baseline: zeros },
  );
  assert.equal(run(dir).status, 0);
  // An unknown rule name is refused too: a typo would exempt nothing and hide the intent.
  const typo = run(repo(files, { allow: [{ path: 'a.txt', rule: 'no-such-rule', reason: 'x' }], baseline: zeros }));
  assert.notEqual(typo.status, 0);
});

test('TST-PUB-094: a total above its baseline fails; equal passes; below passes and leaves the baseline alone', () => {
  const files = { 'one.txt': `${ACC} and ${ACC2}\n`, 'two.md': `${GAP}\n` };
  const withBase = (n) => ({ allow: [], baseline: { ...zeros, 'account-id': n, 'gap-phrase': 1 } });

  const up = run(repo(files, withBase(1)));
  assert.equal(up.status, 1, up.out);
  assert.match(up.out, /account-id/);
  assert.match(up.out, /\b2\b/);
  assert.match(up.out, /\b1\b/);
  assert.ok(!/gap-phrase/.test(up.out), 'a rule that did not rise is not named');
  for (const leak of [ACC, ACC2, 'one.txt', 'two.md', 'accepted']) assert.ok(!up.out.includes(leak), `output leaked ${leak}`);

  const same = run(repo(files, withBase(2)));
  assert.equal(same.status, 0, same.out);

  const dir = repo(files, withBase(5));
  const before = readFileSync(join(dir, ALLOW), 'utf8');
  const below = run(dir);
  assert.equal(below.status, 0, below.out);
  assert.equal(readFileSync(join(dir, ALLOW), 'utf8'), before);

  // A rule with no baseline entry counts from zero.
  const none = run(repo(files, { allow: [], baseline: {} }));
  assert.equal(none.status, 1);
  assert.match(none.out, /account-id/);
  assert.match(none.out, /gap-phrase/);
});

test('TST-PUB-095: --baseline writes exactly one total per rule and no path or text, and only ever lowers', () => {
  const files = { 'one.txt': `${ACC} and ${ACC2}\n`, 'two.md': `${GAP}\n${CRED}\n` };
  const entry = { path: 'nowhere/**', rule: '*', reason: 'kept as it is' };
  const dir = repo(files, { allow: [entry], baseline: {} });
  const r = run(dir, ['--baseline']);
  assert.equal(r.status, 0, r.out);
  const raw = readFileSync(join(dir, ALLOW), 'utf8');
  const parsed = JSON.parse(raw);
  assert.deepEqual(Object.keys(parsed.baseline).sort(), RULES);
  assert.deepEqual(parsed.baseline, {
    'account-id': 2,
    'arn-account': 0,
    'credential-location': 1,
    'gap-phrase': 1,
    'internal-host': 0,
  });
  assert.deepEqual(parsed.allow, [entry]);
  for (const leak of [ACC, ACC2, 'one.txt', 'two.md', 'drawer', 'accepted']) assert.ok(!raw.includes(leak), `baseline leaked ${leak}`);
  assert.equal(run(dir).status, 0);

  // Lowering is allowed: remove a hit, run again, the total falls.
  writeFileSync(join(dir, 'one.txt'), `${ACC}\n`);
  execFileSync('git', ['add', '-A'], { cwd: dir, env: cleanEnv() });
  assert.equal(run(dir, ['--baseline']).status, 0);
  assert.equal(JSON.parse(readFileSync(join(dir, ALLOW), 'utf8')).baseline['account-id'], 1);

  // Raising is refused and leaves the file as it was: a new hit cannot be written into the baseline.
  writeFileSync(join(dir, 'one.txt'), `${ACC} ${ACC2} ${ACC}\n`);
  execFileSync('git', ['add', '-A'], { cwd: dir, env: cleanEnv() });
  const before = readFileSync(join(dir, ALLOW), 'utf8');
  const up = run(dir, ['--baseline']);
  assert.equal(up.status, 1, up.out);
  assert.match(up.out, /account-id/);
  assert.equal(readFileSync(join(dir, ALLOW), 'utf8'), before);
});

test('TST-PUB-096: --list --path prints hits under the prefix only, and --rule filters by rule', () => {
  const dir = repo({
    'docs/a.md': `${GAP}\n${CRED}\n`,
    'docs/b.txt': `${ACC}\n`,
    'other/c.md': `${GAP}\n`,
    'other/d.txt': `${ACC}\n`,
  });
  assert.deepEqual(list(dir, ['--path', 'docs/']), [
    'docs/a.md:1 gap-phrase',
    'docs/a.md:2 credential-location',
    'docs/b.txt:1 account-id',
  ]);
  assert.deepEqual(list(dir, ['--path', 'other']), ['other/c.md:1 gap-phrase', 'other/d.txt:1 account-id']);
  assert.deepEqual(list(dir, ['--rule', 'gap-phrase']), ['docs/a.md:1 gap-phrase', 'other/c.md:1 gap-phrase']);
  assert.deepEqual(list(dir, ['--rule', 'account-id,credential-location', '--path', 'docs/']), [
    'docs/a.md:2 credential-location',
    'docs/b.txt:1 account-id',
  ]);
  assert.notEqual(run(dir, ['--list', '--rule', 'no-such-rule']).status, 0);
});

const DESCRIBING = [
  'tools/public-text.mjs',
  'tools/public-text.test.mjs',
  'docs/setup/public-repo.md',
  'specs/tasks/T-1569.md',
  'specs/tasks/T-1574.md',
  'specs/tasks/T-1575.md',
  'specs/tasks/T-1576.md',
  'specs/tasks/T-1577.md',
  'specs/tasks/T-1581.md',
];

test('TST-PUB-097: each rule-describing file has a reasoned allow entry; a hit in another card fails', () => {
  const real = JSON.parse(readFileSync(REAL_ALLOW, 'utf8'));
  for (const f of DESCRIBING) {
    const e = real.allow.find((x) => x.path === f);
    assert.ok(e, `no allow entry for ${f}`);
    assert.equal(e.reason, 'describes the lint rules', `${f} needs the reason "describes the lint rules"`);
    assert.equal(e.rule, '*', `${f} is exempt from every rule`);
  }
  for (const e of real.allow) assert.ok(typeof e.reason === 'string' && e.reason.trim() !== '', `an entry has no reason: ${e.path}`);
  // The test fixtures are exempt for the two id rules only.
  const fx = real.allow.filter((e) => e.path === '**/*.test.*').map((e) => e.rule).sort();
  assert.deepEqual(fx, ['account-id', 'arn-account']);

  // Same allow file, baseline at zero: a card on the list may describe a gap; another card may not.
  const allow = { allow: real.allow, baseline: zeros };
  const onList = run(repo({ 'specs/tasks/T-1575.md': `${GAP}\n${CRED}\n`, 'tools/x.test.mjs': `'${ACC}'\n` }, allow));
  assert.equal(onList.status, 0, onList.out);
  const off = run(repo({ 'specs/tasks/T-9999.md': `${GAP}\n` }, allow));
  assert.equal(off.status, 1, off.out);
  assert.match(off.out, /gap-phrase/);
  const offTest = run(repo({ 'docs/x.test.md': `${GAP}\n` }, allow));
  assert.equal(offTest.status, 1, 'a test file is not exempt for the text rules');
});

test('TST-PUB-056: the real tree passes against the committed allow file', () => {
  const r = run(ROOT);
  assert.equal(r.status, 0, r.out);
  const a = JSON.parse(readFileSync(REAL_ALLOW, 'utf8'));
  assert.deepEqual(Object.keys(a.baseline).sort(), RULES, 'one total per rule and nothing else');
  for (const n of Object.values(a.baseline)) assert.ok(Number.isInteger(n) && n >= 0);
  assert.deepEqual(Object.keys(a).sort(), ['allow', 'baseline']);
});

test('TST-PUB-057: AGENTS.md carries the rule sentence', () => {
  const agents = readFileSync(join(ROOT, 'AGENTS.md'), 'utf8').replace(/\s+/g, ' ');
  assert.ok(
    agents.includes(
      'Cards and docs state what the code does and the test that proves it; open risks, security findings and owner decisions go to the private ZuZ Project docs and are referenced by id (`PRV-NNN`), never restated.',
    ),
  );
});
