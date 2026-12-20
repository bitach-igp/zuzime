// T-1574: tools/public-text.mjs fails CI on new account ids, ARNs, internal hostnames and gap or
// credential-location phrases in tracked files. Fixtures live in a temp git repository. Every planted value is
// assembled at run time from short parts, so this file holds no real-looking id, ARN or host of its own.
// Node only: `node --test tools/public-text.test.mjs`.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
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

test('TST-PUB-051: fixtures pass: UUID tail, hex digest, repeated digits, 123456789012, E.164 phone numbers, decimals', () => {
  // The UUID tail and the digest carry a value that is NOT a fixture, so only the UUID and hex-run exclusions pass them.
  const uuid = `0192f3a4-5b6c-7d8e-9f01-${ACC}`;
  const digest = `${'f'.repeat(26)}${ACC}${'e'.repeat(26)}`;
  assert.equal(digest.length, 64);
  const dir = repo({
    'f.txt': [
      uuid,
      `id=${uuid.toUpperCase()}`,
      digest,
      `ab${ACC}`,
      `${ACC}cd`,
      `${ACC}0`,
      `1${ACC}`,
      '111111111111',
      '123456789012',
      '000000000001',
      '+972501234567',
      '+447911123456',
      'phone: 972501234567',
      'tel:972501234567',
      'arn:aws:iam::123456789012:root',
      'arn:aws:iam::111111111111:role/x',
      '1234567890123 and 12345678901',
      `price 0.${ACC} and ${ACC}.5`,
    ].join('\n'),
  });
  assert.deepEqual(list(dir), []);
  const r = run(dir);
  assert.equal(r.status, 0, r.out);
});

test('TST-PUB-051: a non-fixture id next to a hyphen or an underscore, a bare phone-like number and a sentence end all count', () => {
  const one = (text) => list(repo({ 'x.txt': `${text}\n` })).map((l) => l.split(' ')[1]);
  for (const text of [
    `bucket-${ACC}`,
    `${ACC}-logs`,
    `name_${ACC}`,
    `${ACC}_x`,
    `role ${ACC}.`,
    `(${ACC})`,
    `phone: ${ACC}`, // a phone word does not excuse a number that is not a 972 number
    'ref 972501234567', // a bare 972 number with no phone context
    'ref 447911123456',
    `+${ACC}0`, // too long to be an id: no hit
  ]) {
    const want = text.startsWith('+') ? [] : ['account-id'];
    assert.deepEqual(one(text), want, text);
  }
  // Two ids on one line are two hits; one of them inside a UUID is not.
  assert.deepEqual(one(`${ACC} ${ACC2}`), ['account-id', 'account-id']);
  assert.deepEqual(one(`0192f3a4-5b6c-7d8e-9f01-${ACC} ${ACC2}`), ['account-id']);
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

test('TST-PUB-052: Docker host names are not internal hosts, and lines beside a decimal or an E.164 plus sign behave', () => {
  const hosts = (text) => list(repo({ 'x.md': `${text}\n` })).map((l) => l.split(' ')[1]);
  assert.deepEqual(hosts('--add-host=host.docker.internal:host-gateway'), []);
  assert.deepEqual(hosts('use kubernetes.docker.internal here'), []);
  assert.deepEqual(hosts('reach svc.internal, then host.docker.internal'), ['internal-host']);
  assert.deepEqual(hosts('a service principal such as monitoring.rds.amazonaws.com is public'), []);
  assert.deepEqual(hosts(`cache ${j('c1.abc.0001.euw1.', 'cache', '.amazonaws.com')}`), ['internal-host']);
  assert.deepEqual(hosts(`${j('ec2-1-2-3-4.', 'compute', '-1.amazonaws.com')}`), ['internal-host']);
  assert.deepEqual(hosts('versions 10.2 and 10.2.3 and 8.8.8.8 and 10.0.0.1.5'), []);
});

test('TST-PUB-050: gap and credential phrases are matched across a hard-wrapped paragraph, not across paragraphs', () => {
  const lines = (text) => list(repo({ 'x.md': text })).map((l) => l.split(' ').join(' '));
  // Wrapped inside a paragraph: reported at the line where the match starts.
  assert.deepEqual(lines('Intro line.\n\nThe risk\nis accepted for now.\n'), ['x.md:3 gap-phrase']);
  assert.deepEqual(lines('The root password\nis kept in\na drawer.\n'), ['x.md:1 credential-location']);
  assert.deepEqual(lines('We accept\n  the risk.\n'), ['x.md:1 gap-phrase']);
  // A blank line, a list item, a heading, a table row or a quote starts a new paragraph.
  assert.deepEqual(lines('The risk\n\nis accepted.\n'), []);
  assert.deepEqual(lines('- The risk\n- is accepted\n'), []);
  assert.deepEqual(lines('| The risk |\n| is accepted |\n'), []);
  assert.deepEqual(lines('The risk\n```\nis accepted\n```\n'), []);
  // A heading and a table row are a paragraph of their own: the line after does not join them.
  assert.deepEqual(lines('# The risk\nis accepted\n'), []);
  assert.deepEqual(lines('The risk\n# is accepted\n'), []);
  assert.deepEqual(lines('| The risk |\nis accepted\n'), []);
  assert.deepEqual(lines('# The risk is accepted\n'), ['x.md:1 gap-phrase']);
  // Fence contents are one line per paragraph: a phrase on one code line is found, a wrapped one is not.
  assert.deepEqual(lines('```\nThe risk\nis accepted\n```\n'), []);
  assert.deepEqual(lines('```\nnote: The risk is accepted.\n```\n'), ['x.md:2 gap-phrase']);
  assert.deepEqual(lines('~~~\nThe root password is kept in a drawer\n~~~\ntext after\n'), ['x.md:2 credential-location']);
  // A match on the last line of a long paragraph, and one that starts in the middle, are found at their start line.
  assert.deepEqual(lines('one\ntwo\nthree\nThe risk is accepted\n'), ['x.md:4 gap-phrase']);
  assert.deepEqual(lines('one\ntwo\nThe risk\nis accepted\nfive\n'), ['x.md:3 gap-phrase']);
  assert.deepEqual(lines('one two three four five six seven eight nine ten eleven twelve\nthirteen The root password is kept\nin a drawer\n'), ['x.md:2 credential-location']);
  // A fence closes only with the same character, at least as long, and nothing after it.
  assert.deepEqual(lines('```\ncode\n~~~\nThe risk\n```\nThe risk\nis accepted\n'), ['x.md:6 gap-phrase'], 'a ~~~ line does not close a ``` fence');
  assert.deepEqual(lines('````\n```\nThe risk\nis accepted\n```\n````\nThe risk\nis accepted\n'), ['x.md:7 gap-phrase'], 'a shorter fence inside a longer one is content');
  assert.deepEqual(lines('```\nThe risk\nis accepted\n``` text\nmore\n```\nThe risk\nis accepted\n'), ['x.md:7 gap-phrase'], 'a closing fence has no text after it');
  assert.deepEqual(lines('```js\nThe risk is accepted.\n```\n'), ['x.md:2 gap-phrase'], 'an info string is fine on the opening fence');
  assert.deepEqual(lines('```\ncode\n~~~\nThe risk\nis accepted\n```\n'), [], 'a ~~~ line inside a ``` fence is content: the lines after it are still one per paragraph');
  assert.deepEqual(lines('```\nx\n``` text\nThe risk\nis accepted\n```\n'), [], 'a fence line with text after it is content, not a close');
  // An opening fence with no closing fence is ignored, so nothing after it is hidden from joining.
  assert.deepEqual(lines('```\nThe risk\nis accepted\n'), ['x.md:2 gap-phrase']);
  assert.deepEqual(lines('Intro\n\n~~~\n\n# Head\n\nThe risk\nis accepted\n'), ['x.md:7 gap-phrase']);
  // One hit per start line: two phrases on one line count once, a phrase on each of two lines counts twice.
  assert.deepEqual(lines('The risk is accepted and the gap is open.\n'), ['x.md:1 gap-phrase']);
  assert.deepEqual(lines('The risk is accepted.\nThe gap is open.\n'), ['x.md:1 gap-phrase', 'x.md:2 gap-phrase']);
});

test('TST-PUB-050: outside a git checkout the tool exits 2 with a notice, and never passes silently', () => {
  const dir = mkdtempSync(join(tmpdir(), 'public-text-nogit-'));
  dirs.push(dir);
  for (const ci of [undefined, 'true']) {
    const env = { ...cleanEnv(), GIT_CEILING_DIRECTORIES: dirname(dir), ...(ci ? { GITHUB_ACTIONS: ci } : {}) };
    const r = spawnSync(process.execPath, [TOOL], { cwd: dir, encoding: 'utf8', env });
    assert.equal(r.status, 2, `${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /inside the git repository/);
  }
});

test('TST-PUB-050: git refusing the directory (dubious ownership) is named in a notice and still exits 2', () => {
  const bin = mkdtempSync(join(tmpdir(), 'public-text-fakegit-'));
  dirs.push(bin);
  writeFileSync(
    join(bin, 'git'),
    "#!/bin/sh\necho \"fatal: detected dubious ownership in repository at '/somewhere'\" >&2\nexit 128\n",
    { mode: 0o755 },
  );
  const r = spawnSync(process.execPath, [TOOL], {
    cwd: bin,
    encoding: 'utf8',
    env: { ...cleanEnv(), PATH: `${bin}${delimiter}${process.env.PATH}` },
  });
  assert.equal(r.status, 2, `${r.stdout}${r.stderr}`);
  assert.match(r.stderr, /dubious ownership/);
  assert.match(r.stderr, /safe\.directory/);
  assert.ok(!r.stderr.includes('/somewhere'), 'the notice does not repeat git\'s path');
});

// The tool probes `git rev-parse --show-toplevel` and then `git ls-files -z`; either failure ends in the same two fixed
// notices. The fake git answers `rev-parse` with a real temp directory and fails `ls-files`.
test('TST-PUB-050: an ls-files failure after a good rev-parse gives the fixed notice, exit 2, and none of git\'s own text', () => {
  const top = mkdtempSync(join(tmpdir(), 'public-text-top-'));
  dirs.push(top);
  const failing = (said) => {
    const bin = mkdtempSync(join(tmpdir(), 'public-text-fakegit-'));
    dirs.push(bin);
    writeFileSync(
      join(bin, 'git'),
      `#!/bin/sh\nif [ "$1" = rev-parse ]; then echo '${top}'; exit 0; fi\necho "${said}" >&2\nexit 128\n`,
      { mode: 0o755 },
    );
    return spawnSync(process.execPath, [TOOL], {
      cwd: top,
      encoding: 'utf8',
      env: { ...cleanEnv(), PATH: `${bin}${delimiter}${process.env.PATH}` },
    });
  };
  const plain = failing("fatal: index file corrupt in '/elsewhere/odd'");
  assert.equal(plain.status, 2, `${plain.stdout}${plain.stderr}`);
  assert.match(plain.stderr, /inside the git repository/);
  assert.doesNotMatch(plain.stderr, /dubious ownership|safe\.directory/);
  const dubious = failing("fatal: detected dubious ownership in repository at '/elsewhere/odd'");
  assert.equal(dubious.status, 2, `${dubious.stdout}${dubious.stderr}`);
  assert.match(dubious.stderr, /dubious ownership/);
  assert.match(dubious.stderr, /safe\.directory/);
  for (const r of [plain, dubious]) {
    assert.ok(!r.stderr.includes('/elsewhere/odd'), 'the notice does not repeat a path from git\'s output');
    assert.ok(!r.stderr.includes(top), 'the notice does not repeat the directory rev-parse printed');
    assert.equal(r.stdout, '');
  }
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
  // An unknown rule name is refused for its own reason: the tree has no hit, so nothing else can fail the run.
  const clean = { 'a.txt': 'nothing to see\n' };
  const typo = run(repo(clean, { allow: [{ path: 'a.txt', rule: 'no-such-rule', reason: 'x' }], baseline: zeros }));
  assert.equal(typo.status, 1, typo.out);
  assert.match(typo.out, /allow entry 1 names an unknown rule/);
  const fine = run(repo(clean, { allow: [{ path: 'a.txt', rule: 'account-id', reason: 'x' }], baseline: zeros }));
  assert.equal(fine.status, 0, fine.out);
  const noPath = run(repo(clean, { allow: [{ rule: 'account-id', reason: 'x' }], baseline: zeros }));
  assert.match(noPath.out, /allow entry 1 has no path/);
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
  const high = Object.fromEntries(RULES.map((r) => [r, 9]));
  const dir = repo(files, { allow: [entry], baseline: high });
  const r = run(dir, ['--baseline']);
  assert.equal(r.status, 0, r.out);
  const raw = readFileSync(join(dir, ALLOW), 'utf8');
  const parsed = JSON.parse(raw);
  assert.deepEqual(Object.keys(parsed).sort(), ['allow', 'baseline']);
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

test('TST-PUB-095: a rule with no baseline key counts as zero, in the check and in --baseline alike', () => {
  const files = { 'one.txt': `${ACC}\n` };
  // Missing key, one hit: the check fails and --baseline refuses to write it.
  const dir = repo(files, { allow: [], baseline: { ...zeros, 'account-id': undefined } });
  assert.equal(run(dir).status, 1);
  const before = readFileSync(join(dir, ALLOW), 'utf8');
  const up = run(dir, ['--baseline']);
  assert.equal(up.status, 1, up.out);
  assert.match(up.out, /account-id/);
  assert.equal(readFileSync(join(dir, ALLOW), 'utf8'), before);
  // Missing keys and no hit: --baseline fills in the zeros.
  const empty = repo({ 'x.txt': 'nothing\n' }, { allow: [], baseline: {} });
  assert.equal(run(empty, ['--baseline']).status, 0);
  assert.deepEqual(JSON.parse(readFileSync(join(empty, ALLOW), 'utf8')).baseline, zeros);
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
const TEXT_RULES = ['credential-location', 'gap-phrase', 'internal-host'];

test('TST-PUB-097: each rule-describing file has reasoned allow entries for the text rules only; a hit in another card fails', () => {
  const real = JSON.parse(readFileSync(REAL_ALLOW, 'utf8'));
  for (const f of DESCRIBING) {
    const entries = real.allow.filter((x) => x.path === f);
    assert.deepEqual(entries.map((e) => e.rule).sort(), TEXT_RULES, `${f}: one entry per text rule, and no id rule`);
    for (const e of entries) assert.equal(e.reason, 'describes the lint rules', `${f} needs the reason "describes the lint rules"`);
  }
  for (const e of real.allow) assert.ok(typeof e.reason === 'string' && e.reason.trim() !== '', `an entry has no reason: ${e.path}`);
  // The test fixtures are exempt for the two id rules only, and only in code files.
  const fx = real.allow.filter((e) => e.path === '**/*.test.{ts,tsx,mjs}').map((e) => e.rule).sort();
  assert.deepEqual(fx, ['account-id', 'arn-account']);
  assert.ok(!real.allow.some((e) => e.rule === '*'), 'no entry exempts every rule');

  // Same allow file, baseline at zero.
  const allow = { allow: real.allow, baseline: zeros };
  const onList = run(repo({ 'specs/tasks/T-1575.md': `${GAP}\n${CRED}\n${HOST}\n`, 'tools/x.test.mjs': `'${ACC}'\n` }, allow));
  assert.equal(onList.status, 0, onList.out);
  const off = run(repo({ 'specs/tasks/T-9999.md': `${GAP}\n` }, allow));
  assert.equal(off.status, 1, off.out);
  assert.match(off.out, /gap-phrase/);
  // The describing files are still checked for ids and ARNs.
  for (const f of DESCRIBING.filter((x) => !x.endsWith('.test.mjs'))) {
    const r = run(repo({ [f]: `${ACC}\n` }, allow));
    assert.equal(r.status, 1, `${f}: an id in a describing file must fail (${r.out})`);
  }
  // A fixture exemption covers code test files, not Markdown or JSON that happen to carry .test. in the name.
  for (const [f, text] of [
    ['a/x.test.ts', `'${ACC}'`],
    ['a/x.test.tsx', `'${ACC}'`],
    ['a/x.test.mjs', `'${ACC}'`],
  ]) assert.equal(run(repo({ [f]: `${text}\n` }, allow)).status, 0, f);
  for (const f of ['docs/x.test.md', 'a/x.test.json', 'a/x.test.txt']) {
    assert.equal(run(repo({ [f]: `${ACC}\n` }, allow)).status, 1, `${f} is not a code test file`);
  }
  assert.equal(run(repo({ 'docs/x.test.md': `${GAP}\n` }, allow)).status, 1, 'a test file is not exempt for the text rules');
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

// Reads ci.yml by indentation (no YAML parser is a root dependency) and reports what would let a change skip or
// ignore the `pnpm trace` step: an event filter in `on:`, an `if:` or `continue-on-error` on the step or the job,
// a `needs:` beyond the `changes` job, a `changes` job whose `if:` (any lines of it) is not exactly the agent-and-draft
// skip, or a missing step. Each problem is one fixed sentence so that a mutation is tied to its own reason.
// The `if:` of the `changes` job, as `tools/release/ci-workflow.test.mjs` pins it (T-1424, T-1407).
const AGENT_SKIP = "${{ !startsWith(github.head_ref, 'claude/') && github.event.pull_request.draft != true }}";
const CHANGES_IF_PROBLEM = 'the changes job if is not the agent-and-draft skip';
const indentOf = (l) => l.length - l.trimStart().length;
// The `key:` line at `indent` and the lines under it that are indented deeper (a multi-line value or a list).
function keyText(lines, indent, key) {
  const at = lines.findIndex((l) => indentOf(l) === indent && new RegExp(`^${key}:`).test(l.trimStart()));
  if (at < 0) return null;
  const out = [lines[at]];
  for (let i = at + 1; i < lines.length; i += 1) {
    if (lines[i].trim() !== '' && indentOf(lines[i]) <= indent) break;
    out.push(lines[i]);
  }
  return out.join('\n');
}
// The lines under the top-level `key:` of a workflow (null when there is none).
function sectionOf(lines, key) {
  const at = lines.findIndex((l) => l === `${key}:`);
  if (at < 0) return null;
  let end = lines.length;
  for (let i = at + 1; i < lines.length; i += 1) if (lines[i].trim() !== '' && indentOf(lines[i]) === 0 && !lines[i].startsWith('#')) { end = i; break; }
  return lines.slice(at + 1, end);
}
// The lines of one job: from under its `  name:` key to the next job's key.
function jobBlock(jobs, name) {
  const at = jobs.findIndex((l) => l.replace(/\s+#.*$/, '') === `  ${name}:`);
  if (at < 0) return null;
  let end = jobs.length;
  for (let i = at + 1; i < jobs.length; i += 1) if (/^ {2}[A-Za-z0-9_-]+:\s*(?:#.*)?$/.test(jobs[i])) { end = i; break; }
  return jobs.slice(at + 1, end);
}
// A job-level `if:` as one string: comments dropped, the `if:` key and a folded-scalar marker removed, the lines
// joined, runs of whitespace made one space, `${{ }}` kept. null when the job has no `if:`.
function normalisedIf(jobLines) {
  const text = keyText(jobLines, 4, 'if');
  if (text === null) return null;
  const [first, ...rest] = text.split('\n');
  return [first.replace(/^\s*if:/, ''), ...rest]
    .map((l) => l.replace(/(^|\s)#.*$/, '').trim())
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .replace(/^[>|][+-]?(?: |$)/, '')
    .trim();
}
const changesIfOf = (ci) => {
  const jobs = sectionOf(ci.split('\n'), 'jobs');
  const changes = jobs && jobBlock(jobs, 'changes');
  return changes ? normalisedIf(changes) : null;
};
// A one-line flow mapping under an event, `  pull_request: {branches: [main]}`: the filter keys inside the braces.
const FILTER_KEYS = 'paths-ignore|paths|branches-ignore|branches|tags-ignore|tags';
function flowFilters(line) {
  const flow = /^\s+[A-Za-z_-]+:\s*\{(?<body>.*)\}/.exec(line);
  if (!flow) return [];
  return [...flow.groups.body.matchAll(new RegExp(`(?:^|[{,])\\s*["']?(${FILTER_KEYS})["']?\\s*:`, 'g'))].map((m) => m[1]);
}
// The `on:` value written on the key's own line (comment dropped): `on: { pull_request: {...} }`, `on: [push, pull_request]`
// or `on: pull_request`; null when the key stands alone (the block form) or there is none.
function inlineOn(lines) {
  const m = lines.map((l) => /^on:[ \t]+(?<value>[^#\s][^#]*)/.exec(l)).find(Boolean);
  return m ? m.groups.value.trim() : null;
}
// The event names an `on:` value names, in block, flow-mapping, list and single-name style.
function triggersOf(lines) {
  const inline = inlineOn(lines);
  if (inline === null) return (sectionOf(lines, 'on') ?? []).filter((l) => indentOf(l) === 2 && /^\s+[A-Za-z_]+:/.test(l)).map((l) => /^\s+([A-Za-z_]+):/.exec(l)[1]);
  const names = [];
  let depth = 0;
  for (const part of inline.split(/([{[\]},:])/)) {
    if (part === '{' || part === '[') depth += 1;
    else if (part === '}' || part === ']') depth -= 1;
    else if (/^[A-Za-z_]+$/.test(part.trim()) && depth <= 1) names.push(part.trim());
  }
  // In a mapping a name is a key only when a colon follows it; in a list or alone every name is an event.
  return inline.startsWith('{') ? names.filter((n) => new RegExp(`(?:^|[{,])\\s*["']?${n}["']?\\s*:`).test(inline)) : names;
}
function traceProblems(ci) {
  const problems = [];
  const lines = ci.split('\n');
  const inline = inlineOn(lines);
  const on = inline === null ? sectionOf(lines, 'on') : [`  on: ${inline}`];
  if (!on) return ['no on: block'];
  if (!triggersOf(lines).includes('pull_request')) problems.push('the on: block has no pull_request event');
  for (const l of on) {
    const m = new RegExp(`^\\s+(${FILTER_KEYS}):`).exec(l);
    if (m) problems.push(`the on: block filters events (${m[1]})`);
    for (const key of flowFilters(l)) problems.push(`the on: block filters events (${key})`);
  }
  const jobs = sectionOf(lines, 'jobs');
  if (!jobs) return [...problems, 'no jobs: section'];
  const block = (name) => jobBlock(jobs, name);
  const checks = block('checks');
  if (!checks) return [...problems, 'no checks job'];
  if (keyText(checks, 4, 'if')) problems.push('the checks job has a job-level if');
  if (keyText(checks, 4, 'continue-on-error')) problems.push('the checks job has continue-on-error');
  const needs = keyText(checks, 4, 'needs');
  if (needs) {
    const names = needs.replace(/^\s*needs:/, '').split(/[\s,[\]-]+/).filter(Boolean);
    if (names.some((n) => n !== 'changes')) problems.push('the checks job needs a job other than changes');
  }
  const changes = block('changes');
  if (!changes) problems.push('no changes job');
  else {
    if (normalisedIf(changes) !== AGENT_SKIP) problems.push(CHANGES_IF_PROBLEM);
  }
  // Steps: a line "      - " opens one; the step runs to the next such line or the end of the job.
  const steps = [];
  for (const l of checks) {
    if (/^ {6}- /.test(l)) steps.push([l]);
    else if (steps.length > 0) steps[steps.length - 1].push(l);
  }
  const traced = steps.filter((st) => st.some((l) => /^ {6}(?:- | {2})run: pnpm trace\s*$/.test(l)));
  if (traced.length !== 1) return [...problems, `expected one pnpm trace step, found ${traced.length}`];
  // Normalise the step to keys at indent 8 ("      - if:" counts as a key at 8) so one scan serves both forms.
  const flat = traced[0].map((l) => (l.startsWith('      - ') ? `        ${l.slice(8)}` : l));
  if (keyText(flat, 8, 'if')) problems.push('the pnpm trace step has an if');
  if (keyText(flat, 8, 'continue-on-error')) problems.push('the pnpm trace step has continue-on-error');
  return problems;
}

test('T-1719: the on: scan sees the pull_request trigger, and its filters, in block, flow and list style', () => {
  const jobs = "jobs:\n  changes:\n    runs-on: x\n    if: ${{ !startsWith(github.head_ref, 'claude/') && github.event.pull_request.draft != true }}\n  checks:\n    needs: changes\n    steps:\n      - run: pnpm trace\n";
  const doc = (on) => `name: x\n${on}${jobs}`;
  const triggers = (on) => triggersOf(doc(on).split('\n'));
  const problems = (on) => traceProblems(doc(on));
  // Block style.
  assert.deepEqual(triggers('on:\n  pull_request:\n    types: [opened]\n  workflow_dispatch:\n'), ['pull_request', 'workflow_dispatch']);
  assert.deepEqual(problems('on:\n  pull_request:\n    types: [opened]\n'), []);
  assert.deepEqual(problems('on:\n  pull_request:\n    branches: [main]\n'), ['the on: block filters events (branches)']);
  // Flow style: the whole `on:` value on one line, and a one-line event mapping under a block `on:`.
  assert.deepEqual(triggers('on: { pull_request: { branches: [main] }, workflow_dispatch: {} }\n'), ['pull_request', 'workflow_dispatch']);
  assert.deepEqual(problems('on: { pull_request: { branches: [main] } }\n'), ['the on: block filters events (branches)']);
  assert.deepEqual(problems("on: {pull_request: {types: [opened], paths-ignore: ['**.md']}}  # note\n"), ['the on: block filters events (paths-ignore)']);
  assert.deepEqual(problems('on: { pull_request: { types: [opened] } }\n'), []);
  assert.deepEqual(triggers('on: { push: main, pull_request: null }\n'), ['push', 'pull_request']);
  assert.deepEqual(triggers('on:\n  pull_request: {branches: [main]}\n'), ['pull_request']);
  assert.deepEqual(problems('on:\n  pull_request: {branches: [main]}\n'), ['the on: block filters events (branches)']);
  // List style and the single name.
  assert.deepEqual(triggers('on: [push, pull_request]\n'), ['push', 'pull_request']);
  assert.deepEqual(problems('on: [push, pull_request]\n'), []);
  assert.deepEqual(triggers('on: pull_request\n'), ['pull_request']);
  assert.deepEqual(problems('on: pull_request\n'), []);
  // A workflow that does not trigger on pull_request is reported, in each style.
  const NONE = ['the on: block has no pull_request event'];
  assert.deepEqual(problems('on:\n  push:\n    branches: [main]\n').filter((x) => x === NONE[0]), NONE);
  assert.deepEqual(problems('on: { push: { tags: [v1] } }\n'), [...NONE, 'the on: block filters events (tags)']);
  assert.deepEqual(problems('on: [push]\n'), NONE);
  assert.deepEqual(problems('on: pull_request_target\n'), NONE);
});

test('TST-PUB-058: CI runs the lint through `pnpm trace`, which runs for every pull request CI runs on; the doc says so', async () => {
  // `pnpm trace` is the one check that runs for every such change, Markdown-only included.
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  const steps = pkg.scripts.trace.split('&&').map((x) => x.trim());
  assert.deepEqual(steps, ['node tools/trace-check.mjs', 'node tools/public-text.mjs'], 'the trace script must chain the lint after the trace check');
  const ci = readFileSync(join(ROOT, '.github/workflows/ci.yml'), 'utf8');
  assert.deepEqual(traceProblems(ci), [], 'the pnpm trace step must run for every pull request CI runs on');
  // The scan is not vacuous: each way of letting a change skip or ignore the step is seen, for its own reason.
  const mutate = (from, to) => {
    assert.equal(ci.split(from).length, 2, `ci.yml must contain ${from} exactly once`);
    return ci.replace(from, to);
  };
  const TRACE = '      - run: pnpm trace\n';
  // A job's header lines are found by pattern, never by the literal `  checks:\n`, so a new key or a comment on the
  // header does not break these cases: the text goes in right after the `checks:` key line.
  const JOB_KEY = (name) => new RegExp(`^( {2}${name}:[^\\n]*\\n)`, 'm');
  assert.equal(ci.match(/^ {2}checks:/gm)?.length, 1, 'ci.yml must have one checks job');
  const inChecks = (text) => ci.replace(JOB_KEY('checks'), (head) => `${head}${text}`);
  // The `on: pull_request:` block, rebuilt as the given one-line flow mapping.
  const flowEvent = (flow) => {
    assert.match(ci, /^ {2}pull_request:\n(?: {4}.*\n)+/m, 'ci.yml must have a block-form pull_request event');
    return ci.replace(/^ {2}pull_request:\n(?: {4}.*\n)+/m, `  pull_request: ${flow}\n`);
  };
  // The `changes` job's own `if:` line(s), replaced (an empty string removes the key).
  const CHANGES_IF = /^( {2}changes:\n(?: {4}.*\n)*?) {4}if: .*\n(?: {6}.*\n)*/m;
  const changesIf = (text) => {
    assert.match(ci, CHANGES_IF, 'the changes job must have an if');
    return ci.replace(CHANGES_IF, (_, head) => `${head}${text}`);
  };
  const cases = [
    [mutate(TRACE, "      - if: needs.changes.outputs.code != 'false'\n        run: pnpm trace\n"), ['the pnpm trace step has an if']],
    [mutate(TRACE, "      - run: pnpm trace\n        if: >-\n          needs.changes.outputs.code\n          != 'false'\n"), ['the pnpm trace step has an if']],
    [mutate(TRACE, '      - run: pnpm trace\n        continue-on-error: true\n'), ['the pnpm trace step has continue-on-error']],
    [mutate(TRACE, '      - run: pnpm lint\n'), ['expected one pnpm trace step, found 0']],
    [inChecks("    if: needs.changes.outputs.code != 'false'\n"), ['the checks job has a job-level if']],
    [inChecks("    if: >-\n      needs.changes.outputs.code\n      != 'false'\n"), ['the checks job has a job-level if']],
    [inChecks('    continue-on-error: true\n'), ['the checks job has continue-on-error']],
    [ci.replace(/^( {2}checks:\n(?: {4}.*\n)*? {4})needs: changes$/m, '$1needs: [changes, semgrep]'), ['the checks job needs a job other than changes']],
    [mutate('on:\n  pull_request:\n', "on:\n  pull_request:\n    paths-ignore:\n      - '**.md'\n"), ['the on: block filters events (paths-ignore)']],
    [mutate('on:\n  pull_request:\n', "on:\n  pull_request:\n    branches: [main]\n"), ['the on: block filters events (branches)']],
    // T-1645 item 1: a one-line flow mapping under `on:` is read too, with the same sentence as the block form.
    [flowEvent('{branches: [main]}'), ['the on: block filters events (branches)']],
    [flowEvent("{types: [opened], paths-ignore: ['**.md']}"), ['the on: block filters events (paths-ignore)']],
    [flowEvent('{ tags: [v1], branches-ignore: [wip] }'), ['the on: block filters events (tags)', 'the on: block filters events (branches-ignore)']],
    [flowEvent("{'paths': ['src/**'], types: [opened]}"), ['the on: block filters events (paths)']],
    // T-1645 item 2: the `changes` job's whole `if:` must be the agent-and-draft skip, nothing more, nothing less.
    [changesIf("    if: ${{ !startsWith(github.head_ref, 'claude/') && github.event.pull_request.draft != true && steps.x.outputs.y }}\n"), [CHANGES_IF_PROBLEM]],
    [changesIf("    if: >-\n      ${{ steps.classify.outputs.docs_only != 'true' }}\n"), [CHANGES_IF_PROBLEM]],
    [changesIf("    if: ${{ !startsWith(github.head_ref, 'claude/') }}\n"), [CHANGES_IF_PROBLEM]],
    [changesIf(''), [CHANGES_IF_PROBLEM]],
  ];
  for (const [text, want] of cases) assert.deepEqual(traceProblems(text), want);
  // The draft and agent-branch skip of the `changes` job is the one `if:` it may carry: this scan's expected text is
  // the one `tools/release/ci-workflow.test.mjs` pins, and the claude/ test is read from the `changes` job's own block
  // (Semgrep's `if:` has it too, so a line match anywhere in the file would pass with the job's removed).
  const pinned = readFileSync(join(ROOT, 'tools/release/ci-workflow.test.mjs'), 'utf8');
  assert.ok(pinned.includes(`const AGENT_SKIP = ${JSON.stringify(AGENT_SKIP)};`), 'the expected text must equal the one ci-workflow.test.mjs pins');
  assert.equal(changesIfOf(ci), AGENT_SKIP);
  assert.match(changesIfOf(ci), /^\$\{\{ !startsWith\(github\.head_ref, 'claude\/'\)/);
  // Spellings that mean the same text pass: folded over lines, with comments, with a blank line; flow filters that are
  // not filters (`types`) pass.
  const same = [
    "    if: >-\n      ${{ !startsWith(github.head_ref, 'claude/') &&\n      github.event.pull_request.draft != true }}\n",
    "    if: ${{ !startsWith(github.head_ref, 'claude/')   &&   github.event.pull_request.draft != true }}  # agent PRs\n",
    "    # the skip\n    if: >-\n      ${{ !startsWith(github.head_ref, 'claude/') # branch\n\n      && github.event.pull_request.draft != true }}\n",
  ];
  for (const text of same) assert.deepEqual(traceProblems(changesIf(text)), [], text);
  assert.deepEqual(traceProblems(flowEvent('{types: [opened, synchronize]}')), []);
  assert.deepEqual(traceProblems(flowEvent("{types: [opened], note: 'a, b'}")), []);
  // The classifier skips `pnpm test` for Markdown-only changes, which is why the lint cannot rest on its smoke test.
  const { classify } = await import(new URL('./release/ci-changes.mjs', import.meta.url));
  assert.equal(classify(['docs/setup/public-repo.md']).code, false, 'a Markdown-only change skips pnpm test');
  assert.equal(classify(['tools/public-text.mjs']).code, true);
  const doc = readFileSync(join(ROOT, 'docs/setup/public-repo.md'), 'utf8').replace(/\s+/g, ' ');
  assert.match(doc, /CI runs it through `pnpm trace`/, 'the Lint section must say CI runs the lint through pnpm trace');
  assert.match(doc, /every pull request CI runs on/);
  assert.doesNotMatch(doc, /not linted by CI/);
  assert.match(readFileSync(join(ROOT, 'AGENTS.md'), 'utf8'), /`pnpm trace` runs `node tools\/public-text\.mjs`/);
});
