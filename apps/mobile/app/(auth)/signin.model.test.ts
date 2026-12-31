// TST-AUTH-001 (REQ-AUTH-001): phone + 6-digit OTP (5 attempts, 5-minute expiry) then immediate passkey enrolment.
// TST-AUTH-002 (REQ-AUTH-002): passkey is the default sign-in; OTP appears only behind "Can't use passkey?".
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, type ApiProblem as SdkProblem } from '@zuz/sdk';
import type { AuthApi, MyConsents, OtpPurpose, SocialApi } from '../../src/api.ts';
import type { BrowserAnswer, BrowserSignIn } from '../../src/browser-sign-in.ts';
import { COPY } from '../../src/i18n.ts';
import { memoryRouter } from '../../src/navigation.ts';
import { fakeAuthenticator } from '../../src/passkeys.ts';
import { memorySession } from '../../src/session.ts';
import { createConsentGate } from '../../src/consent.ts';
import { createSignInModel, isE164 } from './signin.model.ts';

class ApiProblem extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, status: number) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

function fakeAuthApi(opts: { otpCode?: string; attempts?: number; fail?: 'locked' | 'rate_limited' | 'phone_unsupported' | 'validation'; restricted?: boolean } = {}) {
  const calls: string[] = [];
  /** Every registerPasskey input exactly as the model sent it, so a test can see which keys were present. */
  const inputs: Parameters<AuthApi['registerPasskey']>[0][] = [];
  const registered: { purpose: OtpPurpose; response: boolean; referralCode: string | undefined }[] = [];
  let attemptsLeft = opts.attempts ?? 5;
  const tokens = (purpose: OtpPurpose | 'passkey') => ({
    accessToken: `at-${purpose}`,
    refreshToken: 'rt',
    accessExpiresAt: '2026-11-01T09:10:00Z',
    ...(opts.restricted || purpose === 'recovery' ? { restrictedUntil: '2026-11-02T09:00:00Z' } : {}),
  });
  let lastPurpose: OtpPurpose = 'register';
  const api: AuthApi = {
    async startOtp({ phone }) {
      calls.push(`startOtp:${phone}`);
      if (opts.fail === 'rate_limited') throw new ApiProblem('RATE_LIMITED', 429);
      if (opts.fail === 'phone_unsupported') throw new ApiError(422, { type: 'about:blank', title: 'Validation failed', status: 422, code: 'VALIDATION_FAILED', detail: 'Phone number not supported', field: 'phone', reason: 'phone_unsupported' } as SdkProblem);
      if (opts.fail === 'validation') throw new ApiError(422, { type: 'about:blank', title: 'Validation failed', status: 422, code: 'VALIDATION_FAILED', detail: 'Phone must be E.164' } as SdkProblem);
      return { otpId: 'otp-1', expiresAt: '2026-11-01T09:05:00Z', attemptsAllowed: 5 };
    },
    async verifyOtp({ otpId, code, purpose }) {
      calls.push(`verifyOtp:${otpId}:${code}:${purpose}`);
      lastPurpose = purpose;
      if (code === (opts.otpCode ?? '123456')) return { verified: true, attemptsLeft, otpSessionToken: 'otp-session' };
      attemptsLeft -= 1;
      if (attemptsLeft <= 0) throw new ApiProblem('RATE_LIMITED', 429);
      return { verified: false, attemptsLeft };
    },
    async registerPasskey(input) {
      const { purpose, response, referralCode } = input;
      inputs.push(input);
      registered.push({ purpose, response: response !== undefined, referralCode });
      calls.push(`registerPasskey:${purpose}:${response ? 'response' : 'options'}`);
      return response ? { credentialId: 'cred-1', tokens: tokens(lastPurpose) } : { options: { challenge: 'c1' } as unknown as Record<string, never> };
    },
    async authenticatePasskey({ response }) {
      calls.push(`authenticatePasskey:${response ? 'response' : 'options'}`);
      if (opts.fail === 'locked') throw new ApiProblem('FORBIDDEN', 403);
      return response ? { tokens: tokens('passkey') } : { options: { challenge: 'a1' } as unknown as Record<string, never> };
    },
  };
  return { api, calls, registered, inputs };
}

const now = () => new Date('2026-11-01T09:00:00Z');

function setup(opts: Parameters<typeof fakeAuthApi>[0] = {}, authenticator = fakeAuthenticator(), referralCode?: string, deviceName?: string) {
  const { api, calls, registered, inputs } = fakeAuthApi(opts);
  const session = memorySession('test-install');
  const router = memoryRouter('/sign-in');
  const model = createSignInModel({ api, authenticator, session, router, now, locale: 'en', ...(referralCode !== undefined ? { referralCode } : {}), ...(deviceName !== undefined ? { deviceName } : {}) });
  return { model, calls, registered, inputs, session, router, authenticator };
}

describe('M03 sign-in: passkey first (TST-AUTH-002)', () => {
  it('opens on the passkey prompt with no OTP field, only "Can\'t use passkey?"', () => {
    const { model } = setup();
    expect(model.store.get().mode).toBe('passkey');
    expect(model.store.get().phone).toBe('');
  });

  it('signs in with the passkey in two round trips and lands on home', async () => {
    const { model, calls, session, router, authenticator } = setup();
    await model.signInWithPasskey();
    expect(calls).toEqual(['authenticatePasskey:options', 'authenticatePasskey:response']);
    expect(authenticator.calls).toEqual(['get']);
    expect(session.accessToken()).toBe('at-passkey');
    expect(router.current()).toBe('/');
  });

  it('a cancelled or missing passkey shows the reason and keeps the OTP path behind the recovery link', async () => {
    const cancelled = setup({}, fakeAuthenticator({ get: 'cancel' }));
    await cancelled.model.signInWithPasskey();
    expect(cancelled.model.store.get()).toMatchObject({ mode: 'passkey', error: 'signin.error.cancelled' });
    const none = setup({}, fakeAuthenticator({ get: 'none' }));
    await none.model.signInWithPasskey();
    expect(none.model.store.get()).toMatchObject({ mode: 'passkey', error: 'signin.error.noPasskey' });
    none.model.cantUsePasskey();
    expect(none.model.store.get()).toMatchObject({ mode: 'recovery', error: undefined });
  });

  it('a locked account says so instead of leaking why', async () => {
    const { model } = setup({ fail: 'locked' });
    await model.signInWithPasskey();
    expect(model.store.get().error).toBe('signin.error.locked');
  });

  it.each(['register', 'recovery'] as const)('a new passkey (%s) carries the device name on both requests, and with no model neither has the key (T-1254, T-2202)', async (purpose) => {
    for (const name of ['iPhone 15', undefined]) {
      const m = setup({}, fakeAuthenticator(), undefined, name);
      if (purpose === 'register') m.model.startSignUp();
      else m.model.cantUsePasskey();
      m.model.setPhone('+972501234567');
      await m.model.sendCode();
      m.model.setCode('123456');
      await m.model.submitCode();
      await m.model.createPasskey();
      // A recovery asks once more, after the code, whether it is a first sign-in (T-2303).
      const steps = purpose === 'recovery' ? [false, false, true] : [false, true];
      expect(m.inputs.map((i) => [i.purpose, i.response !== undefined])).toEqual(steps.map((response) => [purpose, response]));
      // The server takes the name from the request that brings the response.
      expect(m.inputs.map((i) => ('deviceName' in i ? i.deviceName : 'no key'))).toEqual(steps.map(() => name ?? 'no key'));
    }
  });

  it('recovery sign-in ends in a passkey enrolment and surfaces the 24 h hold', async () => {
    const { model, session, calls } = setup();
    model.cantUsePasskey();
    model.setPhone('+972501234567');
    await model.sendCode();
    expect(model.store.get()).toMatchObject({ mode: 'verify', purpose: 'recovery', attemptsLeft: 5 });
    model.setCode('123456');
    await model.submitCode();
    expect(model.store.get().mode).toBe('enrol');
    await model.createPasskey();
    expect(calls.slice(-2)).toEqual(['registerPasskey:recovery:options', 'registerPasskey:recovery:response']);
    expect(session.restrictedUntil()).toBe('2026-11-02T09:00:00Z');
    expect(model.store.get()).toMatchObject({ mode: 'done', recoveryHold: true });
  });
});

describe('M03 sign-up: phone + OTP + passkey (TST-AUTH-001)', () => {
  it('validates the phone before sending anything', async () => {
    const { model, calls } = setup();
    model.startSignUp();
    model.setPhone('0501234567');
    await model.sendCode();
    expect(calls).toEqual([]);
    expect(model.store.get().error).toBe('signin.phone.invalid');
    expect(isE164('+972501234567')).toBe(true);
    expect(isE164('+1')).toBe(false);
  });

  it('a correct code enrols a passkey immediately and the account is active', async () => {
    const { model, calls, session, router } = setup();
    model.startSignUp();
    model.setPhone('+972501234567');
    await model.sendCode();
    expect(model.store.get()).toMatchObject({ mode: 'verify', purpose: 'register', expiresAt: '2026-11-01T09:05:00Z' });
    model.setCode('12345');
    await model.submitCode();
    expect(calls.filter((c) => c.startsWith('verifyOtp'))).toEqual([]);
    model.setCode('123456');
    await model.submitCode();
    expect(session.otpSession()).toBe('otp-session');
    expect(model.store.get().mode).toBe('enrol');
    await model.createPasskey();
    expect(calls.slice(-2)).toEqual(['registerPasskey:register:options', 'registerPasskey:register:response']);
    expect(session.accessToken()).toBe('at-register');
    expect(session.otpSession()).toBeUndefined();
    expect(model.store.get()).toMatchObject({ mode: 'done', recoveryHold: false });
    expect(router.current()).toBe('/');
  });

  it('counts down 5 attempts, then locks the number', async () => {
    const { model } = setup({ attempts: 2 });
    model.startSignUp();
    model.setPhone('+972501234567');
    await model.sendCode();
    model.setCode('000000');
    await model.submitCode();
    expect(model.store.get()).toMatchObject({ attemptsLeft: 1, error: 'verify.wrong', code: '' });
    model.setCode('000000');
    await model.submitCode();
    expect(model.store.get()).toMatchObject({ mode: 'locked', error: 'verify.locked' });
  });

  it('an expired code (5 minutes) is refused locally and offers a resend', async () => {
    const { api } = fakeAuthApi();
    let clock = new Date('2026-11-01T09:00:00Z');
    const model = createSignInModel({ api, authenticator: fakeAuthenticator(), session: memorySession('test-install'), router: memoryRouter(), now: () => clock, locale: 'en' });
    model.startSignUp();
    model.setPhone('+972501234567');
    await model.sendCode();
    clock = new Date('2026-11-01T09:05:01Z');
    model.setCode('123456');
    await model.submitCode();
    expect(model.store.get()).toMatchObject({ mode: 'verify', error: 'verify.expired' });
    await model.resendCode();
    expect(model.store.get()).toMatchObject({ error: undefined, attemptsLeft: 5 });
  });

  it('a cancelled passkey creation can be retried without a new OTP', async () => {
    const auth = fakeAuthenticator({ create: 'cancel' });
    const { model, calls } = setup({}, auth);
    model.startSignUp();
    model.setPhone('+972501234567');
    await model.sendCode();
    model.setCode('123456');
    await model.submitCode();
    await model.createPasskey();
    expect(model.store.get()).toMatchObject({ mode: 'enrol', error: 'verify.passkey.failed' });
    expect(calls.filter((c) => c.startsWith('startOtp'))).toHaveLength(1);
  });

  it('rate limiting on OTP start is explained, not retried', async () => {
    const { model } = setup({ fail: 'rate_limited' });
    model.startSignUp();
    model.setPhone('+972501234567');
    await model.sendCode();
    expect(model.store.get()).toMatchObject({ mode: 'signup', error: 'signin.error.rateLimited' });
  });
});

describe('a phone number the service does not send to (T-1700)', () => {
  it('shows its own copy, stays on the phone step and sends no code', async () => {
    const { model, calls } = setup({ fail: 'phone_unsupported' });
    model.startSignUp();
    model.setPhone('+447911123456');
    await model.sendCode();
    expect(model.store.get()).toMatchObject({ mode: 'signup', busy: false, error: 'signin.error.phoneUnsupported' });
    expect(model.store.get().otpId).toBeUndefined();
    expect(calls.filter((c) => c.startsWith('startOtp'))).toHaveLength(1);
  });

  it('the same on the recovery path, and a plain validation error keeps the generic copy', async () => {
    const r = setup({ fail: 'phone_unsupported' });
    r.model.cantUsePasskey();
    r.model.setPhone('+447911123456');
    await r.model.sendCode();
    expect(r.model.store.get()).toMatchObject({ mode: 'recovery', error: 'signin.error.phoneUnsupported' });
    const g = setup({ fail: 'validation' });
    g.model.startSignUp();
    g.model.setPhone('+972501234567');
    await g.model.sendCode();
    expect(g.model.store.get()).toMatchObject({ mode: 'signup', error: 'common.error.generic' });
  });

  it('the copy exists in English and Hebrew, names no country and no number, and differs from the generic and rate-limit lines', async () => {
    const { COPY } = await import('../../src/i18n.ts');
    for (const lang of ['en', 'he'] as const) {
      const text = COPY[lang]['signin.error.phoneUnsupported'];
      expect(text, lang).toBeTruthy();
      expect(text).not.toBe(COPY[lang]['common.error.generic']);
      expect(text).not.toBe(COPY[lang]['signin.error.rateLimited']);
      expect(text).not.toMatch(/\+|\d|Israel|ישראל|U\.?S|ארה/);
    }
    expect(/[\u0590-\u05FF]/.test(COPY.he['signin.error.phoneUnsupported'])).toBe(true);
  });
});

describe('the terms come before home (T-0062)', () => {
  const owing: MyConsents = { accepted: [], pending: [] };
  async function signUp(mine: () => Promise<MyConsents>) {
    const { api } = fakeAuthApi();
    const session = memorySession('test-install');
    const router = memoryRouter('/sign-in');
    const gate = createConsentGate();
    const model = createSignInModel({ api, authenticator: fakeAuthenticator(), session, router, now, locale: 'en', legal: { mine }, gate });
    model.startSignUp();
    model.setPhone('+972501234567');
    await model.sendCode();
    model.setCode('123456');
    await model.submitCode();
    await model.createPasskey();
    await new Promise((r) => setTimeout(r, 0));
    return { router, session, gate };
  }

  it('a new account goes to the consent screen (and so before KYC), which returns to home', async () => {
    const pending = [{ docKey: 'terms', version: 1, title: { en: 't', he: 't' }, body: { en: 'b', he: 'b' }, hash: 'h', material: true, effectiveAt: '2026-11-01T00:00:00Z', reason: 'first' }] as MyConsents['pending'];
    const { router, session, gate } = await signUp(async () => ({ ...owing, pending }));
    expect(session.accessToken()).toBe('at-register');
    expect(gate.get().pending).toBe(true);
    expect(router.current()).toBe('/(auth)/consent?returnTo=%2F');
  });

  it('a member who owes nothing goes straight home', async () => {
    const { router, gate } = await signUp(async () => owing);
    expect(router.current()).toBe('/');
    expect(gate.get().pending).toBe(false);
  });

  it('a check that fails still routes to the consent screen and holds the gate', async () => {
    const { router, gate } = await signUp(async () => {
      throw new TypeError('offline');
    });
    expect(router.current()).toBe('/(auth)/consent?returnTo=%2F');
    expect(gate.get().pending).toBe(true);
  });
});

describe('the profile step sits between consent and home (T-1102)', () => {
  const pending = [{ docKey: 'terms', version: 1, title: { en: 't', he: 't' }, body: { en: 'b', he: 'b' }, hash: 'h', material: true, effectiveAt: '2026-11-01T00:00:00Z', reason: 'first' }] as MyConsents['pending'];
  const unset = { category: null, program: null, israelConnection: null, updatedAt: null } as const;
  async function signUp(mine: () => Promise<MyConsents>, get: () => Promise<typeof unset | { category: 'other'; program: null; israelConnection: null; updatedAt: string }>) {
    const { api } = fakeAuthApi();
    const router = memoryRouter('/sign-in');
    const gate = createConsentGate();
    const model = createSignInModel({ api, authenticator: fakeAuthenticator(), session: memorySession('test-install'), router, now, locale: 'en', legal: { mine }, gate, profile: { get } });
    model.startSignUp();
    model.setPhone('+972501234567');
    await model.sendCode();
    model.setCode('123456');
    await model.submitCode();
    await model.createPasskey();
    await new Promise((r) => setTimeout(r, 0));
    return { router, history: router.history, gate };
  }

  it('owing nothing and unset: the profile step comes before home', async () => {
    const { router } = await signUp(async () => ({ accepted: [], pending: [] }), async () => unset);
    expect(router.current()).toBe('/(auth)/profile?returnTo=%2F');
  });

  it('owing a consent: consent first, and its return goes to the profile step, which then returns home', async () => {
    const { router, gate } = await signUp(async () => ({ accepted: [], pending }), async () => unset);
    expect(gate.get().pending).toBe(true);
    expect(router.current()).toBe('/(auth)/consent?returnTo=%2F(auth)%2Fprofile%3FreturnTo%3D%252F');
  });

  it('flag off, profile set or the check failing: straight home, the profile call never blocks sign-in', async () => {
    for (const get of [async () => Promise.reject(Object.assign(new Error('off'), { status: 404, code: 'FEATURE_OFF' })), async () => ({ category: 'other' as const, program: null, israelConnection: null, updatedAt: 'x' }), async () => Promise.reject(new TypeError('offline'))]) {
      const { router } = await signUp(async () => ({ accepted: [], pending: [] }), get);
      expect(router.current()).toBe('/');
    }
  });

  it('no redirect loop: the sign-in model routes once, and the profile step returns to a route that is not itself', async () => {
    const { history } = await signUp(async () => ({ accepted: [], pending: [] }), async () => unset);
    expect(history.filter((h) => h.startsWith('/(auth)/profile'))).toHaveLength(1);
  });
});

describe('M03 sign-up: an optional referral code (T-1110)', () => {
  const signUpTo = async (m: ReturnType<typeof setup>) => {
    m.model.startSignUp();
    m.model.setPhone('+972501234567');
    await m.model.sendCode();
    m.model.setCode('123456');
    await m.model.submitCode();
  };

  it('sends nothing when no code was typed or linked', async () => {
    const m = setup();
    await signUpTo(m);
    await m.model.createPasskey();
    expect(m.registered).toEqual([
      { purpose: 'register', response: false, referralCode: undefined },
      { purpose: 'register', response: true, referralCode: undefined },
    ]);
  });

  it('sends a typed code on the step that creates the account only, cleaned of spaces and case', async () => {
    const m = setup();
    m.model.startSignUp();
    m.model.setReferralCode(' abcd 2345 ');
    expect(m.model.store.get().referralCode).toBe('ABCD2345');
    await signUpTo(m);
    expect(m.model.store.get().referralCode).toBe('ABCD2345');
    await m.model.createPasskey();
    expect(m.registered.map((r) => [r.response, r.referralCode])).toEqual([
      [false, undefined],
      [true, 'ABCD2345'],
    ]);
    expect(m.model.store.get().mode).toBe('done');
  });

  it('starts with the code a link carried, keeps it when the member steps back, and a hyphen is kept for the server to read', async () => {
    const m = setup({}, fakeAuthenticator(), 'wxyz-2345');
    expect(m.model.store.get().referralCode).toBe('WXYZ-2345');
    m.model.startSignUp();
    m.model.backToPasskey();
    expect(m.model.store.get().referralCode).toBe('WXYZ-2345');
    m.model.startSignUp();
    await signUpTo(m);
    await m.model.createPasskey();
    expect(m.registered.at(-1)).toEqual({ purpose: 'register', response: true, referralCode: 'WXYZ-2345' });
  });

  it('never sends a code on a recovery, even one that was typed', async () => {
    const m = setup({}, fakeAuthenticator(), 'ABCD2345');
    m.model.cantUsePasskey();
    m.model.setPhone('+972501234567');
    await m.model.sendCode();
    m.model.setCode('123456');
    await m.model.submitCode();
    await m.model.createPasskey();
    expect(m.registered.every((r) => r.purpose === 'recovery' && r.referralCode === undefined)).toBe(true);
  });

  it('keeps an over-long entry to 12 characters and treats a blank as no code', async () => {
    const m = setup();
    m.model.setReferralCode('A'.repeat(80));
    expect(m.model.store.get().referralCode).toHaveLength(12);
    m.model.setReferralCode('   ');
    expect(m.model.store.get().referralCode).toBe('');
    await signUpTo(m);
    await m.model.createPasskey();
    expect(m.registered.at(-1)?.referralCode).toBeUndefined();
  });

  it('a failed sign-up shows no sign of whether the code was known: the same error path as any other failure', async () => {
    const m = setup({}, fakeAuthenticator({ create: 'cancel' }), 'ZZZZZZZZ');
    await signUpTo(m);
    await m.model.createPasskey();
    expect(m.model.store.get().error).toBe('verify.passkey.failed');
    expect(JSON.stringify(m.model.store.get().error)).not.toContain('ZZZZ');
  });
});

describe('M03 sign-up: the referral field follows the link code (T-1712)', () => {
  const build = (referralCode?: string) => {
    const { api, registered } = fakeAuthApi();
    const model = createSignInModel({ api, authenticator: fakeAuthenticator(), session: memorySession('test-install'), router: memoryRouter('/sign-in'), now, locale: 'en', ...(referralCode !== undefined ? { referralCode } : {}) });
    return { model, registered };
  };
  const shown = (m: ReturnType<typeof build>) => m.model.store.get().referralFieldShown;

  it('is hidden when the link carried no code', () => {
    const m = build();
    expect(shown(m)).toBe(false);
    m.model.startSignUp();
    expect(shown(m)).toBe(false);
  });

  it('is shown and prefilled when the link carried a code', () => {
    const m = build('wxyz-2345');
    expect(shown(m)).toBe(true);
    expect(m.model.store.get().referralCode).toBe('WXYZ-2345');
    m.model.startSignUp();
    expect(shown(m)).toBe(true);
  });

  it('a link with a blank code carries nothing: the field stays hidden', () => {
    const m = build('   ');
    expect(shown(m)).toBe(false);
    expect(m.model.store.get().referralCode).toBe('');
  });

  it('keeps the field for a linked code when the member steps back or takes the recovery path', () => {
    const m = build('ABCD2345');
    m.model.startSignUp();
    m.model.backToPasskey();
    expect(shown(m)).toBe(true);
    m.model.cantUsePasskey();
    expect(shown(m)).toBe(true);
    const none = build();
    none.model.startSignUp();
    none.model.backToPasskey();
    expect(shown(none)).toBe(false);
  });

  it('a linked code the member edits is sent on the step that creates the account', async () => {
    const m = build('ABCD2345');
    m.model.startSignUp();
    m.model.setReferralCode('zzzz 9999');
    m.model.setPhone('+972501234567');
    await m.model.sendCode();
    m.model.setCode('123456');
    await m.model.submitCode();
    await m.model.createPasskey();
    expect(m.registered.at(-1)).toEqual({ purpose: 'register', response: true, referralCode: 'ZZZZ9999' });
  });
});

describe('M03 sign-up: the referral field also follows the public growth.referral answer (T-1716)', () => {
  const flush = async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  };
  const build = (probe: (() => Promise<boolean>) | undefined, referralCode?: string) => {
    const { api, registered } = fakeAuthApi();
    const model = createSignInModel({ api, authenticator: fakeAuthenticator(), session: memorySession('test-install'), router: memoryRouter('/sign-in'), now, locale: 'en', ...(probe ? { referralFlag: probe } : {}), ...(referralCode !== undefined ? { referralCode } : {}) });
    return { model, registered };
  };
  const shown = (m: ReturnType<typeof build>) => m.model.store.get().referralFieldShown;
  afterEach(() => vi.useRealTimers());

  it('flag on, no link code: the field is shown once the answer arrives, empty', async () => {
    const probe = vi.fn(async () => true);
    const m = build(probe);
    expect(shown(m)).toBe(false);
    await flush();
    expect(shown(m)).toBe(true);
    expect(m.model.store.get().referralCode).toBe('');
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it('flag on, link code present: shown at once and prefilled, and the answer changes nothing else', async () => {
    const m = build(async () => true, 'abcd2345');
    expect(shown(m)).toBe(true);
    await flush();
    expect(shown(m)).toBe(true);
    expect(m.model.store.get().referralCode).toBe('ABCD2345');
  });

  it('flag off, link code present: shown (the link wins)', async () => {
    const m = build(async () => false, 'abcd2345');
    await flush();
    expect(shown(m)).toBe(true);
  });

  it('flag off, no link code: hidden', async () => {
    const m = build(async () => false);
    await flush();
    expect(shown(m)).toBe(false);
  });

  it('a failed read falls back to the link code alone: hidden without a code, shown with one, and no error reaches the screen', async () => {
    const none = build(async () => Promise.reject(new Error('offline')));
    await flush();
    expect(shown(none)).toBe(false);
    expect(none.model.store.get().error).toBeUndefined();
    const linked = build(async () => Promise.reject(new Error('offline')), 'abcd2345');
    await flush();
    expect(shown(linked)).toBe(true);
  });

  it('a probe that throws at once is the same as a failed read', async () => {
    const m = build(() => {
      throw new Error('no status api');
    });
    await flush();
    expect(shown(m)).toBe(false);
  });

  it('a slow read never blocks the model, and an answer that comes after the wait is ignored', async () => {
    vi.useFakeTimers();
    let answer: (v: boolean) => void = () => undefined;
    const m = build(() => new Promise<boolean>((r) => (answer = r)));
    m.model.startSignUp();
    expect(m.model.store.get().mode).toBe('signup');
    await vi.advanceTimersByTimeAsync(3001);
    answer(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(shown(m)).toBe(false);
  });

  it('the answer is kept when the member steps back to the passkey prompt, and nothing is read twice', async () => {
    const probe = vi.fn(async () => true);
    const m = build(probe);
    await flush();
    m.model.startSignUp();
    m.model.backToPasskey();
    expect(shown(m)).toBe(true);
    m.model.cantUsePasskey();
    expect(shown(m)).toBe(true);
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it('what is sent at sign-up is unchanged: an empty field sends no code, a typed code is sent', async () => {
    const m = build(async () => true);
    await flush();
    m.model.startSignUp();
    m.model.setPhone('+972501234567');
    await m.model.sendCode();
    m.model.setCode('123456');
    await m.model.submitCode();
    await m.model.createPasskey();
    expect(m.registered.at(-1)).toEqual({ purpose: 'register', response: true, referralCode: undefined });
    const typed = build(async () => true);
    await flush();
    typed.model.startSignUp();
    typed.model.setReferralCode('wxyz 2345');
    typed.model.setPhone('+972501234567');
    await typed.model.sendCode();
    typed.model.setCode('123456');
    await typed.model.submitCode();
    await typed.model.createPasskey();
    expect(typed.registered.at(-1)).toEqual({ purpose: 'register', response: true, referralCode: 'WXYZ2345' });
  });
});

describe('continue with Apple or Google (T-1919, TST-AUTH-004)', () => {
  const PAIR = { accessToken: 'at-social', refreshToken: 'rt-social', accessExpiresAt: '2026-11-01T09:10:00Z' };
  const code = { status: 'code', code: 'CODE', verifier: 'VERIFIER' } as const;
  const problem = (error: string, status: number) => () => Promise.reject(new ApiProblem(error, status));
  const flush = () => new Promise((r) => setTimeout(r, 0));

  /** The browser runs `begin` and then answers what the test says, or waits for `answer`. */
  function socialSetup(o: { list?: () => Promise<unknown>; back?: BrowserAnswer | 'waits'; start?: () => Promise<never>; exchange?: () => Promise<{ tokens: typeof PAIR & { restrictedUntil?: string } }>; noBrowser?: boolean; deps?: Partial<Parameters<typeof createSignInModel>[0]> } = {}) {
    const calls: unknown[] = [];
    const waiting: ((a: BrowserAnswer) => void)[] = [];
    const social = {
      providers: async () => (calls.push('providers'), (o.list ?? (async () => ({ providers: ['apple', 'google'] })))()),
      start: async (i: unknown) => (calls.push(['start', i]), o.start ? o.start() : { url: 'https://provider.example/a', expiresAt: '2026-11-01T09:10:00Z' }),
      exchange: async (i: unknown) => (calls.push(['exchange', i]), o.exchange ? o.exchange() : { tokens: PAIR }),
    } as unknown as SocialApi;
    const ended = vi.fn();
    const browser: BrowserSignIn = {
      async run(begin) {
        calls.push(['open', await begin('CHALLENGE')]);
        return o.back === 'waits' ? new Promise((r) => void waiting.push(r)) : (o.back ?? code);
      },
      end: ended,
    };
    const auth = fakeAuthApi();
    const session = memorySession('test-install');
    const router = memoryRouter('/sign-in');
    const model = createSignInModel({ api: auth.api, authenticator: fakeAuthenticator(), session, router, now, locale: 'en', social, ...(o.noBrowser ? {} : { browser }), ...o.deps });
    return { model, calls, waiting, ended, session, router, state: () => model.store.get() };
  }
  const ready = async (o?: Parameters<typeof socialSetup>[0]) => {
    const s = socialSetup(o);
    await flush();
    return s;
  };

  it('offers both when the API lists both, in whatever order', async () => {
    const s = socialSetup();
    expect(s.state().socialOffered).toBe(false);
    await flush();
    expect(s.state().socialOffered).toBe(true);
    expect((await ready({ list: async () => ({ providers: ['google', 'apple'] }) })).state().socialOffered).toBe(true);
  });

  it('offers neither for an empty list, one provider, a failed or malformed list', async () => {
    const lists = [async () => ({ providers: [] }), async () => ({ providers: ['apple'] }), async () => ({ providers: ['google'] }), async () => ({}), problem('FEATURE_OFF', 404), () => { throw new Error('offline'); }];
    for (const list of lists) {
      const s = await ready({ list });
      expect(s.state()).toMatchObject({ socialOffered: false, mode: 'passkey' });
      expect(s.state().error).toBeUndefined();
      await s.model.continueWith('apple');
      expect(s.calls).toEqual(['providers']);
    }
  });

  it('a build with no browser offers neither and does not ask', async () => {
    const s = await ready({ noBrowser: true });
    expect(s.state().socialOffered).toBe(false);
    await s.model.continueWith('google');
    expect(s.calls).toEqual([]);
  });

  it.each(['apple', 'google'] as const)('signs in with %s: start, browser, exchange, each once, and the pair is stored', async (provider) => {
    const s = await ready();
    await s.model.continueWith(provider);
    expect(s.calls).toEqual(['providers', ['start', { provider, challenge: 'CHALLENGE' }], ['open', 'https://provider.example/a'], ['exchange', { code: 'CODE', verifier: 'VERIFIER' }]]);
    expect(s.session.current()).toEqual(PAIR);
    expect(s.router.current()).toBe('/');
    expect(s.state()).toMatchObject({ mode: 'done', error: undefined, socialRunning: undefined, recoveryHold: false });
    expect(JSON.stringify(s.state())).not.toMatch(/CODE|VERIFIER|CHALLENGE/);
  });

  it('goes on as after a passkey: an owed consent, then the profile step', async () => {
    const owed = [{ docKey: 'terms', version: 1, title: { en: 't', he: 't' }, body: { en: 'b', he: 'b' }, hash: 'h', material: true, effectiveAt: '2026-11-01T00:00:00Z', reason: 'first' }] as MyConsents['pending'];
    const profile = { get: async () => ({ category: null, program: null, israelConnection: null, updatedAt: null }) };
    for (const [pending, path] of [[owed, '/(auth)/consent?returnTo=%2F(auth)%2Fprofile%3FreturnTo%3D%252F'], [[], '/(auth)/profile?returnTo=%2F']] as const) {
      const at: string[] = [];
      for (const way of ['passkey', 'social'] as const) {
        const s = await ready({ deps: { legal: { mine: async () => ({ accepted: [], pending: [...pending] }) }, gate: createConsentGate(), profile } });
        await (way === 'passkey' ? s.model.signInWithPasskey() : s.model.continueWith('google'));
        await flush();
        at.push(s.router.current());
      }
      expect(at).toEqual([path, path]);
    }
  });

  it('a held account keeps its hold', async () => {
    const until = '2026-11-02T09:00:00Z';
    const s = await ready({ exchange: async () => ({ tokens: { ...PAIR, restrictedUntil: until } }) });
    await s.model.continueWith('apple');
    expect(s.state()).toMatchObject({ mode: 'done', recoveryHold: true });
    expect(s.session.restrictedUntil()).toBe(until);
  });

  it('cancelled shows nothing; refused and unavailable each have their words; the passkey stays ready', async () => {
    for (const [status, error] of [['cancelled', undefined], ['refused', 'signin.social.refused'], ['unavailable', 'signin.social.unavailable']] as const) {
      const s = await ready({ back: { status } });
      await s.model.continueWith('apple');
      expect(s.state(), status).toMatchObject({ mode: 'passkey', busy: false, socialRunning: undefined, error, socialOffered: true });
      expect(s.calls.some((c) => Array.isArray(c) && c[0] === 'exchange'), status).toBe(false);
      await s.model.signInWithPasskey();
      expect(s.session.accessToken(), status).toBe('at-passkey');
    }
  });

  it('each answer of the API has its words, and nobody is signed in', async () => {
    const rows = [
      ['exchange', 'NOT_FOUND', 404, 'signin.social.notLinked'],
      ['exchange', 'UNAUTHENTICATED', 401, 'signin.social.refused'],
      ['exchange', 'VALIDATION_FAILED', 422, 'signin.social.refused'],
      ['exchange', 'FEATURE_OFF', 404, 'signin.social.unavailable'],
      ['start', 'FEATURE_OFF', 404, 'signin.social.unavailable'],
      ['start', 'PROVIDER_UNAVAILABLE', 503, 'signin.social.unavailable'],
      ['start', 'RATE_LIMITED', 429, 'signin.error.rateLimited'],
      ['exchange', 'RATE_LIMITED', 429, 'signin.error.rateLimited'],
      ['start', 'OTHER', 500, 'common.error.generic'],
    ] as const;
    for (const [at, name, status, error] of rows) {
      const s = await ready({ [at]: problem(name, status) });
      await s.model.continueWith('google');
      expect(s.state(), `${at} ${name}`).toMatchObject({ mode: 'passkey', busy: false, socialRunning: undefined, error });
      expect(s.session.accessToken(), `${at} ${name}`).toBeUndefined();
    }
  });

  it('two quick presses of one button start one flow', async () => {
    const s = await ready({ back: 'waits' });
    void s.model.continueWith('apple');
    void s.model.continueWith('apple');
    await flush();
    expect(s.state()).toMatchObject({ socialRunning: 'apple', busy: false });
    expect(s.waiting).toHaveLength(1);
  });

  it('the other button takes over, and what the first one brings is dropped', async () => {
    const s = await ready({ back: 'waits' });
    void s.model.continueWith('apple');
    await flush();
    const second = s.model.continueWith('google');
    await flush();
    s.waiting[0]!(code);
    await flush();
    expect(s.state().socialRunning).toBe('google');
    expect(s.session.accessToken()).toBeUndefined();
    s.waiting[1]!({ status: 'cancelled' });
    await second;
    expect(s.state()).toMatchObject({ socialRunning: undefined, error: undefined, mode: 'passkey' });
  });

  it('the passkey, a code or a new account ends an open flow, and its late answer signs nobody in', async () => {
    for (const leave of ['cantUsePasskey', 'startSignUp'] as const) {
      const s = await ready({ back: 'waits' });
      const flow = s.model.continueWith('apple');
      await flush();
      s.model[leave]();
      expect(s.ended, leave).toHaveBeenCalledTimes(1);
      s.waiting[0]!(code);
      await flow;
      expect(s.calls.some((c) => Array.isArray(c) && c[0] === 'exchange'), leave).toBe(false);
      expect(s.session.accessToken(), leave).toBeUndefined();
      expect(s.state(), leave).toMatchObject({ socialRunning: undefined, error: undefined });
      s.model.backToPasskey();
      expect(s.state(), leave).toMatchObject({ mode: 'passkey', socialOffered: true });
    }
    // The exchange is already out when the passkey is pressed: its pair does not replace the passkey's.
    let pair!: (v: { tokens: typeof PAIR }) => void;
    const s = await ready({ exchange: () => new Promise((r) => (pair = r)) });
    const flow = s.model.continueWith('google');
    await flush();
    await s.model.signInWithPasskey();
    pair({ tokens: PAIR });
    await flow;
    expect(s.session.accessToken()).toBe('at-passkey');
  });

  it('a flow that was ended shows no line, whether it is refused or fails later', async () => {
    const refused = await ready({ back: 'waits' });
    const first = refused.model.continueWith('apple');
    await flush();
    refused.model.startSignUp();
    refused.waiting[0]!({ status: 'refused' });
    await first;
    let fail!: (e: Error) => void;
    const failed = await ready({ start: () => new Promise((_, r) => (fail = r)) });
    const second = failed.model.continueWith('apple');
    await flush();
    failed.model.startSignUp();
    fail(new ApiProblem('PROVIDER_UNAVAILABLE', 503));
    await second;
    for (const s of [refused, failed]) {
      expect(s.state().mode).toBe('signup');
      expect(s.state().error).toBeUndefined();
    }
  });

  it('nothing starts while a passkey sign-in runs or away from the first step', async () => {
    const s = await ready();
    const passkey = s.model.signInWithPasskey();
    await s.model.continueWith('apple');
    await passkey;
    await s.model.continueWith('apple');
    const other = await ready();
    other.model.startSignUp();
    await other.model.continueWith('google');
    expect([s.calls, other.calls]).toEqual([['providers'], ['providers']]);
  });

  it('a new start of the app has no half state', async () => {
    const before = await ready({ back: 'waits' });
    void before.model.continueWith('apple');
    await flush();
    const next = (await ready()).state();
    expect(next).toMatchObject({ mode: 'passkey', busy: false, socialOffered: true });
    expect([next.socialRunning, next.error]).toEqual([undefined, undefined]);
  });

  it('the not-linked line says passkey first and Settings after, in both languages', () => {
    expect(COPY.en['signin.social.notLinked']).toMatch(/passkey.*Settings/);
    expect(COPY.he['signin.social.notLinked']).toMatch(/מפתח.*הגדרות/);
  });
});

describe('a sign-in that answers a hold waits for Continue (T-2202, TST-AUTH-003)', () => {
  const material = [{ docKey: 'terms', version: 1, title: { en: 't', he: 't' }, body: { en: 'b', he: 'b' }, hash: 'h', material: true, effectiveAt: '2026-11-01T00:00:00Z', reason: 'first' }] as MyConsents['pending'];
  const unset = { category: null, program: null, israelConnection: null, updatedAt: null };
  const set = { category: 'other' as const, program: null, israelConnection: null, updatedAt: 'x' };
  const flush = () => new Promise((r) => setTimeout(r, 0));

  function held(o: { restricted?: boolean; pending?: MyConsents['pending']; profile?: typeof unset | typeof set } = {}) {
    const { api } = fakeAuthApi({ restricted: o.restricted ?? true });
    const session = memorySession('test-install');
    const router = memoryRouter('/sign-in');
    const mine = vi.fn(async () => ({ accepted: [], pending: o.pending ?? [] }));
    const sent = vi.fn();
    const finishing = vi.fn(() => sent);
    const model = createSignInModel({ api, authenticator: fakeAuthenticator(), session, router, now, locale: 'en', legal: { mine }, gate: createConsentGate(), profile: { get: async () => o.profile ?? set }, finishing });
    return { model, session, router, mine, sent, finishing };
  }
  const recover = async (m: ReturnType<typeof held>) => {
    m.model.cantUsePasskey();
    m.model.setPhone('+972501234567');
    await m.model.sendCode();
    m.model.setCode('123456');
    await m.model.submitCode();
    await m.model.createPasskey();
  };

  it.each([
    ['the consent owed', { pending: material }, '/(auth)/consent?returnTo=%2F(auth)%2Fprofile%3FreturnTo%3D%252F'],
    ['the profile step', { profile: unset }, '/(auth)/profile?returnTo=%2F'],
    ['home', {}, '/'],
  ])('nothing moves before Continue, which leads to %s, once', async (_name, o, path) => {
    for (const way of ['recovery', 'passkey'] as const) {
      const m = held(o);
      await (way === 'recovery' ? recover(m) : m.model.signInWithPasskey());
      await flush();
      expect(m.session.accessToken(), way).toBeDefined();
      expect(m.model.store.get(), way).toMatchObject({ mode: 'done', recoveryHold: true, busy: false });
      expect(m.router.history, way).toEqual(['/sign-in']);
      expect(m.mine, way).not.toHaveBeenCalled();
      expect(m.finishing, way).toHaveBeenCalledTimes(1);
      expect(m.sent, way).not.toHaveBeenCalled();
      m.model.continueAfterHold();
      expect(m.model.store.get().busy, way).toBe(true);
      m.model.continueAfterHold();
      await flush();
      expect(m.router.current(), way).toBe(path);
      expect(m.mine, way).toHaveBeenCalledTimes(1);
      expect(m.sent, way).toHaveBeenCalledTimes(1);
    }
  });

  it('with no hold the member goes on alone', async () => {
    const m = held({ restricted: false });
    await m.model.signInWithPasskey();
    await flush();
    expect(m.router.current()).toBe('/');
    expect(m.sent).toHaveBeenCalledTimes(1);
  });

  it('Continue after the session has ended starts the sign-in over and asks nothing', async () => {
    const m = held();
    await m.model.signInWithPasskey();
    m.session.signOut();
    m.model.continueAfterHold();
    await flush();
    expect(m.model.store.get()).toMatchObject({ mode: 'passkey', recoveryHold: false, busy: false });
    expect(m.mine).not.toHaveBeenCalled();
    expect(m.router.history).toEqual(['/sign-in']);
  });

  it('a screen that is gone holds back no step owed, whether it left before the answer or after', async () => {
    const after = held({ pending: material });
    await after.model.signInWithPasskey();
    after.model.leave();
    const before = held({ pending: material });
    before.model.leave();
    await before.model.signInWithPasskey();
    await flush();
    for (const m of [after, before]) {
      expect(m.router.current()).toContain('/(auth)/consent');
      expect(m.sent).toHaveBeenCalledTimes(1);
    }
  });
});

describe('a pair that comes after another way in was chosen (T-2202, TST-AUTH-004)', () => {
  const jwt = (sub: string) => `h.${btoa(JSON.stringify({ sub }))}.s`;
  const pairFor = (sub: string, refreshToken: string) => ({ accessToken: jwt(sub), refreshToken, accessExpiresAt: '2026-11-01T09:10:00Z' });
  const flush = () => new Promise((r) => setTimeout(r, 0));
  type Pair = ReturnType<typeof pairFor>;

  /** Both buttons shown; every exchange, and every passkey answer, waits for the test. */
  async function late(end: (refreshToken: string) => Promise<unknown> = async () => undefined) {
    const exchanges: { resolve: (v: { tokens: Pair }) => void; reject: (e: Error) => void }[] = [];
    const answers: { resolve: (p: Pair) => void; reject: (e: Error) => void }[] = [];
    const social = {
      providers: async () => ({ providers: ['apple', 'google'] }),
      start: async () => ({ url: 'https://provider.example/a', expiresAt: '2026-11-01T09:10:00Z' }),
      exchange: () => new Promise((resolve, reject) => void exchanges.push({ resolve, reject })),
    } as unknown as SocialApi;
    const browser: BrowserSignIn = { run: async (begin) => (await begin('CHALLENGE'), { status: 'code', code: 'CODE', verifier: 'VERIFIER' }), end: () => undefined };
    const waits = () => new Promise<{ tokens: Pair }>((resolve, reject) => void answers.push({ resolve: (tokens) => resolve({ tokens }), reject }));
    const api: AuthApi = {
      ...fakeAuthApi().api,
      authenticatePasskey: async ({ response }) => (response ? waits() : { options: {} as Record<string, never> }),
      registerPasskey: async ({ response }) => (response ? waits() : { options: {} as Record<string, never> }),
    };
    const endSession = vi.fn(end);
    const session = memorySession('test-install');
    const router = memoryRouter('/sign-in');
    const model = createSignInModel({ api, authenticator: fakeAuthenticator(), session, router, now, locale: 'en', social, browser, endSession });
    await flush();
    void model.continueWith('apple');
    await flush();
    const arrive = async (i = 0, tokens = pairFor('one', 'rt-late')) => {
      exchanges[i]!.resolve({ tokens });
      await flush();
    };
    return { model, session, router, endSession, exchanges, answers, arrive };
  }

  it.each(['cantUsePasskey', 'startSignUp'] as const)('after %s it is not used and its session is ended, once', async (leave) => {
    const s = await late();
    s.model[leave]();
    const state = s.model.store.get();
    await s.arrive();
    expect(s.session.current()).toBeUndefined();
    expect(s.endSession.mock.calls).toEqual([['rt-late']]);
    expect(s.model.store.get()).toEqual(state);
    expect(s.router.history).toEqual(['/sign-in']);
  });

  it('the other button is another way in too', async () => {
    const s = await late();
    void s.model.continueWith('google');
    await s.arrive(0);
    expect(s.session.current()).toBeUndefined();
    expect(s.endSession.mock.calls).toEqual([['rt-late']]);
  });

  it("another member signed in here keeps their session, and the unused one is ended", async () => {
    const s = await late();
    const passkey = s.model.signInWithPasskey();
    await flush();
    s.answers[0]!.resolve(pairFor('two', 'rt-passkey'));
    await passkey;
    await s.arrive();
    expect(s.session.current()?.refreshToken).toBe('rt-passkey');
    expect(s.endSession.mock.calls).toEqual([['rt-late']]);
  });

  it('the same member signed in here keeps their session: the server ends every session of a member on a device, so none is asked for', async () => {
    const s = await late();
    const passkey = s.model.signInWithPasskey();
    await flush();
    s.answers[0]!.resolve(pairFor('one', 'rt-passkey'));
    await passkey;
    await s.arrive();
    expect(s.session.current()?.refreshToken).toBe('rt-passkey');
    expect(s.endSession).not.toHaveBeenCalled();
  });

  it('while the other way in is still out, nothing is ended until it has answered', async () => {
    for (const way of ['passkey', 'recovery', 'social'] as const) {
      for (const outcome of ['the same member', 'nobody'] as const) {
        const s = await late();
        if (way === 'passkey') void s.model.signInWithPasskey();
        else if (way === 'recovery') {
          s.model.cantUsePasskey();
          s.model.setPhone('+972501234567');
          await s.model.sendCode();
          s.model.setCode('123456');
          await s.model.submitCode();
          void s.model.createPasskey();
        } else void s.model.continueWith('google');
        await flush();
        // The first exchange is apple's; with the social way a second, google's, is out.
        await s.arrive(0);
        expect(s.endSession, `${way} ${outcome}`).not.toHaveBeenCalled();
        const tokens = pairFor('one', 'rt-other');
        const other = way === 'social' ? { resolve: (p: Pair) => s.exchanges[1]!.resolve({ tokens: p }), reject: s.exchanges[1]!.reject } : s.answers[0]!;
        if (outcome === 'the same member') other.resolve(tokens);
        else other.reject(new Error('offline'));
        await flush();
        expect(s.endSession.mock.calls, `${way} ${outcome}`).toEqual(outcome === 'nobody' ? [['rt-late']] : []);
      }
    }
  });

  it('a failure to end it changes nothing on the screen', async () => {
    for (const end of [async () => Promise.reject(new TypeError('offline')), () => { throw new Error('no such call'); }]) {
      const s = await late(end as () => Promise<unknown>);
      s.model.startSignUp();
      const state = s.model.store.get();
      await s.arrive();
      expect(s.endSession).toHaveBeenCalledTimes(1);
      expect(s.model.store.get()).toEqual(state);
    }
  });
});

describe('the first sign-in of a person an institution approved (T-2303, TST-AUTH-003, TST-INS-031)', () => {
  type Input = Parameters<AuthApi['registerPasskey']>[0];
  type Result = Awaited<ReturnType<AuthApi['registerPasskey']>>;
  const PHONE = '+972501234567';
  const options = { challenge: 'c1' } as unknown as Record<string, never>;
  const pair = (restrictedUntil?: string) => ({ accessToken: 'at-first', refreshToken: 'rt-first', accessExpiresAt: '2026-11-01T09:10:00Z', ...(restrictedUntil ? { restrictedUntil } : {}) });
  const HOLD = '2026-11-02T09:00:00Z';
  const problem = (code: string, status: number) => new ApiError(status, { type: 'about:blank', title: code, status, code } as SdkProblem);

  /** An account that an approval made, with 2001-02-03 on file, as the API answers for it. */
  function server(left = 3) {
    let triesLeft = left;
    return async ({ dateOfBirth, response }: Input): Promise<Result> => {
      if (triesLeft === 0) return response ? { tokens: pair(HOLD) } : { options, firstSignIn: { dateOfBirth: 'spent', triesLeft } };
      if (dateOfBirth === undefined) return response ? { tokens: pair(HOLD) } : { options, firstSignIn: { dateOfBirth: 'required', triesLeft } };
      if (dateOfBirth === '2001-02-03') return response ? { tokens: pair() } : { options, firstSignIn: { dateOfBirth: 'matched', triesLeft } };
      triesLeft -= 1;
      return triesLeft > 0 ? { firstSignIn: { dateOfBirth: 'no_match', triesLeft } } : { options, firstSignIn: { dateOfBirth: 'spent', triesLeft } };
    };
  }

  function start(answer: (i: Input) => Promise<Result> = server(), authenticator = fakeAuthenticator()) {
    const { api } = fakeAuthApi();
    const registerPasskey = vi.fn(answer);
    const endSession = vi.fn(async () => undefined);
    const session = memorySession('test-install');
    const router = memoryRouter('/sign-in');
    const mine = vi.fn(async (): Promise<MyConsents> => ({ accepted: [], pending: [] }));
    const get = vi.fn(async () => ({ category: null, program: null, israelConnection: null, updatedAt: null }) as const);
    const model = createSignInModel({ api: { ...api, registerPasskey }, authenticator, session, router, now, locale: 'en', legal: { mine }, gate: createConsentGate(), profile: { get }, endSession });
    const states: string[] = [];
    model.store.subscribe(() => states.push(JSON.stringify(model.store.get())));
    return { model, registerPasskey, endSession, session, router, mine, authenticator, states };
  }
  async function toCode(model: ReturnType<typeof start>['model'], open: 'cantUsePasskey' | 'startSignUp' = 'cantUsePasskey') {
    model[open]();
    model.setPhone(PHONE);
    await model.sendCode();
    model.setCode('123456');
    await model.submitCode();
  }
  const typeDate = (model: ReturnType<typeof start>['model'], day: string, month: string, year: string) => {
    model.setBirth('day', day);
    model.setBirth('month', month);
    model.setBirth('year', year);
  };
  const right = (model: ReturnType<typeof start>['model']) => typeDate(model, '3', '2', '2001');
  const EMPTY = { day: '', month: '', year: '' };
  const settle = () => new Promise((r) => setTimeout(r, 0));
  /** An answer that the test gives when it wants to. */
  function held<T>() {
    let give!: (v: T) => void;
    let refuse!: (e: unknown) => void;
    const promise = new Promise<T>((a, b) => ((give = a), (refuse = b)));
    return { promise, give, refuse };
  }

  it('an account for the number, on sign-up: on to the sign-in by code with the number kept, and says so', async () => {
    const s = start(async ({ response }) => {
      if (response) throw problem('IDEMPOTENCY_CONFLICT', 409);
      return { options };
    });
    await toCode(s.model, 'startSignUp');
    expect(s.model.store.get()).toMatchObject({ mode: 'enrol', notice: undefined });
    await s.model.createPasskey();
    expect(s.model.store.get()).toMatchObject({ mode: 'recovery', purpose: 'recovery', phone: PHONE, busy: false, code: '', error: undefined, notice: 'signin.hasAccount' });
    expect(s.session.otpSession()).toBeUndefined();
    await s.model.sendCode();
    expect(s.model.store.get()).toMatchObject({ mode: 'verify', purpose: 'recovery', notice: undefined });
  });

  it('the words about the account go with another number or another step', async () => {
    for (const away of ['setPhone', 'backToPasskey', 'startSignUp', 'cantUsePasskey'] as const) {
      const { model } = start(async ({ response }) => {
        if (response) throw problem('IDEMPOTENCY_CONFLICT', 409);
        return { options };
      });
      await toCode(model, 'startSignUp');
      await model.createPasskey();
      expect(model.store.get().notice).toBe('signin.hasAccount');
      model[away]('+972501234568');
      expect(model.store.get().notice, away).toBeUndefined();
    }
  });

  it('asks for the date after the code, then makes the passkey with it, and consent and the profile follow', async () => {
    const s = start();
    await toCode(s.model);
    expect(s.registerPasskey.mock.calls.map(([i]) => i)).toEqual([{ purpose: 'recovery' }]);
    expect(s.model.store.get()).toMatchObject({ mode: 'birth', birth: EMPTY, triesLeft: 3, busy: false, error: undefined });
    expect(s.authenticator.calls).toEqual([]);
    right(s.model);
    await s.model.submitBirth();
    await settle();
    expect(s.registerPasskey.mock.calls.slice(1).map(([i]) => [i.dateOfBirth, i.response !== undefined])).toEqual([['2001-02-03', false], ['2001-02-03', true]]);
    expect(s.model.store.get()).toMatchObject({ mode: 'done', recoveryHold: false, birth: EMPTY });
    expect(s.session.accessToken()).toBe('at-first');
    expect(s.mine).toHaveBeenCalledTimes(1);
    expect(s.router.current()).toBe('/(auth)/profile?returnTo=%2F');
  });

  it('a recovery that is no first sign-in goes to the passkey step, with its hold ahead', async () => {
    const s = start(async ({ response }) => (response ? { tokens: pair(HOLD) } : { options }));
    await toCode(s.model);
    expect(s.model.store.get()).toMatchObject({ mode: 'enrol', holdAhead: true, error: undefined });
    await s.model.createPasskey();
    expect(s.model.store.get()).toMatchObject({ mode: 'done', recoveryHold: true });
  });

  it('a sign-up is not asked about, and sends no date', async () => {
    const s = start(async ({ response }) => (response ? { tokens: pair() } : { options }));
    await toCode(s.model, 'startSignUp');
    expect(s.registerPasskey).not.toHaveBeenCalled();
    expect(s.model.store.get()).toMatchObject({ mode: 'enrol', holdAhead: false });
    await s.model.createPasskey();
    for (const [i] of s.registerPasskey.mock.calls) expect(i).not.toHaveProperty('dateOfBirth');
  });

  it('a date that does not match says so with the tries left, and the right one then signs in', async () => {
    const s = start();
    await toCode(s.model);
    typeDate(s.model, '2', '3', '2001');
    await s.model.submitBirth();
    expect(s.model.store.get()).toMatchObject({ mode: 'birth', birth: EMPTY, triesLeft: 2, busy: false, error: 'signin.first.noMatch' });
    expect(s.authenticator.calls).toEqual([]);
    right(s.model);
    expect(s.model.store.get().error).toBeUndefined();
    await s.model.submitBirth();
    expect(s.model.store.get()).toMatchObject({ mode: 'done', recoveryHold: false });
  });

  it('after the last try it goes on with the recovery: the hold is shown before the passkey and after it', async () => {
    const s = start(server(1));
    await toCode(s.model);
    typeDate(s.model, '2', '3', '2001');
    await s.model.submitBirth();
    expect(s.model.store.get()).toMatchObject({ mode: 'enrol', holdAhead: true, birth: EMPTY, busy: false, error: 'signin.first.spent' });
    expect(s.authenticator.calls).toEqual([]);
    await s.model.createPasskey();
    expect(s.registerPasskey.mock.calls.slice(-2).map(([i]) => 'dateOfBirth' in i)).toEqual([false, false]);
    expect(s.model.store.get()).toMatchObject({ mode: 'done', recoveryHold: true });
    expect(s.router.current()).toBe('/sign-in'); // until Continue
  });

  it('with no tries left from before, there is no date step', async () => {
    const s = start(server(0));
    await toCode(s.model);
    expect(s.model.store.get()).toMatchObject({ mode: 'enrol', holdAhead: true, error: 'signin.first.spent' });
  });

  it('only a real date in the past is sent', async () => {
    const s = start();
    await toCode(s.model);
    for (const [d, m, y] of [['', '', ''], ['30', '2', '2001'], ['29', '2', '2001'], ['0', '1', '2001'], ['1', '13', '2001'], ['1', '1', '01'], ['1', '1', '1899'], ['2', '11', '2026']] as const) {
      typeDate(s.model, d, m, y);
      await s.model.submitBirth();
      expect(s.model.store.get(), `${d}/${m}/${y}`).toMatchObject({ mode: 'birth', error: 'signin.first.dateInvalid', birth: { day: d, month: m, year: y } });
    }
    expect(s.registerPasskey).toHaveBeenCalledTimes(1);
    typeDate(s.model, '2x9', '02 ', '20045');
    expect(s.model.store.get().birth).toEqual({ day: '29', month: '02', year: '2004' });
    await s.model.submitBirth();
    expect(s.registerPasskey.mock.calls.at(-1)![0].dateOfBirth).toBe('2004-02-29');
  });

  it('a passkey that was cancelled keeps no date: it is asked for again, and no try is spent', async () => {
    const s = start(server(), fakeAuthenticator({ create: 'cancel' }));
    await toCode(s.model);
    right(s.model);
    await s.model.submitBirth();
    expect(s.model.store.get()).toMatchObject({ mode: 'birth', birth: EMPTY, triesLeft: 3, busy: false, error: 'signin.first.passkeyFailed' });
  });

  it('a call that fails keeps no date either, and a code that has run out leads to a new one with the number kept', async () => {
    for (const [error, after] of [
      [new TypeError('offline'), { mode: 'birth', error: 'common.error.generic' }],
      [problem('RATE_LIMITED', 429), { mode: 'birth', error: 'signin.error.rateLimited' }],
      [problem('UNAUTHENTICATED', 401), { mode: 'recovery', phone: PHONE, error: 'verify.expired' }],
    ] as const) {
      const answer = server();
      const s = start(async (i) => {
        if (i.dateOfBirth) throw error;
        return answer(i);
      });
      await toCode(s.model);
      right(s.model);
      await s.model.submitBirth();
      expect(s.model.store.get()).toMatchObject({ ...after, birth: EMPTY, busy: false });
    }
  });

  it('when the question after the code fails, no hold is claimed, and Create passkey asks again before it makes one', async () => {
    const answer = server();
    let calls = 0;
    const s = start(async (i) => {
      if ((calls += 1) === 1) throw new TypeError('offline');
      return answer(i);
    });
    await toCode(s.model);
    expect(s.model.store.get()).toMatchObject({ mode: 'enrol', holdAhead: false, busy: false, error: 'common.error.generic' });
    await s.model.createPasskey();
    expect(s.authenticator.calls).toEqual([]);
    expect(s.model.store.get()).toMatchObject({ mode: 'birth', triesLeft: 3, busy: false, error: undefined });
  });

  it('two quick presses send one date', async () => {
    const s = start();
    await toCode(s.model);
    right(s.model);
    await Promise.all([s.model.submitBirth(), s.model.submitBirth()]);
    expect(s.registerPasskey.mock.calls.filter(([i]) => i.dateOfBirth && !i.response)).toHaveLength(1);
  });

  it('the date leaves the state when the first answer comes, before the passkey is made', async () => {
    const auth = fakeAuthenticator();
    const s = start(server(), auth);
    let during: unknown;
    const create = auth.create.bind(auth);
    auth.create = async (o) => ((during = s.model.store.get().birth), create(o));
    await toCode(s.model);
    right(s.model);
    await s.model.submitBirth();
    expect(during).toEqual(EMPTY);
  });

  it.each(['leave', 'backToPasskey'] as const)('%s takes a typed date with it', async (away) => {
    const s = start();
    await toCode(s.model);
    right(s.model);
    s.model[away]();
    expect(s.model.store.get().birth).toEqual(EMPTY);
  });

  it.each(['leave', 'backToPasskey'] as const)('an answer after %s changes nothing: no state, no passkey, no session', async (away) => {
    for (const late of ['question', 'date', 'refusal', 'tokens'] as const) {
      const wait = held<Result>();
      const answer = server();
      const s = start((i) => {
        const now = late === 'question' ? true : late === 'tokens' ? i.response !== undefined : i.dateOfBirth !== undefined;
        return now ? wait.promise : answer(i);
      });
      const code = toCode(s.model);
      let sent: Promise<unknown> = code;
      if (late === 'question') await settle();
      else {
        await code;
        right(s.model);
        sent = s.model.submitBirth();
        await settle();
      }
      const made = s.authenticator.calls.length;
      s.model[away]();
      const left = s.model.store.get();
      if (late === 'refusal') wait.refuse(problem('UNAUTHENTICATED', 401));
      else wait.give(late === 'tokens' ? { tokens: pair() } : { options, firstSignIn: { dateOfBirth: late === 'date' ? 'matched' : 'required', triesLeft: 3 } });
      await sent;
      await settle();
      expect(s.model.store.get(), late).toBe(left);
      expect(s.authenticator.calls, late).toHaveLength(made);
      expect(s.session.accessToken(), late).toBeUndefined();
      expect(s.router.history, late).toEqual(['/sign-in']);
      // The session the server opened for nobody is ended.
      expect(s.endSession.mock.calls, late).toEqual(late === 'tokens' ? [['rt-first']] : []);
    }
  });

  it.each(['leave', 'backToPasskey'] as const)('a code that is found right after %s asks nothing more', async (away) => {
    const { api } = fakeAuthApi();
    const wait = held<Awaited<ReturnType<AuthApi['verifyOtp']>>>();
    const registerPasskey = vi.fn(server());
    const session = memorySession('test-install');
    const model = createSignInModel({ api: { ...api, verifyOtp: () => wait.promise, registerPasskey }, authenticator: fakeAuthenticator(), session, router: memoryRouter('/sign-in'), now, locale: 'en' });
    const sent = toCode(model);
    await settle();
    model[away]();
    const before = model.store.get();
    wait.give({ verified: true, attemptsLeft: 5, otpSessionToken: 'otps' });
    await sent;
    expect(model.store.get()).toBe(before);
    expect(session.otpSession()).toBeUndefined();
    expect(registerPasskey).not.toHaveBeenCalled();
  });

  it('the date is in no address, no error and no output line, and in the state only as the typed fields', async () => {
    const out: string[] = [];
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void out.push(a.map(String).join(' '))));
    const s = start();
    await toCode(s.model);
    typeDate(s.model, '2', '3', '2001');
    await s.model.submitBirth();
    right(s.model);
    await s.model.submitBirth();
    await settle();
    for (const spy of spies) spy.mockRestore();
    for (const line of [...out, ...s.router.history, ...s.states]) expect(line).not.toMatch(/2001-0[23]-0[23]/);
    expect([...out, ...s.router.history].join()).not.toContain('2001');
  });

  it('the words are a welcome in both languages: nothing about a recovery, a hold or other devices', () => {
    for (const lang of ['en', 'he'] as const) {
      for (const key of ['signin.hasAccount', 'signin.first.title', 'signin.first.subtitle', 'signin.first.day', 'signin.first.month', 'signin.first.year', 'signin.first.dateInvalid', 'signin.first.noMatch', 'signin.first.passkeyFailed'] as const) {
        expect(COPY[lang][key], `${lang} ${key}`).not.toMatch(/recover|devices|restrict|24|hold|שחזור|מכשירים|מוגבל/i);
      }
      expect(COPY[lang]['signin.first.spent']).toContain('24');
    }
  });
});
