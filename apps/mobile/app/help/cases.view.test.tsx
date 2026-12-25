// @vitest-environment jsdom
// T-1859 (REQ-MKT-001): the case screens in both languages. A message is plain text whatever it holds, and who wrote it is read out.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type * as ReactNative from 'react-native';
import type { HelpCaseThread } from '../../src/api.ts';
import { COPY, type Locale } from '../../src/i18n.ts';
import { recordingOpener } from '../../src/linking.ts';
import { memoryRouter, RouterProvider } from '../../src/navigation.ts';
import { memorySession } from '../../src/session.ts';
import { SupportProvider, type SupportContacts } from '../../src/support.ts';
import { createRootDeps, RootLayoutView } from '../_layout.tsx';
import { createStore } from '../../src/model.ts';
import CaseScreen, { CaseView } from './case.tsx';
import type { CaseModel, CaseState, CasesModel, CasesState } from './cases.model.ts';
import CasesScreen, { CasesView } from './cases.tsx';

// react-native-web drops `dataDetectorType`, so the Text here records it on the element.
vi.mock('react-native', async (orig) => {
  const real = await orig<typeof ReactNative>();
  const { createElement } = await import('react');
  const Text = (p: ReactNative.TextProps) => createElement(real.Text, { ...p, ...(p.dataDetectorType ? { dataSet: { detector: p.dataDetectorType } } : {}) } as ReactNative.TextProps);
  return { ...real, Text, useColorScheme: () => 'light' };
});
vi.mock('expo-router', () => ({ Slot: () => null, useRouter: () => ({}), useSegments: () => [], useGlobalSearchParams: () => ({}), useRootNavigationState: () => ({ key: 'root' }) }));

afterEach(cleanup);

const ID = '0190b1c2-0000-7000-8000-000000000001';
const AT = '2026-12-22T10:00:00.000Z';
const LINK = 'Call +972 50 123 4567, see https://example.test/x or [pay](tel:+1555) <a href="https://e.test">here</a>';
const thread: HelpCaseThread = {
  id: ID,
  kind: 'lost_card',
  state: 'open',
  openedAt: AT,
  updatedAt: AT,
  messages: [
    { from: 'member', text: 'I lost it', at: AT },
    { from: 'support', text: LINK, at: AT },
  ],
};
const support: SupportContacts = { email: 'support@zuzime.com', emergency: '+97239999999' };

async function mount(screenEl: React.ReactElement, locale: Locale, contacts: SupportContacts = support) {
  const session = memorySession('install-1');
  session.signIn({ accessToken: 'a', refreshToken: 'r', accessExpiresAt: AT });
  const base = createRootDeps({ apiUrl: 'http://localhost:3000', appEnv: 'development', support: contacts });
  const help = { list: vi.fn(async () => ({ items: [thread], nextCursor: ID })), get: vi.fn(async () => thread), open: vi.fn(), reply: vi.fn() };
  const api = { ...base.api, help, club: { ...base.api.club, getCapabilities: async () => ({ features: { 'concierge.partner': true }, entitlements: {} }) } } as unknown as typeof base.api;
  const opener = recordingOpener();
  const router = memoryRouter('/help/cases');
  const view = render(
    <RootLayoutView deps={{ ...base, api, session, opener, locale }} router={router} segments={['help', 'cases']} params={{ id: ID }} ready={false}>
      {screenEl}
    </RootLayoutView>,
  );
  // The signed-in launch covers the screen until the stored appearance is read.
  await waitFor(() => expect(screen.queryByTestId('appearance-held')).toBeNull());
  return { ...view, opener, router, help };
}

describe('help case screens (T-1859)', () => {
  for (const locale of ['en', 'he'] as const) {
    it(`the list shows kind and state and offers a new one (${locale})`, async () => {
      const { container, router } = await mount(<CasesScreen />, locale);
      const row = await waitFor(() => screen.getByTestId(`case-${ID}`));
      expect(row.textContent).toContain(COPY[locale]['helpCases.kind.lost_card']);
      expect(row.textContent).toContain(COPY[locale]['helpCases.state.open']);
      expect(screen.getByTestId('cases-more')).toBeTruthy();
      fireEvent.click(screen.getByTestId('cases-new'));
      expect(container.textContent).toContain(COPY[locale]['helpCases.form.warning']);
      expect(container.textContent).toContain(COPY[locale]['helpCases.form.emergency']);
      for (const kind of ['help', 'lost_card', 'travel'] as const) expect(screen.getByRole('button', { name: COPY[locale][`helpCases.kind.${kind}`] })).toBeTruthy();
      expect(screen.getByRole('textbox', { name: COPY[locale]['helpCases.message'] })).toBeTruthy();
      expect(screen.queryByTestId('cases-card')).toBeNull();
      fireEvent.click(screen.getByTestId('cases-kind-lost_card'));
      fireEvent.click(screen.getByTestId('cases-card'));
      expect(router.current()).toBe('/card');
    });

    it(`sender labels are read out (${locale})`, async () => {
      await mount(<CaseScreen />, locale);
      const mine = await waitFor(() => screen.getByTestId('case-message-0'));
      expect(mine.getAttribute('aria-label')).toContain(`${COPY[locale]['helpCases.from.member']}. I lost it`);
      expect(screen.getByTestId('case-message-1').getAttribute('aria-label')).toContain(`${COPY[locale]['helpCases.from.support']}. `);
      expect(mine.textContent).toContain(COPY[locale]['helpCases.from.member']);
      expect(screen.getByRole('textbox', { name: COPY[locale]['helpCases.reply'] })).toBeTruthy();
      expect(screen.getByTestId('case-reply').textContent).toContain(COPY[locale]['helpCases.form.warning']);
    });
  }

  it('a link in a message is plain text', async () => {
    const { opener, router, container } = await mount(<CaseScreen />, 'en');
    const message = await waitFor(() => screen.getByTestId('case-message-1'));
    expect(message.textContent).toContain(LINK);
    expect(message.querySelector('[data-detector="none"]')?.textContent).toBe(LINK);
    expect(container.querySelectorAll('a')).toHaveLength(0);
    expect(screen.queryAllByRole('link')).toHaveLength(0);
    expect(message.querySelectorAll('[role="button"], [tabindex="0"]')).toHaveLength(0);
    for (const el of [message, ...Array.from(message.querySelectorAll('*'))]) fireEvent.click(el);
    expect(opener.opened).toEqual([]);
    expect(router.history).toEqual(['/help/cases']);
  });

  it('control and direction characters in a message are not shown', async () => {
    const messages = thread.messages as HelpCaseThread['messages'][number][];
    messages.push({ from: 'support', text: 'safe\u202etxt\u2066\u0007 end', at: AT });
    try {
      await mount(<CaseScreen />, 'en');
      const message = await waitFor(() => screen.getByTestId('case-message-2'));
      expect(message.textContent).toContain('safetxt end');
      expect(message.getAttribute('aria-label')).toContain('safetxt end');
    } finally {
      messages.pop();
    }
  });

  it('the screen reads only while it is open and in front', () => {
    const calls: string[] = [];
    const model = {
      store: createStore<CaseState>({ status: 'loading', writable: false, text: '', sending: false }),
      start: () => calls.push('start'),
      stop: () => calls.push('stop'),
      setForeground: (front: boolean) => calls.push(front ? 'front' : 'away'),
      canReply: () => false,
    } as unknown as CaseModel;
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    const view = render(<CaseView model={model} />);
    visibility.mockReturnValue('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    view.unmount();
    visibility.mockReturnValue('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    visibility.mockRestore();
    expect(calls).toEqual(['front', 'start', 'away', 'stop']);
  });

  it('the list tells its model the state of the app while it is shown (T-2214)', () => {
    const calls: string[] = [];
    const model = {
      store: createStore<CasesState>({ status: 'loading', items: [], loadingMore: false, writable: false, form: false, kind: 'help', text: '', sending: false }),
      start: () => calls.push('start'),
      stop: () => calls.push('stop'),
      setForeground: (front: boolean) => calls.push(front ? 'front' : 'away'),
    } as unknown as CasesModel;
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    const change = (state: DocumentVisibilityState) => {
      visibility.mockReturnValue(state);
      document.dispatchEvent(new Event('visibilitychange'));
    };
    try {
      const view = render(
        <RouterProvider value={memoryRouter('/help/cases')}>
          <SupportProvider value={support}>
            <CasesView model={model} />
          </SupportProvider>
        </RouterProvider>,
      );
      change('visible');
      change('hidden');
      view.unmount();
      change('visible');
    } finally {
      visibility.mockRestore();
    }
    expect(calls).toEqual(['away', 'start', 'front', 'away', 'stop']);
  });

  for (const locale of ['en', 'he'] as const) {
    it(`with no emergency number the form still says it is not for emergencies (${locale})`, async () => {
      const { container } = await mount(<CasesScreen />, locale, { email: 'support@zuzime.com' });
      fireEvent.click(await waitFor(() => screen.getByTestId('cases-new')));
      expect(container.textContent).toContain(COPY[locale]['helpCases.form.emergencyLocal']);
      expect(container.textContent).not.toContain(COPY[locale]['helpCases.form.emergency']);
      expect(COPY[locale]['helpCases.form.emergencyLocal']).not.toMatch(/\d/);
    });
  }
});

describe('the case screens in the app\'s look (T-1951)', () => {
  const icons = (el: Element) => Array.from(el.querySelectorAll('img')).map((i) => /([a-z0-9-]+)\.png$/.exec(i.getAttribute('src') ?? '')?.[1]);

  it('a case row has its kind\'s icon', async () => {
    await mount(<CasesScreen />, 'en');
    expect(icons(await waitFor(() => screen.getByTestId(`case-${ID}`)))[0]).toBe('credit-card');
  });

  it.each(['en', 'he'] as const)('the chosen kind is spoken as selected, with an icon and no written mark (%s)', async (locale) => {
    const { container } = await mount(<CasesScreen />, locale);
    fireEvent.click(await waitFor(() => screen.getByTestId('cases-new')));
    fireEvent.click(screen.getByTestId('cases-kind-travel'));
    expect(['help', 'lost_card', 'travel'].map((k) => screen.getByTestId(`cases-kind-${k}`).getAttribute('aria-pressed'))).toEqual(['false', 'false', 'true']);
    expect(icons(screen.getByTestId('cases-kind-travel'))).toEqual(['check']);
    expect(container.textContent).not.toContain('✓');
  });

  it.each([['en', 'ltr'], ['he', 'rtl']] as const)('messages take their sides from the language (%s)', async (locale, direction) => {
    await mount(<CaseScreen />, locale);
    const mine = await waitFor(() => screen.getByTestId('case-message-0'));
    expect(getComputedStyle(mine.parentElement!).direction).toBe(direction);
    expect([getComputedStyle(mine).alignSelf, getComputedStyle(screen.getByTestId('case-message-1')).alignSelf]).toEqual(['flex-end', 'flex-start']);
  });

  it('a message is read in its own direction, and in a Hebrew one a phone number stays left to right', async () => {
    const messages = thread.messages as HelpCaseThread['messages'][number][];
    messages.push({ from: 'support', text: 'התקשרו +972 50 123 4567 או 03-123-4567', at: AT });
    try {
      await mount(<CaseScreen />, 'he');
      const message = await waitFor(() => screen.getByTestId('case-message-2'));
      expect(message.textContent).toContain('התקשרו \u2066+972 50 123 4567\u2069 או \u206603-123-4567\u2069');
      expect(message.getAttribute('aria-label')).toContain('התקשרו +972 50 123 4567 או 03-123-4567');
      const body = message.querySelector('[data-detector="none"]')!;
      expect(getComputedStyle(body).unicodeBidi).toBe('plaintext');
      // An English message is written as it came.
      expect(screen.getByTestId('case-message-1').textContent).toContain(LINK);
    } finally {
      messages.pop();
    }
  });
});
