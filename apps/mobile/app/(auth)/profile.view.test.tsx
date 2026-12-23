// @vitest-environment jsdom
// T-1102 view checks through react-native-web: the choice marks the selected category, the count is live, Continue
// without it appears only after a failed save, Hebrew renders its own copy; and the new screens obey the source rules
// of rtl.test.tsx (start/end edges, font scaling on, no fixed sizes).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { RecipientProfileApi } from '../../src/api.ts';
import { COPY, LocaleProvider, type Locale } from '../../src/i18n.ts';
import { memoryRouter } from '../../src/navigation.ts';
import { createProfileModel } from './profile.model.ts';
import ProfileScreen, { ProfileView } from './profile.tsx';
import { ApiProvider, type Api } from '../../src/api.ts';
import { RouterProvider } from '../../src/navigation.ts';
import { SeenStoreProvider } from '../../src/seen-store.ts';
import { memorySession, SessionProvider } from '../../src/session.ts';

afterEach(cleanup);
const UNSET = { category: null, program: null, israelConnection: null, updatedAt: null } as const;

function mount(locale: Locale, failSave = false) {
  const api: RecipientProfileApi = {
    get: async () => UNSET,
    set: async () => {
      if (failSave) throw new TypeError('offline');
      return { ...UNSET, category: 'other', updatedAt: 'x' };
    },
  };
  const router = memoryRouter('/(auth)/profile');
  const model = createProfileModel({ profile: api, router, context: 'onboarding', returnTo: '/' });
  render(
    <LocaleProvider value={locale}>
      <ProfileView model={model} context="onboarding" />
    </LocaleProvider>,
  );
  return { router };
}

describe('ProfileView', () => {
  it('marks the chosen category, counts the statement live and enables Continue only with a category', async () => {
    mount('en');
    await act(async () => undefined);
    expect(screen.getByTestId('profile-category-rabbi').getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByTestId('profile-save').getAttribute('aria-disabled')).toBe('true');
    expect(screen.getByTestId('profile-count').textContent).toBe('0 of 280');
    fireEvent.click(screen.getByTestId('profile-category-rabbi'));
    expect(screen.getByTestId('profile-category-rabbi').getAttribute('aria-pressed')).toBe('true');
    fireEvent.change(screen.getByTestId('profile-connection'), { target: { value: 'שלום' } });
    expect(screen.getByTestId('profile-count').textContent).toBe('4 of 280');
    expect(screen.queryByTestId('profile-continue-without')).toBeNull();
  });

  it('after a failed save keeps the text and offers Continue without it, which goes on', async () => {
    const { router } = mount('en', true);
    await act(async () => undefined);
    fireEvent.click(screen.getByTestId('profile-category-other'));
    fireEvent.change(screen.getByTestId('profile-connection'), { target: { value: 'kept' } });
    await act(async () => void fireEvent.click(screen.getByTestId('profile-save')));
    expect(screen.getByTestId('profile-error')).toBeTruthy();
    expect((screen.getByTestId('profile-connection') as HTMLInputElement).value).toBe('kept');
    await act(async () => void fireEvent.click(screen.getByTestId('profile-continue-without')));
    expect(router.current()).toBe('/');
  });

  it('the chosen category has the check icon, said as selected, and no tick character (T-1949)', async () => {
    mount('en');
    await act(async () => undefined);
    const checks = (id: string) => screen.getByTestId(id).querySelectorAll('img[src$="check.png"]').length;
    expect(checks('profile-category-rabbi')).toBe(0);
    fireEvent.click(screen.getByTestId('profile-category-rabbi'));
    expect([checks('profile-category-rabbi'), checks('profile-category-other')]).toEqual([1, 0]);
    expect(screen.getByTestId('screen-profile-onboarding').textContent).not.toContain('✓');
    expect(screen.getByRole('heading', { name: COPY.en['profile.category.label'] })).toBeTruthy();
  });

  it('renders Hebrew copy', async () => {
    mount('he');
    await act(async () => undefined);
    expect(screen.getByTestId('profile-category-rabbi').textContent).toContain(COPY.he['profile.category.rabbi']);
    expect(screen.getByTestId('profile-count').textContent).toBe('0 מתוך 280');
  });
});

describe('ProfileScreen marks the provided seen store (T-1758)', () => {
  it('writes only the flag for the signed-in member', async () => {
    const items = new Map<string, string>();
    const member = '0190aaaa-0000-7000-8000-0000000000e4';
    const session = memorySession('view-seen');
    session.signIn({ accessToken: `h.${btoa(JSON.stringify({ sub: member }))}.s`, refreshToken: 'r', accessExpiresAt: '2030-01-01T00:00:00Z' });
    render(
      <ApiProvider value={{ recipientProfile: { get: async () => UNSET } } as unknown as Api}>
        <SessionProvider value={session}>
          <RouterProvider value={memoryRouter('/(auth)/profile')}>
            <SeenStoreProvider value={{ getItem: (k) => items.get(k) ?? null, setItem: (k, v) => void items.set(k, v) }}>
              <ProfileScreen />
            </SeenStoreProvider>
          </RouterProvider>
        </SessionProvider>
      </ApiProvider>,
    );
    await act(async () => undefined);
    expect([...items]).toEqual([[`profile.prompted.${member}`, '1']]);
  });
});

describe('the new screens follow the component rules', () => {
  const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const files = ['app/(auth)/profile.tsx', 'app/settings/profile.tsx'].map((f) => ({ f, text: fs.readFileSync(path.join(ROOT, f), 'utf8') }));
  it('uses start and end edges only, no fixed sizes, no raw Text or TextInput that could skip font scaling', () => {
    for (const { f, text } of files) {
      expect(text, f).not.toMatch(/\b(margin|padding|border)(Left|Right)\w*\b|[{,\s](left|right)\s*:|['"](left|right)['"]|row-reverse/);
      expect(text, f).not.toMatch(/(?<![A-Za-z])(height|width):\s*\d|numberOfLines|adjustsFontSizeToFit|allowFontScaling=\{false\}/);
      // Text comes only from Txt and TextField, whose own sources keep allowFontScaling on (rtl.test.tsx).
      expect(text, f).not.toMatch(/<(Text|TextInput)\b/);
    }
  });
});
