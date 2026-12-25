import { describe, expect, it } from 'vitest';
import type { Capabilities, ClubApi } from '../../src/api.ts';
import { COPY } from '../../src/i18n.ts';
import { memoryRouter } from '../../src/navigation.ts';
import { createHubModel, hubView } from './hub.model.ts';

const clubWith = (caps: Capabilities): ClubApi => ({
  listCatalogue: async () => ({ items: [] }),
  createAddonOrder: async () => {
    throw new Error('unused');
  },
  listAddonOrders: async () => ({ items: [] }),
  getAddonOrder: async () => {
    throw new Error('unused');
  },
  getCapabilities: async () => caps,
});

const caps: Capabilities = { features: { 'esim.airalo': true, 'insurance.coverGenius': false }, entitlements: { 'esim.dataGb': { remaining: '3', unit: 'GB', resetsAt: '2026-12-01T00:00:00Z' } } };

describe('M25 hub (T-0713, T-1268)', () => {
  it('lists only the add-ons whose flag is on, and opens them', async () => {
    const router = memoryRouter('/club');
    const m = createHubModel({ club: clubWith(caps), router });
    await m.load();
    expect(m.store.get().entitlements).toEqual([{ key: 'esim.dataGb', copyKey: 'hub.entitlement.esim.dataGb', remaining: 3, unit: 'GB', resetsAt: '2026-12-01T00:00:00Z' }]);
    expect(m.store.get().addons.map((a) => [a.kind, a.on])).toEqual([['esim', true]]);
    m.open('esim');
    expect(router.current()).toBe('/club/esim');
  });

  it('shows no add-on and no badge when none is on (the screen renders an EmptyState)', async () => {
    const m = createHubModel({ club: clubWith({ features: {}, entitlements: {} }), router: memoryRouter('/club') });
    await m.load();
    expect(m.store.get().status).toBe('ready');
    expect(m.store.get().addons).toEqual([]);
    expect(hubView({ features: {}, entitlements: {} })).toEqual({ entitlements: [], addons: [] });
  });

  it('does not navigate for an off kind, as from a stale deep link', async () => {
    const router = memoryRouter('/club');
    const m = createHubModel({ club: clubWith(caps), router });
    await m.load();
    m.open('insurance');
    m.open('concierge');
    expect(router.current()).toBe('/club');
  });

  it('carries a copy key per known entitlement and drops an unknown key rather than print it', () => {
    const v = hubView({
      features: {},
      entitlements: { 'esim.dataGb': { remaining: '1', unit: 'GB' }, 'concierge.calls': { remaining: '2', unit: 'calls' }, 'mystery.key': { remaining: '9', unit: 'x' } },
    });
    expect(v.entitlements.map((e) => [e.key, e.copyKey])).toEqual([
      ['esim.dataGb', 'hub.entitlement.esim.dataGb'],
      ['concierge.calls', 'hub.entitlement.concierge.calls'],
    ]);
    for (const e of v.entitlements) {
      expect(COPY.en[e.copyKey]).toBeTruthy();
      expect(COPY.he[e.copyKey]).toBeTruthy();
    }
  });

  it('the history link shows only when there is an order', async () => {
    const router = memoryRouter('/club');
    let items: unknown[] = [];
    let down = false;
    const club = {
      ...clubWith({ features: {}, entitlements: {} }),
      listAddonOrders: async () => {
        if (down) throw new Error('down');
        return { items };
      },
    } as ClubApi;
    const m = createHubModel({ club, router });
    await m.load();
    expect(m.store.get().hasOrders).toBe(false);
    m.openOrders();
    expect(router.current()).toBe('/club');
    items = [{ id: 'o1' }];
    await m.load();
    expect(m.store.get().hasOrders).toBe(true);
    // A read that fails says nothing about the orders: what was known stays, and the hub loads.
    down = true;
    await m.load();
    expect(m.store.get()).toMatchObject({ status: 'ready', hasOrders: true });
    m.openOrders();
    expect(router.current()).toBe('/club/orders');
  });

  it('only the newest read of the orders decides the link', async () => {
    for (const [older, newer] of [
      [[{ id: 'o1' }], []],
      [[], [{ id: 'o1' }]],
    ]) {
      const answers: ((page: never) => void)[] = [];
      const club = { ...clubWith({ features: {}, entitlements: {} }), listAddonOrders: () => new Promise((resolve) => answers.push(resolve)) } as ClubApi;
      const m = createHubModel({ club, router: memoryRouter('/club') });
      const first = m.load();
      const second = m.load();
      answers[1]!({ items: newer! } as never);
      await second;
      answers[0]!({ items: older! } as never);
      await first;
      expect(m.store.get().hasOrders).toBe(newer!.length > 0);
    }
  });

  it('the hub shows without waiting for the orders', async () => {
    const club = { ...clubWith(caps), listAddonOrders: () => new Promise<never>(() => undefined) } as ClubApi;
    const m = createHubModel({ club, router: memoryRouter('/club') });
    void m.load();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(m.store.get()).toMatchObject({ status: 'ready', hasOrders: false });
  });
});
