// @vitest-environment jsdom
// Screen smoke test through react-native-web: the passkey button is the primary action and no OTP
// field is on the first screen (REQ-AUTH-002). Behaviour lives in signin.model.test.ts.
import { describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type * as ReactNative from 'react-native';
import { mobileTheme } from '@zuz/tokens';
import { AuthenticatorProvider, fakeAuthenticator } from '../../src/passkeys.ts';
import { RouterProvider, memoryRouter } from '../../src/navigation.ts';
import { SessionProvider, memorySession } from '../../src/session.ts';
import { ApiProvider, type Api, type AuthApi, type SocialApi } from '../../src/api.ts';
import { BrowserSignInProvider, type BrowserSignIn } from '../../src/browser-sign-in.ts';
import { COPY, LocaleProvider, type Locale } from '../../src/i18n.ts';
import { ConsentGateProvider, createConsentGate } from '../../src/consent.ts';
import { DeviceProvider, fakeDevice } from '../../src/device.ts';
import type * as signinModel from './signin.model.ts';
import { createSignInModel } from './signin.model.ts';
import { SupportProvider } from '../../src/support.ts';
import SignInScreen, { SignInView, useSignInModel } from './sign-in.tsx';

const phone = vi.hoisted(() => ({ scheme: 'light' as 'light' | 'dark', os: 'web', fontScale: 1, width: 390, back: [] as (() => boolean)[] }));
vi.mock('react-native', async (orig) => {
  const real = await orig<typeof ReactNative>();
  return {
    ...real,
    useColorScheme: () => phone.scheme,
    useWindowDimensions: () => ({ width: phone.width, height: 844, scale: 2, fontScale: phone.fontScale }),
    Platform: { ...real.Platform, get OS() { return phone.os; } },
    // The phone's own back: the newest listener that answers true takes the press.
    BackHandler: { addEventListener: (_: string, l: () => boolean) => (phone.back.push(l), { remove: () => void phone.back.splice(phone.back.indexOf(l), 1) }) },
  };
});

// Spy on the factory (the real one still runs) to see what the screen's hook hands the model.
vi.mock('./signin.model.ts', async (orig) => {
  const real = await orig<typeof signinModel>();
  return { ...real, createSignInModel: vi.fn(real.createSignInModel) };
});

const api: AuthApi = {
  startOtp: async () => ({ otpId: 'o', expiresAt: '2030-01-01T00:00:00Z', attemptsAllowed: 5 }),
  verifyOtp: async () => ({ verified: false, attemptsLeft: 4 }),
  registerPasskey: async () => ({}),
  authenticatePasskey: async ({ response }) => (response ? { tokens: { accessToken: 'a', refreshToken: 'r', accessExpiresAt: '2030-01-01T00:00:00Z' } } : { options: {} as Record<string, never> }),
};

describe('M03 screen', () => {
  it('renders the passkey prompt first and reveals the phone field only behind "Can\'t use passkey?"', async () => {
    const model = createSignInModel({ api, authenticator: fakeAuthenticator(), session: memorySession('test-install'), router: memoryRouter(), now: () => new Date(), locale: 'en' });
    render(<SignInView model={model} />);
    expect(screen.getByTestId('signin-passkey')).toBeTruthy();
    expect(screen.queryByTestId('signin-phone')).toBeNull();
    await act(async () => model.cantUsePasskey());
    expect(screen.getByTestId('screen-recovery')).toBeTruthy();
    expect(screen.getByTestId('signin-phone')).toBeTruthy();
  });

  it('shows an optional referral field on sign-up only, prefilled from a link, in both languages (T-1110)', async () => {
    const model = createSignInModel({ api, authenticator: fakeAuthenticator(), session: memorySession('test-install'), router: memoryRouter(), now: () => new Date(), locale: 'en', referralCode: 'abcd2345' });
    render(<SignInView model={model} />);
    expect(screen.queryByTestId('signin-referral')).toBeNull();
    await act(async () => model.startSignUp());
    expect((screen.getByTestId('signin-referral') as HTMLInputElement).value).toBe('ABCD2345');
    await act(async () => model.cantUsePasskey());
    expect(screen.queryByTestId('signin-referral')).toBeNull();
  });

  it('shows the referral field on sign-up with no link code once the flag answer is on (T-1716)', async () => {
    const model = createSignInModel({ api, authenticator: fakeAuthenticator(), session: memorySession('test-install'), router: memoryRouter(), now: () => new Date(), locale: 'en', referralFlag: async () => true });
    const view = render(<SignInView model={model} />);
    await act(async () => model.startSignUp());
    await act(async () => undefined);
    expect((within(view.container).getByTestId('signin-referral') as HTMLInputElement).value).toBe('');
  });

  it('hides the referral field on sign-up when the link carried no code, and shows it prefilled when it did (T-1712)', async () => {
    const deps = { api, authenticator: fakeAuthenticator(), session: memorySession('test-install'), router: memoryRouter(), now: () => new Date(), locale: 'en' as const };
    const none = createSignInModel(deps);
    const first = render(<SignInView model={none} />);
    await act(async () => none.startSignUp());
    expect(within(first.container).getByTestId('signin-phone')).toBeTruthy();
    expect(within(first.container).queryByTestId('signin-referral')).toBeNull();
    const linked = createSignInModel({ ...deps, referralCode: 'abcd2345' });
    const second = render(<SignInView model={linked} />);
    await act(async () => linked.startSignUp());
    expect((within(second.container).getByTestId('signin-referral') as HTMLInputElement).value).toBe('ABCD2345');
  });
});

describe('the first field of a step has focus (TST-APP-1935)', () => {
  const create = () => createSignInModel({ api, authenticator: fakeAuthenticator(), session: memorySession('test-install'), router: memoryRouter(), now: () => new Date(), locale: 'en' });

  it('the phone number on recovery and on sign-up', async () => {
    for (const open of ['cantUsePasskey', 'startSignUp'] as const) {
      const model = create();
      const view = render(<SignInView model={model} />);
      await act(async () => model[open]());
      expect(document.activeElement).toBe(within(view.container).getByTestId('signin-phone'));
      view.unmount();
    }
  });

  it('the code field when the code screen opens, after a wrong code and after a resend', async () => {
    const model = create();
    const view = render(<SignInView model={model} />);
    const otp = () => within(view.container).getByTestId('otp') as HTMLInputElement;
    await act(async () => model.startSignUp());
    await act(async () => model.setPhone('+972501234567'));
    await act(async () => model.sendCode());
    expect(document.activeElement).toBe(otp());

    await act(async () => model.setCode('111111'));
    await act(async () => otp().blur());
    await act(async () => model.submitCode());
    expect(otp().value).toBe('');
    expect(document.activeElement).toBe(otp());

    await act(async () => otp().blur());
    await act(async () => model.resendCode());
    expect(document.activeElement).toBe(otp());
    view.unmount();
  });
});

describe('the device name on the sign-in model (T-1254)', () => {
  function mount(device: ReturnType<typeof fakeDevice>, status: { get: () => Promise<unknown> } = { get: async () => ({}) }, browser?: BrowserSignIn, social?: SocialApi) {
    vi.mocked(createSignInModel).mockClear();
    const Probe = () => (useSignInModel(), null);
    render(
      <DeviceProvider value={device}>
        <ApiProvider value={{ auth: api, legal: {}, recipientProfile: {}, status, social } as unknown as Api}>
         <BrowserSignInProvider value={browser}>
          <AuthenticatorProvider value={fakeAuthenticator()}>
            <SessionProvider value={memorySession('test-install')}>
              <RouterProvider value={memoryRouter()}>
                <ConsentGateProvider value={createConsentGate()}>
                  <Probe />
                </ConsentGateProvider>
              </RouterProvider>
            </SessionProvider>
          </AuthenticatorProvider>
         </BrowserSignInProvider>
        </ApiProvider>
      </DeviceProvider>,
    );
    return vi.mocked(createSignInModel).mock.calls.at(-1)![0];
  }

  it('on a phone the model receives the model name as deviceName', () => {
    expect(mount(fakeDevice({ platform: 'android', model: 'Pixel 8' })).deviceName).toBe('Pixel 8');
  });

  it('the model receives a probe that reads the public growth.referral answer from GET /status (T-1716)', async () => {
    const get = vi.fn(async () => ({ capabilities: {}, features: { 'growth.referral': true } }));
    const deps = mount(fakeDevice({ platform: 'android', model: 'Pixel 8' }), { get });
    expect(typeof deps.referralFlag).toBe('function');
    expect(await deps.referralFlag!()).toBe(true);
    expect(get).toHaveBeenCalledTimes(2); // the model's own read at creation, then this call
    get.mockResolvedValueOnce({ capabilities: {}, features: { 'growth.referral': false } });
    expect(await deps.referralFlag!()).toBe(false);
  });

  it('the model receives the phone\'s browser and the social calls, and no browser key where there is none (T-1919)', () => {
    const browser: BrowserSignIn = { run: async () => ({ status: 'cancelled' }), end: () => undefined };
    const social = { providers: async () => ({ providers: [] }) } as unknown as SocialApi;
    const deps = mount(fakeDevice({ platform: 'ios' }), undefined, browser, social);
    expect(deps.browser).toBe(browser);
    expect(deps.social).toBe(social);
    expect('browser' in mount(fakeDevice({ platform: 'web' }), undefined, undefined, social)).toBe(false);
  });

  it('the model ends an unused session with the app\'s sign-out call (T-2202)', async () => {
    const signOut = vi.fn(async () => undefined);
    vi.mocked(createSignInModel).mockClear();
    const Probe = () => (useSignInModel(), null);
    render(
      <DeviceProvider value={fakeDevice({ platform: 'web' })}>
        <ApiProvider value={{ auth: api, legal: {}, recipientProfile: {}, status: { get: async () => ({}) }, session: { signOut } } as unknown as Api}>
          <AuthenticatorProvider value={fakeAuthenticator()}>
            <SessionProvider value={memorySession('test-install')}>
              <RouterProvider value={memoryRouter()}>
                <ConsentGateProvider value={createConsentGate()}>
                  <Probe />
                </ConsentGateProvider>
              </RouterProvider>
            </SessionProvider>
          </AuthenticatorProvider>
        </ApiProvider>
      </DeviceProvider>,
    );
    await vi.mocked(createSignInModel).mock.calls.at(-1)![0].endSession!('rt-unused');
    expect(signOut).toHaveBeenCalledWith('rt-unused', expect.any(AbortSignal));
  });

  it('on web there is no model name, so the model gets no deviceName key at all', () => {
    const deps = mount(fakeDevice({ platform: 'web', osVersion: '0', esimCapable: false }));
    expect('deviceName' in deps).toBe(false);
  });
});

describe('the Apple and Google buttons (T-1919, TST-AUTH-004)', () => {
  const run = vi.fn<BrowserSignIn['run']>(async () => ({ status: 'cancelled' }));
  const PAIR = { accessToken: 'a', refreshToken: 'r', accessExpiresAt: '2030-01-01T00:00:00Z', restrictedUntil: '2030-01-01T00:00:00Z' };
  async function show(locale: Locale = 'en', providers: string[] = ['apple', 'google']) {
    const social = { providers: async () => ({ providers }), start: async () => ({ url: 'https://p.example', expiresAt: '' }), exchange: async () => ({ tokens: PAIR }) } as unknown as SocialApi;
    const model = createSignInModel({ api, authenticator: fakeAuthenticator(), session: memorySession('test-install'), router: memoryRouter(), now: () => new Date(), locale, social, browser: { run, end: () => undefined } });
    cleanup();
    render(<LocaleProvider value={locale}><SignInView model={model} /></LocaleProvider>);
    await act(async () => {});
    return model;
  }
  const button = (name: string) => screen.getByTestId(`signin-${name}`);
  const look = (name: string) => {
    const s = getComputedStyle(button(name));
    return { fill: s.backgroundColor, minHeight: s.minHeight, paddingInline: s.paddingInlineStart || s.paddingLeft, radius: s.borderTopLeftRadius, border: s.borderTopWidth, align: s.alignSelf };
  };

  it.each([
    ['en', 'Continue with Apple', 'Continue with Google'],
    ['he', 'המשך עם Apple', 'המשך עם Google'],
  ] as const)('in %s: the passkey comes first, then the two, each a button named for a screen reader', async (locale, apple, google) => {
    await show(locale);
    const order = screen.getAllByRole('button').map((b) => b.getAttribute('data-testid'));
    const at = order.indexOf('signin-passkey');
    expect(order.slice(at, at + 4)).toEqual(['signin-passkey', 'signin-apple', 'signin-google', 'signin-cant-use-passkey']);
    expect(button('apple').getAttribute('aria-label')).toBe(apple);
    expect(button('google').getAttribute('aria-label')).toBe(google);
    expect(button('apple').textContent).toBe(apple);
    expect(button('google').textContent).toBe(google);
  });

  it('they are alike in size and shape, dark text on white in light and in dark, and the row follows the reading direction', async () => {
    try {
      for (const scheme of ['light', 'dark'] as const) {
        phone.scheme = scheme;
        for (const locale of ['en', 'he'] as const) {
          await show(locale);
          expect(look('apple')).toEqual(look('google'));
          expect(look('apple').fill).toBe('rgb(255, 255, 255)');
          for (const [name, ink] of [['apple', 'rgb(0, 0, 0)'], ['google', 'rgb(31, 31, 31)']] as const) {
            expect(getComputedStyle(within(button(name)).getByText(/Apple|Google/)).color, `${scheme} ${name}`).toBe(ink);
            const row = getComputedStyle(within(button(name)).getByTestId(`signin-${name}-row`));
            expect([row.flexDirection, row.direction]).toEqual(['row', locale === 'he' ? 'rtl' : 'ltr']);
          }
        }
      }
    } finally {
      phone.scheme = 'light';
    }
  });

  it('neither is there when the list is not both', async () => {
    for (const list of [[], ['apple'], ['google']]) {
      await show('en', list);
      expect(screen.queryByTestId('signin-apple')).toBeNull();
      expect(screen.queryByTestId('signin-google')).toBeNull();
      expect(button('passkey')).toBeTruthy();
    }
  });

  it('a press starts its flow, marks that button busy and leaves the passkey button ready', async () => {
    let answer!: (a: { status: 'refused' }) => void;
    run.mockImplementationOnce(() => new Promise((r) => (answer = r)));
    await show();
    await act(async () => void fireEvent.click(button('google')));
    expect(button('google').getAttribute('aria-busy')).toBe('true');
    expect(button('apple').getAttribute('aria-busy')).not.toBe('true');
    expect(button('passkey').getAttribute('aria-disabled')).not.toBe('true');
    await act(async () => answer({ status: 'refused' }));
    expect(screen.getByTestId('signin-error').textContent).toContain('passkey');
    expect(button('google').getAttribute('aria-busy')).not.toBe('true');
  });

  it('a held account sees the hold banner', async () => {
    run.mockImplementationOnce(async () => ({ status: 'code', code: 'c', verifier: 'v' }));
    await show();
    expect(screen.queryByTestId('recovery-hold')).toBeNull();
    await act(async () => void fireEvent.click(button('apple')));
    expect(screen.getByTestId('recovery-hold')).toBeTruthy();
  });
});

describe('the code step in the new look (T-1949, TST-UX-001)', () => {
  it('draws the code boxes on the surface colour in dark, and Continue is in the footer, outside what scrolls', async () => {
    cleanup();
    phone.scheme = 'dark';
    try {
      const model = createSignInModel({ api, authenticator: fakeAuthenticator(), session: memorySession('test-install'), router: memoryRouter(), now: () => new Date(), locale: 'en' });
      render(<SignInView model={model} />);
      await act(async () => model.startSignUp());
      await act(async () => model.setPhone('+972501234567'));
      await act(async () => model.sendCode());
      const box = (screen.getByTestId('otp').previousElementSibling as HTMLElement).children[1]!;
      const hex = mobileTheme.dark.color.bg.surface;
      expect(getComputedStyle(box).backgroundColor).toBe(`rgb(${[1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(', ')})`);
      const scroll = screen.getByTestId('screen-header').parentElement!.parentElement!.parentElement!;
      expect(getComputedStyle(scroll).overflowY).toBe('auto');
      expect(scroll.contains(screen.getByTestId('otp'))).toBe(true);
      expect(scroll.contains(screen.getByTestId('verify-submit'))).toBe(false);
    } finally {
      phone.scheme = 'light';
    }
  });
});

describe('phone numbers in Hebrew (T-1949)', () => {
  it('keeps the number on the code step and the example on sign-up left to right', async () => {
    cleanup();
    const model = createSignInModel({ api, authenticator: fakeAuthenticator(), session: memorySession('test-install'), router: memoryRouter(), now: () => new Date(), locale: 'he' });
    const view = render(
      <LocaleProvider value="he">
        <SignInView model={model} />
      </LocaleProvider>,
    );
    await act(async () => model.startSignUp());
    expect(view.container.textContent).toContain('\u200E+972 50 123 4567');
    await act(async () => model.setPhone('+972501234567'));
    await act(async () => model.sendCode());
    expect(view.container.textContent).toContain('\u2066+972501234567\u2069');
  });
});

describe('the Emergency link (T-2137, TST-UX-001)', () => {
  const STEPS = ['passkey', 'recovery', 'signup', 'verify', 'locked', 'birth', 'enrol', 'done'] as const;
  function mount(locale: Locale, emergency: string | undefined) {
    cleanup();
    vi.mocked(createSignInModel).mockClear();
    const router = memoryRouter('/(auth)/sign-in');
    render(
      <LocaleProvider value={locale}>
        <SupportProvider value={{ email: 'support@zuzime.com', ...(emergency ? { emergency } : {}) }}>
          <DeviceProvider value={fakeDevice({ platform: 'web' })}>
            <ApiProvider value={{ auth: api, legal: {}, recipientProfile: {}, status: { get: async () => ({}) } } as unknown as Api}>
              <AuthenticatorProvider value={fakeAuthenticator()}>
                <SessionProvider value={memorySession('test-install')}>
                  <RouterProvider value={router}>
                    <ConsentGateProvider value={createConsentGate()}>
                      <SignInScreen />
                    </ConsentGateProvider>
                  </RouterProvider>
                </SessionProvider>
              </AuthenticatorProvider>
            </ApiProvider>
          </DeviceProvider>
        </SupportProvider>
      </LocaleProvider>,
    );
    const model = vi.mocked(createSignInModel).mock.results.at(-1)!.value as ReturnType<typeof createSignInModel>;
    return { router, model };
  }

  it.each(['en', 'he'] as const)('is in every step and opens the emergency screen (%s)', async (locale) => {
    for (const mode of STEPS) {
      const { router, model } = mount(locale, '+97239999999');
      await act(async () => model.store.patch({ mode }));
      const link = screen.getByRole('button', { name: COPY[locale]['help.emergency'] });
      expect(link.getAttribute('data-testid'), mode).toBe('signin-emergency');
      fireEvent.click(link);
      expect(router.history, mode).toEqual(['/(auth)/sign-in', '/help/emergency']);
    }
  });

  it('can be pressed while a step is busy', async () => {
    const { router, model } = mount('en', '+97239999999');
    await act(async () => model.store.patch({ busy: true }));
    fireEvent.click(screen.getByTestId('signin-emergency'));
    expect(router.current()).toBe('/help/emergency');
  });

  it.each(['en', 'he'] as const)('is absent from every step when the build has no emergency number (%s)', async (locale) => {
    for (const mode of STEPS) {
      const { model } = mount(locale, undefined);
      await act(async () => model.store.patch({ mode }));
      expect(screen.queryByTestId('signin-emergency'), mode).toBeNull();
    }
  });
});

describe('the words about a hold stay until Continue (T-2202, TST-AUTH-003)', () => {
  const restricted: AuthApi = { ...api, authenticatePasskey: async ({ response }) => (response ? { tokens: { accessToken: 'a', refreshToken: 'r', accessExpiresAt: '2030-01-01T00:00:00Z', restrictedUntil: '2030-01-01T00:00:00Z' } } : { options: {} as Record<string, never> }) };
  async function signedIn(locale: Locale, auth: AuthApi = restricted) {
    cleanup();
    const router = memoryRouter('/(auth)/sign-in');
    const model = createSignInModel({ api: auth, authenticator: fakeAuthenticator(), session: memorySession('test-install'), router, now: () => new Date(), locale });
    render(
      <LocaleProvider value={locale}>
        <SignInView model={model} onEmergency={() => undefined} />
      </LocaleProvider>,
    );
    await act(async () => model.signInWithPasskey());
    return { model, router };
  }

  it.each(['en', 'he'] as const)('shows the words and Continue, with no other way off but Emergency (%s)', async (locale) => {
    const { router } = await signedIn(locale);
    expect(screen.getByTestId('recovery-hold').textContent).toContain(COPY[locale]['verify.recoveryHold']);
    expect(screen.getAllByRole('button').map((b) => b.getAttribute('data-testid'))).toEqual(['hold-continue', 'signin-emergency']);
    expect(screen.getByRole('button', { name: COPY[locale]['common.continue'] })).toBe(screen.getByTestId('hold-continue'));
    expect(router.history).toEqual(['/(auth)/sign-in']);
    await act(async () => void fireEvent.click(screen.getByTestId('hold-continue')));
    expect(router.current()).toBe('/');
  });

  it('says that connected assistants were disconnected, in both languages', () => {
    expect(COPY.en['verify.recoveryHold']).toMatch(/connected assistants were disconnected/i);
    expect(COPY.he['verify.recoveryHold']).toMatch(/עוזרים.*נותקו/);
  });

  it('Back does not skip them: the phone\'s back is taken while they show, and only then', async () => {
    phone.os = 'android';
    try {
      const { model, router } = await signedIn('en');
      expect(phone.back.at(-1)?.()).toBe(true);
      expect(screen.getByTestId('recovery-hold')).toBeTruthy();
      expect(router.history).toEqual(['/(auth)/sign-in']);
      await act(async () => model.backToPasskey());
      expect(phone.back).toEqual([]);
      await signedIn('en', api);
      expect(phone.back).toEqual([]);
    } finally {
      phone.os = 'web';
      phone.back.length = 0;
    }
    await signedIn('en');
    expect(phone.back).toEqual([]);
  });
});

describe('the first sign-in of a person an institution approved (T-2303, TST-AUTH-003, TST-INS-031)', () => {
  type Result = Awaited<ReturnType<AuthApi['registerPasskey']>>;
  const options = {} as Record<string, never>;
  async function show(locale: Locale, answer: Result, open: 'cantUsePasskey' | 'startSignUp' = 'cantUsePasskey') {
    cleanup();
    const registerPasskey = vi.fn(async (): Promise<Result> => answer);
    const model = createSignInModel({ api: { ...api, verifyOtp: async () => ({ verified: true, attemptsLeft: 5, otpSessionToken: 'otps' }), registerPasskey }, authenticator: fakeAuthenticator(), session: memorySession('test-install'), router: memoryRouter('/(auth)/sign-in'), now: () => new Date('2026-12-31T09:00:00Z'), locale });
    render(
      <LocaleProvider value={locale}>
        <SignInView model={model} />
      </LocaleProvider>,
    );
    await act(async () => model[open]());
    await act(async () => model.setPhone('+972501234567'));
    await act(async () => model.sendCode());
    await act(async () => model.setCode('123456'));
    await act(async () => model.submitCode());
    return { model, registerPasskey };
  }
  const FIELDS = ['day', 'month', 'year'] as const;
  const required: Result = { options, firstSignIn: { dateOfBirth: 'required', triesLeft: 3 } };

  it.each(['en', 'he'] as const)('welcomes and asks for the day, the month and the year, each named, with no word of a hold (%s)', async (locale) => {
    const { model, registerPasskey } = await show(locale, required);
    const step = screen.getByTestId('screen-first-sign-in');
    expect(step.textContent).toContain(COPY[locale]['signin.first.title']);
    expect(step.textContent).toContain(COPY[locale]['signin.first.subtitle']);
    expect(screen.queryByTestId('recovery-hold')).toBeNull();
    for (const f of FIELDS) {
      const field = screen.getByLabelText(COPY[locale][`signin.first.${f}`]);
      expect(field).toBe(screen.getByTestId(`birth-${f}`));
      expect(field.getAttribute('inputmode')).toBe('numeric');
    }
    expect(document.activeElement).toBe(screen.getByTestId('birth-day'));
    expect(getComputedStyle(screen.getByTestId('birth-fields')).direction).toBe(locale === 'he' ? 'rtl' : 'ltr');

    // Continue waits for all three, then sends them once.
    expect(screen.getByTestId('birth-submit').getAttribute('aria-disabled')).toBe('true');
    for (const [f, v] of [['day', '3'], ['month', '2'], ['year', '2001']] as const) await act(async () => void fireEvent.change(screen.getByTestId(`birth-${f}`), { target: { value: v } }));
    expect(model.store.get().birth).toEqual({ day: '3', month: '2', year: '2001' });
    registerPasskey.mockResolvedValueOnce({ firstSignIn: { dateOfBirth: 'no_match', triesLeft: 2 } });
    await act(async () => void fireEvent.click(screen.getByTestId('birth-submit')));
    expect(registerPasskey).toHaveBeenLastCalledWith({ purpose: 'recovery', dateOfBirth: '2001-02-03' });
    expect(screen.getByTestId('signin-error').textContent).toContain(COPY[locale]['signin.first.noMatch']);
    expect(screen.getByTestId('birth-tries').textContent).toContain('2');
    for (const f of FIELDS) expect((screen.getByTestId(`birth-${f}`) as HTMLInputElement).value).toBe('');
  });

  it.each(['en', 'he'] as const)('at the largest text size, and on a narrow phone, the fields are one under the other and the words are whole (%s)', async (locale) => {
    const direction = () => getComputedStyle(screen.getByTestId('birth-fields')).flexDirection;
    try {
      await show(locale, required);
      expect(direction()).toBe('row');
      for (const size of [{ fontScale: 2, width: 390 }, { fontScale: 1, width: 320 }]) {
        Object.assign(phone, size);
        await show(locale, required);
        expect(direction()).toBe('column');
        for (const key of ['signin.first.title', 'signin.first.subtitle', 'signin.first.day', 'signin.first.month', 'signin.first.year', 'common.continue', 'common.back'] as const) {
          for (const el of screen.getAllByText(COPY[locale][key])) expect(getComputedStyle(el).textOverflow, key).not.toBe('ellipsis');
        }
      }
    } finally {
      Object.assign(phone, { fontScale: 1, width: 390 });
    }
  });

  it('Back leaves the step', async () => {
    const { model } = await show('en', required);
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: COPY.en['common.back'] })));
    expect(model.store.get().mode).toBe('passkey');
  });

  it.each(['en', 'he'] as const)('after the last try the passkey step says why and shows the hold (%s)', async (locale) => {
    await show(locale, { options, firstSignIn: { dateOfBirth: 'spent', triesLeft: 0 } });
    expect(screen.getByTestId('screen-enrol')).toBeTruthy();
    expect(screen.getByTestId('signin-error').textContent).toContain(COPY[locale]['signin.first.spent']);
    expect(screen.getByTestId('recovery-hold').textContent).toContain(COPY[locale]['verify.recoveryHold']);
  });

  it.each(['en', 'he'] as const)('a number that has an account: the code step says so, with the number in its field (%s)', async (locale) => {
    const { model, registerPasskey } = await show(locale, { options }, 'startSignUp');
    registerPasskey.mockResolvedValueOnce({ options }).mockRejectedValueOnce(Object.assign(new Error('taken'), { code: 'IDEMPOTENCY_CONFLICT', status: 409 }));
    await act(async () => model.createPasskey());
    expect(screen.getByTestId('screen-recovery')).toBeTruthy();
    expect(screen.getByTestId('signin-notice').textContent).toContain(COPY[locale]['signin.hasAccount']);
    expect(screen.queryByTestId('signin-error')).toBeNull();
    expect((screen.getByTestId('signin-phone') as HTMLInputElement).value).toBe('+972501234567');
  });
});
