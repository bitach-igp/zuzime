// T-0918: an unconfigured or misconfigured console stops at boot like the API and the worker. It writes one
// JSON boot_failed line naming the keys, never their values, and exits 1. It no longer answers 500 with
// an empty log.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { exportJWK, generateKeyPair } from 'jose';
import { bootCheck } from './boot.ts';
import { ConfigError, oidcConfigured, parseAdminConfig } from './config.ts';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('boot check (T-0918)', () => {
  it('a bad or missing setting writes one boot_failed line with key names only, then exits 1', () => {
    vi.stubEnv('ADMIN_OIDC_CLIENT_SECRET', 'do-not-print-me');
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

// T-0919: the simulator identity provider is allowed for a local console only, and only on this machine.
describe('identity provider location (T-0919)', () => {
  const local = {
    NODE_ENV: 'development',
    ADMIN_ENVIRONMENT: 'local',
    ADMIN_BASE_URL: 'http://localhost:3100',
    ADMIN_OIDC_ISSUER: 'http://localhost:4010/oidc',
    ADMIN_OIDC_AUDIENCE: 'zuz-admin-local',
    ADMIN_OIDC_CLIENT_ID: 'zuz-admin-local',
    ADMIN_OIDC_CLIENT_SECRET: 'local-simulator-client',
    ADMIN_OIDC_JWKS_URL: 'http://localhost:4010/oidc/jwks',
    ADMIN_DATA: 'memory',
  };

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

  it('preview with the simulator issuer on localhost exits 1 naming ADMIN_OIDC_ISSUER', async () => {
    const { exit, lines } = await boot({ ...local, ADMIN_ENVIRONMENT: 'preview', NODE_ENV: 'preview' });
    expect(exit).toHaveBeenCalledWith(1);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({ service: 'admin', event: 'boot_failed', error: 'ConfigError', message: expect.stringMatching(/ADMIN_OIDC_ISSUER: must be https and not a loopback host/) });
    expect(lines[0]).not.toContain('localhost:4010');
  });

  it('local with the same issuer boots', async () => {
    const { exit, lines } = await boot(local);
    expect(exit).not.toHaveBeenCalled();
    expect(lines).toEqual([]);
  });

  it('a shared clock is for local only: preview with ADMIN_CLOCK_URL exits 1 naming it (T-0923)', async () => {
    const { exit, lines } = await boot({ ...local, ADMIN_ENVIRONMENT: 'preview', NODE_ENV: 'preview', ADMIN_OIDC_ISSUER: 'https://idp.zuz.example', ADMIN_OIDC_JWKS_URL: 'https://idp.zuz.example/jwks', ADMIN_CLOCK_URL: 'http://localhost:4010/health' });
    expect(exit).toHaveBeenCalledWith(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({ event: 'boot_failed', message: expect.stringMatching(/ADMIN_CLOCK_URL: a shared clock is for ADMIN_ENVIRONMENT=local only/) });
  });

  it('local with ADMIN_CLOCK_URL boots', async () => {
    const { exit, lines } = await boot({ ...local, ADMIN_CLOCK_URL: 'http://localhost:4010/health' });
    expect(exit).not.toHaveBeenCalled();
    expect(lines).toEqual([]);
  });

  it('local with plain http to another host exits 1: the simulator issuer cannot be pointed off the machine', async () => {
    const { exit, lines } = await boot({ ...local, ADMIN_OIDC_ISSUER: 'http://idp.example/oidc', ADMIN_OIDC_JWKS_URL: 'http://idp.example/oidc/jwks' });
    expect(exit).toHaveBeenCalledWith(1);
    const message = (JSON.parse(lines[0]!) as { message: string }).message;
    expect(message).toMatch(/ADMIN_OIDC_ISSUER: http is allowed only for localhost/);
    expect(message).toMatch(/ADMIN_OIDC_JWKS_URL: http is allowed only for localhost/);
    expect(message).not.toContain('idp.example');
  });
});

// T-1507 (ADR-020): no external identity provider for the first apply. The five ADMIN_OIDC_* keys are all or none.
describe('the identity provider is all or none (T-1507)', () => {
  const OIDC_KEYS = ['ADMIN_OIDC_ISSUER', 'ADMIN_OIDC_AUDIENCE', 'ADMIN_OIDC_CLIENT_ID', 'ADMIN_OIDC_CLIENT_SECRET', 'ADMIN_OIDC_JWKS_URL'] as const;
  const oidc: Record<(typeof OIDC_KEYS)[number], string> = {
    ADMIN_OIDC_ISSUER: 'https://idp.zuz.example/oidc',
    ADMIN_OIDC_AUDIENCE: 'zuz-admin-aud',
    ADMIN_OIDC_CLIENT_ID: 'zuz-admin-client',
    ADMIN_OIDC_CLIENT_SECRET: 'do-not-print-this-secret',
    ADMIN_OIDC_JWKS_URL: 'https://idp.zuz.example/oidc/keys',
  };

  async function staging(): Promise<Record<string, string>> {
    const signing = await exportJWK((await generateKeyPair('ES256', { extractable: true })).privateKey);
    return {
      NODE_ENV: 'production',
      ADMIN_ENVIRONMENT: 'staging',
      ADMIN_BASE_URL: 'https://admin.staging.zuz.example',
      ADMIN_DATA: 'api',
      ADMIN_API_URL_IL: 'https://api-il.staging.zuz.example/v1',
      ADMIN_API_SIGNING_KEY: JSON.stringify(signing),
      ADMIN_API_SIGNING_KID: 'zuz-staging-admin-1',
    };
  }

  it('(a) staging in api mode with none of the five keys parses, and oidcConfigured is false', async () => {
    const cfg = parseAdminConfig(await staging());
    expect(oidcConfigured(cfg)).toBe(false);
  });

  it('TST-AUTH-009 (a) staging and production parse without ADMIN_VPN_CIDRS, and a stale value is ignored', async () => {
    const stg = await staging();
    expect(stg).not.toHaveProperty('ADMIN_VPN_CIDRS');
    expect(() => parseAdminConfig(stg)).not.toThrow();
    const prod = { ...stg, NODE_ENV: 'production', ADMIN_ENVIRONMENT: 'production', ADMIN_BASE_URL: 'https://admin.zuz.example' };
    expect(() => parseAdminConfig(prod)).not.toThrow();
    for (const stale of ['10.8.0.0/16', '', 'vpn-range-typo']) {
      const cfg = parseAdminConfig({ ...stg, ADMIN_VPN_CIDRS: stale });
      expect(cfg).not.toHaveProperty('ADMIN_VPN_CIDRS');
      expect(oidcConfigured(cfg)).toBe(false);
    }
  });

  it('(b) any one to four of the five is a ConfigError naming the missing keys and quoting no value', async () => {
    const base = await staging();
    for (let n = 1; n <= 4; n++) {
      const present = OIDC_KEYS.slice(0, n);
      const missing = OIDC_KEYS.slice(n);
      const env = { ...base, ...Object.fromEntries(present.map((k) => [k, oidc[k]])) };
      let error: unknown;
      try {
        parseAdminConfig(env);
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(ConfigError);
      const message = (error as Error).message;
      for (const k of missing) expect(message).toContain(k);
      for (const k of present) expect(message).not.toContain(`${k}:`);
      for (const v of Object.values(oidc)) expect(message).not.toContain(v);
    }
  });

  it('(c) all five behave as before: configured, and the https and loopback rules still refuse a bad URL', async () => {
    const env = { ...(await staging()), ...oidc };
    expect(oidcConfigured(parseAdminConfig(env))).toBe(true);
    expect(() => parseAdminConfig({ ...env, ADMIN_OIDC_ISSUER: 'http://idp.zuz.example/oidc' })).toThrow(/ADMIN_OIDC_ISSUER: must be https/);
    expect(() => parseAdminConfig({ ...env, ADMIN_OIDC_JWKS_URL: 'https://localhost/keys' })).toThrow(/ADMIN_OIDC_JWKS_URL: must be https and not a loopback host/);
    expect(() => parseAdminConfig({ ...env, ADMIN_OIDC_JWKS_URL: 'not a url' })).toThrow(/ADMIN_OIDC_JWKS_URL/);
  });
});
