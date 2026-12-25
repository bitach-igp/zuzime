// T-1532: the deployment reaches the app explicitly. appEnv defaults to 'test' (never inferred from refuseFlagsOnSimulators),
// a production-only option with any other appEnv refuses to build, and both mains pass appEnv: config.APP_ENV.
// T-2182: preview, staging and prod take the personal-data keys from their caller.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Secret, uuidv7 } from '@zuz/domain';
import { SIM_OTP_CODE, SimPasskeyDevice } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App, type AppOptions } from './app.ts';
import { StaticFlags } from './billing/capabilities.ts';
import { FEE_FLAG } from './billing/fee-authorization.ts';
import { InMemoryIdentityRepository } from './auth/repository.ts';
import { generateSigningKey } from './auth/tokens.ts';
import { createPiiCipher } from './crypto/pii.ts';
import { dispatch } from './server.ts';
import { createTestDatabase, type TestDatabase } from './test-db.ts';

const NOW = new Date('2026-12-13T09:00:00Z');
const MESSAGE = 'refuseFlagsOnSimulators is production-only: appEnv must be prod';
let db: TestDatabase;
let opts: AppOptions;
let institution: string;
let hash = '';
let phones = 0;
const identity = new InMemoryIdentityRepository();
const build = (extra: Partial<AppOptions>): App => createApp({ ...opts, ...extra });
const PII_MESSAGE = 'createApp needs pii when appEnv is preview, staging or prod';
const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });

// Registers a member, enrols a child and posts a grant on the placeholder agreement through dispatch.
async function grant(app: App): Promise<{ status: number; code: string | undefined }> {
  const phone = `+97250177${String(1000 + ++phones)}`;
  const s = app.services;
  const started = await s.otp.start({ phone, locale: 'en' });
  const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const device = new SimPasskeyDevice();
  const deviceId = `web-${phone}`;
  const r1 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId, deviceName: 'Phone' });
  const r2 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId, deviceName: 'Phone', response: await device.register(r1.options!) });
  const access = r2.tokens!.accessToken;
  const principal = await s.tokens.verifyAccess(access);
  const su = await s.stepUp.start(principal);
  const stepUp = (await s.stepUp.complete(principal, await device.authenticate(su.options))).stepUpToken;
  const e = uuidv7(NOW);
  await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Kid', $3, 'active')`, [e, institution, principal.partyId]);
  const r = await dispatch(app, {
    method: 'POST',
    url: `/v1/per-diem/${e}/fee-authorization`,
    headers: { authorization: `Bearer ${access}`, 'idempotency-key': 'env-key-00000001', 'x-step-up': stepUp, 'x-forwarded-for': '203.0.113.7' },
    rawBody: JSON.stringify({ agreementVersion: 1, agreementHash: hash, locale: 'en' }),
    now: NOW,
  });
  return { status: r.status, code: (r.body as { code?: string }).code };
}
const rows = async () => Number((await db.query<{ n: string }>(`select count(*) as n from billing.fee_authorization`)).rows[0]!.n);

beforeAll(async () => {
  db = await createTestDatabase();
  opts = { db, registry: new SimulatorHost().registry, market: 'US', identity, signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, { [FEE_FLAG]: true }) } as AppOptions;
  institution = uuidv7(NOW);
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Test school', 'US')`, [institution]);
  hash = (await db.query<{ hash: string }>(`select hash from billing.fee_agreement_version where version = 1`)).rows[0]!.hash;
}, 120_000);
afterAll(async () => db.close());

describe('explicit appEnv (T-1532)', () => {
  it('AE1 no appEnv and no refuseFlagsOnSimulators: the app runs as test and accepts a grant on the placeholder', async () => {
    const app = build({});
    expect(app.appEnv).toBe('test');
    expect((await grant(app)).status).toBe(201);
  });

  it('AE2 refuseFlagsOnSimulators and no appEnv: createApp throws and builds nothing', () => {
    let app: App | undefined;
    expect(() => { app = build({ refuseFlagsOnSimulators: true }); }).toThrow(MESSAGE);
    expect(app).toBeUndefined();
  });

  it('AE3 refuseFlagsOnSimulators with staging, preview, development or test: each throws', () => {
    for (const appEnv of ['staging', 'preview', 'development', 'test'] as const) {
      expect(() => build({ refuseFlagsOnSimulators: true, appEnv }), appEnv).toThrow(MESSAGE);
    }
  });

  it('AE4 appEnv prod with refuseFlagsOnSimulators builds as prod: a grant on the placeholder is 404 FEATURE_OFF and writes nothing', async () => {
    const app = build({ refuseFlagsOnSimulators: true, appEnv: 'prod', pii });
    expect(app.appEnv).toBe('prod');
    const before = await rows();
    const r = await grant(app);
    expect([r.status, r.code]).toEqual([404, 'FEATURE_OFF']);
    expect(await rows()).toBe(before);
  });

  it('AE5 appEnv staging alone: the placeholder is accepted and the org IdP checks stay lenient', async () => {
    const app = build({ appEnv: 'staging', pii });
    expect(app.appEnv).toBe('staging');
    expect((await grant(app)).status).toBe(201);
    expect(() => build({ appEnv: 'staging', pii, orgIdp: { consoleUrl: 'http://localhost:5173/sso', callbackUrl: 'http://localhost:3000/v1/sso/callback' } })).not.toThrow();
  });

  it.each(['preview', 'staging', 'prod'] as const)('T-2182 %s builds with the personal-data keys of its caller and refuses without them', (appEnv) => {
    let app: App | undefined;
    expect(() => { app = build({ appEnv }); }).toThrow(PII_MESSAGE);
    expect(app).toBeUndefined();
    expect(build({ appEnv, pii }).services.pii).toBe(pii);
  });

  it('T-2182 development, test and an unset appEnv build with or without keys', () => {
    for (const appEnv of ['development', 'test', undefined] as const) {
      const extra = appEnv ? { appEnv } : {};
      expect(() => build(extra), String(appEnv)).not.toThrow();
      expect(build({ ...extra, pii }).services.pii, String(appEnv)).toBe(pii);
    }
  });

  it('AE6 both mains pass appEnv: config.APP_ENV and app.ts infers nothing from refuseFlagsOnSimulators', () => {
    const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');
    for (const p of ['./main.ts', '../../worker/src/main.ts']) {
      const src = read(p);
      const call = src.slice(src.indexOf('createApp('));
      expect(call, p).toContain('appEnv: config.APP_ENV');
    }
    expect(read('./app.ts')).not.toContain("refuseFlagsOnSimulators ? 'prod'");
  });
});
