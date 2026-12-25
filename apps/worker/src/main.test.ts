// T-0022: the worker as a process. `main()` boots the real composition root on node-postgres against
// PGlite's wire server and runs one cycle of every job; the real entry point runs as a child process
// under plain `node --experimental-strip-types`, the way the container starts it.
import { spawn } from 'node:child_process';
import { createHmac, generateKeyPairSync, randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { SOCIAL_FLOW_TOKEN_COLUMN } from '@zuz/api/auth/social-links';
import { createPiiCipher } from '@zuz/api/crypto/pii';
import { loadNoticeCopy, templatesFor } from '@zuz/api/notify/copy';
import { OPT_OUT_COLUMN } from '@zuz/api/p2p/opt-out';
import { createPgDatabase } from '@zuz/api/pg';
import { dispatch } from '@zuz/api/server';
import { createMigratedPGlite } from '@zuz/api/test-db';
import { ConfigError, Secret } from '@zuz/domain';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { JobDeps } from './jobs.ts';
import { main } from './main.ts';

// A pass-through spy: the real pool is still created, and a test can assert that a refused start never reached it.
vi.mock('@zuz/api/pg', async (importOriginal) => {
  const original = await importOriginal<{ createPgDatabase: typeof createPgDatabase }>();
  return { ...original, createPgDatabase: vi.fn(original.createPgDatabase) };
});

const WORKER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** Migrating a fresh PGlite takes seconds, and well over vitest's 10 s hook default when every package tests at once. */
const MIGRATED_PGLITE_MS = 60_000;
let lite: PGlite;
let server: PGLiteSocketServer;
let env: Record<string, string>;

beforeAll(async () => {
  lite = await createMigratedPGlite();
  // The job pool and the lock pool each hold a connection; the rest is room for a pool that just closed.
  server = new PGLiteSocketServer({ db: lite, host: '127.0.0.1', port: 0, maxConnections: 6 });
  await server.start();
  env = {
    APP_ENV: 'test',
    DATABASE_URL: `postgres://postgres@${server.getServerConn()}/postgres?sslmode=disable`,
    DATABASE_POOL_MAX: '1',
    PROVIDER_MODE_DEFAULT: 'sim',
    JWT_SIGNING_KEY: JSON.stringify(generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' })),
    JWT_SIGNING_KID: 'test-key',
    TOKEN_ISSUER: 'https://api.zuz.test',
    MARKET: 'IL',
    STAFF_JWKS: '{"keys":[{"kty":"EC","crv":"P-256","x":"x","y":"y","kid":"staff"}]}',
    PII_DATA_KEY: randomBytes(32).toString('base64'),
    PII_INDEX_KEY: randomBytes(32).toString('base64'),
  };
}, MIGRATED_PGLITE_MS);

afterAll(async () => {
  await server.stop();
  await lite.close();
});

type Line = { event: string; fields: Record<string, string | number | boolean> };
const until = async (done: () => boolean, ms: number, what: () => string): Promise<void> => {
  const end = Date.now() + ms;
  while (!done()) {
    if (Date.now() > end) throw new Error(`timed out: ${what()}`);
    await new Promise((r) => setTimeout(r, 25));
  }
};

// T-0042: the start-up log names all five overridable ports; the new four stay on the simulator unless chosen.
const ALL_SIM = { 'institution-banking': 'sim', esim: 'sim', insurance: 'sim', 'org-idp': 'sim', 'federated-idp': 'sim', funding: 'sim', 'notify-sms': 'sim', 'notify-email': 'sim', 'notify-push': 'sim' };

describe('main (T-0022)', () => {
  it('boots on Postgres and the simulators, runs one cycle of every job, and stops cleanly', async () => {
    const lines: Line[] = [];
    // Noon in Israel: past every nightly slot, whatever the time CI runs at.
    const worker = await main(env, { log: (event, fields) => lines.push({ event, fields }), clock: () => new Date('2026-10-19T09:00:00Z') });
    const ran = () => new Set(lines.filter((l) => l.event === 'job_ran').map((l) => l.fields['job']));
    try {
      expect(worker.jobs).toHaveLength(45);
      await until(() => ran().size === worker.jobs.length || lines.some((l) => l.event === 'job_failed'), 30_000, () => JSON.stringify(lines));
      expect(lines.filter((l) => l.event === 'job_failed' || l.event === 'job_skipped')).toEqual([]);
      expect([...ran()].sort()).toEqual([...worker.jobs].sort());
    } finally {
      await worker.shutdown();
    }
    expect(lines.at(-1)).toEqual({ event: 'stopped', fields: {} });
    await worker.shutdown(); // idempotent
  }, 60_000);

  it('gives up waiting at the drain deadline instead of hanging on a job that never ends', async () => {
    const lines: Line[] = [];
    const worker = await main(env, {
      log: (event, fields) => lines.push({ event, fields }),
      drainMs: 200,
      buildJobs: () => [{ name: 'stuck', scope: 'market', everyMs: 60_000, run: () => new Promise(() => undefined) }],
    });
    await new Promise((r) => setTimeout(r, 50));
    const started = Date.now();
    await worker.shutdown();
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(lines.map((l) => l.event)).toEqual(['started', 'draining', 'drain_timeout']);
  });

  it('the app the worker builds links to the configured web origins (T-1803)', async () => {
    let links: string[] = [];
    const worker = await main({ ...env, MEMBER_APP_URL: 'https://app.example.com', CONSOLE_WEB_ORIGIN: 'https://console.example.com' }, {
      log: () => undefined,
      buildJobs: ({ app }) => ((links = [app.services.webLinks.studentInvite('t'), app.services.webLinks.staffInvite('t')]), []),
    });
    await worker.shutdown();
    expect(links).toEqual(['https://app.example.com/invite?token=t', 'https://console.example.com/staff-invite?token=t']);
  });

  it('the app the worker builds seals, opens and indexes personal data under the configured keys (T-2022)', async () => {
    let built: JobDeps['app'] | undefined;
    const worker = await main(env, { log: () => undefined, buildJobs: ({ app }) => ((built = app), []) });
    await worker.shutdown();
    const configured = createPiiCipher({ dataKey: new Secret(env['PII_DATA_KEY']!), indexKey: new Secret(env['PII_INDEX_KEY']!) });
    const { phoneOptOuts, socialLinks } = built!.services;
    expect(phoneOptOuts.indexOf('+972500000001')).toEqual(configured.index('+972500000001', OPT_OUT_COLUMN));
    expect(socialLinks.openFlowToken(configured.seal('sealed by the API', SOCIAL_FLOW_TOKEN_COLUMN))).toBe('sealed by the API');
    expect(configured.open(socialLinks.sealFlowToken('sealed by the worker'), SOCIAL_FLOW_TOKEN_COLUMN)).toBe('sealed by the worker');
  });

  it('refuses to start without its configuration, naming what is missing', async () => {
    const { PII_INDEX_KEY: _k, ...partial } = env;
    const err = await main(partial).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConfigError);
    expect((err as ConfigError).missing).toEqual(['PII_INDEX_KEY']);
  });
});

// T-0659 (REQ-INS-022): the worker takes the same per-port provider choice as the API, and logs it at start-up.
describe('Crowded wiring (T-0659)', () => {
  const TOKEN = 'crowded-api-token-do-not-print';
  const CURRENT = 'whsec-current-do-not-print';
  const PREVIOUS = 'whsec-previous-do-not-print';
  const crowdedEnv = (extra: Record<string, string> = {}) => ({
    ...env,
    PROVIDER_INSTITUTION_BANKING: 'crowded',
    CROWDED_BASE_URL: 'https://crowded.test/api/v1',
    CROWDED_API_TOKEN: TOKEN,
    CROWDED_WEBHOOK_SECRETS: `${CURRENT},${PREVIOUS}`,
    ...extra,
  });
  /** Boots the worker with no jobs, keeps the registry it was built on, and stops it. */
  const boot = async (e: Record<string, string>) => {
    const lines: Line[] = [];
    let registry: JobDeps['registry'] | undefined;
    const worker = await main(e, {
      log: (event, fields) => lines.push({ event, fields }),
      buildJobs: (deps) => {
        registry = deps.registry;
        return [];
      },
    });
    await worker.shutdown();
    return { lines, registry: registry! };
  };
  const started = (lines: Line[]) => lines.find((l) => l.event === 'started')!.fields;

  it('binds the banking port to Crowded when configured, and every other port stays on its simulator', async () => {
    const { registry } = await boot(crowdedEnv());
    for (const market of ['IL', 'US'] as const) {
      expect(registry.bindingFor('institution-banking', market)).toMatchObject({ provider: 'crowded', mode: 'sandbox' });
      expect(registry.bindingFor('funding', market)).toMatchObject({ provider: 'simulator', mode: 'sim' });
    }
  });

  it('on the simulator (the default) the banking port stays on its simulator', async () => {
    const { registry, lines } = await boot(env);
    expect(registry.bindingFor('institution-banking', 'US')).toMatchObject({ provider: 'simulator', mode: 'sim' });
    expect(started(lines)).toMatchObject({ mode: 'sim', providers: JSON.stringify(ALL_SIM) });
  });

  it('logs the mode and the provider per port at start-up, and never the token or a secret', async () => {
    const { lines } = await boot(crowdedEnv());
    expect(started(lines)).toMatchObject({ market: 'IL', mode: 'sim', providers: JSON.stringify({ ...ALL_SIM, 'institution-banking': 'crowded' }), jobs: 0 });
    expect(JSON.parse(String(started(lines)['providers']))).toEqual({ ...ALL_SIM, 'institution-banking': 'crowded' });
    for (const s of [TOKEN, CURRENT, PREVIOUS]) expect(JSON.stringify(lines)).not.toContain(s);
    expect(lines.filter((l) => l.event === 'warning')).toEqual([]);
  });

  it('binds live only with CROWDED_BINDING=live, and then warns that the approval is not applied by an env switch', async () => {
    const { registry, lines } = await boot(crowdedEnv({ CROWDED_BINDING: 'live' }));
    expect(registry.bindingFor('institution-banking', 'US')).toMatchObject({ provider: 'crowded', mode: 'live' });
    const warning = lines.find((l) => l.event === 'warning');
    expect(String(warning?.fields['message'])).toMatch(/provider_binding approval in ops\.approval_request is not applied by an env switch/);
    expect(JSON.stringify(lines)).not.toContain(TOKEN);
  });

  it('refuses a partial Crowded environment before opening anything', async () => {
    const { CROWDED_API_TOKEN: _t, ...partial } = crowdedEnv();
    const lines: Line[] = [];
    vi.mocked(createPgDatabase).mockClear();
    const err = await main(partial, { log: (event, fields) => lines.push({ event, fields }) }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConfigError);
    expect((err as ConfigError).missing).toEqual(['CROWDED_API_TOKEN']);
    // Nothing was opened: no Postgres pool was created and no lifecycle line was written.
    expect(createPgDatabase).not.toHaveBeenCalled();
    expect(lines).toEqual([]);
  });

  describe('the webhook receiver the worker builds', () => {
    const sign = (secret: string, body: string) => `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
    const batch = (eventId: string) => JSON.stringify({ events: [{ eventId, eventType: 'platform.ping', version: '1.0', timestamp: '2026-11-03T09:59:00Z', context: { partnerId: 'p1' }, data: {} }] });
    const post = async (app: JobDeps['app'], body: string, signature: string) => (await dispatch(app, { method: 'POST', url: '/v1/webhooks/crowded', headers: { 'content-type': 'application/json', 'x-webhook-signature': signature }, rawBody: body })).status;
    /** Boots the worker, runs use against the app it built while its pool is open, and stops it. */
    const withApp = async (e: Record<string, string>, use: (app: JobDeps['app']) => Promise<void>) => {
      let app: JobDeps['app'] | undefined;
      const worker = await main(e, { log: () => undefined, buildJobs: (deps) => ((app = deps.app), []) });
      try {
        await use(app!);
      } finally {
        await worker.shutdown();
      }
    };

    beforeAll(async () => {
      // The receiver answers 429 until institutions.usBanking is on; the flag's approval and audit rows are not what is under test.
      await lite.exec(`set session_replication_role = replica;
        insert into ops.flag_state (key, value, changed_at, approval_id, audit_id) values ('institutions.usBanking', true, now(), gen_random_uuid(), gen_random_uuid());
        reset session_replication_role;`);
    });
    afterAll(async () => {
      await lite.exec(`delete from ops.flag_state where key = 'institutions.usBanking'`);
    });

    it('is given the configured secrets: the current and the previous one verify, the simulator\'s signature does not', async () => {
      await withApp(crowdedEnv(), async (app) => {
        const a = batch('worker-current');
        expect(await post(app, a, sign(CURRENT, a))).toBe(200);
        const b = batch('worker-previous');
        expect(await post(app, b, sign(PREVIOUS, b))).toBe(200);
        const c = batch('worker-sim');
        expect(await post(app, c, 'sha256=sim')).toBe(401);
        expect(await post(app, c, sign('whsec-the-simulators-own', c))).toBe(401);
      });
    });

    it('on the simulator (the default) no secret is configured, so every delivery is refused', async () => {
      await withApp(env, async (app) => {
        const body = batch('worker-default');
        expect(await post(app, body, sign(CURRENT, body))).toBe(401);
      });
    });
  });
});

// T-1118 (TST-AUTH-008): the worker builds the SAME org SSO record as the API, so its drift sweep lists the institution; bad records refuse.
describe('org SSO wiring (T-1118)', () => {
  const BEARER = 'scim-bearer-OHR-do-not-print';
  const rec = (org: string, dir: string, bearer = BEARER) => ({ workosOrganizationId: org, directoryId: dir, scimBearer: bearer });
  const ssoEnv = (record: unknown, extra: Record<string, string> = {}) => ({
    ...env,
    PROVIDER_ORG_IDP: 'workos',
    WORKOS_CLIENT_ID: 'client_t1118',
    WORKOS_API_KEY: 'sk_t1118_do_not_print',
    WORKOS_WEBHOOK_SECRET: 'whsec_t1118_do_not_print',
    ORG_SSO_DIRECTORIES: JSON.stringify(record),
    STAFF_ALERT_EMAIL: 'staff-alerts@zuz.example',
    ...extra,
  });
  const boot = async (e: Record<string, string>) => {
    const lines: Line[] = [];
    let institutions: readonly string[] | undefined;
    const worker = await main(e, { log: (event, fields) => lines.push({ event, fields }), buildJobs: (deps) => ((institutions = deps.app.services.deprovision?.institutions()), []) });
    await worker.shutdown();
    return { lines, institutions };
  };

  it('(1) one institution: the sweep lists it; (4) with no record it lists none; (5) no secret is logged', async () => {
    const withRecord = await boot(ssoEnv({ ohr1: rec('org_01A', 'directory_01A') }));
    expect(withRecord.institutions).toEqual(['ohr1']);
    const out = JSON.stringify(withRecord.lines);
    for (const s of [BEARER, 'sk_t1118_do_not_print', 'whsec_t1118_do_not_print', 'org_01A', 'directory_01A', 'staff-alerts@zuz.example']) expect(out).not.toContain(s);
    const today = await boot({ ...env, PROVIDER_ORG_IDP: 'workos', WORKOS_CLIENT_ID: 'c', WORKOS_API_KEY: 'k', WORKOS_WEBHOOK_SECRET: 'w' });
    expect(today.institutions).toEqual([]);
  });

  // T-1814: the worker builds the same sign-in addresses as the API, checked at its boot by the same rule.
  it('the app the worker builds is given the console sign-in addresses', async () => {
    const inst = '0192f3a0-0000-7000-8000-000000000001';
    let redirect: string | null = null;
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ data: [{ state: 'active' }] })));
    try {
      const worker = await main({ ...ssoEnv({ [inst]: rec('org_01A', 'directory_01A') }), CONSOLE_WEB_ORIGIN: 'https://console.example.com' }, {
        log: () => undefined,
        buildJobs: ({ app }) => {
          void app.services.staffSso.startSignIn(inst, { deviceId: 'd-1', challenge: 'c'.repeat(43) }, new Date()).then((r) => (redirect = new URL(r.body.url).searchParams.get('redirect_uri')));
          return [];
        },
      });
      await until(() => redirect !== null, 10_000, () => 'no sign-in start');
      await worker.shutdown();
    } finally {
      vi.unstubAllGlobals();
    }
    expect(redirect).toBe('https://console.example.com/v1/sso/callback');
  });

  it('(2) a directory or organisation claimed twice refuses, naming the keys not the values, before a pool opens', async () => {
    for (const [record, field] of [
      [{ a1: rec('org_01A', 'directory_01A'), b2: rec('org_01B', 'directory_01A', 'scim-bearer-NER-do-not-print') }, 'directoryId'],
      [{ a1: rec('org_01A', 'directory_01A'), b2: rec('org_01A', 'directory_01B', 'scim-bearer-NER-do-not-print') }, 'workosOrganizationId'],
    ] as const) {
      vi.mocked(createPgDatabase).mockClear();
      const err = await main(ssoEnv(record), { log: () => undefined }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ConfigError);
      const text = (err as ConfigError).message;
      expect(text).toContain(`institutions a1 and b2 claim the same ${field}`);
      for (const v of ['org_01A', 'directory_01A', BEARER, 'NER-do-not-print']) expect(text).not.toContain(v);
      expect(createPgDatabase).not.toHaveBeenCalled();
    }
  });

  it('(3) a record with no WorkOS adapter bound refuses to boot with a message free of secrets', async () => {
    const { WORKOS_CLIENT_ID: _a, WORKOS_API_KEY: _b, WORKOS_WEBHOOK_SECRET: _c, ...bare } = ssoEnv({ ohr1: rec('org_01A', 'directory_01A') }, { PROVIDER_ORG_IDP: 'sim' });
    const lines: Line[] = [];
    const err = await main(bare, { log: (event, fields) => lines.push({ event, fields }) }).catch((e: unknown) => e);
    expect((err as Error).message).toMatch(/org SSO configuration disagrees, refusing to boot: institution ohr1 is in orgIdp.orgs but not in the WorkOS adapter/);
    expect((err as Error).message + JSON.stringify(lines)).not.toContain(BEARER);
  });
});

describe('the entry point under plain Node (T-0022)', () => {
  const run = (childEnv: Record<string, string>) => {
    const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', 'src/index.ts'], { cwd: WORKER_DIR, env: { ...(process.env['PATH'] ? { PATH: process.env['PATH'] } : {}), ...childEnv } });
    let out = '';
    child.stdout.on('data', (d: Buffer) => (out += d.toString()));
    child.stderr.on('data', (d: Buffer) => (out += d.toString()));
    const exited = new Promise<number | null>((r) => child.on('exit', (code) => r(code)));
    return { child, exited, output: () => out };
  };

  it('boots from the environment, runs its jobs, and exits 0 on SIGTERM', async () => {
    const p = run(env);
    await until(() => p.output().includes('"event":"job_ran"'), 30_000, p.output);
    p.child.kill('SIGTERM');
    expect(await p.exited).toBe(0);
    expect(p.output()).toContain('"event":"stopped"');
    expect(p.output()).not.toContain('"event":"job_failed"');
  }, 60_000);

  it('exits 1 on a bad configuration and names the key without printing any secret', async () => {
    const p = run({ ...env, JWT_SIGNING_KEY: '{"kty":"EC","d":"leak-me-not" oops' });
    expect(await p.exited).toBe(1);
    expect(p.output()).toContain('JWT_SIGNING_KEY');
    expect(p.output()).not.toContain('leak-me-not');
    expect(p.output()).not.toContain(env['PII_DATA_KEY']);
  }, 30_000);
});

// T-0043: the worker applies the same prod guard as the API. T-0736: the billing flags default off, so the flag check passes with
// the registry defaults; T-1176: the auth simulator, which has no flag, is refused in prod regardless.
describe('simulators in production (T-0043)', () => {
  const setBillingFlag = async (value: boolean) => {
    await lite.exec(`set session_replication_role = replica;
      insert into ops.flag_state (key, value, changed_at, approval_id, audit_id) values ('billing.stripe', ${value}, now(), gen_random_uuid(), gen_random_uuid()) on conflict (key) do update set value = ${value};
      reset session_replication_role;`);
  };
  afterAll(async () => {
    await lite.exec(`delete from ops.flag_state where key = 'billing.stripe'`);
  });

  it('refuses to start in prod while a simulator port has a flag on', async () => {
    await setBillingFlag(true);
    const err = await main({ ...env, APP_ENV: 'prod' }, { log: () => undefined }).catch((e: unknown) => e);
    expect(String(err)).toMatch(/port billing is a simulator but flag billing\.stripe is on/);
  });

  it('refuses to boot in prod with the WebAuthn passkey leg bound and the OTP leg still the simulator (T-1213)', async () => {
    await lite.exec(`delete from ops.flag_state where key = 'billing.stripe'`);
    await new Promise((r) => setTimeout(r, 250)); // the wire server serves one client at a time; let the closed one go
    const passkey = { PROVIDER_AUTH_PASSKEY: 'webauthn', AUTH_RP_ID: 'zuzime.com', AUTH_ORIGINS: 'https://zuzime.com' };
    const err = await main({ ...env, ...passkey, APP_ENV: 'prod' }, { log: () => undefined }).catch((e: unknown) => e);
    expect(String(err)).toMatch(/Production refuses to start: port auth \(\w+\) is a simulator \(or its OTP leg is simulated\)/);
  }, 60_000);

  it('refuses to boot in prod on the auth simulator with the billing flags at their registry defaults (T-1176)', async () => {
    await lite.exec(`delete from ops.flag_state where key = 'billing.stripe'`);
    await new Promise((r) => setTimeout(r, 250)); // the wire server serves one client at a time; let the closed one go
    const err = await main({ ...env, APP_ENV: 'prod' }, { log: () => undefined }).catch((e: unknown) => e);
    expect(String(err)).toMatch(/Production refuses to start: port auth \(\w+\) is a simulator/);
  }, 60_000);
});

// T-1426 (review round 1): the worker replays webhook events through the SAME bindings as the API, so a delivery-events subscription confirmation that failed once is retried
// there. Without the two ARNs in the worker's createApp the replay job finds no binding and skips the event for ever.
describe('delivery events wiring (T-1426)', () => {
  const SES_ARN = 'arn:aws:sns:il-central-1:123456789012:zuz-ses-events';
  const EUM_ARN = 'arn:aws:sns:il-central-1:123456789012:zuz-eum-sms-events';
  // A bound provider's map names every template the copy has for its channel (T-2174).
  const mapOf = (channel: 'email' | 'sms', value: unknown) => JSON.stringify(Object.fromEntries(templatesFor(loadNoticeCopy(), channel).map((name) => [name, value])));
  const awsEnv = (extra: Record<string, string> = {}) => ({
    ...env,
    PROVIDER_NOTIFY_EMAIL: 'ses', SES_REGION: 'il-central-1', SES_FROM: 'Zuz <club@zuz.example>', SES_CONFIGURATION_SET: 'zuz-email',
    SES_TEMPLATES: mapOf('email', { en: { subject: 's', html: 'h' }, he: { subject: 's', html: 'h' } }),
    PROVIDER_NOTIFY_SMS: 'eum-sms', EUM_REGION: 'us-east-1', EUM_ORIGINATION_IDENTITY: 'pool-0123456789abcdef', EUM_CONFIGURATION_SET: 'zuz-sms',
    EUM_SMS_TEMPLATES: mapOf('sms', { en: 't', he: 't' }),
    ...extra,
  });
  const bootApp = async (e: Record<string, string>) => {
    let app: JobDeps['app'] | undefined;
    const worker = await main(e, { log: () => undefined, buildJobs: (deps) => ((app = deps.app), []) });
    return { app: app!, stop: () => worker.shutdown() };
  };
  const pending = (db: JobDeps['db'], provider: string, eventId: string, subscribeUrl: string) =>
    db.query(`insert into ops.inbound_event (provider, event_id, received_at, signature_ok, payload, market) values ($1, $2, now(), true, $3, 'IL')`, [provider, eventId, JSON.stringify({ kind: 'subscription', subscribeUrl })]);

  it('with the ARNs set the worker binds both providers: a pending subscription is replayed and confirmed through the worker app', async () => {
    const answers = [503, 200];
    const fetchSpy = vi.fn(async () => new Response('', { status: answers.shift() ?? 200 }));
    vi.stubGlobal('fetch', fetchSpy);
    const { app, stop } = await bootApp(awsEnv({ SES_EVENTS_TOPIC_ARN: SES_ARN, EUM_EVENTS_TOPIC_ARN: EUM_ARN }));
    try {
      const db = createPgDatabase(env['DATABASE_URL']!, { max: 1 });
      const url = `https://sns.il-central-1.amazonaws.com/?Action=ConfirmSubscription&TopicArn=${SES_ARN}&Token=t1`;
      await pending(db, 'ses-events', 'worker-sub-1', url);
      const first = await app.services.webhooks.replay({ provider: 'ses-events', now: new Date('2026-12-10T12:00:00Z') });
      expect(first).toEqual({ attempted: 1, succeeded: 0 }); // the GET answered 503: still pending, retried next cycle
      const second = await app.services.webhooks.replay({ provider: 'ses-events', now: new Date('2026-12-10T12:01:00Z') });
      expect(second).toEqual({ attempted: 1, succeeded: 1 });
      expect(fetchSpy.mock.calls.map((c) => (c as unknown as [string])[0])).toEqual([url, url]);
      await pending(db, 'eum-sms-events', 'worker-sub-2', `https://sns.il-central-1.amazonaws.com/?Action=ConfirmSubscription&TopicArn=${EUM_ARN}&Token=t2`);
      expect(await app.services.webhooks.replay({ provider: 'eum-sms-events', now: new Date('2026-12-10T12:02:00Z') })).toEqual({ attempted: 1, succeeded: 1 });
      await db.close();
    } finally {
      vi.unstubAllGlobals();
      await stop();
    }
  }, 60_000);

  it('with no ARN the worker binds neither: the replay finds no binding and attempts the pending event without processing it', async () => {
    const fetchSpy = vi.fn(async () => new Response('', { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);
    const { app, stop } = await bootApp(awsEnv());
    try {
      const db = createPgDatabase(env['DATABASE_URL']!, { max: 1 });
      await pending(db, 'ses-events', 'worker-sub-3', `https://sns.il-central-1.amazonaws.com/?Action=ConfirmSubscription&TopicArn=${SES_ARN}&Token=t3`);
      const r = await app.services.webhooks.replay({ provider: 'ses-events', now: new Date('2026-12-10T12:03:00Z') });
      expect(r.succeeded).toBe(0);
      expect(fetchSpy).not.toHaveBeenCalled();
      await db.close();
    } finally {
      vi.unstubAllGlobals();
      await stop();
    }
  }, 60_000);
});
