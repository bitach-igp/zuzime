// Tests for tools/secrets (T-0056). Run with `node --test tools/*.test.mjs tools/secrets/*.test.mjs`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateAll, GENERATED, kids } from './generate.mjs';
import { awsCalls, HAND_FILLED, PAIR, run, VALIDATORS } from './index.mjs';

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
