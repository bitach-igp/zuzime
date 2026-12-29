// @vitest-environment jsdom
// T-1274 (REQ-ESIM-001): the eSIM plans empty state offers Try again, as the error state does. Pressing it reloads the catalogue.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ComponentType, ReactElement } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type * as ReactNative from 'react-native';
import { ApiError } from '@zuz/sdk';
import { ApiProvider, type AddonOrder, type AddonOrderDetail, type Api, type CatalogueItem, type ClubApi } from '../../src/api.ts';
import { format, fromWire } from '@zuz/domain';
import { intlLocale } from '../../src/i18n.ts';
import { DeviceProvider } from '../../src/device.ts';
import { memorySession, SessionProvider } from '../../src/session.ts';
import { ParamsProvider } from '../../src/navigation.ts';
import { fakeDevice } from '../../src/device.ts';
import { OpenerProvider, recordingOpener } from '../../src/linking.ts';
import { memoryRouter, RouterProvider } from '../../src/navigation.ts';
import { FlowEndContext, type FlowEnd } from '../../src/flow-end.ts';
import { createStore } from '../../src/model.ts';
import { READ_MS, unansweredAsks } from '../../src/unanswered-asks.ts';
import { COPY, LocaleProvider, t, type CopyKey, type Locale } from '../../src/i18n.ts';
import EsimInstallScreen, { EsimInstallView } from './esim/install.tsx';
import { createEsimModel, forgetEsimPurchase, heldPurchases, type EsimModel } from './esim.model.ts';
import { createHubModel } from './hub.model.ts';
import { ClubHubView } from './index.tsx';
import { EsimPlansView } from './esim.tsx';
import { EsimUsageView } from './esim/usage.tsx';
import { QrCode } from '../../src/components/index.ts';

// The phone's own back, which react-native-web does not have. The platform is the web's until a test says otherwise.
const phone = vi.hoisted(() => ({ os: 'web', listeners: [] as (() => boolean | null | undefined)[], width: 390, fontScale: 1, app: 'active', appListeners: [] as ((state: string) => void)[] }));
vi.mock('react-native', async (orig) => {
  const real = await orig<typeof ReactNative>();
  return {
    ...real,
    useColorScheme: () => 'light',
    useWindowDimensions: () => ({ width: phone.width, height: 844, scale: 1, fontScale: phone.fontScale }),
    Platform: {
      ...real.Platform,
      get OS() {
        return phone.os;
      },
    },
    AppState: {
      get currentState() {
        return phone.app;
      },
      addEventListener: (_: string, l: (state: string) => void) => {
        phone.appListeners.push(l);
        return { remove: () => void phone.appListeners.splice(phone.appListeners.indexOf(l), 1) };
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

afterEach(() => {
  cleanup();
  phone.os = 'web';
  phone.listeners.length = 0;
  phone.width = 390;
  phone.fontScale = 1;
  phone.app = 'active';
  phone.appListeners.length = 0;
});

const plan: CatalogueItem = { sku: 'esim-il-5gb-30d', kind: 'esim', title: 'Israel 5 GB / 30 days', price: { minor: '1500', currency: 'USD' } };

/** A catalogue that answers each call from `script` in turn: a list of items, or 'down' for an outage. */
function setup(script: Array<CatalogueItem[] | 'down'>) {
  let calls = 0;
  const club = {
    async listCatalogue() {
      const next = script[Math.min(calls, script.length - 1)];
      calls += 1;
      if (next === 'down') throw Object.assign(new Error('down'), { code: 'PROVIDER_UNAVAILABLE', status: 503 });
      return { items: next ?? [] };
    },
    async getCapabilities() {
      return { features: { 'esim.airalo': true }, entitlements: {} };
    },
  } as unknown as ClubApi;
  const model = createEsimModel({ club, device: fakeDevice(), opener: recordingOpener(), router: memoryRouter('/club/esim'), now: () => new Date('2026-12-08T09:00:00Z'), newKey: () => 'key-1' });
  render(<EsimPlansView model={model} />);
  return { calls: () => calls };
}

/** The one-order read's answer. */
const detail = (id: string, state: string, over: object = {}): AddonOrderDetail => ({
  id,
  sku: plan.sku,
  kind: 'esim',
  title: plan.title,
  price: plan.price,
  creditApplied: { minor: '0', currency: 'USD' },
  createdAt: '2026-12-08T09:00:00Z',
  updatedAt: '2026-12-08T09:00:00Z',
  ...over,
  state: state as AddonOrderDetail['state'],
});

/** What the layout does on a sign-out. */
const signOut = () => {
  forgetEsimPurchase();
  unansweredAsks.clear();
};
beforeEach(() => signOut());

describe('eSIM plans retry (T-1274)', () => {
  it('the empty state offers Try again, which asks the catalogue again and shows the plan it answers', async () => {
    const { calls } = setup([[], [plan]]);
    const retry = await screen.findByTestId('esim-empty-retry');
    expect(retry.textContent).toContain('Try again');
    expect(calls()).toBe(1);
    fireEvent.click(retry);
    await waitFor(() => expect(screen.getByTestId(`plan-${plan.sku}`)).toBeTruthy());
    expect(calls()).toBe(2);
    expect(screen.queryByTestId('esim-empty-retry')).toBeNull();
  });

  it('the error state still retries', async () => {
    const { calls } = setup(['down', [plan]]);
    const retry = await screen.findByText('Try again');
    expect(screen.queryByTestId('esim-empty-retry')).toBeNull();
    fireEvent.click(retry);
    await waitFor(() => expect(screen.getByTestId(`plan-${plan.sku}`)).toBeTruthy());
    expect(calls()).toBe(2);
  });
});

describe('the end of buying an eSIM (T-1958)', () => {
  /** The install screen with the plans behind it, over an order that is ready or still being prepared. */
  async function installScreen(ready: boolean, locale: Locale = 'en') {
    let orders = 0;
    const club = {
      listCatalogue: async () => ({ items: [plan] }),
      getCapabilities: async () => ({ features: {}, entitlements: {} }),
      createAddonOrder: async () => (orders++, { id: 'o1', state: ready ? 'fulfilled' : 'fulfilling', ...(ready ? { fulfilment: { iccid: '899', installUrl: 'LPA:1$a$b' } } : {}) }),
      getAddonOrder: async () => detail('o1', ready ? 'fulfilled' : 'fulfilling', ready ? { fulfilment: { iccid: '899', installUrl: 'LPA:1$a$b' } } : {}),
    } as unknown as ClubApi;
    const router = memoryRouter('/club');
    router.push('/club/esim');
    const model = createEsimModel({ club, device: fakeDevice(), opener: recordingOpener(), router, now: () => new Date(0), newKey: () => 'key-1' });
    await model.loadPlans();
    model.select(plan.sku);
    await model.buy();
    const end = createStore<FlowEnd | undefined>(undefined);
    render(
      <LocaleProvider value={locale}>
        <RouterProvider value={router}>
          <FlowEndContext.Provider value={end}>
            <EsimInstallView model={model} orderId="o1" />
          </FlowEndContext.Provider>
        </RouterProvider>
      </LocaleProvider>,
    );
    return { router, end, orders: () => orders };
  }

  it.each(['en', 'he'] as const)('being prepared: Done to the club (%s)', async (locale) => {
    const it = await installScreen(false, locale);
    expect(screen.getByTestId('flow-done').textContent).toBe(t('common.done', locale));
    expect(it.end.get()).toEqual({ href: '/club', blocked: false });
    await act(async () => void fireEvent.click(screen.getByTestId('flow-done')));
    expect(it.router.history).toEqual(['/club']);
    expect(it.orders()).toBe(1);
  });

  it('ready to install: Installed goes to usage with the club behind', async () => {
    const it = await installScreen(true);
    expect(screen.queryByTestId('flow-done')).toBeNull();
    expect(it.end.get()).toEqual({ href: '/club', blocked: false });
    await act(async () => void fireEvent.click(screen.getByTestId('install-done')));
    expect(it.router.history).toEqual(['/club', '/club/esim/usage?order=o1']);
  });

  it.each([true, false])("the phone's back goes to the club (ready: %s)", async (ready) => {
    phone.os = 'android';
    const it = await installScreen(ready);
    expect(await pressPhoneBack()).toBe(true);
    expect(it.router.history).toEqual(['/club']);
    expect(it.orders()).toBe(1);
  });
});

describe('leaving while an eSIM is being bought (T-1958)', () => {
  /** The plans with the club behind, and a purchase held until the test answers it. */
  async function buying(locale: Locale = 'en') {
    let answer!: (state: 'fulfilled' | 'fulfilling' | 'failed' | 'lost') => void;
    const club = {
      listCatalogue: async () => ({ items: [plan] }),
      getCapabilities: async () => ({ features: {}, entitlements: {} }),
      createAddonOrder: () =>
        new Promise((resolve, reject) => {
          answer = (state) => (state === 'lost' ? reject(new TypeError('Network request failed')) : resolve({ id: 'o1', state, ...(state === 'fulfilled' ? { fulfilment: { iccid: '899', installUrl: 'LPA:1$a$b' } } : {}) }));
        }),
    } as unknown as ClubApi;
    const router = memoryRouter('/club');
    router.push('/club/esim');
    const create = () => createEsimModel({ club, device: fakeDevice(), opener: recordingOpener(), router, now: () => new Date(0), newKey: () => 'key-1' });
    const end = createStore<FlowEnd | undefined>(undefined);
    const open = async (model = create()) => {
      const view = render(
        <LocaleProvider value={locale}>
          <RouterProvider value={router}>
            <FlowEndContext.Provider value={end}>
              <EsimPlansView model={model} />
            </FlowEndContext.Provider>
          </RouterProvider>
        </LocaleProvider>,
      );
      await act(async () => undefined);
      return view;
    };
    const view = await open();
    await act(async () => void fireEvent.click(screen.getByTestId(`plan-${plan.sku}`)));
    await act(async () => void fireEvent.click(screen.getByTestId('esim-buy')));
    return { router, end, view, open, create, answer: (state: Parameters<typeof answer>[0]) => act(async () => answer(state)) };
  }
  const shown = () => document.body.textContent ?? '';

  it('back does nothing while the purchase is out, and works again after the time limit', async () => {
    vi.useFakeTimers();
    try {
      phone.os = 'android';
      const it = await buying();
      expect(it.end.get()).toEqual({ href: '/club', blocked: true });
      expect(await pressPhoneBack()).toBe(true);
      expect(it.router.history).toEqual(['/club', '/club/esim']);
      await act(async () => void vi.advanceTimersByTime(30_000));
      await pressPhoneBack();
      expect(it.router.history).toEqual(['/club']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('answered while the member waits, it goes on to install as before', async () => {
    const it = await buying();
    await it.answer('fulfilled');
    expect(it.router.current()).toBe('/club/esim/install?order=o1');
  });

  const orders = [
    ['before the plans open again', true],
    ['after the plans have opened again', false],
  ] as const;

  it.each(orders)('answered %s, it moves nobody and the plans say it went through, with the install steps', async (_name, first) => {
    for (const locale of ['en', 'he'] as const) {
      const it = await buying(locale);
      it.view.unmount();
      it.router.back();
      if (first) await it.answer('fulfilled');
      expect(it.router.history).toEqual(['/club']);
      it.router.push('/club/esim');
      await it.open();
      if (!first) await it.answer('fulfilled');
      expect(it.router.history).toEqual(['/club', '/club/esim']);
      expect(shown()).toContain(t('esim.late.bought', locale));
      await act(async () => void fireEvent.click(screen.getByTestId('esim-held-o1')));
      expect(it.router.current()).toBe('/club/esim/install?order=o1');
      expect(heldPurchases.get().orders.map((h) => h.order.installUrl)).toEqual(['LPA:1$a$b']);
      cleanup();
      signOut();
    }
  });

  it.each([
    ['failed', 'esim.failed'],
    ['lost', 'esim.noAnswer'],
  ] as const)('a late answer that is %s is said as that, never as bought', async (state, word) => {
    for (const [, first] of orders) {
      const it = await buying();
      it.view.unmount();
      if (first) await it.answer(state);
      await it.open();
      if (!first) await it.answer(state);
      expect(shown()).toContain(t(word, 'en'));
      expect(shown()).not.toContain(t('esim.late.bought', 'en'));
      expect(it.router.current()).toBe('/club/esim');
      cleanup();
      signOut();
    }
  });

  it('an order still being prepared says it went through, with no install steps yet', async () => {
    const it = await buying();
    it.view.unmount();
    await it.answer('fulfilling');
    await it.open();
    expect(shown()).toContain(t('esim.late.bought', 'en'));
    expect(screen.queryByTestId('esim-held-o1')).toBeNull();
  });

  it('a new purchase, Installed or a sign-out drops what was kept', async () => {
    for (const drop of ['buy', 'installed', 'signOut'] as const) {
      const it = await buying();
      it.view.unmount();
      await it.answer('fulfilled');
      const model = it.create();
      // As the install screen of that order does.
      if (drop !== 'signOut') model.watch('o1');
      model.unwatch();
      if (drop === 'buy') model.shown();
      if (drop === 'signOut') signOut();
      if (drop === 'installed') model.installed();
      if (drop === 'buy') {
        await model.loadPlans();
        model.select(plan.sku);
        void model.buy();
        // Asked is not bought: what the member had stays until the new order is there.
        expect(heldPurchases.get().orders.map((h) => h.order.id)).toEqual(['o1']);
        await it.answer('fulfilled');
        expect(heldPurchases.get().orders.map((h) => h.order.state)).toEqual(['fulfilled']);
        cleanup();
        continue;
      }
      expect(heldPurchases.get().orders).toEqual([]);
      cleanup();
    }
  });

  it('an answer after a sign-out is not kept', async () => {
    const it = await buying();
    it.view.unmount();
    signOut();
    await it.answer('fulfilled');
    await it.open();
    expect(shown()).not.toContain(t('esim.late.bought', 'en'));
  });
});

describe('the install details, each screen with its own model as in the app (T-1963)', () => {
  const second: CatalogueItem = { sku: 'esim-il-20gb-30d', kind: 'esim', title: 'Israel 20 GB / 30 days', price: { minor: '4000', currency: 'USD' } };
  const code = (n: number) => `LPA:1$smdp.example$CODE-${n}`;
  type State = 'fulfilled' | 'fulfilling' | 'failed' | 'refunded' | 'lost';

  /** A club that holds each purchase until the test answers it, by the order it was asked in (1, 2, ...). */
  function app(locale: Locale = 'en') {
    const waiting: ((state: State) => void)[] = [];
    const answered = new Map<string, AddonOrderDetail>();
    let clock = 0;
    let keys = 0;
    const club = {
      listCatalogue: async () => ({ items: [plan, second] }),
      getCapabilities: async () => ({ features: {}, entitlements: {} }),
      createAddonOrder: () =>
        new Promise((resolve, reject) => {
          const n = waiting.length + 1;
          waiting.push((state) => {
            if (state === 'lost') return reject(new TypeError('Network request failed'));
            const made = { id: `o${n}`, state, ...(state === 'fulfilled' ? { fulfilment: { iccid: `89${n}`, installUrl: code(n) } } : {}) };
            answered.set(made.id, detail(made.id, state, made));
            resolve(made);
          });
        }),
      getAddonOrder: async (id: string) => {
        const found = answered.get(id);
        if (!found) throw Object.assign(new Error('nf'), { code: 'NOT_FOUND', status: 404 });
        return found;
      },
    } as unknown as ClubApi;
    const router = memoryRouter('/club');
    const create = () => createEsimModel({ club, device: fakeDevice(), opener: recordingOpener(), router, now: () => new Date(clock), newKey: () => `key-${++keys}` });
    const mount = async (View: ComponentType<{ model: EsimModel }>) => {
      cleanup();
      render(
        <LocaleProvider value={locale}>
          <RouterProvider value={router}>
            <View model={create()} />
          </RouterProvider>
        </LocaleProvider>,
      );
      await act(async () => undefined);
    };
    const plans = async () => {
      router.push('/club/esim');
      await mount(EsimPlansView);
    };
    /** The install screen at the address the app is at. */
    const install = () => {
      const orderId = new URLSearchParams(router.current().split('?')[1] ?? '').get('order') ?? undefined;
      return mount(({ model }) => <EsimInstallView model={model} orderId={orderId} />);
    };
    const tap = (id: string) => act(async () => void fireEvent.click(screen.getByTestId(id)));
    const buy = async (sku = plan.sku) => {
      await plans();
      await tap(`plan-${sku}`);
      const asked = waiting.length;
      await tap('esim-buy');
      // T-1962: with another plan unanswered the first press only shows that; the next one, once read, buys.
      if (waiting.length === asked) {
        clock += READ_MS;
        await tap('esim-buy');
      }
    };
    /** Leaves the screen that is showing for the club. */
    const leave = () => {
      cleanup();
      router.replace('/club');
    };
    const answer = (n: number, state: State) => act(async () => waiting[n - 1]!(state));
    return { router, create, plans, install, buy, leave, tap, answer };
  }
  const lpa = () => screen.queryByTestId('install-lpa')?.textContent;
  const shown = () => document.body.textContent ?? '';

  it('bought while the member waits: the install screen has the code, the steps and Installed', async () => {
    const it = app();
    await it.buy();
    await it.answer(1, 'fulfilled');
    expect(it.router.current()).toBe('/club/esim/install?order=o1');
    await it.install();
    expect(lpa()).toBe(code(1));
    expect(screen.getByTestId('install-done')).toBeTruthy();
    expect(screen.getByTestId('install-copy')).toBeTruthy();
  });

  it('an order still being prepared says so', async () => {
    const it = app();
    await it.buy();
    await it.answer(1, 'fulfilling');
    await it.install();
    expect(shown()).toContain(t('install.preparing', 'en'));
    expect(screen.getByTestId('skeleton')).toBeTruthy();
    expect(lpa()).toBeUndefined();
  });

  it('the club eSIM entry leads back to the steps, with no late-answer line for a purchase the member saw', async () => {
    const it = app();
    await it.buy();
    await it.answer(1, 'fulfilled');
    await it.install();
    it.leave();
    await it.plans();
    expect(screen.queryByTestId('esim-late')).toBeNull();
    expect(screen.getByTestId('esim-held-o1').textContent).toContain(plan.title);
    // Bought in this run: "My eSIMs" is linked without waiting for the order list, which this club does not answer.
    expect(screen.getByTestId('esim-mine')).toBeTruthy();
    await it.tap('esim-held-o1');
    expect(it.router.current()).toBe('/club/esim/install?order=o1');
    await it.install();
    expect(lpa()).toBe(code(1));
  });

  it('a late answer is said until the steps have been seen', async () => {
    const it = app();
    await it.buy();
    it.leave();
    await it.answer(1, 'fulfilled');
    await it.plans();
    expect(shown()).toContain(t('esim.late.bought', 'en'));
    await it.tap('esim-held-o1');
    await it.install();
    it.leave();
    await it.plans();
    expect(screen.queryByTestId('esim-late')).toBeNull();
    expect(screen.getByTestId('esim-held-o1')).toBeTruthy();
  });

  it.each(['installed', 'signed out', 'a newer purchase'] as const)('%s: the older details are gone', async (how) => {
    const it = app();
    await it.buy();
    await it.answer(1, 'fulfilled');
    await it.install();
    if (how === 'installed') {
      await it.tap('install-done');
      // "Installed" leads to the usage of that order; the install screen is then asked for with no order named.
      expect(it.router.current()).toBe('/club/esim/usage?order=o1');
      it.router.replace('/club/esim/install');
    }
    if (how === 'signed out') {
      forgetEsimPurchase();
      it.router.replace('/(auth)/sign-in');
    }
    if (how === 'a newer purchase') {
      it.leave();
      await it.buy(second.sku);
      await it.answer(2, 'fulfilled');
    }
    await it.install();
    expect(lpa()).toBe(how === 'a newer purchase' ? code(2) : undefined);
    it.leave();
    await it.plans();
    expect(screen.queryByTestId('esim-held-o1')).toBeNull();
  });

  it('with nothing held, as after the page is loaded again, the order of the address is read back', async () => {
    const it = app();
    await it.buy();
    await it.answer(1, 'fulfilled');
    forgetEsimPurchase();
    await it.install();
    expect(lpa()).toBe(code(1));
    expect(screen.getByTestId('install-done')).toBeTruthy();
  });

  it('at an address with no order it says so with ways out and waits for nothing', async () => {
    for (const locale of ['en', 'he'] as const) {
      const it = app(locale);
      await it.buy();
      await it.answer(1, 'fulfilled');
      it.router.replace('/club/esim/install');
      await it.install();
      expect(shown()).toContain(t('install.none.title', locale));
      expect(shown()).toContain(t('install.none.body', locale));
      expect(shown()).not.toContain(t('install.preparing', locale));
      expect(screen.queryByTestId('skeleton')).toBeNull();
      await it.tap('install-none-help');
      expect(it.router.current()).toBe('/help');
      await it.tap('flow-done');
      expect(it.router.history).toEqual(['/club']);
    }
  });

  it('the first purchase answering while the second is out: the second install screen shows only the second code', async () => {
    const it = app();
    await it.buy();
    it.leave();
    await it.buy(second.sku);
    await it.answer(1, 'fulfilled');
    await it.answer(2, 'fulfilled');
    await it.install();
    expect(lpa()).toBe(code(2));
    expect(shown()).not.toContain(code(1));
  });

  it('the first purchase answering after the second: the install screen keeps the second, and the first stays reachable', async () => {
    const it = app();
    await it.buy();
    it.leave();
    await it.buy(second.sku);
    await it.answer(2, 'fulfilled');
    await it.answer(1, 'fulfilled');
    await it.install();
    expect(lpa()).toBe(code(2));
    it.leave();
    await it.plans();
    await it.tap('esim-held-o1');
    await it.install();
    expect(lpa()).toBe(code(1));
  });

  it('both left and answered newest first: the install screen is the newest one', async () => {
    const it = app();
    await it.buy();
    it.leave();
    await it.buy(second.sku);
    it.leave();
    await it.answer(2, 'fulfilled');
    await it.answer(1, 'fulfilled');
    await it.plans();
    // The newest purchase heads the rows, whichever was answered last.
    expect(heldPurchases.get().orders.map((h) => h.order.id)).toEqual(['o2', 'o1']);
    await it.tap('esim-held-o2');
    await it.install();
    expect(lpa()).toBe(code(2));
  });

  it('an order the member has not seen stays reachable through a newer purchase', async () => {
    const it = app();
    await it.buy();
    it.leave();
    await it.answer(1, 'fulfilled');
    await it.buy(second.sku);
    await it.answer(2, 'fulfilled');
    await it.plans();
    await it.tap('esim-held-o1');
    await it.install();
    expect(lpa()).toBe(code(1));
  });

  it.each([
    ['failed', true],
    ['lost', true],
    ['failed', false],
    ['lost', false],
  ] as const)("the second purchase %s (the member left: %s) does not replace the first one's order", async (state, left) => {
    const it = app();
    await it.buy();
    it.leave();
    await it.buy(second.sku);
    await it.answer(1, 'fulfilled');
    if (left) it.leave();
    await it.answer(2, state);
    await it.plans();
    expect(shown()).toContain(t('esim.late.bought', 'en'));
    expect(shown().includes(t('esim.failed', 'en'))).toBe(left && state === 'failed');
    expect(shown().includes(t('esim.noAnswer', 'en'))).toBe(state === 'lost');
    await it.tap('esim-held-o1');
    await it.install();
    expect(lpa()).toBe(code(1));
  });

  it.each([
    ['failed', true],
    ['refunded', true],
    ['lost', true],
    ['failed', false],
    ['refunded', false],
    ['lost', false],
  ] as const)('an order the member has seen survives a second purchase that is %s (the member left: %s)', async (state, left) => {
    const it = app();
    await it.buy();
    await it.answer(1, 'fulfilled');
    await it.install();
    it.leave();
    await it.buy(second.sku);
    if (left) it.leave();
    await it.answer(2, state);
    expect(it.router.current()).toBe(left ? '/club' : '/club/esim');
    await it.plans();
    expect(screen.queryByTestId('esim-late')).toBeNull();
    expect(shown().includes(t('esim.refunded', 'en'))).toBe(left && state === 'refunded');
    expect(shown().includes(t('esim.failed', 'en'))).toBe(left && state === 'failed');
    expect(shown().includes(t('esim.noAnswer', 'en'))).toBe(state === 'lost');
    await it.tap('esim-held-o1');
    await it.install();
    expect(lpa()).toBe(code(1));
  });

  it('an order first seen while the next one is out is not dropped by it', async () => {
    const it = app();
    await it.buy();
    it.leave();
    await it.answer(1, 'fulfilled');
    await it.buy(second.sku);
    it.leave();
    await it.plans();
    await it.tap('esim-held-o1');
    await it.install();
    it.leave();
    await it.answer(2, 'fulfilled');
    await it.plans();
    expect(screen.getByTestId('esim-held-o1')).toBeTruthy();
    expect(screen.getByTestId('esim-held-o2')).toBeTruthy();
  });

  it('a new purchase does not drop a late order being prepared that no screen has said', async () => {
    const it = app();
    await it.buy();
    it.leave();
    await it.plans();
    await it.tap(`plan-${second.sku}`);
    cleanup();
    await it.answer(1, 'fulfilling');
    const model = it.create();
    await model.loadPlans();
    model.select(second.sku);
    void model.buy();
    await it.answer(2, 'fulfilled');
    await it.plans();
    expect(shown()).toContain(t('esim.late.bought', 'en'));
    it.leave();
    await it.plans();
    expect(screen.queryByTestId('esim-late')).toBeNull();
  });

  it('closing the plans clears the line of an order being prepared, not that of one whose steps are still unseen', async () => {
    const it = app();
    await it.buy();
    it.leave();
    await it.buy(second.sku);
    it.leave();
    await it.answer(1, 'fulfilling');
    await it.answer(2, 'fulfilled');
    await it.plans();
    it.leave();
    expect(heldPurchases.get().orders.map((h) => [h.order.id, h.unseen])).toEqual([
      ['o2', true],
      ['o1', false],
    ]);
    await it.plans();
    expect(screen.getByTestId('esim-late')).toBeTruthy();
  });

  it.each(['en', 'he'] as const)('two orders of one plan can be told apart, also by a screen reader (%s)', async (locale) => {
    const it = app(locale);
    await it.buy();
    it.leave();
    await it.buy();
    it.leave();
    await it.answer(2, 'fulfilled');
    await it.answer(1, 'fulfilled');
    await it.plans();
    for (const n of [1, 2]) {
      const line = t('esim.late.nth', locale, { plan: plan.title, n });
      const row = screen.getByTestId(`esim-held-o${n}`);
      expect(row.textContent).toContain(line);
      expect(row.getAttribute('aria-label')).toContain(line);
    }
    await it.tap('esim-held-o1');
    await it.install();
    expect(lpa()).toBe(code(1));
  });

  it('a purchase answered after a sign-out is held for nobody, also for a member who waited', async () => {
    const it = app();
    await it.buy();
    forgetEsimPurchase();
    await it.answer(1, 'fulfilled');
    await it.plans();
    expect(heldPurchases.get().orders).toEqual([]);
    expect(screen.queryByTestId('esim-held-o1')).toBeNull();
  });
});

// T-1962: one plan keeps one key until its answer is known, against a club that keeps keys.
describe('an eSIM purchase with no answer (T-1962)', () => {
  const second: CatalogueItem = { sku: 'esim-il-20gb-30d', kind: 'esim', title: 'Israel 20 GB / 30 days', price: { minor: '4000', currency: 'USD' } };
  type How = 'ok' | 'lost' | 'hold' | 'refunded' | 'failed' | { throws: unknown };

  function rig(locale: Locale = 'en') {
    let at = 0;
    let keys = 0;
    let who = 'me';
    const orders = new Map<string, AddonOrder>();
    const sent: string[] = [];
    const script: How[] = [];
    const held: (() => void)[] = [];
    const club = {
      listCatalogue: async () => ({ items: [plan, second] }),
      getCapabilities: async () => ({ features: {}, entitlements: {} }),
      createAddonOrder: async ({ sku }: { sku: string }, key: string) => {
        sent.push(key);
        const how = script.shift() ?? 'ok';
        if (typeof how === 'object') throw how.throws instanceof Promise ? await how.throws.catch((e: unknown) => e) : how.throws;
        const state = how === 'refunded' || how === 'failed' ? how : 'fulfilled';
        const order = orders.get(key) ?? ({ id: `o${orders.size + 1}`, sku, state, ...(state === 'fulfilled' ? { fulfilment: { iccid: '899', installUrl: 'LPA:1$a$b' } } : {}) } as AddonOrder);
        orders.set(key, order);
        if (how === 'lost') throw new TypeError('Network request failed');
        if (how === 'hold') await new Promise<void>((r) => held.push(r));
        return order;
      },
    } as unknown as ClubApi;
    const router = memoryRouter('/club');
    const create = () => createEsimModel({ club, device: fakeDevice(), opener: recordingOpener(), router, now: () => new Date(at), newKey: () => `key-${++keys}`, member: () => who });
    const open = async (sku?: string) => {
      cleanup();
      router.replace('/club/esim');
      const model = create();
      render(
        <LocaleProvider value={locale}>
          <RouterProvider value={router}>
            <EsimPlansView model={model} />
          </RouterProvider>
        </LocaleProvider>,
      );
      await act(async () => undefined);
      if (sku) await act(async () => void fireEvent.click(screen.getByTestId(`plan-${sku}`)));
      return model;
    };
    const press = () => act(async () => void fireEvent.click(screen.getByTestId('esim-buy')));
    return { open, press, router, orders, sent, script, held, read: () => void (at += READ_MS), back: () => void (at -= 100_000), as: (m: string) => void (who = m) };
  }
  const shown = () => document.body.textContent ?? '';
  const said = (id: string) => screen.queryByTestId(id)?.textContent;
  const apiError = (status: number, code: string) => new ApiError(status, { type: 'about:blank', title: code, status, code } as never);

  it('a double tap buys once', async () => {
    const t_ = rig();
    const model = await t_.open(plan.sku);
    await act(async () => void (await Promise.all([model.buy(), model.buy()])));
    expect([t_.sent.length, t_.orders.size]).toEqual([1, 1]);
  });

  it.each([
    ['a lost answer', 'lost' as How],
    ['a 500', { throws: apiError(500, 'INTERNAL') } as How],
    ['a timeout', { throws: Object.assign(new Error('timed out'), { name: 'AbortError' }) } as How],
    ['an answer that cannot be read', { throws: new SyntaxError('Unexpected token <') } as How],
  ])('%s: buying the plan again, also from a new screen, sends the same key and buys once', async (_n, how) => {
    const t_ = rig();
    t_.script.push(how);
    await t_.open(plan.sku);
    await t_.press();
    expect([said('esim-unanswered'), shown().includes(t('common.error.generic', 'en'))]).toEqual([t('esim.noAnswer', 'en'), false]);
    await t_.open(plan.sku);
    await t_.press();
    expect(t_.sent).toEqual(['key-1', 'key-1']);
    expect([t_.orders.size, t_.router.current(), unansweredAsks.open('me', 'esim')]).toEqual([1, '/club/esim/install?order=o1', false]);
    // Back on the same checkout, another press is answered with that order, not a second one.
    await t_.press();
    expect([t_.sent[2], t_.orders.size]).toEqual(['key-1', 1]);
  });

  it.each(['en', 'he'] as const)('another plan is bought only after the line about the first was shown and read (%s)', async (locale) => {
    const t_ = rig(locale);
    t_.script.push('lost');
    await t_.open(plan.sku);
    await t_.press();
    await t_.open(second.sku);
    expect(said('esim-unanswered')).toBe(t('esim.noAnswer.other', locale));
    await t_.press();
    await t_.press();
    expect(t_.sent).toHaveLength(1);
    t_.read();
    await t_.press();
    expect(t_.sent).toHaveLength(2);
    expect(t_.sent[1]).not.toBe(t_.sent[0]);
  });

  it('a clock moved back holds no press', async () => {
    const t_ = rig();
    t_.script.push('lost');
    await t_.open(plan.sku);
    await t_.press();
    await t_.open(second.sku);
    await t_.press();
    t_.back();
    await t_.press();
    expect(t_.sent).toHaveLength(2);
  });

  it.each([
    ['en', 'refunded'],
    ['en', 'failed'],
    ['he', 'refunded'],
    ['he', 'failed'],
  ] as const)('%s: a repeat that answers %s is told as that, not as bought; buying anew takes a read and a new key', async (locale, state) => {
    const t_ = rig(locale);
    t_.script.push({ throws: new TypeError('x') }, state);
    await t_.open(plan.sku);
    await t_.press();
    await t_.press();
    expect(t_.sent).toEqual(['key-1', 'key-1']);
    expect(shown()).toContain(t(`esim.${state}`, locale));
    expect(shown()).not.toContain(t('esim.late.bought', locale));
    expect([t_.router.current(), said('esim-unanswered'), heldPurchases.get().orders, unansweredAsks.open('me', 'esim')]).toEqual(['/club/esim', undefined, [], false]);
    await t_.press();
    expect(t_.sent).toHaveLength(2);
    t_.read();
    await t_.press();
    expect(t_.sent).toHaveLength(3);
    expect(t_.sent[2]).not.toBe('key-1');
  });

  it('a conflict drops the key, sends the member to support, and the next purchase is a new key after a read', async () => {
    const t_ = rig();
    t_.script.push('lost', { throws: apiError(409, 'IDEMPOTENCY_CONFLICT') });
    await t_.open(plan.sku);
    await t_.press();
    await t_.press();
    expect([shown().includes(t('esim.unconfirmed', 'en')), unansweredAsks.open('me', 'esim')]).toEqual([true, false]);
    await t_.press();
    expect(t_.sent).toHaveLength(2);
    t_.read();
    await t_.press();
    expect(t_.sent[2]).not.toBe('key-1');
  });

  it('a refusal ends a lone key and is said as before; after an unknown try the key stays', async () => {
    const t_ = rig();
    t_.script.push({ throws: apiError(422, 'INSUFFICIENT_FUNDS') });
    await t_.open(plan.sku);
    await t_.press();
    expect([shown().includes(t('common.error.generic', 'en')), unansweredAsks.open('me', 'esim')]).toEqual([true, false]);
    t_.script.push('lost', { throws: apiError(422, 'INSUFFICIENT_FUNDS') });
    await t_.press();
    await t_.press();
    expect(unansweredAsks.open('me', 'esim')).toBe(true);
  });

  it('a lone refusal after the screen was left is said on return', async () => {
    const t_ = rig();
    let refuse!: () => void;
    t_.script.push({ throws: new Promise((_, r) => (refuse = () => r(apiError(422, 'INSUFFICIENT_FUNDS')))) });
    await t_.open(plan.sku);
    await t_.press();
    cleanup();
    await act(async () => refuse());
    await t_.open();
    expect(said('esim-unconfirmed')).toContain(t('esim.failed', 'en'));
  });

  it('another member never gets the key, and a sign-out empties it', async () => {
    const t_ = rig();
    t_.script.push('lost', 'lost');
    await t_.open(plan.sku);
    await t_.press();
    t_.as('them');
    await t_.open(plan.sku);
    expect(said('esim-unanswered')).toBeUndefined();
    await t_.press();
    expect(t_.sent[1]).not.toBe(t_.sent[0]);
    signOut();
    t_.as('me');
    await t_.open(plan.sku);
    expect(said('esim-unanswered')).toBeUndefined();
  });

  it('twenty plans without an answer: a 21st is not sent', async () => {
    const t_ = rig();
    for (let i = 1; i <= 20; i += 1) await unansweredAsks.send({ member: 'me', kind: 'esim', intent: [`sku-${i}`] }, () => `old-${i}`, async () => Promise.reject(new TypeError('x')), () => true).catch(() => undefined);
    await t_.open(plan.sku);
    await t_.press();
    t_.read();
    await t_.press();
    expect([t_.sent.length, shown().includes(t('esim.full', 'en'))]).toEqual([0, true]);
  });
});

// T-1962 review: what the screen promised still holds when the answer lands before the press.
describe('an eSIM answer that lands between the line and the press (T-1962)', () => {
  const second: CatalogueItem = { sku: 'esim-il-20gb-30d', kind: 'esim', title: 'Israel 20 GB / 30 days', price: { minor: '4000', currency: 'USD' } };
  type How = 'ok' | 'lost' | 'hold' | 'hold-refunded' | 'hold-refused' | 'preparing';

  function rig() {
    let at = 0;
    let keys = 0;
    const orders = new Map<string, AddonOrder>();
    const sent: string[] = [];
    const script: How[] = [];
    const held: (() => void)[] = [];
    const club = {
      listCatalogue: async () => ({ items: [plan, second] }),
      getCapabilities: async () => ({ features: {}, entitlements: {} }),
      createAddonOrder: async ({ sku }: { sku: string }, key: string) => {
        sent.push(key);
        const how = script.shift() ?? 'ok';
        if (how.startsWith('hold')) await new Promise<void>((r) => held.push(r));
        if (how === 'hold-refused') throw new ApiError(422, { type: 'about:blank', title: 'INSUFFICIENT_FUNDS', status: 422, code: 'INSUFFICIENT_FUNDS' } as never);
        const state = how === 'hold-refunded' ? 'refunded' : how === 'preparing' ? 'fulfilling' : 'fulfilled';
        const n = orders.size + 1;
        const order = orders.get(key) ?? ({ id: `o${n}`, sku, state, ...(state === 'fulfilled' ? { fulfilment: { iccid: `89${n}`, installUrl: `LPA:1$a$${n}` } } : {}) } as AddonOrder);
        orders.set(key, order);
        if (how === 'lost') throw new TypeError('Network request failed');
        return order;
      },
    } as unknown as ClubApi;
    const router = memoryRouter('/club');
    const create = () => createEsimModel({ club, device: fakeDevice(), opener: recordingOpener(), router, now: () => new Date(at), newKey: () => `key-${++keys}` });
    const open = async (sku?: string) => {
      cleanup();
      router.replace('/club/esim');
      const model = create();
      render(
        <RouterProvider value={router}>
          <EsimPlansView model={model} />
        </RouterProvider>,
      );
      await act(async () => undefined);
      if (sku) await act(async () => void fireEvent.click(screen.getByTestId(`plan-${sku}`)));
      return model;
    };
    const press = () => act(async () => void fireEvent.click(screen.getByTestId('esim-buy')));
    return { another: create, router, open, press, orders, sent, script, release: (i = 0) => act(async () => held[i]!()), read: () => void (at += READ_MS) };
  }
  const shown = () => document.body.textContent ?? '';
  const heldIds = () => heldPurchases.get().orders.map((h) => h.order.id).sort();

  it.each([
    ['hold', 'esim.was.bought'],
    ['hold-refunded', 'esim.refunded'],
    ['hold-refused', 'esim.failed'],
  ] as const)('the first call answers (%s) after the line was shown: that press buys nothing and says what became of it', async (how, word) => {
    const r = rig();
    r.script.push(how);
    await r.open(plan.sku);
    await r.press();
    await r.open(plan.sku);
    expect(screen.getByTestId('esim-unanswered')).toBeTruthy();
    await r.release();
    await r.press();
    await r.press();
    expect(r.sent).toHaveLength(1);
    expect(shown()).toContain(t(word, 'en'));
    r.read();
    await r.press();
    expect(r.sent).toHaveLength(2);
  });

  it('a repeat of one plan drops no other order', async () => {
    const r = rig();
    r.script.push('lost');
    await r.open(plan.sku);
    await r.press();
    const b = await r.open(second.sku);
    await r.press();
    r.read();
    await r.press();
    act(() => b.shown());
    expect(heldIds()).toEqual(['o2']);
    await r.open(plan.sku);
    await r.press();
    expect(heldIds()).toEqual(['o1', 'o2']);
  });

  it('an order with no install details yet drops none that has them', async () => {
    const r = rig();
    const a = await r.open(plan.sku);
    await r.press();
    act(() => a.shown());
    r.script.push('preparing');
    await r.open(second.sku);
    await r.press();
    expect(heldIds()).toEqual(['o1', 'o2']);
  });

  it('the order whose steps the member opened is not dropped by the one on its way', async () => {
    const r = rig();
    const a = await r.open(plan.sku);
    await r.press();
    act(() => a.shown());
    r.script.push('hold');
    await r.open(second.sku);
    await r.press();
    const back = await r.open();
    act(() => back.openOrder('o1'));
    await r.release();
    expect(heldIds()).toEqual(['o1', 'o2']);
    expect(heldPurchases.get().open).toBe('o1');
  });

  it('a try answered in front of the member leaves no word of the one before it', async () => {
    const r = rig();
    r.script.push('hold', 'hold');
    await r.open(plan.sku);
    await r.press();
    const b = await r.open(plan.sku);
    await r.press();
    await r.release(0);
    await r.release(1);
    expect(b.lateWords()).toEqual([]);
  });

  it('a screen under a newer one is not in front of the member: its answer moves nobody and is told by the newer', async () => {
    const r = rig();
    r.script.push('hold');
    await r.open(plan.sku);
    await r.press();
    // A second screen is pushed over the first, which stays mounted.
    const newer = r.another();
    const leave = newer.attach();
    await r.release();
    expect(r.router.current()).toBe('/club/esim');
    expect(newer.lateWords()).toMatchObject([{ word: 'esim.was.bought' }]);
    leave();
    expect(newer.lateWords()).toEqual([]);
  });

  it('a repeat that answers in front of the member opens its own order, also when the first call had landed and a newer order is held', async () => {
    const r = rig();
    r.script.push('hold', 'ok', 'hold');
    await r.open(plan.sku);
    await r.press();
    await r.open(second.sku);
    await r.press();
    r.read();
    await r.press();
    await r.open(plan.sku);
    await r.press();
    await r.release(0);
    await r.release(1);
    const opened = [...r.orders.values()].find((o) => o.sku === plan.sku)!;
    expect(r.router.current()).toBe(`/club/esim/install?order=${opened.id}`);
    expect(r.sent).toHaveLength(3);
    const install = r.another();
    install.watch(opened.id);
    install.unwatch();
    expect(install.store.get().install?.lpa).toBe(opened.fulfilment!.installUrl);
    // "Installed" is about that order only.
    install.installed();
    expect(heldPurchases.get().orders.map((h) => h.sku)).toEqual([second.sku]);
  });

  it('an order the member has installed does not come back with a second answer', async () => {
    const r = rig();
    r.script.push('hold', 'ok');
    await r.open(plan.sku);
    await r.press();
    await r.open(plan.sku);
    await r.press();
    const install = r.another();
    install.watch([...r.orders.values()][0]!.id);
    install.unwatch();
    install.installed();
    await r.release(0);
    expect(heldIds()).toEqual([]);
    forgetEsimPurchase();
  });

  it('two tries of one key that both answer are one order', async () => {
    const r = rig();
    r.script.push('hold', 'hold');
    await r.open(plan.sku);
    await r.press();
    await r.open(plan.sku);
    await r.press();
    await r.release(0);
    await r.release(1);
    expect(heldIds()).toEqual(['o1']);
  });
});

describe('M25 the add-on tiles (T-1950, TST-UX-001)', () => {
  async function tiles(locale: Locale = 'en') {
    const club = { getCapabilities: async () => ({ features: { 'esim.airalo': true, 'insurance.coverGenius': true }, entitlements: {} }) } as unknown as ClubApi;
    render(
      <LocaleProvider value={locale}>
        <RouterProvider value={memoryRouter('/club')}>
          <ClubHubView model={createHubModel({ club, router: memoryRouter('/club') })} />
        </RouterProvider>
      </LocaleProvider>,
    );
    await act(async () => undefined);
    return [screen.getByTestId('addon-esim'), screen.getByTestId('addon-insurance')];
  }
  const basis = (els: HTMLElement[]) => els.map((el) => getComputedStyle(el).flexBasis);

  it('stand two to a row, mirrored in Hebrew', async () => {
    const got = await tiles('he');
    expect(basis(got)).toEqual(['47%', '47%']);
    expect(got.map((el) => getComputedStyle(el).direction)).toEqual(['rtl', 'rtl']);
  });

  it.each([
    ['on a narrow phone', 320, 1],
    ['with large text', 390, 2],
  ])('stand one to a row %s, so that no word is broken', async (_name, width, fontScale) => {
    phone.width = width;
    phone.fontScale = fontScale;
    expect(basis(await tiles())).toEqual(['100%', '100%']);
  });
});

describe('M27 the activation code box (T-1950)', () => {
  const payload = 'LPA:1$smdp.example.com$ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

  // T-2023: the quiet zone is now the drawn square's own light margin (QrCode.test.tsx), not padding of the box.
  it('at 320 wide and 200% text it stays inside its card, keeps the quiet zone, and the code under it wraps', () => {
    phone.width = 320;
    phone.fontScale = 2;
    render(<QrCode payload={payload} label="code" />);
    const box = getComputedStyle(screen.getByTestId('qr'));
    expect(box.maxWidth).toBe('100%');
    const square = screen.getByTestId('qr-image');
    const runs = Array.from(square.children).map((el) => getComputedStyle(el));
    const module = Math.min(...runs.map((r) => Number.parseFloat(r.height)));
    expect(Math.min(...runs.map((r) => Number.parseFloat(r.left)))).toBe(4 * module);
    expect(getComputedStyle(square).backgroundColor).toBe('rgb(255, 255, 255)');
    // Less the gutters and the card's sides.
    expect(Number.parseFloat(getComputedStyle(square).width)).toBeLessThanOrEqual(320 - 40 - 32);
    const text = getComputedStyle(screen.getByText(payload));
    expect(text.wordWrap || text.overflowWrap).toBe('break-word');
    expect(text.whiteSpace).not.toBe('nowrap');
  });
});

describe('the unit of a data allowance (T-1950)', () => {
  const entitlements = { 'esim.dataGb': { remaining: '5', limit: '5', unit: 'gb' }, 'concierge.calls': { remaining: '3', limit: '3', unit: 'calls' } };

  it('the club says GB, and leaves another unit as it is', async () => {
    const club = { getCapabilities: async () => ({ features: {}, entitlements }) } as unknown as ClubApi;
    render(
      <RouterProvider value={memoryRouter('/club')}>
        <ClubHubView model={createHubModel({ club, router: memoryRouter('/club') })} />
      </RouterProvider>,
    );
    await act(async () => undefined);
    expect(document.body.textContent).toContain(t('hub.entitlement.left', 'en', { n: 5, unit: 'GB' }));
    expect(document.body.textContent).toContain(t('hub.entitlement.left', 'en', { n: 3, unit: 'calls' }));
    expect(document.body.textContent).not.toContain('5 gb');
  });

  it('the plans say GB for the credit that is left', async () => {
    const club = { listCatalogue: async () => ({ items: [plan] }), getCapabilities: async () => ({ features: {}, entitlements }) } as unknown as ClubApi;
    const model = createEsimModel({ club, device: fakeDevice(), opener: recordingOpener(), router: memoryRouter('/club/esim'), now: () => new Date(0), newKey: () => 'key-1' });
    render(<EsimPlansView model={model} />);
    await waitFor(() => expect(document.body.textContent).toContain(t('esim.credit.left', 'en', { n: 5, unit: 'GB' })));
  });
});

describe('the Hebrew club names every unit in Hebrew (T-1972)', () => {
  it('calls are named in Hebrew', async () => {
    const club = { getCapabilities: async () => ({ features: {}, entitlements: { 'concierge.calls': { remaining: '3', limit: '3', unit: 'calls' } } }) } as unknown as ClubApi;
    render(
      <LocaleProvider value="he">
        <RouterProvider value={memoryRouter('/club')}>
          <ClubHubView model={createHubModel({ club, router: memoryRouter('/club') })} />
        </RouterProvider>
      </LocaleProvider>,
    );
    await act(async () => undefined);
    expect(document.body.textContent).toContain('שיחות');
    expect(document.body.textContent).not.toContain('calls');
  });
});

describe('what the plans and the checkout say of the credit (T-1972, T-1835, REQ-ESIM-002)', () => {
  const usd = (minor: string) => ({ minor, currency: 'USD' as const });
  async function plans(item: CatalogueItem, locale: Locale = 'en', remaining = '5') {
    const club = { listCatalogue: async () => ({ items: [item] }), getCapabilities: async () => ({ features: {}, entitlements: { 'esim.dataGb': { remaining, limit: '20', unit: 'gb' } } }) } as unknown as ClubApi;
    const model = createEsimModel({ club, device: fakeDevice(), opener: recordingOpener(), router: memoryRouter('/club/esim'), now: () => new Date(0), newKey: () => 'key-1' });
    render(
      <LocaleProvider value={locale}>
        <EsimPlansView model={model} />
      </LocaleProvider>,
    );
    await act(async () => undefined);
    return async () => act(async () => void fireEvent.click(screen.getByTestId(`plan-${item.sku}`)));
  }
  const text = () => document.body.textContent ?? '';
  const row = () => screen.getByTestId(`plan-${plan.sku}`);
  const partly: CatalogueItem = { ...plan, creditApplies: true, priceAfterCredit: usd('900') };
  const covered: CatalogueItem = { ...plan, creditApplies: true, priceAfterCredit: usd('0') };

  it.each([
    ['en', '$15.00', '$9.00'],
    ['he', '15.00\u00a0$', '9.00\u00a0$'],
  ] as const)('both prices render, the list price announced as the full price (%s)', async (locale, full, after) => {
    const open = await plans(partly, locale);
    expect(row().textContent).toContain(t('esim.row.fullPrice', locale, { price: full }));
    expect(row().textContent).toContain(after);
    const label = row().getAttribute('aria-label') ?? '';
    expect(label).toContain(t('esim.row.fullPrice', locale, { price: full }));
    expect(label).toContain(t('esim.row.after', locale, { price: after }));
    await open();
    // Each figure beside its own name.
    expect(text()).toContain(`${t('checkout.fullPrice', locale)}${full}`);
    expect(text()).toContain(`${t('checkout.total', locale)}${after}`);
    expect(screen.getByTestId('esim-buy').textContent).toBe(t('checkout.buy', locale));
  });

  it('a plan covered in part is not called covered or free', async () => {
    const open = await plans(partly);
    expect(text()).toContain(t('esim.credit.part', 'en'));
    expect(text()).not.toContain(t('esim.credit.badge', 'en'));
    expect(row().textContent).not.toContain(t('esim.row.free', 'en'));
    await open();
    expect(text()).toContain(t('esim.credit.part', 'en'));
    expect(screen.getByTestId('esim-buy').textContent).toBe(t('checkout.buy', 'en'));
  });

  it.each(['en', 'he'] as const)('a plan covered in whole is free, beside its full price (%s)', async (locale) => {
    const full = locale === 'he' ? '15.00\u00a0$' : '$15.00';
    const open = await plans(covered, locale);
    expect(text()).toContain(t('esim.credit.badge', locale));
    // The row ends in one short word: the button's phrase squeezes the plan's name with large text.
    expect(row().textContent).toContain(t('esim.row.free', locale));
    expect(row().textContent).not.toContain(t('checkout.buyFree', locale));
    expect(row().getAttribute('aria-label')).toContain(t('esim.row.fullPrice', locale, { price: full }));
    expect(row().getAttribute('aria-label')).toContain(t('esim.row.free', locale));
    await open();
    expect(text()).toContain(`${t('checkout.fullPrice', locale)}${full}`);
    expect(screen.getByTestId('esim-buy').textContent).toBe(t('checkout.buyFree', locale));
  });

  it('a Hebrew plan row keeps the data figure with its unit, apart from the days', async () => {
    await plans(plan, 'he', '0');
    // Without the isolate a right-to-left line draws the two figures together, before the unit.
    expect(text()).toContain('\u20685 GB\u2069 · 30');
  });

  it.each(['en', 'he'] as const)('a plan no credit touches shows one price, the list price (%s)', async (locale) => {
    const full = locale === 'he' ? '15.00\u00a0$' : '$15.00';
    const open = await plans(plan, locale);
    expect(row().textContent).toContain(full);
    expect(text()).not.toContain(t('esim.row.fullPrice', locale, { price: full }));
    expect(text()).not.toContain(t('esim.credit.badge', locale));
    expect(text()).not.toContain(t('esim.credit.part', locale));
    await open();
    expect(text()).toContain(`${t('checkout.price', locale)}${full}`);
    expect(text()).toContain(`${t('checkout.total', locale)}${full}`);
    expect(text()).not.toContain(t('checkout.fullPrice', locale));
    expect(screen.getByTestId('esim-buy').textContent).toBe(t('checkout.buy', locale));
  });
});

describe('the receipt of an eSIM order (T-1835, REQ-ESIM-002)', () => {
  const usd = (minor: string) => ({ minor, currency: 'USD' as const });
  const installUrl = 'https://esimsetup.apple.com/esim_qrcode_provisioning?carddata=LPA%3A1%24smdp.example%24ABC-123';
  function buying(shown: string, charged: string, credit: string) {
    let answer!: () => void;
    const answered = new Promise<void>((r) => (answer = r));
    const club = {
      listCatalogue: async () => ({ items: [{ ...plan, creditApplies: true, priceAfterCredit: usd(shown) }] }),
      getCapabilities: async () => ({ features: {}, entitlements: {} }),
      createAddonOrder: async () => {
        await answered;
        return { id: 'o1', sku: plan.sku, state: 'fulfilled', price: usd(charged), creditApplied: usd(credit), fulfilment: { iccid: '899', installUrl } } satisfies AddonOrder;
      },
      getAddonOrder: async () => detail('o1', 'fulfilled', { price: usd(charged), creditApplied: usd(credit), fulfilment: { iccid: '899', installUrl } }),
    } as unknown as ClubApi;
    const fresh = () => createEsimModel({ club, device: fakeDevice(), opener: recordingOpener(), router: memoryRouter('/club/esim'), now: () => new Date(0), newKey: () => 'key-1' });
    return { fresh, answer: () => act(async () => answer()) };
  }
  const on = (locale: Locale, node: ReactElement) =>
    render(
      <LocaleProvider value={locale}>
        <RouterProvider value={memoryRouter('/club/esim')}>{node}</RouterProvider>
      </LocaleProvider>,
    );
  const text = () => document.body.textContent ?? '';
  beforeEach(() => {
    forgetEsimPurchase();
    unansweredAsks.clear();
  });
  async function buy(fresh: () => ReturnType<typeof createEsimModel>) {
    const model = fresh();
    await model.loadPlans();
    model.select(plan.sku);
    void model.buy();
    return model;
  }

  it.each([
    ['en', '$15.00', '$0.00'],
    ['he', '15.00\u00a0$', '0.00\u00a0$'],
  ] as const)('shows what was charged and the credit applied, and says a charge that differs (%s)', async (locale, charged, credit) => {
    const { fresh, answer } = buying('0', '1500', '0');
    await buy(fresh);
    await answer();
    on(locale, <EsimInstallView model={fresh()} orderId="o1" />);
    expect(text()).toContain(`${t('esim.receipt.paid', locale)}${charged}`);
    expect(text()).toContain(`${t('esim.receipt.credit', locale)}${credit}`);
    expect(screen.getByTestId('esim-charge-changed').textContent).toContain(t('esim.receipt.changed', locale, { price: charged }));
  });

  it('a charge as shown is a receipt with nothing more said', async () => {
    const { fresh, answer } = buying('700', '700', '800');
    await buy(fresh);
    await answer();
    on('en', <EsimInstallView model={fresh()} orderId="o1" />);
    expect(text()).toContain(`${t('esim.receipt.paid', 'en')}$7.00`);
    expect(text()).toContain(`${t('esim.receipt.credit', 'en')}$8.00`);
    expect(screen.queryByTestId('esim-charge-changed')).toBeNull();
  });

  it.each([
    ['1500', true],
    ['0', false],
  ] as const)('answered after the plans closed, the next plans screen says a differing charge (charged %s)', async (charged, said) => {
    const { fresh, answer } = buying('0', charged, '0');
    const first = await buy(fresh);
    first.close();
    await answer();
    on('en', <EsimPlansView model={fresh()} />);
    await act(async () => undefined);
    expect(screen.getByTestId('esim-late')).toBeTruthy();
    expect(screen.queryByTestId('esim-charge-changed') !== null).toBe(said);
    if (said) expect(screen.getByTestId('esim-charge-changed').textContent).toContain(t('esim.receipt.changed', 'en', { price: '$15.00' }));
  });
});

describe('the Hebrew price lines keep a figure beside its sign (T-2023, T-1835)', () => {
  it.each(['esim.row.fullPrice', 'esim.row.after', 'esim.receipt.changed'] as const)('%s', (key) => {
    expect(t(key, 'he', { price: '15.00 $' })).toContain('\u206815.00 $\u2069');
  });
});

describe('the code under a drawn code wraps (T-2023)', () => {
  it('the box does not size its text to one unbroken line', () => {
    phone.width = 320;
    render(<QrCode payload="LPA:1$smdp.example.com$ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789" label="code" />);
    expect(getComputedStyle(screen.getByTestId('qr')).alignItems).not.toBe('center');
  });
});

describe('the install screen follows the order (T-1836, REQ-ESIM-001)', () => {
  const code = 'LPA:1$smdp.example$READ-BACK';
  const ready = { fulfilment: { iccid: '899', lpa: code, installUrl: 'https://esimsetup.apple.com/esim_qrcode_provisioning?carddata=LPA%3A1' } };
  const usd = (minor: string) => ({ minor, currency: 'USD' as const });
  const amount = (locale: Locale) => format(fromWire(usd('2100')), intlLocale(locale));
  const text = () => document.body.textContent ?? '';
  const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
  const back = ['install.notBought.returning', 'install.notBought.returned'] as const;

  beforeEach(() => void vi.useFakeTimers({ now: new Date('2026-12-08T09:00:00Z') }));
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  async function open(first: AddonOrderDetail | Error, locale: Locale = 'en', orderId: string | undefined = 'o1') {
    const answer = { now: first };
    let reads = 0;
    const club = {
      getAddonOrder: async () => {
        reads += 1;
        if (answer.now instanceof Error) throw answer.now;
        return answer.now;
      },
    } as unknown as ClubApi;
    const router = memoryRouter('/club/esim/install');
    const model = createEsimModel({ club, device: fakeDevice(), opener: recordingOpener(), router, now: () => new Date(), newKey: () => 'key-1' });
    const view = render(
      <LocaleProvider value={locale}>
        <RouterProvider value={router}>
          <EsimInstallView model={model} orderId={orderId} />
        </RouterProvider>
      </LocaleProvider>,
    );
    await pass(0);
    return { answer, reads: () => reads, router, view };
  }
  const noCode = (locale: Locale) => {
    for (const id of ['install-lpa', 'install-copy', 'install-one-tap', 'install-done']) expect(screen.queryByTestId(id), id).toBeNull();
    expect(text()).not.toContain(t('install.qr.title', locale));
    expect(text()).not.toContain('LPA:');
  };

  describe.each(['en', 'he'] as const)('in %s', (locale) => {
    it.each(['created', 'charged', 'fulfilling'] as const)('%s: preparing, with no code and no QR, then longer than usual after 2 minutes', async (state) => {
      await open(detail('o1', state, ready), locale);
      expect(text()).toContain(t('install.preparing', locale));
      expect(screen.getByTestId('skeleton')).toBeTruthy();
      noCode(locale);
      expect(text()).not.toContain(t('install.slow', locale));
      await pass(120_000);
      expect(text()).toContain(t('install.slow', locale));
      expect(screen.getByTestId('flow-done')).toBeTruthy();
    });

    it('fulfilled: one tap, the QR and the activation code', async () => {
      await open(detail('o1', 'fulfilled', ready), locale);
      expect(screen.getByTestId('install-lpa').textContent).toBe(code);
      expect(screen.getByTestId('install-one-tap')).toBeTruthy();
      expect(text()).toContain(t('install.qr.title', locale));
      expect(text()).not.toContain(t('install.preparing', locale));
    });

    it.each([
      ['failed', 'install.notBought.returning'],
      ['refunded', 'install.notBought.returned'],
    ] as const)('%s after a charge: says it could not be bought and where the amount is', async (state, word) => {
      await open(detail('o1', state, { ...ready, charged: usd('2100') }), locale);
      expect(text()).toContain(t('install.notBought.title', locale));
      expect(text()).toContain(t(word, locale, { price: amount(locale) }));
      noCode(locale);
      expect(screen.queryByTestId('skeleton')).toBeNull();
      expect(screen.getByTestId('flow-done')).toBeTruthy();
    });

    it.each([
      ['failed', {}],
      ['refunded', {}],
      ['refunded', { charged: usd('0') }],
    ] as const)('%s with nothing taken %o: no word of money coming back', async (state, over) => {
      await open(detail('o1', state, over), locale);
      expect(text()).toContain(t('install.notBought.title', locale));
      expect(text()).toContain(t('install.notBought.nothing', locale));
      for (const word of back) expect(text()).not.toContain(t(word, locale, { price: format(fromWire(plan.price), intlLocale(locale)) }));
      expect(screen.queryByTestId('esim-receipt')).toBeNull();
      noCode(locale);
    });

    it.each(['unknown', 'missing'] as const)('an %s id says so and offers the plans', async (which) => {
      const it = await open(Object.assign(new Error('nf'), { code: 'NOT_FOUND', status: 404 }), locale, which === 'missing' ? undefined : 'o9');
      expect(text()).toContain(t('install.none.title', locale));
      expect(text()).toContain(t('install.none.body', locale));
      expect(screen.queryByTestId('skeleton')).toBeNull();
      expect(screen.getByTestId('install-none-help')).toBeTruthy();
      await act(async () => void fireEvent.click(screen.getByTestId('install-none-plans')));
      expect(it.router.history).toEqual(['/club', '/club/esim']);
    });

    it('a failed read keeps what was read and offers a retry', async () => {
      const it = await open(detail('o1', 'fulfilling'), locale);
      it.answer.now = new TypeError('Network request failed');
      await pass(3_000);
      expect(text()).toContain(t('install.preparing', locale));
      expect(screen.getByTestId('install-read-failed').textContent).toContain(t('install.read.failed', locale));
      it.answer.now = detail('o1', 'fulfilled', ready);
      await act(async () => void fireEvent.click(screen.getByRole('button', { name: t('common.retry', locale) })));
      expect(screen.getByTestId('install-lpa').textContent).toBe(code);
      expect(screen.queryByTestId('install-read-failed')).toBeNull();
    });
  });

  it('reads only while the app is in front, and stops when the screen closes', async () => {
    const it = await open(detail('o1', 'fulfilling'));
    const appIs = (state: string) => act(async () => void ((phone.app = state), phone.appListeners.forEach((l) => l(state))));
    await appIs('background');
    await pass(60_000);
    expect(it.reads()).toBe(1);
    await appIs('active');
    await pass(0);
    expect(it.reads()).toBe(2);
    it.view.unmount();
    await pass(60_000);
    expect(it.reads()).toBe(2);
    expect(phone.appListeners).toEqual([]);
  });

  it('a screen opened while the app is away reads on its return', async () => {
    phone.app = 'background';
    const it = await open(detail('o1', 'fulfilling'));
    expect(it.reads()).toBe(0);
    await act(async () => void phone.appListeners.forEach((l) => l('active')));
    expect(it.reads()).toBe(1);
  });

  it('the screen takes the order id from the route', async () => {
    const asked: string[] = [];
    const api = { club: { getAddonOrder: async (id: string) => (asked.push(id), detail(id, 'fulfilled', ready)) } } as unknown as Api;
    render(
      <ApiProvider value={api}>
        <SessionProvider value={memorySession('device-1')}>
          <DeviceProvider value={fakeDevice()}>
            <OpenerProvider value={recordingOpener()}>
              <RouterProvider value={memoryRouter('/club/esim/install?order=o7')}>
                <ParamsProvider value={{ order: 'o7' }}>
                  <EsimInstallScreen />
                </ParamsProvider>
              </RouterProvider>
            </OpenerProvider>
          </DeviceProvider>
        </SessionProvider>
      </ApiProvider>,
    );
    await pass(0);
    expect(asked).toEqual(['o7']);
    expect(screen.getByTestId('install-lpa').textContent).toBe(code);
  });
});

describe('My eSIMs from the plans, and usage by order (T-1837, REQ-ESIM-001, REQ-ESIM-003)', () => {
  const on = (locale: Locale, router: ReturnType<typeof memoryRouter>, node: ReactElement) =>
    render(
      <LocaleProvider value={locale}>
        <RouterProvider value={router}>{node}</RouterProvider>
      </LocaleProvider>,
    );
  const text = () => document.body.textContent ?? '';
  const tap = (id: string) => act(async () => void fireEvent.click(screen.getByTestId(id)));

  async function plans(locale: Locale, items: object[]) {
    const club = { listCatalogue: async () => ({ items: [plan] }), getCapabilities: async () => ({ features: {}, entitlements: {} }), listAddonOrders: async () => ({ items }) } as unknown as ClubApi;
    const router = memoryRouter('/club/esim');
    const model = createEsimModel({ club, device: fakeDevice(), opener: recordingOpener(), router, now: () => new Date(0), newKey: () => 'key-1' });
    on(locale, router, <EsimPlansView model={model} />);
    await act(async () => undefined);
    return router;
  }

  it.each(['en', 'he'] as const)('the plans link to My eSIMs once the member has an order (%s)', async (locale) => {
    await plans(locale, []);
    expect(screen.queryByTestId('esim-mine')).toBeNull();
    cleanup();
    const router = await plans(locale, [{ kind: 'esim', state: 'fulfilled' }]);
    expect(screen.getByTestId('esim-mine').textContent).toContain(t('esim.mine.title', locale));
    await tap('esim-mine');
    expect(router.current()).toBe('/club/esim/mine');
  });

  const polled = { usedMb: 100, totalMb: 1024, leftPct: 90, expiresAt: '2026-12-28T09:00:00Z', polledAt: '2026-12-08T08:00:00Z' };
  async function usageScreen(locale: Locale, over: object, state = 'fulfilled') {
    const club = { getAddonOrder: async (id: string) => detail(id, state, over) } as unknown as ClubApi;
    const router = memoryRouter('/club/esim/usage?order=o1');
    const model = createEsimModel({ club, device: fakeDevice(), opener: recordingOpener(), router, now: () => new Date('2026-12-08T09:00:00Z'), newKey: () => 'key-1' });
    on(locale, router, <EsimUsageView model={model} orderId="o1" />);
    await act(async () => undefined);
    return router;
  }

  it.each(['en', 'he'] as const)('the usage screen shows the meter, when it was read, the install steps and Buy another plan (%s)', async (locale) => {
    const router = await usageScreen(locale, { usage: polled });
    expect(screen.getByTestId('usage-meter')).toBeTruthy();
    const when = new Date(polled.polledAt).toLocaleString(intlLocale(locale), { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    expect(text()).toContain(t('usage.lastRead', locale, { when }));
    expect(text()).not.toContain(t('usage.pending', locale));
    expect(screen.getByTestId('usage-buy-another').textContent).toBe(t('usage.buyAnother', locale));
    await tap('usage-install');
    expect(router.current()).toBe('/club/esim/install?order=o1');
    await tap('usage-buy-another');
    expect(router.current()).toBe('/club/esim');
  });

  it.each(['en', 'he'] as const)('an order not polled yet says that usage appears within the hour (%s)', async (locale) => {
    await usageScreen(locale, {});
    expect(text()).toContain(t('usage.pending', locale));
    expect(screen.queryByTestId('usage-meter')).toBeNull();
    expect(screen.queryByTestId('skeleton')).toBeNull();
    expect(screen.getByTestId('usage-install')).toBeTruthy();
    expect(screen.getByTestId('usage-buy-another')).toBeTruthy();
  });

  it.each([
    ['fulfilling', 'install.preparing'],
    ['refunded', 'install.notBought.title'],
    ['failed', 'install.notBought.title'],
  ] as const)('an order that is %s says so and promises no usage', async (state, word) => {
    await usageScreen('en', { usage: polled }, state);
    expect(text()).toContain(t(word, 'en'));
    expect(text()).not.toContain(t('usage.pending', 'en'));
    expect(screen.queryByTestId('usage-meter')).toBeNull();
  });

  it('no usage.* string in either language offers a top-up', () => {
    const TOP_UP = /top(ped|ping)?[ -]?up|טענ|טעינ|טעון|טעני/i;
    const keys = (Object.keys(COPY.en) as CopyKey[]).filter((k) => k.startsWith('usage.'));
    expect(keys.length).toBeGreaterThan(10);
    for (const locale of ['en', 'he'] as const) for (const key of keys) expect(COPY[locale][key], `${locale}:${key}`).not.toMatch(TOP_UP);
    // The scan sees the words it is there for.
    for (const offer of ['Top up to stay connected.', 'טענו כדי להישאר מחוברים.', 'טעינה']) expect(offer).toMatch(TOP_UP);
  });

  it.each([
    ['en', /new eSIM/],
    ['he', /eSIM חדש/],
  ] as const)('the offer to buy says that a new plan is a new eSIM (%s)', (locale, said) => {
    for (const key of ['usage.low.body', 'usage.expiring.body', 'usage.expired.body'] as const) expect(COPY[locale][key], key).toMatch(said);
  });
});

describe('TST-ESIM-002 the plan screen says what is known of an order (T-2208, REQ-ESIM-001, REQ-ESIM-002)', () => {
  const usd = (minor: string) => ({ minor, currency: 'USD' as const });
  type Answer = 'lost' | { state: AddonOrder['state']; price: string };
  function rig(locale: Locale, ...answers: Answer[]) {
    let at = 0;
    let keys = 0;
    let listed = '1500';
    const sent: string[] = [];
    const club = {
      listCatalogue: async () => ({ items: [{ ...plan, price: usd(listed) }] }),
      getCapabilities: async () => ({ features: {}, entitlements: {} }),
      createAddonOrder: async (_: { sku: string }, key: string) => {
        sent.push(key);
        const a = answers.shift()!;
        if (a === 'lost') throw new TypeError('Network request failed');
        return { id: 'o1', sku: plan.sku, state: a.state, price: usd(a.price), creditApplied: usd('0'), ...(a.state === 'fulfilled' ? { fulfilment: { iccid: '899', installUrl: 'LPA:1$a$b' } } : {}) };
      },
    } as unknown as ClubApi;
    const router = memoryRouter('/club/esim');
    const open = async () => {
      cleanup();
      router.replace('/club/esim');
      const model = createEsimModel({ club, device: fakeDevice(), opener: recordingOpener(), router, now: () => new Date(at), newKey: () => `key-${++keys}` });
      render(
        <LocaleProvider value={locale}>
          <RouterProvider value={router}>
            <EsimPlansView model={model} />
          </RouterProvider>
        </LocaleProvider>,
      );
      await act(async () => undefined);
      await act(async () => void fireEvent.click(screen.getByTestId(`plan-${plan.sku}`)));
    };
    const press = () => act(async () => void fireEvent.click(screen.getByTestId('esim-buy')));
    return { open, press, router, sent, read: () => void (at += READ_MS), reprice: (minor: string) => void (listed = minor) };
  }
  const text = () => document.body.textContent ?? '';
  const sum = (locale: Locale) => format(fromWire(usd('2000')), intlLocale(locale));

  it.each(['en', 'he'] as const)('nothing charged: the plan stays, says so, and a next press sends the same key (%s)', async (locale) => {
    const r = rig(locale, { state: 'created', price: '1500' }, { state: 'created', price: '1500' });
    await r.open();
    await r.press();
    await r.press();
    expect(r.sent).toEqual(['key-1', 'key-1']);
    expect(r.router.current()).toBe('/club/esim');
    expect(screen.getByTestId('screen-esim-checkout')).toBeTruthy();
    expect(text()).toContain(t('esim.notConfirmed', locale));
    expect(text()).not.toContain(t('esim.late.bought', locale));
    expect(screen.queryByTestId('esim-price-now')).toBeNull();
  });

  it('the words say the order is not confirmed and nothing was charged', () => {
    expect(COPY.en['esim.notConfirmed']).toMatch(/not confirmed.*Nothing was charged/);
    expect(COPY.he['esim.notConfirmed']).toMatch(/[א-ת]/);
  });

  it.each(['en', 'he'] as const)('a charge at another price is said on the plan, before the install screen (%s)', async (locale) => {
    const r = rig(locale, { state: 'fulfilled', price: '2000' }, { state: 'fulfilled', price: '2000' });
    await r.open();
    await r.press();
    expect(r.router.current()).toBe('/club/esim');
    expect(screen.getByTestId('esim-charge-changed').textContent).toBe(t('esim.receipt.changed', locale, { price: sum(locale) }));
    r.read();
    await r.press();
    expect([r.sent, r.router.current()]).toEqual([['key-1', 'key-1'], '/club/esim/install?order=o1']);
  });

  it.each(['en', 'he'] as const)('on a second press too, against the price first seen (%s)', async (locale) => {
    const r = rig(locale, 'lost', { state: 'fulfilled', price: '2000' });
    await r.open();
    await r.press();
    r.reprice('2000');
    await r.open();
    await r.press();
    expect(r.router.current()).toBe('/club/esim');
    expect(screen.getByTestId('esim-charge-changed').textContent).toBe(t('esim.receipt.changed', locale, { price: sum(locale) }));
  });

  it.each(['en', 'he'] as const)('an order not charged yet at another price says it (%s)', async (locale) => {
    const r = rig(locale, { state: 'created', price: '2000' });
    await r.open();
    await r.press();
    expect(screen.getByTestId('esim-price-now').textContent).toBe(t('esim.price.changed', locale, { price: sum(locale) }));
    expect(text()).toContain(t('esim.notConfirmed', locale));
  });

  it.each([
    ['failed', async () => Promise.reject(new Error('down')), true],
    ['empty', async () => ({ items: [] }), false],
    ['full', async () => ({ items: [{ kind: 'esim', state: 'fulfilled' }] }), true],
  ] as const)('the link to My eSIMs after a read that is %s', async (_name, listAddonOrders, linked) => {
    const club = { listCatalogue: async () => ({ items: [plan] }), getCapabilities: async () => ({ features: {}, entitlements: {} }), listAddonOrders } as unknown as ClubApi;
    const router = memoryRouter('/club/esim');
    const model = createEsimModel({ club, device: fakeDevice(), opener: recordingOpener(), router, now: () => new Date(0), newKey: () => 'key-1' });
    render(
      <RouterProvider value={router}>
        <EsimPlansView model={model} />
      </RouterProvider>,
    );
    await act(async () => undefined);
    expect(screen.queryByTestId('esim-mine') !== null).toBe(linked);
  });
});

describe('TST-ESIM-002 a price that rose is shown on the checkout (T-2226, REQ-ESIM-002, REQ-MKT-001)', () => {
  const usd = (minor: string) => ({ minor, currency: 'USD' as const });
  function rig(locale: Locale, afterCredit: string | undefined, refused: object) {
    let at = 0;
    let listed = '1500';
    const sent: bigint[] = [];
    const club = {
      listCatalogue: async () => ({ items: [{ ...plan, price: usd(listed), ...(afterCredit !== undefined ? { creditApplies: true, priceAfterCredit: usd(afterCredit) } : {}) }] }),
      getCapabilities: async () => ({ features: {}, entitlements: {} }),
      createAddonOrder: async ({ expectedPrice }: { expectedPrice: { minor: bigint } }) => {
        sent.push(expectedPrice.minor);
        if (sent.length === 1) {
          listed = '2000';
          throw new ApiError(409, { type: 'about:blank', title: 'QUOTE_EXPIRED', status: 409, code: 'QUOTE_EXPIRED', ...refused });
        }
        return { id: 'o1', sku: plan.sku, state: 'fulfilled', price: usd('2000'), creditApplied: usd('0'), fulfilment: { iccid: '899', installUrl: 'LPA:1$a$b' } };
      },
    } as unknown as ClubApi;
    const router = memoryRouter('/club/esim');
    const open = async () => {
      const model = createEsimModel({ club, device: fakeDevice(), opener: recordingOpener(), router, now: () => new Date(at), newKey: () => 'key-1' });
      render(
        <LocaleProvider value={locale}>
          <RouterProvider value={router}>
            <EsimPlansView model={model} />
          </RouterProvider>
        </LocaleProvider>,
      );
      await act(async () => undefined);
      await act(async () => void fireEvent.click(screen.getByTestId(`plan-${plan.sku}`)));
    };
    const press = () => act(async () => void fireEvent.click(screen.getByTestId('esim-buy')));
    return { open, press, router, sent, read: () => void (at += READ_MS) };
  }
  const text = () => document.body.textContent ?? '';
  const sum = (locale: Locale, minor: string) => format(fromWire(usd(minor)), intlLocale(locale));
  const totalLine = (locale: Locale, minor: string) => `${t('checkout.total', locale)}${sum(locale, minor)}`;
  beforeEach(() => {
    forgetEsimPurchase();
    unansweredAsks.clear();
  });

  it.each(['en', 'he'] as const)('the total is the price now, with the words, and the plan stays (%s)', async (locale) => {
    const r = rig(locale, undefined, { price: '2000', currency: 'USD' });
    await r.open();
    expect(text()).toContain(totalLine(locale, '1500'));
    await r.press();
    expect(screen.getByTestId('screen-esim-checkout')).toBeTruthy();
    expect(text()).toContain(t('esim.price.refused', locale));
    expect(text()).toContain(totalLine(locale, '2000'));
    expect(text()).toContain(`${t('checkout.price', locale)}${sum(locale, '2000')}`);
    expect(text()).not.toContain(sum(locale, '1500'));
    expect(r.router.current()).toBe('/club/esim');
    r.read();
    await r.press();
    expect([r.sent, r.router.current()]).toEqual([[1500n, 2000n], '/club/esim/install?order=o1']);
  });

  it.each(['en', 'he'] as const)('a plan the credit covered says it now covers part (%s)', async (locale) => {
    const r = rig(locale, '0', { price: '500', currency: 'USD' });
    await r.open();
    expect(text()).toContain(t('esim.credit.badge', locale));
    await r.press();
    expect(text()).toContain(totalLine(locale, '500'));
    expect(text()).toContain(t('esim.credit.part', locale));
    expect(text()).not.toContain(t('esim.credit.badge', locale));
    expect(screen.getByTestId('esim-buy').textContent).toBe(t('checkout.buy', locale));
  });

  it.each(['en', 'he'] as const)('a credit that covers nothing now has no line (%s)', async (locale) => {
    const r = rig(locale, '500', { price: '1500', currency: 'USD' });
    await r.open();
    expect(text()).toContain(t('esim.credit.part', locale));
    await r.press();
    expect(text()).toContain(totalLine(locale, '1500'));
    expect(text()).not.toContain(t('esim.credit.part', locale));
    expect(text()).not.toContain(t('esim.credit.badge', locale));
    expect(text()).not.toContain(t('checkout.fullPrice', locale));
  });

  it.each(['en', 'he'] as const)('without a price that can be read the plans show again with the general words (%s)', async (locale) => {
    const r = rig(locale, undefined, {});
    await r.open();
    await r.press();
    expect(screen.queryByTestId('esim-buy')).toBeNull();
    expect(screen.getByTestId('screen-esim-plans')).toBeTruthy();
    expect(text()).toContain(t('common.error.generic', locale));
    expect(screen.getByTestId(`plan-${plan.sku}`).textContent).toContain(sum(locale, '2000'));
  });

  it('the words say the price changed and nothing was charged', () => {
    expect(COPY.en['esim.price.refused']).toMatch(/price changed.*Nothing was charged/);
    expect(COPY.he['esim.price.refused']).toMatch(/המחיר השתנה.*לא ירד כסף/);
  });
});
