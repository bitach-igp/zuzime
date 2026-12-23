// Tests for tools/smoke (T-0051). Run with `node --test tools/smoke/*.test.mjs` (the root `pnpm test` does).
// The checks run against a real createApp served over node:http; local has no TLS, so the TLS probe is a fake.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SimulatorHost } from '../../apps/simulators/src/index.ts';
import { generateSigningKey } from '../../apps/api/src/auth/tokens.ts';
import { StaticFlags } from '../../apps/api/src/billing/capabilities.ts';
import { createApp } from '../../apps/api/src/app.ts';
import { createServer } from '../../apps/api/src/server.ts';
import { createTestDatabase } from '../../apps/api/src/test-db.ts';
import { buildChecks, countOperations, isClosedWithoutAlert, runChecks, VERSION_HEADER } from './checks.mjs';
import { main, parseArgs } from './index.mjs';
import { makeClient, parseTarget, targetUrl } from './lib.mjs';

const contractPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../contracts/openapi.yaml');
let db;
let apiServer;
let jitServer;
let api;
let jit;
const sent = [];

const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));
const closeServer = (s) => new Promise((resolve) => s.close(() => resolve()));
/** fetch that records every request the suite makes. */
const recordingFetch = (url, init) => {
  sent.push({ method: init?.method ?? 'GET', path: new URL(url).pathname, headers: init?.headers ?? {} });
  return fetch(url, init);
};
const lookupOk = async () => ({ address: '127.0.0.1' });
/** A host that negotiates TLS 1.3, TLS 1.2 with ECDHE + AES-GCM only, and refuses TLS 1.1 and lower (T-1541). */
const goodTls = async ({ maxVersion, ciphers }) => {
  if (maxVersion === 'TLSv1.1') throw Object.assign(new Error('tlsv1 alert protocol version'), { code: 'ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION' });
  if (maxVersion === 'TLSv1.2') {
    const offered = (ciphers ?? '').split(':');
    const gcm = offered.find((c) => /^ECDHE-(RSA|ECDSA)-AES(128|256)-GCM-SHA(256|384)$/.test(c));
    if (!gcm) throw Object.assign(new Error('ssl/tls alert handshake failure'), { code: 'ERR_SSL_SSL/TLS_ALERT_HANDSHAKE_FAILURE' });
    return { protocol: 'TLSv1.2', cipher: gcm };
  }
  return { protocol: 'TLSv1.3', cipher: 'TLS_AES_256_GCM_SHA384' };
};
/** The admin console as a stranger sees it (T-1500): the sign-in page with the security headers, and a redirect to it from every other path. */
const SECURE = { 'strict-transport-security': 'max-age=63072000; includeSubDomains', 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'content-security-policy': "default-src 'self'; frame-ancestors 'none'" };
const adminHandler = (q, res) => (q.url === '/auth/sign-in' ? res.writeHead(200, SECURE).end('<html>sign in</html>') : res.writeHead(303, { ...SECURE, location: '/auth/sign-in?next=%2F' }).end());
/** A static server for the hosts the API does not play: web, console, admin. */
const staticServer = (handler) => http.createServer((req, res) => handler(req, res));

before(async () => {
  db = await createTestDatabase();
  const app = createApp({ db, registry: new SimulatorHost().registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', flags: new StaticFlags(undefined, { 'institutions.usBanking': true }) });
  apiServer = createServer(app);
  jitServer = createServer(app, { role: 'jit' });
  api = await listen(apiServer);
  jit = await listen(jitServer);
}, 60_000);
after(async () => {
  await closeServer(apiServer);
  await closeServer(jitServer);
  await db.close();
});

const lines = () => {
  const out = [];
  return { out, report: (l) => out.push(l) };
};

test('against a local createApp every check that can run passes, and each prints one line', async () => {
  const web = staticServer((_q, res) => res.writeHead(200, { 'strict-transport-security': 'max-age=31536000; includeSubDomains', 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'content-security-policy': "default-src 'self'" }).end('ok'));
  const consoleHost = staticServer((q, res) => res.writeHead(q.url === '/healthz' ? 200 : 404).end('{}'));
  const admin = staticServer(adminHandler);
  const [webUrl, consoleUrl, adminUrl] = await Promise.all([listen(web), listen(consoleHost), listen(admin)]);
  try {
    sent.length = 0;
    const { out, report } = lines();
    const ctx = { client: makeClient({ fetchImpl: recordingFetch }), urls: { api: parseTarget(api, 'api', { allowLocal: true }), jit: parseTarget(jit, 'jit', { allowLocal: true }), web: parseTarget(webUrl, 'web', { allowLocal: true }), console: parseTarget(consoleUrl, 'console', { allowLocal: true }), admin: parseTarget(adminUrl, 'admin', { allowLocal: true }) }, contractPath, webhookPath: '/v1/webhooks/crowded', tlsProbe: goodTls, lookup: lookupOk };
    ctx.urls.api = { ...ctx.urls.api, https: true };
    const r = await runChecks(ctx, report);
    assert.equal(r.ok, true, out.join('\n'));
    assert.equal(out.length, buildChecks().length);
    assert.match(out.join('\n'), /PASS api-status: 200/);
    assert.match(out.join('\n'), /PASS jit-health/);
    assert.match(out.join('\n'), /PASS admin-public-sign-in: sign-in page 200 .*redirects \(303\) to \/auth\/sign-in/);
    assert.match(out.join('\n'), /PASS webhook-bad-signature: 401 invalid_signature/);
    assert.match(out.join('\n'), /PASS money-route-needs-auth/);
    assert.match(out.join('\n'), /SKIP api-tag/);
    assert.match(out.join('\n'), /SKIP openapi-operations/);
  } finally {
    await Promise.all([web, consoleHost, admin].map(closeServer));
  }
});

test('no check sends anything but GET, HEAD or a deliberately invalid POST, and never a credential', async () => {
  sent.length = 0;
  const closed = staticServer(adminHandler);
  const open = staticServer((q, res) => res.writeHead(200, q.url === '/healthz' ? {} : { 'strict-transport-security': 'max-age=31536000', 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'content-security-policy': "default-src 'self'" }).end('{}'));
  const [closedUrl, openUrl] = await Promise.all([listen(closed), listen(open)]);
  const local = (u, l) => parseTarget(u, l, { allowLocal: true });
  const ctx = { client: makeClient({ fetchImpl: recordingFetch }), urls: { api: { ...local(api, 'api'), https: true }, jit: local(jit, 'jit'), admin: local(closedUrl, 'admin'), console: local(openUrl, 'console'), web: local(openUrl, 'web') }, contractPath, webhookPath: '/v1/webhooks/crowded', tlsProbe: goodTls, lookup: lookupOk };
  const r = await runChecks(ctx, () => {});
  await Promise.all([closed, open].map(closeServer));
  assert.equal(r.ok, true);
  assert.ok(sent.length >= 7);
  for (const m of new Set(sent.map((s) => s.method))) assert.ok(['GET', 'HEAD', 'POST'].includes(m), m);
  const posts = sent.filter((s) => s.method === 'POST');
  assert.equal(posts.length, 1);
  for (const p of posts) {
    assert.equal(p.path, '/v1/webhooks/crowded');
    assert.equal(p.headers['x-webhook-signature'], 'sha256=' + '0'.repeat(64), 'a POST carries only a wrong signature');
  }
  for (const s of sent) assert.deepEqual(Object.keys(s.headers).filter((k) => ['authorization', 'cookie', 'x-api-key'].includes(k.toLowerCase())), []);
});

test('the client has no way to send PUT, PATCH or DELETE and refuses credential headers', async () => {
  const c = makeClient({ fetchImpl: recordingFetch });
  assert.deepEqual(Object.keys(c).sort(), ['get', 'head', 'postInvalid']);
  for (const h of ['Authorization', 'cookie', 'X-Api-Key', 'Proxy-Authorization']) {
    await assert.rejects(() => c.get(`${api}/v1/status`, { headers: { [h]: 'x' } }), /never sends a credential/);
    await assert.rejects(() => c.postInvalid(`${api}/v1/status`, '{}', { [h]: 'x' }), /never sends a credential/);
  }
});

test('a path cannot leave the vetted origin', () => {
  const t = parseTarget('https://api.example', 'api');
  assert.equal(targetUrl(t, '/v1/webhooks/crowded'), 'https://api.example/v1/webhooks/crowded');
  for (const p of ['.evil.example/x', '//evil.example/x', 'v1/x', '/a\\b', '/a b', '', undefined, 'https://evil.example/']) assert.throws(() => targetUrl(t, p), /--?path|must start|leaves/, String(p));
});

test('the first failure stops the run and names the check', async () => {
  const { out, report } = lines();
  const bad = staticServer((_q, res) => res.writeHead(503).end('{}'));
  const url = await listen(bad);
  try {
    const checks = buildChecks();
    const ctx = { client: makeClient(), urls: { api: { ...parseTarget(url, 'api', { allowLocal: true }), https: true } }, contractPath, webhookPath: '/x', tlsProbe: goodTls };
    const r = await runChecks(ctx, report, { checks });
    assert.equal(r.ok, false);
    assert.equal(out.length, 1);
    assert.match(out[0], /^FAIL api-status: GET \/v1\/status answered 503/);
  } finally {
    await closeServer(bad);
  }
});

test('the CLI refuses http:// (except local with --allow-local), credentials and a missing base URL, and exits 1', async () => {
  for (const argv of [['--base-url', 'http://api.staging.example'], ['--base-url', 'http://127.0.0.1:1'], ['--base-url', 'https://u:p@api.staging.example'], ['--base-url', 'ftp://x.example'], [], ['--base-url', 'https://api.example', '--jit-url', 'http://jit.example'], ['--base-url', 'https://api.example', '--bogus'], ['--base-url', 'https://api.example', '--webhook-path', '.evil.example/x']]) {
    const { out, report } = lines();
    assert.equal(await main(argv, {}, { out: report, fetchImpl: () => assert.fail('no request may be sent') }), 1, argv.join(' '));
    assert.match(out[0], /^FAIL setup:/);
  }
  const { out, report } = lines();
  await main(['--base-url', 'http://127.0.0.1:1'], {}, { out: report });
  assert.match(out[0], /must be https:\/\/ .*--allow-local/);
});

test('the CLI runs end to end against the local API, reading options from the environment', async () => {
  const { out, report } = lines();
  const code = await main(['--allow-local'], { SMOKE_BASE_URL: api, SMOKE_JIT_URL: jit }, { out: report, tlsProbe: goodTls, contractPath, lookup: lookupOk });
  assert.equal(code, 0, out.join('\n'));
  assert.match(out.at(-1), /^smoke: \d+ passed, \d+ skipped$/);
});

test('--strict turns a skipped check into a failure', async () => {
  const { out, report } = lines();
  const code = await main(['--allow-local', '--strict'], { SMOKE_BASE_URL: api }, { out: report, tlsProbe: goodTls, contractPath });
  assert.equal(code, 1);
  assert.match(out.join('\n'), /FAIL api-tag: no expected tag given .*--strict/);
});

test('the tag check compares an expected tag with the version header or body, and skips when the API exposes none', async () => {
  const run = (impl, expectedTag) => {
    const c = buildChecks().find((x) => x.name === 'api-tag');
    const fetchImpl = async () => impl();
    return c.run({ client: makeClient({ fetchImpl }), urls: { api: parseTarget('https://api.example', 'api') }, expectedTag });
  };
  const res = (body, headers = {}) => new globalThis.Response(JSON.stringify(body), { status: 200, headers });
  assert.match(await run(() => res({}, { [VERSION_HEADER]: 'sha-abc' }), 'sha-abc'), /sha-abc/);
  assert.match(await run(() => res({ version: 'sha-abc' }), 'sha-abc'), /sha-abc/);
  await assert.rejects(() => run(() => res({}, { [VERSION_HEADER]: 'sha-old' }), 'sha-abc'), /deployed tag is sha-old, expected sha-abc/);
  await assert.rejects(() => run(() => res({ capabilities: {} }), 'sha-abc'), /exposes no deployed tag/);
});

test('the OpenAPI check compares the served operation count with the committed contract', async () => {
  const committed = countOperations((await import('node:fs')).readFileSync(contractPath, 'utf8'));
  assert.ok(committed > 100);
  const doc = (n) => JSON.stringify({ paths: Object.fromEntries(Array.from({ length: n }, (_, i) => [`/p${i}`, { get: {} }])) });
  const run = (n) => buildChecks().find((x) => x.name === 'openapi-operations').run({ client: makeClient({ fetchImpl: async () => new globalThis.Response(doc(n)) }), openapiUrl: 'https://api.example/openapi.json', contractPath });
  assert.match(await run(committed), new RegExp(`${committed} operations`));
  await assert.rejects(() => run(committed - 1), /has the committed|committed contracts\/openapi.yaml has/);
  assert.equal(countOperations('paths:\n  /a:\n    get:\n    post:\n  /b:\n    delete:\ncomponents:\n    get:\n'), 3);
});

test('the TLS check wants TLS 1.3, TLS 1.2 with a strong cipher only, and nothing older', async () => {
  const run = (probe) => buildChecks().find((x) => x.name === 'api-tls-modern').run({ urls: { api: parseTarget('https://api.example', 'api') }, tlsProbe: probe });
  const refusal = (code, message) => Object.assign(new Error(message), { code });
  const handshakeFailure = () => refusal('ERR_SSL_SSL/TLS_ALERT_HANDSHAKE_FAILURE', 'ssl/tls alert handshake failure');
  const versionAlert = () => refusal('ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION', 'tlsv1 alert protocol version');
  assert.match(await run(goodTls), /TLS 1.3 negotiated.*TLS 1.2 only with ECDHE AES-GCM.*TLS 1.1 and lower refused/);
  assert.equal(buildChecks().some((x) => x.name === 'api-tls13-only'), false);

  // TLS 1.3 is mandatory.
  await assert.rejects(() => run(async (o) => (o.minVersion === 'TLSv1.3' ? Promise.reject(new Error('no cert')) : goodTls(o))), /did not complete a TLS 1.3 handshake: no cert/);
  await assert.rejects(() => run(async (o) => (o.minVersion === 'TLSv1.3' ? { protocol: 'TLSv1.2' } : goodTls(o))), /TLS 1.3 was asked for and TLSv1.2 was negotiated/);

  // TLS 1.2 with a strong cipher must work (Android 7 to 9 have no TLS 1.3) and only with an allowed one.
  await assert.rejects(() => run(async (o) => (o.maxVersion === 'TLSv1.2' && /GCM/.test(o.ciphers ?? '') ? Promise.reject(handshakeFailure()) : goodTls(o))), /TLS 1.2 with ECDHE AES-GCM was refused/);
  await assert.rejects(() => run(async (o) => (o.maxVersion === 'TLSv1.2' && /GCM/.test(o.ciphers ?? '') ? Promise.reject(new Error('certificate has expired')) : goodTls(o))), /TLS 1.2 with ECDHE AES-GCM did not complete: certificate has expired/);
  await assert.rejects(() => run(async (o) => (o.maxVersion === 'TLSv1.2' && /GCM/.test(o.ciphers ?? '') ? { protocol: 'TLSv1.2', cipher: 'ECDHE-RSA-AES128-SHA256' } : goodTls(o))), /negotiated ECDHE-RSA-AES128-SHA256.*not an allowed/);

  // A weak-only TLS 1.2 offer (CBC, no forward secrecy) must be refused, with the handshake-failure alert (a bare close with no alert is accepted only next to a control: see the T-1564 test below) and nothing vaguer.
  const seen = [];
  await run(async (o) => { seen.push(o); return goodTls(o); });
  const weak = seen.find((o) => o.maxVersion === 'TLSv1.2' && !/GCM/.test(o.ciphers ?? ''));
  assert.ok(weak, 'a TLS 1.2 probe offers only non-GCM ciphers');
  assert.ok(weak.ciphers.split(':').every((c) => !/GCM|CHACHA/.test(c)) && weak.ciphers.split(':').some((c) => /^AES(128|256)-SHA/.test(c)) && weak.ciphers.split(':').some((c) => /^ECDHE-.*-SHA/.test(c)), 'the weak offer holds RSA key exchange and CBC suites');
  await assert.rejects(() => run(async (o) => (o.maxVersion === 'TLSv1.2' && !/GCM/.test(o.ciphers ?? '') ? { protocol: 'TLSv1.2', cipher: 'AES128-SHA' } : goodTls(o))), /completed a TLS 1.2 handshake with AES128-SHA when offered only CBC and non-forward-secret ciphers/);
  for (const e of [Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }), new Error('connect ECONNREFUSED'), new Error('certificate has expired'), new Error('timed out'), refusal('ERR_SSL_NO_CIPHERS_AVAILABLE', 'no ciphers available')]) {
    await assert.rejects(() => run(async (o) => (o.maxVersion === 'TLSv1.2' && !/GCM/.test(o.ciphers ?? '') ? Promise.reject(e) : goodTls(o))), /could not tell whether TLS 1.2 with a weak cipher is refused/);
  }

  // TLS 1.1 and lower: refused with either server alert, protocol_version (70) or handshake_failure (40; AWS ALBs are believed to send it).
  await assert.rejects(() => run(async (o) => (o.maxVersion === 'TLSv1.1' ? { protocol: 'TLSv1.1' } : goodTls(o))), /completed a handshake at TLSv1.1 when offered TLS 1.1 at most/);
  assert.match(await run(async (o) => (o.maxVersion === 'TLSv1.1' ? Promise.reject(new Error('unsupported protocol')) : goodTls(o))), /TLS 1.1 and lower refused/);
  assert.match(await run(async (o) => (o.maxVersion === 'TLSv1.1' ? Promise.reject(versionAlert()) : goodTls(o))), /refused/);
  assert.match(await run(async (o) => (o.maxVersion === 'TLSv1.1' ? Promise.reject(handshakeFailure()) : goodTls(o))), /TLS 1.1 and lower refused/);
  for (const e of [Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }), new Error('connect ECONNREFUSED'), new Error('certificate has expired'), new Error('timed out'), refusal('ERR_SSL_NO_PROTOCOLS_AVAILABLE', 'no protocols available')]) {
    await assert.rejects(() => run(async (o) => (o.maxVersion === 'TLSv1.1' ? Promise.reject(e) : goodTls(o))), /could not tell whether TLS 1.1 and lower are refused/);
  }
  // The old-protocol probe must be able to offer TLS 1.0 and 1.1 at all (node's floor is 1.2).
  assert.ok(seen.some((o) => o.maxVersion === 'TLSv1.1' && o.minVersion === 'TLSv1'));
});

test('isClosedWithoutAlert matches node\'s premature-close error and nothing else', () => {
  const closed = Object.assign(new Error('Client network socket disconnected before secure TLS connection was established'), { code: 'ECONNRESET' });
  assert.equal(isClosedWithoutAlert(closed), true);
  // Either signal alone is enough: the code, or the message without a code.
  assert.equal(isClosedWithoutAlert(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })), true);
  assert.equal(isClosedWithoutAlert(new Error('Client network socket disconnected before secure TLS connection was established')), true);
  for (const e of [
    Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:443'), { code: 'ECONNREFUSED' }),
    Object.assign(new Error('getaddrinfo ENOTFOUND api.example'), { code: 'ENOTFOUND' }),
    Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' }),
    new Error('timed out'),
    new Error('certificate has expired'),
    Object.assign(new Error('no ciphers available'), { code: 'ERR_SSL_NO_CIPHERS_AVAILABLE' }),
    Object.assign(new Error('ssl/tls alert handshake failure'), { code: 'ERR_SSL_SSL/TLS_ALERT_HANDSHAKE_FAILURE' }),
    undefined,
    null,
    'Client network socket disconnected',
  ]) assert.equal(isClosedWithoutAlert(e), false, String(e?.message ?? e));
});

// The ALB answers a hello that shares no cipher (or no version) by closing the TCP connection with no TLS alert (staging smoke run 49444327989).
// A close counts as the policy's refusal only when a repeat of the strong TLS 1.2 offer, right after it, still completes: that control proves
// the host was answering. Everything else stays fail-closed.
test('a close without a TLS alert is a refusal only when the strong-offer control completes (weak-cipher and TLS 1.1 probes)', async () => {
  const closedErr = () => Object.assign(new Error('Client network socket disconnected before secure TLS connection was established'), { code: 'ECONNRESET' });
  const isStrong = (o) => o.maxVersion === 'TLSv1.2' && /GCM/.test(o.ciphers ?? '');
  const isWeak = (o) => o.maxVersion === 'TLSv1.2' && !/GCM/.test(o.ciphers ?? '');
  const isOld = (o) => o.maxVersion === 'TLSv1.1';
  /** A probe that records every call; `probeIs` picks the probe whose answer is replaced by `answer`; `control` answers every strong call after the first (the check's own step 2 is the first). */
  const harness = (probeIs, answer, control = goodTls) => {
    const calls = [];
    let strong = 0;
    const probe = async (o) => {
      calls.push(isStrong(o) ? 'strong' : isWeak(o) ? 'weak' : isOld(o) ? 'old' : 'tls13');
      if (isStrong(o)) {
        strong += 1;
        return strong === 1 ? goodTls(o) : control(o);
      }
      return probeIs(o) ? answer() : goodTls(o);
    };
    return { calls, run: () => buildChecks().find((x) => x.name === 'api-tls-modern').run({ urls: { api: parseTarget('https://api.example', 'api') }, tlsProbe: probe }) };
  };
  const alert40 = () => Promise.reject(Object.assign(new Error('ssl/tls alert handshake failure'), { code: 'ERR_SSL_SSL/TLS_ALERT_HANDSHAKE_FAILURE' }));
  const alert70 = () => Promise.reject(Object.assign(new Error('tlsv1 alert protocol version'), { code: 'ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION' }));
  const closed = () => Promise.reject(closedErr());
  const controlFails = () => Promise.reject(new Error('connect ECONNREFUSED'));
  const probes = [
    { label: 'weak-cipher', probeIs: isWeak, what: 'TLS 1.2 with a weak cipher is', completes: { protocol: 'TLSv1.2', cipher: 'AES128-SHA' }, completed: /completed a TLS 1.2 handshake with AES128-SHA/, order: ['tls13', 'strong', 'weak', 'strong', 'old'], silent: /weak offer refused by a close without an alert, host proven answering/ },
    { label: 'TLS 1.1', probeIs: isOld, what: 'TLS 1.1 and lower are', completes: { protocol: 'TLSv1.1', cipher: 'AES128-SHA' }, completed: /completed a handshake at TLSv1.1/, order: ['tls13', 'strong', 'weak', 'old', 'strong'], silent: /TLS 1.1 and lower refused \(by a close without an alert, host proven answering\)/ },
  ];
  for (const { label, probeIs, what, completes, completed, order, silent } of probes) {
    // closes without an alert + the control completes with an allowed cipher: the policy's refusal, so the check passes.
    const ok = harness(probeIs, closed);
    const line = await ok.run();
    assert.match(line, /TLS 1.3 negotiated.*TLS 1.1 and lower refused/, label);
    assert.match(line, silent, `${label}: the summary says the refusal was a silent close`);
    assert.deepEqual(ok.calls, order, `${label}: the control runs right after the close`);
    assert.equal(ok.calls.filter((c) => c === 'strong').length, 2, `${label}: one control`);

    // closes + the control fails: indistinguishable from a network failure, both errors in the message.
    const down = harness(probeIs, closed, controlFails);
    await assert.rejects(() => down.run(), (e) => e.constructor.name === 'Fail' && e.message.includes(`could not tell whether ${what} refused`) && /told apart from a network failure/.test(e.message) && e.message.includes('Client network socket disconnected before secure TLS connection was established') && e.message.includes('connect ECONNREFUSED'), label);
    // the control times out: same.
    await assert.rejects(() => harness(probeIs, closed, () => Promise.reject(new Error('timed out'))).run(), /could not tell whether .* refused.*control handshake.*failed right after it \(timed out\).*told apart from a network failure/, label);
    // closes + the control completes with a cipher the policy does not allow: not a pass either.
    await assert.rejects(() => harness(probeIs, closed, async () => ({ protocol: 'TLSv1.2', cipher: 'ECDHE-RSA-AES128-SHA256' })).run(), /could not tell whether .* refused.*ECDHE-RSA-AES128-SHA256/, label);
    await assert.rejects(() => harness(probeIs, closed, async () => ({ protocol: 'TLSv1.3', cipher: 'TLS_AES_256_GCM_SHA384' })).run(), /could not tell whether .* refused/, label);

    // a timeout is never a refusal, and no control is run to rescue it.
    const slow = harness(probeIs, () => Promise.reject(new Error('timed out')));
    await assert.rejects(() => slow.run(), new RegExp(`could not tell whether ${what} refused: timed out`), label);
    assert.equal(slow.calls.filter((c) => c === 'strong').length, 1, `${label}: no control after a timeout`);
    // neither are connection refused, DNS, certificate or local OpenSSL errors.
    for (const e of [Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:443'), { code: 'ECONNREFUSED' }), Object.assign(new Error('getaddrinfo ENOTFOUND api.example'), { code: 'ENOTFOUND' }), new Error('certificate has expired'), Object.assign(new Error('no ciphers available'), { code: 'ERR_SSL_NO_CIPHERS_AVAILABLE' })]) {
      const h = harness(probeIs, () => Promise.reject(e));
      await assert.rejects(() => h.run(), new RegExp(`could not tell whether ${what} refused`), `${label}: ${e.message}`);
      assert.equal(h.calls.filter((c) => c === 'strong').length, 1, `${label}: no control for ${e.message}`);
    }
    // a handshake that completes still fails, with no control.
    const done = harness(probeIs, async () => completes);
    await assert.rejects(() => done.run(), completed, label);
    assert.equal(done.calls.filter((c) => c === 'strong').length, 1, `${label}: no control for a completed handshake`);
  }

  // An explicit alert still passes without any control: weak offer with alert 40; TLS 1.1 with alert 70 or 40.
  for (const [probeIs, answer] of [[isWeak, alert40], [isOld, alert70], [isOld, alert40]]) {
    const h = harness(probeIs, answer);
    assert.match(await h.run(), /TLS 1.1 and lower refused/);
    assert.equal(h.calls.filter((c) => c === 'strong').length, 1, 'an alert needs no control');
    assert.doesNotMatch(await harness(probeIs, answer).run(), /without an alert/);
  }
  // The control is the strong TLS 1.2 offer itself, not a weaker one.
  const seen = [];
  await buildChecks().find((x) => x.name === 'api-tls-modern').run({ urls: { api: parseTarget('https://api.example', 'api') }, tlsProbe: async (o) => { seen.push(o); return isWeak(o) ? closed() : goodTls(o); } });
  const strongOffers = seen.filter(isStrong);
  assert.equal(strongOffers.length, 2);
  assert.deepEqual(strongOffers[1], { host: 'api.example', port: 443, minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2', ciphers: strongOffers[0].ciphers });
});

test('the admin check passes on the sign-in page with its headers and a sessionless redirect or 401, and fails on anything that would show the console or hide the host', async () => {
  const run = (impl, lookup = lookupOk) => buildChecks().find((x) => x.name === 'admin-public-sign-in').run({ lookup, client: makeClient({ fetchImpl: async (url) => impl(new URL(url).pathname) }), urls: { admin: parseTarget('https://admin.example', 'admin') } });
  const res = (status, headers = {}, body = '') => new globalThis.Response(body || null, { status, headers });
  const page = () => res(200, SECURE, '<html>sign in</html>');
  const redirect = (location = '/auth/sign-in?next=%2F', status = 303) => res(status, { ...SECURE, location });
  const net = (code) => () => { throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(code), { code }) }); };
  // The good shapes: the console as a stranger sees it.
  assert.match(await run((p) => (p === '/auth/sign-in' ? page() : redirect())), /200.*redirects \(303\) to \/auth\/sign-in/);
  assert.match(await run((p) => (p === '/auth/sign-in' ? page() : redirect('https://admin.example/auth/sign-in', 307))), /\(307\)/);
  assert.match(await run((p) => (p === '/auth/sign-in' ? page() : res(401, SECURE, '{}'))), /answers 401/);
  // A page that is not the sign-in page, or lacks a header, is not the hardened console.
  await assert.rejects(() => run((p) => (p === '/auth/sign-in' ? res(404) : redirect())), /answered 404, wanted 200/);
  const without = (name) => Object.fromEntries(Object.entries(SECURE).filter(([k]) => k !== name));
  const noHsts = without('strict-transport-security');
  await assert.rejects(() => run((p) => (p === '/auth/sign-in' ? res(200, noHsts, 'x') : redirect())), /Strict-Transport-Security/);
  const noCsp = without('content-security-policy');
  await assert.rejects(() => run((p) => (p === '/auth/sign-in' ? res(200, noCsp, 'x') : redirect())), /Content-Security-Policy/);
  // A request with no session must never be answered with a page.
  await assert.rejects(() => run((p) => (p === '/auth/sign-in' ? page() : res(200, SECURE, '<nav>customers</nav>'))), /console would be open/);
  for (const status of [404, 500, 502]) await assert.rejects(() => run((p) => (p === '/auth/sign-in' ? page() : res(status, SECURE))), /wanted a redirect to sign-in or 401/, String(status));
  // A redirect elsewhere (another host, another path) or with a body is not the sign-in redirect.
  await assert.rejects(() => run((p) => (p === '/auth/sign-in' ? page() : redirect('https://evil.example/auth/sign-in'))), /wanted this host's \/auth\/sign-in/);
  await assert.rejects(() => run((p) => (p === '/auth/sign-in' ? page() : redirect('/customers'))), /wanted this host's \/auth\/sign-in/);
  await assert.rejects(() => run((p) => (p === '/auth/sign-in' ? page() : res(303, { ...SECURE, location: '/auth/sign-in' }, 'x'.repeat(3000)))), /large body/);
  // A WAF refusal (the old "closed" answer) now fails, and says why.
  await assert.rejects(() => run(() => res(403)), /WAF refused this runner/);
  await assert.rejects(() => run((p) => (p === '/auth/sign-in' ? page() : res(403))), /WAF refused this runner/);
  // The host must answer: a refused or timed-out connection, or a name that does not resolve, is a failure, not a closed door.
  for (const code of ['ECONNREFUSED', 'ETIMEDOUT', 'CERT_HAS_EXPIRED']) await assert.rejects(() => run(net(code)), new RegExp(`did not answer: ${code}`));
  await assert.rejects(() => run(page, async () => { throw Object.assign(new Error('nx'), { code: 'ENOTFOUND' }); }), /does not resolve/);
});

test('the web header check names every missing header, and the webhook check fails on a 200 or a duplicate', async () => {
  const web = (headers) => buildChecks().find((x) => x.name === 'web-security-headers').run({ client: makeClient({ fetchImpl: async () => new globalThis.Response('ok', { headers }) }), urls: { web: parseTarget('https://web.example', 'web') } });
  await assert.rejects(() => web({ 'x-content-type-options': 'nosniff' }), (e) => /Strict-Transport-Security/.test(e.message) && /frame/.test(e.message) && /Content-Security-Policy/.test(e.message) && !/nosniff/.test(e.message));
  await assert.rejects(() => web({ 'strict-transport-security': 'max-age=60', 'x-content-type-options': 'nosniff', 'content-security-policy': "frame-ancestors 'none'" }), /max-age/);
  await web({ 'strict-transport-security': 'max-age=31536000', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'self'; frame-ancestors 'none'" });
});

test('the webhook check wants a real 401 invalid_signature, skips a 404 or the closed route and fails anything else', async () => {
  const hook = (res, webhookPath = '/v1/webhooks/crowded') => buildChecks().find((x) => x.name === 'webhook-bad-signature').run({ client: makeClient({ fetchImpl: async () => res() }), urls: { api: parseTarget('https://api.example', 'api') }, webhookPath });
  const problem = (status, code) => () => new globalThis.Response(JSON.stringify({ status, code }), { status });
  assert.match(await hook(problem(401, 'invalid_signature')), /401 invalid_signature/);
  await assert.rejects(() => hook(problem(404, 'NOT_FOUND')), (e) => e.constructor.name === 'Skip' && /404/.test(e.message));
  const closed = () => new globalThis.Response(JSON.stringify({ status: 429, code: 'RATE_LIMITED', title: 'US banking is not available' }), { status: 429 });
  await assert.rejects(() => hook(closed), (e) => e.constructor.name === 'Skip' && /429/.test(e.message));
  // T-1934: the edge refuses a caller outside the provider allow-list with a 403 that has no problem body; a 403 from the API has a code.
  await assert.rejects(() => hook(() => new globalThis.Response('<html><body><h1>403 Forbidden</h1></body></html>', { status: 403 })), (e) => e.constructor.name === 'Skip' && /403/.test(e.message));
  await assert.rejects(() => hook(problem(403, 'FORBIDDEN')), (e) => e.constructor.name !== 'Skip' && /wanted 401/.test(e.message));
  // Any other 429, a rate limit's among them, is not the closed route; a 503 is a failure.
  await assert.rejects(() => hook(problem(429, 'RATE_LIMITED')), (e) => e.constructor.name !== 'Skip' && /wanted 401/.test(e.message));
  await assert.rejects(() => hook(problem(503, 'PROVIDER_UNAVAILABLE')), (e) => e.constructor.name !== 'Skip' && /wanted 401/.test(e.message));
  await assert.rejects(() => hook(problem(401, 'UNAUTHENTICATED')), /invalid_signature/);
  await assert.rejects(() => hook(problem(422, 'VALIDATION_FAILED')), /wanted 401/);
  await assert.rejects(() => hook(problem(200, 'x')), /accepted with 200/);
  await assert.rejects(() => hook(problem(500, 'INTERNAL')), /wanted 401/);
  await assert.rejects(() => hook(problem(401, 'invalid_signature'), '.evil.example/x'), /--webhook-path/);
});

test('against the real API the forged delivery is refused 401 invalid_signature when the flag is on', async () => {
  const { out, report } = lines();
  const ctx = { client: makeClient(), urls: { api: parseTarget(api, 'api', { allowLocal: true }) }, webhookPath: '/v1/webhooks/crowded' };
  const r = await runChecks(ctx, report, { checks: buildChecks().filter((c) => c.name === 'webhook-bad-signature') });
  assert.equal(r.ok, true, out.join('\n'));
  assert.match(out[0], /PASS webhook-bad-signature: 401 invalid_signature/);
  // A wrong path is a 404 from the real router: skipped, so strict fails it.
  const wrong = await runChecks({ ...ctx, webhookPath: '/v1/webhooks/nope' }, () => {}, { strict: true, checks: buildChecks().filter((c) => c.name === 'webhook-bad-signature') });
  assert.equal(wrong.ok, false);
});

test('parseArgs reads flags over the environment', () => {
  const o = parseArgs(['--base-url', 'https://a.example', '--strict'], { SMOKE_BASE_URL: 'https://b.example', SMOKE_WEB_URL: 'https://w.example' });
  assert.deepEqual(o, { 'base-url': 'https://a.example', 'web-url': 'https://w.example', strict: true });
});
