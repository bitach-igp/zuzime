// T-0047: the console is configured by two settings and stops at boot when either is missing or bad, as the
// admin does (T-0918). It writes one boot_failed line naming the keys, never their values, and exits 1.
// /healthz is the load balancer's check: 200 only when the config loads, and the proxy leaves it alone.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.resetModules();
});

/** A fresh process: the config is read once per module, so each case gets its own. */
async function boot(env: Record<string, string | undefined>) {
  vi.resetModules();
  for (const k of ['CONSOLE_ENVIRONMENT', 'CONSOLE_API_URL']) vi.stubEnv(k, env[k] as string);
  for (const k of ['CONSOLE_ENVIRONMENT', 'CONSOLE_API_URL']) if (env[k] === undefined) delete process.env[k];
  const lines: string[] = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => (lines.push(String(chunk)), true));
  const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  (await import('./boot.ts')).bootCheck();
  return { exit, lines };
}

describe('boot check (T-0047)', () => {
  it('a missing setting exits 1 with one boot_failed line naming the key', async () => {
    const { exit, lines } = await boot({ CONSOLE_ENVIRONMENT: 'staging' });
    expect(exit).toHaveBeenCalledWith(1);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({ service: 'console', event: 'boot_failed', error: 'ConfigError', message: expect.stringMatching(/CONSOLE_API_URL/) });
  });

  it('an unknown environment exits 1 naming CONSOLE_ENVIRONMENT, without printing its value', async () => {
    const { exit, lines } = await boot({ CONSOLE_ENVIRONMENT: 'qa-secret-name', CONSOLE_API_URL: 'https://api.example.com/v1' });
    expect(exit).toHaveBeenCalledWith(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({ event: 'boot_failed', message: expect.stringMatching(/CONSOLE_ENVIRONMENT/) });
    expect(lines[0]).not.toContain('qa-secret-name');
  });

  it('staging with plain http or a loopback API exits 1 naming CONSOLE_API_URL', async () => {
    for (const url of ['http://api.example.com/v1', 'https://localhost:3000/v1', 'https://127.0.0.1/v1']) {
      const { exit, lines } = await boot({ CONSOLE_ENVIRONMENT: 'staging', CONSOLE_API_URL: url });
      expect(exit).toHaveBeenCalledWith(1);
      expect(JSON.parse(lines[0]!)).toMatchObject({ message: expect.stringMatching(/CONSOLE_API_URL: must be https and not a loopback host/) });
      expect(lines[0]).not.toContain(url);
    }
  });

  it('local with the demo API on this machine boots', async () => {
    const { exit, lines } = await boot({ CONSOLE_ENVIRONMENT: 'local', CONSOLE_API_URL: 'http://localhost:3000/v1' });
    expect(exit).not.toHaveBeenCalled();
    expect(lines).toEqual([]);
  });

  it('production with an https API boots', async () => {
    const { exit, lines } = await boot({ CONSOLE_ENVIRONMENT: 'production', CONSOLE_API_URL: 'https://api-il.zuz.example/v1' });
    expect(exit).not.toHaveBeenCalled();
    expect(lines).toEqual([]);
  });
});

// TST-INS-022 (T-2308): whether the US account form offers "Under Zuz's company".
describe('US_BANKING_PLATFORM_HOLDER (T-2308)', () => {
  const base = { CONSOLE_ENVIRONMENT: 'production', CONSOLE_API_URL: 'https://api-il.zuz.example/v1' };
  const read = async (env: Record<string, string>) => {
    vi.resetModules();
    return (await import('./config.ts')).getConfig({ ...base, ...env }).US_BANKING_PLATFORM_HOLDER;
  };

  it('is off when absent, empty or false, and on only when true', async () => {
    expect(await read({})).toBe(false);
    expect(await read({ US_BANKING_PLATFORM_HOLDER: '' })).toBe(false);
    expect(await read({ US_BANKING_PLATFORM_HOLDER: 'false' })).toBe(false);
    expect(await read({ US_BANKING_PLATFORM_HOLDER: 'true' })).toBe(true);
  });

  it('any other value stops the boot, naming the key and not the value', async () => {
    await expect(read({ US_BANKING_PLATFORM_HOLDER: 'yes-please' })).rejects.toThrow(/US_BANKING_PLATFORM_HOLDER/);
    await expect(read({ US_BANKING_PLATFORM_HOLDER: 'yes-please' })).rejects.not.toThrow(/yes-please/);
  });
});

describe('/healthz (T-0047)', () => {
  async function health(env: Record<string, string | undefined>) {
    vi.resetModules();
    for (const [k, v] of Object.entries(env)) if (v !== undefined) vi.stubEnv(k, v);
    for (const k of ['CONSOLE_ENVIRONMENT', 'CONSOLE_API_URL']) if (env[k] === undefined) delete process.env[k];
    const res = (await import('../app/healthz/route.ts')).GET();
    return { status: res.status, body: await res.text(), cache: res.headers.get('cache-control') };
  }

  it('answers 200 uncached when configured', async () => {
    const r = await health({ CONSOLE_ENVIRONMENT: 'staging', CONSOLE_API_URL: 'https://api-il.zuz.example/v1' });
    expect(r).toEqual({ status: 200, body: '{"status":"ok"}', cache: 'no-store' });
  });

  it('answers 503 when misconfigured and names no key or value', async () => {
    const r = await health({ CONSOLE_ENVIRONMENT: 'staging', CONSOLE_API_URL: 'http://api.example.com/v1' });
    expect(r.status).toBe(503);
    expect(r.body).toBe('{"status":"misconfigured"}');
    expect(r.cache).toBe('no-store');
  });

  it('the proxy matcher leaves /healthz alone', () => {
    const src = fs.readFileSync(path.join(APP, 'proxy.ts'), 'utf8');
    const m = /matcher: \['([^']+)'\]/.exec(src)?.[1];
    expect(m).toBeDefined();
    const re = new RegExp(`^${m!}$`);
    expect(re.test('/healthz')).toBe(false);
    expect(re.test('/healthz/')).toBe(false);
    expect(re.test('/roster')).toBe(true);
    // Exact: a page whose name merely starts with healthz still gets the proxy.
    expect(re.test('/healthz-report')).toBe(true);
    expect(re.test('/roster/healthz')).toBe(true);
  });

  it('the proxy matcher covers /staff-invite (T-1802)', () => {
    const src = fs.readFileSync(path.join(APP, 'proxy.ts'), 'utf8');
    const re = new RegExp(`^${/matcher: \['([^']+)'\]/.exec(src)![1]!}$`);
    expect(re.test('/staff-invite')).toBe(true);
  });
});

// T-1814: the two institution sign-in paths answer someone signed out, with the headers every other page has.
describe('the institution sign-in paths (T-1814)', () => {
  const matcher = () => new RegExp(`^${/matcher: \['([^']+)'\]/.exec(fs.readFileSync(path.join(APP, 'proxy.ts'), 'utf8'))![1]!}$`);
  const headersOf = (res: Response) => Object.fromEntries(['cache-control', 'x-frame-options', 'referrer-policy'].map((k) => [k, res.headers.get(k)]));

  async function visit(pathname: string, init: { method?: string; headers?: Record<string, string> } = {}) {
    vi.resetModules();
    vi.stubEnv('CONSOLE_ENVIRONMENT', 'local');
    vi.stubEnv('CONSOLE_API_URL', 'http://localhost:3000/v1');
    const fetched = vi.fn(async () => new Response('{}', { status: 500 }));
    vi.stubGlobal('fetch', fetched);
    const { NextRequest } = await import('next/server');
    const proxy = (await import('../proxy.ts')).default;
    const res = await proxy(new NextRequest(`http://localhost:3200${pathname}`, init));
    vi.unstubAllGlobals();
    return { res, fetched };
  }

  it('the development server writes no request line for the callback, and still writes the others', async () => {
    const { logging } = (await import('../next.config.ts')).default;
    // Next's own rule for a request line, on the configured logging.
    const { ignoreLoggingIncomingRequests } = await import('next/dist/server/dev/log-requests.js');
    const silent = (url: string) => ignoreLoggingIncomingRequests({ url } as Parameters<typeof ignoreLoggingIncomingRequests>[0], logging || undefined);
    expect(silent('/v1/sso/callback?code=c&state=s')).toBe(true);
    expect(silent('/v1/sso/callback')).toBe(true);
    for (const url of ['/roster', '/sso/return', '/sign-in?institution=x']) expect(silent(url), url).toBe(false);
    // Server action arguments stay unprinted.
    expect(logging && logging.serverFunctions).toBe(false);
  });

  it('the matcher skips the callback path and nothing beside it', () => {
    const re = matcher();
    expect(re.test('/v1/sso/callback')).toBe(false);
    for (const p of ['/v1/sso/callbackx', '/v1/sso/callback/x', '/v1/sso', '/v1/other', '/sso/return', '/roster/v1/sso/callback']) expect(re.test(p), p).toBe(true);
  });

  it('/sso/return goes through signed out, reading no session, with the three headers of every other page', async () => {
    const other = await visit('/roster');
    expect(other.res.headers.get('location')).toBe('http://localhost:3200/sign-in');
    for (const method of ['GET', 'POST']) {
      const { res, fetched } = await visit('/sso/return', { method, headers: { cookie: 'zuz_console_access=a; zuz_console_refresh=r; zuz_console_device=d', 'x-zuz-console-landing': 'x', 'x-zuz-console-access': 'y' } });
      expect(res.headers.get('x-middleware-next')).toBe('1');
      expect(headersOf(res)).toEqual(headersOf(other.res));
      expect(headersOf(res)).toEqual({ 'cache-control': 'no-store', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer' });
      expect(res.headers.getSetCookie()).toEqual([]);
      expect(fetched).not.toHaveBeenCalled();
      // What a client sent on the headers only the proxy writes does not reach the page.
      const passed = res.headers.get('x-middleware-override-headers')!.split(',');
      expect(passed).not.toContain('x-zuz-console-landing');
      expect(passed).not.toContain('x-zuz-console-access');
    }
  });

  it.each(['/sso/returnx', '/sso/return/x', '/sso'])('%s is still sent to sign-in', async (p) => {
    expect((await visit(p)).res.headers.get('location')).toBe('http://localhost:3200/sign-in');
  });
});
