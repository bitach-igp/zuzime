// TST-AUTH-006: money actions need a step-up (passkey/biometric) younger than 5 minutes. A 6-minute
// old session confirming a P2P send sees STEP_UP_REQUIRED first.
import { randomBytes, randomUUID } from 'node:crypto';
import { Secret } from '@zuz/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuthSimulator, SIM_OTP_CODE, SimPasskeyDevice, fixedClock, type AdvanceableClock, type PasskeyAuthenticationResponse } from '@zuz/ports';
import { makeRequest } from '../test-http.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { PostgresIdentityRepository } from './pg-repository.ts';
import { InMemoryIdentityRepository } from './repository.ts';
import { OtpService } from './otp.ts';
import { PasskeyService } from './passkeys.ts';
import { STEP_UP_TTL_MS, StepUpService, requireStepUp } from './step-up.ts';
import { TokenService, generateSigningKey } from './tokens.ts';

async function setup() {
  const clock = fixedClock() as AdvanceableClock;
  const repo = new InMemoryIdentityRepository();
  const port = new AuthSimulator(clock);
  const otp = new OtpService(port, repo, clock);
  const tokens = new TokenService(repo, await generateSigningKey(), { issuer: 'https://api.zuz.example', audience: 'https://api.zuz.example', clock });
  const passkeys = new PasskeyService(port, repo, tokens, clock, otp);
  const stepUp = new StepUpService(port, repo, clock);
  const { otpId } = await otp.start({ phone: '+972501234567', locale: 'en' });
  const v = await otp.verify({ otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const device = new SimPasskeyDevice();
  const s1 = await passkeys.register({ otpSessionToken: v.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'x' });
  const s2 = await passkeys.register({ otpSessionToken: v.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'x', response: await device.register(s1.options!) });
  const principal = await tokens.verifyAccess(s2.tokens!.accessToken);
  return { clock, repo, port, device, stepUp, principal };
}

describe('StepUpService (REQ-AUTH-006)', () => {
  it('a fresh passkey assertion yields a step-up token valid for 5 minutes, bound to the session', async () => {
    const s = await setup();
    const step1 = await s.stepUp.start(s.principal);
    const step2 = await s.stepUp.complete(s.principal, await s.device.authenticate(step1.options));
    expect(Date.parse(step2.expiresAt) - s.clock.now().getTime()).toBe(STEP_UP_TTL_MS);
    const req = makeRequest({ method: 'POST', path: '/transfers', headers: { 'X-Step-Up': step2.stepUpToken }, principal: s.principal, now: s.clock.now() });
    await expect(requireStepUp(s.stepUp, req)).resolves.toBeUndefined();
  });

  it('a session older than 5 minutes without step-up is refused with STEP_UP_REQUIRED', async () => {
    const s = await setup();
    s.clock.advance(6 * 60_000);
    const req = makeRequest({ method: 'POST', path: '/transfers', principal: s.principal, now: s.clock.now() });
    await expect(requireStepUp(s.stepUp, req)).rejects.toMatchObject({ code: 'STEP_UP_REQUIRED' });
  });

  it('a step-up token expires after 5 minutes exactly', async () => {
    const s = await setup();
    const step1 = await s.stepUp.start(s.principal);
    const { stepUpToken } = await s.stepUp.complete(s.principal, await s.device.authenticate(step1.options));
    const at = (ms: number) => makeRequest({ method: 'POST', path: '/transfers', headers: { 'X-Step-Up': stepUpToken }, principal: s.principal, now: new Date(s.clock.now().getTime() + ms) });
    await expect(requireStepUp(s.stepUp, at(STEP_UP_TTL_MS))).resolves.toBeUndefined();
    await expect(requireStepUp(s.stepUp, at(STEP_UP_TTL_MS + 1))).rejects.toMatchObject({ code: 'STEP_UP_REQUIRED' });
  });

  it("a step-up token from another session, or a forged one, is refused", async () => {
    const s = await setup();
    const step1 = await s.stepUp.start(s.principal);
    const { stepUpToken } = await s.stepUp.complete(s.principal, await s.device.authenticate(step1.options));
    const other = { ...s.principal, sessionId: 'another-session' };
    const req = makeRequest({ method: 'POST', path: '/transfers', headers: { 'X-Step-Up': stepUpToken }, principal: other, now: s.clock.now() });
    await expect(requireStepUp(s.stepUp, req)).rejects.toMatchObject({ code: 'STEP_UP_REQUIRED' });
    const forged = makeRequest({ method: 'POST', path: '/transfers', headers: { 'X-Step-Up': 'su_forged' }, principal: s.principal, now: s.clock.now() });
    await expect(requireStepUp(s.stepUp, forged)).rejects.toMatchObject({ code: 'STEP_UP_REQUIRED' });
  });

  it('a bad or replayed assertion never produces a token', async () => {
    const s = await setup();
    const step1 = await s.stepUp.start(s.principal);
    const assertion = await s.device.authenticate(step1.options);
    await s.stepUp.complete(s.principal, assertion);
    await expect(s.stepUp.complete(s.principal, assertion)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  });
});

// T-1230: two step-up assertions from a cloned authenticator both verify against the stored counter; the write decides.
describe('StepUpService compare-and-set on the signature counter (T-1230, REQ-AUTH-006)', () => {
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
    const stepUp = new StepUpService(port, repo, clock);
    const { otpId } = await otp.start({ phone, locale: 'en' });
    const v = await otp.verify({ otpId, code: SIM_OTP_CODE, purpose: 'register' });
    const device = new SimPasskeyDevice();
    const s1 = await passkeys.register({ otpSessionToken: v.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'x' });
    const s2 = await passkeys.register({ otpSessionToken: v.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'x', response: await device.register(s1.options!) });
    const principal = await tokens.verifyAccess(s2.tokens!.accessToken);
    return { repo, stepUp, device, principal, arm: gate.arm, credentialId: s2.credentialId!, tokens, passkeys };
  }

  const stepUpRows = async (): Promise<number> => Number((await db.query<{ n: string }>(`select count(*) as n from identity.step_up_token`)).rows[0]!.n);

  it('two sessions of one member completing step-up with a cloned key at counter 6 against a stored 5: one token, the other 401', async () => {
    const s = await stack('+972501230011');
    // A second session of the same member: sign in on another device, then put the stored counter back to 5 for the race.
    const o = await s.passkeys.authenticate({ deviceId: 'ipad-2' });
    const signIn = await s.passkeys.authenticate({ deviceId: 'ipad-2', response: await s.device.authenticate(o.options!) });
    const principalB = await s.tokens.verifyAccess(signIn.tokens!.accessToken);
    expect(principalB.sessionId).not.toBe(s.principal.sessionId);
    await db.query(`update identity.passkey set counter = 5 where credential_id = $1`, [s.credentialId]);
    const [oa, ob] = await Promise.all([s.stepUp.start(s.principal), s.stepUp.start(principalB)]);
    s.device.cloneCounterTo(5);
    const ra = await s.device.authenticate(oa.options);
    s.device.cloneCounterTo(5);
    const rb = await s.device.authenticate(ob.options);
    const before = await stepUpRows();
    s.arm(2);
    const results = await Promise.allSettled([s.stepUp.complete(s.principal, ra), s.stepUp.complete(principalB, rb)]);
    const won = results.filter((r) => r.status === 'fulfilled');
    const lost = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect(lost[0]!.reason).toMatchObject({ code: 'UNAUTHENTICATED', message: 'Step-up assertion rejected' });
    expect(await stepUpRows()).toBe(before + 1);
    expect((await s.repo.findPasskey(s.credentialId))?.counter).toBe(6);
  });

  it('a synced passkey that always reports counter 0 steps up again and again', async () => {
    const s = await stack('+972501230012');
    for (let i = 0; i < 3; i++) {
      const o = await s.stepUp.start(s.principal);
      s.device.cloneCounterTo(-1);
      expect((await s.stepUp.complete(s.principal, await s.device.authenticate(o.options))).stepUpToken).toBeTruthy();
    }
    expect((await s.repo.findPasskey(s.credentialId))?.counter).toBe(0);
  });
});

describe('StepUpService with WebAuthn JSON responses (T-1210, REQ-AUTH-006)', () => {
  const webAuthn = (id: string): PasskeyAuthenticationResponse => ({ id, rawId: id, type: 'public-key', response: { clientDataJSON: 'e30', authenticatorData: 'AAAA', signature: 'MEUC' }, clientExtensionResults: {} });

  it('finds the stored passkey by the WebAuthn id, reaches verifyAuthentication, and is refused by the simulator without a token', async () => {
    const s = await setup();
    const step1 = await s.stepUp.start(s.principal);
    let seen: PasskeyAuthenticationResponse | undefined;
    const real = s.port.verifyAuthentication.bind(s.port);
    s.port.verifyAuthentication = async (o, r, stored) => {
      seen = r;
      return real(o, r, stored);
    };
    const id = step1.options.allowCredentials[0]!.id;
    await expect(s.stepUp.complete(s.principal, webAuthn(id))).rejects.toMatchObject({ code: 'UNAUTHENTICATED', message: 'Step-up assertion rejected' });
    expect(seen).toMatchObject({ id });
  });

  it('a WebAuthn id of no stored passkey, or a malformed body, is refused', async () => {
    const s = await setup();
    for (const body of [webAuthn('nope'), 'x', 7, {}, { credentialId: 'A'.repeat(1_000_000) }]) {
      await s.stepUp.start(s.principal);
      await expect(s.stepUp.complete(s.principal, body as PasskeyAuthenticationResponse)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    }
  });
});

// T-0682: two API tasks over one database. A ceremony started on one finishes on the other, and a token
// minted on one is honoured by the other; nothing of either lives in a process.
describe('StepUpService across two instances (T-0682)', () => {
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
    // One simulator: it stands in for the WebAuthn library, whose challenge check is not our process state.
    const port = new AuthSimulator(clock);
    const make = () => {
      const repo = new PostgresIdentityRepository(db, pii);
      return { repo, stepUp: new StepUpService(port, repo, clock) };
    };
    const a = make();
    const b = make();
    // Sign up through A's services; the account, passkey and session are rows both instances see.
    const otp = new OtpService(port, a.repo, clock);
    const tokens = new TokenService(a.repo, await generateSigningKey(), { issuer: 'https://api.zuz.example', audience: 'https://api.zuz.example', clock });
    const passkeys = new PasskeyService(port, a.repo, tokens, clock, otp);
    const { otpId } = await otp.start({ phone: `+97250${String(2_000_000 + Math.floor(Math.random() * 999_999))}`, locale: 'en' });
    const v = await otp.verify({ otpId, code: SIM_OTP_CODE, purpose: 'register' });
    const device = new SimPasskeyDevice();
    const s1 = await passkeys.register({ otpSessionToken: v.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'x' });
    const s2 = await passkeys.register({ otpSessionToken: v.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'x', response: await device.register(s1.options!) });
    const principal = await tokens.verifyAccess(s2.tokens!.accessToken);
    const guard = (stepUp: StepUpService, token: string | undefined, afterMs = 0) =>
      requireStepUp(stepUp, makeRequest({ method: 'POST', path: '/transfers', ...(token ? { headers: { 'X-Step-Up': token } } : {}), principal, now: new Date(clock.now().getTime() + afterMs) }));
    return { clock, a, b, device, principal, guard };
  }

  it('starts on A and completes on B, and the token minted on B passes requireStepUp on A and on B', async () => {
    const t = await twoInstances();
    const step1 = await t.a.stepUp.start(t.principal);
    const { stepUpToken } = await t.b.stepUp.complete(t.principal, await t.device.authenticate(step1.options));
    await expect(t.guard(t.a.stepUp, stepUpToken)).resolves.toBeUndefined();
    await expect(t.guard(t.b.stepUp, stepUpToken)).resolves.toBeUndefined();
  });

  it('a token minted on A passes on B until it expires after STEP_UP_TTL_MS, and not a wrong or absent one', async () => {
    const t = await twoInstances();
    const step1 = await t.a.stepUp.start(t.principal);
    const { stepUpToken } = await t.a.stepUp.complete(t.principal, await t.device.authenticate(step1.options));
    await expect(t.guard(t.b.stepUp, stepUpToken, STEP_UP_TTL_MS)).resolves.toBeUndefined();
    await expect(t.guard(t.b.stepUp, 'su_forged')).rejects.toMatchObject({ code: 'STEP_UP_REQUIRED' });
    await expect(t.guard(t.b.stepUp, undefined)).rejects.toMatchObject({ code: 'STEP_UP_REQUIRED' });
    await expect(t.guard(t.b.stepUp, stepUpToken, STEP_UP_TTL_MS + 1)).rejects.toMatchObject({ code: 'STEP_UP_REQUIRED' });
  });

  it('a ceremony is single-use across instances: a second complete, on either, fails', async () => {
    const t = await twoInstances();
    const step1 = await t.a.stepUp.start(t.principal);
    const assertion = await t.device.authenticate(step1.options);
    await t.b.stepUp.complete(t.principal, assertion);
    await expect(t.a.stepUp.complete(t.principal, assertion)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    await expect(t.b.stepUp.complete(t.principal, assertion)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  });

  it('a ceremony older than 60 seconds is refused on the other instance', async () => {
    const t = await twoInstances();
    const step1 = await t.a.stepUp.start(t.principal);
    const assertion = await t.device.authenticate(step1.options);
    t.clock.advance(60_001);
    await expect(t.b.stepUp.complete(t.principal, assertion)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  });

  it('keeps no usable token at rest: only its hash', async () => {
    const t = await twoInstances();
    const step1 = await t.a.stepUp.start(t.principal);
    const { stepUpToken } = await t.a.stepUp.complete(t.principal, await t.device.authenticate(step1.options));
    const rows = await db.query(`select * from identity.step_up_token where session_id = $1`, [t.principal.sessionId]);
    expect(JSON.stringify(rows.rows)).not.toContain(stepUpToken);
    expect(rows.rows).toHaveLength(1);
  });

  it('runs under club_app with the grants the migration gives it', async () => {
    await db.asRole('club_app', async (asApp) => {
      const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
      const repo = new PostgresIdentityRepository({ ...db, query: asApp.query, transaction: (fn) => fn(asApp) }, pii);
      const now = '2026-11-10T08:00:00.000Z';
      await repo.saveCeremony({ ceremonyId: '0192f0a0-0000-7000-8000-000000000001', kind: 'step_up', key: 'grant-s', partyId: 'p', options: { challenge: 'c' }, issuedAt: now }, now);
      expect((await repo.takeCeremony('step_up', 'grant-s', now))?.options).toEqual({ challenge: 'c' });
      await repo.putStepUp({ sessionId: 'grant-s', tokenHash: 'h', expiresAt: now }, now);
      await repo.deleteStepUp('grant-s');
      expect(await repo.findStepUp('grant-s')).toBeUndefined();
    });
  });
});

describe('a step-up is written with the account as it is (T-2009, TST-AUTH-006)', () => {
  let db: TestDatabase;
  const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
  beforeAll(async () => {
    db = await createTestDatabase();
  });
  afterAll(async () => {
    await db.close();
  });

  const kinds: [string, () => InMemoryIdentityRepository | PostgresIdentityRepository][] = [
    ['in memory', () => new InMemoryIdentityRepository()],
    ['Postgres (PGlite)', () => new PostgresIdentityRepository(db, pii)],
  ];
  let seq = 0;

  describe.each(kinds)('%s', (_name, make) => {
    async function stack() {
      const clock = fixedClock() as AdvanceableClock;
      const repo = make();
      const port = new AuthSimulator(clock);
      const otp = new OtpService(port, repo, clock);
      const tokens = new TokenService(repo, await generateSigningKey(), { issuer: 'https://api.zuz.example', audience: 'https://api.zuz.example', clock });
      const passkeys = new PasskeyService(port, repo, tokens, clock, otp);
      const stepUp = new StepUpService(port, repo, clock);
      const { otpId } = await otp.start({ phone: `+97250${String(3_000_000 + ++seq)}`, locale: 'en' });
      const input = { otpSessionToken: (await otp.verify({ otpId, code: SIM_OTP_CODE, purpose: 'register' })).otpSessionToken!, deviceId: 'iphone-1', deviceName: 'x' };
      const device = new SimPasskeyDevice();
      const { tokens: pair } = await passkeys.register({ ...input, response: await device.register((await passkeys.register(input)).options!) });
      const principal = await tokens.verifyAccess(pair!.accessToken);
      const at = clock.now().toISOString();
      /** Completes a step-up; `between` runs when the assertion has been verified and nothing is written yet. */
      const complete = async (between: () => Promise<unknown>) => {
        const response = await device.authenticate((await stepUp.start(principal)).options);
        const verify = port.verifyAuthentication.bind(port);
        port.verifyAuthentication = async (...args) => {
          const r = await verify(...args);
          await between();
          return r;
        };
        return stepUp.complete(principal, response);
      };
      return { repo, device, principal, at, complete, stored: (await repo.findPasskey(device.credentialId))! };
    }
    const refused = { code: 'UNAUTHENTICATED' };

    it('a session ended, and an account closed, after the assertion was verified: 401, no token, and the counter as before', async () => {
      for (const change of ['session', 'account'] as const) {
        const s = await stack();
        await expect(s.complete(() => (change === 'session' ? s.repo.revokeSession(s.principal.sessionId, 'signed_out', s.at) : s.repo.setUserStatus(s.principal.partyId, 'closed'))), change).rejects.toMatchObject(refused);
        expect(await s.repo.findStepUp(s.principal.sessionId), change).toBeUndefined();
        expect(await s.repo.findPasskey(s.device.credentialId), change).toEqual(s.stored);
      }
    });

    it('a passkey removed after the assertion was verified: 401 and no token', async () => {
      const s = await stack();
      await expect(s.complete(() => s.repo.removePasskeys(s.principal.partyId))).rejects.toMatchObject(refused);
      expect(await s.repo.findStepUp(s.principal.sessionId)).toBeUndefined();
    });

    it('a passkey that is stored for another account by then: 401, no token, and its row as it was stored', async () => {
      const s = await stack();
      const moved = { ...s.stored, partyId: randomUUID() };
      await expect(
        s.complete(async () => {
          await s.repo.removePasskeys(s.principal.partyId);
          await s.repo.addPasskey(moved);
        }),
      ).rejects.toMatchObject(refused);
      expect(await s.repo.findStepUp(s.principal.sessionId)).toBeUndefined();
      expect(await s.repo.findPasskey(s.device.credentialId)).toEqual(moved);
    });

    it('a token that cannot be stored leaves the counter as before', async () => {
      const s = await stack();
      s.repo.putStepUp = async () => Promise.reject(new Error('step-up store down'));
      await expect(s.complete(async () => undefined)).rejects.toThrow('step-up store down');
      expect(await s.repo.findPasskey(s.device.credentialId)).toEqual(s.stored);
    });
  });
});
