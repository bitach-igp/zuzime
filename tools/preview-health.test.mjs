// T-1565: the preview workflows wait for the api on the path the api serves.
// `preview-app.yml` (the standing preview) and `preview.yml` (the per-PR previews) both ended with a "Wait for the api to answer" step that
// probed `<preview url>/healthz`. The api serves no /healthz (the console and admin do; T-0063 already says so): its health route is
// `GET /v1/status`, public, answering `{ capabilities: {...} }` (tools/smoke/checks.mjs `api-status`), and the preview target group
// health-checks that path. So the load balancer turned the target healthy and every probe got the api's own 404, 60 times, and the
// standing preview failed on every push to main (run 49457284140: 60 x HTTP 404). Nothing here touches AWS or the network beyond 127.0.0.1:
// the step's script is cut out of each workflow and run in bash against a local server that answers like the api.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(REPO, p), 'utf8');
const code = (text) => text.split('\n').filter((l) => !/^\s*(#|\/\/)/.test(l)).join('\n');
const WORKFLOWS = ['.github/workflows/preview-app.yml', '.github/workflows/preview.yml'];
const STEP = 'Wait for the api to answer';
const STATUS_BODY = JSON.stringify({ capabilities: { wallet: 'off', card: 'off', p2p: 'off', fx: 'off', payouts: 'off' } });

/** The `run: |` script of the wait step (comments kept), with the step's expression replaced by `base`. */
function waitScript(file, base) {
  const y = read(file);
  const at = y.indexOf(`- name: ${STEP}`);
  assert.notEqual(at, -1, `${file}: no "${STEP}" step`);
  const rest = y.slice(at);
  const next = rest.slice(2).search(/\n {6}- /);
  const step = next === -1 ? rest : rest.slice(0, next + 2);
  const lines = step.split('\n');
  const run = lines.findIndex((l) => /^\s+run: \|\s*$/.test(l));
  assert.notEqual(run, -1, `${file}: the step has no run: | block`);
  const indent = /^\s*/.exec(lines[run + 1])[0].length;
  const body = lines.slice(run + 1).filter((l) => l.trim() === '' || l.startsWith(' '.repeat(indent))).map((l) => l.slice(indent)).join('\n');
  return body.replaceAll('${{ steps.url.outputs.url }}', base);
}

/** Runs the step's script in bash against a local server; `sleep` is a no-op so the 15 s pauses cost nothing. */
async function runStep(file, answer) {
  const hits = [];
  const server = createServer((req, res) => {
    hits.push(req.url);
    const a = answer(req.url, hits.length);
    res.writeHead(a.status, a.headers ?? { 'content-type': 'application/json' }).end(a.body ?? '{}');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const dir = mkdtempSync(join(tmpdir(), 'preview-health-'));
  try {
    writeFileSync(join(dir, 'sleep'), '#!/bin/sh\nexit 0\n');
    chmodSync(join(dir, 'sleep'), 0o755);
    const script = join(dir, 'step.sh');
    writeFileSync(script, waitScript(file, `http://127.0.0.1:${server.address().port}`));
    const child = spawn('/usr/bin/env', ['bash', '-e', script], { env: { PATH: `${dir}:${process.env.PATH}` } });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    const status = await new Promise((r) => child.on('close', r));
    return { status, out, err, hits };
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** What the api does: /v1/status is the status document, every other path is a 404. */
const api = (url) => (url === '/v1/status' ? { status: 200, body: STATUS_BODY } : { status: 404, body: '{"title":"Not Found"}' });

for (const file of WORKFLOWS) {
  test(`${file}: the wait step probes /v1/status and never /healthz`, () => {
    const step = code(waitScript(file, 'https://preview.example'));
    assert.match(step, /\/v1\/status/, 'the step must probe the api status route');
    assert.doesNotMatch(step, /healthz/, 'the api serves no /healthz');
  });

  test(`${file}: the loop bounds are unchanged (60 tries, 10 s per request, 15 s between, exit 1 when never healthy)`, () => {
    const step = code(waitScript(file, 'https://preview.example'));
    assert.match(step, /seq 1 60\b/);
    assert.match(step, /curl -fsS --max-time 10 /);
    assert.match(step, /sleep 15\b/);
    assert.match(step, /never became healthy at \$url" >&2\n\s*exit 1\s*$/);
  });

  test(`${file}: a server that answers like the api passes on the first try, asked for /v1/status only`, async () => {
    const r = await runStep(file, api);
    assert.equal(r.status, 0, r.err);
    assert.match(r.out, /healthy after 1 tries/);
    assert.deepEqual(r.hits, ['/v1/status']);
  });

  test(`${file}: the api's own 404 on every path (the failure of run 49457284140) fails after 60 tries with exit 1`, async () => {
    const r = await runStep(file, () => ({ status: 404, body: '{"title":"Not Found"}' }));
    assert.equal(r.status, 1);
    assert.equal(r.hits.length, 60);
    assert.match(r.err, /never became healthy at http:\/\/127\.0\.0\.1:\d+\/v1\/status/);
  });

  test(`${file}: 503 (no healthy target) on every try fails with exit 1`, async () => {
    const r = await runStep(file, () => ({ status: 503, body: 'no healthy upstream' }));
    assert.equal(r.status, 1);
    assert.equal(r.hits.length, 60);
  });

  test(`${file}: a 200 that is not the status document (a page in front of the api) does not count`, async () => {
    const html = await runStep(file, () => ({ status: 200, headers: { 'content-type': 'text/html' }, body: '<html>ok</html>' }));
    assert.equal(html.status, 1);
    const redirect = await runStep(file, () => ({ status: 302, headers: { location: '/login' } }));
    assert.equal(redirect.status, 1);
  });

  test(`${file}: 503 while the target warms up, then the status document: passes on the third try`, async () => {
    const r = await runStep(file, (url, n) => (n < 3 ? { status: 503 } : api(url)));
    assert.equal(r.status, 0, r.err);
    assert.match(r.out, /healthy after 3 tries/);
  });

  test(`${file}: /healthz answering 200 is not taken as healthy (only the api's status route is)`, async () => {
    const r = await runStep(file, (url) => (url === '/healthz' ? { status: 200, body: 'ok' } : { status: 404 }));
    assert.equal(r.status, 1);
    assert.ok(r.hits.every((u) => u === '/v1/status'), r.hits.join());
  });
}

test('the per-PR preview comment links the status route, not /healthz', () => {
  const y = read('.github/workflows/preview.yml');
  assert.match(code(y), /Health: \$\{process\.env\.PREVIEW_URL\}\/v1\/status/);
  assert.doesNotMatch(code(y), /healthz/);
});

test('the preview api target group health-checks /v1/status (what the wait step probes), and infra/preview names no /healthz', () => {
  const main = code(read('infra/preview/main.tf'));
  const api = main.slice(main.indexOf('module "api" {'), main.indexOf('module "worker" {'));
  assert.match(api, /health_check_path\s*=\s*"\/v1\/status"/);
  assert.doesNotMatch(main, /healthz/);
});

test('the docs and the owner steps no longer send anyone to /healthz on the preview host', () => {
  // (the README may say the api has no /healthz; it must not tell anyone to wait for, call or check it)
  assert.doesNotMatch(read('infra/preview/README.md'), /waits for `\/healthz`|GET `?\/healthz|zuzime\.com\/healthz/, 'infra/preview/README.md');
  assert.match(read('infra/preview/README.md'), /\/v1\/status/);
  assert.doesNotMatch(read('docs/setup/mobile-release.md'), /preview\.staging\.zuzime\.com\/healthz/);
  assert.match(read('docs/setup/mobile-release.md'), /preview\.staging\.zuzime\.com\/v1\/status/);
  // The cards keep their history; each carries an amendment sentence pointing at the right path.
  for (const card of ['specs/tasks/T-1482.md', 'specs/tasks/T-1556.md']) {
    assert.match(read(card), /Amended by T-1565[^\n]*\/v1\/status/, `${card} has no amendment naming /v1/status`);
  }
});
