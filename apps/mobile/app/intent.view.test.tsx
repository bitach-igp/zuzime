// @vitest-environment jsdom
// T-1113 view checks through react-native-web: the choices render in English and Hebrew, a choice and Skip route, an error still
// offers Skip, and the new files obey the source rules of rtl.test.tsx (start/end edges, font scaling on, no fixed sizes).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ServiceStatus, StatusApi } from '../src/api.ts';
import { COPY, LocaleProvider, type Locale } from '../src/i18n.ts';
import { memoryRouter } from '../src/navigation.ts';
import { ApiProvider, type Api } from '../src/api.ts';
import { memorySession, SessionProvider } from '../src/session.ts';
import { RouterProvider } from '../src/navigation.ts';
import { createIntentGate, createIntentModel } from './intent.model.ts';
import IntentScreen, { IntentView } from './intent.tsx';
import { SeenStoreProvider } from '../src/seen-store.ts';

afterEach(cleanup);
const ok = { capabilities: { wallet: 'ok', p2p: 'ok', fx: 'off', card: 'ok' } } as ServiceStatus;

function mount(locale: Locale, status: StatusApi) {
  const router = memoryRouter('/intent');
  const model = createIntentModel({ status, gate: createIntentGate({ accountId: `view-${locale}` }), router, requestLink: false });
  render(
    <LocaleProvider value={locale}>
      <IntentView model={model} />
    </LocaleProvider>,
  );
  return { router };
}

describe('IntentView', () => {
  it('shows the allowed choices (convert is off here), routes a tap and Skip', async () => {
    const { router } = mount('en', { get: async () => ok });
    await act(async () => undefined);
    expect(screen.getByText('What do you want to do today?')).toBeTruthy();
    expect(screen.getByTestId('intent-send')).toBeTruthy();
    expect(screen.getByTestId('intent-receive')).toBeTruthy();
    expect(screen.getByTestId('intent-add')).toBeTruthy();
    expect(screen.queryByTestId('intent-convert')).toBeNull();
    fireEvent.click(screen.getByTestId('intent-send'));
    expect(router.current()).toBe('/pay/recipient');
    fireEvent.click(screen.getByTestId('intent-skip'));
    expect(router.current()).toBe('/(tabs)/home');
  });

  it('each choice is a row with its icon on a tint (T-1949)', async () => {
    mount('en', { get: async () => ({ capabilities: { wallet: 'ok', p2p: 'ok', fx: 'ok', card: 'ok' } }) as ServiceStatus });
    await act(async () => undefined);
    const icons = (id: string) => Array.from(screen.getByTestId(id).querySelectorAll('img')).map((i) => /([a-z0-9-]+)\.png$/.exec(i.getAttribute('src') ?? '')?.[1]);
    expect(['send', 'receive', 'add', 'convert'].map((k) => icons(`intent-${k}`))).toEqual(
      ['arrow-up-right', 'arrow-down-left', 'plus', 'arrow-left-right'].map((name) => [name, 'chevron-right']),
    );
  });

  // T-1696: with nothing to choose the screen is left at once for Home and shows no "nothing here" notice, in either language.
  for (const locale of ['en', 'he'] as const) {
    it(`${locale}: zero choices goes Home, with no choices, no empty notice and no unavailable copy`, async () => {
      const { router } = mount(locale, { get: async () => ({ capabilities: { wallet: 'off', p2p: 'off', fx: 'off', card: 'off' } }) as ServiceStatus });
      await act(async () => undefined);
      expect(router.current()).toBe('/(tabs)/home');
      expect(screen.queryByTestId('intent-none')).toBeNull();
      expect(screen.queryByTestId('intent-choices')).toBeNull();
      expect(document.body.textContent).not.toContain('Nothing here is available');
      expect(document.body.textContent).not.toContain('אין כאן אפשרויות');
      for (const k of ['intent.add', 'intent.send', 'intent.receive', 'intent.convert'] as const) expect(document.body.textContent).not.toContain(COPY[locale][k]);
    });
  }

  it('renders Hebrew copy', async () => {
    mount('he', { get: async () => ok });
    await act(async () => undefined);
    expect(screen.getByText(COPY.he['intent.title'])).toBeTruthy();
    expect(screen.getByText(COPY.he['intent.skip'])).toBeTruthy();
  });

  it('a failed status shows a notice and keeps Skip', async () => {
    const { router } = mount('en', { get: async () => Promise.reject(new Error('offline')) });
    await act(async () => undefined);
    expect(screen.getByTestId('intent-error')).toBeTruthy();
    fireEvent.click(screen.getByTestId('intent-skip'));
    expect(router.current()).toBe('/(tabs)/home');
  });

  it('the new screen files use start/end edges, scaling text and no fixed sizes', () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    for (const f of ['intent.tsx']) {
      const text = fs.readFileSync(path.join(here, f), 'utf8');
      expect(text, f).not.toMatch(/\b(margin|padding|border)(Left|Right)\w*\b|[{,\s](left|right)\s*:|['"](left|right)['"]|row-reverse/);
      expect(text, f).not.toMatch(/(?<![A-Za-z])(height|width):\s*\d|numberOfLines|adjustsFontSizeToFit|allowFontScaling=\{false\}/);
      expect(text, f).not.toMatch(/<(Text|TextInput)\b/);
    }
  });
});

// T-1136: 'receive' follows the request-link probe. While the probe is pending, failed or off it is the plain request; only an answering surface routes to the link screen.
describe('IntentScreen receive choice follows the request-link probe', () => {
  function mountScreen(list: () => Promise<unknown>) {
    const router = memoryRouter('/intent');
    const api = { status: { get: async () => ok }, requestLinks: { list } } as unknown as Api;
    render(
      <LocaleProvider value="en">
        <ApiProvider value={api}>
          <SessionProvider value={memorySession('view-probe')}>
            <RouterProvider value={router}>
              <IntentScreen />
            </RouterProvider>
          </SessionProvider>
        </ApiProvider>
      </LocaleProvider>,
    );
    return router;
  }

  it('pending probe: the plain request path', async () => {
    const router = mountScreen(() => new Promise(() => undefined));
    await act(async () => undefined);
    fireEvent.click(screen.getByTestId('intent-receive'));
    expect(router.current()).toBe('/pay/request');
  });

  it('FEATURE_OFF or a failed probe: the plain request path', async () => {
    const router = mountScreen(() => Promise.reject(Object.assign(new Error('FEATURE_OFF'), { code: 'FEATURE_OFF', status: 404 })));
    await act(async () => undefined);
    fireEvent.click(screen.getByTestId('intent-receive'));
    expect(router.current()).toBe('/pay/request');
  });

  it('an answering probe: the link screen', async () => {
    const router = mountScreen(async () => ({ items: [] }));
    await act(async () => undefined);
    await act(async () => undefined);
    fireEvent.click(screen.getByTestId('intent-receive'));
    expect(router.current()).toBe('/pay/request-link');
  });
});

describe('IntentScreen marks the provided seen store (T-1758)', () => {
  it('writes only the flag for the signed-in member', async () => {
    const items = new Map<string, string>();
    const member = '0190aaaa-0000-7000-8000-0000000000e3';
    const session = memorySession('view-seen');
    session.signIn({ accessToken: `h.${btoa(JSON.stringify({ sub: member }))}.s`, refreshToken: 'r', accessExpiresAt: '2030-01-01T00:00:00Z' });
    const api = { status: { get: async () => ok }, requestLinks: { list: async () => ({ items: [] }) } } as unknown as Api;
    render(
      <ApiProvider value={api}>
        <SessionProvider value={session}>
          <RouterProvider value={memoryRouter('/intent')}>
            <SeenStoreProvider value={{ getItem: (k) => items.get(k) ?? null, setItem: (k, v) => void items.set(k, v) }}>
              <IntentScreen />
            </SeenStoreProvider>
          </RouterProvider>
        </SessionProvider>
      </ApiProvider>,
    );
    await act(async () => undefined);
    expect([...items]).toEqual([[`intent.seen.${member}`, '1']]);
  });
});
