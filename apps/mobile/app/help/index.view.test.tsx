// @vitest-environment jsdom
// T-1267: the Help hub renders inside the provider the root layout mounts, shows only the contacts that exist, has no chat row,
// and offers Emergency only with a number. A deep link to Emergency without a number lands on a calm not-available screen.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type * as ReactNative from 'react-native';
import { createRootDeps, RootLayoutView } from '../_layout.tsx';
import { COPY, type Locale } from '../../src/i18n.ts';
import { recordingOpener } from '../../src/linking.ts';
import { memoryRouter } from '../../src/navigation.ts';
import type { SupportContacts } from '../../src/support.ts';
import { createEmergencyModel } from './emergency.model.ts';
import { EmergencyView } from './emergency.tsx';
import HelpHubScreen from './index.tsx';

vi.mock('react-native', async (orig) => ({ ...(await orig<typeof ReactNative>()), useColorScheme: () => 'light' }));
vi.mock('expo-router', () => ({ Slot: () => null, useRouter: () => ({}), useSegments: () => [], useGlobalSearchParams: () => ({}), useRootNavigationState: () => ({ key: 'root' }) }));

afterEach(cleanup);

const all: SupportContacts = { email: 'support@zuzime.com', helpLine: '+97231234567', whatsapp: '+972501234567', emergency: '+97239999999', faqUrl: 'https://zuzime.com/help' };

/** The hub inside the real root layout, built from a config the way the app builds it. */
function mount(support: SupportContacts | undefined, locale: Locale = 'en') {
  const deps = { ...createRootDeps({ apiUrl: 'http://localhost:3000', appEnv: 'development', ...(support ? { support } : {}) }), locale };
  const opener = recordingOpener();
  const router = memoryRouter('/');
  render(
    <RootLayoutView deps={{ ...deps, opener }} router={router} segments={['(tabs)', 'help']} ready={false}>
      <HelpHubScreen />
    </RootLayoutView>,
  );
  return { opener, router };
}

describe('Help hub (T-1267)', () => {
  it('with only an e-mail configured it renders one row and no Emergency button', () => {
    const { opener } = mount({ email: 'support@zuzime.com' });
    expect(screen.getByTestId('screen-help')).toBeTruthy();
    expect(screen.getByTestId('help-email')).toBeTruthy();
    for (const id of ['help-call', 'help-whatsapp', 'help-faq', 'help-chat', 'help-emergency']) expect(screen.queryByTestId(id), id).toBeNull();
    fireEvent.click(screen.getByTestId('help-email'));
    expect(opener.opened).toEqual(['mailto:support@zuzime.com']);
  });

  it('with every value it renders four rows and Emergency, and no chat row', () => {
    const { opener, router } = mount(all);
    for (const id of ['help-call', 'help-whatsapp', 'help-email', 'help-faq', 'help-emergency']) expect(screen.getByTestId(id), id).toBeTruthy();
    expect(screen.queryByTestId('help-chat')).toBeNull();
    fireEvent.click(screen.getByTestId('help-call'));
    fireEvent.click(screen.getByTestId('help-whatsapp'));
    fireEvent.click(screen.getByTestId('help-faq'));
    expect(opener.opened).toEqual(['tel:+97231234567', 'https://wa.me/972501234567', 'https://zuzime.com/help']);
    fireEvent.click(screen.getByTestId('help-emergency'));
    expect(router.current()).toBe('/help/emergency');
  });

  it('a development build with no contacts configured renders Help without throwing and shows no contact rows', () => {
    mount(undefined);
    expect(screen.getByTestId('screen-help')).toBeTruthy();
    for (const id of ['help-call', 'help-whatsapp', 'help-email', 'help-faq', 'help-chat', 'help-emergency']) expect(screen.queryByTestId(id), id).toBeNull();
  });

  it('promises no round-the-clock line, no chat and no off-feature subjects, in English or Hebrew', () => {
    for (const locale of ['en', 'he'] as const) {
      const text = ['help.subtitle', 'help.call', 'help.call.sub', 'help.whatsapp', 'help.email', 'help.faq.sub', 'emergency.unavailable'] as const;
      for (const k of text) expect(COPY[locale][k], `${locale} ${k}`).not.toMatch(/24\s*\/\s*7|any hour|esim|insurance|eSIM|ביטוח|בכל שעה/i);
      expect(Object.keys(COPY[locale]).filter((k) => k.startsWith('help.chat'))).toEqual([]);
    }
  });

  it('the Help row names the call only (T-1856)', () => {
    mount(all);
    expect(screen.getByRole('button', { name: COPY.en['help.emergency'] })).toBeTruthy();
    expect(COPY.en['help.emergency.sub']).toBe('Call our emergency line');
    expect(COPY.he['help.emergency.sub']).toBe('שיחה לקו החירום');
  });

  it('no emergency copy names a case, a location, a funder or a number of minutes, in either language (T-1856)', () => {
    for (const locale of ['en', 'he'] as const) {
      const keys = Object.keys(COPY[locale]).filter((k) => k.startsWith('emergency.') || k.startsWith('help.emergency')) as (keyof (typeof COPY)['en'])[];
      expect(keys).toContain('emergency.subtitle');
      for (const k of keys) expect(COPY[locale][k], `${locale} ${k}`).not.toMatch(/\bcase\b|location|funder|family|minute|call you back|\{sla\}|\{caseId\}|פנייה|מיקום|מממן|משפחה|דקה|דקות|נחזור/i);
    }
  });
});

describe('Write to us (T-1859)', () => {
  function hub(on: boolean, cases: number) {
    const base = createRootDeps({ apiUrl: 'http://localhost:3000', appEnv: 'development' });
    const api = {
      ...base.api,
      help: { list: async () => ({ items: Array.from({ length: cases }, (_, i) => ({ id: String(i) })) }) },
      club: { getCapabilities: async () => ({ features: { 'concierge.partner': on }, entitlements: {} }) },
    } as unknown as typeof base.api;
    const router = memoryRouter('/help');
    render(
      <RootLayoutView deps={{ ...base, api }} router={router} segments={['help']} ready={false}>
        <HelpHubScreen />
      </RootLayoutView>,
    );
    return router;
  }

  for (const [on, cases] of [[true, 0], [false, 1]] as const) {
    it(`the row opens the cases (flag ${on ? 'on' : 'off'}, ${cases} cases)`, async () => {
      const router = hub(on, cases);
      fireEvent.click(await waitFor(() => screen.getByTestId('help-write')));
      expect(router.current()).toBe('/help/cases');
    });
  }

  it('the flag off and no case shows no row', async () => {
    hub(false, 0);
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByTestId('help-write')).toBeNull();
  });
});

describe('Emergency without a number (T-1267)', () => {
  it('shows a calm not-available state, with no call button', () => {
    const model = createEmergencyModel({ opener: recordingOpener(), support: { email: 'support@zuzime.com' } });
    const deps = createRootDeps({ apiUrl: 'http://localhost:3000', appEnv: 'development' });
    render(
      <RootLayoutView deps={deps} router={memoryRouter('/')} segments={['help', 'emergency']} ready={false}>
        <EmergencyView model={model} />
      </RootLayoutView>,
    );
    expect(screen.getByTestId('emergency-unavailable')).toBeTruthy();
    expect(screen.queryByTestId('emergency-call')).toBeNull();
  });
});

describe('Help rows in the app\'s look (T-1951)', () => {
  const icons = (el: Element) => Array.from(el.querySelectorAll('img')).map((i) => /([a-z0-9-]+)\.png$/.exec(i.getAttribute('src') ?? '')?.[1]);

  it('each way to reach us has its icon on a tile', () => {
    mount(all);
    for (const [id, icon] of [['help-call', 'smartphone'], ['help-whatsapp', 'users'], ['help-email', 'file-text'], ['help-faq', 'tab-help']] as const) expect(icons(screen.getByTestId(id))[0], id).toBe(icon);
  });

  it('and so has Write to us', async () => {
    const base = createRootDeps({ apiUrl: 'http://localhost:3000', appEnv: 'development' });
    const api = { ...base.api, help: { list: async () => ({ items: [] }) }, club: { getCapabilities: async () => ({ features: { 'concierge.partner': true }, entitlements: {} }) } } as unknown as typeof base.api;
    render(
      <RootLayoutView deps={{ ...base, api }} router={memoryRouter('/help')} segments={['help']} ready={false}>
        <HelpHubScreen />
      </RootLayoutView>,
    );
    await waitFor(() => expect(icons(screen.getByTestId('help-write'))[0]).toBe('heart-handshake'));
  });

  it('keeps one Emergency button, under the rows', () => {
    mount(all);
    const ids = Array.from(document.querySelectorAll('[data-testid^="help-"]')).map((e) => e.getAttribute('data-testid'));
    expect(ids).toEqual(['help-call', 'help-whatsapp', 'help-email', 'help-faq', 'help-emergency']);
  });
});
