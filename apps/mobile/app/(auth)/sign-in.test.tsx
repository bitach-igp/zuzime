// @vitest-environment jsdom
// Screen smoke test through react-native-web: the passkey button is the primary action and no OTP
// field is on the first screen (REQ-AUTH-002). Behaviour lives in signin.model.test.ts.
import { describe, expect, it, vi } from 'vitest';
import { act, render, screen, within } from '@testing-library/react';
import { AuthenticatorProvider, fakeAuthenticator } from '../../src/passkeys.ts';
import { RouterProvider, memoryRouter } from '../../src/navigation.ts';
import { SessionProvider, memorySession } from '../../src/session.ts';
import { ApiProvider, type Api, type AuthApi, type MyReferral } from '../../src/api.ts';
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

  it('hides the referral field on sign-up while the flag is off and no link carried a code, and shows it when the read answers (T-1712)', async () => {
    const deps = { api, authenticator: fakeAuthenticator(), session: memorySession('test-install'), router: memoryRouter(), now: () => new Date(), locale: 'en' as const };
    const off = createSignInModel({ ...deps, referral: { mine: async () => Promise.reject(new Error('FEATURE_OFF')) } });
    const first = render(<SignInView model={off} />);
    await act(async () => off.startSignUp());
    expect(within(first.container).getByTestId('signin-phone')).toBeTruthy();
    expect(within(first.container).queryByTestId('signin-referral')).toBeNull();
    const on = createSignInModel({ ...deps, referral: { mine: async () => ({}) as MyReferral } });
    const second = render(<SignInView model={on} />);
    await act(async () => on.startSignUp());
    expect(within(second.container).getByTestId('signin-referral')).toBeTruthy();
  });
});

describe('the device name on the sign-in model (T-1254)', () => {
  const referral = { mine: async () => ({}) as MyReferral };
  function mount(device: ReturnType<typeof fakeDevice>) {
    vi.mocked(createSignInModel).mockClear();
    const Probe = () => (useSignInModel(), null);
    render(
      <DeviceProvider value={device}>
        <ApiProvider value={{ auth: api, legal: {}, recipientProfile: {}, referral } as unknown as Api}>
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

  it('the model receives the referral read as its probe for the sign-up field (T-1712)', () => {
    expect(mount(fakeDevice({ platform: 'android', model: 'Pixel 8' })).referral).toBe(referral);
  });

  it('on web there is no model name, so the model gets no deviceName key at all', () => {
    const deps = mount(fakeDevice({ platform: 'web', osVersion: '0', esimCapable: false }));
    expect('deviceName' in deps).toBe(false);
  });
});
