// @vitest-environment jsdom
// T-1920 TST-AUTH-013: the Sign-in methods screen in English and Hebrew: what each provider shows, a button that names its provider for a
// screen reader, the confirmation before a removal, the hold, the closing line, and the Settings row that leads here.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ApiProvider, type Api, type SignInMethodsApi, type SocialProvider } from '../../src/api.ts';
import { BrowserSignInProvider, type BrowserSignIn } from '../../src/browser-sign-in.ts';
import { COPY, intlLocale, LocaleProvider, t, type Locale } from '../../src/i18n.ts';
import { memoryRouter, RouterProvider } from '../../src/navigation.ts';
import { memorySession, SessionProvider } from '../../src/session.ts';
import { createSharedAppearance, SharedAppearanceProvider } from './appearance.model.ts';
import SettingsScreen from './index.tsx';
import SignInMethodsScreen from './sign-in-methods.tsx';

afterEach(cleanup);
const off = () => Promise.reject(Object.assign(new Error('FEATURE_OFF'), { code: 'FEATURE_OFF', status: 404 }));
const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));

async function mount(locale: Locale, o: { linked?: SocialProvider[]; canLink?: boolean; restrictedUntil?: string; waits?: boolean; listFails?: boolean; screenOf?: () => React.JSX.Element } = {}) {
  const linked = new Set(o.linked ?? []);
  const calls: string[] = [];
  const canLink = o.canLink ?? true;
  const signInMethods: SignInMethodsApi = {
    list: async () => (o.listFails ? Promise.reject(new TypeError('offline')) : !canLink && linked.size === 0 ? off() : { canLink, methods: (['apple', 'google'] as const).map((provider) => ({ provider, linked: linked.has(provider) })) }),
    start: async ({ provider }) => (calls.push(`start ${provider}`), { url: 'https://provider.example/a', expiresAt: '2030-01-01T00:00:00Z' }),
    complete: async () => (calls.push('complete'), linked.add('apple'), signInMethods.list()),
    remove: async (provider) => void (calls.push(`remove ${provider}`), linked.delete(provider)),
  };
  const end = vi.fn();
  const browser: BrowserSignIn = { run: async (begin) => (await begin('C'), o.waits ? new Promise(() => undefined) : { status: 'code', code: 'K', verifier: 'V' }), end };
  const session = memorySession('install-1');
  session.signIn({ accessToken: 'a', refreshToken: 'r', accessExpiresAt: '2030-01-01T00:00:00Z', ...(o.restrictedUntil ? { restrictedUntil: o.restrictedUntil } : {}) });
  const router = memoryRouter('/settings/sign-in-methods');
  const Shown = o.screenOf ?? SignInMethodsScreen;
  const api = { signInMethods, preferences: { get: off }, displayName: { get: off }, recipientProfile: { get: off }, qualification: { mine: off }, referral: { mine: off }, club: { getCapabilities: off } } as unknown as Api;
  const view = render(
    <RouterProvider value={router}>
      <LocaleProvider value={locale}>
        <ApiProvider value={api}>
          <SessionProvider value={session}>
            <BrowserSignInProvider value={browser}>
              <SharedAppearanceProvider value={createSharedAppearance()}>
                <Shown />
              </SharedAppearanceProvider>
            </BrowserSignInProvider>
          </SessionProvider>
        </ApiProvider>
      </LocaleProvider>
    </RouterProvider>,
  );
  await settle();
  return { calls, end, router, view };
}
const press = async (id: string) => {
  fireEvent.click(screen.getByTestId(id));
  await settle();
};
const text = (id: string) => screen.getByTestId(id).textContent ?? '';
const NAME = { apple: 'Apple', google: 'Google' } as const;

for (const locale of ['en', 'he'] as const) {
  const c = COPY[locale];
  const say = (key: keyof typeof c, provider: SocialProvider) => t(key, locale, { provider: NAME[provider] });

  describe(`Sign-in methods in ${locale === 'en' ? 'English' : 'Hebrew, right to left'} (T-1920)`, () => {
    it('shows the passkey as the main method, then Apple and Google with what the server said, and the two promises', async () => {
      await mount(locale, { linked: ['google'] });
      expect(text('signin-methods-passkey')).toContain(c['signInMethods.passkey.main']);
      expect(text('signin-methods-apple')).toContain(c['signInMethods.notAdded']);
      expect(text('signin-methods-google')).toContain(c['signInMethods.added']);
      const page = text('screen-sign-in-methods');
      const at = [c['signInMethods.passkey.main'], 'Apple', 'Google'].map((x) => page.indexOf(x));
      expect(at).toEqual([...at].sort((a, b) => a - b));
      expect(page).toContain(c['signInMethods.about.passkey']);
      expect(page).toContain(c['signInMethods.about.privacy']);
      expect(page).not.toMatch(/\{\w+\}|signInMethods\./);
      expect(getComputedStyle(screen.getByText(c['signInMethods.about.passkey'])).direction).toBe(locale === 'he' ? 'rtl' : 'ltr');
    });

    it('each button names its provider for a screen reader', async () => {
      await mount(locale, { linked: ['google'] });
      const names = () => screen.getAllByRole('button').map((b) => b.getAttribute('aria-label'));
      expect(names()).toEqual([say('signInMethods.add', 'apple'), say('signInMethods.remove', 'google')]);
      await press('signin-methods-remove-google');
      expect(names()).toEqual([say('signInMethods.add', 'apple'), say('signInMethods.remove.yes', 'google'), c['common.cancel']]);
    });

    it('adds after the browser and says so', async () => {
      const m = await mount(locale);
      await press('signin-methods-add-apple');
      expect(m.calls).toEqual(['start apple', 'complete']);
      expect(text('signin-methods-notice')).toBe(say('signInMethods.done.added', 'apple'));
      expect(text('signin-methods-apple')).toContain(c['signInMethods.added']);
    });

    it('asks before it removes', async () => {
      const m = await mount(locale, { linked: ['apple'] });
      await press('signin-methods-remove-apple');
      expect(text('signin-methods-confirm')).toContain(say('signInMethods.remove.ask', 'apple'));
      expect(m.calls).toEqual([]);
      await press('signin-methods-remove-no');
      expect(screen.queryByTestId('signin-methods-confirm')).toBeNull();
      expect(m.calls).toEqual([]);
      await press('signin-methods-remove-apple');
      await press('signin-methods-remove-yes');
      expect(m.calls).toEqual(['remove apple']);
      expect(text('signin-methods-notice')).toBe(say('signInMethods.done.removed', 'apple'));
      expect(text('signin-methods-apple')).toContain(c['signInMethods.notAdded']);
    });

    it('in the recovery hold "Add" is off with the time it ends, and "Remove" is not', async () => {
      const until = new Date(Date.now() + 3_600_000).toISOString();
      const m = await mount(locale, { linked: ['google'], restrictedUntil: until });
      const when = new Date(until).toLocaleString(intlLocale(locale), { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
      expect(text('signin-methods-hold')).toBe(t('signInMethods.hold', locale, { until: when }));
      expect(screen.getByTestId('signin-methods-add-apple').getAttribute('aria-disabled')).toBe('true');
      expect(screen.getByTestId('signin-methods-remove-google').getAttribute('aria-disabled')).not.toBe('true');
      await press('signin-methods-add-apple');
      expect(m.calls).toEqual([]);
    });

    it('with adding off it shows the linked one alone, and the closing line once it is removed', async () => {
      await mount(locale, { linked: ['google'], canLink: false });
      expect(screen.queryByTestId('signin-methods-apple')).toBeNull();
      expect(screen.queryByTestId('signin-methods-add-apple')).toBeNull();
      await press('signin-methods-remove-google');
      await press('signin-methods-remove-yes');
      expect(text('signin-methods-notice')).toBe(say('signInMethods.done.removed', 'google'));
      expect(text('signin-methods-off')).toBe(c['signInMethods.off']);
      expect(screen.queryByTestId('signin-methods-google')).toBeNull();
      expect(screen.queryByTestId('signin-methods-error')).toBeNull();
    });

    it('the Settings row leads here while the read answers', async () => {
      const m = await mount(locale, { screenOf: SettingsScreen });
      expect(text('home-sign-in-methods')).toContain(c['signInMethods.title']);
      await press('home-sign-in-methods');
      expect(m.router.current()).toBe('/settings/sign-in-methods');
      cleanup();
      await mount(locale, { screenOf: SettingsScreen, canLink: false });
      expect(screen.getByTestId('screen-settings')).toBeTruthy();
      expect(screen.queryByTestId('home-sign-in-methods')).toBeNull();
    });
  });
}

describe('Sign-in methods, the screen itself (T-1920)', () => {
  it('leaving it ends an open browser flow', async () => {
    const m = await mount('en', { waits: true });
    await press('signin-methods-add-apple');
    expect(m.end).not.toHaveBeenCalled();
    m.view.unmount();
    expect(m.end).toHaveBeenCalledTimes(1);
    expect(m.calls).toEqual(['start apple']);
  });

  it('a list that cannot be read shows the reason and "Try again", and no provider', async () => {
    await mount('en', { listFails: true });
    expect(text('signin-methods-error')).toBe(COPY.en['signInMethods.error.offline']);
    expect(screen.getByTestId('signin-methods-retry')).toBeTruthy();
    for (const p of ['apple', 'google']) expect(screen.queryByTestId(`signin-methods-${p}`)).toBeNull();
  });
});

describe('Sign-in methods in the app\u2019s look (T-1954)', () => {
  it('each method has its icon, and the removal question sits in its method\u2019s card', async () => {
    await mount('en', { linked: ['apple'] });
    const icon = (id: string, name: string) => screen.getByTestId(id).querySelector(`img[src*="${name}"]`);
    await waitFor(() => {
      expect(icon('signin-methods-passkey', 'lock')).not.toBeNull();
      for (const p of ['apple', 'google']) expect(icon(`signin-methods-${p}`, 'link'), p).not.toBeNull();
    });
    await press('signin-methods-remove-apple');
    // Not a card inside a card: the question has no surface of its own.
    expect(getComputedStyle(screen.getByTestId('signin-methods-confirm')).backgroundColor).toMatch(/^(|rgba\(0, 0, 0, 0\))$/);
  });
});
