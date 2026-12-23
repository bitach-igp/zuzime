// @vitest-environment jsdom
// T-1892: the convert screen says why an amount cannot be used.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as ReactNative from 'react-native';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { FxApi } from '../../src/api.ts';
import { COPY, LocaleProvider, type Locale } from '../../src/i18n.ts';
import { FlowEndContext, type FlowEnd } from '../../src/flow-end.ts';
import { createStore } from '../../src/model.ts';
import { memoryRouter, RouterProvider } from '../../src/navigation.ts';
import { createFxModel } from './fx.model.ts';
import { ConvertView } from './index.tsx';

afterEach(() => {
  cleanup();
  phone.os = 'web';
  phone.listeners.length = 0;
});

// The phone's own back, which react-native-web does not have. The platform is the web's until a test says otherwise.
const phone = vi.hoisted(() => ({ os: 'web', listeners: [] as (() => boolean | null | undefined)[] }));
vi.mock('react-native', async (orig) => {
  const real = await orig<typeof ReactNative>();
  return {
    ...real,
    Platform: {
      ...real.Platform,
      get OS() {
        return phone.os;
      },
    },
    BackHandler: {
      addEventListener: (_: string, l: () => boolean) => {
        phone.listeners.push(l);
        return { remove: () => void phone.listeners.splice(phone.listeners.indexOf(l), 1) };
      },
    },
  };
});
const pressPhoneBack = async () => {
  let taken = false;
  await act(async () => void (taken = [...phone.listeners].reverse().some((l) => l() === true)));
  return taken;
};

describe('M11 the amount (TST-FX-001)', () => {
  it.each(['en', 'he'] as const)('"1,50" shows the field words and asks for no quote (%s)', async (locale) => {
    const quoted: unknown[] = [];
    const fx = { quote: async (i: unknown) => void quoted.push(i) } as unknown as FxApi;
    const model = createFxModel({ fx, accounts: async () => ({ items: [] }), newKey: () => 'k-1', now: () => new Date(0), locale });
    render(
      <LocaleProvider value={locale}>
        <ConvertView model={model} />
      </LocaleProvider>,
    );
    await act(async () => undefined);
    fireEvent.change(screen.getByTestId('fx-amount'), { target: { value: '1,50' } });
    await act(async () => void fireEvent.click(screen.getByTestId('fx-quote')));
    expect(screen.getByText(COPY[locale]['fx.amount.invalid'])).toBeTruthy();
    expect(quoted).toEqual([]);
  });
});

describe('M11 the end of a conversion (T-1958)', () => {
  const HOME = '/(tabs)/home';
  const now = new Date('2026-11-01T09:00:00Z');
  const usd = { minor: '100000', currency: 'USD' };

  function open(converts: string[], locale: Locale = 'en', accounts: () => Promise<unknown> = async () => undefined) {
    const fx: FxApi = {
      quote: async (i) => ({ quoteId: 'q', from: i.from, total: { minor: '37000', currency: 'ILS' }, markup: { minor: '278', currency: 'ILS' }, markupBps: 75, rate: '3.7000', rateVersion: 12, quotedAt: now.toISOString(), expiresAt: new Date(now.getTime() + 30_000).toISOString() }),
      convert: async (_, key) => (converts.push(key), { id: 'c1', total: { minor: '37000', currency: 'ILS' } }) as never,
    };
    const router = memoryRouter(HOME);
    router.push('/convert');
    const end = createStore<FlowEnd | undefined>(undefined);
    const model = createFxModel({ fx, accounts: async () => (await accounts(), { items: [{ id: 'a', currency: 'USD', settled: usd, holds: { minor: '0', currency: 'USD' }, available: usd }] as never }), newKey: () => 'key-00000001', now: () => now, locale });
    const view = render(
      <LocaleProvider value={locale}>
        <RouterProvider value={router}>
          <FlowEndContext.Provider value={end}>
            <ConvertView model={model} />
          </FlowEndContext.Provider>
        </RouterProvider>
      </LocaleProvider>,
    );
    return { model, router, end, view };
  }
  async function converted(converts: string[], locale: Locale = 'en', accounts?: () => Promise<unknown>) {
    const s = open(converts, locale, accounts);
    await act(async () => undefined);
    fireEvent.change(screen.getByTestId('fx-amount'), { target: { value: '100' } });
    await act(async () => void fireEvent.click(screen.getByTestId('fx-quote')));
    await act(async () => void fireEvent.click(screen.getByTestId('fx-confirm')));
    return s;
  }

  it.each(['en', 'he'] as const)('has Done to Home and Convert again, and no amount field beside the result (%s)', async (locale) => {
    const s = await converted([], locale);
    expect(screen.getByTestId('fx-notice')).toBeTruthy();
    expect(screen.getByTestId('flow-done').textContent).toBe(COPY[locale]['common.done']);
    expect(screen.getByTestId('fx-again')).toBeTruthy();
    expect(screen.queryByTestId('fx-amount')).toBeNull();
    expect(screen.queryByTestId('fx-swap')).toBeNull();
    expect(s.end.get()).toEqual({ href: HOME, blocked: false });
    await act(async () => void fireEvent.click(screen.getByTestId('flow-done')));
    expect(s.router.history).toEqual([HOME]);
  });

  it("the phone's back goes where Done does", async () => {
    phone.os = 'android';
    const s = await converted([]);
    expect(await pressPhoneBack()).toBe(true);
    expect(s.router.history).toEqual([HOME]);
  });

  it('Done stays while the balances are read again, also when that read never answers', async () => {
    let reads = 0;
    const s = await converted([], 'en', () => (++reads === 1 ? Promise.resolve() : new Promise(() => undefined)));
    expect(s.model.store.get().mode).toBe('loading');
    expect(screen.getByTestId('flow-done')).toBeTruthy();
    expect(s.end.get()).toEqual({ href: HOME, blocked: false });
  });

  it('coming back makes no second conversion; Convert again brings the form back with ordinary back', async () => {
    const converts: string[] = [];
    const first = await converted(converts);
    await act(async () => void fireEvent.click(screen.getByTestId('fx-again')));
    expect(screen.getByTestId('fx-amount')).toBeTruthy();
    expect(screen.queryByTestId('flow-done')).toBeNull();
    expect(first.end.get()).toBeUndefined();
    first.view.unmount();
    open(converts);
    await act(async () => undefined);
    expect(screen.queryByTestId('fx-confirm')).toBeNull();
    expect(converts).toHaveLength(1);
  });
});

describe('M11 the way back while a conversion is out (T-1958)', () => {
  const now = new Date('2026-11-01T09:00:00Z');
  const usd = { minor: '100000', currency: 'USD' };

  it('does nothing until the answer, or the time limit; a quote on its way does not hold it', async () => {
    vi.useFakeTimers();
    try {
      phone.os = 'android';
      let quoted!: () => void;
      const fx: FxApi = {
        quote: (i) => new Promise((resolve) => (quoted = () => resolve({ quoteId: 'q', from: i.from, total: { minor: '37000', currency: 'ILS' }, markup: { minor: '278', currency: 'ILS' }, markupBps: 75, rate: '3.7000', rateVersion: 12, quotedAt: now.toISOString(), expiresAt: new Date(now.getTime() + 300_000).toISOString() }))),
        convert: () => new Promise(() => undefined),
      };
      const router = memoryRouter('/(tabs)/home');
      router.push('/convert');
      const end = createStore<FlowEnd | undefined>(undefined);
      const model = createFxModel({ fx, accounts: async () => ({ items: [{ id: 'a', currency: 'USD', settled: usd, holds: { minor: '0', currency: 'USD' }, available: usd }] as never }), newKey: () => 'key-00000001', now: () => now });
      render(
        <RouterProvider value={router}>
          <FlowEndContext.Provider value={end}>
            <ConvertView model={model} />
          </FlowEndContext.Provider>
        </RouterProvider>,
      );
      await act(async () => undefined);
      fireEvent.change(screen.getByTestId('fx-amount'), { target: { value: '100' } });
      await act(async () => void fireEvent.click(screen.getByTestId('fx-quote')));
      expect(end.get()).toBeUndefined();
      await act(async () => quoted());
      await act(async () => void fireEvent.click(screen.getByTestId('fx-confirm')));
      expect(end.get()).toEqual({ href: '/(tabs)/home', blocked: true });
      expect(await pressPhoneBack()).toBe(true);
      expect(router.history).toEqual(['/(tabs)/home', '/convert']);
      await act(async () => void vi.advanceTimersByTime(30_000));
      expect(end.get()).toEqual({ href: '/(tabs)/home', blocked: false });
      await pressPhoneBack();
      expect(router.history).toEqual(['/(tabs)/home']);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([{ status: 500 }, { code: 'STEP_UP_REQUIRED', status: 401 }, { code: 'QUOTE_EXPIRED', status: 409 }])('lets go after a refusal (%o)', async (refusal) => {
    const fx: FxApi = {
      quote: async (i) => ({ quoteId: 'q', from: i.from, total: { minor: '37000', currency: 'ILS' }, markup: { minor: '278', currency: 'ILS' }, markupBps: 75, rate: '3.7000', rateVersion: 12, quotedAt: now.toISOString(), expiresAt: new Date(now.getTime() + 30_000).toISOString() }),
      convert: async () => Promise.reject(Object.assign(new Error('no'), refusal)),
    };
    const end = createStore<FlowEnd | undefined>(undefined);
    const model = createFxModel({ fx, accounts: async () => ({ items: [{ id: 'a', currency: 'USD', settled: usd, holds: { minor: '0', currency: 'USD' }, available: usd }] as never }), newKey: () => 'key-00000001', now: () => now });
    render(
      <FlowEndContext.Provider value={end}>
        <ConvertView model={model} />
      </FlowEndContext.Provider>,
    );
    await act(async () => undefined);
    fireEvent.change(screen.getByTestId('fx-amount'), { target: { value: '100' } });
    await act(async () => void fireEvent.click(screen.getByTestId('fx-quote')));
    await act(async () => void fireEvent.click(screen.getByTestId('fx-confirm')));
    expect(end.get()).toBeUndefined();
  });
});
