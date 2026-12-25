// T-1692 (NEW-17; REQ-AUTH-001, TST-AUTH-001): the SMS one-time-code leg bound into the registry. The vendor client is a fake (no AWS call);
// the challenge store is Postgres on a real schema. The binding is `sandbox` only when BOTH legs are real, and the production guard reads it.
import { randomBytes } from 'node:crypto';
import { type EumSmsClientLike } from '@zuz/adapters';
import { Secret, createMetrics } from '@zuz/domain';
import { AUTH_OTP_TEMPLATE, CompositeAuthPort, type AuthPort } from '@zuz/ports';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertAuthNotSimulated } from './config.ts';
import { createRegistry, overridesFromConfig, systemClock, type RegistryOverrides } from './registry.ts';
import { createTestDatabase, type TestDatabase } from './test-db.ts';

const PHONE = '+972501234567';
const passkey = { provider: 'webauthn' as const, rpId: 'staging.zuzime.com', origins: ['https://staging.zuzime.com'] };
const templates = { [AUTH_OTP_TEMPLATE]: { en: 'Your Zuz code is {{code}}', he: 'הקוד שלך: {{code}}' } };

// T-1708: building a real-schema database (PGlite plus every migration) takes seconds, more on a slow runner, so the tests that build one
// in their own body carry this explicit timeout instead of vitest's 5 s test default. One constant so the value is the same everywhere in this file.
const PG_BUILD_TIMEOUT_MS = 60_000;

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
});
afterAll(async () => {
  await db.close();
});

function fakeEum(fail = false) {
  const bodies: string[] = [];
  const client: EumSmsClientLike = { sendTextMessage: async (i) => (fail ? Promise.reject(Object.assign(new Error(`down ${i.DestinationPhoneNumber}`), { name: 'ThrottlingException' })) : (bodies.push(i.MessageBody), { messageId: `eum-${bodies.length}` })) };
  return { bodies, client, code: () => /(\d{6})/.exec(bodies.at(-1)!)![1]! };
}

/** Overrides as `overridesFromConfig` builds them for PROVIDER_AUTH_OTP=eum-sms, with the vendor client swapped for the fake. */
function overridesFor(client: EumSmsClientLike, extra: Partial<RegistryOverrides> = {}, guards: { prefixes?: readonly string[]; daily?: number; hourly?: number } = {}, database: TestDatabase = db): RegistryOverrides {
  const config = {
    AUTH_OTP_ALLOWED_PREFIXES: guards.prefixes ?? ['+972', '+1'], AUTH_OTP_PHONE_DAILY_CAP: guards.daily ?? 10, AUTH_OTP_HOURLY_CEILING: guards.hourly ?? 200,
    PROVIDER_INSTITUTION_BANKING: 'sim' as const, PROVIDER_MODE_DEFAULT: 'sandbox', PROVIDER_NOTIFY_SMS: 'eum-sms' as const, EUM_REGION: 'us-east-1', EUM_ORIGINATION_IDENTITY: 'pool-0123456789abcdef', EUM_SMS_TEMPLATES: templates,
    PROVIDER_AUTH_OTP: 'eum-sms' as const, PII_DATA_KEY: new Secret(randomBytes(32).toString('base64')), PII_INDEX_KEY: new Secret(randomBytes(32).toString('base64')),
  };
  const o = overridesFromConfig(config, database);
  expect(o.authOtp).toBeDefined();
  return { ...o, notifySms: { ...o.notifySms!, client } as NonNullable<RegistryOverrides['notifySms']>, ...extra };
}

describe('the auth port with the SMS one-time-code leg (T-1692)', () => {
  it('with both legs real it is bound sandbox in both markets, the summary names eum-sms, and the production guard passes', () => {
    const { registry, providers } = createRegistry('sandbox', systemClock(), { ...overridesFor(fakeEum().client), authPasskey: passkey });
    for (const market of ['IL', 'US'] as const) {
      expect(registry.bindingFor('auth', market)).toMatchObject({ capability: 'auth', market, provider: 'eum-sms+webauthn', mode: 'sandbox' });
      expect(() => assertAuthNotSimulated((p) => registry.bindingFor(p, market)?.mode, market)).not.toThrow();
    }
    expect(providers).toMatchObject({ 'auth-otp': 'eum-sms', 'auth-passkey': 'webauthn', 'notify-sms': 'eum-sms' });
    expect(registry.resolve('auth', 'IL')).toBeInstanceOf(CompositeAuthPort);
  });

  it('with the passkey leg still simulated it stays sim and production still refuses it', () => {
    const { registry } = createRegistry('sandbox', systemClock(), overridesFor(fakeEum().client));
    expect(registry.bindingFor('auth', 'US')).toMatchObject({ provider: 'eum-sms+sim', mode: 'sim' });
    expect(() => assertAuthNotSimulated((p) => registry.bindingFor(p, 'US')?.mode, 'US')).toThrow(/port auth \(US\)/);
  });

  it('refuses at boot a real code leg with no End User Messaging SMS binding, naming the keys', () => {
    const { notifySms: _drop, ...rest } = overridesFor(fakeEum().client);
    expect(() => createRegistry('sandbox', systemClock(), { ...rest, authPasskey: passkey })).toThrow(/PROVIDER_AUTH_OTP=eum-sms needs PROVIDER_NOTIFY_SMS=eum-sms/);
  });

  it('sends the code through End User Messaging and verifies it end to end against the Postgres store, once', async () => {
    const eum = fakeEum();
    const { registry } = createRegistry('sandbox', systemClock(), { ...overridesFor(eum.client), authPasskey: passkey });
    const auth = registry.resolve<AuthPort>('auth', 'IL');
    const start = await auth.startOtp(PHONE, 'en');
    expect(eum.bodies).toHaveLength(1);
    expect(eum.bodies[0]).toBe(`Your Zuz code is ${eum.code()}`);
    expect(eum.code()).not.toBe('246810'); // not the simulator's fixed code
    expect((await auth.verifyOtp(start.otpId, eum.code() === '000000' ? '000001' : '000000')).verified).toBe(false);
    const ok = await auth.verifyOtp(start.otpId, eum.code());
    expect(ok.verified).toBe(true);
    await expect(auth.verifyOtp(start.otpId, eum.code())).rejects.toMatchObject({ code: 'OTP_UNKNOWN' });
  });

  it('the fixed simulator code is not accepted by the real leg', async () => {
    const eum = fakeEum();
    const { registry } = createRegistry('sandbox', systemClock(), { ...overridesFor(eum.client), authPasskey: passkey });
    const auth = registry.resolve<AuthPort>('auth', 'IL');
    const { otpId } = await auth.startOtp(PHONE);
    if (eum.code() !== '246810') expect((await auth.verifyOtp(otpId, '246810')).verified).toBe(false);
  });

  it('a failed send is PROVIDER_UNAVAILABLE and leaves no challenge that can be opened', async () => {
    const eum = fakeEum(true);
    const { registry } = createRegistry('sandbox', systemClock(), { ...overridesFor(eum.client), authPasskey: passkey });
    const before = (await db.query<{ n: number }>(`select count(*)::int as n from identity.otp_challenge where closed_at is null`)).rows[0]!.n;
    await expect(registry.resolve<AuthPort>('auth', 'IL').startOtp('+972501112233')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE', message: expect.not.stringContaining('972501112233') });
    expect((await db.query<{ n: number }>(`select count(*)::int as n from identity.otp_challenge where closed_at is null`)).rows[0]!.n).toBe(before);
  });

  it('the code hash is keyed: the store holds neither the code nor an unkeyed digest of it', async () => {
    const eum = fakeEum();
    const { registry } = createRegistry('sandbox', systemClock(), { ...overridesFor(eum.client), authPasskey: passkey });
    const { otpId } = await registry.resolve<AuthPort>('auth', 'IL').startOtp('+972501119999');
    const stored = (await db.query<{ code_hash: Uint8Array }>(`select code_hash from identity.otp_challenge where otp_id = $1`, [otpId])).rows[0]!.code_hash;
    const { createHash } = await import('node:crypto');
    const plain = [eum.code(), `${otpId}:${eum.code()}`, `${eum.code()}${otpId}`].map((v) => createHash('sha256').update(v).digest('hex'));
    expect(plain).not.toContain(Buffer.from(stored).toString('hex'));
    expect(Buffer.from(stored).toString('utf8')).not.toContain(eum.code());
  });

  it('the configured cost guards reach the leg: an unlisted country, the daily cap and the hourly ceiling each refuse without a vendor call', async () => {
    const eum = fakeEum();
    const own = await createTestDatabase(); // its own schema: the ceiling counts the leg's whole last hour
    const { registry } = createRegistry('sandbox', systemClock(), { ...overridesFor(eum.client, {}, { prefixes: ['+972'], daily: 2, hourly: 3 }, own), authPasskey: passkey });
    const auth = registry.resolve<AuthPort>('auth', 'IL');
    await expect(auth.startOtp('+14155550123')).rejects.toMatchObject({ code: 'OTP_DESTINATION_UNSUPPORTED' });
    expect(eum.bodies).toHaveLength(0);
    for (let i = 0; i < 2; i++) await auth.startOtp('+972501117777');
    await expect(auth.startOtp('+972501117777')).rejects.toMatchObject({ code: 'OTP_REFUSED' });
    await auth.startOtp('+972501117778'); // the third of the hour in this run
    await expect(auth.startOtp('+972501117779')).rejects.toMatchObject({ code: 'OTP_SATURATED' });
    expect(eum.bodies).toHaveLength(3);
    await own.close();
  }, PG_BUILD_TIMEOUT_MS);

  it('T-1700: a start the hourly ceiling refuses is counted once on auth.otp_ceiling_refused through the registry metrics, and nothing else is', async () => {
    const eum = fakeEum();
    const own = await createTestDatabase();
    const lines: string[] = [];
    const metrics = createMetrics({ write: (l) => lines.push(l) });
    const { registry } = createRegistry('sandbox', systemClock(), { ...overridesFor(eum.client, {}, { prefixes: ['+972'], daily: 5, hourly: 2 }, own), authPasskey: passkey }, metrics);
    const auth = registry.resolve<AuthPort>('auth', 'IL');
    const unlisted = '+14155550123';
    const admitted = '+972501118888';
    const refused = ['+972501119990', '+972501119991', '+972501119992'];
    await expect(auth.startOtp(unlisted)).rejects.toMatchObject({ code: 'OTP_DESTINATION_UNSUPPORTED' }); // a destination refusal
    for (let i = 0; i < 2; i++) await auth.startOtp(admitted);
    expect(lines.filter((l) => l.includes('auth.otp_ceiling_refused'))).toHaveLength(0);
    for (const phone of refused) await expect(auth.startOtp(phone)).rejects.toMatchObject({ code: 'OTP_SATURATED' });
    const emitted = lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l['auth.otp_ceiling_refused'] === 1);
    expect(emitted).toHaveLength(3);
    // Whole numbers, without the plus: the time in a line can hold a short run of the same digits.
    for (const phone of [unlisted, admitted, ...refused]) expect(JSON.stringify(emitted)).not.toContain(phone.slice(1));
    expect(eum.bodies).toHaveLength(2);
    await own.close();
  }, PG_BUILD_TIMEOUT_MS);

  it('the hash is 32 bytes, repeatable, and differs for another challenge id, another code, and another PII index key', () => {
    const hashOf = (o: RegistryOverrides) => o.authOtp!.hash;
    const a = hashOf(overridesFor(fakeEum().client));
    const b = hashOf(overridesFor(fakeEum().client)); // a different random PII index key
    expect(a('otp_1', '123456')).toHaveLength(32);
    expect(Buffer.from(a('otp_1', '123456')).equals(Buffer.from(a('otp_1', '123456')))).toBe(true);
    for (const other of [a('otp_2', '123456'), a('otp_1', '123457'), b('otp_1', '123456')]) expect(Buffer.from(other).equals(Buffer.from(a('otp_1', '123456')))).toBe(false);
  });

  it('no overrides, no real leg: the auth binding is exactly what it was', () => {
    const { registry, providers } = createRegistry('sandbox', systemClock(), { authPasskey: passkey });
    expect(registry.bindingFor('auth', 'IL')).toMatchObject({ provider: 'sim+webauthn', mode: 'sim' });
    expect('auth-otp' in providers).toBe(false);
  });
});

