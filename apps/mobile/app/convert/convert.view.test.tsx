// @vitest-environment jsdom
// T-1892: the convert screen says why an amount cannot be used.
import { ApiError } from '@zuz/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ReactNative from 'react-native';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ApiProvider, type Api, type FxApi, type FxCloseApi, type FxListApi, type FxListItem } from '../../src/api.ts';
import { COPY, LocaleProvider, type Locale } from '../../src/i18n.ts';
import { FlowEndContext, type FlowEnd } from '../../src/flow-end.ts';
import { createStore } from '../../src/model.ts';
import { READ_MS, unansweredAsks } from '../../src/unanswered-asks.ts';
import { memoryRouter, RouterProvider } from '../../src/navigation.ts';
import { memorySession, SessionProvider } from '../../src/session.ts';
import { createFxModel, fmt } from './fx.model.ts';
import ConvertScreen, { ConvertView } from './index.tsx';

beforeEach(() => unansweredAsks.clear());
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
    const fx = { quote: async (i: unknown) => void quoted.push(i) } as unknown as FxApi & FxCloseApi & FxListApi;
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
    const fx: FxApi & FxCloseApi & FxListApi = {
      closeKey: async () => ({ closed: true }),
      conversions: async () => [],
      quote: async (i) => ({ quoteId: 'q', from: i.from, total: { minor: '37000', currency: 'ILS' }, markup: { minor: '278', currency: 'ILS' }, markupBps: 75, rate: '3.7000', rateVersion: 12, quotedAt: now.toISOString(), expiresAt: new Date(now.getTime() + 30_000).toISOString() }),
      convert: async (quoteId, key) => (converts.push(key), { conversionId: 'c1', quoteId, from: { minor: '10000', currency: 'USD' }, total: { minor: '37000', currency: 'ILS' }, status: 'settled' }),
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
      const fx: FxApi & FxCloseApi & FxListApi = {
      closeKey: async () => ({ closed: true }),
      conversions: async () => [],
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
    const fx: FxApi & FxCloseApi & FxListApi = {
      closeKey: async () => ({ closed: true }),
      conversions: async () => [],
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

// T-1962: what the screen says while a conversion has no answer, and after one was answered off the screen.
describe('M11 a conversion with no answer (T-1962)', () => {
  const usd = { minor: '100000', currency: 'USD' };

  /** A club that loses every conversion until `made` is set, and keeps the key's outcome as the server does. */
  function rig(locale: Locale = 'en') {
    let at = Date.parse('2026-11-01T09:00:00Z');
    const sent: string[] = [];
    const state = { close: { closed: true } as Awaited<ReturnType<FxCloseApi['closeKey']>>, hold: undefined as undefined | (() => void), wait: false, holdClose: false, fails: undefined as unknown };
    const conversion = { conversionId: 'c1', quoteId: 'q', from: { minor: '10000', currency: 'USD' as const }, total: { minor: '37000', currency: 'ILS' as const }, status: 'settled' as const };
    const fx: FxApi & FxCloseApi & FxListApi = {
      conversions: async () => [],
      quote: async (i) => ({ quoteId: 'q', from: i.from, total: { minor: '37000', currency: 'ILS' }, markup: { minor: '278', currency: 'ILS' }, markupBps: 75, rate: '3.7000', rateVersion: 12, quotedAt: new Date(at).toISOString(), expiresAt: new Date(at + 30_000).toISOString() }),
      convert: async (_, key) => {
        sent.push(key);
        if (!state.wait) throw new TypeError('Network request failed');
        await new Promise<void>((r) => (state.hold = r));
        if (state.fails) throw state.fails;
        return conversion;
      },
      closeKey: async () => {
        if (state.holdClose) await new Promise<void>((r) => (state.hold = r));
        return state.close;
      },
    };
    let n = 0;
    const mount = async () => {
      cleanup();
      const model = createFxModel({ fx, accounts: async () => ({ items: [{ id: 'a', currency: 'USD', settled: usd, holds: { minor: '0', currency: 'USD' }, available: usd }] as never }), newKey: () => `key-${++n}-00000000`, now: () => new Date(at), locale });
      render(
        <LocaleProvider value={locale}>
          <RouterProvider value={memoryRouter('/convert')}>
            <ConvertView model={model} />
          </RouterProvider>
        </LocaleProvider>,
      );
      await act(async () => undefined);
      fireEvent.change(screen.getByTestId('fx-amount'), { target: { value: '100' } });
    };
    const tap = async (id: string) => {
      at += READ_MS;
      await act(async () => void fireEvent.click(screen.getByTestId(id)));
    };
    return { mount, tap, sent, state, conversion };
  }
  const said = (id: string) => screen.queryByTestId(id)?.textContent;

  it.each(['en', 'he'] as const)('says there was no answer, of this amount and of an earlier one, and no other error (%s)', async (locale) => {
    const it = rig(locale);
    await it.mount();
    expect(said('fx-unanswered')).toBeUndefined();
    await it.tap('fx-quote');
    await it.tap('fx-confirm');
    expect([said('fx-unanswered'), said('fx-error')]).toEqual([COPY[locale]['fx.noAnswer'], undefined]);
    fireEvent.change(screen.getByTestId('fx-amount'), { target: { value: '50' } });
    await act(async () => undefined);
    expect(said('fx-unanswered')).toBe(COPY[locale]['fx.noAnswer.other']);
  });

  it.each(['en', 'he'] as const)('left and come back: the screen says so, and says converted nothing once closed (%s)', async (locale) => {
    const it = rig(locale);
    await it.mount();
    await it.tap('fx-quote');
    await it.tap('fx-confirm');
    await it.mount();
    expect(said('fx-unanswered')).toBe(COPY[locale]['fx.noAnswer']);
    await it.tap('fx-quote');
    expect([said('fx-unanswered'), said('fx-notice')]).toEqual([undefined, COPY[locale]['fx.nothingConverted']]);
    expect(screen.getByTestId('fx-confirm')).toBeTruthy();
  });

  it.each(['en', 'he'] as const)('still being processed is the one line said, with no rate to confirm (%s)', async (locale) => {
    const it = rig(locale);
    await it.mount();
    await it.tap('fx-quote');
    await it.tap('fx-confirm');
    it.state.close = { closed: false };
    await it.mount();
    await it.tap('fx-quote');
    expect([said('fx-notice'), said('fx-unanswered'), screen.queryByTestId('fx-confirm')]).toEqual([COPY[locale]['fx.processing'], undefined, null]);
  });

  it.each(['en', 'he'] as const)('answered after the screen was left: told on return, and only until that screen is left (%s)', async (locale) => {
    const it = rig(locale);
    it.state.wait = true;
    await it.mount();
    await it.tap('fx-quote');
    await it.tap('fx-confirm');
    await it.mount();
    await act(async () => it.state.hold!());
    expect([said('fx-landed'), said('fx-unanswered')]).toEqual([COPY[locale]['fx.landed'].replace('{amount}', fmt({ minor: '10000', currency: 'USD' }, locale)), undefined]);
    await it.mount();
    expect(said('fx-landed')).toBeUndefined();
  });

  const late = () => screen.queryByTestId('fx-landed')?.textContent ?? '';
  const nothing = (locale: Locale) => COPY[locale]['fx.late.nothing'].replace('{amount}', '$100.00');

  it.each(['left', 'edited'] as const)('%s while the close answers that nothing was converted: told all the same, once', async (how) => {
    const it = rig();
    await it.mount();
    await it.tap('fx-quote');
    await it.tap('fx-confirm');
    it.state.holdClose = true;
    await it.mount();
    await it.tap('fx-quote');
    if (how === 'left') cleanup();
    else fireEvent.change(screen.getByTestId('fx-amount'), { target: { value: '50' } });
    await act(async () => it.state.hold!());
    if (how === 'left') await it.mount();
    expect(late()).toContain(nothing('en'));
    await it.mount();
    expect(late()).toBe('');
  });

  it('left before a refusal that ends the key: told on return', async () => {
    const it = rig();
    it.state.wait = true;
    it.state.fails = new ApiError(422, { type: 'about:blank', title: 'INSUFFICIENT_FUNDS', status: 422, code: 'INSUFFICIENT_FUNDS' } as never);
    await it.mount();
    await it.tap('fx-quote');
    await it.tap('fx-confirm');
    await it.mount();
    await act(async () => it.state.hold!());
    expect(late()).toContain(nothing('en'));
  });

  it('a word hidden behind a result is still owed after that screen is left', async () => {
    const it = rig();
    it.state.wait = true;
    await it.mount();
    await it.tap('fx-quote');
    await it.tap('fx-confirm');
    const answerFirst = it.state.hold!;
    await it.mount();
    fireEvent.change(screen.getByTestId('fx-amount'), { target: { value: '50' } });
    await it.tap('fx-quote');
    await it.tap('fx-quote');
    await it.tap('fx-confirm');
    await act(async () => it.state.hold!());
    expect(screen.getByTestId('flow-done')).toBeTruthy();
    await act(async () => answerFirst());
    await it.mount();
    expect(late()).not.toBe('');
  });
});

// T-1966: the conversions the server lists, above the amount.
describe('M11 the list of conversions (T-1966)', () => {
  const usd = { minor: '100000', currency: 'USD' };
  const row = (id: string, state: FxListItem['state'], setAside: boolean, total = true): FxListItem => ({ id, createdAt: '2026-11-01T09:00:00Z', from: { minor: '10000', currency: 'USD' }, state, setAside, ...(total ? { total: { minor: '37000', currency: 'ILS' as const } } : {}) });

  async function open(conversions: () => Promise<FxListItem[]>, locale: Locale) {
    const fx = { conversions, quote: async () => new Promise(() => undefined) } as unknown as FxApi & FxCloseApi & FxListApi;
    const model = createFxModel({ fx, accounts: async () => ({ items: [{ id: 'a', currency: 'USD', settled: usd, holds: { minor: '0', currency: 'USD' }, available: usd }] as never }), newKey: () => 'k', now: () => new Date(0), locale });
    render(
      <LocaleProvider value={locale}>
        <ConvertView model={model} />
      </LocaleProvider>,
    );
    await act(async () => undefined);
  }
  const text = (id: string) => screen.getByTestId(id).textContent!;
  const total = (locale: Locale) => fmt({ minor: '37000', currency: 'ILS' }, locale);

  it.each(['en', 'he'] as const)('marks an unfinished one as being processed, above the amount, and says set aside only when the server does (%s)', async (locale) => {
    await open(async () => [row('a', 'processing', true), row('b', 'processing', false)], locale);
    const c = COPY[locale];
    for (const id of ['a', 'b']) {
      expect(text(`fx-item-${id}`)).toContain(c['fx.list.processing']);
      expect(text(`fx-item-${id}`)).toContain(fmt({ minor: '10000', currency: 'USD' }, locale));
      expect(text(`fx-item-${id}`)).toContain(total(locale));
      expect(text(`fx-item-${id}`)).toContain(c['fx.list.toReceive'].split('{')[0]);
      expect(text(`fx-item-${id}`)).not.toContain(c['fx.list.converted']);
      expect(text(`fx-item-${id}`)).not.toContain(c['fx.list.received'].split('{')[0]);
    }
    expect(text('fx-item-a')).toContain(c['fx.list.setAside']);
    expect(text('fx-item-b')).not.toContain(c['fx.list.setAside']);
    // Unfinished ones first, as the server orders them, and all of them above the amount field.
    const [a, b, amount] = [screen.getByTestId('fx-item-a'), screen.getByTestId('fx-item-b'), screen.getByTestId('fx-amount')];
    expect(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(b.compareDocumentPosition(amount) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByRole('heading', { name: c['fx.list.title'] })).toBeTruthy();
  });

  it.each(['en', 'he'] as const)('says of a finished one that it was converted or not, with no amount to receive for the latter (%s)', async (locale) => {
    await open(async () => [row('c', 'converted', false), row('n', 'not_converted', false), row('s', 'not_converted', true), row('q', 'converted', false, false)], locale);
    const c = COPY[locale];
    expect(text('fx-item-c')).toContain(c['fx.list.converted']);
    expect(text('fx-item-c')).toContain(c['fx.list.received'].replace('{total}', `\u2068${total(locale)}\u2069`));
    expect(text('fx-item-c')).not.toContain(c['fx.list.processing']);
    expect(text('fx-item-n')).toContain(c['fx.list.notConverted']);
    expect(text('fx-item-n')).not.toContain(total(locale));
    expect(text('fx-item-n')).not.toContain(c['fx.list.setAside']);
    // A failed one whose reserve is not back yet.
    expect(text('fx-item-s')).toContain(c['fx.list.setAside']);
    expect(text('fx-item-q')).not.toContain(c['fx.list.received'].split('{')[0]);
  });

  it.each(['en', 'he'] as const)('shows a skeleton while the first read is out, and again while a retry is (%s)', async (locale) => {
    let answer!: (how: 'fail' | 'none') => void;
    await open(() => new Promise((resolve, reject) => (answer = (how) => (how === 'fail' ? reject(new Error('The call took too long')) : resolve([])))), locale);
    expect(screen.getByTestId('fx-list-loading')).toBeTruthy();
    expect(screen.getByTestId('fx-amount')).toBeTruthy();
    await act(async () => answer('fail'));
    expect([screen.queryByTestId('fx-list-loading'), screen.queryByTestId('fx-list-failed') !== null]).toEqual([null, true]);
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: COPY[locale]['common.retry'] })));
    expect([screen.queryByTestId('fx-list-loading') !== null, screen.queryByTestId('fx-list-failed')]).toEqual([true, null]);
    await act(async () => answer('none'));
    expect([screen.queryByTestId('fx-list-loading'), screen.queryByTestId('fx-list')]).toEqual([null, null]);
  });

  it.each(['en', 'he'] as const)('with none there is no list and no failure (%s)', async (locale) => {
    await open(async () => [], locale);
    expect([screen.queryByTestId('fx-list'), screen.queryByTestId('fx-list-loading'), screen.queryByTestId('fx-list-failed'), screen.queryByTestId('screen-convert') !== null]).toEqual([null, null, null, true]);
  });

  it.each(['en', 'he'] as const)('a failed read says so and offers to try again (%s)', async (locale) => {
    let fail = true;
    await open(async () => (fail ? Promise.reject(new TypeError('x')) : [row('a', 'processing', false)]), locale);
    expect(text('fx-list-failed')).toContain(COPY[locale]['fx.list.failed']);
    expect(screen.queryByTestId('fx-list')).toBeNull();
    expect(screen.getByTestId('fx-amount')).toBeTruthy();
    fail = false;
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: COPY[locale]['common.retry'] })));
    expect(screen.queryByTestId('fx-list-failed')).toBeNull();
    expect(screen.getByTestId('fx-item-a')).toBeTruthy();
  });

  it.each(['en', 'he'] as const)('the word about a conversion still being processed claims nothing about what is set aside (%s)', (locale) => {
    expect(COPY[locale]['fx.processing']).not.toContain(locale === 'en' ? 'set aside' : 'בצד');
  });
});

describe('M11 the look of converting (T-1953, TST-UX-001)', () => {
  const usd = { minor: '100000', currency: 'USD' };
  const row = (id: string, state: FxListItem['state']): FxListItem => ({ id, createdAt: '2026-11-01T09:00:00Z', from: { minor: '10000', currency: 'USD' }, state, setAside: false });

  async function open(items: FxListItem[], locale: Locale) {
    const fx = { conversions: async () => items } as unknown as FxApi & FxCloseApi & FxListApi;
    const model = createFxModel({ fx, accounts: async () => ({ items: [{ id: 'a', currency: 'USD', settled: usd, holds: { minor: '0', currency: 'USD' }, available: usd }] as never }), newKey: () => 'k', now: () => new Date(0), locale });
    render(
      <LocaleProvider value={locale}>
        <ConvertView model={model} />
      </LocaleProvider>,
    );
    await act(async () => undefined);
  }
  const before = (a: string, b: string) => Boolean(screen.getByTestId(a).compareDocumentPosition(screen.getByTestId(b)) & Node.DOCUMENT_POSITION_FOLLOWING);
  const headings = () => screen.getAllByRole('heading').map((h) => h.textContent);

  it.each(['en', 'he'] as const)('only unfinished conversions stand above the form; finished ones are below it (%s)', async (locale) => {
    await open([row('p', 'processing'), row('c', 'converted'), row('n', 'not_converted')], locale);
    expect([before('fx-item-p', 'fx-amount'), before('fx-amount', 'fx-item-c'), before('fx-item-c', 'fx-item-n')]).toEqual([true, true, true]);
    expect(headings()).toEqual(expect.arrayContaining([COPY[locale]['fx.list.title'], COPY[locale]['fx.list.earlier']]));
  });

  it.each(['en', 'he'] as const)('with finished ones only, their list has the list\'s own title and nothing stands above the form (%s)', async (locale) => {
    await open([row('c', 'converted')], locale);
    expect(screen.queryByTestId('fx-list')).toBeNull();
    expect(before('fx-amount', 'fx-item-c')).toBe(true);
    expect(headings()).toContain(COPY[locale]['fx.list.title']);
    expect(headings()).not.toContain(COPY[locale]['fx.list.earlier']);
  });

  it.each([['en', '→'], ['he', '←']] as const)('the swap is a button of at least 44 points with the arrow icon, spoken as before (%s)', async (locale, arrow) => {
    await open([], locale);
    const swap = screen.getByRole('button', { name: `${COPY[locale]['fx.swap']} ${arrow} ILS` });
    expect(swap.getAttribute('data-testid')).toBe('fx-swap');
    expect(Array.from(swap.querySelectorAll('img')).map((i) => /([a-z0-9-]+)\.png$/.exec(i.getAttribute('src') ?? '')?.[1])).toEqual(['arrow-left-right']);
    expect(swap.textContent).not.toContain(arrow);
    expect(parseFloat(getComputedStyle(swap).minHeight)).toBeGreaterThanOrEqual(44);
    await act(async () => void fireEvent.click(swap));
    expect(screen.getByRole('button', { name: `${COPY[locale]['fx.swap']} ${arrow} USD` })).toBeTruthy();
  });
});

describe('M11 an amount still set aside is unfinished (T-2032)', () => {
  const usd = { minor: '100000', currency: 'USD' };
  const row = (id: string, state: FxListItem['state'], setAside: boolean): FxListItem => ({ id, createdAt: '2026-11-01T09:00:00Z', from: { minor: '10000', currency: 'USD' }, state, setAside });

  it.each(['en', 'he'] as const)('it stands above the form, whatever its state (%s)', async (locale) => {
    const fx = { conversions: async () => [row('s', 'not_converted', true), row('d', 'converted', true), row('n', 'not_converted', false)] } as unknown as FxApi & FxCloseApi & FxListApi;
    const model = createFxModel({ fx, accounts: async () => ({ items: [{ id: 'a', currency: 'USD', settled: usd, holds: { minor: '0', currency: 'USD' }, available: usd }] as never }), newKey: () => 'k', now: () => new Date(0), locale });
    render(
      <LocaleProvider value={locale}>
        <ConvertView model={model} />
      </LocaleProvider>,
    );
    await act(async () => undefined);
    const before = (a: string, b: string) => Boolean(screen.getByTestId(a).compareDocumentPosition(screen.getByTestId(b)) & Node.DOCUMENT_POSITION_FOLLOWING);
    expect([before('fx-item-s', 'fx-amount'), before('fx-item-d', 'fx-amount'), before('fx-amount', 'fx-item-n')]).toEqual([true, true, true]);
  });
});

describe('M11 dead ends on the screen (T-1279)', () => {
  const usd = { minor: '100000', currency: 'USD' };
  const balances = { items: [{ id: 'a', currency: 'USD', settled: usd, holds: { minor: '0', currency: 'USD' }, available: usd }] as never };
  const past: FxListItem = { id: 'c1', createdAt: '2026-11-01T09:00:00Z', from: { minor: '10000', currency: 'USD' }, state: 'converted', setAside: false };

  async function shown(locale: Locale, deps: { on: boolean; accounts?: () => Promise<typeof balances> }) {
    const fx = { conversions: async () => [past] } as unknown as FxApi & FxCloseApi & FxListApi;
    const model = createFxModel({ fx, accounts: deps.accounts ?? (async () => balances), capabilities: async () => ({ features: { 'fx.enabled': deps.on } }), newKey: () => 'key-00000001', now: () => new Date(0), locale });
    render(
      <LocaleProvider value={locale}>
        <ConvertView model={model} />
      </LocaleProvider>,
    );
    await act(async () => undefined);
  }

  it.each(['en', 'he'] as const)('fx.enabled off: the off line and the past conversions, no form and no quote button (%s)', async (locale) => {
    await shown(locale, { on: false });
    expect(screen.getByTestId('fx-off').textContent).toContain(COPY[locale]['fx.off']);
    expect(screen.queryByTestId('fx-amount')).toBeNull();
    expect(screen.queryByTestId('fx-swap')).toBeNull();
    expect(screen.queryByTestId('fx-quote')).toBeNull();
    expect(screen.queryByText(COPY[locale]['fx.subtitle'])).toBeNull();
    expect(screen.getByTestId('fx-item-c1')).toBeTruthy();
  });

  it('fx.enabled on: the form and the quote button, no off line', async () => {
    await shown('en', { on: true });
    expect(screen.getByTestId('fx-amount')).toBeTruthy();
    expect(screen.getByTestId('fx-quote')).toBeTruthy();
    expect(screen.queryByTestId('fx-off')).toBeNull();
  });

  it.each(['en', 'he'] as const)('balances that could not be read show no figure and can be read again (%s)', async (locale) => {
    let down = true;
    await shown(locale, {
      on: true,
      accounts: async () => {
        if (down) throw new ApiError(503, { type: 'about:blank', title: 'x', status: 503, code: 'PROVIDER_UNAVAILABLE' } as never);
        return balances;
      },
    });
    const figure = () => screen.queryByText(COPY[locale]['pay.home.balance'], { exact: false });
    expect(screen.getByTestId('fx-balance-failed').textContent).toContain(COPY[locale]['fx.balance.failed']);
    expect(figure()).toBeNull();
    // Typing an amount leaves the way to read them again.
    fireEvent.change(screen.getByTestId('fx-amount'), { target: { value: '5' } });
    down = false;
    await act(async () => void fireEvent.click(screen.getByText(COPY[locale]['common.retry'])));
    expect(screen.queryByTestId('fx-balance-failed')).toBeNull();
    expect(figure()).toBeTruthy();
  });

  it('the screen itself reads the flag from the member capabilities', async () => {
    const api = {
      fx: { conversions: async () => [] },
      pay: { listAccounts: async () => balances },
      club: { getCapabilities: async () => ({ features: { 'fx.enabled': false }, entitlements: {} }) },
    } as unknown as Api;
    render(
      <ApiProvider value={api}>
        <SessionProvider value={memorySession('d')}>
          <ConvertScreen />
        </SessionProvider>
      </ApiProvider>,
    );
    await act(async () => undefined);
    expect(screen.getByTestId('fx-off')).toBeTruthy();
  });

  it('fx.enabled off with balances that cannot be read: the off line alone, with nothing to retry', async () => {
    await shown('en', { on: false, accounts: async () => Promise.reject(new TypeError('Network request failed')) });
    expect(screen.getByTestId('fx-off')).toBeTruthy();
    expect(screen.queryByTestId('fx-balance-failed')).toBeNull();
  });

  it('a result stands alone when the balances cannot be read again after it', async () => {
    let reads = 0;
    const fx = {
      conversions: async () => [],
      quote: async (i: { from: unknown }) => ({ quoteId: 'q', from: i.from, total: { minor: '37000', currency: 'ILS' }, markup: { minor: '278', currency: 'ILS' }, markupBps: 75, rate: '3.7000', quotedAt: new Date(0).toISOString(), expiresAt: new Date(30_000).toISOString() }),
      convert: async (quoteId: string) => ({ conversionId: 'c1', quoteId, from: { minor: '10000', currency: 'USD' }, total: { minor: '37000', currency: 'ILS' }, status: 'settled' }),
    } as unknown as FxApi & FxCloseApi & FxListApi;
    const accounts = async () => (++reads === 1 ? balances : Promise.reject(new TypeError('Network request failed')));
    const model = createFxModel({ fx, accounts, newKey: () => 'key-00000001', now: () => new Date(0) });
    render(
      <RouterProvider value={memoryRouter('/(tabs)/home')}>
        <ConvertView model={model} />
      </RouterProvider>,
    );
    await act(async () => undefined);
    fireEvent.change(screen.getByTestId('fx-amount'), { target: { value: '100' } });
    await act(async () => void fireEvent.click(screen.getByTestId('fx-quote')));
    await act(async () => void fireEvent.click(screen.getByTestId('fx-confirm')));
    expect(reads).toBe(2);
    expect(screen.getByTestId('flow-done')).toBeTruthy();
    expect(screen.queryByTestId('fx-balance-failed')).toBeNull();
  });
});
