import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { connect as tcpConnect, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as TlsModule from 'node:tls';
import { createServer as createTlsServer, type ConnectionOptions } from 'node:tls';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { isPublicAddress } from '@zuz/domain';
import { pinnedHttps, tlsConnect, type PinnedTarget } from './pinned.ts';

/** The options of every TLS connection the transport opens; the real `connect` still runs. */
const tlsOptions = vi.hoisted(() => [] as ConnectionOptions[]);
vi.mock('node:tls', async (original) => {
  const real = await original<typeof TlsModule>();
  return { ...real, connect: (options: ConnectionOptions) => (tlsOptions.push(options), real.connect(options)) };
});

const PUBLIC = '93.184.216.34';
const limits = { method: 'GET', deadlineMs: 1000, maxBytes: 1024 } as const;

let server: Server;
let handle: (req: IncomingMessage, res: ServerResponse) => void;
let seen: { url: string; method: string; headers: IncomingMessage['headers']; body: string }[] = [];
let targets: PinnedTarget[] = [];
let resolved: string[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += String(c)));
    req.on('end', () => {
      seen.push({ url: req.url ?? '', method: req.method ?? '', headers: req.headers, body });
      handle(req, res);
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});
beforeEach(() => {
  seen = [];
  targets = [];
  resolved = [];
  handle = (_req, res) => res.end('ok');
});

/** The connector records where it was asked to go and reaches the local server instead. */
const transport = (addresses: string[] = [PUBLIC]) =>
  pinnedHttps({
    resolve: async (host) => (resolved.push(host), addresses),
    isPublic: isPublicAddress,
    connect: (target) => (targets.push(target), tcpConnect((server.address() as AddressInfo).port, '127.0.0.1')),
  });

describe('pinnedHttps (REQ-NOT-002, REQ-AGT-003)', () => {
  it('resolves once and connects to a checked address, with the URL host as server name and Host header', async () => {
    const res = await transport([PUBLIC, '2606:2800::1'])('https://Hooks.Example/a/b?q=1', { ...limits, method: 'POST', headers: { 'X-Test': 'v', Host: 'other.example' }, body: '{"a":1}' });
    expect([res.status, await res.text(), res.truncated]).toEqual([200, 'ok', false]);
    expect(resolved).toEqual(['hooks.example']);
    expect(targets).toEqual([{ address: PUBLIC, port: 443, servername: 'hooks.example' }]);
    expect(seen).toMatchObject([{ url: '/a/b?q=1', method: 'POST', body: '{"a":1}', headers: { host: 'hooks.example', 'x-test': 'v', 'content-length': '7', connection: 'close' } }]);
  });

  it('prefers a checked IPv4 address, and takes IPv6 when there is no other', async () => {
    await transport(['2606:2800::1', PUBLIC])('https://hooks.example/', limits);
    await transport(['2606:2800::1'])('https://hooks.example/', limits);
    expect(targets.map((t) => t.address)).toEqual([PUBLIC, '2606:2800::1']);
  });

  it('refuses a list with one address that is not public, an empty list and a failing resolver', async () => {
    for (const addresses of [[PUBLIC, '10.0.0.1'], ['10.0.0.1', PUBLIC], []]) {
      await expect(transport(addresses)('https://hooks.example/', limits)).rejects.toMatchObject({ reason: addresses.length ? 'address' : 'resolve' });
    }
    const failing = pinnedHttps({ resolve: async () => Promise.reject(new Error('boom')), isPublic: isPublicAddress });
    await expect(failing('https://hooks.example/', limits)).rejects.toMatchObject({ reason: 'resolve' });
    expect(targets).toEqual([]);
  });

  it('refuses http, a port, credentials, an address literal and text that is not a URL, before resolving', async () => {
    for (const url of ['http://hooks.example/', 'https://hooks.example:8443/', 'https://user@hooks.example/', 'https://:pw@hooks.example/', `https://${PUBLIC}/`, 'https://[2606:2800::1]/', 'hooks.example']) {
      await expect(transport()(url, limits), url).rejects.toMatchObject({ reason: 'url' });
    }
    expect([resolved, targets]).toEqual([[], []]);
  });

  it('returns a 302 and does not follow it', async () => {
    handle = (_req, res) => res.writeHead(302, { location: 'https://elsewhere.example/' }).end();
    const res = await transport()('https://hooks.example/', limits);
    expect([res.status, res.headers.get('Location'), res.headers.get('x-none')]).toEqual([302, 'https://elsewhere.example/', null]);
    expect([resolved.length, targets.length, seen.length]).toEqual([1, 1, 1]);
  });

  it('opens a connection for each call', async () => {
    const call = transport();
    await call('https://hooks.example/', limits);
    await call('https://hooks.example/', limits);
    expect(targets.length).toBe(2);
  });

  it('ends a silent or a trickling response at the deadline', async () => {
    handle = () => {};
    await expect(transport()('https://hooks.example/', { ...limits, deadlineMs: 100 })).rejects.toMatchObject({ reason: 'deadline', name: 'AbortError' });
    handle = (_req, res) => {
      const timer = setInterval(() => res.write('.'), 20);
      res.on('close', () => clearInterval(timer));
    };
    await expect(transport()('https://hooks.example/', { ...limits, deadlineMs: 100 })).rejects.toMatchObject({ reason: 'deadline' });
  });

  it('counts resolution against the deadline and connects nowhere after it', async () => {
    const slow = pinnedHttps({
      resolve: () => new Promise((done) => setTimeout(() => done([PUBLIC]), 100)),
      isPublic: isPublicAddress,
      connect: (target) => (targets.push(target), tcpConnect((server.address() as AddressInfo).port, '127.0.0.1')),
    });
    await expect(slow('https://hooks.example/', { ...limits, deadlineMs: 20 })).rejects.toMatchObject({ reason: 'deadline' });
    await new Promise((done) => setTimeout(done, 150));
    expect(targets).toEqual([]);
  });

  it('ends when the caller signal aborts, or has aborted already', async () => {
    handle = () => {};
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 30);
    // A deadline far past the test timeout: only the signal can end these calls.
    const call = () => transport()('https://hooks.example/', { ...limits, deadlineMs: 60_000, signal: controller.signal });
    await expect(call()).rejects.toMatchObject({ name: 'AbortError' });
    await expect(call()).rejects.toMatchObject({ name: 'AbortError' });
    expect(targets.length).toBe(1);
  });

  it('reads at most the byte limit and then closes', async () => {
    let closed = false;
    handle = (_req, res) => {
      res.on('close', () => (closed = true));
      res.write('x'.repeat(5000)); // never ended: only the reader can finish this call
    };
    const res = await transport()('https://hooks.example/', { ...limits, maxBytes: 10 });
    expect([res.status, await res.text(), res.truncated]).toEqual([200, 'x'.repeat(10), true]);
    await expect.poll(() => closed).toBe(true);
    handle = (_req, res) => res.end('x'.repeat(10));
    expect((await transport()('https://hooks.example/', { ...limits, maxBytes: 10 })).truncated).toBe(false);
  });

  it('fails a response cut short', async () => {
    handle = (_req, res) => {
      res.writeHead(200, { 'content-length': '50' });
      res.write('abc', () => res.destroy());
    };
    await expect(transport()('https://hooks.example/', limits)).rejects.toMatchObject({ reason: 'network' });
  });

  it('keeps the query, header values and the body out of errors', async () => {
    const secret = 'sentinel-value';
    handle = (req) => req.socket.destroy();
    const attempts = await Promise.allSettled([
      transport()(`https://hooks.example/?t=${secret}`, { ...limits, method: 'POST', headers: { 'x-t': secret }, body: secret }),
      transport()('https://hooks.example/', { ...limits, headers: { 'x-t': `${secret}\n` } }),
      transport(['10.0.0.1'])(`https://hooks.example/?t=${secret}`, limits),
      transport()(`http://hooks.example/?t=${secret}`, limits),
    ]);
    for (const attempt of attempts) {
      const error = (attempt as PromiseRejectedResult).reason as Error;
      expect(error.name).toBe('PinnedHttpsError');
      expect(`${error.message} ${error.stack} ${JSON.stringify(error)} ${String(error.cause)}`).not.toContain(secret);
    }
  });
});

describe('tlsConnect (REQ-NOT-002)', () => {
  it('sends the server name and refuses a certificate that does not chain to a trusted root', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pinned-'));
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=hooks.example', '-addext', 'subjectAltName=DNS:hooks.example', '-keyout', join(dir, 'k.pem'), '-out', join(dir, 'c.pem')], { stdio: 'ignore' });
    let servername = '';
    const tls = createTlsServer({ key: readFileSync(join(dir, 'k.pem')), cert: readFileSync(join(dir, 'c.pem')), SNICallback: (name, cb) => ((servername = name), cb(null)) });
    tls.on('tlsClientError', () => {});
    await new Promise<void>((done) => tls.listen(0, '127.0.0.1', done));
    try {
      const socket = tlsConnect({ address: '127.0.0.1', port: (tls.address() as AddressInfo).port, servername: 'hooks.example' });
      const outcome = await new Promise<string>((done) => {
        socket.on('secureConnect', () => done('connected'));
        socket.on('error', (e: NodeJS.ErrnoException) => done(e.code ?? ''));
      });
      socket.destroy();
      expect([outcome, servername]).toEqual(['DEPTH_ZERO_SELF_SIGNED_CERT', 'hooks.example']);
      // Asked for explicitly, so a process-wide setting cannot change it.
      expect(tlsOptions).toMatchObject([{ servername: 'hooks.example', rejectUnauthorized: true }]);
    } finally {
      tls.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
