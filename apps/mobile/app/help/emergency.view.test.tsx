// @vitest-environment jsdom
// T-1856: the emergency screen is one labelled button that calls the emergency line. It needs the opener and the configured
// contacts only, so it works with no network and no account data.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type * as ReactNative from 'react-native';
import { mobileTheme } from '@zuz/tokens';
import { COPY, LocaleProvider, type Locale } from '../../src/i18n.ts';
import { OpenerProvider, recordingOpener, type Opener } from '../../src/linking.ts';
import { memoryRouter } from '../../src/navigation.ts';
import { SupportProvider, type SupportContacts } from '../../src/support.ts';
import { createRootDeps, RootLayoutView } from '../_layout.tsx';
import EmergencyScreen from './emergency.tsx';

vi.mock('react-native', async (orig) => ({ ...(await orig<typeof ReactNative>()), useColorScheme: () => 'light' }));
vi.mock('expo-router', () => ({ Slot: () => null, useRouter: () => ({}), useSegments: () => [], useGlobalSearchParams: () => ({}), useRootNavigationState: () => ({ key: 'root' }) }));

afterEach(cleanup);

const support: SupportContacts = { email: 'support@zuzime.com', emergency: '+97239999999' };

/** The screen with the opener, the contacts and the language only: no API, session or device is provided. */
function mount(locale: Locale, opener: Opener) {
  return render(
    <LocaleProvider value={locale}>
      <OpenerProvider value={opener}>
        <SupportProvider value={support}>
          <EmergencyScreen />
        </SupportProvider>
      </OpenerProvider>
    </LocaleProvider>,
  );
}

describe('M32 emergency screen (T-1856)', () => {
  for (const locale of ['en', 'he'] as const) {
    it(`no switch, no note field and no case text (${locale})`, () => {
      const { container } = mount(locale, recordingOpener());
      for (const role of ['switch', 'checkbox', 'textbox']) expect(screen.queryAllByRole(role), role).toHaveLength(0);
      expect(screen.getAllByRole('button')).toHaveLength(1);
      expect(container.textContent).toContain(COPY[locale]['emergency.subtitle']);
      expect(container.textContent).not.toMatch(/\bcase\b|location|funder|family|minute|פנייה|מיקום|מממן|משפחה|דקות/i);
    });

    it(`before a tap the number to dial is shown and nothing says a call is starting (${locale})`, () => {
      const opener = recordingOpener();
      const { container } = mount(locale, opener);
      expect(container.textContent).toContain('+97239999999');
      expect(container.textContent).not.toMatch(/opening the call|calling now|פותחים את השיחה|מתקשרים/i);
      expect(opener.opened).toEqual([]);
    });

    it(`the button is labelled for screen readers and one tap calls (${locale})`, () => {
      const opener = recordingOpener();
      mount(locale, opener);
      fireEvent.click(screen.getByRole('button', { name: COPY[locale]['emergency.button'] }));
      expect(opener.opened).toEqual(['tel:+97239999999']);
      expect(screen.queryByTestId('emergency-dial-failed')).toBeNull();
    });

    it(`when the call cannot start the screen shows the number to dial by hand (${locale})`, async () => {
      mount(locale, { openURL: () => Promise.reject(new Error('no dialler')), openSettings: async () => undefined });
      fireEvent.click(screen.getByTestId('emergency-call'));
      await waitFor(() => expect(screen.getByTestId('emergency-dial-failed').textContent).toContain('+97239999999'));
      expect(screen.getByTestId('emergency-call')).toBeTruthy();
    });
  }

  it('inside the app, with every request failing, one tap still calls and no request is made for it', () => {
    const fetch = vi.fn(() => Promise.reject(new Error('offline')));
    const deps = createRootDeps({ apiUrl: 'http://localhost:3000', appEnv: 'development', support }, { fetch });
    const opener = recordingOpener();
    render(
      <RootLayoutView deps={{ ...deps, opener }} router={memoryRouter('/')} segments={['help', 'emergency']} ready={false}>
        <EmergencyScreen />
      </RootLayoutView>,
    );
    const before = fetch.mock.calls.length;
    fireEvent.click(screen.getByTestId('emergency-call'));
    expect(opener.opened).toEqual(['tel:+97239999999']);
    expect(fetch.mock.calls.length).toBe(before);
  });
});

describe.each(['en', 'he'] as const)('the emergency screen with no session (T-2137) (%s)', (locale) => {
  it('opens under the app, and one tap calls with no request made', async () => {
    const fetch = vi.fn(() => Promise.reject(new Error('offline')));
    const deps = createRootDeps({ apiUrl: 'http://localhost:3000', appEnv: 'development', support }, { fetch });
    const opener = recordingOpener();
    const router = memoryRouter('/help/emergency');
    render(
      <RootLayoutView deps={{ ...deps, opener, locale }} router={router} segments={['help', 'emergency']}>
        <EmergencyScreen />
      </RootLayoutView>,
    );
    await act(async () => undefined);
    expect(router.history).toEqual(['/help/emergency']);
    expect(deps.session.accessToken()).toBeUndefined();
    fireEvent.click(screen.getByRole('button', { name: COPY[locale]['emergency.button'] }));
    expect(opener.opened).toEqual(['tel:+97239999999']);
    expect(screen.getByTestId('screen-back')).toBeTruthy();
    expect(screen.queryByTestId('tab-bar')).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe.each(['en', 'he'] as const)('the number on the emergency screen (T-1951) (%s)', (locale) => {
  const run = '\u2066+97239999999\u2069';

  it('is large and first, held left to right, and never broken', () => {
    mount(locale, recordingOpener());
    const number = screen.getByTestId('emergency-number');
    expect(number.textContent).toBe(COPY[locale]['emergency.notReady'].replace('{phone}', run));
    expect(parseFloat(getComputedStyle(number).fontSize)).toBeGreaterThanOrEqual(mobileTheme.light.typography.title2.fontSize);
    expect(getComputedStyle(number).overflowWrap).toBe('normal');
    const after = number.compareDocumentPosition(screen.getByTestId('emergency-call'));
    expect(after & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('is held left to right in the banner of a failed call too', async () => {
    mount(locale, { openURL: () => Promise.reject(new Error('no dialler')), openSettings: async () => undefined });
    fireEvent.click(screen.getByTestId('emergency-call'));
    await waitFor(() => expect(screen.getByTestId('emergency-dial-failed').textContent).toContain(run));
  });
});
