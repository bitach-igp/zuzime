// T-1903: deploy-web can publish ONLY the domain-association files to staging. The workflow's own shell is run here against a stub
// `aws` that records its arguments, so "nothing else is touched" is checked on what would be called, not on the text alone.
// Node only: `node --test tools/release/publish-associations.test.mjs`. No network, no AWS.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { APP_IDS } from '../../apps/web/src/app-ids.ts';
import { associationFiles } from './render-associations.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const workflow = read('.github/workflows/deploy-web.yml');
const SCRIPT = path.join(ROOT, 'tools/release/render-associations.mjs');
const temp = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zuz-assoc-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

/** The text of one job, from its `  name:` line to the next job. */
const job = (name) => {
  const lines = workflow.split('\n');
  const from = lines.indexOf(`  ${name}:`);
  assert.ok(from >= 0, `no job ${name}`);
  const next = lines.findIndex((l, i) => i > from && /^ {2}[a-z_-]+:$/.test(l));
  return lines.slice(from, next < 0 ? lines.length : next).join('\n');
};
/** The `run: |` block of a named step of a job, unindented. */
const runOf = (jobText, step) => {
  const lines = jobText.split('\n');
  const at = lines.findIndex((l) => l.trim() === `- name: ${step}`);
  assert.ok(at >= 0, `no step ${step}`);
  const run = lines.findIndex((l, i) => i > at && l.trim() === 'run: |');
  const out = [];
  for (const l of lines.slice(run + 1)) {
    if (l !== '' && !l.startsWith(' '.repeat(10))) break;
    out.push(l.slice(10));
  }
  return out.join('\n');
};
const shell = (script, env) => spawnSync('bash', ['-c', script], { env: { PATH: process.env.PATH, ...env }, encoding: 'utf8' });

const UPLOAD = 'Upload only the association files';
const CHECK = 'Check that this is a staging run from main';

/** Runs the upload step on a directory holding `files`, with a stub `aws`. Returns every aws call as an argument list. */
const upload = (t, files) => {
  const dir = temp(t);
  const bin = temp(t);
  const log = path.join(temp(t), 'calls');
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body);
  fs.writeFileSync(path.join(bin, 'aws'), '#!/usr/bin/env bash\nprintf "%s\\x1f" "$@" >> "$AWS_LOG"\nprintf "\\n" >> "$AWS_LOG"\necho INVALIDATION1\n', { mode: 0o755 });
  const res = shell(runOf(job('associations'), UPLOAD), { PATH: `${bin}:${process.env.PATH}`, AWS_LOG: log, ASSOCIATIONS_DIR: dir, WEB_BUCKET: 'the-bucket', WEB_DISTRIBUTION_ID: 'DIST1', ENVIRONMENT: 'staging', GITHUB_STEP_SUMMARY: path.join(dir, '..', path.basename(log)) + '.summary' });
  const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => l.split('\x1f').slice(0, -1)) : [];
  return { res, calls, dir };
};

test('the input is a boolean that is off by default, and it picks exactly one of the two jobs', () => {
  assert.match(workflow, /\n {6}associations_only:\n(?: {8}.*\n)*? {8}type: boolean\n {8}default: false\n/);
  assert.match(job('deploy'), /\n {4}if: \$\{\{ !inputs\.associations_only \}\}\n/);
  assert.match(job('associations'), /\n {4}if: \$\{\{ inputs\.associations_only \}\}\n/);
  assert.match(job('associations'), /\n {4}environment: staging\n/);
  assert.match(job('associations'), /\n {6}ENVIRONMENT: \$\{\{ inputs\.environment \}\}\n/);
});

test('it refuses prod, any other branch and unset variables', () => {
  const script = runOf(job('associations'), CHECK);
  const good = { ENVIRONMENT: 'staging', GITHUB_REF: 'refs/heads/main', CI_ROLE: 'r', STAGING_ACCOUNT: 'a', AWS_WORKLOAD_REGION: 'xx-test-1', WEB_BUCKET: 'b', WEB_DISTRIBUTION_ID: 'd' };
  assert.equal(shell(script, good).status, 0, shell(script, good).stdout);
  for (const bad of [{ ENVIRONMENT: 'prod' }, { ENVIRONMENT: 'production' }, { ENVIRONMENT: '' }, { GITHUB_REF: 'refs/heads/x' }, { WEB_BUCKET: '' }, { WEB_DISTRIBUTION_ID: '' }, { CI_ROLE: '' }, { AWS_WORKLOAD_REGION: 'not a region' }]) {
    assert.notEqual(shell(script, { ...good, ...bad }).status, 0, JSON.stringify(bad));
  }
});

test('the render script refuses any environment but staging', (t) => {
  for (const env of ['prod', 'production', '', undefined]) {
    const out = temp(t);
    const res = spawnSync(process.execPath, [SCRIPT, out], { env: { PATH: process.env.PATH, ...(env === undefined ? {} : { ENVIRONMENT: env }) } });
    assert.notEqual(res.status, 0, String(env));
    assert.deepEqual(fs.readdirSync(out), []);
  }
});

test('with the Apple team id a placeholder only assetlinks.json is rendered; the Apple file comes with a real id', (t) => {
  const out = temp(t);
  execFileSync(process.execPath, [SCRIPT, out], { env: { PATH: process.env.PATH, ENVIRONMENT: 'staging' } });
  assert.deepEqual(fs.readdirSync(out), ['assetlinks.json']);
  const [entry] = JSON.parse(fs.readFileSync(path.join(out, 'assetlinks.json'), 'utf8'));
  assert.deepEqual(entry.target.sha256_cert_fingerprints, [...APP_IDS.androidCertSha256]);
  assert.deepEqual(Object.keys(associationFiles({ ...APP_IDS, appleTeamId: 'ABCDE12345' })), ['assetlinks.json', 'apple-app-site-association']);
  assert.deepEqual(Object.keys(associationFiles({ ...APP_IDS, appleTeamId: 'abc' })), ['assetlinks.json']);
  assert.throws(() => associationFiles({ ...APP_IDS, androidCertSha256: ['PLACEHOLDER'] }), /androidCertSha256/);
  assert.throws(() => associationFiles({ ...APP_IDS, androidPackage: 'nodots' }), /androidPackage/);
});

const put = (dir, name) => ['s3', 'cp', '--profile', 'deploy', '--only-show-errors', `${dir}/${name}`, `s3://the-bucket/.well-known/${name}`, '--content-type', 'application/json', '--cache-control', 'public, max-age=300'];
const invalidate = (...paths) => ['cloudfront', 'create-invalidation', '--profile', 'deploy', '--distribution-id', 'DIST1', '--paths', ...paths, '--query', 'Invalidation.Id', '--output', 'text'];
const wait = ['cloudfront', 'wait', 'invalidation-completed', '--profile', 'deploy', '--distribution-id', 'DIST1', '--id', 'INVALIDATION1'];

test('it uploads one object with the full deploy\'s headers, invalidates that path only, and calls nothing else', (t) => {
  const { res, calls, dir } = upload(t, { 'assetlinks.json': '[]\n', 'index.html': 'x' });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.deepEqual(calls, [put(dir, 'assetlinks.json'), invalidate('/.well-known/assetlinks.json'), wait]);
  // The same headers as the full deploy, read from its own shell.
  const full = runOf(job('deploy'), 'Upload the site');
  const fn = (name) => full.slice(full.indexOf(`${name}() {`), full.indexOf('\n}\n', full.indexOf(`${name}() {`)) + 3);
  const headers = shell(`${fn('content_type')}\n${fn('cache_control')}\nfor k in .well-known/assetlinks.json .well-known/apple-app-site-association; do content_type "$k"; cache_control "$k"; done`, {});
  assert.equal(headers.stdout, 'application/json\npublic, max-age=300\n'.repeat(2), headers.stderr);
});

test('the Apple file is uploaded only when it was rendered', (t) => {
  const { res, calls, dir } = upload(t, { 'assetlinks.json': '[]\n', 'apple-app-site-association': '{}\n' });
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(calls, [put(dir, 'assetlinks.json'), put(dir, 'apple-app-site-association'), invalidate('/.well-known/assetlinks.json', '/.well-known/apple-app-site-association'), wait]);
});

test('with no assetlinks.json rendered it fails before any call', (t) => {
  const { res, calls } = upload(t, {});
  assert.notEqual(res.status, 0);
  assert.deepEqual(calls, []);
});

test('the job uses the existing roles, checks the distribution, builds no site and needs no install', () => {
  const text = job('associations');
  assert.match(text, /role-to-assume: \$\{\{ env\.CI_ROLE \}\}/);
  assert.match(text, /bash "\$GITHUB_WORKSPACE\/tools\/release\/deploy\/configure-profiles\.sh"/);
  assert.match(text, /node-version: \^22\.18\.0\n/);
  assert.doesNotMatch(text, /pnpm|LEGAL_API_URL|s3 sync|s3 rm|delete|--recursive|'\/\*'/);
});

// The four values of this public repository's job: env name to the secret (on the `staging` environment) it is read from.
const SECRETS = { CI_ROLE: 'AWS_CI_ROLE_ARN', STAGING_ACCOUNT: 'AWS_STAGING_ACCOUNT_ID', WEB_BUCKET: 'WEB_BUCKET', WEB_DISTRIBUTION_ID: 'WEB_DISTRIBUTION_ID' };
const VALUES = { CI_ROLE: 'value-of-role', STAGING_ACCOUNT: 'value-of-account', WEB_BUCKET: 'value-of-bucket', WEB_DISTRIBUTION_ID: 'value-of-distribution' };

test('the job reads the role, the account, the bucket and the distribution from secrets, never from variables, and masks the account id', () => {
  const text = job('associations');
  for (const [env, secret] of Object.entries(SECRETS)) {
    assert.ok(text.includes(`\n      ${env}: \${{ secrets.${secret} }}\n`), env);
    assert.ok(!text.includes(`vars.${secret}`), `vars.${secret}`);
  }
  assert.deepEqual([...text.matchAll(/vars\.(\w+)/g)].map((m) => m[1]), []);
  assert.match(text, /uses: aws-actions\/configure-aws-credentials@v4\n {8}with:\n(?: {10}.*\n)*? {10}mask-aws-account-id: true\n/);
  // No line that prints names one of the four variables' values.
  const printing = text.split('\n').filter((l) => /\b(echo|printf|tee|cat)\b/.test(l));
  assert.ok(printing.length > 0);
  for (const l of printing) assert.doesNotMatch(l, /\$\{?!?(CI_ROLE|STAGING_ACCOUNT|WEB_BUCKET|WEB_DISTRIBUTION_ID|origin|name)\b/, l);
  assert.doesNotMatch(text, /set -x|\bprintenv\b|^\s*env\s*$/m);
});

test('a missing secret is refused by its name, and no value is printed on any failure', (t) => {
  const script = runOf(job('associations'), CHECK);
  const good = { ENVIRONMENT: 'staging', GITHUB_REF: 'refs/heads/main', AWS_WORKLOAD_REGION: 'xx-test-1', ...VALUES };
  for (const [env, secret] of Object.entries(SECRETS)) {
    const res = shell(script, { ...good, [env]: '' });
    assert.notEqual(res.status, 0, env);
    assert.ok(res.stdout.includes(`secret ${secret} `), `${env}: ${res.stdout}`);
    assert.doesNotMatch(res.stdout + res.stderr, /value-of-/);
  }
  // A distribution that serves another bucket.
  const bin = temp(t);
  fs.writeFileSync(path.join(bin, 'aws'), '#!/usr/bin/env bash\necho other.s3.example\n', { mode: 0o755 });
  const res = shell(runOf(job('associations'), 'The distribution serves the bucket'), { PATH: `${bin}:${process.env.PATH}`, ...VALUES });
  assert.notEqual(res.status, 0);
  assert.match(res.stdout, /WEB_DISTRIBUTION_ID/);
  assert.doesNotMatch(res.stdout + res.stderr, /value-of-|other\.s3/);
});

test('the docs say how to add the four environment secrets and how to publish the one file by hand', () => {
  const runbook = read('docs/setup/mobile-release.md');
  for (const secret of Object.values(SECRETS)) assert.ok(runbook.includes(`gh secret set ${secret} --env staging`), secret);
  const domain = read('docs/setup/domain.md');
  for (const part of [
    'ENVIRONMENT=staging node tools/release/render-associations.mjs',
    'aws s3 cp assetlinks.json "s3://<WEB_BUCKET>/.well-known/assetlinks.json" --content-type "application/json" --cache-control "public, max-age=300"',
    'aws cloudfront create-invalidation --distribution-id "<WEB_DISTRIBUTION_ID>" --paths "/.well-known/assetlinks.json"',
  ]) assert.ok(domain.includes(part), part);
});

test('the runbook gives the dispatch, the key hash of this certificate and the Play certificate still to add', () => {
  const doc = read('docs/setup/mobile-release.md');
  const hash = Buffer.from(APP_IDS.androidCertSha256[0].replaceAll(':', ''), 'hex').toString('base64url');
  assert.ok(doc.includes(`auth_android_apk_key_hashes = ["${hash}"]`), 'the staging value');
  assert.ok(doc.includes('associations_only=true'));
  assert.match(doc, /Play App Signing[^\n]*(?:add|added)/i);
});
