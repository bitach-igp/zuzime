// @vitest-environment jsdom
// T-1374 TST-WAL-015: the funding-links screen in English and Hebrew: rows, empty state, the confirmation sentence before any end call,
// the invite button, and the Settings row only with the flag on.
import { createSharedAppearance, SharedAppearanceProvider } from './appearance.model.ts';
import { SettingsView } from './index.tsx';
import { createSettingsModel } from './settings.model.ts';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { FundingLinkApi } from '../../src/api.ts';
import { COPY, LocaleProvider, t, type Locale } from '../../src/i18n.ts';
import { memoryRouter } from '../../src/navigation.ts';
import { ApiProvider, type Api } from '../../src/api.ts';
import { RouterProvider } from '../../src/navigation.ts';
import { mobileTheme } from '@zuz/tokens';
import { createFundingLinksEntryModel, createFundingLinksModel } from './funding-links.model.ts';
import ProfileSettingsScreen from './profile.tsx';
import { FundingLinksRow, FundingLinksView } from './funding-links.tsx';

afterEach(cleanup);
const problem = (code: string, status: number) => Object.assign(new Error(code), { code, status });
const A = '0190aaaa-0000-7000-8000-00000000000a';
const B = '0190aaaa-0000-7000-8000-00000000000b';
const C = '0190aaaa-0000-7000-8000-00000000000c';
type Links = Awaited<ReturnType<FundingLinkApi['links']>>;
const FULL: Links = { funders: [{ linkId: A, name: 'Avi Levi', since: '2026-11-01T10:00:00Z' }], funded: [{ linkId: B, since: '2026-11-05T10:00:00Z' }] };

function mount(locale: Locale, opts: { links?: Links; off?: boolean; endFails?: boolean } = {}) {
  const calls: string[] = [];
  const router = memoryRouter('/settings/funding-links');
  const api: Pick<FundingLinkApi, 'links' | 'end'> = {
    links: async () => (opts.off ? Promise.reject(problem('FEATURE_OFF', 404)) : (opts.links ?? FULL)),
    end: async (id) => {
      calls.push(`end:${id}`);
      if (opts.endFails) throw new TypeError('offline');
    },
  };
  render(
    <LocaleProvider value={locale}>
      <FundingLinksView model={createFundingLinksModel({ fundingLinks: api, router })} />
    </LocaleProvider>,
  );
  return { calls, router };
}

describe('FundingLinksView', () => {
  it('shows both sections with name and date, and a fallback when a name is absent', async () => {
    mount('en');
    await act(async () => undefined);
    expect(screen.getByTestId('funding-links-funders-title').textContent).toBe(COPY.en['fundingLinks.supportsYou']);
    expect(screen.getByTestId('funding-links-funded-title').textContent).toBe(COPY.en['fundingLinks.youSupport']);
    expect(screen.getByTestId('funding-links-funders-0').textContent).toContain('Avi Levi · since ');
    expect(screen.getByTestId('funding-links-funders-0').textContent).toContain('2026');
    expect(screen.getByTestId('funding-links-funded-0').textContent).toContain(COPY.en['link.someone']);
    expect(screen.getByTestId('funding-links-invite').textContent).toContain(COPY.en['fundingLinks.invite']);
  });

  it('says the confirmation sentence before any end call, then removes the row after the end', async () => {
    const m = mount('en');
    await act(async () => undefined);
    expect(screen.queryByTestId('funding-links-confirm')).toBeNull();
    fireEvent.click(screen.getByTestId('funding-links-funders-0'));
    expect(screen.getByTestId('funding-links-confirm-sentence').textContent).toBe(COPY.en['fundingLinks.endConfirm']);
    expect(m.calls).toEqual([]);
    fireEvent.click(screen.getByTestId('funding-links-cancel'));
    expect(screen.queryByTestId('funding-links-confirm')).toBeNull();
    expect(m.calls).toEqual([]);
    fireEvent.click(screen.getByTestId('funding-links-funders-0'));
    await act(async () => void fireEvent.click(screen.getByTestId('funding-links-end')));
    expect(m.calls).toEqual([`end:${A}`]);
    expect(screen.queryByTestId('funding-links-funders-0')).toBeNull();
    expect(screen.getByTestId('funding-links-funded-0')).toBeTruthy();
  });

  for (const locale of ['en', 'he'] as const) {
    it(`${locale}: an unnamed or blank row reads Someone in both sections, and the confirm card names the row first`, async () => {
      const links: Links = { funders: [{ linkId: A, name: '   ', since: '2026-11-01T10:00:00Z' }], funded: [{ linkId: B, since: '2026-11-05T10:00:00Z' }, { linkId: C, name: 'Dan <b>', since: '2026-11-06T10:00:00Z' }] };
      const m = mount(locale, { links });
      await act(async () => undefined);
      const c = COPY[locale];
      const someone = c['link.someone'];
      expect(screen.getByTestId('funding-links-funders-0').textContent).toContain(someone);
      expect(screen.getByTestId('funding-links-funded-0').textContent).toContain(someone);
      expect(screen.getByLabelText(`${someone}. ${c['fundingLinks.end']}`, { selector: '[data-testid="funding-links-funders-0"]' })).toBeTruthy();
      expect(document.body.textContent).not.toContain(c['perDiem.funded.titleNoName']);
      fireEvent.click(screen.getByTestId('funding-links-funded-0'));
      expect(screen.getByTestId('funding-links-confirm-name').textContent).toBe(t('fundingLinks.endConfirmName', locale, { name: someone }));
      const card = screen.getByTestId('funding-links-confirm').textContent ?? '';
      expect(card.indexOf(c['fundingLinks.endConfirmName'].replace('{name}', someone))).toBeLessThan(card.indexOf(c['fundingLinks.endConfirm']));
      fireEvent.click(screen.getByTestId('funding-links-cancel'));
      fireEvent.click(screen.getByTestId('funding-links-funded-1'));
      expect(screen.getByTestId('funding-links-confirm-name').textContent).toBe(t('fundingLinks.endConfirmName', locale, { name: 'Dan <b>' }));
      expect(document.querySelector('b')).toBeNull();
      expect(m.calls).toEqual([]);
    });
  }

  it('keeps the row and shows an error when the end fails', async () => {
    mount('en', { endFails: true });
    await act(async () => undefined);
    fireEvent.click(screen.getByTestId('funding-links-funders-0'));
    await act(async () => void fireEvent.click(screen.getByTestId('funding-links-end')));
    expect(screen.getByTestId('funding-links-funders-0')).toBeTruthy();
    expect(screen.getByTestId('funding-links-error').textContent).toBe(COPY.en['common.error.generic']);
  });

  it('shows the empty state with the invite button', async () => {
    mount('en', { links: { funders: [], funded: [] } });
    await act(async () => undefined);
    expect(screen.getByTestId('screen-funding-links').textContent).toContain(COPY.en['fundingLinks.empty']);
    expect(screen.queryByTestId('funding-links-funders-title')).toBeNull();
    expect(screen.getByTestId('funding-links-invite')).toBeTruthy();
  });

  it('opens the invite screen from the button', async () => {
    const m = mount('en');
    await act(async () => undefined);
    fireEvent.click(screen.getByTestId('funding-links-invite'));
    expect(m.router.current()).toBe('/funder/link-invite');
  });

  it('shows the off state with no row and no button while the flag is off', async () => {
    mount('en', { off: true });
    await act(async () => undefined);
    expect(screen.getByTestId('screen-funding-links-off')).toBeTruthy();
    for (const id of ['funding-links-invite', 'funding-links-funders-0', 'funding-links-confirm']) expect(screen.queryByTestId(id)).toBeNull();
  });

  it('renders the Hebrew copy', async () => {
    mount('he');
    await act(async () => undefined);
    expect(screen.getByTestId('screen-funding-links').textContent).toContain(COPY.he['fundingLinks.title']);
    expect(screen.getByTestId('funding-links-funders-title').textContent).toBe(COPY.he['fundingLinks.supportsYou']);
    expect(screen.getByTestId('funding-links-funded-title').textContent).toBe(COPY.he['fundingLinks.youSupport']);
    expect(screen.getByTestId('funding-links-funders-0').textContent).toContain('Avi Levi · מאז');
    expect(screen.getByTestId('funding-links-invite').textContent).toContain(COPY.he['fundingLinks.invite']);
    fireEvent.click(screen.getByTestId('funding-links-funders-0'));
    expect(screen.getByTestId('funding-links-confirm-sentence').textContent).toBe(COPY.he['fundingLinks.endConfirm']);
  });
});

describe('the Settings row', () => {
  function row(features: Record<string, boolean>, locale: Locale = 'en') {
    const router = memoryRouter('/settings/profile');
    render(
      <LocaleProvider value={locale}>
        <FundingLinksRow model={createFundingLinksEntryModel({ capabilities: async () => ({ features }), router })} />
      </LocaleProvider>,
    );
    return router;
  }
  it('appears only with the flag on, and opens the screen', async () => {
    const router = row({ 'wallet.funderLink': true });
    await act(async () => undefined);
    expect(screen.getByTestId('settings-funding-links').textContent).toContain(COPY.en['fundingLinks.title']);
    fireEvent.click(screen.getByTestId('settings-funding-links'));
    expect(router.current()).toBe('/settings/funding-links');
  });
  it('is absent with the flag off or missing', async () => {
    row({ 'wallet.funderLink': false });
    await act(async () => undefined);
    expect(screen.queryByTestId('settings-funding-links')).toBeNull();
    cleanup();
    row({});
    await act(async () => undefined);
    expect(screen.queryByTestId('settings-funding-links')).toBeNull();
  });
  it('reads in Hebrew', async () => {
    row({ 'wallet.funderLink': true }, 'he');
    await act(async () => undefined);
    expect(screen.getByTestId('settings-funding-links').textContent).toContain(COPY.he['fundingLinks.title']);
  });
});

describe('where the row lives (T-1758)', () => {
  const capabilities = async () => ({ entitlements: {}, features: { 'wallet.funderLink': true } });

  it('is on the Settings page', async () => {
    const router = memoryRouter('/settings');
    const none = async () => Promise.reject(new Error('not read'));
    const model = createSettingsModel({ preferences: { get: none }, displayName: { get: none }, recipientProfile: { get: none }, qualification: { mine: none }, referral: { mine: none }, signInMethods: { list: none }, capabilities });
    render(
      <SharedAppearanceProvider value={createSharedAppearance()}>
        <RouterProvider value={router}>
          <SettingsView model={model} />
        </RouterProvider>
      </SharedAppearanceProvider>,
    );
    await act(async () => undefined);
    fireEvent.click(screen.getByTestId('home-funding-links'));
    expect(router.current()).toBe('/settings/funding-links');
  });

  it('is no longer under the profile', async () => {
    const api = { recipientProfile: { get: async () => ({ category: null, program: null, israelConnection: null, updatedAt: null }) }, club: { getCapabilities: capabilities } } as unknown as Api;
    render(
      <ApiProvider value={api}>
        <RouterProvider value={memoryRouter('/settings/profile')}>
          <ProfileSettingsScreen />
        </RouterProvider>
      </ApiProvider>,
    );
    await act(async () => undefined);
    expect(screen.getByTestId('screen-profile-settings')).toBeTruthy();
    expect(screen.queryByTestId('settings-funding-links')).toBeNull();
  });
});

describe('the funding-links files follow the component rules', () => {
  const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  it('uses start and end edges only, no fixed sizes, no raw Text or TextInput', () => {
    for (const f of ['app/settings/funding-links.tsx', 'app/settings/profile.tsx']) {
      const text = fs.readFileSync(path.join(ROOT, f), 'utf8');
      expect(text, f).not.toMatch(/\b(margin|padding|border)(Left|Right)\w*\b|[{,\s](left|right)\s*:|['"](left|right)['"]|row-reverse/);
      expect(text, f).not.toMatch(/(?<![A-Za-z])(height|width):\s*\d|numberOfLines|adjustsFontSizeToFit|allowFontScaling=\{false\}/);
      expect(text, f).not.toMatch(/<(Text|TextInput)\b/);
    }
  });
});

describe('Funding links in the app\u2019s look (T-1954)', () => {
  it('each list is under a heading, and ending a link is the danger button, beside one primary', async () => {
    mount('en');
    await act(async () => undefined);
    expect(screen.getAllByRole('heading').map((h) => h.textContent)).toEqual([COPY.en['fundingLinks.title'], COPY.en['fundingLinks.supportsYou'], COPY.en['fundingLinks.youSupport']]);
    fireEvent.click(screen.getByTestId('funding-links-funders-0'));
    const fill = (id: string) => getComputedStyle(screen.getByTestId(id)).backgroundColor;
    expect(fill('funding-links-end')).toBe(rgb(mobileTheme.light.color.status.danger));
    expect(fill('funding-links-invite')).toBe(rgb(mobileTheme.light.color.action.primary));
  });
});
const rgb = (hex: string) => `rgb(${[1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(', ')})`;
