// @vitest-environment jsdom
// T-1274 (REQ-ESIM-001): the eSIM plans empty state offers Try again, as the error state does. Pressing it reloads the catalogue.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type * as ReactNative from 'react-native';
import type { CatalogueItem, ClubApi, EsimUsageApi } from '../../src/api.ts';
import { fakeDevice } from '../../src/device.ts';
import { recordingOpener } from '../../src/linking.ts';
import { memoryRouter, RouterProvider } from '../../src/navigation.ts';
import { FlowEndContext, type FlowEnd } from '../../src/flow-end.ts';
import { createStore } from '../../src/model.ts';
import { LocaleProvider, t, type Locale } from '../../src/i18n.ts';
import { EsimInstallView } from './esim/install.tsx';
import { createEsimModel, forgetEsimPurchase } from './esim.model.ts';
import { EsimPlansView } from './esim.tsx';

// The phone's own back, which react-native-web does not have. The platform is the web's until a test says otherwise.
const phone = vi.hoisted(() => ({ os: 'web', listeners: [] as (() => boolean | null | undefined)[] }));
vi.mock('react-native', async (orig) => {
  const real = await orig<typeof ReactNative>();
  return {
    ...real,
    useColorScheme: () => 'light',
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

afterEach(() => {
  cleanup();
  phone.os = 'web';
  phone.listeners.length = 0;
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
  const esim: EsimUsageApi = { getUsage: async (iccid) => ({ iccid, usedMb: 0, totalMb: 1, expiresAt: '2026-12-31T00:00:00Z' }) };
  const model = createEsimModel({ club, esim, device: fakeDevice(), opener: recordingOpener(), router: memoryRouter('/club/esim'), now: () => new Date('2026-12-08T09:00:00Z'), newKey: () => 'key-1' });
  render(<EsimPlansView model={model} />);
  return { calls: () => calls };
}

beforeEach(() => forgetEsimPurchase());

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
    } as unknown as ClubApi;
    const router = memoryRouter('/club');
    router.push('/club/esim');
    const model = createEsimModel({ club, esim: {} as EsimUsageApi, device: fakeDevice(), opener: recordingOpener(), router, now: () => new Date(0), newKey: () => 'key-1' });
    await model.loadPlans();
    model.select(plan.sku);
    await model.buy();
    const end = createStore<FlowEnd | undefined>(undefined);
    render(
      <LocaleProvider value={locale}>
        <RouterProvider value={router}>
          <FlowEndContext.Provider value={end}>
            <EsimInstallView model={model} />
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
    expect(it.router.history).toEqual(['/club', '/club/esim/usage?iccid=899']);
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
    const create = () => createEsimModel({ club, esim: {} as EsimUsageApi, device: fakeDevice(), opener: recordingOpener(), router, now: () => new Date(0), newKey: () => 'key-1' });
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
    expect(it.router.current()).toBe('/club/esim/install');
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
      await act(async () => void fireEvent.click(screen.getByRole('button', { name: t('esim.late.install', locale) })));
      expect(it.router.current()).toBe('/club/esim/install');
      expect(it.create().store.get().install?.lpa).toBe('LPA:1$a$b');
      cleanup();
      forgetEsimPurchase();
    }
  });

  it.each(['failed', 'lost'] as const)('a late answer that is %s says the purchase is not confirmed', async (state) => {
    for (const [, first] of orders) {
      const it = await buying();
      it.view.unmount();
      if (first) await it.answer(state);
      await it.open();
      if (!first) await it.answer(state);
      expect(shown()).toContain(t('esim.late.unconfirmed', 'en'));
      expect(shown()).not.toContain(t('esim.late.bought', 'en'));
      expect(it.router.current()).toBe('/club/esim');
      cleanup();
      forgetEsimPurchase();
    }
  });

  it('an order still being prepared says it went through, with no install steps yet', async () => {
    const it = await buying();
    it.view.unmount();
    await it.answer('fulfilling');
    await it.open();
    expect(shown()).toContain(t('esim.late.bought', 'en'));
    expect(screen.queryByRole('button', { name: t('esim.late.install', 'en') })).toBeNull();
  });

  it('a new purchase, Installed or a sign-out drops what was kept', async () => {
    for (const drop of ['buy', 'installed', 'signOut'] as const) {
      const it = await buying();
      it.view.unmount();
      await it.answer('fulfilled');
      const model = it.create();
      if (drop === 'signOut') forgetEsimPurchase();
      if (drop === 'installed') model.installed();
      if (drop === 'buy') {
        await model.loadPlans();
        model.select(plan.sku);
        void model.buy();
      }
      expect(it.create().store.get().order).toBeUndefined();
      cleanup();
    }
  });

  it('an answer after a sign-out is not kept', async () => {
    const it = await buying();
    it.view.unmount();
    forgetEsimPurchase();
    await it.answer('fulfilled');
    await it.open();
    expect(shown()).not.toContain(t('esim.late.bought', 'en'));
  });
});
