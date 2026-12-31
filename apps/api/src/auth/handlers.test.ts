// End-to-end over the HTTP handlers: TST-AUTH-001 sign-up, TST-AUTH-002 sign-in, TST-AUTH-007
// refresh, TST-AUTH-006 step-up, TST-AUTH-003 recovery, all through the operationId handlers.
import { randomBytes, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Secret, createLogger } from '@zuz/domain';
import { SimulatorHost } from '@zuz/simulators';
import { AuthError, AuthSimulator, NotifySimulator, SIM_OTP_CODE, SimPasskeyDevice, fixedClock, type AdvanceableClock, type PasskeyRegistrationOptions, type PasskeyAuthenticationOptions } from '@zuz/ports';
import { createApp, type App } from '../app.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import { type HttpRequest, type HttpResponse } from '../http.ts';
import { createServer, dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { makeRequest } from '../test-http.ts';
import { authHandlers, bearerMiddleware, SIGN_OUTS_PER_MINUTE } from './handlers.ts';
import { InMemoryIdentityRepository } from './repository.ts';
import { OtpService } from './otp.ts';
import { PasskeyService } from './passkeys.ts';
import { RecoveryService } from './recovery.ts';
import { PostgresIdentityRepository } from './pg-repository.ts';
import { CeremonyRateLimiter } from './rate-limit.ts';
import { StepUpService } from './step-up.ts';
import { TokenService, generateSigningKey } from './tokens.ts';

async function app(shape: (port: AuthSimulator) => void = () => undefined) {
  const clock = fixedClock() as AdvanceableClock;
  const repo = new InMemoryIdentityRepository();
  const port = new AuthSimulator(clock);
  shape(port);
  const otp = new OtpService(port, repo, clock);
  const tokens = new TokenService(repo, await generateSigningKey(), { issuer: 'https://api.zuz.example', audience: 'https://api.zuz.example', clock });
  const passkeys = new PasskeyService(port, repo, tokens, clock, otp);
  const stepUp = new StepUpService(port, repo, clock);
  const recovery = new RecoveryService(repo, otp, passkeys, tokens, new NotifySimulator(), clock);
  const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
  const ceremonyRate = new CeremonyRateLimiter({ repo, index: (v, c) => pii.index(v, c), limitPerMinute: 30 });
  const handlers = authHandlers({ otp, passkeys, recovery, tokens, stepUp, ceremonyRate });
  const auth = bearerMiddleware(tokens);
  const call = async (op: string, body: unknown, headers: Record<string, string> = {}) => {
    const req: HttpRequest = await auth(makeRequest({ method: 'POST', path: `/${op}`, body, headers, now: clock.now() })).catch((e) => {
      throw e;
    });
    return handlers[op]!(req);
  };
  return { clock, call, stepUp };
}

describe('auth handlers', () => {
  it('sign-up: startOtp → verifyOtp → registerPasskey (options, then response) → tokens', async () => {
    const { call } = await app();
    const start = await call('startOtp', { phone: '+972501234567' });
    expect(start.status).toBe(201);
    const { otpId } = start.body as { otpId: string };
    const verify = await call('verifyOtp', { otpId, code: SIM_OTP_CODE });
    const { otpSessionToken } = verify.body as { otpSessionToken: string };
    const device = new SimPasskeyDevice();
    const step1 = await call('registerPasskey', { deviceId: 'iphone-1', deviceName: 'Noa' }, { authorization: `Bearer ${otpSessionToken}` });
    const options = (step1.body as { options: PasskeyRegistrationOptions }).options;
    const step2 = await call('registerPasskey', { deviceId: 'iphone-1', deviceName: 'Noa', response: await device.register(options) }, { authorization: `Bearer ${otpSessionToken}` });
    expect(step2.status).toBe(200);
    expect((step2.body as { tokens: { accessToken: string } }).tokens.accessToken).toBeTruthy();
  });

  it('sign-in, refresh with rotation, and a money call blocked until step-up', async () => {
    const { call, clock, stepUp } = await app();
    const { otpId } = (await call('startOtp', { phone: '+972501234567' })).body as { otpId: string };
    const { otpSessionToken } = (await call('verifyOtp', { otpId, code: SIM_OTP_CODE })).body as { otpSessionToken: string };
    const device = new SimPasskeyDevice();
    const o = (await call('registerPasskey', { deviceId: 'd1' }, { authorization: `Bearer ${otpSessionToken}` })).body as { options: PasskeyRegistrationOptions };
    await call('registerPasskey', { deviceId: 'd1', response: await device.register(o.options) }, { authorization: `Bearer ${otpSessionToken}` });

    const a1 = (await call('authenticatePasskey', { deviceId: 'd1' })).body as { options: PasskeyAuthenticationOptions; recovery: { path: string } };
    expect(a1.recovery.path).toBe('/auth/otp');
    const a2 = (await call('authenticatePasskey', { deviceId: 'd1', response: await device.authenticate(a1.options) })).body as { tokens: { accessToken: string; refreshToken: string } };

    const r = await call('refreshToken', { deviceId: 'd1' }, { authorization: `Bearer ${a2.tokens.refreshToken}` });
    expect(r.status).toBe(200);

    // Step-up over the handlers with the rotated access token, then the guard accepts the header.
    const fresh = (r.body as { accessToken: string }).accessToken;
    const s1 = await call('stepUp', {}, { authorization: `Bearer ${fresh}` });
    const s2 = await call('stepUp', { response: await device.authenticate((s1.body as { options: PasskeyAuthenticationOptions }).options) }, { authorization: `Bearer ${fresh}` });
    const { stepUpToken } = s2.body as { stepUpToken: string };
    expect(stepUpToken).toMatch(/^su_/);
    clock.advance(1000);
    expect(await stepUp.isFresh({ partyId: 'x', roles: [], sessionId: 'nope', deviceId: 'd1' }, stepUpToken, clock.now())).toBe(false);

    // Replaying the already-rotated refresh token ends the whole device family (REQ-AUTH-007).
    const replay = await call('refreshToken', { deviceId: 'd1' }, { authorization: `Bearer ${a2.tokens.refreshToken}` });
    expect(replay.status).toBe(401);
    expect(replay.body).toMatchObject({ code: 'UNAUTHENTICATED' });
    await expect(call('stepUp', {}, { authorization: `Bearer ${fresh}` })).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  });

  it('an unauthenticated step-up call is 401 and a bad bearer is 401 problem+json', async () => {
    const { call } = await app();
    const res = await call('stepUp', {});
    expect(res.status).toBe(401);
    expect(res.headers?.['content-type']).toBe('application/problem+json');
    await expect(call('stepUp', {}, { authorization: 'Bearer eyJ.not.ajwt' })).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    expect((await call('stepUp', {}, { authorization: 'Bearer otps_opaque' })).status).toBe(401);
  });

  it('T-0120: register, sign-in and refresh refuse a missing or empty deviceId instead of keying on undefined', async () => {
    const { call } = await app();
    const { otpId } = (await call('startOtp', { phone: '+972501234567' })).body as { otpId: string };
    const { otpSessionToken } = (await call('verifyOtp', { otpId, code: SIM_OTP_CODE })).body as { otpSessionToken: string };
    const bearer = { authorization: `Bearer ${otpSessionToken}` };
    const refused = async (res: Promise<HttpResponse>) => expect(await res).toMatchObject({ status: 422, body: { code: 'VALIDATION_FAILED' } });
    for (const body of [{}, { deviceId: '' }, { deviceId: 'x'.repeat(129) }, { deviceId: 7 }]) {
      await refused(call('registerPasskey', body, bearer));
      await refused(call('authenticatePasskey', body));
    }
    await refused(call('refreshToken', {}, { authorization: 'Bearer rt_whatever' }));
  });

  it('T-0120: two devices signing in at once each keep their own challenge', async () => {
    const { call } = await app();
    const enrol = async (phone: string, deviceId: string) => {
      const { otpId } = (await call('startOtp', { phone })).body as { otpId: string };
      const { otpSessionToken } = (await call('verifyOtp', { otpId, code: SIM_OTP_CODE })).body as { otpSessionToken: string };
      const device = new SimPasskeyDevice();
      const o = (await call('registerPasskey', { deviceId }, { authorization: `Bearer ${otpSessionToken}` })).body as { options: PasskeyRegistrationOptions };
      await call('registerPasskey', { deviceId, response: await device.register(o.options) }, { authorization: `Bearer ${otpSessionToken}` });
      return device;
    };
    const noa = await enrol('+972501234567', 'noa-phone');
    const dana = await enrol('+15555550101', 'dana-phone');
    const noaStart = (await call('authenticatePasskey', { deviceId: 'noa-phone' })).body as { options: PasskeyAuthenticationOptions };
    const danaStart = (await call('authenticatePasskey', { deviceId: 'dana-phone' })).body as { options: PasskeyAuthenticationOptions };
    const noaDone = await call('authenticatePasskey', { deviceId: 'noa-phone', response: await noa.authenticate(noaStart.options) });
    const danaDone = await call('authenticatePasskey', { deviceId: 'dana-phone', response: await dana.authenticate(danaStart.options) });
    expect([noaDone.status, danaDone.status]).toEqual([200, 200]);
  });
});

// T-1229 (TST-AUTH-001, TST-AUTH-002, TST-AUTH-006): the per-address limit through the whole app, on PGlite.
describe('startOtp destination answers (T-1700)', () => {
  const problem = async (call: Awaited<ReturnType<typeof app>>['call'], phone: string) => {
    const r = await call('startOtp', { phone });
    return { status: r.status, body: r.body as Record<string, unknown> };
  };

  it('a number of an unlisted country answers 422 VALIDATION_FAILED with field phone and reason phone_unsupported, and the body names no prefix, list or number', async () => {
    const { call } = await app((p) => {
      p.startOtp = async () => Promise.reject(new AuthError('OTP_DESTINATION_UNSUPPORTED', 'The phone number is not supported'));
    });
    const { status, body } = await problem(call, '+447911123456');
    expect(status).toBe(422);
    expect(body).toMatchObject({ status: 422, code: 'VALIDATION_FAILED', detail: 'Phone number not supported', field: 'phone', reason: 'phone_unsupported' });
    for (const leak of ['+44', '447911', '+972', 'prefix', 'allow']) expect(JSON.stringify(body)).not.toContain(leak);
  });

  it('a malformed number keeps the generic 422 VALIDATION_FAILED: no reason, no field', async () => {
    const { call } = await app();
    const { status, body } = await problem(call, '0501234567');
    expect(status).toBe(422);
    expect(body).toMatchObject({ status: 422, code: 'VALIDATION_FAILED', detail: 'Phone must be E.164' });
    expect(Object.keys(body)).not.toContain('reason');
    expect(Object.keys(body)).not.toContain('field');
  });
});

describe('startOtp per-address limit (T-1692)', () => {
  const START_LIMIT = 10;
  const phone = (i: number) => `+97250${String(1000000 + i)}`;
  const from = (ip: string) => ({ 'x-forwarded-for': ip });

  it('refuses the start past ten a minute from one address with RATE_LIMITED and a retry time, before any code is issued', async () => {
    const { call } = await app();
    for (let i = 0; i < START_LIMIT; i++) expect((await call('startOtp', { phone: phone(i) }, from('203.0.113.50'))).status).toBe(201);
    const refused = await call('startOtp', { phone: phone(99) }, from('203.0.113.50'));
    expect(refused.status).toBe(429);
    expect(refused.body).toMatchObject({ code: 'RATE_LIMITED', retryAfterSeconds: expect.any(Number) });
  });

  it('counts per address: another address, and a request with no public address, are untouched', async () => {
    const { call } = await app();
    for (let i = 0; i < START_LIMIT + 1; i++) await call('startOtp', { phone: phone(i) }, from('203.0.113.51'));
    expect((await call('startOtp', { phone: phone(50) }, from('203.0.113.52'))).status).toBe(201);
    for (let i = 0; i < START_LIMIT + 2; i++) expect((await call('startOtp', { phone: phone(60 + i) })).status).toBe(201);
  });

  it('an IPv6 client counts as its /64: rotating through the addresses of one network does not reset the count, another /64 is untouched', async () => {
    const { call } = await app();
    for (let i = 0; i < START_LIMIT; i++) expect((await call('startOtp', { phone: phone(i) }, from(`2001:db8:aa:bb::${(i + 1).toString(16)}`))).status).toBe(201);
    expect((await call('startOtp', { phone: phone(40) }, from('2001:db8:aa:bb:ffff:1234:5678:9abc'))).status).toBe(429);
    expect((await call('startOtp', { phone: phone(41) }, from('2001:db8:aa:cc::1'))).status).toBe(201);
    expect((await call('startOtp', { phone: phone(42) }, from('203.0.113.77'))).status).toBe(201);
  });

  it('the count is its own bucket: an address over the start limit can still sign in with a passkey, and the window reopens a minute later', async () => {
    const { call, clock } = await app();
    for (let i = 0; i < START_LIMIT + 1; i++) await call('startOtp', { phone: phone(i) }, from('203.0.113.53'));
    // 25 ceremony calls on top of the starts: inside the ceremony limit of 30 on their own, over it if the two shared one count.
    for (let i = 0; i < 25; i++) expect((await call('authenticatePasskey', { deviceId: 'd-none' }, from('203.0.113.53'))).status).toBe(200);
    clock.advance(61_000);
    expect((await call('startOtp', { phone: phone(77) }, from('203.0.113.53'))).status).toBe(201);
  });
});

describe('passkey ceremony rate limit (T-1229)', () => {
  const NOW = new Date('2026-12-07T10:00:10.000Z');
  const ISSUER = 'https://api.zuz.example';
  const ABUSER = '203.0.113.7';
  const MEMBER = '198.51.100.20';
  const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
  let db: TestDatabase;
  const host = new SimulatorHost();
  const authPort = host.registry.resolve<AuthSimulator>('auth', 'IL');
  const authSpy = vi.spyOn(authPort, 'authenticationOptions');
  const registerSpy = vi.spyOn(authPort, 'registrationOptions');
  /** Every test counts in a minute of its own, so the shared database never carries a count from one test to the next. */
  let minute = 0;
  const nextMinute = (): Date => new Date(NOW.getTime() + ++minute * 60_000);
  let phoneSeq = 0;
  const phone = (): string => `+97250126${String(1000 + ++phoneSeq)}`;

  beforeAll(async () => {
    db = await createTestDatabase();
  }, 60_000);
  afterAll(async () => db.close());

  const build = async (limit = 5): Promise<App> =>
    createApp({ db, registry: host.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: ISSUER, clock: () => NOW, pii, identity: new PostgresIdentityRepository(db, pii), authCeremonyRatePerMinute: limit });

  const post = (app: App, path: string, body: unknown, o: { ip?: string; bearer?: string; now: Date }) =>
    dispatch(app, { method: 'POST', url: path, headers: { 'content-type': 'application/json', ...(o.ip ? { 'x-forwarded-for': o.ip } : {}), ...(o.bearer ? { authorization: `Bearer ${o.bearer}` } : {}) }, rawBody: JSON.stringify(body), now: o.now });

  /** An otp-session token for a new phone, taken through the services (which are not rate limited). */
  async function otpSession(app: App): Promise<string> {
    const started = await app.services.otp.start({ phone: phone(), locale: 'en' });
    return (await app.services.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' })).otpSessionToken!;
  }

  /** A member with a passkey and a session, enrolled through the services. */
  async function enrol(app: App, deviceId: string) {
    const token = await otpSession(app);
    const device = new SimPasskeyDevice();
    const r1 = await app.services.passkeys.register({ otpSessionToken: token, deviceId, deviceName: 'Phone' });
    const r2 = await app.services.passkeys.register({ otpSessionToken: token, deviceId, deviceName: 'Phone', response: await device.register(r1.options!) });
    return { device, access: r2.tokens!.accessToken };
  }

  /** `n` public option calls from one address in one window. */
  async function exhaust(app: App, ip: string, now: Date, n: number): Promise<void> {
    for (let i = 0; i < n; i++) expect((await post(app, '/auth/passkeys/authenticate', { deviceId: `filler-${minute}-${i}` }, { ip, now })).status).toBe(200);
  }

  const ceremonyRows = async (): Promise<number> => Number((await db.query<{ n: string }>('select count(*) as n from identity.passkey_ceremony')).rows[0]!.n);
  const liveCeremonies = async (): Promise<number> => Number((await db.query<{ n: string }>('select count(*) as n from identity.passkey_ceremony where consumed_at is null')).rows[0]!.n);

  const refused = (res: HttpResponse, retryAfterSeconds?: number) => {
    expect(res.status).toBe(429);
    expect(res.headers?.['content-type']).toBe('application/problem+json');
    expect(res.body).toMatchObject({ code: 'RATE_LIMITED', ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}) });
  };

  it('authenticatePasskey with no response is refused past the limit, before the port and before any ceremony is written', async () => {
    const app = await build();
    const now = nextMinute();
    await exhaust(app, ABUSER, now, 5);
    const [rows, calls] = [await ceremonyRows(), authSpy.mock.calls.length];
    refused(await post(app, '/auth/passkeys/authenticate', { deviceId: 'victim-device' }, { ip: ABUSER, now }), 50);
    expect(authSpy.mock.calls.length).toBe(calls);
    expect(await ceremonyRows()).toBe(rows);
  });

  it('registerPasskey is refused past the limit, before the port and before any ceremony is written', async () => {
    const app = await build();
    const now = nextMinute();
    const token = await otpSession(app);
    await exhaust(app, ABUSER, now, 5);
    const [rows, calls] = [await ceremonyRows(), registerSpy.mock.calls.length];
    refused(await post(app, '/auth/passkeys/register', { deviceId: 'new-device' }, { ip: ABUSER, bearer: token, now }));
    expect(registerSpy.mock.calls.length).toBe(calls);
    expect(await ceremonyRows()).toBe(rows);
  });

  it('stepUp (signed in) is refused past the limit, before the port and before any ceremony is written', async () => {
    const app = await build();
    const now = nextMinute();
    const { access } = await enrol(app, 'stepup-device');
    await exhaust(app, ABUSER, now, 5);
    const [rows, calls] = [await ceremonyRows(), authSpy.mock.calls.length];
    refused(await post(app, '/auth/step-up', {}, { ip: ABUSER, bearer: access, now }));
    expect(authSpy.mock.calls.length).toBe(calls);
    expect(await ceremonyRows()).toBe(rows);
  });

  it('a call that carries a response counts and is refused before takeCeremony, so the pending ceremony survives', async () => {
    const app = await build();
    const now = nextMinute();
    const { device } = await enrol(app, 'verify-device');
    const options = (await post(app, '/auth/passkeys/authenticate', { deviceId: 'verify-device' }, { ip: ABUSER, now })).body as { options: PasskeyAuthenticationOptions };
    await exhaust(app, ABUSER, now, 4);
    const response = await device.authenticate(options.options);
    const live = await liveCeremonies();
    refused(await post(app, '/auth/passkeys/authenticate', { deviceId: 'verify-device', response }, { ip: ABUSER, now }));
    expect(await liveCeremonies()).toBe(live);
    // The next minute the same response completes the same, still pending, ceremony.
    const done = await post(app, '/auth/passkeys/authenticate', { deviceId: 'verify-device', response }, { ip: ABUSER, now: nextMinute() });
    expect(done.status).toBe(200);
    expect((done.body as { tokens: { accessToken: string } }).tokens.accessToken).toBeTruthy();
  });

  it('LOCK-OUT: while one address is over the limit, a member on another address registers, signs in and steps up untouched', async () => {
    const app = await build(10);
    const now = nextMinute();
    await exhaust(app, ABUSER, now, 10);
    refused(await post(app, '/auth/passkeys/authenticate', { deviceId: 'nobody' }, { ip: ABUSER, now }));

    const token = await otpSession(app);
    const device = new SimPasskeyDevice();
    const r1 = await post(app, '/auth/passkeys/register', { deviceId: 'noa-phone' }, { ip: MEMBER, bearer: token, now });
    expect(r1.status).toBe(200);
    const r2 = await post(app, '/auth/passkeys/register', { deviceId: 'noa-phone', response: await device.register((r1.body as { options: PasskeyRegistrationOptions }).options) }, { ip: MEMBER, bearer: token, now });
    expect(r2.status).toBe(200);
    const a1 = await post(app, '/auth/passkeys/authenticate', { deviceId: 'noa-phone' }, { ip: MEMBER, now });
    const a2 = await post(app, '/auth/passkeys/authenticate', { deviceId: 'noa-phone', response: await device.authenticate((a1.body as { options: PasskeyAuthenticationOptions }).options) }, { ip: MEMBER, now });
    expect(a2.status).toBe(200);
    const access = (a2.body as { tokens: { accessToken: string } }).tokens.accessToken;
    const s1 = await post(app, '/auth/step-up', {}, { ip: MEMBER, bearer: access, now });
    const s2 = await post(app, '/auth/step-up', { response: await device.authenticate((s1.body as { options: PasskeyAuthenticationOptions }).options) }, { ip: MEMBER, bearer: access, now });
    expect(s2.status).toBe(200);
    expect((s2.body as { stepUpToken: string }).stepUpToken).toMatch(/^su_/);
  });

  it('ACROSS INSTANCES: two apps over one database share the count; the call after the limit is refused on whichever receives it', async () => {
    const [a, b] = [await build(), await build()];
    const now = nextMinute();
    for (let i = 0; i < 5; i++) expect((await post(i % 2 ? b : a, '/auth/passkeys/authenticate', { deviceId: `x-${i}` }, { ip: ABUSER, now })).status).toBe(200);
    refused(await post(a, '/auth/passkeys/authenticate', { deviceId: 'x-a' }, { ip: ABUSER, now }));
    refused(await post(b, '/auth/passkeys/authenticate', { deviceId: 'x-b' }, { ip: ABUSER, now }));
  });

  it('an in-network request (no public address) is never counted', async () => {
    const app = await build();
    const now = nextMinute();
    for (let i = 0; i < 12; i++) expect((await post(app, '/auth/passkeys/authenticate', { deviceId: `in-net-${i}` }, { now })).status).toBe(200);
    for (let i = 0; i < 12; i++) expect((await post(app, '/auth/passkeys/authenticate', { deviceId: `in-net-${i}` }, { ip: '10.1.2.3', now })).status).toBe(200);
  });

  describe('no address in output', () => {
    const logged: string[] = [];
    let server: ReturnType<typeof createServer>;
    let base: string;
    let app: App;
    beforeAll(async () => {
      app = await build();
      server = createServer(app, { log: createLogger({ service: 'api', market: 'IL', write: (l) => logged.push(l) }) });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    afterAll(async () => {
      await new Promise((resolve) => server.close(resolve));
    });

    it('the 429 body, every log line and the table are free of the address; the table holds only the HMAC', async () => {
      // The server stamps requests with the app clock (createServer passes no `now`, so dispatch uses the fixed NOW, 10:00:10):
      // this test's window is 10:00, its own, and no wall-clock minute can split it. (A 7 s wait for the minute used to sit here;
      // it outlasted the 5 s test timeout whenever the run started at second 54 or later.)
      const statuses: number[] = [];
      let last: { detail: string } | undefined;
      for (let i = 0; i < 7; i++) {
        const res = await fetch(`${base}/v1/auth/passkeys/authenticate`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': ABUSER }, body: JSON.stringify({ deviceId: `log-${i}` }) });
        statuses.push(res.status);
        if (res.status === 429) {
          expect(res.headers.get('content-type')).toBe('application/problem+json');
          last = (await res.json()) as { detail: string };
        }
      }
      expect(statuses).toEqual([200, 200, 200, 200, 200, 429, 429]);
      expect(last?.detail).toBe('Too many sign-in attempts from this network; try again in a minute');
      expect(last).toMatchObject({ retryAfterSeconds: 50 });
      expect(JSON.stringify(last)).not.toContain(ABUSER);
      expect(logged.length).toBeGreaterThan(0);
      expect(logged.join('\n')).not.toContain(ABUSER);
      const rows = (await db.query<{ address_index: Uint8Array }>('select address_index from identity.auth_rate_bucket')).rows;
      expect(rows.length).toBeGreaterThan(0);
      for (const r of rows) expect(Buffer.from(r.address_index)).toHaveLength(32);
      const mine = Buffer.from(pii.index(ABUSER, 'identity.auth_rate_bucket.address'));
      expect(rows.some((r) => Buffer.from(r.address_index).equals(mine))).toBe(true);
      const columns = (await db.query<{ column_name: string }>(`select column_name from information_schema.columns where table_schema = 'identity' and table_name = 'auth_rate_bucket' order by 1`)).rows.map((r) => r.column_name);
      expect(columns).toEqual(['address_index', 'hits', 'window_start']);
    });
  });
});

describe('adding a passkey to a signed-in account carries a step-up (T-1740, REQ-AUTH-006, REQ-AUTH-002)', () => {
  const NOW = new Date('2026-12-07T10:00:10.000Z');
  const PATH = '/auth/passkeys/register';
  const DEVICE = 'second-device';
  const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
  let db: TestDatabase;
  let app: App;
  let now = NOW;
  let phoneSeq = 0;

  beforeAll(async () => {
    db = await createTestDatabase();
    app = createApp({ db, registry: new SimulatorHost().registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => now, pii, identity: new PostgresIdentityRepository(db, pii) });
  }, 60_000);
  afterAll(async () => db.close());

  const post = (path: string, body: unknown, bearer?: string, headers: Record<string, string> = {}) =>
    dispatch(app, { method: 'POST', url: path, headers: { 'content-type': 'application/json', ...(bearer !== undefined ? { authorization: `Bearer ${bearer}` } : {}), ...headers }, rawBody: JSON.stringify(body), now });
  const optionsOf = (r: HttpResponse) => (r.body as { options: PasskeyRegistrationOptions }).options;
  const tokensOf = (r: HttpResponse) => (r.body as { tokens: { accessToken: string } }).tokens.accessToken;

  async function otpSession(purpose: 'register' | 'recovery', phone: string): Promise<string> {
    const { otpId } = (await post('/auth/otp', { phone })).body as { otpId: string };
    return ((await post('/auth/otp/verify', { otpId, code: SIM_OTP_CODE, purpose })).body as { otpSessionToken: string }).otpSessionToken;
  }

  /** A new member signed up over the public route, with no step-up header. */
  async function signUp() {
    const phone = `+97250174${String(1000 + ++phoneSeq)}`;
    const session = await otpSession('register', phone);
    const device = new SimPasskeyDevice();
    const r1 = await post(PATH, { deviceId: 'first-device' }, session);
    const r2 = await post(PATH, { deviceId: 'first-device', response: await device.register(optionsOf(r1)) }, session);
    expect([r1.status, r2.status]).toEqual([200, 200]);
    const access = tokensOf(r2);
    const { partyId } = await app.services.tokens.verifyAccess(access);
    return { phone, device, access, partyId };
  }

  async function stepUp(access: string, device: SimPasskeyDevice): Promise<string> {
    const s1 = await post('/auth/step-up', {}, access);
    const s2 = await post('/auth/step-up', { response: await device.authenticate((s1.body as { options: PasskeyAuthenticationOptions }).options) }, access);
    expect(s2.status).toBe(200);
    return (s2.body as { stepUpToken: string }).stepUpToken;
  }

  const count = async (sql: string): Promise<number> => Number((await db.query<{ n: string }>(sql)).rows[0]!.n);
  const written = async () => ({
    ceremonies: await count('select count(*) as n from identity.passkey_ceremony'),
    live: await count('select count(*) as n from identity.passkey_ceremony where consumed_at is null'),
    passkeys: await count('select count(*) as n from identity.passkey'),
    devices: await count('select count(*) as n from identity.device'),
    events: await count('select count(*) as n from ops.auth_event'),
  });
  const added = (partyId: string) => db.query<{ type: string }>("select type from ops.auth_event where party_id = $1 and type = 'passkey_added'", [partyId]).then((r) => r.rows.length);

  /** The refusal, and that the call left every identity table as it was. */
  async function expectStepUpRequired(call: () => Promise<HttpResponse>) {
    const before = await written();
    const res = await call();
    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ code: 'STEP_UP_REQUIRED', stepUpPath: '/auth/step-up' });
    expect(await written()).toEqual(before);
  }

  it('the options step with an access token and no step-up is refused and saves no ceremony', async () => {
    const m = await signUp();
    await expectStepUpRequired(() => post(PATH, { deviceId: DEVICE }, m.access));
  });

  it('the completion step with an access token and no step-up is refused; the pending ceremony survives and no event is emitted', async () => {
    const m = await signUp();
    const token = await stepUp(m.access, m.device);
    const r1 = await post(PATH, { deviceId: DEVICE }, m.access, { 'x-step-up': token });
    const response = await new SimPasskeyDevice().register(optionsOf(r1));
    await expectStepUpRequired(() => post(PATH, { deviceId: DEVICE, response }, m.access));
    expect(await added(m.partyId)).toBe(0);
  });

  it.each([
    ['purpose register', { purpose: 'register' }, {}],
    ['purpose recovery', { purpose: 'recovery' }, {}],
    ['an extra otp header', {}, { 'x-otp-session': 'otps_extra' }],
  ] as const)('%s does not change the rule for an access token', async (_name, body, headers) => {
    const m = await signUp();
    await expectStepUpRequired(() => post(PATH, { deviceId: DEVICE, ...body }, m.access, headers));
  });

  it.each(['options', 'completion'] as const)('a step-up older than 5 minutes is refused on the %s step', async (step) => {
    const m = await signUp();
    const token = await stepUp(m.access, m.device);
    const r1 = await post(PATH, { deviceId: DEVICE }, m.access, { 'x-step-up': token });
    const response = await new SimPasskeyDevice().register(optionsOf(r1));
    now = new Date(now.getTime() + 5 * 60_000 + 1);
    // One call per member: a refused stale step-up is removed, so a second call would only show that none is stored.
    await expectStepUpRequired(() => post(PATH, { deviceId: DEVICE, ...(step === 'completion' ? { response } : {}) }, m.access, { 'x-step-up': token }));
  });

  it("another member's step-up, and another session's step-up of the same member, are refused on both steps", async () => {
    const m = await signUp();
    const other = await signUp();
    const a1 = await post('/auth/passkeys/authenticate', { deviceId: 'first-device' });
    const a2 = await post('/auth/passkeys/authenticate', { deviceId: 'first-device', response: await m.device.authenticate((a1.body as { options: PasskeyAuthenticationOptions }).options) });
    const secondSession = tokensOf(a2);
    for (const token of [await stepUp(other.access, other.device), await stepUp(secondSession, m.device)]) {
      await expectStepUpRequired(() => post(PATH, { deviceId: DEVICE }, m.access, { 'x-step-up': token }));
      const mine = await stepUp(m.access, m.device);
      const r1 = await post(PATH, { deviceId: DEVICE }, m.access, { 'x-step-up': mine });
      const response = await new SimPasskeyDevice().register(optionsOf(r1));
      await expectStepUpRequired(() => post(PATH, { deviceId: DEVICE, response }, m.access, { 'x-step-up': token }));
    }
  });

  it('a fresh step-up adds the passkey end to end and passkey_added fires once', async () => {
    const m = await signUp();
    const headers = { 'x-step-up': await stepUp(m.access, m.device) };
    const r1 = await post(PATH, { deviceId: DEVICE }, m.access, headers);
    expect(r1.status).toBe(200);
    const device = new SimPasskeyDevice();
    const r2 = await post(PATH, { deviceId: DEVICE, response: await device.register(optionsOf(r1)) }, m.access, headers);
    expect(r2.status).toBe(200);
    expect(r2.body).toEqual({ credentialId: device.credentialId });
    expect(await added(m.partyId)).toBe(1);
  });

  it('sign-up and recovery need no step-up', async () => {
    const m = await signUp();
    const session = await otpSession('recovery', m.phone);
    const r1 = await post(PATH, { deviceId: 'recovered-device', purpose: 'recovery' }, session);
    const r2 = await post(PATH, { deviceId: 'recovered-device', purpose: 'recovery', response: await new SimPasskeyDevice().register(optionsOf(r1)) }, session);
    expect([r1.status, r2.status]).toEqual([200, 200]);
    expect(tokensOf(r2)).toBeTruthy();
  });

  it('T-2302: a recovery refuses a dateOfBirth that is no date without repeating it; one that is a date changes nothing for a member who signed up', async () => {
    const m = await signUp();
    now = new Date(now.getTime() + 11 * 60_000);
    const session = await otpSession('recovery', m.phone);
    for (const dateOfBirth of ['', '03/02/2001', '2001-2-3', '2001-02-03T00:00', 20010203, null, ['2001-02-03']]) {
      const r = await post(PATH, { deviceId: 'd', purpose: 'recovery', dateOfBirth }, session);
      expect(r).toMatchObject({ status: 422, body: { code: 'VALIDATION_FAILED', field: 'dateOfBirth', detail: 'dateOfBirth must be a date (YYYY-MM-DD)' } });
    }
    const r1 = await post(PATH, { deviceId: 'd', purpose: 'recovery', dateOfBirth: '2001-02-03' }, session);
    expect(Object.keys(r1.body as object)).toEqual(['options']);
    const r2 = await post(PATH, { deviceId: 'd', purpose: 'recovery', dateOfBirth: '2001-02-03', response: await new SimPasskeyDevice().register(optionsOf(r1)) }, session);
    expect(r2.body).toMatchObject({ tokens: { restrictedUntil: new Date(now.getTime() + 24 * 3_600_000).toISOString() } });
  });

  it('a bearer that does not verify, or has expired, is UNAUTHENTICATED and writes nothing', async () => {
    const m = await signUp();
    const before = await written();
    for (const bearer of ['aaa.bbb.ccc', m.access]) {
      if (bearer === m.access) now = new Date(now.getTime() + 60 * 60_000);
      const res = await post(PATH, { deviceId: DEVICE }, bearer);
      expect([res.status, (res.body as { code: string }).code]).toEqual([401, 'UNAUTHENTICATED']);
    }
    expect(await written()).toEqual(before);
  });

  it('a staff principal is FORBIDDEN here, as on other member operations', async () => {
    const before = await written();
    const res = await app.handlers['registerPasskey']!(makeRequest({ method: 'POST', path: PATH, body: { deviceId: DEVICE }, principal: { kind: 'staff', partyId: randomUUID(), roles: ['admin'], sessionId: 's', deviceId: 'admin-console' }, now }));
    expect(res.status).toBe(403);
    expect(await written()).toEqual(before);
  });
});

describe('POST /auth/sign-out (T-1742)', () => {
  const NOW = new Date('2026-12-07T10:00:10.000Z');
  const PATH = '/v1/auth/sign-out';
  const LIMIT = 5;
  const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
  let db: TestDatabase;
  let app: App;
  let now = NOW;
  let phoneSeq = 0;

  beforeAll(async () => {
    db = await createTestDatabase();
    app = createApp({ db, registry: new SimulatorHost().registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => now, pii, identity: new PostgresIdentityRepository(db, pii), authCeremonyRatePerMinute: LIMIT });
  }, 60_000);
  afterAll(async () => db.close());

  const send = (method: string, url: string, o: { bearer?: string; body?: unknown; ip?: string } = {}) =>
    dispatch(app, { method, url, headers: { ...(o.bearer !== undefined ? { authorization: `Bearer ${o.bearer}` } : {}), ...(o.body !== undefined ? { 'content-type': 'application/json' } : {}), ...(o.ip ? { 'x-forwarded-for': o.ip } : {}) }, rawBody: o.body === undefined ? '' : JSON.stringify(o.body), now });
  const unknown = () => `rt_${randomBytes(32).toString('base64url')}`;

  /** A member signed in on two devices, each with a push token registered over the API. */
  async function signedIn() {
    const { otpId } = await app.services.otp.start({ phone: `+97250175${String(1000 + ++phoneSeq)}`, locale: 'en' });
    const otpSessionToken = (await app.services.otp.verify({ otpId, code: SIM_OTP_CODE, purpose: 'register' })).otpSessionToken!;
    const device = new SimPasskeyDevice();
    const [phone, tablet] = [`phone-${phoneSeq}`, `tablet-${phoneSeq}`];
    const r1 = await app.services.passkeys.register({ otpSessionToken, deviceId: phone, deviceName: 'Phone' });
    const mine = (await app.services.passkeys.register({ otpSessionToken, deviceId: phone, deviceName: 'Phone', response: await device.register(r1.options!) })).tokens!;
    const a1 = await app.services.passkeys.authenticate({ deviceId: tablet });
    const other = (await app.services.passkeys.authenticate({ deviceId: tablet, response: await device.authenticate(a1.options!) })).tokens!;
    for (const [t, name] of [[mine, 'phone'], [other, 'tablet']] as const) expect((await send('POST', '/v1/me/push-token', { bearer: t.accessToken, body: { pushToken: `ExponentPushToken[${name}]` } })).status).toBe(204);
    const { partyId } = await app.services.tokens.verifyAccess(mine.accessToken);
    const push = async () => Object.fromEntries((await app.services.identity.listDevices(partyId)).map((d) => [d.deviceId === phone ? 'phone' : 'tablet', d.pushToken]));
    return { device, phone, mine, other, push };
  }

  it('204 without a body; then the access token and the refresh token of the device answer 401, and its push token is gone', async () => {
    const m = await signedIn();
    expect((await send('GET', '/v1/me/capabilities', { bearer: m.mine.accessToken })).status).toBe(200);
    const res = await send('POST', PATH, { bearer: m.mine.refreshToken });
    expect(res.status).toBe(204);
    expect(res.body).toBeUndefined();
    expect(await send('GET', '/v1/me/capabilities', { bearer: m.mine.accessToken })).toMatchObject({ status: 401, body: { code: 'UNAUTHENTICATED' } });
    expect(await send('POST', '/v1/auth/token/refresh', { bearer: m.mine.refreshToken, body: { deviceId: m.phone } })).toMatchObject({ status: 401, body: { code: 'UNAUTHENTICATED' } });
    expect((await send('GET', '/v1/me/capabilities', { bearer: m.other.accessToken })).status).toBe(200);
    expect(await m.push()).toEqual({ phone: undefined, tablet: 'ExponentPushToken[tablet]' });
  });

  it('a step-up of the ended session no longer opens an operation that needs one', async () => {
    const m = await signedIn();
    const bearer = m.mine.accessToken;
    const s1 = await send('POST', '/v1/auth/step-up', { bearer, body: {} });
    const s2 = await send('POST', '/v1/auth/step-up', { bearer, body: { response: await m.device.authenticate((s1.body as { options: PasskeyAuthenticationOptions }).options) } });
    const { stepUpToken } = s2.body as { stepUpToken: string };
    const addPasskey = () => dispatch(app, { method: 'POST', url: '/v1/auth/passkeys/register', headers: { 'content-type': 'application/json', authorization: `Bearer ${bearer}`, 'x-step-up': stepUpToken }, rawBody: JSON.stringify({ deviceId: 'another' }), now });
    expect((await addPasskey()).status).toBe(200);
    await send('POST', PATH, { bearer: m.mine.refreshToken });
    expect((await addPasskey()).status).toBe(401);
  });

  it('works when the access token is past its expiry', async () => {
    const m = await signedIn();
    try {
      now = new Date(NOW.getTime() + 11 * 60_000);
      expect((await send('GET', '/v1/me/capabilities', { bearer: m.mine.accessToken })).status).toBe(401);
      expect((await send('POST', PATH, { bearer: m.mine.refreshToken })).status).toBe(204);
      expect((await send('POST', '/v1/auth/token/refresh', { bearer: m.mine.refreshToken, body: { deviceId: m.phone } })).status).toBe(401);
    } finally {
      now = NOW;
    }
  });

  it('a missing and a malformed Authorization header are 401', async () => {
    expect(await send('POST', PATH)).toMatchObject({ status: 401, body: { code: 'UNAUTHENTICATED' } });
    const basic = await dispatch(app, { method: 'POST', url: PATH, headers: { authorization: 'Basic abc' }, rawBody: '', now });
    expect(basic).toMatchObject({ status: 401, body: { code: 'UNAUTHENTICATED' } });
  });

  it('takes the member and the device from the session alone, whatever the body names', async () => {
    const m = await signedIn();
    const { partyId } = await app.services.tokens.verifyAccess(m.mine.accessToken);
    expect((await send('POST', PATH, { bearer: m.mine.refreshToken, body: { deviceId: m.phone.replace('phone', 'tablet'), partyId } })).status).toBe(204);
    expect((await send('GET', '/v1/me/capabilities', { bearer: m.mine.accessToken })).status).toBe(401);
    expect((await send('GET', '/v1/me/capabilities', { bearer: m.other.accessToken })).status).toBe(200);
  });

  it('over HTTP a current, a rotated, an ended and an unknown token get one answer, and no token is in a log line', async () => {
    const m = await signedIn();
    const rotated = await app.services.tokens.refresh(m.other.refreshToken, m.phone.replace('phone', 'tablet'));
    const lines: string[] = [];
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((k) => vi.spyOn(console, k).mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(' '))));
    const server = createServer(app, { log: createLogger({ service: 'api', market: 'IL', write: (l) => lines.push(l) }) });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const answer = async (token: string) => {
        const res = await fetch(`${base}${PATH}`, { method: 'POST', headers: { authorization: `Bearer ${token}` } });
        // Set per request, whatever the token.
        const headers = Object.fromEntries([...res.headers].filter(([k]) => !['date', 'x-request-id', 'x-trace-id'].includes(k)));
        return { status: res.status, body: await res.text(), headers, names: [...res.headers.keys()].sort() };
      };
      const tokens = { current: m.mine.refreshToken, rotated: m.other.refreshToken, ended: rotated.refreshToken, repeated: m.mine.refreshToken, unknown: unknown(), short: 'x' };
      const known = await answer(tokens.current);
      expect(known).toMatchObject({ status: 204, body: '' });
      for (const [name, token] of Object.entries(tokens).slice(1)) expect(await answer(token), name).toEqual(known);
      expect((await send('GET', '/v1/me/capabilities', { bearer: rotated.accessToken })).status).toBe(401);
      expect(lines.filter((l) => l.includes('signOut')).length).toBe(6);
      for (const t of Object.values(tokens).filter((x) => x.length > 1)) expect(lines.join('\n')).not.toContain(t.slice(3));
    } finally {
      await new Promise((resolve) => server.close(resolve));
      for (const s of spies) s.mockRestore();
    }
  });

  it('counts per address in a bucket of its own: past the limit 429 for any token and nothing ends; sign-ins are not counted with it', async () => {
    const m = await signedIn();
    const ip = '203.0.113.60';
    for (let i = 0; i < SIGN_OUTS_PER_MINUTE; i++) expect((await send('POST', PATH, { bearer: unknown(), ip })).status).toBe(204);
    for (const bearer of [unknown(), m.mine.refreshToken]) expect(await send('POST', PATH, { bearer, ip })).toMatchObject({ status: 429, body: { code: 'RATE_LIMITED', retryAfterSeconds: 50 } });
    expect((await send('GET', '/v1/me/capabilities', { bearer: m.mine.accessToken })).status).toBe(200);
    for (let i = 0; i < LIMIT; i++) expect((await send('POST', '/v1/auth/passkeys/authenticate', { body: { deviceId: `d-${i}` }, ip })).status).toBe(200);
    expect((await send('POST', PATH, { bearer: m.mine.refreshToken, ip: '203.0.113.61' })).status).toBe(204);
  });
});
