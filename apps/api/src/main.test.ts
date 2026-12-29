// T-0021: the API as a process. `main()` boots the real composition root on node-postgres against
// PGlite's wire server, `drain()` is checked on its own, and the real entry point runs as a child
// process under plain `node --experimental-strip-types`, the way the container starts it.
import { spawn } from 'node:child_process';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHmac, randomBytes } from 'node:crypto';
import type { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { computeCrowdedSignature } from '@zuz/adapters';
import { ConfigError, uuidv7 } from '@zuz/domain';
import { fixedClock, type AdvanceableClock } from '@zuz/ports';
import { exportJWK, exportPKCS8, generateKeyPair } from 'jose';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from './app.ts';
import { generateSigningKey } from './auth/tokens.ts';
import { loadApiConfig, wireOrgSso } from './config.ts';
import { StaffIdpLinks } from './institutions/staff-idp-link.ts';
import { drain, main, withSsoAddresses } from './main.ts';
import { createRegistry, overridesFromConfig } from './registry.ts';
import { dispatch } from './server.ts';
import { createPgDatabase } from './pg.ts';
import { createMigratedPGlite, createTestDatabase } from './test-db.ts';

// A pass-through spy: the real pool is still created, and a test can assert that a refused start never reached it.
vi.mock('./pg.ts', async (importOriginal) => {
  const original = await importOriginal<{ createPgDatabase: typeof createPgDatabase }>();
  return { ...original, createPgDatabase: vi.fn(original.createPgDatabase) };
});

// The same for the app: the real one is built, and a test can read the options it was given (T-1803).
vi.mock('./app.ts', async (importOriginal) => {
  const original = await importOriginal<{ createApp: typeof createApp }>();
  return { ...original, createApp: vi.fn(original.createApp) };
});

const API_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** Migrating a fresh PGlite takes seconds, and well over vitest's 10 s hook default when every package tests at once. */
const MIGRATED_PGLITE_MS = 60_000;
let lite: PGlite;
let server: PGLiteSocketServer;
let env: Record<string, string>;

const freePort = async (): Promise<number> => {
  const s = net.createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  const { port } = s.address() as AddressInfo;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
};

beforeAll(async () => {
  lite = await createMigratedPGlite();
  server = new PGLiteSocketServer({ db: lite, host: '127.0.0.1', port: 0 });
  await server.start();
  const { privateKey } = await generateKeyPair('ES256', { extractable: true });
  env = {
    APP_ENV: 'test',
    DATABASE_URL: `postgres://postgres@${server.getServerConn()}/postgres?sslmode=disable`,
    DATABASE_POOL_MAX: '1',
    PROVIDER_MODE_DEFAULT: 'sim',
    JWT_SIGNING_KEY: JSON.stringify(await exportJWK(privateKey)),
    JWT_SIGNING_KID: 'test-key',
    TOKEN_ISSUER: 'https://api.zuz.test',
    MARKET: 'IL',
    STAFF_JWKS: '{"keys":[{"kty":"EC","crv":"P-256","x":"x","y":"y","kid":"staff"}]}',
    PII_DATA_KEY: randomBytes(32).toString('base64'),
    PII_INDEX_KEY: randomBytes(32).toString('base64'),
    PORT: String(await freePort()),
  };
}, MIGRATED_PGLITE_MS);

afterAll(async () => {
  await server.stop();
  await lite.close();
});

const get = async (port: number, p: string): Promise<{ status: number; type: string; body: unknown }> => {
  const res = await fetch(`http://127.0.0.1:${port}${p}`);
  return { status: res.status, type: res.headers.get('content-type') ?? '', body: await res.json() };
};

describe('main (T-0021)', () => {
  it('boots on Postgres and the simulators, answers, and shuts down cleanly', async () => {
    const api = await main(env);
    try {
      expect((await get(api.port, '/v1/status')).status).toBe(200);
      const missing = await get(api.port, '/v1/no-such-route');
      expect(missing).toMatchObject({ status: 404, type: expect.stringContaining('application/problem+json') });
    } finally {
      await api.shutdown();
    }
    await expect(fetch(`http://127.0.0.1:${api.port}/v1/status`)).rejects.toThrow();
    await api.shutdown(); // idempotent
  });

  it('refuses to start without its configuration, naming what is missing and listening on nothing', async () => {
    const { PII_INDEX_KEY: _k, ...partial } = env;
    const err = await main(partial).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConfigError);
    expect((err as ConfigError).missing).toEqual(['PII_INDEX_KEY']);
    await expect(fetch(`http://127.0.0.1:${env['PORT']}/v1/status`)).rejects.toThrow();
  });
});

// T-1916 (REQ-AUTH-004): the configured redirect address reaches the browser sign-in, which is off where the providers are not configured.
describe('browser sign-in wiring (T-1916)', () => {
  const OIDC = { PROVIDER_FEDERATED_IDP: 'oidc', APPLE_CLIENT_ID: 'a', APPLE_TEAM_ID: 'TEAMID1234', APPLE_KEY_ID: 'KEYID12345', GOOGLE_CLIENT_ID: 'g', GOOGLE_CLIENT_SECRET: 'not-used-at-the-start', SOCIAL_CALLBACK_URL: 'https://callback.zuz.test/auth/social/callback' };
  beforeAll(async () => {
    await lite.exec(`set session_replication_role = replica;
      insert into ops.flag_state (key, value, changed_at, approval_id, audit_id) values ('auth.social.enabled', true, now(), gen_random_uuid(), gen_random_uuid());
      reset session_replication_role;`);
  });
  afterAll(async () => {
    await lite.exec(`delete from ops.flag_state where key = 'auth.social.enabled'`);
  });

  it.each([
    ['both providers configured', OIDC, 'https://callback.zuz.test/auth/social/callback'],
    ['the simulator in test', {}, 'https://api.zuz.test/auth/social/callback'],
    ['the simulator in staging', { APP_ENV: 'staging' }, undefined],
  ] as const)('%s', async (_name, extra, redirectUri) => {
    await new Promise((r) => setTimeout(r, 250)); // the wire server serves one client at a time; let the closed one go
    const APPLE_PRIVATE_KEY = await exportPKCS8((await generateKeyPair('ES256', { extractable: true })).privateKey);
    const api = await main({ ...env, ...extra, ...(extra === OIDC ? { APPLE_PRIVATE_KEY } : {}), PORT: String(await freePort()) });
    try {
      expect((await get(api.port, '/v1/auth/social/providers')).body).toEqual({ providers: redirectUri ? ['apple', 'google'] : [] });
      const res = await fetch(`http://127.0.0.1:${api.port}/v1/auth/social/start`, { method: 'POST', body: JSON.stringify({ provider: 'google', deviceId: 'd-1', challenge: 'c'.repeat(43) }) });
      const body = (await res.json()) as { url?: string; code?: string };
      if (redirectUri) expect(new URL(body.url!).searchParams.get('redirect_uri')).toBe(redirectUri);
      else expect([res.status, body.code]).toEqual([404, 'FEATURE_OFF']);
    } finally {
      await api.shutdown();
    }
  });
});

// T-0659 (REQ-INS-022, REQ-INS-025): the configured Crowded secrets reach the webhook receiver, so it verifies for real.
describe('Crowded wiring (T-0659)', () => {
  const TOKEN = 'crowded-api-token-do-not-print';
  const CURRENT = 'whsec-current-do-not-print';
  const PREVIOUS = 'whsec-previous-do-not-print';
  const SIMULATOR = 'whsec-the-simulators-own';
  const crowdedEnv = () => ({ ...env, PROVIDER_INSTITUTION_BANKING: 'crowded', CROWDED_BASE_URL: 'https://crowded.test/api/v1', CROWDED_API_TOKEN: TOKEN, CROWDED_WEBHOOK_SECRETS: `${CURRENT},${PREVIOUS}` });
  const batch = (eventId: string) => JSON.stringify({ events: [{ eventId, eventType: 'platform.ping', version: '1.0', timestamp: '2026-11-03T09:59:00Z', context: { partnerId: 'p1' }, data: {} }] });
  const deliver = async (port: number, body: string, signature: string): Promise<number> =>
    (await fetch(`http://127.0.0.1:${port}/v1/webhooks/crowded`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-webhook-signature': signature }, body })).status;
  const stored = async (eventId: string): Promise<number> => (await lite.query(`select 1 from ops.inbound_event where provider = 'crowded' and event_id = $1`, [eventId])).rows.length;

  beforeAll(async () => {
    // The receiver answers 429 until institutions.usBanking is on; the flag's approval and audit rows are not what is under test.
    await lite.exec(`set session_replication_role = replica;
      insert into ops.flag_state (key, value, changed_at, approval_id, audit_id) values ('institutions.usBanking', true, now(), gen_random_uuid(), gen_random_uuid());
      reset session_replication_role;`);
  });
  afterAll(async () => {
    await lite.exec(`delete from ops.flag_state where key = 'institutions.usBanking'`);
  });

  it('accepts a delivery signed with the configured secret, or the previous one, and stores it', async () => {
    const api = await main({ ...crowdedEnv(), PORT: String(await freePort()) });
    try {
      const a = batch('wire-current');
      expect(await deliver(api.port, a, computeCrowdedSignature(CURRENT, a))).toBe(200);
      expect(await stored('wire-current')).toBe(1);
      const b = batch('wire-previous');
      expect(await deliver(api.port, b, computeCrowdedSignature(PREVIOUS, b))).toBe(200);
      expect(await stored('wire-previous')).toBe(1);
    } finally {
      await api.shutdown();
    }
  });

  it('refuses a delivery signed with the simulator\'s secret or signature, and stores nothing', async () => {
    const api = await main({ ...crowdedEnv(), PORT: String(await freePort()) });
    try {
      const body = batch('wire-sim');
      expect(await deliver(api.port, body, computeCrowdedSignature(SIMULATOR, body))).toBe(401);
      expect(await deliver(api.port, body, 'sha256=sim')).toBe(401);
      expect(await stored('wire-sim')).toBe(0);
    } finally {
      await api.shutdown();
    }
  });

  it('on the simulator (the default) no secret is configured, so every delivery is refused, as before', async () => {
    const api = await main({ ...env, PORT: String(await freePort()) });
    try {
      const body = batch('wire-default');
      for (const secret of [CURRENT, SIMULATOR]) expect(await deliver(api.port, body, computeCrowdedSignature(secret, body))).toBe(401);
      expect(await stored('wire-default')).toBe(0);
    } finally {
      await api.shutdown();
    }
  });

  it('logs the provider chosen per port at start-up and never the token or a secret', async () => {
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    let out: string;
    try {
      for (const e of [crowdedEnv(), env]) {
        const api = await main({ ...e, PORT: String(await freePort()) });
        await api.shutdown();
      }
      out = write.mock.calls.map((c) => String(c[0])).join('');
    } finally {
      write.mockRestore();
    }
    const listening = out.split('\n').filter((l) => l.includes('"event":"listening"')).map((l) => JSON.parse(l) as { providers: Record<string, string> });
    expect(listening.map((l) => l.providers['institution-banking'])).toEqual(['crowded', 'sim']);
    for (const s of [TOKEN, CURRENT, PREVIOUS]) expect(out).not.toContain(s);
  });

  it('refuses a partial Crowded environment before opening anything', async () => {
    const { CROWDED_API_TOKEN: _t, ...partial } = crowdedEnv();
    const port = await freePort();
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.mocked(createPgDatabase).mockClear();
    let err: unknown;
    let out: string;
    try {
      err = await main({ ...partial, PORT: String(port) }).catch((e: unknown) => e);
      out = write.mock.calls.map((c) => String(c[0])).join('');
    } finally {
      write.mockRestore();
    }
    expect(err).toBeInstanceOf(ConfigError);
    expect((err as ConfigError).missing).toEqual(['CROWDED_API_TOKEN']);
    expect((err as ConfigError).message).not.toContain(CURRENT);
    // Nothing was opened: no Postgres pool was created, nothing listens on the port, and no lifecycle line was written.
    expect(createPgDatabase).not.toHaveBeenCalled();
    await expect(fetch(`http://127.0.0.1:${port}/v1/status`)).rejects.toThrow();
    expect(out).toBe('');
  });
});

// T-1118 (TST-AUTH-008): the per-institution WorkOS record reaches the webhook and the sweep, duplicates and divergence refuse to boot, and no secret is printed.
describe('org SSO wiring (T-1118)', () => {
  const BEARER = 'scim-bearer-OHR-do-not-print';
  const BEARER2 = 'scim-bearer-NER-do-not-print';
  const WHSEC = 'whsec_t1118_do_not_print';
  const INST = 'ohr1';
  const rec = (org: string, dir: string, bearer: string) => ({ workosOrganizationId: org, directoryId: dir, scimBearer: bearer });
  const ssoEnv = (record: unknown, extra: Record<string, string> = {}) => ({
    ...env,
    PROVIDER_ORG_IDP: 'workos',
    WORKOS_CLIENT_ID: 'client_t1118',
    WORKOS_API_KEY: 'sk_t1118_do_not_print',
    WORKOS_WEBHOOK_SECRET: WHSEC,
    ORG_SSO_DIRECTORIES: JSON.stringify(record),
    STAFF_ALERT_EMAIL: 'staff-alerts@zuz.example',
    ...extra,
  });
  const capture = async <T>(fn: () => Promise<T>): Promise<{ out: string; result: T | unknown }> => {
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const result = await fn().catch((e: unknown) => e);
      return { out: write.mock.calls.map((c) => String(c[0])).join(''), result };
    } finally {
      write.mockRestore();
    }
  };

  it('(1) one institution: the webhook deprovisions at its directory and the sweep lists it (the same wiring main uses)', async () => {
    const NOW = new Date('2026-12-02T10:00:00Z');
    const db = await createTestDatabase();
    try {
      const inst = uuidv7(NOW);
      const config = loadApiConfig(ssoEnv({ [inst]: rec('org_01T1118', 'directory_01T1118', BEARER) }));
      const clock = fixedClock(NOW.toISOString()) as AdvanceableClock;
      const sso = wireOrgSso(config, overridesFromConfig(config, db, () => undefined));
      const { registry } = createRegistry('sandbox', clock, sso.overrides);
      const app = createApp({ db, registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, flags: { isOn: (k) => k === 'auth.orgSso', keys: () => ['auth.orgSso'] }, ...(sso.orgIdp ? { orgIdp: sso.orgIdp } : {}) });
      expect(app.services.deprovision!.institutions()).toEqual([inst]);
      await db.query(`insert into org.institution (id, name, market) values ($1, 'Ohr', 'IL')`, [inst]);
      const party = uuidv7(NOW);
      await db.query('insert into org.staff (party_id, institution_id, role, active) values ($1, $2, $3, true)', [party, inst, 'staff']);
      await new StaffIdpLinks({ db, audit: app.services.audit }).link(inst, 'idp-t1118', party, { actorId: '00000000-0000-7000-8000-000000000000', actorRole: 'system' }, NOW);
      const raw = JSON.stringify({ id: 'evt-t1118', event: 'dsync.user.deleted', created_at: NOW.toISOString(), data: { id: 'du1', idp_id: 'idp-t1118', organization_id: 'org_01T1118', directory_id: 'directory_01T1118', emails: [{ primary: true, value: 'x@example.com' }], state: 'inactive' } });
      const t = NOW.getTime();
      const header = `t=${t}, v1=${createHmac('sha256', WHSEC).update(`${t}.${raw}`).digest('hex')}`;
      expect((await dispatch(app, { method: 'POST', url: '/v1/hooks/workos', headers: { 'workos-signature': header }, rawBody: raw, now: NOW })).status).toBe(200);
      expect((await db.query<{ active: boolean }>('select active from org.staff where party_id = $1', [party])).rows[0]!.active).toBe(false);
    } finally {
      await db.close();
    }
  }, 120_000);

  it('(2) two institutions claiming one directory id or WorkOS organisation id refuse to boot, naming the keys, opening nothing', async () => {
    for (const [record, field] of [
      [{ a1: rec('org_01A', 'directory_01A', BEARER), b2: rec('org_01B', 'directory_01A', BEARER2) }, 'directoryId'],
      [{ a1: rec('org_01A', 'directory_01A', BEARER), b2: rec('org_01A', 'directory_01B', BEARER2) }, 'workosOrganizationId'],
    ] as const) {
      vi.mocked(createPgDatabase).mockClear();
      const { out, result } = await capture(() => main({ ...ssoEnv(record), PORT: '8080' }));
      expect(result).toBeInstanceOf(ConfigError);
      const text = (result as ConfigError).message;
      expect(text).toContain(`institutions a1 and b2 claim the same ${field}`);
      for (const v of ['org_01A', 'directory_01A', BEARER, BEARER2, WHSEC]) expect(text + out).not.toContain(v);
      expect(createPgDatabase).not.toHaveBeenCalled();
    }
  });

  it('(3) a record with no WorkOS adapter bound (PROVIDER_ORG_IDP left on sim) diverges and refuses to boot, listening on nothing, printing no secret', async () => {
    const port = await freePort();
    const { out, result } = await capture(() => main({ ...ssoEnv({ [INST]: rec('org_01A', 'directory_01A', BEARER) }, { PROVIDER_ORG_IDP: 'sim' }), PORT: String(port) }));
    // the same again with the WorkOS credentials absent, so the divergence is the only thing wrong
    expect(result).toBeInstanceOf(Error);
    expect(String((result as Error).message)).not.toContain(BEARER);
    expect(out).not.toContain(BEARER);
    await expect(fetch(`http://127.0.0.1:${port}/v1/status`)).rejects.toThrow();
    const { WORKOS_CLIENT_ID: _a, WORKOS_API_KEY: _b, WORKOS_WEBHOOK_SECRET: _c, ...noKeys } = ssoEnv({ [INST]: rec('org_01A', 'directory_01A', BEARER) }, { PROVIDER_ORG_IDP: 'sim' });
    const r2 = await capture(() => main({ ...noKeys, PORT: String(port) }));
    expect(String((r2.result as Error).message)).toMatch(/org SSO configuration disagrees, refusing to boot: institution ohr1 is in orgIdp.orgs but not in the WorkOS adapter/);
    expect(String((r2.result as Error).message) + r2.out).not.toContain(BEARER);
    expect(r2.out).not.toContain('"event":"listening"');
  });

  it('(4) with no record the API boots exactly as before, and (5) with one it logs and answers without any secret', async () => {
    const plain = await capture(async () => (await main({ ...env, PORT: String(await freePort()) })).shutdown());
    expect(plain.result).toBeUndefined();
    const { out, result } = await capture(async () => {
      const api = await main({ ...ssoEnv({ [INST]: rec('org_01A', 'directory_01A', BEARER) }), PORT: String(await freePort()) });
      await api.shutdown();
    });
    expect(result).toBeUndefined();
    expect(out).toContain('"event":"listening"');
    for (const s of [BEARER, WHSEC, 'sk_t1118_do_not_print', 'org_01A', 'directory_01A', 'staff-alerts@zuz.example']) expect(out).not.toContain(s);
  });

  // T-1814 (TST-AUTH-008): the console relays both ends of a staff sign-in, so both addresses are its own origin.
  describe('the sign-in addresses (T-1814)', () => {
    const SSO_INST = '0192f3a0-0000-7000-8000-000000000001';
    beforeAll(async () => {
      await lite.exec(`set session_replication_role = replica;
        insert into ops.flag_state (key, value, changed_at, approval_id, audit_id) values ('auth.orgSso', true, now(), gen_random_uuid(), gen_random_uuid());
        reset session_replication_role;`);
    });
    afterAll(async () => {
      await lite.exec(`delete from ops.flag_state where key = 'auth.orgSso'`);
    });
    afterEach(() => vi.unstubAllGlobals());

    /** Boots with one institution directory, then asks for a start and for a callback that holds nothing. */
    const addresses = async (extra: Record<string, string>) => {
      await new Promise((r) => setTimeout(r, 250)); // the wire server serves one client at a time; let the closed one go
      const real = globalThis.fetch;
      // WorkOS is asked whether the connection is active before a start; this process's own requests go through.
      vi.stubGlobal('fetch', (async (input, init) => (String(input).startsWith('https://api.workos.com/') ? new Response(JSON.stringify({ data: [{ state: 'active' }] })) : real(input, init))) as typeof fetch);
      const api = await main({ ...ssoEnv({ [SSO_INST]: rec('org_01A', 'directory_01A', BEARER) }), ...extra, PORT: String(await freePort()) });
      try {
        const base = `http://127.0.0.1:${api.port}/v1`;
        const start = await fetch(`${base}/institutions/${SSO_INST}/sso/start`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ deviceId: 'd-1', challenge: 'c'.repeat(43) }) });
        const callback = await fetch(`${base}/sso/callback`, { redirect: 'manual' });
        return { start: { status: start.status, ...((await start.json()) as { url?: string; code?: string }) }, callback: { status: callback.status, location: callback.headers.get('location') } };
      } finally {
        await api.shutdown();
      }
    };

    it('are given only with an institution directory and the origin', () => {
      const origin = 'https://console.example.com';
      const none = { orgs: {}, staffAlertEmail: 'staff-alerts@zuz.example' };
      expect(withSsoAddresses(none, origin)).toEqual(none);
      expect(withSsoAddresses({ orgs: { [SSO_INST]: {} } }, undefined)).toEqual({ orgs: { [SSO_INST]: {} } });
      expect(withSsoAddresses({ orgs: { [SSO_INST]: {} } }, origin)).toEqual({ orgs: { [SSO_INST]: {} }, consoleUrl: `${origin}/sso/return`, callbackUrl: `${origin}/v1/sso/callback` });
    });

    it('are both derived from CONSOLE_WEB_ORIGIN', async () => {
      const { start, callback } = await addresses({ CONSOLE_WEB_ORIGIN: 'https://console.example.com' });
      expect(start.status).toBe(200);
      expect(new URL(start.url!).searchParams.get('redirect_uri')).toBe('https://console.example.com/v1/sso/callback');
      expect(callback).toEqual({ status: 302, location: 'https://console.example.com/sso/return#error=refused' });
    });

    it('are absent with the origin unset: the app boots and startStaffSso answers FEATURE_OFF', async () => {
      const { start, callback } = await addresses({});
      expect(start).toMatchObject({ status: 404, code: 'FEATURE_OFF' });
      expect(callback.status).toBe(404);
    });
  });
});

describe('drain (T-0021)', () => {
  const serve = async (handler: http.RequestListener): Promise<{ server: http.Server; port: number }> => {
    const s = http.createServer(handler);
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
    return { server: s, port: (s.address() as AddressInfo).port };
  };

  it('lets an in-flight request finish before it resolves', async () => {
    const { server: s, port } = await serve((_req, res) => setTimeout(() => res.end('done'), 300));
    const inFlight = fetch(`http://127.0.0.1:${port}/`).then((r) => r.text());
    await new Promise((r) => setTimeout(r, 50));
    await drain(s, 5_000);
    expect(await inFlight).toBe('done');
  });

  it('cuts a request that outlives the deadline, so shutdown always ends', async () => {
    const { server: s, port } = await serve(() => undefined); // never answers
    const inFlight = fetch(`http://127.0.0.1:${port}/`).catch((e: unknown) => e);
    await new Promise((r) => setTimeout(r, 50));
    const started = Date.now();
    await drain(s, 200);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(await inFlight).toBeInstanceOf(Error);
  });
});

describe('the entry point under plain Node (T-0021)', () => {
  const run = (childEnv: Record<string, string>) => {
    const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', 'src/index.ts'], { cwd: API_DIR, env: { ...(process.env['PATH'] ? { PATH: process.env['PATH'] } : {}), ...childEnv } });
    let out = '';
    child.stdout.on('data', (d: Buffer) => (out += d.toString()));
    child.stderr.on('data', (d: Buffer) => (out += d.toString()));
    const exited = new Promise<number | null>((r) => child.on('exit', (code) => r(code)));
    const waitFor = async (text: string, ms = 20_000): Promise<void> => {
      const until = Date.now() + ms;
      while (!out.includes(text)) {
        if (Date.now() > until) throw new Error(`timed out waiting for ${text}; output so far:\n${out}`);
        await new Promise((r) => setTimeout(r, 50));
      }
    };
    return { child, exited, waitFor, output: () => out };
  };

  it('boots from the environment, serves, and exits 0 on SIGTERM', async () => {
    const p = run(env);
    await p.waitFor('"event":"listening"');
    expect((await get(Number(env['PORT']), '/v1/status')).status).toBe(200);
    p.child.kill('SIGTERM');
    expect(await p.exited).toBe(0);
    expect(p.output()).toContain('"event":"stopped"');
  }, 30_000);

  it('exits 1 on a bad configuration and names the key without printing any secret', async () => {
    const p = run({ ...env, JWT_SIGNING_KEY: '{"kty":"EC","d":"leak-me-not" oops' });
    expect(await p.exited).toBe(1);
    expect(p.output()).toContain('JWT_SIGNING_KEY');
    expect(p.output()).not.toContain('leak-me-not');
    expect(p.output()).not.toContain(env['PII_DATA_KEY']);
  }, 30_000);
});

// T-0043: prod boots on simulators only for ports whose flags are off.
describe('simulators in production (T-0043)', () => {
  // T-1506: the staff passkey guard runs first, so these older prod tests bind it, to reach the guard they are about.
  const PROD_STAFF = { STAFF_AUTH_PASSKEY: 'webauthn', STAFF_AUTH_RP_ID: 'admin.zuzime.com', STAFF_AUTH_ORIGIN: 'https://admin.zuzime.com' };
  const GATED_ON_BY_DEFAULT = ['billing.stripe', 'billing.applePay', 'billing.googlePay'];
  const setFlags = async (value: boolean, keys: readonly string[]) => {
    await lite.exec(`set session_replication_role = replica;
      ${keys.map((k) => `insert into ops.flag_state (key, value, changed_at, approval_id, audit_id) values ('${k}', ${value}, now(), gen_random_uuid(), gen_random_uuid()) on conflict (key) do update set value = ${value};`).join('\n')}
      reset session_replication_role;`);
  };
  afterAll(async () => {
    await lite.exec(`delete from ops.flag_state where key in ('billing.stripe','billing.applePay','billing.googlePay','card.virtual')`);
  });

  it('refuses to boot in production on the auth simulator even with every billing flag at its default, and listens on nothing (T-1176)', async () => {
    const port = String(await freePort());
    const err = await main({ ...env, ...PROD_STAFF, APP_ENV: 'prod', PORT: port }).catch((e: unknown) => e);
    expect(String(err)).toMatch(/Production refuses to start: port auth \(\w+\) is a simulator/);
    expect(String(err)).not.toContain('246810');
    await expect(fetch(`http://127.0.0.1:${port}/v1/status`)).rejects.toThrow();
  });

  // T-1213: the WebAuthn passkey leg does not make the auth port real while its OTP leg is the simulator.
  it('refuses to boot in production with the WebAuthn passkey leg bound and the OTP leg still the simulator, and listens on nothing', async () => {
    await new Promise((r) => setTimeout(r, 250)); // the wire server serves one client at a time; let the closed one go
    const port = String(await freePort());
    const passkey = { PROVIDER_AUTH_PASSKEY: 'webauthn', AUTH_RP_ID: 'zuzime.com', AUTH_ORIGINS: 'https://zuzime.com' };
    const err = await main({ ...env, ...passkey, ...PROD_STAFF, APP_ENV: 'prod', PORT: port }).catch((e: unknown) => e);
    expect(String(err)).toMatch(/Production refuses to start: port auth \(\w+\) is a simulator \(or its OTP leg is simulated\)/);
    expect(String(err)).not.toContain('246810');
    await expect(fetch(`http://127.0.0.1:${port}/v1/status`)).rejects.toThrow();
  });

  // T-1506 (TST-AUTH-009 f): the staff passkey is its own guard, checked before the member one so its own line is the one printed.
  it('refuses to boot in production on a simulated staff passkey with one line naming the key and no value, and listens on nothing (T-1506)', async () => {
    await new Promise((r) => setTimeout(r, 250));
    const port = String(await freePort());
    const err = await main({ ...env, STAFF_AUTH_PASSKEY: 'sim', APP_ENV: 'prod', PORT: port }).catch((e: unknown) => e);
    expect(String(err)).toMatch(/Production refuses to start: STAFF_AUTH_PASSKEY is sim/);
    expect((err as Error).message).not.toContain('\n');
    await expect(fetch(`http://127.0.0.1:${port}/v1/status`)).rejects.toThrow();
  });

  it('boots in staging with the staff passkey on sim, until T-1497 wires Terraform (T-1506)', async () => {
    await new Promise((r) => setTimeout(r, 250));
    const api = await main({ ...env, APP_ENV: 'staging', PORT: String(await freePort()) });
    try {
      expect((await get(api.port, '/v1/status')).status).toBe(200);
    } finally {
      await api.shutdown();
    }
  });

  // T-1803 (REQ-INS-002, REQ-INS-020): the links in a message need their origin in production; the boot says which key is not usable.
  it('in production a boot line names each web origin key that is not a bare https origin, and never a value; elsewhere, and for jit, there is none', async () => {
    const linesOf = async (e: Record<string, string>): Promise<string> => {
      await new Promise((r) => setTimeout(r, 250));
      const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
      try {
        // The simulated auth port refuses this boot later on; the line is written before that.
        await main({ ...env, ...PROD_STAFF, ...e, PORT: String(await freePort()) }).then((api) => api.shutdown(), () => undefined);
        return write.mock.calls.map((c) => String(c[0])).filter((l) => /MEMBER_APP_URL|CONSOLE_WEB_ORIGIN/.test(l)).join('');
      } finally {
        write.mockRestore();
      }
    };
    const none = await linesOf({ APP_ENV: 'prod' });
    expect(none).toContain('MEMBER_APP_URL');
    expect(none).toContain('CONSOLE_WEB_ORIGIN');
    const pathed = await linesOf({ APP_ENV: 'prod', MEMBER_APP_URL: 'https://app.example.com/members', CONSOLE_WEB_ORIGIN: 'https://console.example.com' });
    expect(pathed).toContain('MEMBER_APP_URL');
    expect(pathed).not.toMatch(/CONSOLE_WEB_ORIGIN|example\.com/);
    expect(await linesOf({ APP_ENV: 'prod', MEMBER_APP_URL: 'https://app.example.com/', CONSOLE_WEB_ORIGIN: 'https://console.example.com' })).toBe('');
    expect(await linesOf({ APP_ENV: 'prod', SERVICE_ROLE: 'jit' })).toBe('');
    expect(await linesOf({ APP_ENV: 'test' })).toBe('');
  });

  it('both web origins reach the app (T-1803)', async () => {
    await new Promise((r) => setTimeout(r, 250));
    vi.mocked(createApp).mockClear();
    const api = await main({ ...env, MEMBER_APP_URL: 'https://app.example.com', CONSOLE_WEB_ORIGIN: 'https://console.example.com', PORT: String(await freePort()) });
    await api.shutdown();
    expect(vi.mocked(createApp).mock.calls.map(([o]) => o.webOrigins)).toEqual([{ memberApp: 'https://app.example.com', console: 'https://console.example.com' }]);
  });

  it('the origin a payer is sent back to reaches the app, and is absent while unset (T-2096, TST-WAL-002)', async () => {
    const funding = {
      PROVIDER_FUNDING: 'crowded', PROVIDER_MEMBER_ACCOUNT: 'crowded', CROWDED_BASE_URL: 'https://crowded.test/api/v1', CROWDED_API_TOKEN: 'crowded-api-token-do-not-print', CROWDED_WEBHOOK_SECRETS: 'whsec-current-0123456789',
      CROWDED_MEMBER_HMAC_KEY: 'member-hmac-key-do-not-print-0123456789', CROWDED_FUNDING_HMAC_KEY: 'funding-hmac-key-do-not-print-0123456789', CROWDED_ACH_HOLD_DAYS: '3', CROWDED_REDIRECT_HOSTS: 'app.example.com',
    };
    vi.mocked(createApp).mockClear();
    for (const e of [{ PAYMENT_RETURN_ORIGIN: 'https://app.example.com' }, {}]) {
      await new Promise((r) => setTimeout(r, 250));
      await (await main({ ...env, ...funding, ...e, PORT: String(await freePort()) })).shutdown();
    }
    const [on, off] = vi.mocked(createApp).mock.calls.map(([o]) => o);
    expect(on!.paymentReturnOrigin).toBe('https://app.example.com');
    expect(off).not.toHaveProperty('paymentReturnOrigin');
  });

  it('refuses to start while a simulator port has a flag on, naming both, and listens on nothing', async () => {
    await new Promise((r) => setTimeout(r, 250)); // the wire server serves one client at a time; let the closed one go
    await setFlags(true, ['billing.stripe']);
    const port = String(await freePort());
    const err = await main({ ...env, ...PROD_STAFF, APP_ENV: 'prod', PORT: port }).catch((e: unknown) => e);
    expect(String(err)).toMatch(/port billing is a simulator but flag billing\.stripe is on/);
    await expect(fetch(`http://127.0.0.1:${port}/v1/status`)).rejects.toThrow();
  });

  it('refuses a later flip of a card flag while the card port is a simulator, naming the flag before the auth simulator', async () => {
    await new Promise((r) => setTimeout(r, 250)); // the wire server serves one client at a time; let the closed one go
    await setFlags(false, GATED_ON_BY_DEFAULT);
    await setFlags(true, ['card.virtual']);
    const err = await main({ ...env, ...PROD_STAFF, APP_ENV: 'prod', PORT: String(await freePort()) }).catch((e: unknown) => e);
    expect(String(err)).toMatch(/port card-issuing is a simulator but flag card\.virtual is on/);
  });
});

// T-1195: `fx.secondProvider` is read once at boot, and the start-up line names what the process booted with (never /status).
describe('FX providers at boot (T-1195)', () => {
  const FX_ENV = { FX_PROVIDERS: 'crowded-ils,currencycloud', FX_PROVIDER_MODE: 'primary_fallback' };
  const setFlag = async (value: boolean) => {
    await lite.exec(`set session_replication_role = replica;
      insert into ops.flag_state (key, value, changed_at, approval_id, audit_id) values ('fx.secondProvider', ${value}, now(), gen_random_uuid(), gen_random_uuid()) on conflict (key) do update set value = ${value};
      reset session_replication_role;`);
  };
  afterAll(async () => {
    await lite.exec(`delete from ops.flag_state where key = 'fx.secondProvider'`);
  });
  const bootLine = async (e: Record<string, string>): Promise<{ providers: Record<string, string> }> => {
    await new Promise((r) => setTimeout(r, 250)); // the wire server serves one client at a time; let the closed one go
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    let out: string;
    let status: string;
    try {
      const api = await main({ ...e, PORT: String(await freePort()) });
      status = JSON.stringify(await (await fetch(`http://127.0.0.1:${api.port}/v1/status`)).json());
      await api.shutdown();
      out = write.mock.calls.map((c) => String(c[0])).join('');
    } finally {
      write.mockRestore();
    }
    for (const word of ['crowded-ils', 'currencycloud', 'primary_fallback']) expect(status).not.toContain(word);
    return out.split('\n').filter((l) => l.includes('"event":"listening"')).map((l) => JSON.parse(l) as { providers: Record<string, string> })[0]!;
  };

  it('with the flag on the line names the providers, the mode and the flag; a flip after boot changes nothing until the next boot; /status names none', async () => {
    await setFlag(true);
    expect((await bootLine({ ...env, ...FX_ENV })).providers).toMatchObject({ fx: 'crowded-ils_currencycloud', 'fx-mode': 'primary_fallback', 'fx-second-provider': 'on' });
    await setFlag(false);
    const off = (await bootLine({ ...env, ...FX_ENV })).providers;
    expect(off).toMatchObject({ fx: 'simulator', 'fx-second-provider': 'off' });
    expect(off).not.toHaveProperty('fx-mode');
  });

  it('without a list and with the flag off the line is exactly as before', async () => {
    await setFlag(false);
    expect(Object.keys((await bootLine({ ...env })).providers).filter((k) => k.startsWith('fx'))).toEqual([]);
  });

  it('a bad list refuses to boot and listens on nothing', async () => {
    await expect(main({ ...env, FX_PROVIDERS: 'acme', FX_PROVIDER_MODE: 'exclusive', PORT: String(await freePort()) })).rejects.toThrow(/FX_PROVIDERS/);
  });
});
