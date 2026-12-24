// @vitest-environment jsdom
// T-1945 (REQ-UX-001, REQ-UX-003, TST-UX-001): the Settings page as drawn and spoken, in English and Hebrew.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mobileTheme } from '@zuz/tokens';

const phone = vi.hoisted(() => ({ width: 390, fontScale: 1 }));
vi.mock('react-native', async (original) => ({
  ...(await original<object>()),
  useWindowDimensions: () => ({ width: phone.width, height: 844, scale: 1, fontScale: phone.fontScale }),
}));

// react-native-web draws no accessibility hint, so the hints are read from what the row and the button are given.
const hints = vi.hoisted(() => new Map<string, string | undefined>());
const icons = vi.hoisted(() => new Map<string, unknown>());
vi.mock('../../src/components/ListRow.tsx', async (original) => {
  const real = await original<typeof Row>();
  return { ...real, ListRow: (p: Row.ListRowProps) => (hints.set(p.testID!, p.accessibilityHint), icons.set(p.testID!, p.icon), (<real.ListRow {...p} />)) };
});
vi.mock('../../src/components/Button.tsx', async (original) => {
  const real = await original<typeof Btn>();
  return { ...real, Button: (p: Btn.ButtonProps) => (hints.set(p.testID!, p.accessibilityHint), (<real.Button {...p} />)) };
});

import type * as Btn from '../../src/components/Button.tsx';
import type * as Row from '../../src/components/ListRow.tsx';
import { ApiProvider, type Api } from '../../src/api.ts';
import { LocaleProvider, t, type Locale } from '../../src/i18n.ts';
import { memoryRouter, RouterProvider } from '../../src/navigation.ts';
import { memorySession, SessionProvider, type Session } from '../../src/session.ts';
import { SignOutProvider } from '../../src/sign-out.ts';
import { createSharedAppearance, SharedAppearanceProvider } from './appearance.model.ts';
import SettingsScreen from './index.tsx';

afterEach(() => {
  cleanup();
  phone.width = 390;
  phone.fontScale = 1;
  hints.clear();
  icons.clear();
});

const never = <T,>() => new Promise<T>(() => undefined);
const down = () => Promise.reject(new Error('down'));

function api(mode: 'on' | 'down' | 'waits' = 'on', name: string | null = 'Dana E.', grants = 0): Api {
  const a = <T,>(v: T) => (mode === 'on' ? Promise.resolve(v) : mode === 'down' ? down() : never<T>());
  return {
    preferences: { get: () => a({ receiveCurrency: 'USD', theme: 'light' }) },
    displayName: { get: () => a(name === null ? {} : { displayName: name }) },
    recipientProfile: { get: () => a({ category: 'university_student' }) },
    qualification: { mine: () => a({ status: 'verified' }) },
    referral: { mine: () => a({ code: null }) },
    signInMethods: { list: () => a({ methods: [] }) },
    club: { getCapabilities: () => a({ features: { 'wallet.funderLink': true, 'billing.stripe': true } }) },
    status: { get: () => a({ capabilities: { wallet: 'ok', card: 'ok', p2p: 'ok', fx: 'ok', payouts: 'ok' }, features: {} }) },
    grants: { listAgentGrants: () => a({ items: Array.from({ length: grants }, (_, i) => ({ id: `g${i}` })) }) },
  } as unknown as Api;
}
/** A token whose subject is a member id. */
const token = (n: number) => `h.${btoa(JSON.stringify({ sub: `00000000-0000-7000-8000-00000000000${n}` }))}.s`;

async function mount(opts: { locale?: Locale; api?: Api; theme?: 'light' | 'dark' | 'system'; session?: Session; behind?: string } = {}) {
  const router = memoryRouter(opts.behind ?? '/settings');
  if (opts.behind) router.push('/settings');
  const shared = createSharedAppearance();
  shared.store.patch({ theme: opts.theme ?? 'light' });
  const session = opts.session ?? memorySession('device');
  const tree = (a: Api) => (
    <ApiProvider value={a}>
      <SessionProvider value={session}>
        <SharedAppearanceProvider value={shared}>
          <LocaleProvider value={opts.locale ?? 'en'}>
            <SignOutProvider value={() => session.signOut()}>
              <RouterProvider value={router}>
                <SettingsScreen />
              </RouterProvider>
            </SignOutProvider>
          </LocaleProvider>
        </SharedAppearanceProvider>
      </SessionProvider>
    </ApiProvider>
  );
  const first = opts.api ?? api();
  const view = render(tree(first));
  await act(async () => undefined);
  await act(async () => undefined);
  return { router, shared, session, rerender: () => view.rerender(tree(first)) };
}

const page = () => screen.getByTestId('screen-settings');
const controls = () => Array.from(page().querySelectorAll('[role="button"]'));
const press = (id: string) => act(async () => void fireEvent.click(screen.getByTestId(id)));
const label = (id: string) => screen.getByTestId(id).getAttribute('aria-label');

describe('TST-UX-001 the Settings page (T-1945)', () => {
  for (const locale of ['en', 'he'] as const) {
    it(`${locale}: the title is a heading, and so is each group`, async () => {
      await mount({ locale });
      const headings = screen.getAllByRole('heading').map((h) => h.textContent);
      expect(headings).toEqual([t('settings.title', locale), t('settings.group.money', locale), t('settings.group.you', locale), t('settings.group.app', locale), t('settings.group.more', locale)]);
    });

    it(`${locale}: the name button says the name, what it is for and Edit`, async () => {
      const { router } = await mount({ locale });
      const name = screen.getByTestId('home-your-name');
      for (const part of ['Dana E.', t('settings.name.hint', locale), t('settings.edit', locale)]) {
        expect(name.textContent).toContain(part);
        expect(label('home-your-name')).toContain(part);
      }
      expect(name.textContent).toContain('D');
      await press('home-your-name');
      expect(router.current()).toBe('/settings/name');
    });

    it(`${locale}: Close account is the last control, with the words of Home's row as its hint`, async () => {
      for (const mode of ['on', 'down', 'waits'] as const) {
        const { router } = await mount({ locale, api: api(mode) });
        expect(controls().at(-1)?.getAttribute('data-testid'), mode).toBe('home-close');
        expect(label('home-close')).toBe(t('close.entry', locale));
        expect(hints.get('home-close')).toBe(t('close.entry.hint', locale));
        await press('home-close');
        expect(router.current()).toBe('/settings/close');
        cleanup();
      }
    });

    it(`${locale}: Passkeys and devices opens its screen, whether the reads answer, fail or wait (T-1746)`, async () => {
      for (const mode of ['on', 'down', 'waits'] as const) {
        const { router } = await mount({ locale, api: api(mode) });
        expect(label('home-passkeys'), mode).toBe(t('passkeys.title', locale));
        await press('home-passkeys');
        expect(router.current(), mode).toBe('/settings/passkeys');
        expect(controls().at(-1)?.getAttribute('data-testid'), mode).toBe('home-close');
        cleanup();
      }
    });

    it(`${locale}: with no name the button says to add one`, async () => {
      await mount({ locale, api: api('on', null) });
      expect(screen.getByTestId('home-your-name').textContent).toContain(t('settings.name.none', locale));
      expect(label('home-your-name')).toContain(t('settings.name.none', locale));
    });

    it(`${locale}: a row speaks its title and its value, with Home's subtitle as its hint`, async () => {
      await mount({ locale });
      expect(['home-profile', 'home-qualification', 'home-referral', 'home-legal', 'home-notifications'].map((id) => hints.get(id))).toEqual([t('profile.entry.hint', locale), t('qualification.entry.hint', locale), t('referral.entry.hint', locale), t('legal.entry.hint', locale), undefined]);
      expect(label('home-receive-in')).toBe(`${t('home.receiveIn', locale)}. ${t('settings.value.USD', locale)}`);
      expect(label('home-qualification')).toBe(`${t('qualification.entry', locale)}. ${t('settings.qualification.verified', locale)}`);
      expect(label('home-notifications')).toBe(t('notifications.title', locale));
    });
  }

  it('in Hebrew the name row runs right to left, and the member’s name is its own run', async () => {
    await mount({ locale: 'he' });
    expect(getComputedStyle(screen.getByTestId('home-your-name')).direction).toBe('rtl');
    expect(screen.getByTestId('home-your-name').textContent).toContain('\u2068Dana E.\u2069');
  });

  it('a name that could not be read is neither shown nor said to be missing', async () => {
    for (const mode of ['down', 'waits'] as const) {
      await mount({ api: api(mode) });
      const name = screen.getByTestId('home-your-name');
      expect(name.textContent).toContain(t('home.yourName', 'en'));
      expect(name.textContent).not.toContain(t('settings.name.none', 'en'));
      cleanup();
    }
  });

  it('a name with markup shows as text', async () => {
    await mount({ api: api('on', '<img src=x onerror=alert(1)>') });
    expect(screen.getByTestId('home-your-name').textContent).toContain('<img src=x onerror=alert(1)>');
    expect(page().querySelector('img[src="x"]')).toBeNull();
  });

  it('every control is at least 44 high and a button', async () => {
    await mount();
    for (const el of controls()) {
      const box = el.getAttribute('data-testid') === 'home-close' || el.getAttribute('data-testid') === 'home-your-name' ? el : el.firstElementChild!;
      expect(parseFloat(getComputedStyle(box).minHeight), el.getAttribute('data-testid')!).toBeGreaterThanOrEqual(mobileTheme.light.size.touch);
    }
    expect(controls().length).toBe(16);
  });

  it('a change of appearance shows without reading again, and a row opens its screen', async () => {
    const { shared, router } = await mount();
    expect(label('home-appearance')).toBe('Appearance. Light');
    await act(async () => shared.store.patch({ theme: 'dark' }));
    expect(label('home-appearance')).toBe('Appearance. Dark');
    await press('home-appearance');
    expect(router.current()).toBe('/settings/appearance');
  });

  it('after a change of member nothing of the earlier one is left', async () => {
    const session = memorySession('device');
    session.signIn({ accessToken: token(1), refreshToken: 'r' } as never);
    let member = api();
    const source = new Proxy({} as Api, { get: (_, k) => member[k as keyof Api] });
    const { rerender } = await mount({ session, api: source });
    expect(screen.getByTestId('home-your-name').textContent).toContain('Dana E.');
    member = api('waits');
    session.signIn({ accessToken: token(2), refreshToken: 'r' } as never);
    await act(async () => rerender());
    expect(page().textContent).not.toContain('Dana E.');
    expect(page().textContent).not.toContain(t('settings.value.USD', 'en'));
    expect(screen.queryByTestId('home-profile')).toBeNull();
  });

  describe('TST-AGT-008 the Assistants row (T-1871, REQ-AGT-008)', () => {
    const more = () => Array.from(screen.getByTestId('home-legal').parentElement!.children, (e) => e.getAttribute('data-testid'));
    for (const locale of ['en', 'he'] as const) {
      it(`${locale}: with a grant it is above Legal, Close account stays last, and it opens the screen`, async () => {
        const { router } = await mount({ locale, api: api('on', 'Dana E.', 1) });
        expect(more()).toEqual(['home-referral', 'home-family', 'home-funder-entry', 'home-assistants', 'home-legal']);
        expect(label('home-assistants')).toBe(t('grants.title', locale));
        expect(hints.get('home-assistants')).toBe(t('grants.entry.hint', locale));
        expect(controls().at(-1)?.getAttribute('data-testid')).toBe('home-close');
        await press('home-assistants');
        expect(router.current()).toBe('/settings/assistants');
      });

      it(`${locale}: with the surface off and no grant nothing of it is drawn`, async () => {
        await mount({ locale });
        expect(screen.queryByTestId('home-assistants')).toBeNull();
        expect(page().textContent).not.toContain(t('grants.title', locale));
        expect(more()).toEqual(['home-referral', 'home-family', 'home-funder-entry', 'home-legal']);
      });
    }
  });

  describe('Sign out (T-1743, REQ-AUTH-007)', () => {
    const signedIn = (n = 1) => {
      const session = memorySession('device');
      session.signIn({ accessToken: token(n), refreshToken: 'r' } as never);
      return session;
    };

    for (const locale of ['en', 'he'] as const) {
      it(`${locale}: the last row of App, with its icon, whether the reads answer, fail or wait`, async () => {
        for (const mode of ['on', 'down', 'waits'] as const) {
          await mount({ locale, api: api(mode), session: signedIn() });
          const row = screen.getByTestId('home-sign-out');
          expect(label('home-sign-out'), mode).toBe(t('signOut.entry', locale));
          const card = row.parentElement!;
          expect(Array.from(card.children, (e) => e.getAttribute('data-testid')), mode).toEqual(['home-appearance', 'home-notifications', ...(mode === 'on' ? ['home-sign-in-methods'] : []), 'home-passkeys', 'home-sign-out']);
          expect(card.parentElement!.textContent, mode).toContain(t('settings.group.app', locale));
          expect(icons.get('home-sign-out'), mode).toEqual({ name: 'smartphone', tint: 'orange', small: true });
          expect(controls().at(-1)?.getAttribute('data-testid'), mode).toBe('home-close');
          cleanup();
        }
      });

      it(`${locale}: the first tap asks in place, cancel keeps the session, confirm leaves only sign-in on the stack`, async () => {
        const { router, session } = await mount({ locale, session: signedIn(), behind: '/(tabs)/home' });
        await press('home-sign-out');
        expect(screen.getByText(t('signOut.ask', locale)).getAttribute('aria-live')).toBe('polite');
        expect(screen.queryByTestId('home-sign-out')).toBeNull();
        expect(controls().at(-1)?.getAttribute('data-testid')).toBe('home-close');
        await press('home-sign-out-cancel');
        expect(screen.queryByTestId('home-sign-out-ask')).toBeNull();
        expect(session.current()).toBeDefined();
        expect(router.history).toEqual(['/(tabs)/home', '/settings']);
        await press('home-sign-out');
        await press('home-sign-out-confirm');
        expect(session.current()).toBeUndefined();
        expect(router.history).toEqual(['/(auth)/sign-in']);
      });
    }

    it('another member who signs in sees no open question', async () => {
      const session = signedIn(1);
      const { rerender } = await mount({ session });
      await press('home-sign-out');
      expect(screen.getByTestId('home-sign-out-ask')).toBeTruthy();
      session.signOut();
      session.signIn({ accessToken: token(2), refreshToken: 'r' } as never);
      await act(async () => rerender());
      expect(screen.queryByTestId('home-sign-out-ask')).toBeNull();
      expect(screen.getByTestId('home-sign-out')).toBeTruthy();
    });
  });

  for (const [width, fontScale] of [[320, 1], [390, 2]] as const) {
    it(`at ${width} wide with text ${fontScale * 100}% the name keeps its words and Edit goes under it`, async () => {
      phone.width = width;
      phone.fontScale = fontScale;
      await mount();
      expect(screen.getByTestId('settings-name-text').textContent).toContain(t('settings.edit', 'en'));
    });
  }

  it('at the usual size Edit is at the far end', async () => {
    await mount();
    expect(screen.getByTestId('settings-name-text').textContent).not.toContain(t('settings.edit', 'en'));
  });

  it('uses start and end edges only and no raw text, so the layout mirrors right to left', () => {
    const source = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'index.tsx'), 'utf8');
    expect(source).not.toMatch(/\b(margin|padding|border)(Left|Right)\w*\b|[{,\s](left|right)\s*:|['"](left|right)['"]|row-reverse/);
    expect(source).not.toMatch(/<(Text|TextInput)\b/);
  });
});
