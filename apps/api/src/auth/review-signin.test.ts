// T-1213 (d), TST-AUTH-001, TST-AUTH-002, TST-AUTH-006: the reviewer's path end to end through `dispatch`, on a PGlite schema, with the
// config that staging runs (`APP_ENV=staging`, the WebAuthn passkey leg for staging.zuzime.com, the simulated OTP leg). Phone OTP with the
// simulator's one code, a real WebAuthn registration by a software authenticator, sign-in, then step-up. No network.
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { Secret } from '@zuz/domain';
import { fixedClock, SIM_OTP_CODE, SimPasskeyDevice, type AdvanceableClock, type PasskeyAuthenticationOptions, type PasskeyRegistrationOptions } from '@zuz/ports';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
// The authenticator is a test helper that the package index does not export (T-1211); a relative import is the only way in from here.
import { SoftwareAuthenticator } from '../../../../packages/adapters/src/webauthn/software-authenticator.ts';
import { createApp, type App } from '../app.ts';
import { loadApiConfig } from '../config.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import { createRegistry, overridesFromConfig } from '../registry.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { PostgresIdentityRepository } from './pg-repository.ts';
import { generateSigningKey } from './tokens.ts';

const STAGING_RP = 'staging.zuzime.com';
const STAGING_ORIGIN = 'https://staging.zuzime.com';
const PHONE = '+972501234567';

const jwk = (): string => JSON.stringify({ ...generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' }) });
const stagingEnv = (): Record<string, string> => ({
  APP_ENV: 'staging',
  DATABASE_URL: 'postgres://club_app@db.internal:5432/club',
  PROVIDER_MODE_DEFAULT: 'sim',
  JWT_SIGNING_KEY: jwk(),
  JWT_SIGNING_KID: 'k-test',
  TOKEN_ISSUER: 'https://api.staging.zuzime.com',
  MARKET: 'IL',
  STAFF_JWKS: '{"keys":[{"kty":"EC","crv":"P-256","x":"x","y":"y","kid":"staff-1"}]}',
  PORT: '8080',
  PII_DATA_KEY: randomBytes(32).toString('base64'),
  PII_INDEX_KEY: randomBytes(32).toString('base64'),
  PROVIDER_AUTH_PASSKEY: 'webauthn',
  AUTH_RP_ID: STAGING_RP,
  AUTH_ORIGINS: STAGING_ORIGIN,
});

describe('the reviewer sign-in path on the composed auth port (T-1213)', () => {
  let db: TestDatabase;
  let clock: AdvanceableClock;
  let apps: { a: App; b: App };
  let bearer: string;

  const call = (app: App, url: string, body: unknown, headers: Record<string, string> = {}) => dispatch(app, { method: 'POST', url, headers, rawBody: JSON.stringify(body) });
  const asJson = <T>(r: { body?: unknown }): T => r.body as T;

  // Two instances of the API over one database, each with its own registry, so its own adapter and its own in-memory consumed set.
  async function instances() {
    clock = fixedClock() as AdvanceableClock;
    const env = stagingEnv();
    const config = loadApiConfig(env);
    const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
    const signingKey = await generateSigningKey();
    const make = (): App => {
      const { registry } = createRegistry(config.PROVIDER_MODE_DEFAULT, clock, overridesFromConfig(config, db));
      return createApp({ db, registry, market: 'IL', signingKey, issuer: 'https://api.staging.zuzime.com', clock: () => clock.now(), identity: new PostgresIdentityRepository(db, pii), pii });
    };
    return { a: make(), b: make() };
  }

  beforeAll(async () => {
    db = await createTestDatabase();
    apps = await instances();
  }, 60_000);
  afterAll(async () => db.close());

  async function otpSession(app: App): Promise<string> {
    const started = await call(app, '/v1/auth/otp', { phone: PHONE });
    expect(started.status).toBe(201);
    const verified = await call(app, '/v1/auth/otp/verify', { otpId: asJson<{ otpId: string }>(started).otpId, code: SIM_OTP_CODE });
    expect(verified.status).toBe(200);
    return asJson<{ otpSessionToken: string }>(verified).otpSessionToken;
  }

  const registerBody = { deviceId: 'review-phone', deviceName: 'Reviewer phone' };
  const device = new SoftwareAuthenticator(STAGING_ORIGIN);

  it('OTP with the simulator code, then a WebAuthn registration for staging.zuzime.com, issues tokens', async () => {
    const auth = { authorization: `Bearer ${await otpSession(apps.a)}` };
    const first = await call(apps.a, '/v1/auth/passkeys/register', registerBody, auth);
    expect(first.status).toBe(200);
    const { options } = asJson<{ options: PasskeyRegistrationOptions }>(first);
    expect(options.rp.id).toBe(STAGING_RP); // the real adapter built these options, not the simulator (whose rpId is zuz.example)
    const done = await call(apps.a, '/v1/auth/passkeys/register', { ...registerBody, response: await device.register(options) }, auth);
    expect(done.status).toBe(200);
    const { credentialId, tokens } = asJson<{ credentialId: string; tokens: { accessToken: string } }>(done);
    expect(credentialId).toBe(device.credentialId);
    bearer = tokens.accessToken;
    expect(bearer.split('.')).toHaveLength(3);
  });

  it('a later passkey sign-in with the same credential issues tokens, on either instance', async () => {
    for (const app of [apps.a, apps.b]) {
      const o = await call(app, '/v1/auth/passkeys/authenticate', { deviceId: 'review-phone' });
      expect(o.status).toBe(200);
      const { options } = asJson<{ options: PasskeyAuthenticationOptions }>(o);
      expect(options.rpId).toBe(STAGING_RP);
      const r = await call(app, '/v1/auth/passkeys/authenticate', { deviceId: 'review-phone', response: await device.authenticate(options) });
      expect(r.status).toBe(200);
      expect(asJson<{ tokens: { accessToken: string } }>(r).tokens.accessToken.split('.')).toHaveLength(3);
    }
  });

  it('a step-up then succeeds with the same credential and returns a step-up token', async () => {
    const auth = { authorization: `Bearer ${bearer}` };
    const o = await call(apps.a, '/v1/auth/step-up', {}, auth);
    expect(o.status).toBe(200);
    const { options } = asJson<{ options: PasskeyAuthenticationOptions }>(o);
    const r = await call(apps.a, '/v1/auth/step-up', { response: await device.authenticate(options) }, auth);
    expect(r.status).toBe(200);
    expect(asJson<{ stepUpToken: string }>(r).stepUpToken).toMatch(/^su_/);
  });

  it('a registration made for zuzime.com, or by the simulator device, is refused 401 and stores nothing', async () => {
    const auth = { authorization: `Bearer ${await otpSession(apps.a)}` };
    const before = (await db.query<{ n: string }>(`select count(*)::text as n from identity.passkey`)).rows[0]!.n;
    const attempts: [string, (o: PasskeyRegistrationOptions) => Promise<unknown>][] = [
      ['prod rpId and origin', (o) => new SoftwareAuthenticator('https://zuzime.com').register(o, { rpId: 'zuzime.com' })],
      ['prod rpId, staging origin', (o) => new SoftwareAuthenticator(STAGING_ORIGIN).register(o, { rpId: 'zuzime.com' })],
      ['prod origin, staging rpId', (o) => new SoftwareAuthenticator('https://zuzime.com').register(o)],
      ['the simulator device', (o) => new SimPasskeyDevice().register(o)],
    ];
    for (const [name, make] of attempts) {
      const o = asJson<{ options: PasskeyRegistrationOptions }>(await call(apps.a, '/v1/auth/passkeys/register', registerBody, auth)).options;
      const r = await call(apps.a, '/v1/auth/passkeys/register', { ...registerBody, response: await make(o) }, auth);
      expect(r.status, name).toBe(401);
      expect(asJson<{ code: string }>(r).code, name).toBe('UNAUTHENTICATED');
    }
    expect((await db.query<{ n: string }>(`select count(*)::text as n from identity.passkey`)).rows[0]!.n).toBe(before);
  });

  it('a registration response replayed, on the instance that never saw it, is refused: the ceremony table is what consumes it', async () => {
    // A signed-in member adds a second device. The ceremony starts on A and completes on B; B's adapter has the challenge in its own memory,
    // A's does not, so a replay on A is refused by the ceremony table alone (`takeCeremony`, one UPDATE ... WHERE consumed_at IS NULL).
    const signedIn = { authorization: `Bearer ${bearer}` };
    // T-1740: adding a device carries a step-up of this session.
    const { options: assertion } = asJson<{ options: PasskeyAuthenticationOptions }>(await call(apps.a, '/v1/auth/step-up', {}, signedIn));
    const { stepUpToken } = asJson<{ stepUpToken: string }>(await call(apps.a, '/v1/auth/step-up', { response: await device.authenticate(assertion) }, signedIn));
    const auth = { ...signedIn, 'x-step-up': stepUpToken };
    const second = new SoftwareAuthenticator(STAGING_ORIGIN);
    const body = { deviceId: 'review-tablet', deviceName: 'Tablet' };
    const { options } = asJson<{ options: PasskeyRegistrationOptions }>(await call(apps.a, '/v1/auth/passkeys/register', body, auth));
    const response = await second.register(options);
    const done = await call(apps.b, '/v1/auth/passkeys/register', { ...body, response }, auth);
    expect(done.status).toBe(200);
    for (const app of [apps.a, apps.b]) {
      const again = await call(app, '/v1/auth/passkeys/register', { ...body, response }, auth);
      expect(again.status).toBe(401);
      expect(asJson<{ code: string }>(again).code).toBe('UNAUTHENTICATED');
    }
    const n = (await db.query<{ n: string }>(`select count(*)::text as n from identity.passkey where credential_id = $1`, [second.credentialId])).rows[0]!.n;
    expect(n).toBe('1');
  });
});
