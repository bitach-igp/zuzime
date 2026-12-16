// T-0918: an unconfigured or misconfigured console stops at boot like the API and the worker. It writes one
// JSON boot_failed line naming the keys, never their values, and exits 1. It no longer answers 500 with
// an empty log.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { exportJWK, generateKeyPair } from 'jose';
import { bootCheck } from './boot.ts';
import { parseAdminConfig } from './config.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
/** The retired identity-provider key prefix, spelled in pieces so this file never contains it (the scan below would flag it). */
const OLD_PREFIX = `ADMIN_${'OIDC'}_`;

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('boot check (T-0918)', () => {
  it('a bad or missing setting writes one boot_failed line with key names only, then exits 1', () => {
    vi.stubEnv(`${OLD_PREFIX}CLIENT_SECRET`, 'do-not-print-me');
    const lines: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => (lines.push(String(chunk)), true));
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    bootCheck();
    expect(exit).toHaveBeenCalledWith(1);
    expect(lines).toHaveLength(1);
    const line = JSON.parse(lines[0]!) as Record<string, string>;
    expect(line).toMatchObject({ service: 'admin', event: 'boot_failed', error: 'ConfigError' });
    expect(line['message']).toMatch(/ADMIN_ENVIRONMENT/);
    expect(line['message']).not.toMatch(/ADMIN_VPN_CIDRS/);
    expect(lines[0]).not.toContain('do-not-print-me');
  });
});

// T-0923: the shared clock is local only.
describe('boot with a real environment (T-0923)', () => {
  const local = { NODE_ENV: 'development', ADMIN_ENVIRONMENT: 'local', ADMIN_BASE_URL: 'http://localhost:3100', ADMIN_DATA: 'memory' };

  /** A fresh process: the config is read once per module, so each case gets its own. */
  async function boot(env: Record<string, string>) {
    vi.resetModules();
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
    const lines: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => (lines.push(String(chunk)), true));
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    (await import('./boot.ts')).bootCheck();
    return { exit, lines };
  }

  it('a shared clock is for local only: preview with ADMIN_CLOCK_URL exits 1 naming it', async () => {
    const { exit, lines } = await boot({ ...local, ADMIN_ENVIRONMENT: 'preview', NODE_ENV: 'preview', ADMIN_CLOCK_URL: 'http://localhost:4010/health' });
    expect(exit).toHaveBeenCalledWith(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({ event: 'boot_failed', message: expect.stringMatching(/ADMIN_CLOCK_URL: a shared clock is for ADMIN_ENVIRONMENT=local only/) });
  });

  it('local with ADMIN_CLOCK_URL boots', async () => {
    const { exit, lines } = await boot({ ...local, ADMIN_CLOCK_URL: 'http://localhost:4010/health' });
    expect(exit).not.toHaveBeenCalled();
    expect(lines).toEqual([]);
  });

  // T-1628 (b): `local` drops the __Host- prefix and Secure over http, so it is for a console on this machine only.
  it('TST-AUTH-009 (b) local boots on a localhost, 127.0.0.1 or [::1] base URL, fails on any other host naming ADMIN_BASE_URL and not its value; staging boots on that other host', async () => {
    for (const url of ['http://localhost:3001', 'http://127.0.0.1:3001', 'http://[::1]:3001']) {
      const { exit, lines } = await boot({ ...local, ADMIN_BASE_URL: url });
      expect([url, exit.mock.calls.length, lines]).toEqual([url, 0, []]);
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    }
    const remote = 'https://admin.staging.zuzime.com';
    const bad = await boot({ ...local, ADMIN_BASE_URL: remote });
    expect(bad.exit).toHaveBeenCalledWith(1);
    expect(bad.lines).toHaveLength(1);
    expect(JSON.parse(bad.lines[0]!)).toMatchObject({ event: 'boot_failed', message: expect.stringMatching(/ADMIN_BASE_URL/) });
    expect(bad.lines[0]).not.toContain('zuzime.com');
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    const staging = await boot({ ...(await deployed('staging')), ADMIN_BASE_URL: remote });
    expect([staging.exit.mock.calls.length, staging.lines]).toEqual([0, []]);
  });

  // T-1640 (b), (c): the base-URL rule reads the parsed host, so the look-alikes a string check would accept are refused.
  it('TST-AUTH-009 (b) local refuses look-alike base URLs whose parsed host is not local, naming ADMIN_BASE_URL and not the value', async () => {
    for (const url of ['http://localhost@evil.example:3001', 'http://localhost.evil.example:3001', 'http://localhost:3001@evil.example', 'http://127.0.0.1.evil.example', 'http://evil.example#@localhost']) {
      const { exit, lines } = await boot({ ...local, ADMIN_BASE_URL: url });
      expect([url, exit.mock.calls.length, lines.length]).toEqual([url, 1, 1]);
      expect(JSON.parse(lines[0]!)).toMatchObject({ event: 'boot_failed', message: expect.stringMatching(/ADMIN_BASE_URL/) });
      expect(lines[0], url).not.toContain('evil.example');
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    }
  });

  it('TST-AUTH-009 (c) local boots on http://user@localhost:3001 (the host is localhost)', async () => {
    const { exit, lines } = await boot({ ...local, ADMIN_BASE_URL: 'http://user@localhost:3001' });
    expect(exit).not.toHaveBeenCalled();
    expect(lines).toEqual([]);
  });

  // T-1492 (a): no identity provider exists any more; a stale key from an old task definition or a developer's shell is ignored.
  it('TST-AUTH-009 (a) a stale identity-provider key, valid or not, in any environment neither stops the boot nor reaches the config', async () => {
    const stale = {
      [`${OLD_PREFIX}ISSUER`]: 'http://idp.example/issuer', // plain http to another host: the old rules would have refused it
      [`${OLD_PREFIX}JWKS_URL`]: 'not a url',
      [`${OLD_PREFIX}CLIENT_SECRET`]: 'do-not-print-me',
    };
    for (const env of [local, { ...local, ADMIN_ENVIRONMENT: 'preview', NODE_ENV: 'preview' }]) {
      const { exit, lines } = await boot({ ...env, ...stale });
      expect(exit).not.toHaveBeenCalled();
      expect(lines).toEqual([]);
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    }
    const { exit, lines } = await boot({ ...(await deployed('staging')), ...stale });
    expect(exit).not.toHaveBeenCalled();
    expect(lines).toEqual([]);
    for (const cfg of [parseAdminConfig({ ...local, ...stale }), parseAdminConfig({ ...(await deployed('production')), ...stale })]) {
      expect(Object.keys(cfg).filter((k) => k.startsWith(OLD_PREFIX))).toEqual([]);
    }
  });
});

async function deployed(environment: 'staging' | 'production'): Promise<Record<string, string>> {
  const signing = await exportJWK((await generateKeyPair('ES256', { extractable: true })).privateKey);
  return {
    NODE_ENV: 'production',
    ADMIN_ENVIRONMENT: environment,
    ADMIN_BASE_URL: `https://admin.${environment === 'production' ? '' : 'staging.'}zuz.example`,
    ADMIN_DATA: 'api',
    ADMIN_API_URL_IL: 'https://api-il.zuz.example/v1',
    ADMIN_API_SIGNING_KEY: JSON.stringify(signing),
    ADMIN_API_SIGNING_KID: 'zuz-admin-1',
  };
}

describe('no identity provider settings (T-1492, ADR-020)', () => {
  const local = { NODE_ENV: 'development', ADMIN_ENVIRONMENT: 'local', ADMIN_BASE_URL: 'http://localhost:3100', ADMIN_DATA: 'memory' };

  it('TST-AUTH-009 (a) a config without any identity-provider key parses in every environment', async () => {
    expect(() => parseAdminConfig(local)).not.toThrow();
    expect(() => parseAdminConfig({ ...local, ADMIN_ENVIRONMENT: 'preview', NODE_ENV: 'preview' })).not.toThrow();
    for (const environment of ['staging', 'production'] as const) {
      const env = await deployed(environment);
      expect(() => parseAdminConfig(env)).not.toThrow();
    }
  });

  it('a stale ADMIN_VPN_CIDRS is ignored too (T-1499)', async () => {
    for (const environment of ['staging', 'production'] as const) {
      const cfg = parseAdminConfig({ ...(await deployed(environment)), ADMIN_VPN_CIDRS: 'vpn-range-typo' });
      expect(cfg).not.toHaveProperty('ADMIN_VPN_CIDRS');
    }
  });
});

// T-1492 (d): the retired key prefix appears nowhere in the code or scripts that used to carry it. A walk, so a key put back anywhere in these trees fails.
const SCANNED = ['apps/admin', 'apps/simulators/src', 'apps/demo/src', 'tools/screenshots'] as const;
const SKIPPED_DIRS = new Set(['node_modules', '.next', 'dist', 'out', 'coverage', 'test-results']);
const TEXT = /\.(?:[cm]?[jt]sx?|json|md|mjs|cjs|ya?ml|sh|css|html|txt|env)$/;

function scan(root: string, dirs: readonly string[], needle: string): { visited: string[]; hits: string[] } {
  const visited: string[] = [];
  const hits: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRS.has(entry.name)) walk(full);
      } else if (entry.isFile() && TEXT.test(entry.name)) {
        const rel = path.relative(root, full).split(path.sep).join('/');
        visited.push(rel);
        if (fs.readFileSync(full, 'utf8').includes(needle)) hits.push(rel);
      }
    }
  };
  for (const d of dirs) walk(path.join(root, d));
  return { visited, hits };
}

describe('the retired identity-provider keys are gone from code and scripts (T-1492 d)', () => {
  it('no file under the console, the simulators, the demo or the screenshot scripts names an ADMIN_ OIDC key', () => {
    const { visited, hits } = scan(ROOT, SCANNED, OLD_PREFIX);
    // The walk really reaches each tree: a path typo or a renamed directory would otherwise pass an empty scan.
    for (const f of ['apps/admin/src/config.ts', 'apps/admin/proxy.ts', 'apps/admin/README.md', 'apps/simulators/src/server.ts', 'apps/demo/src/personas.ts', 'tools/screenshots/stack.mjs']) expect(visited).toContain(f);
    expect(visited.length).toBeGreaterThan(100);
    expect(hits).toEqual([]);
    // The Playwright config sits beside src, not in it, and was one of the files that passed the keys.
    expect(fs.readFileSync(path.join(ROOT, 'apps/demo/playwright.config.ts'), 'utf8')).not.toContain(OLD_PREFIX);
  });

  it('the scan finds a stray key planted in each tree, so a clean result means something', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oidc-scan-'));
    try {
      for (const d of SCANNED) {
        fs.mkdirSync(path.join(tmp, d, 'nested'), { recursive: true });
        fs.writeFileSync(path.join(tmp, d, 'nested', 'clean.ts'), 'export const a = 1;\n');
      }
      expect(scan(tmp, SCANNED, OLD_PREFIX).hits).toEqual([]);
      for (const [d, file] of [['apps/admin', 'src/x.ts'], ['apps/simulators/src', 'nested/y.mjs'], ['apps/demo/src', 'nested/z.md'], ['tools/screenshots', 'nested/w.json']] as const) {
        const target = path.join(tmp, d, file);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, `ENV: ${OLD_PREFIX}ISSUER=x\n`);
        expect(scan(tmp, SCANNED, OLD_PREFIX).hits).toContain(`${d}/${file}`);
        fs.rmSync(target);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
