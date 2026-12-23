// @vitest-environment jsdom
// Screen smoke test through react-native-web: the passkey button is the primary action and no OTP
// field is on the first screen (REQ-AUTH-002). Behaviour lives in signin.model.test.ts.
import { describe, expect, it, vi } from 'vitest';
import { act, render, screen, within } from '@testing-library/react';
import { AuthenticatorProvider, fakeAuthenticator } from '../../src/passkeys.ts';
import { RouterProvider, memoryRouter } from '../../src/navigation.ts';
import { SessionProvider, memorySession } from '../../src/session.ts';
import { ApiProvider, type Api, type AuthApi } from '../../src/api.ts';
import { ConsentGateProvider, createConsentGate } from '../../src/consent.ts';
import { DeviceProvider, fakeDevice } from '../../src/device.ts';
import type * as signinModel from './signin.model.ts';
import { createSignInModel } from './signin.model.ts';
import { SignInView, useSignInModel } from './sign-in.tsx';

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
  function mount(device: ReturnType<typeof fakeDevice>, status: { get: () => Promise<unknown> } = { get: async () => ({}) }) {
    vi.mocked(createSignInModel).mockClear();
    const Probe = () => (useSignInModel(), null);
    render(
      <DeviceProvider value={device}>
        <ApiProvider value={{ auth: api, legal: {}, recipientProfile: {}, status } as unknown as Api}>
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

  it('on web there is no model name, so the model gets no deviceName key at all', () => {
    const deps = mount(fakeDevice({ platform: 'web', osVersion: '0', esimCapable: false }));
    expect('deviceName' in deps).toBe(false);
  });
});
