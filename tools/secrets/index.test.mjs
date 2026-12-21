// Tests for tools/secrets (T-0056). Run with `node --test tools/*.test.mjs tools/secrets/*.test.mjs`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { generateAll, GENERATED, kids } from './generate.mjs';
import { awsCalls, defaultExec, HAND_FILLED, main, PAIR, run, VALIDATORS } from './index.mjs';

const NO_VALUE = { status: 254, stderr: "An error occurred (ResourceNotFoundException) when calling the GetSecretValue operation: Secrets Manager can't find the specified secret value for VersionStage: AWSCURRENT" };
const NO_CONTAINER = { status: 254, stderr: "An error occurred (ResourceNotFoundException) when calling the GetSecretValue operation: Secrets Manager can't find the specified secret." };
const HAS_VALUE = { status: 0, stderr: '' };

/** A fake AWS CLI: remembers every call; `state` says what get-secret-value answers per secret id. */
function fakeAws(state) {
  const calls = [];
  const exec = (args, input) => {
    calls.push({ args, input });
    const id = args[args.indexOf('--secret-id') + 1];
    if (args[1] === 'get-secret-value') return state[id] ?? NO_VALUE;
    return { status: 0, stderr: '' };
  };
  return { exec, calls };
}

test('every generated value passes its own validator, and the admin key pair matches the staff JWKS', () => {
  const v = generateAll('staging');
  assert.deepEqual(Object.keys(v).sort(), [...GENERATED].sort());
  for (const name of GENERATED) assert.ok(VALIDATORS[name](v[name]), name);
  assert.notEqual(v['pii-data-key'], v['pii-index-key'], 'the process config refuses equal PII keys');
  const priv = JSON.parse(v['admin-api-signing-key']);
  const pub = JSON.parse(v['staff-jwks']).keys[0];
  assert.equal(pub.x, priv.x);
  assert.equal(pub.y, priv.y);
  assert.equal(pub.kid, kids('staging').admin);
  assert.equal(pub.d, undefined, 'the public JWKS carries no private part');
  assert.equal(JSON.parse(v['jwt-signing-key']).kid, kids('staging').jwt);
});

test('two runs generate different values, except the placeholder that holds no key material', () => {
  const a = generateAll('prod');
  const b = generateAll('prod');
  for (const name of GENERATED.filter((n) => n !== 'provider-webhook-secrets')) assert.notEqual(a[name], b[name], name);
});

test('loads a secret with no value, on stdin, and never in an argument', () => {
  const { exec, calls } = fakeAws({});
  const results = run({ env: 'staging', region: 'us-east-1', only: ['pii-data-key'] }, exec);
  assert.deepEqual(results, [{ name: 'pii-data-key', outcome: 'loaded' }]);
  const write = calls.find((c) => c.args[1] === 'put-secret-value');
  assert.equal(write.args.at(-1), 'file:///dev/stdin');
  assert.ok(VALIDATORS['pii-data-key'](write.input));
  for (const c of calls) assert.ok(!c.args.join(' ').includes(write.input), 'the value is in an argument');
});

test('keeps a secret that already has a value unless --rotate is given', () => {
  const state = { 'zuz/staging/jwt-signing-key': HAS_VALUE };
  const kept = fakeAws(state);
  assert.deepEqual(run({ env: 'staging', region: 'r', only: ['jwt-signing-key'] }, kept.exec), [{ name: 'jwt-signing-key', outcome: 'kept' }]);
  assert.ok(!kept.calls.some((c) => c.args[1] === 'put-secret-value'));
  const rotated = fakeAws(state);
  assert.deepEqual(run({ env: 'staging', region: 'r', only: ['jwt-signing-key'], rotate: true }, rotated.exec), [{ name: 'jwt-signing-key', outcome: 'rotated' }]);
});

test('--dry-run writes nothing and says what it would do', () => {
  const { exec, calls } = fakeAws({ 'zuz/prod/jwt-signing-key': HAS_VALUE });
  const results = run({ env: 'prod', region: 'r', only: ['jwt-signing-key', 'staff-jwks', 'admin-api-signing-key'], rotate: true, dryRun: true }, exec);
  assert.deepEqual(results.map((r) => r.outcome), ['would-rotate', 'would-load', 'would-load']);
  assert.ok(!calls.some((c) => c.args[1] === 'put-secret-value'));
});

test('a container Terraform has not created stops the run and names the secret; so does any other AWS error', () => {
  const missing = fakeAws({ 'zuz/staging/jwt-signing-key': NO_CONTAINER });
  assert.deepEqual(run({ env: 'staging', region: 'r', only: ['jwt-signing-key', 'pii-data-key'] }, missing.exec), [{ name: 'jwt-signing-key', outcome: 'no-container' }]);
  const denied = fakeAws({ 'zuz/staging/jwt-signing-key': { status: 255, stderr: 'AccessDeniedException' } });
  assert.deepEqual(run({ env: 'staging', region: 'r', only: ['jwt-signing-key'] }, denied.exec), [{ name: 'jwt-signing-key', outcome: 'failed' }]);
  assert.ok(!denied.calls.some((c) => c.args[1] === 'put-secret-value'));
});

test('the admin key pair is one unit: a lone half is refused, a half-filled pair stops the run, --rotate replaces both', () => {
  assert.throws(() => run({ env: 'staging', region: 'r', only: ['staff-jwks'] }, fakeAws({}).exec), /one key pair/);
  assert.throws(() => run({ env: 'staging', region: 'r', only: ['admin-api-signing-key'], rotate: true }, fakeAws({}).exec), /one key pair/);
  const half = fakeAws({ 'zuz/staging/staff-jwks': HAS_VALUE });
  assert.deepEqual(run({ env: 'staging', region: 'r', only: PAIR }, half.exec), [{ name: 'admin-api-signing-key+staff-jwks', outcome: 'pair-mismatch' }]);
  assert.ok(!half.calls.some((c) => c.args[1] === 'put-secret-value'));
  const both = fakeAws({ 'zuz/staging/staff-jwks': HAS_VALUE });
  assert.deepEqual(run({ env: 'staging', region: 'r', only: PAIR, rotate: true }, both.exec).map((r) => r.outcome), ['loaded', 'rotated']);
  // loaded from one generation: the public half is the private half's
  const writes = both.calls.filter((c) => c.args[1] === 'put-secret-value');
  const priv = JSON.parse(writes.find((c) => c.args.includes('zuz/staging/admin-api-signing-key')).input);
  const pub = JSON.parse(writes.find((c) => c.args.includes('zuz/staging/staff-jwks')).input).keys[0];
  assert.equal(pub.x, priv.x);
  const fresh = fakeAws({});
  assert.deepEqual(run({ env: 'staging', region: 'r', only: PAIR }, fresh.exec).map((r) => r.outcome), ['loaded', 'loaded']);
  const kept = fakeAws({ 'zuz/staging/staff-jwks': HAS_VALUE, 'zuz/staging/admin-api-signing-key': HAS_VALUE });
  assert.deepEqual(run({ env: 'staging', region: 'r', only: PAIR }, kept.exec).map((r) => r.outcome), ['kept', 'kept']);
});

test('a pair whose second write fails is reported as incomplete, never as plainly failed; a pair-mismatch also shows under --dry-run', () => {
  const calls = [];
  let writes = 0;
  const exec = (args, input) => {
    calls.push({ args, input });
    if (args[1] === 'get-secret-value') return NO_VALUE;
    writes += 1;
    return { status: writes === 2 ? 255 : 0, stderr: '' };
  };
  const results = run({ env: 'staging', region: 'r', only: PAIR }, exec);
  assert.deepEqual(results.map((r) => r.outcome), ['loaded', 'failed', 'pair-incomplete']);
  const half = fakeAws({ 'zuz/staging/staff-jwks': HAS_VALUE });
  assert.deepEqual(run({ env: 'staging', region: 'r', only: PAIR, dryRun: true }, half.exec), [{ name: 'admin-api-signing-key+staff-jwks', outcome: 'pair-mismatch' }]);
});

test('nothing is written when any generated value is invalid, and an empty --only is refused', () => {
  const values = generateAll('staging');
  values['pii-index-key'] = 'not-a-key';
  const { exec, calls } = fakeAws({});
  assert.deepEqual(run({ env: 'staging', region: 'r', only: ['jwt-signing-key', 'pii-index-key'] }, exec, () => values), [{ name: 'pii-index-key', outcome: 'invalid' }]);
  assert.equal(calls.length, 0);
  assert.throws(() => run({ env: 'staging', region: 'r', only: [] }, fakeAws({}).exec), /--only names no secret/);
});

test('--rotate never replaces the PII keys: an explicit request is refused, a general one skips them', () => {
  assert.throws(() => run({ env: 'prod', region: 'r', only: ['pii-data-key'], rotate: true }, fakeAws({}).exec), /cannot be rotated with this tool/);
  const state = Object.fromEntries(GENERATED.map((n) => [`zuz/prod/${n}`, HAS_VALUE]));
  const all = fakeAws(state);
  const results = run({ env: 'prod', region: 'r', rotate: true }, all.exec);
  assert.deepEqual(results.filter((r) => r.outcome === 'protected').map((r) => r.name), ['pii-data-key', 'pii-index-key', 'provider-webhook-secrets']);
  const written = all.calls.filter((c) => c.args[1] === 'put-secret-value').map((c) => c.args[c.args.indexOf('--secret-id') + 1]);
  assert.ok(!written.some((id) => id.includes('pii-')), 'a PII key was written');
  assert.ok(written.includes('zuz/prod/jwt-signing-key'));
  // an unfilled PII key is still loaded on a first run
  assert.deepEqual(run({ env: 'prod', region: 'r', only: ['pii-data-key'] }, fakeAws({}).exec), [{ name: 'pii-data-key', outcome: 'loaded' }]);
});

test('refuses an unknown environment, an unknown secret and a missing region', () => {
  assert.throws(() => run({ env: 'dev', region: 'r' }, fakeAws({}).exec), /--env must be one of/);
  assert.throws(() => run({ env: 'staging', region: 'r', only: ['stripe-api-key'] }, fakeAws({}).exec), /Unknown secret stripe-api-key/);
  assert.throws(() => run({ env: 'staging', region: '' }, fakeAws({}).exec), /--region is required/);
});

test('awsCalls reads and writes the same secret id under the environment prefix', () => {
  const { read, write } = awsCalls('prod', 'pii-index-key', 'us-east-1');
  assert.ok(read.args.includes('zuz/prod/pii-index-key') && write.args.includes('zuz/prod/pii-index-key'));
});

test('the output of a run carries names and outcomes only', () => {
  const { exec } = fakeAws({});
  const values = generateAll('staging');
  const results = run({ env: 'staging', region: 'r' }, exec, () => values);
  const printed = results.map((r) => `${r.outcome} ${r.name}`).join('\n');
  for (const name of GENERATED) assert.ok(!printed.includes(values[name]));
});

/**
 * A fake `aws` first on PATH. Like the real CLI it reads the file named by a `file://` argument; for `file:///dev/stdin`
 * that is `cat /dev/stdin`, which fails on a socket (Node's pipe for a child's stdin) and works on a real pipe.
 * It records its argv and whether the private variable reached it, and writes what it read to `read`.
 */
function withFakeAws(fn) {
  const dir = mkdtempSync(path.join(tmpdir(), 'zuz-fake-aws-'));
  const bin = path.join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(
    path.join(bin, 'aws'),
    [
      '#!/bin/sh',
      'for a in "$@"; do printf "%s\\n" "$a" >> "$FAKE_AWS_DIR/argv"; done',
      'if [ -n "${ZUZ_SECRET_VALUE+x}" ]; then echo seen > "$FAKE_AWS_DIR/var-seen"; fi',
      'for a in "$@"; do case "$a" in file://*) f="${a#file://}";; esac; done',
      'if [ -n "$f" ]; then cat "$f" > "$FAKE_AWS_DIR/read" || exit 1; fi',
      'exit 0',
      '',
    ].join('\n'),
  );
  chmodSync(path.join(bin, 'aws'), 0o755);
  const saved = { PATH: process.env.PATH, FAKE_AWS_DIR: process.env.FAKE_AWS_DIR };
  process.env.PATH = `${bin}${path.delimiter}${saved.PATH}`;
  process.env.FAKE_AWS_DIR = dir;
  try {
    return fn(dir);
  } finally {
    process.env.PATH = saved.PATH;
    if (saved.FAKE_AWS_DIR === undefined) delete process.env.FAKE_AWS_DIR;
    else process.env.FAKE_AWS_DIR = saved.FAKE_AWS_DIR;
    rmSync(dir, { recursive: true, force: true });
  }
}

const SPAWN_SKIP = process.platform === 'win32' ? 'the tool runs from a Linux or macOS shell (T-1722)' : false;

test('defaultExec: the value reaches the CLI on a real stdin pipe, in no argument, and is not returned', { skip: SPAWN_SKIP }, () => {
  // Awkward on purpose: a newline, quotes, a dollar, a backslash, a percent and a leading dash.
  const value = '-n {"k":"a\\b $HOME \'q\' %s"}\nsecond-line-ZZ9';
  withFakeAws((dir) => {
    const { args } = awsCalls('staging', 'jwt-signing-key', 'us-east-1').write;
    const r = defaultExec(args, value);
    assert.equal(r.status, 0, `status ${r.status}: ${r.stderr}`);
    assert.equal(readFileSync(path.join(dir, 'read'), 'utf8'), value, 'the CLI read exactly the value from its stdin');
    const argv = readFileSync(path.join(dir, 'argv'), 'utf8');
    assert.ok(!argv.includes('second-line-ZZ9') && !argv.includes('$HOME'), 'the value is in an argument');
    assert.deepEqual(argv.trimEnd().split('\n'), args, 'the CLI got exactly the planned arguments');
    assert.ok(!JSON.stringify(r).includes('second-line-ZZ9'), 'the value is in what defaultExec returns');
    assert.equal(r.stdout, undefined, 'stdout is not handed back');
  });
});

test('defaultExec: the private variable is in the child shell only, not in the CLI, not in this process', { skip: SPAWN_SKIP }, () => {
  assert.equal(process.env.ZUZ_SECRET_VALUE, undefined);
  withFakeAws((dir) => {
    const r = defaultExec(awsCalls('staging', 'pii-data-key', 'r').write.args, 'v-1234567890');
    assert.equal(r.status, 0);
    assert.equal(process.env.ZUZ_SECRET_VALUE, undefined, 'the variable was left in this process');
    assert.throws(() => readFileSync(path.join(dir, 'var-seen')), /ENOENT/, 'the CLI inherited the variable');
  });
});

test('defaultExec: a CLI that fails to read its stdin is a failed status, and the value is not in stderr', { skip: SPAWN_SKIP }, () => {
  withFakeAws((dir) => {
    const r = defaultExec(['secretsmanager', 'put-secret-value', '--secret-string', 'file:///no/such/file'], 'v-ABCDEF-0987');
    assert.notEqual(r.status, 0);
    assert.ok(!r.stderr.includes('v-ABCDEF-0987'));
    assert.ok(!readFileSync(path.join(dir, 'argv'), 'utf8').includes('v-ABCDEF-0987'));
  });
});

test('defaultExec: a call with no input (the read probe) is a plain spawn, status and stderr come back', { skip: SPAWN_SKIP }, () => {
  withFakeAws((dir) => {
    const r = defaultExec(awsCalls('staging', 'jwt-signing-key', 'r').read.args, undefined);
    assert.equal(r.status, 0);
    assert.equal(r.stderr, '');
    assert.ok(readFileSync(path.join(dir, 'argv'), 'utf8').includes('get-secret-value'));
  });
  // A missing CLI is a failed status, not a throw.
  const saved = process.env.PATH;
  process.env.PATH = path.join(tmpdir(), 'zuz-no-such-bin');
  try {
    assert.notEqual(defaultExec(['x'], undefined).status, 0);
    assert.notEqual(defaultExec(['x'], 'v').status, 0);
  } finally {
    process.env.PATH = saved;
  }
});

test('main: on Windows it stops with one clear line before generating or loading anything', () => {
  let touched = 0;
  const out = [];
  const err = [];
  const spy = () => {
    touched += 1;
    return [];
  };
  const code = main(['--env', 'staging', '--region', 'eu-west-1'], { platform: 'win32', run: spy, log: (l) => out.push(l), error: (l) => err.push(l) });
  assert.notEqual(code, 0);
  assert.equal(touched, 0, 'it generated or loaded on Windows');
  assert.deepEqual(out, []);
  assert.equal(err.length, 1, 'one line');
  assert.match(err[0], /CloudShell/);
  assert.match(err[0], /WSL/);
  assert.ok(!err[0].includes('\n'));
  // Before the arguments are read, too: a bad argument does not hide the reason.
  const bad = [];
  assert.notEqual(main(['--nonsense'], { platform: 'win32', run: spy, log: () => {}, error: (l) => bad.push(l) }), 0);
  assert.match(bad[0], /CloudShell/);
});

test('main: on Linux and macOS it runs the plan and prints one line per secret; a failed outcome is a non-zero exit', () => {
  for (const platform of ['linux', 'darwin']) {
    const out = [];
    const seen = [];
    const run1 = (o) => {
      seen.push(o);
      return [{ name: 'pii-data-key', outcome: 'loaded' }];
    };
    assert.equal(main(['--env', 'staging', '--region', 'r', '--only', 'pii-data-key', '--dry-run'], { platform, run: run1, log: (l) => out.push(l), error: () => {} }), 0);
    assert.deepEqual(seen, [{ env: 'staging', region: 'r', only: ['pii-data-key'], rotate: false, dryRun: true }]);
    assert.deepEqual(out, ['loaded       pii-data-key']);
  }
  const failed = () => [{ name: 'jwt-signing-key', outcome: 'failed' }];
  assert.equal(main(['--env', 'staging', '--region', 'r'], { platform: 'linux', run: failed, log: () => {}, error: () => {} }), 1);
  const bad = [];
  assert.equal(main(['--bogus'], { platform: 'linux', run: failed, log: () => {}, error: (l) => bad.push(l) }), 2);
  assert.match(bad[0], /Unknown argument --bogus/);
});

// T-1723: Terraform maps `provider-webhook-secrets` into the api task as PROVIDER_WEBHOOK_SECRETS and ECS refuses to start a task whose
// mapped secret has no value, so a first build needs the placeholder `{}` stored. A real vendor webhook secret may replace it later,
// put there by a person, so the tool loads it once and never replaces it.
const WEBHOOK = 'zuz/staging/provider-webhook-secrets';

test('provider-webhook-secrets is generated as the JSON text {} and passes its own validator', () => {
  assert.ok(GENERATED.includes('provider-webhook-secrets'));
  assert.equal(generateAll('staging')['provider-webhook-secrets'], '{}');
  assert.equal(generateAll('prod')['provider-webhook-secrets'], '{}');
  assert.equal(typeof VALIDATORS['provider-webhook-secrets'], 'function');
});

test('the provider-webhook-secrets validator accepts a JSON object and nothing else', () => {
  const ok = VALIDATORS['provider-webhook-secrets'];
  assert.equal(ok('{}'), true);
  assert.equal(ok('{"crowded":"a-secret"}'), true);
  for (const bad of ['', '[]', '[{}]', 'null', '1', '"{}"', 'true', 'whsec_abc', '{', '{} x']) assert.equal(ok(bad), false, JSON.stringify(bad));
});

test('provider-webhook-secrets is not part of any pair and is its own group in a run', () => {
  assert.ok(!PAIR.includes('provider-webhook-secrets'));
  const { exec, calls } = fakeAws({});
  assert.deepEqual(run({ env: 'staging', region: 'r', only: ['provider-webhook-secrets'] }, exec), [{ name: 'provider-webhook-secrets', outcome: 'loaded' }]);
  const writes = calls.filter((c) => c.args[1] === 'put-secret-value');
  assert.equal(writes.length, 1);
  assert.equal(writes[0].input, '{}');
  assert.equal(writes[0].args.at(-1), 'file:///dev/stdin');
  assert.ok(writes[0].args.includes(WEBHOOK));
});

test('a run with no --only loads provider-webhook-secrets when its container is empty', () => {
  const { exec, calls } = fakeAws({});
  const results = run({ env: 'staging', region: 'r' }, exec);
  assert.deepEqual(results.find((r) => r.name === 'provider-webhook-secrets'), { name: 'provider-webhook-secrets', outcome: 'loaded' });
  const w = calls.find((c) => c.args[1] === 'put-secret-value' && c.args.includes(WEBHOOK));
  assert.equal(w.input, '{}');
});

test('a provider-webhook-secrets that already holds a value is kept, never overwritten', () => {
  const { exec, calls } = fakeAws({ [WEBHOOK]: HAS_VALUE });
  assert.deepEqual(run({ env: 'staging', region: 'r', only: ['provider-webhook-secrets'] }, exec), [{ name: 'provider-webhook-secrets', outcome: 'kept' }]);
  assert.ok(!calls.some((c) => c.args[1] === 'put-secret-value'));
});

test('--rotate never replaces provider-webhook-secrets: an explicit request is refused and says why, a general one leaves a held value alone', () => {
  assert.deepEqual(HAND_FILLED, ['provider-webhook-secrets']);
  const refused = fakeAws({ [WEBHOOK]: HAS_VALUE });
  assert.throws(
    () => run({ env: 'staging', region: 'r', only: ['provider-webhook-secrets'], rotate: true }, refused.exec),
    /provider-webhook-secrets cannot be rotated with this tool: .*vendor webhook secret.*by hand/s,
  );
  assert.throws(() => run({ env: 'staging', region: 'r', only: ['provider-webhook-secrets'], rotate: true }, fakeAws({}).exec), /cannot be rotated with this tool/);
  assert.equal(refused.calls.length, 0, 'the refusal comes before any AWS call');
  const state = Object.fromEntries(GENERATED.map((n) => [`zuz/staging/${n}`, HAS_VALUE]));
  const all = fakeAws(state);
  const results = run({ env: 'staging', region: 'r', rotate: true }, all.exec);
  assert.equal(results.find((r) => r.name === 'provider-webhook-secrets').outcome, 'protected');
  const written = all.calls.filter((c) => c.args[1] === 'put-secret-value').map((c) => c.args[c.args.indexOf('--secret-id') + 1]);
  assert.ok(!written.includes(WEBHOOK), 'provider-webhook-secrets was written under --rotate');
  assert.ok(written.includes('zuz/staging/jwt-signing-key'));
});

test('a general --rotate still loads an empty provider-webhook-secrets, and --dry-run says would-load', () => {
  const first = fakeAws({});
  const r = run({ env: 'staging', region: 'r', rotate: true }, first.exec);
  assert.equal(r.find((x) => x.name === 'provider-webhook-secrets').outcome, 'loaded');
  const dry = run({ env: 'staging', region: 'r', only: ['provider-webhook-secrets'], dryRun: true }, fakeAws({}).exec);
  assert.deepEqual(dry, [{ name: 'provider-webhook-secrets', outcome: 'would-load' }]);
});

test('an invalid provider-webhook-secrets value stops the run before any write', () => {
  const values = generateAll('staging');
  values['provider-webhook-secrets'] = '[]';
  const { exec, calls } = fakeAws({});
  assert.deepEqual(run({ env: 'staging', region: 'r', only: ['jwt-signing-key', 'provider-webhook-secrets'] }, exec, () => values), [{ name: 'provider-webhook-secrets', outcome: 'invalid' }]);
  assert.equal(calls.length, 0);
});
