// TST-AUTH-001 (OTP half): register with a phone number verified by a 6-digit OTP, 5-minute expiry,
// 5 attempts, then enrol a passkey (see passkeys.test.ts for the second half).
import { beforeAll, describe, expect, it } from 'vitest';
import { AuthError, AuthSimulator, SIM_OTP_CODE, SIM_OTP_OUTAGE_PHONE, fixedClock, type AdvanceableClock } from '@zuz/ports';
import { InMemoryIdentityRepository } from './repository.ts';
import { OtpService } from './otp.ts';
import { PostgresIdentityRepository } from './pg-repository.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import { createTestDatabase } from '../test-db.ts';
import { randomBytes } from 'node:crypto';
import { DomainError, Secret } from '@zuz/domain';
import type { IdentityRepository } from './repository.ts';

// T-1705: building a real-schema database (PGlite plus every migration) takes seconds, more on a slow runner, so the tests and the hook that build
// one carry this explicit timeout instead of vitest's 5 s test default. It is one constant so the value is the same everywhere in this file.
const PG_BUILD_TIMEOUT_MS = 60_000;

function setup() {
  const clock = fixedClock() as AdvanceableClock;
  const repo = new InMemoryIdentityRepository();
  const port = new AuthSimulator(clock);
  return { clock, repo, port, svc: new OtpService(port, repo, clock) };
}

describe('OtpService (REQ-AUTH-001)', () => {
  it('starts an OTP for an E.164 phone and never returns the code', async () => {
    const { svc } = setup();
    const start = await svc.start({ phone: '+972501234567', locale: 'en' });
    expect(start.attemptsAllowed).toBe(5);
    expect(JSON.stringify(start)).not.toContain(SIM_OTP_CODE);
  });

  it('T-1692: hands the member\'s locale to the port, which picks the language of the SMS', async () => {
    const { port, svc } = setup();
    const seen: unknown[] = [];
    const real = port.startOtp.bind(port);
    port.startOtp = async (phone: string, locale?: 'en' | 'he') => (seen.push(locale), real(phone));
    await svc.start({ phone: '+972501234567', locale: 'he' });
    await svc.start({ phone: '+972501234568', locale: 'en' });
    expect(seen).toEqual(['he', 'en']);
  });

  it('rejects a malformed phone with VALIDATION_FAILED before touching the provider', async () => {
    const { svc } = setup();
    await expect(svc.start({ phone: '0501234567', locale: 'en' })).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  });

  it('a wrong code counts down; the right code yields an otp-session bound to the phone and purpose', async () => {
    const { svc } = setup();
    const { otpId } = await svc.start({ phone: '+972501234567', locale: 'en' });
    const wrong = await svc.verify({ otpId, code: '000000', purpose: 'register' });
    expect(wrong).toMatchObject({ verified: false, attemptsLeft: 4 });
    const right = await svc.verify({ otpId, code: SIM_OTP_CODE, purpose: 'register' });
    expect(right.verified).toBe(true);
    const session = await svc.consumeSession(right.otpSessionToken!, 'register');
    expect(session.phone).toBe('+972501234567');
    await expect(svc.consumeSession(right.otpSessionToken!, 'register')).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  });

  it('an otp-session cannot be used for a different purpose (register vs recovery)', async () => {
    const { svc } = setup();
    const { otpId } = await svc.start({ phone: '+972501234567', locale: 'en' });
    const r = await svc.verify({ otpId, code: SIM_OTP_CODE, purpose: 'recovery' });
    await expect(svc.consumeSession(r.otpSessionToken!, 'register')).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  });

  it('expires after 5 minutes and after 5 wrong attempts', async () => {
    const { svc, clock } = setup();
    const a = await svc.start({ phone: '+972501234567', locale: 'en' });
    clock.advance(5 * 60_000 + 1);
    await expect(svc.verify({ otpId: a.otpId, code: SIM_OTP_CODE, purpose: 'register' })).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    const b = await svc.start({ phone: '+972501234567', locale: 'en' });
    for (let i = 0; i < 4; i++) await svc.verify({ otpId: b.otpId, code: '111111', purpose: 'register' });
    await expect(svc.verify({ otpId: b.otpId, code: '111111', purpose: 'register' })).rejects.toMatchObject({ code: 'RATE_LIMITED' });
  });

  it('an otp-session itself expires after 10 minutes', async () => {
    const { svc, clock } = setup();
    const { otpId } = await svc.start({ phone: '+972501234567', locale: 'en' });
    const r = await svc.verify({ otpId, code: SIM_OTP_CODE, purpose: 'register' });
    clock.advance(10 * 60_000 + 1);
    await expect(svc.consumeSession(r.otpSessionToken!, 'register')).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  });

  it('throttles OTP starts per phone (3 per 10 minutes) and maps provider outages', async () => {
    const { svc } = setup();
    for (let i = 0; i < 3; i++) await svc.start({ phone: '+972501234567', locale: 'en' });
    await expect(svc.start({ phone: '+972501234567', locale: 'en' })).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    await expect(svc.start({ phone: SIM_OTP_OUTAGE_PHONE, locale: 'en' })).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
  });

  it('takes the session on a given transaction (T-1238): undone with it, so a failed sign-up leaves the session for the retry', async () => {
    const { svc, repo } = setup();
    const { otpId } = await svc.start({ phone: '+972501234567', locale: 'en' });
    const token = (await svc.verify({ otpId, code: SIM_OTP_CODE, purpose: 'register' })).otpSessionToken!;
    await expect(repo.withTransaction(async (tx) => {
      expect(await svc.consumeSession(token, 'register', tx)).toEqual({ phone: '+972501234567' });
      throw new Error('sign-up failed after the take');
    })).rejects.toThrow('sign-up failed after the take');
    expect(await repo.withTransaction((tx) => svc.consumeSession(token, 'register', tx))).toEqual({ phone: '+972501234567' });
    await expect(svc.consumeSession(token, 'register')).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  });
});

// T-1692: the start is reserved BEFORE the code is sent (record, then count with the new row included), and a start whose send failed or was
// refused stays counted. Concurrent starts of one phone therefore cannot all pass a count taken before any of them was recorded.
describe('OtpService start reservation (T-1692)', () => {
  const PHONE = '+972501234567';
  const refuse = 'Too many codes requested; try again in a few minutes';
  const repos: [string, () => Promise<IdentityRepository>][] = [
    ['in memory', async () => new InMemoryIdentityRepository()],
    ['Postgres', async () => new PostgresIdentityRepository(await createTestDatabase(), createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) }))],
  ];

  it('a start whose send failed counts: three outages, then the phone is throttled', async () => {
    const { svc } = setup();
    for (let i = 0; i < 3; i++) await expect(svc.start({ phone: SIM_OTP_OUTAGE_PHONE, locale: 'en' })).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    await expect(svc.start({ phone: SIM_OTP_OUTAGE_PHONE, locale: 'en' })).rejects.toMatchObject({ code: 'RATE_LIMITED' });
  });

  it('the start is recorded before the port is asked to send: the port sees its own start already counted', async () => {
    const { port, repo, svc, clock } = setup();
    const seen: number[] = [];
    const real = port.startOtp.bind(port);
    port.startOtp = async (phone: string, _locale?: 'en' | 'he') => (seen.push(await repo.countOtpStarts(phone, new Date(clock.now().getTime() - 60_000).toISOString())), real(phone));
    await svc.start({ phone: PHONE, locale: 'en' });
    expect(seen).toEqual([1]);
  });

  it('a refusal of the leg (an unlisted destination, a daily cap) reads as the same rate limit as the per-phone one, with no reason', async () => {
    const { port, svc } = setup();
    port.startOtp = async () => Promise.reject(new AuthError('OTP_REFUSED', 'The code could not be issued'));
    const refused = await svc.start({ phone: '+447911123456', locale: 'en' }).catch((e: unknown) => e);
    expect(refused).toMatchObject({ code: 'RATE_LIMITED', message: refuse });
    const perPhone = await (async () => {
      const s = setup().svc;
      for (let i = 0; i < 3; i++) await s.start({ phone: PHONE, locale: 'en' });
      return s.start({ phone: PHONE, locale: 'en' }).catch((e: unknown) => e);
    })();
    expect(perPhone).toMatchObject({ code: 'RATE_LIMITED', message: (refused as Error).message });
    expect(Object.keys(refused as object).sort()).toEqual(Object.keys(perPhone as object).sort());
  });

  for (const [name, make] of repos) {
    it(`${name}: parallel starts of one phone never pass the cap of three, and the port is asked at most three times`, async () => {
      const clock = fixedClock() as AdvanceableClock;
      const repo = await make();
      const port = new AuthSimulator(clock);
      let asked = 0;
      const real = port.startOtp.bind(port);
      port.startOtp = async (phone: string) => (asked++, real(phone));
      const svc = new OtpService(port, repo, clock);
      const results = await Promise.allSettled(Array.from({ length: 12 }, () => svc.start({ phone: PHONE, locale: 'en' })));
      expect(results.filter((r) => r.status === 'fulfilled').length).toBeLessThanOrEqual(3);
      expect(asked).toBeLessThanOrEqual(3);
      for (const r of results) if (r.status === 'rejected') expect(r.reason).toMatchObject({ code: 'RATE_LIMITED' });
    }, PG_BUILD_TIMEOUT_MS);

    it(`${name}: sequential starts of one phone give exactly three, then the window reopens`, async () => {
      const clock = fixedClock() as AdvanceableClock;
      const svc = new OtpService(new AuthSimulator(clock), await make(), clock);
      for (let i = 0; i < 3; i++) await svc.start({ phone: PHONE, locale: 'en' });
      await expect(svc.start({ phone: PHONE, locale: 'en' })).rejects.toMatchObject({ code: 'RATE_LIMITED' });
      clock.advance(10 * 60_000 + 1);
      await svc.start({ phone: PHONE, locale: 'en' });
    }, PG_BUILD_TIMEOUT_MS);
  }
});

// T-1700: a start that was refused is not counted. Only a start that went out, or whose send failed, counts toward the three in ten
// minutes, so a member who taps "resend" while they are throttled cannot push the end of the throttle further away.
describe('OtpService refused starts are not counted (T-1700)', () => {
  const MIN = 60_000;
  // One database for the Postgres runs (creating one is the slow part); each test uses a phone of its own, and the count is per phone.
  let shared: IdentityRepository | undefined;
  beforeAll(async () => {
    shared = new PostgresIdentityRepository(await createTestDatabase(), createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) }));
  }, PG_BUILD_TIMEOUT_MS);
  const repos: [string, () => Promise<IdentityRepository>][] = [
    ['in memory', async () => new InMemoryIdentityRepository()],
    ['Postgres', async () => shared!],
  ];
  let n = 0;
  /** A phone no other test of this file uses. */
  const fresh = (): string => `+97250${String(7_000_000 + ++n)}`;
  const countNow = (repo: IdentityRepository, clock: AdvanceableClock, phone: string) => repo.countOtpStarts(phone, new Date(clock.now().getTime() - 10 * MIN).toISOString());
  const refusal = (code: ConstructorParameters<typeof AuthError>[0]) => async (): Promise<never> => Promise.reject(new AuthError(code, 'x'));

  for (const [name, make] of repos) {
    it(`${name}: a start refused at the per-phone check leaves the count at three, so the window reopens ten minutes after the first start`, async () => {
      const PHONE = fresh();
      const clock = fixedClock() as AdvanceableClock;
      const repo = await make();
      const svc = new OtpService(new AuthSimulator(clock), repo, clock);
      for (let i = 0; i < 3; i++) await svc.start({ phone: PHONE, locale: 'en' });
      for (let i = 0; i < 6; i++) await expect(svc.start({ phone: PHONE, locale: 'en' })).rejects.toMatchObject({ code: 'RATE_LIMITED' });
      expect(await countNow(repo, clock, PHONE)).toBe(3);
    });

    it(`${name}: a member who taps resend every minute while throttled is let in ten minutes after their first start, not later`, async () => {
      const PHONE = fresh();
      const clock = fixedClock() as AdvanceableClock;
      const svc = new OtpService(new AuthSimulator(clock), await make(), clock);
      for (let i = 0; i < 3; i++) await svc.start({ phone: PHONE, locale: 'en' });
      for (let m = 1; m <= 9; m++) {
        clock.advance(MIN);
        await expect(svc.start({ phone: PHONE, locale: 'en' }), `minute ${m}`).rejects.toMatchObject({ code: 'RATE_LIMITED' });
        await expect(svc.start({ phone: PHONE, locale: 'en' }), `minute ${m} again`).rejects.toMatchObject({ code: 'RATE_LIMITED' });
      }
      clock.advance(MIN + 1); // ten minutes and a moment after the three real starts
      await svc.start({ phone: PHONE, locale: 'en' });
    });

    it(`${name}: real sends and failed sends still count, so three of either (or a mix) throttle the phone`, async () => {
      const PHONE = fresh();
      const clock = fixedClock() as AdvanceableClock;
      const repo = await make();
      const port = new AuthSimulator(clock);
      const real = port.startOtp.bind(port);
      let fail = false;
      port.startOtp = async (phone: string, _locale?: 'en' | 'he') => (fail ? Promise.reject(new AuthError('PROVIDER_UNAVAILABLE', 'x')) : real(phone));
      const svc = new OtpService(port, repo, clock);
      await svc.start({ phone: PHONE, locale: 'en' });
      fail = true;
      await expect(svc.start({ phone: PHONE, locale: 'en' })).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
      await expect(svc.start({ phone: PHONE, locale: 'en' })).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
      expect(await countNow(repo, clock, PHONE)).toBe(3);
      await expect(svc.start({ phone: PHONE, locale: 'en' })).rejects.toMatchObject({ code: 'RATE_LIMITED' });
      expect(await countNow(repo, clock, PHONE)).toBe(3);
    });

    it(`${name}: a start the leg refuses (unlisted country, malformed, daily cap, hourly ceiling) is not counted, and one the leg could not send is`, async () => {
      const PHONE = fresh();
      for (const code of ['OTP_DESTINATION_UNSUPPORTED', 'OTP_DESTINATION_INVALID', 'OTP_REFUSED', 'OTP_SATURATED'] as const) {
        const own = fresh();
        const clock = fixedClock() as AdvanceableClock;
        const repo = await make();
        const port = new AuthSimulator(clock);
        port.startOtp = refusal(code);
        const svc = new OtpService(port, repo, clock);
        for (let i = 0; i < 5; i++) await expect(svc.start({ phone: own, locale: 'en' }), code).rejects.toBeInstanceOf(Error);
        expect(await countNow(repo, clock, own), code).toBe(0);
        // five refusals did not throttle the phone: a working leg answers the next start
        port.startOtp = new AuthSimulator(clock).startOtp.bind(new AuthSimulator(clock));
        await svc.start({ phone: own, locale: 'en' });
      }
      const clock = fixedClock() as AdvanceableClock;
      const repo = await make();
      const port = new AuthSimulator(clock);
      port.startOtp = refusal('PROVIDER_UNAVAILABLE');
      const svc = new OtpService(port, repo, clock);
      for (let i = 0; i < 3; i++) await expect(svc.start({ phone: PHONE, locale: 'en' })).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
      expect(await countNow(repo, clock, PHONE)).toBe(3);
    });

    it(`${name}: parallel starts of one phone still never pass the cap of three, and refused ones leave no rows behind`, async () => {
      const PHONE = fresh();
      const clock = fixedClock() as AdvanceableClock;
      const repo = await make();
      const port = new AuthSimulator(clock);
      let asked = 0;
      const real = port.startOtp.bind(port);
      port.startOtp = async (phone: string) => (asked++, real(phone));
      const svc = new OtpService(port, repo, clock);
      const results = await Promise.allSettled(Array.from({ length: 16 }, () => svc.start({ phone: PHONE, locale: 'en' })));
      const sent = results.filter((r) => r.status === 'fulfilled').length;
      expect(sent).toBeLessThanOrEqual(3);
      expect(asked).toBe(sent);
      expect(await countNow(repo, clock, PHONE)).toBe(sent); // every refused start took its own row back
      for (const r of results) if (r.status === 'rejected') expect(r.reason).toMatchObject({ code: 'RATE_LIMITED' });
    });

    it(`${name}: when taking a refused start's row back fails, the refusal is still the answer and the row still counts`, async () => {
      const PHONE = fresh();
      const clock = fixedClock() as AdvanceableClock;
      const repo = await make();
      const svc = new OtpService(new AuthSimulator(clock), repo, clock);
      for (let i = 0; i < 3; i++) await svc.start({ phone: PHONE, locale: 'en' });
      const real = repo.removeOtpStart.bind(repo);
      repo.removeOtpStart = async () => Promise.reject(new Error('db down'));
      try {
        await expect(svc.start({ phone: PHONE, locale: 'en' })).rejects.toMatchObject({ code: 'RATE_LIMITED' });
      } finally {
        repo.removeOtpStart = real;
      }
      expect(await countNow(repo, clock, PHONE)).toBe(4);
    });
  }
});

// T-1700: a number whose country the leg does not serve answers its own error, and a malformed number keeps the generic one. Neither says
// what the list holds.
describe('OtpService destination answers (T-1700)', () => {
  const UNSUPPORTED = new AuthError('OTP_DESTINATION_UNSUPPORTED', 'The phone number is not supported');
  const INVALID = new AuthError('OTP_DESTINATION_INVALID', 'The phone number is not valid');

  it('an unsupported country is VALIDATION_FAILED with field phone and reason phone_unsupported, in one fixed text with no number, list or prefix', async () => {
    const { port, svc } = setup();
    port.startOtp = async () => Promise.reject(UNSUPPORTED);
    const e = (await svc.start({ phone: '+447911123456', locale: 'en' }).catch((x: unknown) => x)) as DomainError;
    expect(e).toBeInstanceOf(DomainError);
    expect(e).toMatchObject({ code: 'VALIDATION_FAILED', message: 'Phone number not supported', extra: { field: 'phone', reason: 'phone_unsupported' } });
    const body = JSON.stringify(e.toProblem('trace-1'));
    for (const leak of ['+44', '4479', '+972', '+1', 'allow', 'prefix', 'countr']) expect(body.toLowerCase(), leak).not.toContain(leak.toLowerCase());
    expect(Object.keys(e.extra).sort()).toEqual(['field', 'reason']);
  });

  it('a malformed number keeps the generic validation error: the service check and the leg check read the same, with no reason', async () => {
    const { port, svc } = setup();
    const own = (await svc.start({ phone: '0501234567', locale: 'en' }).catch((x: unknown) => x)) as DomainError;
    port.startOtp = async () => Promise.reject(INVALID);
    const leg = (await svc.start({ phone: '+972501234567', locale: 'en' }).catch((x: unknown) => x)) as DomainError;
    for (const e of [own, leg]) {
      expect(e).toMatchObject({ code: 'VALIDATION_FAILED', message: 'Phone must be E.164' });
      expect(e.extra).toEqual({});
    }
    expect(own.toProblem('t')).toEqual(leg.toProblem('t'));
  });

  it('the unsupported answer differs from the malformed one, and neither is the rate-limit text a throttled or capped phone reads', async () => {
    const { port, svc } = setup();
    port.startOtp = async () => Promise.reject(UNSUPPORTED);
    const unsupported = (await svc.start({ phone: '+447911123456', locale: 'en' }).catch((x: unknown) => x)) as DomainError;
    port.startOtp = async () => Promise.reject(new AuthError('OTP_REFUSED', 'x'));
    const capped = (await svc.start({ phone: '+447911123456', locale: 'en' }).catch((x: unknown) => x)) as DomainError;
    expect(unsupported.code).toBe('VALIDATION_FAILED');
    expect(capped.code).toBe('RATE_LIMITED');
    expect(unsupported.message).not.toBe(capped.message);
  });

  it('a saturated leg is PROVIDER_UNAVAILABLE with the provider text, like a failed send', async () => {
    const { port, svc } = setup();
    port.startOtp = async () => Promise.reject(new AuthError('OTP_SATURATED', 'x'));
    await expect(svc.start({ phone: '+972501234567', locale: 'en' })).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE', message: 'SMS provider unavailable' });
  });
});
