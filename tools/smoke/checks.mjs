// The smoke checks (T-0051). Each check is { name, run(ctx) }: it returns a one-line detail when it passes, throws Fail
// (via fail()) when it does not, and throws Skip (via skip()) when it cannot tell. Every request is a GET or HEAD, or a POST
// that is deliberately invalid (a forged webhook signature); no check creates data.
import fs from 'node:fs';
import dns from 'node:dns';
import tls from 'node:tls';
import { fail, skip, targetUrl } from './lib.mjs';

export const STATUS_CAPABILITIES = ['wallet', 'card', 'p2p', 'fx', 'payouts'];
export const CAPABILITY_STATES = ['ok', 'degraded', 'off'];
/** The header or body field a deployed API may carry its image tag in. The API exposes none today (see docs/setup/deploy.md). */
export const VERSION_HEADER = 'x-zuz-version';

const join = (origin, path) => `${origin}${path}`;

/** Operations in an OpenAPI document: JSON text, or the committed YAML (a line scan of the path table; no parser dependency). */
export function countOperations(text) {
  const methods = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options']);
  try {
    const doc = JSON.parse(text);
    if (doc && typeof doc === 'object' && doc.paths) return Object.values(doc.paths).reduce((n, p) => n + Object.keys(p ?? {}).filter((k) => methods.has(k)).length, 0);
  } catch {
    // not JSON: read it as YAML below
  }
  let inPaths = false;
  let n = 0;
  for (const line of text.split(/\r?\n/)) {
    if (/^paths:\s*$/.test(line)) inPaths = true;
    else if (/^\S/.test(line) && !line.startsWith('#')) inPaths = false;
    else if (inPaths && /^ {4}(get|post|put|patch|delete|head|options):/.test(line)) n += 1;
  }
  return n;
}

/** Security headers the web host must send, with what each is for. A failure names every missing one. */
export const WEB_HEADER_RULES = [
  { name: 'strict-transport-security', test: (h) => /max-age=(\d+)/i.exec(h('strict-transport-security') ?? '')?.[1] >= 15_552_000, need: 'Strict-Transport-Security with max-age of at least 15552000 (180 days)' },
  { name: 'x-content-type-options', test: (h) => (h('x-content-type-options') ?? '').toLowerCase() === 'nosniff', need: 'X-Content-Type-Options: nosniff' },
  { name: 'frame protection', test: (h) => /^(deny|sameorigin)$/i.test((h('x-frame-options') ?? '').trim()) || /frame-ancestors\s/i.test(h('content-security-policy') ?? ''), need: 'X-Frame-Options DENY or SAMEORIGIN, or a CSP frame-ancestors directive' },
  { name: 'content-security-policy', test: (h) => (h('content-security-policy') ?? '').trim() !== '', need: 'a Content-Security-Policy header' },
];

/** What the load balancers' ELBSecurityPolicy-TLS13-1-2-Res-2021-06 allows at TLS 1.2 (T-1541): ECDHE with AES-GCM, nothing else. */
export const TLS12_ALLOWED_CIPHERS = new Set(['ECDHE-ECDSA-AES128-GCM-SHA256', 'ECDHE-RSA-AES128-GCM-SHA256', 'ECDHE-ECDSA-AES256-GCM-SHA384', 'ECDHE-RSA-AES256-GCM-SHA384']);
const TLS12_STRONG_OFFER = [...TLS12_ALLOWED_CIPHERS].join(':');
/** CBC suites with and without forward secrecy, and RSA key exchange; no AEAD suite. A host on the Res policy shares none of them. */
const TLS12_WEAK_OFFER = ['ECDHE-RSA-AES128-SHA256', 'ECDHE-RSA-AES256-SHA384', 'ECDHE-RSA-AES128-SHA', 'ECDHE-RSA-AES256-SHA', 'ECDHE-ECDSA-AES128-SHA256', 'ECDHE-ECDSA-AES256-SHA384', 'AES128-SHA256', 'AES256-SHA256', 'AES128-SHA', 'AES256-SHA'].join(':');
/** node's OpenSSL refuses to offer TLS 1.0 and 1.1 at its default security level; lowering it for this probe only lets the hello go out. */
const TLS_LEGACY_OFFER = 'DEFAULT:@SECLEVEL=0';

/** The server's handshake-failure alert (no cipher in common). A local error such as "no ciphers available" is not this. */
export function isHandshakeRefusal(e) {
  return /alert[_ ]handshake[_ ]failure|ALERT_HANDSHAKE_FAILURE/i.test(`${e?.code ?? ''} ${e?.message ?? ''}`);
}

/**
 * node's error when the server closes the TCP connection during the handshake without sending a TLS alert: code ECONNRESET, message
 * "Client network socket disconnected before secure TLS connection was established". An AWS ALB answers a hello that shares no cipher
 * (and, believed, no version) this way. It is also what a dropped network looks like, so it is a refusal only next to a control (see api-tls-modern).
 */
export function isClosedWithoutAlert(e) {
  return e?.code === 'ECONNRESET' || /Client network socket disconnected before secure TLS connection was established/i.test(e?.message ?? '');
}

/** A handshake refused because of the protocol version (what a host that does not offer TLS 1.1 sends to a TLS 1.1 client). */
export function isVersionRefusal(e) {
  const text = `${e?.code ?? ''} ${e?.message ?? ''}`;
  return e?.code === 'ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION' || /protocol version|unsupported protocol/i.test(text);
}

/** What the TLS probes do: injected in the tests, node:tls in the CLI. Resolves with the negotiated protocol and cipher, rejects on failure. */
export function realTlsProbe({ host, port, minVersion, maxVersion, ciphers, timeoutMs = 10_000 }) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ host: host.replace(/^\[|\]$/g, ''), port, servername: host.replace(/^\[|\]$/g, ''), ...(minVersion ? { minVersion } : {}), ...(maxVersion ? { maxVersion } : {}), ...(ciphers ? { ciphers } : {}), timeout: timeoutMs }, () => {
      const protocol = socket.getProtocol();
      socket.end();
      resolve({ protocol, cipher: socket.getCipher()?.name });
    });
    socket.once('timeout', () => {
      socket.destroy();
      reject(new Error('timed out'));
    });
    socket.once('error', reject);
  });
}

/**
 * ctx = { client, urls: { api, jit?, admin?, console?, web? } (parsed targets), expectedTag?, openapiUrl?, contractPath,
 *         webhookPath, tlsProbe, now }
 */
export function buildChecks() {
  return [
    {
      name: 'api-status',
      async run({ client, urls }) {
        const r = await client.get(join(urls.api.origin, '/v1/status'));
        if (r.status !== 200) fail(`GET /v1/status answered ${r.status}, wanted 200`);
        const caps = r.json?.capabilities;
        if (!caps || typeof caps !== 'object') fail('GET /v1/status has no capabilities object');
        for (const c of STATUS_CAPABILITIES) if (!CAPABILITY_STATES.includes(caps[c])) fail(`capability ${c} is ${JSON.stringify(caps[c])}, not one of ${CAPABILITY_STATES.join('/')}`);
        return `200, ${STATUS_CAPABILITIES.map((c) => `${c}=${caps[c]}`).join(' ')}`;
      },
    },
    {
      name: 'api-tag',
      async run({ client, urls, expectedTag }) {
        if (!expectedTag) skip('no expected tag given (--expected-tag or SMOKE_EXPECTED_TAG)');
        const r = await client.get(join(urls.api.origin, '/v1/status'));
        const reported = r.header(VERSION_HEADER) ?? (typeof r.json?.version === 'string' ? r.json.version : undefined) ?? (typeof r.json?.tag === 'string' ? r.json.tag : undefined);
        if (reported === undefined) skip(`the API exposes no deployed tag (no ${VERSION_HEADER} header, no version or tag in the /v1/status body); expected ${expectedTag}`);
        if (reported !== expectedTag) fail(`deployed tag is ${reported}, expected ${expectedTag}`);
        return `deployed tag ${reported}`;
      },
    },
    {
      name: 'openapi-operations',
      async run({ client, openapiUrl, contractPath }) {
        if (!openapiUrl) skip('no served OpenAPI document to compare (--openapi-url); the API serves none today');
        const r = await client.get(openapiUrl);
        if (r.status !== 200) fail(`GET ${openapiUrl} answered ${r.status}, wanted 200`);
        const served = countOperations(r.text);
        const committed = countOperations(fs.readFileSync(contractPath, 'utf8'));
        if (committed === 0) fail(`found no operations in ${contractPath}`);
        if (served !== committed) fail(`served document has ${served} operations, committed contracts/openapi.yaml has ${committed}`);
        return `${served} operations, equal to the committed contract`;
      },
    },
    {
      name: 'api-tls-modern',
      async run({ urls, tlsProbe }) {
        const t = urls.api;
        if (!t.https) skip('the API URL is http (local); nothing to negotiate');
        const target = { host: t.host, port: t.port };
        const why = (e) => (e instanceof Error ? e.message : String(e));
        // 1. TLS 1.3 must be negotiated.
        let modern;
        try {
          modern = await tlsProbe({ ...target, minVersion: 'TLSv1.3' });
        } catch (e) {
          fail(`the API host did not complete a TLS 1.3 handshake: ${why(e)}`);
        }
        if (modern.protocol !== 'TLSv1.3') fail(`TLS 1.3 was asked for and ${modern.protocol} was negotiated`);
        // 2. TLS 1.2 is accepted (Android 7 to 9 have no TLS 1.3), and only with ECDHE and AES-GCM.
        let strong;
        try {
          strong = await tlsProbe({ ...target, minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2', ciphers: TLS12_STRONG_OFFER });
        } catch (e) {
          fail(isHandshakeRefusal(e) ? `TLS 1.2 with ECDHE AES-GCM was refused: ${why(e)}` : `TLS 1.2 with ECDHE AES-GCM did not complete: ${why(e)}`);
        }
        if (strong.protocol !== 'TLSv1.2' || !TLS12_ALLOWED_CIPHERS.has(strong.cipher)) fail(`TLS 1.2 negotiated ${strong.cipher ?? 'no cipher'} at ${strong.protocol}, which is not an allowed TLS 1.2 cipher (ECDHE with AES-GCM)`);
        // A refusal that arrives as a close with no alert is taken only when the strong offer, repeated right after it, still completes with an allowed
        // cipher: that proves the host was answering, so the close was the policy and not the network. Any failure of the control fails the check.
        const strongOffer = { ...target, minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2', ciphers: TLS12_STRONG_OFFER };
        const control = async (what, closed) => {
          let c;
          try {
            c = await tlsProbe(strongOffer);
          } catch (e) {
            fail(`could not tell whether ${what} refused: the host closed the connection without a TLS alert (${why(closed)}) and the control handshake (TLS 1.2 with ECDHE AES-GCM) failed right after it (${why(e)}), so the close could not be told apart from a network failure`);
          }
          if (c.protocol !== 'TLSv1.2' || !TLS12_ALLOWED_CIPHERS.has(c.cipher)) fail(`could not tell whether ${what} refused: the host closed the connection without a TLS alert (${why(closed)}) and the control handshake (TLS 1.2 with ECDHE AES-GCM) negotiated ${c.cipher ?? 'no cipher'} at ${c.protocol}, which is not an allowed TLS 1.2 cipher, so the close could not be told apart from a network failure`);
        };
        let weak;
        let weakClosed = false;
        try {
          weak = await tlsProbe({ ...target, minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2', ciphers: TLS12_WEAK_OFFER });
        } catch (e) {
          // The server's handshake-failure alert is the answer wanted; so is a close with no alert when the control proves the host answers. DNS, connect, timeout, certificate and local errors say nothing about the cipher policy.
          if (!isHandshakeRefusal(e)) {
            if (!isClosedWithoutAlert(e)) fail(`could not tell whether TLS 1.2 with a weak cipher is refused: ${why(e)}`);
            await control('TLS 1.2 with a weak cipher is', e);
            weakClosed = true;
          }
          weak = undefined;
        }
        if (weak) fail(`the API host completed a TLS 1.2 handshake with ${weak.cipher} when offered only CBC and non-forward-secret ciphers`);
        // 3. TLS 1.1 and lower are refused.
        let old;
        let oldClosed = false;
        try {
          old = await tlsProbe({ ...target, minVersion: 'TLSv1', maxVersion: 'TLSv1.1', ciphers: TLS_LEGACY_OFFER });
        } catch (e) {
          // Either server alert is a refusal: protocol_version (70) or handshake_failure (40, which AWS ALBs are believed to send to an unsupported-version hello; confirmed at the first staging deploy), and so is a close with no alert next to a control that completes. A DNS, connect, timeout, certificate or local client error says nothing about TLS 1.1.
          if (!isVersionRefusal(e) && !isHandshakeRefusal(e)) {
            if (!isClosedWithoutAlert(e)) fail(`could not tell whether TLS 1.1 and lower are refused: ${why(e)}`);
            await control('TLS 1.1 and lower are', e);
            oldClosed = true;
          }
          old = undefined;
        }
        if (old) fail(`the API host completed a handshake at ${old.protocol} when offered TLS 1.1 at most`);
        return `TLS 1.3 negotiated, TLS 1.2 only with ECDHE AES-GCM (${strong.cipher}${weakClosed ? ', weak offer refused by a close without an alert, host proven answering' : ''}), TLS 1.1 and lower refused${oldClosed ? ' (by a close without an alert, host proven answering)' : ''}`;
      },
    },
    {
      name: 'jit-health',
      async run({ client, urls }) {
        if (!urls.jit) skip('no JIT URL given (--jit-url)');
        const r = await client.get(join(urls.jit.origin, '/v1/status'));
        if (r.status !== 200) fail(`JIT GET /v1/status answered ${r.status}, wanted 200`);
        if (r.json?.role !== 'jit' || r.json?.status !== 'ok') fail(`JIT /v1/status body is ${r.text.slice(0, 80)}, wanted {"role":"jit","status":"ok"}`);
        return '200 {role:jit,status:ok}';
      },
    },
    {
      // T-1500 (owner answer 8, no VPN): the admin console is on the internet behind the WAF, so "closed from outside" is no longer true. What is
      // true is that a stranger sees the sign-in page and nothing else: the page answers with the security headers, and every other path sends an
      // unauthenticated request to sign-in (a redirect, or a 401) without a console page in the body.
      name: 'admin-public-sign-in',
      async run({ client, urls, lookup = dns.promises.lookup }) {
        if (!urls.admin) skip('no admin URL given (--admin-url)');
        // A name that does not resolve is a typo or a missing record (the apply creates it), not a console that is closed.
        try {
          await lookup(urls.admin.host.replace(/^\[|\]$/g, ''));
        } catch (e) {
          fail(`the admin host does not resolve (${e?.code ?? 'error'}): the Route 53 record for it is missing or not yet propagated`);
        }
        const wafRefusal = (path, r) => (r.status === 403 ? `admin ${path} answered 403: the WAF refused this runner (a country allow-list that omits it, or a rate rule), or the load balancer has no rule for the host` : undefined);
        const failIf = (why) => why && fail(why);
        let page;
        let root;
        try {
          page = await client.get(targetUrl(urls.admin, '/auth/sign-in'));
          root = await client.get(targetUrl(urls.admin, '/'));
        } catch (e) {
          fail(`the admin host did not answer: ${e?.cause?.code ?? e?.code ?? e?.name}: ${e instanceof Error ? e.message : String(e)}`);
        }
        failIf(wafRefusal('/auth/sign-in', page));
        if (page.status !== 200) fail(`admin GET /auth/sign-in answered ${page.status}, wanted 200`);
        const missing = WEB_HEADER_RULES.filter((rule) => !rule.test(page.header)).map((rule) => rule.need);
        if (missing.length) fail(`admin sign-in page lacks: ${missing.join('; ')}`);
        failIf(wafRefusal('/', root));
        if (root.status === 200) fail(`admin GET / answered 200 to a request with no session: the console would be open (${root.text.slice(0, 60).replace(/\s+/g, ' ')})`);
        if (root.status === 401) {
          if (root.text.length > 2000) fail('admin GET / answered 401 with a large body: it may carry console content');
          return `sign-in page 200 with ${WEB_HEADER_RULES.map((x) => x.name).join(', ')}; GET / without a session answers 401`;
        }
        if (![302, 303, 307, 308].includes(root.status)) fail(`admin GET / answered ${root.status} to a request with no session; wanted a redirect to sign-in or 401`);
        const location = root.header('location') ?? '';
        const toSignIn = (() => {
          try {
            const u = new URL(location, urls.admin.origin);
            return u.origin === urls.admin.origin && u.pathname === '/auth/sign-in';
          } catch {
            return false;
          }
        })();
        if (!toSignIn) fail(`admin GET / redirected to ${location.slice(0, 80) || '(no location)'}, wanted this host's /auth/sign-in`);
        if (root.text.length > 2000) fail('admin GET / redirected with a large body: it may carry console content');
        return `sign-in page 200 with ${WEB_HEADER_RULES.map((x) => x.name).join(', ')}; GET / without a session redirects (${root.status}) to /auth/sign-in`;
      },
    },
    {
      name: 'console-healthz',
      async run({ client, urls }) {
        if (!urls.console) skip('no console URL given (--console-url)');
        const r = await client.get(join(urls.console.origin, '/healthz'));
        if (r.status !== 200) fail(`console GET /healthz answered ${r.status}, wanted 200`);
        return '200';
      },
    },
    {
      name: 'web-security-headers',
      async run({ client, urls }) {
        if (!urls.web) skip('no web URL given (--web-url)');
        const r = await client.get(join(urls.web.origin, '/'));
        const missing = WEB_HEADER_RULES.filter((rule) => !rule.test(r.header)).map((rule) => rule.need);
        if (missing.length) fail(`web host (${r.status}) lacks: ${missing.join('; ')}`);
        return `${WEB_HEADER_RULES.map((x) => x.name).join(', ')} present`;
      },
    },
    {
      name: 'webhook-bad-signature',
      async run({ client, urls, webhookPath }) {
        // One delivery with a wrong signature. The route verifies before it parses or processes, so the only right answer is
        // 401 invalid_signature (apps/api webhooks/crowded.ts). The API keeps a refused delivery apart from genuine ones (T-0207);
        // that is not observable from outside, so this proves the refusal and nothing more.
        const url = targetUrl(urls.api, webhookPath, '--webhook-path');
        const body = JSON.stringify({ events: [{ id: 'smoke-forged-event', type: 'smoke.invalid' }] });
        const r = await client.postInvalid(url, body, { 'x-webhook-signature': 'sha256=' + '0'.repeat(64) });
        if (r.status === 404) skip(`${webhookPath} answered 404 before checking the signature (a wrong path): a signature refusal was not proven`);
        // T-1934: a runner is outside the provider allow-list; the edge's 403 carries no problem code (the API's own always does).
        if (r.status === 403 && !r.json?.code) skip(`${webhookPath} answered 403 at the edge (the provider allow-list): a signature refusal was not proven`);
        // The closed route (T-1928) has its own title; any other 429 is a failure.
        if (r.status === 429 && r.json?.code === 'RATE_LIMITED' && r.json?.title === 'US banking is not available') skip(`${webhookPath} answered 429 before checking the signature (flags institutions.usBanking and wallet.enabled off): a signature refusal was not proven`);
        if (r.status >= 200 && r.status < 300) fail(`forged delivery was accepted with ${r.status}`);
        if (r.status !== 401 || r.json?.code !== 'invalid_signature') fail(`forged delivery answered ${r.status} ${r.text.slice(0, 80)}, wanted 401 with code invalid_signature`);
        return '401 invalid_signature';
      },
    },
    {
      name: 'money-route-needs-auth',
      async run({ client, urls }) {
        const r = await client.get(join(urls.api.origin, '/v1/accounts'));
        if (r.status !== 401) fail(`GET /v1/accounts without a bearer answered ${r.status}, wanted 401`);
        return '401 without a bearer';
      },
    },
  ];
}

/** Runs the checks in order and stops at the first failure. `report(line)` gets one line per check. Returns { ok, results }. */
export async function runChecks(ctx, report, { strict = false, checks = buildChecks() } = {}) {
  const results = [];
  for (const c of checks) {
    let line;
    let status = 'pass';
    try {
      line = await c.run(ctx);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (e?.constructor?.name === 'Skip' && !strict) {
        status = 'skip';
        line = msg;
      } else {
        status = 'fail';
        line = e?.constructor?.name === 'Skip' ? `${msg} (--strict: a skipped check is a failure)` : e?.constructor?.name === 'Fail' ? msg : `${e?.name ?? 'Error'}: ${msg}`;
      }
    }
    results.push({ name: c.name, status, detail: line });
    report(`${status.toUpperCase().padEnd(4)} ${c.name}: ${line}`);
    if (status === 'fail') return { ok: false, results };
  }
  return { ok: true, results };
}
