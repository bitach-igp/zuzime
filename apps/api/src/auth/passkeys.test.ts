// TST-AUTH-001 (passkey half) and TST-AUTH-002: enrol a passkey right after OTP; passkeys are the
// default sign-in with device binding; OTP is offered only for recovery.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { DomainError, Secret } from '@zuz/domain';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AuthSimulator, NotifySimulator, SIM_OTP_CODE, SimPasskeyDevice, fixedClock, type AdvanceableClock, type PasskeyAuthenticationOptions, type PasskeyAuthenticationResponse, type PasskeyRegistrationOptions, type PasskeyRegistrationResponse } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import type { FeatureFlags } from '../billing/capabilities.ts';
import { toProblem } from '../http.ts';
import { ReferralService } from '../referral/referral.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { PostgresIdentityRepository } from './pg-repository.ts';
import { InMemoryIdentityRepository } from './repository.ts';
import { MemoryAuthEvents } from './auth-events.ts';
import { OtpService } from './otp.ts';
import { PasskeyService } from './passkeys.ts';
import { RecoveryService } from './recovery.ts';
import { TokenService, generateSigningKey } from './tokens.ts';

async function setup() {
  const clock = fixedClock() as AdvanceableClock;
  const repo = new InMemoryIdentityRepository();
  const port = new AuthSimulator(clock);
  const otp = new OtpService(port, repo, clock);
  const tokens = new TokenService(repo, await generateSigningKey(), { issuer: 'https://api.zuz.example', audience: 'https://api.zuz.example', clock });
  const events = new MemoryAuthEvents();
  const passkeys = new PasskeyService(port, repo, tokens, clock, otp, undefined, events);
  return { clock, repo, port, otp, tokens, passkeys, events };
}

async function registerUser(s: Pick<Awaited<ReturnType<typeof setup>>, 'otp' | 'passkeys'>, phone = '+972501234567') {
  const { otpId } = await s.otp.start({ phone, locale: 'en' });
  const v = await s.otp.verify({ otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const device = new SimPasskeyDevice();
  const step1 = await s.passkeys.register({ otpSessionToken: v.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'Noa’s iPhone' });
  const response = await device.register(step1.options!);
  const step2 = await s.passkeys.register({ otpSessionToken: v.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'Noa’s iPhone', response });
  return { device, tokens: step2.tokens!, credentialId: step2.credentialId! };
}

describe('PasskeyService registration (REQ-AUTH-001)', () => {
  it('OTP → options → verified response creates an active account with a stored passkey and signs in', async () => {
    const s = await setup();
    const { tokens, credentialId } = await registerUser(s);
    const principal = await s.tokens.verifyAccess(tokens.accessToken);
    const user = await s.repo.findUserByPhone('+972501234567');
    expect(user?.status).toBe('active');
    expect(principal.partyId).toBe(user!.partyId);
    const creds = await s.repo.listPasskeys(user!.partyId);
    expect(creds.map((c) => c.credentialId)).toEqual([credentialId]);
    expect(creds[0]!.deviceName).toBe('Noa’s iPhone');
  });

  it('registering the same phone twice is refused as a conflict', async () => {
    const s = await setup();
    await registerUser(s);
    await expect(registerUser(s)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  });

  it('a signed-in user can add a passkey for a second device', async () => {
    const s = await setup();
    const { tokens } = await registerUser(s);
    const principal = await s.tokens.verifyAccess(tokens.accessToken);
    const device2 = new SimPasskeyDevice();
    const step1 = await s.passkeys.register({ principal, deviceId: 'pixel-1', deviceName: 'Pixel' });
    const step2 = await s.passkeys.register({ principal, deviceId: 'pixel-1', deviceName: 'Pixel', response: await device2.register(step1.options!) });
    expect(step2.credentialId).toBeTruthy();
    expect((await s.repo.listPasskeys(principal.partyId)).length).toBe(2);
  });

  it('a registration response for another challenge is rejected', async () => {
    const s = await setup();
    const { otpId } = await s.otp.start({ phone: '+972501234567', locale: 'en' });
    const v = await s.otp.verify({ otpId, code: SIM_OTP_CODE, purpose: 'register' });
    const step1 = await s.passkeys.register({ otpSessionToken: v.otpSessionToken!, deviceId: 'd', deviceName: 'd' });
    const forged = await new SimPasskeyDevice().register({ ...step1.options!, challenge: 'bm90LXRoZS1jaGFsbGVuZ2U' });
    await expect(s.passkeys.register({ otpSessionToken: v.otpSessionToken!, deviceId: 'd', deviceName: 'd', response: forged })).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  });
});

describe('PasskeyService authentication (REQ-AUTH-002)', () => {
  it('sign-in offers passkey options only (no OTP) and issues device-bound tokens on a valid assertion', async () => {
    const s = await setup();
    const { device } = await registerUser(s);
    const step1 = await s.passkeys.authenticate({ deviceId: 'iphone-1' });
    expect(step1.options?.userVerification).toBe('required');
    expect(step1).not.toHaveProperty('otp');
    expect(step1.recovery).toEqual({ label: "Can't use passkey?", path: '/auth/otp' });
    const step2 = await s.passkeys.authenticate({ deviceId: 'iphone-1', response: await device.authenticate(step1.options!) });
    const principal = await s.tokens.verifyAccess(step2.tokens!.accessToken);
    expect(principal.deviceId).toBe('iphone-1');
    expect(principal.restrictedUntil).toBeUndefined();
  });

  it('a replayed assertion (same counter) and a stranger\'s key are both refused', async () => {
    const s = await setup();
    const { device } = await registerUser(s);
    const step1 = await s.passkeys.authenticate({ deviceId: 'iphone-1' });
    const assertion = await device.authenticate(step1.options!);
    await s.passkeys.authenticate({ deviceId: 'iphone-1', response: assertion });
    await expect(s.passkeys.authenticate({ deviceId: 'iphone-1', response: assertion })).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    const stranger = new SimPasskeyDevice();
    await stranger.register(await s.port.registrationOptions({ id: 'x', name: 'x' }));
    const again = await s.passkeys.authenticate({ deviceId: 'iphone-1' });
    const forged = { ...(await stranger.authenticate(again.options!)), credentialId: assertion.credentialId };
    await expect(s.passkeys.authenticate({ deviceId: 'iphone-1', response: forged })).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  });

  it('the signature counter advances in storage after each sign-in', async () => {
    const s = await setup();
    const { device } = await registerUser(s);
    for (let i = 1; i <= 2; i++) {
      const o = await s.passkeys.authenticate({ deviceId: 'iphone-1' });
      await s.passkeys.authenticate({ deviceId: 'iphone-1', response: await device.authenticate(o.options!) });
    }
    const [cred] = await s.repo.listPasskeys((await s.repo.findUserByPhone('+972501234567'))!.partyId);
    expect(cred!.counter).toBe(2);
  });

  it('a new device sign-in records the device and notifies the other devices', async () => {
    const s = await setup();
    const { device } = await registerUser(s);
    const o = await s.passkeys.authenticate({ deviceId: 'ipad-9' });
    await s.passkeys.authenticate({ deviceId: 'ipad-9', response: await device.authenticate(o.options!) });
    const user = (await s.repo.findUserByPhone('+972501234567'))!;
    const devices = await s.repo.listDevices(user.partyId);
    expect(devices.map((d) => d.deviceId).sort()).toEqual(['ipad-9', 'iphone-1']);
    expect(s.events.items.filter((e) => e.type === 'new_device_sign_in').length).toBe(1);
  });
});

// T-0682: the ceremonies are rows, so a registration or sign-in started on one API task finishes on another.
describe('PasskeyService ceremonies across two instances (T-0682)', () => {
  let db: TestDatabase;
  beforeAll(async () => {
    db = await createTestDatabase();
  });
  afterAll(async () => {
    await db.close();
  });

  async function twoInstances() {
    const clock = fixedClock() as AdvanceableClock;
    const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
    const key = await generateSigningKey();
    // One simulator: it stands in for the WebAuthn library, whose challenge check is not our process state.
    const port = new AuthSimulator(clock);
    const make = () => {
      const repo = new PostgresIdentityRepository(db, pii);
      const otp = new OtpService(port, repo, clock);
      const tokens = new TokenService(repo, key, { issuer: 'https://api.zuz.example', audience: 'https://api.zuz.example', clock });
      return { repo, otp, tokens, passkeys: new PasskeyService(port, repo, tokens, clock, otp) };
    };
    return { clock, a: make(), b: make() };
  }

  async function verifiedOtp(i: { otp: OtpService }, phone: string) {
    const { otpId } = await i.otp.start({ phone, locale: 'en' });
    return (await i.otp.verify({ otpId, code: SIM_OTP_CODE, purpose: 'register' })).otpSessionToken!;
  }

  it('a registration started on A completes on B and signs in; a second completion fails', async () => {
    const t = await twoInstances();
    const token = await verifiedOtp(t.a, '+972501110001');
    const device = new SimPasskeyDevice();
    const step1 = await t.a.passkeys.register({ otpSessionToken: token, deviceId: 'iphone-1', deviceName: 'x' });
    const response = await device.register(step1.options!);
    const step2 = await t.b.passkeys.register({ otpSessionToken: token, deviceId: 'iphone-1', deviceName: 'x', response });
    expect(step2.tokens?.accessToken).toBeTruthy();
    await expect(t.a.passkeys.register({ otpSessionToken: token, deviceId: 'iphone-1', deviceName: 'x', response })).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  });

  it('a sign-in started on A completes on B; a second completion fails; a stale one is refused', async () => {
    const t = await twoInstances();
    const token = await verifiedOtp(t.a, '+972501110002');
    const device = new SimPasskeyDevice();
    const r1 = await t.a.passkeys.register({ otpSessionToken: token, deviceId: 'iphone-1', deviceName: 'x' });
    await t.a.passkeys.register({ otpSessionToken: token, deviceId: 'iphone-1', deviceName: 'x', response: await device.register(r1.options!) });

    const a1 = await t.a.passkeys.authenticate({ deviceId: 'iphone-1' });
    const assertion = await device.authenticate(a1.options!);
    const a2 = await t.b.passkeys.authenticate({ deviceId: 'iphone-1', response: assertion });
    expect(a2.tokens?.accessToken).toBeTruthy();
    await expect(t.a.passkeys.authenticate({ deviceId: 'iphone-1', response: assertion })).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });

    const a3 = await t.a.passkeys.authenticate({ deviceId: 'iphone-1' });
    const stale = await device.authenticate(a3.options!);
    t.clock.advance(60_001);
    await expect(t.b.passkeys.authenticate({ deviceId: 'iphone-1', response: stale })).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  });

  it('keeps the otp-session token out of the ceremony table', async () => {
    const t = await twoInstances();
    const token = await verifiedOtp(t.a, '+972501110003');
    await t.a.passkeys.register({ otpSessionToken: token, deviceId: 'iphone-1', deviceName: 'x' });
    const rows = await db.query(`select * from identity.passkey_ceremony`);
    expect(JSON.stringify(rows.rows)).not.toContain(token);
  });
});

describe('PasskeyService registration ceremony key (REQ-AUTH-001)', () => {
  // The key is what the second step looks the ceremony up by, and what the table stores: sha256 of `kind|subject|deviceId`, base64url (T-1884).
  // The expected values come from node:crypto here, not from the code under test.
  const keyOf = (text: string) => createHash('sha256').update(text, 'utf8').digest('base64url');
  const capture = (s: Awaited<ReturnType<typeof setup>>) => {
    const keys: string[] = [];
    const save = s.repo.saveCeremony.bind(s.repo);
    s.repo.saveCeremony = (c, staleBefore) => (keys.push(c.key), save(c, staleBefore));
    return keys;
  };

  it('is sha256 of otp|otpSessionToken|deviceId for a new member', async () => {
    const s = await setup();
    const keys = capture(s);
    const { otpId } = await s.otp.start({ phone: '+972501234567', locale: 'en' });
    const v = await s.otp.verify({ otpId, code: SIM_OTP_CODE, purpose: 'register' });
    await s.passkeys.register({ otpSessionToken: v.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'x' });
    expect(keys).toEqual([keyOf(`otp|${v.otpSessionToken!}|iphone-1`)]);
    expect(keys[0]).not.toBe(keyOf('otp||iphone-1'));
  });

  it('is sha256 of access|partyId|deviceId for a signed-in member, and of recovery|otpSessionToken|deviceId for a recovery', async () => {
    const s = await setup();
    const { tokens } = await registerUser(s);
    const principal = await s.tokens.verifyAccess(tokens.accessToken);
    const keys = capture(s);
    await s.passkeys.register({ principal, deviceId: 'pixel-1', deviceName: 'x' });
    await s.passkeys.recoveryOptions({ otpSessionToken: 'tok-r', deviceId: 'pixel-2', partyId: 'party-recover-1' });
    expect(keys).toEqual([keyOf(`access|${principal.partyId}|pixel-1`), keyOf('recovery|tok-r|pixel-2')]);
  });

  it('a signed-in member is named by the access token, whatever otp token is also given', async () => {
    const s = await setup();
    const { tokens } = await registerUser(s);
    const principal = await s.tokens.verifyAccess(tokens.accessToken);
    const keys = capture(s);
    await s.passkeys.register({ otpSessionToken: 'tok-1', principal, deviceId: 'd', deviceName: 'x' });
    expect(keys).toEqual([keyOf(`access|${principal.partyId}|d`)]);
  });

  it('the same token and device give a different key for sign-up and for recovery', async () => {
    const s = await setup();
    const keys = capture(s);
    await s.passkeys.register({ otpSessionToken: 't', deviceId: 'a', deviceName: 'x' });
    await s.passkeys.recoveryOptions({ otpSessionToken: 't', deviceId: 'a', partyId: 'p' });
    expect(keys).toEqual([keyOf('otp|t|a'), keyOf('recovery|t|a')]);
    expect(keys[0]).not.toBe(keys[1]);
  });
});

// T-1210: the response is a union of the simulator form and WebAuthn JSON, and the body is untrusted.
const webAuthnAssertion = (id: string): PasskeyAuthenticationResponse => ({ id, rawId: id, type: 'public-key', response: { clientDataJSON: 'e30', authenticatorData: 'AAAA', signature: 'MEUC' }, clientExtensionResults: {} });
const webAuthnRegistration = (id: string): PasskeyRegistrationResponse => ({ id, rawId: id, type: 'public-key', response: { clientDataJSON: 'e30', attestationObject: 'o2NmbXRkbm9uZQ' }, clientExtensionResults: {} });
const garbage: unknown[] = ['x', 7, true, [], {}, { credentialId: 5 }, { credentialId: 'A'.repeat(1_000_000) }, { id: 'A'.repeat(1_000_000), rawId: 'x', type: 'public-key', response: {}, clientExtensionResults: {} }];

describe('PasskeyService with WebAuthn JSON responses (T-1210, REQ-AUTH-002)', () => {
  it('finds the stored passkey by the WebAuthn id, hands the assertion to the port, and the simulator refuses it', async () => {
    const s = await setup();
    const { credentialId } = await registerUser(s);
    const step1 = await s.passkeys.authenticate({ deviceId: 'iphone-1' });
    let seen: PasskeyAuthenticationResponse | undefined;
    const real = s.port.verifyAuthentication.bind(s.port);
    s.port.verifyAuthentication = async (o, r, stored) => {
      seen = r;
      return real(o, r, stored);
    };
    await expect(s.passkeys.authenticate({ deviceId: 'iphone-1', response: webAuthnAssertion(credentialId) })).rejects.toMatchObject({ code: 'UNAUTHENTICATED', message: 'Passkey assertion rejected' });
    expect(seen).toMatchObject({ id: credentialId });
    expect(step1.options).toBeDefined();
  });

  it('a WebAuthn assertion naming an unknown credential is an unknown passkey, and a registration in that form is refused', async () => {
    const s = await setup();
    await registerUser(s);
    await s.passkeys.authenticate({ deviceId: 'iphone-1' });
    await expect(s.passkeys.authenticate({ deviceId: 'iphone-1', response: webAuthnAssertion('nope') })).rejects.toMatchObject({ message: 'Unknown passkey' });
    const { otpId } = await s.otp.start({ phone: '+972501234568', locale: 'en' });
    const v = await s.otp.verify({ otpId, code: SIM_OTP_CODE, purpose: 'register' });
    await s.passkeys.register({ otpSessionToken: v.otpSessionToken!, deviceId: 'd2', deviceName: 'd2' });
    await expect(s.passkeys.register({ otpSessionToken: v.otpSessionToken!, deviceId: 'd2', deviceName: 'd2', response: webAuthnRegistration('abc') })).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    expect(await s.repo.findUserByPhone('+972501234568')).toBeUndefined();
  });

  it.each(garbage.map((g, i) => [i, g] as const))('a malformed sign-in body #%i is UNAUTHENTICATED, never a crash', async (_i, body) => {
    const s = await setup();
    await registerUser(s);
    await s.passkeys.authenticate({ deviceId: 'iphone-1' });
    await expect(s.passkeys.authenticate({ deviceId: 'iphone-1', response: body as PasskeyAuthenticationResponse })).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  });
});

describe('registerPasskey and authenticatePasskey over dispatch with untrusted bodies (T-1210)', () => {
  let db: TestDatabase;
  let app: App;
  const call = (url: string, body: unknown, headers: Record<string, string> = {}) => dispatch(app, { method: 'POST', url, headers, rawBody: JSON.stringify(body) });
  beforeAll(async () => {
    db = await createTestDatabase();
    app = createApp({ db, registry: new SimulatorHost().registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example' });
  }, 60_000);
  afterAll(async () => db.close());

  it('answers 401 UNAUTHENTICATED to a malformed or WebAuthn-form registration and sign-in, and still signs in with the simulator form', async () => {
    const { otpId } = (await call('/v1/auth/otp', { phone: '+972501234567' })).body as { otpId: string };
    const { otpSessionToken } = (await call('/v1/auth/otp/verify', { otpId, code: SIM_OTP_CODE })).body as { otpSessionToken: string };
    const auth = { authorization: `Bearer ${otpSessionToken}` };
    const bodies = [...garbage, webAuthnRegistration('abc')];
    for (const response of bodies) {
      await call('/v1/auth/passkeys/register', { deviceId: 'd1', deviceName: 'Noa' }, auth);
      const r = await call('/v1/auth/passkeys/register', { deviceId: 'd1', deviceName: 'Noa', response }, auth);
      expect(r.status).toBe(401);
      expect((r.body as { code: string }).code).toBe('UNAUTHENTICATED');
    }
    const device = new SimPasskeyDevice();
    const o = (await call('/v1/auth/passkeys/register', { deviceId: 'd1', deviceName: 'Noa' }, auth)).body as { options: PasskeyRegistrationOptions };
    const done = await call('/v1/auth/passkeys/register', { deviceId: 'd1', deviceName: 'Noa', response: await device.register(o.options) }, auth);
    expect(done.status).toBe(200);

    for (const response of [...garbage, webAuthnAssertion(device.credentialId)]) {
      await call('/v1/auth/passkeys/authenticate', { deviceId: 'd1' });
      const r = await call('/v1/auth/passkeys/authenticate', { deviceId: 'd1', response });
      expect(r.status).toBe(401);
      expect((r.body as { code: string }).code).toBe('UNAUTHENTICATED');
    }
    const a1 = (await call('/v1/auth/passkeys/authenticate', { deviceId: 'd1' })).body as { options: PasskeyAuthenticationOptions };
    const a2 = await call('/v1/auth/passkeys/authenticate', { deviceId: 'd1', response: await device.authenticate(a1.options) });
    expect(a2.status).toBe(200);
  });
});

// T-1230: two assertions from a cloned authenticator both verify against the stored counter; the write decides.
describe('PasskeyService compare-and-set on the signature counter (T-1230, REQ-AUTH-002)', () => {
  let db: TestDatabase;
  beforeAll(async () => {
    db = await createTestDatabase();
  });
  afterAll(async () => {
    await db.close();
  });

  /** A port whose verifyAuthentication, once armed, waits until `parties` calls have verified, so none writes before all have read. */
  function gatedPort(port: AuthSimulator): { port: AuthSimulator; arm: (parties: number) => void } {
    let parties = 0;
    let waiting = 0;
    let release: () => void = () => undefined;
    let all = Promise.resolve();
    const arm = (n: number): void => {
      parties = n;
      waiting = 0;
      all = new Promise<void>((r) => (release = r));
    };
    const gated = new Proxy(port, {
      get(target, prop) {
        const v = Reflect.get(target, prop) as unknown;
        if (prop === 'verifyAuthentication') {
          return async (...args: Parameters<AuthSimulator['verifyAuthentication']>) => {
            const r = await target.verifyAuthentication(...args);
            if (parties > 0) {
              if (++waiting >= parties) release();
              await all;
            }
            return r;
          };
        }
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
    return { port: gated, arm };
  }

  async function stack(phone: string) {
    const clock = fixedClock() as AdvanceableClock;
    const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
    const repo = new PostgresIdentityRepository(db, pii);
    const gate = gatedPort(new AuthSimulator(clock));
    const port = gate.port;
    const otp = new OtpService(port, repo, clock);
    const tokens = new TokenService(repo, await generateSigningKey(), { issuer: 'https://api.zuz.example', audience: 'https://api.zuz.example', clock });
    const passkeys = new PasskeyService(port, repo, tokens, clock, otp);
    const { otpId } = await otp.start({ phone, locale: 'en' });
    const v = await otp.verify({ otpId, code: SIM_OTP_CODE, purpose: 'register' });
    const device = new SimPasskeyDevice();
    const s1 = await passkeys.register({ otpSessionToken: v.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'x' });
    const s2 = await passkeys.register({ otpSessionToken: v.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'x', response: await device.register(s1.options!) });
    const user = (await repo.findUserByPhone(phone))!;
    return { repo, passkeys, device, user, arm: gate.arm, credentialId: s2.credentialId! };
  }

  const sessionCount = async (): Promise<number> => Number((await db.query<{ n: string }>(`select count(*) as n from identity.session`)).rows[0]!.n);

  it('two assertions of a cloned key at counter 6 against a stored 5: exactly one signs in, the other is 401 with no session, device or event', async () => {
    const s = await stack('+972501230001');
    await s.repo.updatePasskeyCounter(s.credentialId, 5, '2026-10-19T08:00:00.000Z');
    const [oa, ob] = await Promise.all([s.passkeys.authenticate({ deviceId: 'clone-a' }), s.passkeys.authenticate({ deviceId: 'clone-b' })]);
    s.device.cloneCounterTo(5);
    const ra = await s.device.authenticate(oa.options!);
    s.device.cloneCounterTo(5);
    const rb = await s.device.authenticate(ob.options!);
    const before = await sessionCount();
    s.arm(2);
    const results = await Promise.allSettled([s.passkeys.authenticate({ deviceId: 'clone-a', response: ra }), s.passkeys.authenticate({ deviceId: 'clone-b', response: rb })]);
    const won = results.filter((r) => r.status === 'fulfilled');
    const lost = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect(lost[0]!.reason).toMatchObject({ code: 'UNAUTHENTICATED', message: 'Passkey assertion rejected' });
    expect(await sessionCount()).toBe(before + 1);
    // iphone-1 from registration plus the winner's device: the loser's was never upserted.
    expect(await s.repo.listDevices(s.user.partyId)).toHaveLength(2);
    expect((s.passkeys.events as MemoryAuthEvents).items.filter((e) => e.type === 'new_device_sign_in')).toHaveLength(1); // the default sink of a PasskeyService built without one (T-1127)
    expect((await s.repo.findPasskey(s.credentialId))?.counter).toBe(6);
  });

  it('a synced passkey that always reports counter 0 signs in again and again', async () => {
    const s = await stack('+972501230002');
    for (let i = 0; i < 3; i++) {
      const o = await s.passkeys.authenticate({ deviceId: 'iphone-1' });
      s.device.cloneCounterTo(-1);
      const r = await s.device.authenticate(o.options!);
      expect((await s.passkeys.authenticate({ deviceId: 'iphone-1', response: r })).tokens?.accessToken).toBeTruthy();
    }
    expect((await s.repo.findPasskey(s.credentialId))?.counter).toBe(0);
  });
});

// T-1238 (P5-F1 of the T-1204 race audit): a brand-new account is all or nothing. Account, attribution, passkey and device commit in
// one transaction that also takes the OTP session; tokens come after the commit. A lost phone race answers the pre-check's own 409.
describe('PasskeyService sign-up is all or nothing (T-1238, REQ-AUTH-001)', () => {
  let db: TestDatabase;
  const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
  const flagsOn: FeatureFlags = { isOn: () => true, keys: () => [] };
  beforeAll(async () => {
    db = await createTestDatabase();
  });
  afterAll(async () => {
    await db.close();
  });

  type Repo = InMemoryIdentityRepository | PostgresIdentityRepository;
  const kinds: [string, () => Repo][] = [
    ['in memory', () => new InMemoryIdentityRepository()],
    ['Postgres (PGlite)', () => new PostgresIdentityRepository(db, pii)],
  ];
  let seq = 0;
  const newPhone = (): string => `+97250${String(4_000_000 + ++seq)}`;

  async function stackOn(repo: Repo) {
    const clock = fixedClock() as AdvanceableClock;
    const port = new AuthSimulator(clock);
    const otp = new OtpService(port, repo, clock);
    const tokens = new TokenService(repo, await generateSigningKey(), { issuer: 'https://api.zuz.example', audience: 'https://api.zuz.example', clock });
    const referral = new ReferralService({ db, identity: repo, flags: flagsOn });
    const service = (r: Repo, t: TokenService = tokens) => new PasskeyService(port, r, t, clock, otp, repo instanceof PostgresIdentityRepository ? referral : undefined);
    const session = async (phone: string): Promise<string> => {
      const { otpId } = await otp.start({ phone, locale: 'en' });
      return (await otp.verify({ otpId, code: SIM_OTP_CODE, purpose: 'register' })).otpSessionToken!;
    };
    const signUp = async (svc: PasskeyService, otpSessionToken: string, referralCode?: string) => {
      const step1 = await svc.register({ otpSessionToken, deviceId: 'phone-1', deviceName: 'Noa phone' });
      const response = await new SimPasskeyDevice().register(step1.options!);
      return svc.register({ otpSessionToken, deviceId: 'phone-1', deviceName: 'Noa phone', response, ...(referralCode ? { referralCode } : {}) });
    };
    return { clock, port, otp, tokens, referral, service, session, signUp };
  }
  const attributionsOf = async (amb: string): Promise<number> => Number((await db.query<{ n: number }>('select count(*)::int as n from identity.referral_attribution where ambassador_party_id = $1', [amb])).rows[0]?.n);

  for (const [name, make] of kinds) {
    describe(name, () => {
      it('an injected addPasskey failure leaves no account, no device and an unspent OTP session; the retry on the SAME session makes one account, one passkey (and one attribution)', async () => {
        const repo = make();
        const s = await stackOn(repo);
        const pg = repo instanceof PostgresIdentityRepository;
        let amb: string | undefined;
        let code: string | undefined;
        if (pg) {
          amb = randomUUID();
          await repo.createUser({ partyId: amb, phone: newPhone(), status: 'active', roles: ['member'], createdAt: '2026-12-07T10:00:00.000Z' });
          code = await s.referral.getOrCreate(amb, new Date('2026-12-07T10:00:00Z'));
        }
        const phone = newPhone();
        const token = await s.session(phone);
        const issue = vi.spyOn(s.tokens, 'issue');
        const flaky = Object.assign(Object.create(repo) as Repo, { addPasskey: async () => Promise.reject(new Error('injected')) });
        await expect(s.signUp(s.service(flaky), token, code)).rejects.toThrow('injected');
        expect(issue).not.toHaveBeenCalled();
        expect(await repo.findUserByPhone(phone)).toBeUndefined();
        if (amb) expect(await attributionsOf(amb)).toBe(0);

        const done = await s.signUp(s.service(repo), token, code);
        expect(done.tokens?.accessToken).toBeTruthy();
        const user = await repo.findUserByPhone(phone);
        expect(user?.status).toBe('active');
        expect((await repo.listPasskeys(user!.partyId)).map((p) => p.credentialId)).toEqual([done.credentialId]);
        expect((await repo.listDevices(user!.partyId)).map((d) => d.deviceId)).toEqual(['phone-1']);
        if (amb) expect(await attributionsOf(amb)).toBe(1);
        // Now the session is spent: a third attempt is refused at the OTP step.
        await expect(s.signUp(s.service(repo), token)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
      });

      it('a failure at the last write (the device) issues no tokens and leaves no account; tokens come only after the commit', async () => {
        const repo = make();
        const s = await stackOn(repo);
        const phone = newPhone();
        const token = await s.session(phone);
        const flaky = Object.assign(Object.create(repo) as Repo, { upsertDevice: async () => Promise.reject(new Error('device write lost')) });
        const issue = vi.spyOn(s.tokens, 'issue');
        await expect(s.signUp(s.service(flaky), token)).rejects.toThrow('device write lost');
        expect(issue).not.toHaveBeenCalled();
        expect(await repo.findUserByPhone(phone)).toBeUndefined();
        // At the moment tokens are issued, the account, passkey and device are already committed (visible through the plain repository).
        const seen: unknown[] = [];
        issue.mockImplementation(async function (this: TokenService, ...args) {
          const u = await repo.findUserByPhone(phone);
          seen.push(u?.status, u && (await repo.listPasskeys(u.partyId)).length, u && (await repo.listDevices(u.partyId)).length);
          issue.mockRestore();
          return s.tokens.issue(...args);
        });
        await s.signUp(s.service(repo), token);
        expect(seen).toEqual(['active', 1, 1]);
      });

      it('a sign-up refused by the phone pre-check writes nothing and leaves the session to the member', async () => {
        const repo = make();
        const s = await stackOn(repo);
        const phone = newPhone();
        await s.signUp(s.service(repo), await s.session(phone));
        const second = await s.session(phone);
        await expect(s.signUp(s.service(repo), second)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
        await expect(s.otp.consumeSession(second, 'register')).resolves.toEqual({ phone });
      });
    });
  }

  it('a lost phone race (the unique phone index, not the check) answers exactly the pre-check problem: same status, code, title, detail, no extra field', async () => {
    const repo = new PostgresIdentityRepository(db, pii);
    const s = await stackOn(repo);
    const phone = newPhone();
    await s.signUp(s.service(repo), await s.session(phone));
    const precheck = await s.signUp(s.service(repo), await s.session(phone)).catch((e: unknown) => e);
    // The race: this sign-up's check ran before the winner's commit, so it saw no account; its insert then meets the unique index.
    const blind = Object.assign(Object.create(repo) as PostgresIdentityRepository, { findUserByPhone: async () => undefined });
    const race = await s.signUp(s.service(blind), await s.session(phone)).catch((e: unknown) => e);
    expect(race).toBeInstanceOf(DomainError);
    const body = (e: unknown) => {
      const p = toProblem(e, 'trace');
      const { traceId: _t, ...rest } = p.body!;
      return { status: p.status, body: rest };
    };
    expect(body(race)).toEqual(body(precheck));
    expect(body(race)).toMatchObject({ status: 409, body: { code: 'IDEMPOTENCY_CONFLICT' } });
    expect(Object.keys(body(race).body).sort()).toEqual(Object.keys(body(precheck).body).sort());
    expect(Number((await db.query<{ n: number }>('select count(*)::int as n from identity.user_account where phone_index = $1', [pii.index(phone, 'identity.user_account.phone')])).rows[0]?.n)).toBe(1);
  });

  it('the referral write fails inside its savepoint: sign-up still commits, with no attribution (never-throw kept)', async () => {
    const repo = new PostgresIdentityRepository(db, pii);
    const s = await stackOn(repo);
    const failing = new ReferralService({ db, identity: repo, flags: flagsOn });
    // A code that passes the format and the flag, then a write that errors inside the transaction (a bad cast of the id).
    const svc = new PasskeyService(s.port, repo, s.tokens, s.clock, s.otp, {
      attributable: (p, c) => failing.attributable(p, c),
      attributeOn: (tx, _p, c, now) => failing.attributeOn(tx, 'not-a-uuid', c, now),
    });
    const phone = newPhone();
    const done = await s.signUp(svc, await s.session(phone), 'ABCDEFGH');
    expect(done.tokens?.accessToken).toBeTruthy();
    const user = await repo.findUserByPhone(phone);
    expect((await repo.listPasskeys(user!.partyId)).length).toBe(1);
  });

  // The two other branches: add-device (T-1889) writes in one transaction and takes no OTP; recovery (T-1884) takes its OTP session in its own one.
  it('add-device on PostgresIdentityRepository writes in one transaction, emits passkey_added and issues no tokens; recovery re-keys under the hold in one transaction', async () => {
    const repo = new PostgresIdentityRepository(db, pii);
    const s = await stackOn(repo);
    const events = new MemoryAuthEvents();
    const passkeys = new PasskeyService(s.port, repo, s.tokens, s.clock, s.otp, s.referral, events);
    const phone = newPhone();
    const first = await s.signUp(passkeys, await s.session(phone));
    const principal = await s.tokens.verifyAccess(first.tokens!.accessToken);
    const tx = vi.spyOn(repo, 'withTransaction');
    const consume = vi.spyOn(s.otp, 'consumeSession');
    const attribute = vi.spyOn(s.referral, 'attributeOn');

    const add1 = await passkeys.register({ principal, deviceId: 'pixel-1', deviceName: 'Pixel', referralCode: 'ABCDEFGH' });
    const added = await passkeys.register({ principal, deviceId: 'pixel-1', deviceName: 'Pixel', referralCode: 'ABCDEFGH', response: await new SimPasskeyDevice().register(add1.options!) });
    expect(added.tokens).toBeUndefined();
    expect(events.items.filter((e) => e.type === 'passkey_added')).toEqual([expect.objectContaining({ partyId: principal.partyId, deviceId: 'pixel-1', credentialId: added.credentialId })]);
    expect((await repo.listPasskeys(principal.partyId)).length).toBe(2);

    expect(tx).toHaveBeenCalledTimes(1);
    tx.mockClear();

    const recovery = new RecoveryService(repo, s.otp, passkeys, s.tokens, new NotifySimulator(), s.clock);
    const { otpId } = await s.otp.start({ phone, locale: 'en' });
    const rtoken = (await s.otp.verify({ otpId, code: SIM_OTP_CODE, purpose: 'recovery' })).otpSessionToken!;
    const r1 = await recovery.recover({ otpSessionToken: rtoken, deviceId: 'phone-2', deviceName: 'New' });
    const r2 = await recovery.recover({ otpSessionToken: rtoken, deviceId: 'phone-2', deviceName: 'New', response: await new SimPasskeyDevice().register(r1.options!) });
    expect(r2.tokens?.restrictedUntil).toBeDefined();
    expect((await repo.listPasskeys(principal.partyId)).map((p) => p.deviceId)).toEqual(['phone-2']);
    expect((await repo.findUser(principal.partyId))?.status).toBe('restricted');

    // The recovery itself, then the session it issues.
    expect(tx).toHaveBeenCalledTimes(2);
    expect(attribute).not.toHaveBeenCalled();
    // Recovery takes its OTP session once, on the transaction's repository; add-device takes none.
    expect(consume.mock.calls).toEqual([[rtoken, 'recovery', expect.anything()]]);
  });
});

describe('PasskeyService writes against the account as it is (T-1889, REQ-AUTH-001, REQ-AUTH-007)', () => {
  let db: TestDatabase;
  const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
  beforeAll(async () => {
    db = await createTestDatabase();
  });
  afterAll(async () => db.close());

  const refused = { code: 'UNAUTHENTICATED' };
  const kinds: [string, () => InMemoryIdentityRepository | PostgresIdentityRepository][] = [
    ['in memory', () => new InMemoryIdentityRepository()],
    ['Postgres (PGlite)', () => new PostgresIdentityRepository(db, pii)],
  ];
  let seq = 0;

  for (const [name, make] of kinds) {
    describe(name, () => {
      async function stack() {
        const clock = fixedClock() as AdvanceableClock;
        const repo = make();
        const port = new AuthSimulator(clock);
        const otp = new OtpService(port, repo, clock);
        const tokens = new TokenService(repo, await generateSigningKey(), { issuer: 'https://api.zuz.example', audience: 'https://api.zuz.example', clock });
        const events = new MemoryAuthEvents();
        const passkeys = new PasskeyService(port, repo, tokens, clock, otp, undefined, events);
        const s = { clock, repo, port, otp, tokens, passkeys, events };
        const phone = `+97250${String(7_000_000 + ++seq)}`;
        const reg = await registerUser(s, phone);
        const partyId = (await repo.findUserByPhone(phone))!.partyId;
        const sessions = async () => (await repo.listSessions(partyId)).map((x) => x.deviceId);
        return { ...s, device: reg.device, tokens_: reg.tokens, partyId, sessions };
      }

      it('a passkey removed between the assertion and the session answers 401 and writes no session', async () => {
        const s = await stack();
        const step = await s.passkeys.authenticate({ deviceId: 'iphone-2' });
        const response = await s.device.authenticate(step.options!);
        const count = s.repo.updatePasskeyCounter.bind(s.repo);
        s.repo.updatePasskeyCounter = async (...args) => {
          const ok = await count(...args);
          await s.repo.removePasskeys(s.partyId);
          return ok;
        };
        await expect(s.passkeys.authenticate({ deviceId: 'iphone-2', response })).rejects.toMatchObject(refused);
        expect(await s.sessions()).toEqual(['iphone-1']);
        expect(s.events.items.map((e) => [e.type, e.deviceId])).toEqual([['new_device_sign_in', 'iphone-2']]);
      });

      it('a passkey that is stored for another account by the time of the session answers 401, with no session for either (T-2009)', async () => {
        const s = await stack();
        const response = await s.device.authenticate((await s.passkeys.authenticate({ deviceId: 'iphone-2' })).options!);
        const other = randomUUID();
        await s.repo.createUser({ partyId: other, phone: `+97250${String(6_000_000 + ++seq)}`, status: 'active', roles: ['member'], createdAt: s.clock.now().toISOString() });
        const count = s.repo.updatePasskeyCounter.bind(s.repo);
        s.repo.updatePasskeyCounter = async (...args) => {
          const ok = await count(...args);
          const key = (await s.repo.findPasskey(s.device.credentialId))!;
          await s.repo.removePasskeys(s.partyId);
          await s.repo.addPasskey({ ...key, partyId: other });
          return ok;
        };
        await expect(s.passkeys.authenticate({ deviceId: 'iphone-2', response })).rejects.toMatchObject(refused);
        expect(await s.sessions()).toEqual(['iphone-1']);
        expect(await s.repo.listSessions(other)).toEqual([]);
      });

      it('the first session after a sign-up needs the new passkey still stored (401, no session)', async () => {
        const s = await stack();
        const phone = `+97250${String(8_000_000 + ++seq)}`;
        const issue = s.tokens.issue.bind(s.tokens);
        // Between the sign-up's commit and its session.
        s.tokens.issue = async (input, confirm) => {
          await s.repo.removePasskeys(input.partyId);
          return issue(input, confirm);
        };
        await expect(registerUser(s, phone)).rejects.toMatchObject(refused);
        expect(await s.repo.listSessions((await s.repo.findUserByPhone(phone))!.partyId)).toEqual([]);
      });

      it('a role removed after the sign-in read the account is not on the session', async () => {
        const s = await stack();
        await s.repo.setUserRoles(s.partyId, ['member', 'org_admin']);
        const step = await s.passkeys.authenticate({ deviceId: 'iphone-1' });
        const response = await s.device.authenticate(step.options!);
        const count = s.repo.updatePasskeyCounter.bind(s.repo);
        s.repo.updatePasskeyCounter = async (...args) => {
          const ok = await count(...args);
          await s.repo.setUserRoles(s.partyId, ['member']);
          return ok;
        };
        const { tokens } = await s.passkeys.authenticate({ deviceId: 'iphone-1', response });
        expect((await s.tokens.verifyAccess(tokens!.accessToken)).roles).toEqual(['member']);
      });

      async function adding(s: Awaited<ReturnType<typeof stack>>) {
        const principal = await s.tokens.verifyAccess(s.tokens_.accessToken);
        const input = { principal, deviceId: 'pixel-1', deviceName: 'Pixel' };
        const step = await s.passkeys.register(input);
        return { principal, full: { ...input, response: await new SimPasskeyDevice().register(step.options!) } };
      }
      const rows = async (s: Awaited<ReturnType<typeof stack>>) => [(await s.repo.listPasskeys(s.partyId)).map((p) => p.deviceId), (await s.repo.listDevices(s.partyId)).map((d) => d.deviceId)];

      it('a session revoked between the ceremony and the write of a new device answers 401 and writes neither row', async () => {
        const s = await stack();
        const { principal, full } = await adding(s);
        await s.repo.revokeSession(principal.sessionId, 'otp_recovery', s.clock.now().toISOString());
        await expect(s.passkeys.register(full)).rejects.toMatchObject(refused);
        expect(await rows(s)).toEqual([['iphone-1'], ['iphone-1']]);
        expect(s.events.items.map((e) => [e.type, e.deviceId])).toEqual([['passkey_added', 'pixel-1']]);
      });

      it('a closed account adds no device', async () => {
        const s = await stack();
        const { full } = await adding(s);
        await s.repo.setUserStatus(s.partyId, 'closed');
        await expect(s.passkeys.register(full)).rejects.toMatchObject(refused);
        expect(await rows(s)).toEqual([['iphone-1'], ['iphone-1']]);
      });

      it('the passkey and the device of a new device are written together or not at all', async () => {
        const s = await stack();
        const { full } = await adding(s);
        s.repo.upsertDevice = async () => Promise.reject(new Error('device store down'));
        await expect(s.passkeys.register(full)).rejects.toThrow('device store down');
        expect(await rows(s)).toEqual([['iphone-1'], ['iphone-1']]);
      });
    });
  }
});

// TST-AUTH-006 (REQ-AUTH-006): what a phone is told when it is asked for a further passkey, and a credential that is stored already.
describe('the options for a further passkey (T-2016)', () => {
  let db: TestDatabase;
  const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
  beforeAll(async () => {
    db = await createTestDatabase();
  });
  afterAll(async () => db.close());

  const taken = { code: 'IDEMPOTENCY_CONFLICT', message: 'That passkey is already on your account' };
  const kinds: [string, () => InMemoryIdentityRepository | PostgresIdentityRepository][] = [
    ['in memory', () => new InMemoryIdentityRepository()],
    ['Postgres (PGlite)', () => new PostgresIdentityRepository(db, pii)],
  ];
  let seq = 0;

  for (const [name, make] of kinds) {
    describe(name, () => {
      async function stack() {
        const clock = fixedClock() as AdvanceableClock;
        const repo = make();
        const port = new AuthSimulator(clock);
        const otp = new OtpService(port, repo, clock);
        const tokens = new TokenService(repo, await generateSigningKey(), { issuer: 'https://api.zuz.example', audience: 'https://api.zuz.example', clock });
        const events = new MemoryAuthEvents();
        const passkeys = new PasskeyService(port, repo, tokens, clock, otp, undefined, events);
        const member = async () => {
          const reg = await registerUser({ otp, passkeys }, `+97250${String(9_000_000 + ++seq)}`);
          return { device: reg.device, principal: await tokens.verifyAccess(reg.tokens.accessToken) };
        };
        type Member = Awaited<ReturnType<typeof member>>;
        const start = async (m: Member, deviceId: string) => (await passkeys.register({ principal: m.principal, deviceId, deviceName: deviceId })).options!;
        const add = async (m: Member, deviceId: string, device = new SimPasskeyDevice()) => {
          const response = await device.register(await start(m, deviceId));
          await passkeys.register({ principal: m.principal, deviceId, deviceName: deviceId, response });
          return device;
        };
        /** Everything a registration writes for the member: the passkey rows, the devices and the alerts. */
        const written = async (m: Member) => ({
          passkeys: await repo.listPasskeys(m.principal.partyId),
          devices: await repo.listDevices(m.principal.partyId),
          alerts: events.items.filter((e) => e.partyId === m.principal.partyId),
        });
        return { repo, port, passkeys, events, member, start, add, written };
      }
      const listed = (o: PasskeyRegistrationOptions) => (o as { excludeCredentials?: { type: string; id: string }[] }).excludeCredentials;

      it('list every live passkey of the account, and neither a removed one nor another member’s', async () => {
        const s = await stack();
        const [noa, other] = [await s.member(), await s.member()];
        const second = await s.add(noa, 'pixel-1');
        const removed = await s.add(noa, 'ipad-1');
        expect((await s.repo.withTransaction((tx) => tx.removePasskey(noa.principal.partyId, removed.credentialId.slice(-6)))).outcome).toBe('removed');
        const list = listed(await s.start(noa, 'mac-1'));
        expect(list).toHaveLength(2);
        expect(list).toEqual(expect.arrayContaining([noa.device, second].map((d) => ({ type: 'public-key', id: d.credentialId }))));
        expect(listed(await s.start(other, 'mac-1'))).toEqual([{ type: 'public-key', id: other.device.credentialId }]);
      });

      it('are the options the response is verified against', async () => {
        const s = await stack();
        const noa = await s.member();
        const options = await s.start(noa, 'pixel-1');
        const verify = vi.spyOn(s.port, 'verifyRegistration');
        await s.passkeys.register({ principal: noa.principal, deviceId: 'pixel-1', deviceName: 'Pixel', response: await new SimPasskeyDevice().register(options) });
        expect(verify).toHaveBeenCalledTimes(1);
        expect(verify.mock.calls[0]![0]).toEqual(options);
        expect(listed(verify.mock.calls[0]![0])).toEqual([{ type: 'public-key', id: noa.device.credentialId }]);
      });

      it('have no list for a sign-up or a recovery, and the same name in all three, with no id in it', async () => {
        const s = await stack();
        const noa = await s.member();
        const { partyId } = noa.principal;
        const signUp = (await s.passkeys.register({ otpSessionToken: 'tok-1', deviceId: 'd', deviceName: 'd' })).options!;
        const recovery = await s.passkeys.recoveryOptions({ otpSessionToken: 'tok-2', deviceId: 'd', partyId });
        const further = await s.start(noa, 'd');
        expect(signUp).not.toHaveProperty('excludeCredentials');
        expect(recovery).not.toHaveProperty('excludeCredentials');
        for (const o of [signUp, recovery, further]) expect([o.userName, o.user.name, o.user.displayName]).toEqual(['Zuz member', 'Zuz member', 'Zuz member']);
        expect([recovery.userId, further.userId]).toEqual([partyId, partyId]);
        expect(signUp.userId).toMatch(/^pending:/);
      });

      it('a credential of the account sent again is refused, and no passkey, device or alert is written', async () => {
        const s = await stack();
        const noa = await s.member();
        await s.add(noa, 'pixel-1');
        const before = await s.written(noa);
        await expect(s.add(noa, 'mac-1', noa.device)).rejects.toMatchObject(taken);
        expect(await s.written(noa)).toEqual(before);
      });

      it('a credential of another account gets the same answer and stays where it is', async () => {
        const s = await stack();
        const [noa, other] = [await s.member(), await s.member()];
        const before = [await s.written(noa), await s.written(other)];
        await expect(s.add(noa, 'mac-1', other.device)).rejects.toMatchObject(taken);
        expect([await s.written(noa), await s.written(other)]).toEqual(before);
      });

      it('a credential stored between the check and the write is refused, and its row stays as it was', async () => {
        const s = await stack();
        const [noa, other] = [await s.member(), await s.member()];
        const device = new SimPasskeyDevice();
        const emit = s.events.emit.bind(s.events);
        const row = { credentialId: device.credentialId, partyId: other.principal.partyId, publicKey: 'cGs', counter: 0, deviceId: 'pixel-2', deviceName: 'Pixel', createdAt: '2026-12-23T09:00:00.000Z' };
        s.events.emit = async (e) => {
          await emit(e);
          await s.repo.addPasskey(row);
        };
        await expect(s.add(noa, 'mac-1', device)).rejects.toMatchObject(taken);
        expect(await s.repo.findPasskey(device.credentialId)).toMatchObject(row);
        expect((await s.repo.listDevices(noa.principal.partyId)).map((d) => d.deviceId)).toEqual(['iphone-1']);
      });
    });
  }
});

// TST-AUTH-001 and TST-AUTH-006: a credential id that is stored keeps its account, its key and its counter, whoever sends it again.
describe('a stored passkey keeps its account (T-2017)', () => {
  let db: TestDatabase;
  const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
  beforeAll(async () => {
    db = await createTestDatabase();
  });
  afterAll(async () => db.close());

  const taken = { code: 'IDEMPOTENCY_CONFLICT', message: 'That passkey is already on your account' };
  const kinds: [string, () => InMemoryIdentityRepository | PostgresIdentityRepository][] = [
    ['in memory', () => new InMemoryIdentityRepository()],
    ['Postgres (PGlite)', () => new PostgresIdentityRepository(db, pii)],
  ];
  let seq = 0;

  for (const [name, make] of kinds) {
    describe(name, () => {
      async function stack() {
        const clock = fixedClock() as AdvanceableClock;
        const repo = make();
        const port = new AuthSimulator(clock);
        const otp = new OtpService(port, repo, clock);
        const tokens = new TokenService(repo, await generateSigningKey(), { issuer: 'https://api.zuz.example', audience: 'https://api.zuz.example', clock });
        const events = new MemoryAuthEvents();
        const passkeys = new PasskeyService(port, repo, tokens, clock, otp, undefined, events);
        const newPhone = () => `+97250${String(5_000_000 + ++seq)}`;
        const member = await registerUser({ otp, passkeys }, newPhone());
        return { repo, otp, passkeys, events, newPhone, device: member.device, principal: await tokens.verifyAccess(member.tokens.accessToken) };
      }

      it('a sign-up with a stored credential id writes no account, and the same OTP session then signs up with a new one', async () => {
        const s = await stack();
        const phone = s.newPhone();
        const { otpId } = await s.otp.start({ phone, locale: 'en' });
        const otpSessionToken = (await s.otp.verify({ otpId, code: SIM_OTP_CODE, purpose: 'register' })).otpSessionToken!;
        const input = { otpSessionToken, deviceId: 'pixel-1', deviceName: 'Pixel' };
        const signUp = async (device: SimPasskeyDevice) => s.passkeys.register({ ...input, response: await device.register((await s.passkeys.register(input)).options!) });
        const stored = await s.repo.findPasskey(s.device.credentialId);

        await expect(signUp(s.device)).rejects.toMatchObject(taken);
        expect(await s.repo.findUserByPhone(phone)).toBeUndefined();
        expect(await s.repo.findPasskey(s.device.credentialId)).toEqual(stored);
        expect((await s.repo.findOtpSession(otpSessionToken))?.purpose).toBe('register');

        const done = await signUp(new SimPasskeyDevice());
        expect(done.tokens?.accessToken).toBeTruthy();
        const user = (await s.repo.findUserByPhone(phone))!;
        expect((await s.repo.listPasskeys(user.partyId)).map((p) => p.credentialId)).toEqual([done.credentialId]);
      });

      it('two further registrations of one credential id at the same moment: one is stored, the other gets the 409 and writes no device', async () => {
        const s = await stack();
        const device = new SimPasskeyDevice();
        const begin = async (deviceId: string) => {
          const input = { principal: s.principal, deviceId, deviceName: deviceId };
          return { ...input, response: await device.register((await s.passkeys.register(input)).options!) };
        };
        const inputs = [await begin('pixel-1'), await begin('mac-1')];
        // Neither writes before both have looked for the credential.
        let waiting = 0;
        let release!: () => void;
        const both = new Promise<void>((r) => (release = r));
        s.events.emit = async () => {
          if (++waiting === inputs.length) release();
          await both;
        };
        const outs = await Promise.allSettled(inputs.map((i) => s.passkeys.register(i)));
        expect(waiting).toBe(2);
        const lost = outs.filter((o): o is PromiseRejectedResult => o.status === 'rejected');
        expect(lost.map((o) => o.reason)).toEqual([expect.objectContaining(taken)]);
        const won = inputs[outs.findIndex((o) => o.status === 'fulfilled')]!;
        const row = await s.repo.findPasskey(device.credentialId);
        expect([row?.deviceId, row?.publicKey]).toEqual([won.deviceId, won.response.publicKey]);
        expect((await s.repo.listDevices(s.principal.partyId)).map((d) => d.deviceId).sort()).toEqual(['iphone-1', won.deviceId].sort());
      });
    });
  }
});
