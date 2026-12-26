// TST-ESIM-001 (REQ-ESIM-001): buy, one-tap install (iOS 17.4+ universal link; Android link or QR) and usage.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ERROR_CODES, type Money } from '@zuz/domain';
import { ApiError, type ApiProblem } from '@zuz/sdk';
import type { AddonOrder, AddonOrderDetail, CatalogueItem, ClubApi } from '../../src/api.ts';
import { fakeDevice, supportsOneTapInstall } from '../../src/device.ts';
import { recordingOpener } from '../../src/linking.ts';
import { t } from '../../src/i18n.ts';
import { memoryRouter, RouterProvider } from '../../src/navigation.ts';
import { createConsentGate } from '../../src/consent.ts';
import { createRefusals, type Refusals } from '../../src/refusals.ts';
import { unansweredAsks } from '../../src/unanswered-asks.ts';
import { createUnansweredAsks, READ_MS } from '../../src/unanswered-asks.ts';
import { createEsimModel, forgetEsimPurchase, lpaFromInstallUrl, usageView, heldPurchases } from './esim.model.ts';
import { EsimPlansView } from './esim.tsx';

const INSTALL = 'https://esimsetup.apple.com/esim_qrcode_provisioning?carddata=LPA%3A1%24smdp.example%24ABC-123';

const items: CatalogueItem[] = [
  { sku: 'esim-il-5gb-30d', kind: 'esim', title: 'Israel 5 GB / 30 days', price: { minor: '1500', currency: 'USD' }, creditApplies: true, priceAfterCredit: { minor: '0', currency: 'USD' } },
  { sku: 'esim-il-20gb-30d', kind: 'esim', title: 'Israel 20 GB / 30 days', price: { minor: '3900', currency: 'USD' } },
  { sku: 'ins-travel', kind: 'insurance', title: 'Travel cover', price: { minor: '2500', currency: 'USD' } },
];

function fakeClub(opts: { empty?: boolean; fail?: boolean; fulfil?: 'now' | 'later' } = {}) {
  const orders = new Map<string, AddonOrder>();
  const club: ClubApi = {
    async listCatalogue() {
      if (opts.fail) throw Object.assign(new Error('down'), { code: 'PROVIDER_UNAVAILABLE', status: 503 });
      return { items: opts.empty ? [] : items };
    },
    async createAddonOrder({ sku }, key) {
      const existing = orders.get(key);
      if (existing) return existing;
      const item = items.find((i) => i.sku === sku);
      if (!item) throw Object.assign(new Error('nf'), { code: 'NOT_FOUND', status: 404 });
      const price = item.priceAfterCredit ?? item.price;
      const order: AddonOrder = {
        id: `ord-${orders.size + 1}`,
        sku,
        price,
        creditApplied: { minor: (BigInt(item.price.minor) - BigInt(price.minor)).toString(), currency: price.currency },
        state: opts.fulfil === 'later' ? 'fulfilling' : 'fulfilled',
        ...(opts.fulfil === 'later' ? {} : { fulfilment: { iccid: '8997200000012345678', installUrl: INSTALL } }),
      };
      orders.set(key, order);
      return order;
    },
    async getCapabilities() {
      return { features: { 'esim.airalo': true }, entitlements: { 'esim.dataGb': { remaining: '5', limit: '5', unit: 'gb', resetsAt: '2026-12-01T00:00:00Z' } } };
    },
    async listAddonOrders() {
      return { items: [] };
    },
    async getAddonOrder(id) {
      const made = [...orders.values()].find((o) => o.id === id);
      if (!made) throw Object.assign(new Error('nf'), { code: 'NOT_FOUND', status: 404 });
      return { ...made, kind: 'esim', title: items.find((i) => i.sku === made.sku)!.title, createdAt: '2026-11-01T09:00:00Z', updatedAt: '2026-11-01T09:00:00Z' };
    },
  };
  return { club, orders };
}

const now = () => new Date('2026-11-01T09:00:00Z');
beforeEach(() => unansweredAsks.clear());

function setup(clubOpts: Parameters<typeof fakeClub>[0] = {}, device = fakeDevice()) {
  const { club, orders } = fakeClub(clubOpts);
  const opener = recordingOpener();
  const router = memoryRouter('/club/esim');
  let n = 0;
  const model = createEsimModel({ club, device, opener, router, now, newKey: () => `key-${++n}` });
  const create = () => createEsimModel({ club, device, opener, router, now, newKey: () => `key-${++n}` });
  return { model, create, orders, opener, router, device };
}

describe('M26 plans', () => {
  it('lists only eSIM plans, with the monthly credit applied to the covered plan', async () => {
    const { model } = setup();
    await model.loadPlans();
    const s = model.store.get();
    expect(s.plans.map((p) => p.sku)).toEqual(['esim-il-5gb-30d', 'esim-il-20gb-30d']);
    expect(s.plans[0]).toMatchObject({ dataGb: 5, days: 30, priceAfterCredit: { minor: 0n, currency: 'USD' } });
    expect(s.credit).toEqual({ remaining: 5, unit: 'GB' });
    expect(s.status).toBe('ready');
  });

  it('a phone without eSIM support is warned, and still lists the plans to buy for another device (T-0731)', async () => {
    const { model } = setup({}, fakeDevice({ esimCapable: false }));
    await model.loadPlans();
    expect(model.store.get()).toMatchObject({ status: 'ready', notCapable: true });
    expect(model.store.get().plans.map((p) => p.sku)).toEqual(['esim-il-5gb-30d', 'esim-il-20gb-30d']);
    const capable = setup();
    await capable.model.loadPlans();
    expect(capable.model.store.get().notCapable).toBe(false);
  });

  it('empty and outage states are distinct', async () => {
    const empty = setup({ empty: true });
    await empty.model.loadPlans();
    expect(empty.model.store.get().status).toBe('empty');
    const down = setup({ fail: true });
    await down.model.loadPlans();
    expect(down.model.store.get()).toMatchObject({ status: 'error', error: 'common.error.unavailable' });
  });
});

describe('M27 buy and install (TST-ESIM-001)', () => {
  it('buys with one idempotency key per checkout and lands on install with the one-tap link', async () => {
    const { model, orders, router } = setup();
    await model.loadPlans();
    model.select('esim-il-5gb-30d');
    expect(model.store.get().checkout).toMatchObject({ total: { minor: 0n, currency: 'USD' }, creditApplied: true });
    await model.buy();
    await model.buy(); // double tap
    expect([...orders.keys()]).toEqual(['key-1']);
    expect(model.store.get().order).toMatchObject({ state: 'fulfilled', iccid: '8997200000012345678', installUrl: INSTALL });
    expect(router.current()).toBe('/club/esim/install?order=ord-1');
  });

  it('one-tap install opens the OS eSIM sheet on iOS 17.4+ and Android; older iOS gets the QR + code fallback', async () => {
    const { model, opener } = setup();
    await model.loadPlans();
    model.select('esim-il-5gb-30d');
    await model.buy();
    expect(model.store.get().install).toMatchObject({ oneTap: true, lpa: 'LPA:1$smdp.example$ABC-123', steps: 'install.steps.ios' });
    await model.installOneTap();
    expect(opener.opened).toEqual([INSTALL]);
    expect(supportsOneTapInstall({ platform: 'ios', osVersion: '17.3', esimCapable: true })).toBe(false);
    expect(supportsOneTapInstall({ platform: 'ios', osVersion: '18.0', esimCapable: true })).toBe(true);
    expect(supportsOneTapInstall({ platform: 'android', osVersion: '14', esimCapable: true })).toBe(true);
    const old = setup({}, fakeDevice({ osVersion: '17.3' }));
    await old.model.loadPlans();
    old.model.select('esim-il-20gb-30d');
    await old.model.buy();
    expect(old.model.store.get().install).toMatchObject({ oneTap: false, lpa: 'LPA:1$smdp.example$ABC-123' });
    await old.model.copyActivationCode();
    expect(old.device.copied).toEqual(['LPA:1$smdp.example$ABC-123']);
    expect(lpaFromInstallUrl('https://example.com/no-lpa')).toBeUndefined();
  });

  it('a plan still being provisioned shows the preparing state, and install help routes to the help hub', async () => {
    const { model, router } = setup({ fulfil: 'later' });
    await model.loadPlans();
    model.select('esim-il-5gb-30d');
    await model.buy();
    expect(model.store.get()).toMatchObject({ order: { state: 'fulfilling' }, install: undefined });
    model.installFailed();
    expect(router.current()).toBe('/help');
  });
});

describe('M28 usage', () => {
  const polled = { usedMb: 4200, totalMb: 5120, leftPct: 17, expiresAt: '2026-11-05T09:00:00Z', polledAt: '2026-11-01T08:00:00Z' };
  /** A club whose one-order read answers a fulfilled eSIM, with `over` on it. */
  function reading(over: Partial<AddonOrderDetail> = {}) {
    const asked: string[] = [];
    const club = {
      getAddonOrder: async (id: string): Promise<AddonOrderDetail> => {
        asked.push(id);
        return { id, sku: 'esim-il-5gb-30d', kind: 'esim', title: 'Israel 5 GB / 30 days', state: 'fulfilled', price: { minor: '1500', currency: 'USD' }, creditApplied: { minor: '0', currency: 'USD' }, createdAt: '2026-11-01T07:00:00Z', updatedAt: '2026-11-01T08:00:00Z', usage: polled, ...over };
      },
    } as unknown as ClubApi;
    const router = memoryRouter('/club/esim/usage');
    const model = createEsimModel({ club, device: fakeDevice(), opener: recordingOpener(), router, now, newKey: () => 'key-1' });
    return { model, router, asked };
  }

  it('shows a data meter, days left, and low-data / expiring / expired states', () => {
    expect(usageView(polled, now())).toMatchObject({ remainingGb: 0.9, totalGb: 5, pctLeft: 18, daysLeft: 4, low: true, expiring: false, expired: false });
    expect(usageView({ usedMb: 100, totalMb: 1024, expiresAt: '2026-11-03T08:00:00Z' }, now())).toMatchObject({ daysLeft: 2, expiring: true, low: false });
    expect(usageView({ usedMb: 1024, totalMb: 1024, expiresAt: '2026-12-01T00:00:00Z' }, now())).toMatchObject({ pctLeft: 0, expired: true });
    expect(usageView({ usedMb: 0, totalMb: 1024, expiresAt: '2026-10-31T00:00:00Z' }, now())).toMatchObject({ daysLeft: 0, expired: true });
  });

  it('usage is read by order id', async () => {
    const { model, asked } = reading();
    await model.loadUsage('ord-7');
    expect(asked).toEqual(['ord-7']);
    expect(model.store.get()).toMatchObject({ status: 'ready', usageOrder: { id: 'ord-7', state: 'fulfilled' }, usage: { remainingGb: 0.9, daysLeft: 4, polledAt: '2026-11-01T08:00:00Z' } });
  });

  it('an order not polled yet says so', async () => {
    const { model } = reading({ usage: undefined as never });
    await model.loadUsage('ord-7');
    expect(model.store.get()).toMatchObject({ status: 'ready', usageOrder: { id: 'ord-7', state: 'fulfilled' }, usage: undefined, error: undefined });
  });

  it('only a fulfilled order has a meter', async () => {
    for (const state of ['created', 'charged', 'fulfilling', 'failed', 'refunded'] as const) {
      const { model } = reading({ state });
      await model.loadUsage('ord-7');
      expect(model.store.get(), state).toMatchObject({ status: 'ready', usageOrder: { state }, usage: undefined });
    }
  });

  it('an address with no eSIM order behind it says the order was not found', async () => {
    const none = reading();
    for (const id of ['', '..', 'a/b']) {
      await none.model.loadUsage(id);
      expect(none.model.store.get(), id).toMatchObject({ status: 'error', error: 'install.none.title', usage: undefined });
    }
    expect(none.asked).toEqual([]);
    const other = reading({ kind: 'insurance' });
    await other.model.loadUsage('ord-7');
    expect(other.model.store.get()).toMatchObject({ status: 'error', error: 'install.none.title', usage: undefined, usageOrder: undefined });
    const missing = createEsimModel({ club: { getAddonOrder: async () => Promise.reject(Object.assign(new Error('nf'), { code: 'NOT_FOUND', status: 404 })) } as unknown as ClubApi, device: fakeDevice(), opener: recordingOpener(), router: memoryRouter('/club'), now, newKey: () => 'key-1' });
    await missing.loadUsage('ord-9');
    expect(missing.store.get()).toMatchObject({ status: 'error', error: 'install.none.title' });
  });

  it('buy another opens the plans with no eSIM id in the route', async () => {
    const { model, router } = reading();
    await model.loadUsage('ord-7');
    model.buyAnother();
    expect(router.current()).toBe('/club/esim');
  });

  it('from usage the install details open again for that order', async () => {
    const { model, router } = reading();
    await model.loadUsage('ord-7');
    model.openOrder('ord-7');
    expect(router.current()).toBe('/club/esim/install?order=ord-7');
  });
});

describe('the plans know whether the member has an eSIM (T-1837)', () => {
  const found = async (page: () => Promise<{ items: object[]; nextCursor?: string }>) => {
    const model = createEsimModel({ club: { listAddonOrders: page } as unknown as ClubApi, device: fakeDevice(), opener: recordingOpener(), router: memoryRouter('/club/esim'), now, newKey: () => 'key-1' });
    await model.findMine();
    return model.store.get().hasEsims === true;
  };
  const items = (...states: AddonOrder['state'][]) => async () => ({ items: states.map((state) => ({ kind: 'esim', state })) });

  it('a ready one or one on its way counts; failed, refunded and none do not', async () => {
    for (const state of ['created', 'charged', 'fulfilling', 'fulfilled'] as const) expect(await found(items(state)), state).toBe(true);
    expect(await found(items('failed', 'refunded'))).toBe(false);
    expect(await found(items())).toBe(false);
    // A further page may hold one.
    expect(await found(async () => ({ items: [], nextCursor: 'b' }))).toBe(true);
  });

  it('a read that fails leaves the plans as they are', async () => {
    expect(await found(async () => Promise.reject(new Error('down')))).toBe(false);
  });
});

describe('TST-ESIM-001 Installed leaves the purchase behind (T-1958)', () => {
  const bought = async (fulfil: 'now' | 'later') => {
    const s = setup({ fulfil });
    await s.model.loadPlans();
    s.model.select('esim-il-5gb-30d');
    await s.model.buy();
    return s;
  };

  it('ready: the usage screen of that order with the club behind it', async () => {
    const { model, router, orders } = await bought('now');
    model.installed();
    expect(router.history).toEqual(['/club', '/club/esim/usage?order=ord-1']);
    router.back();
    expect(router.history).toEqual(['/club']);
    expect(orders.size).toBe(1);
  });

  it('still on its way: the club, with nothing behind', async () => {
    const { model, router } = await bought('later');
    model.installed();
    expect(router.history).toEqual(['/club']);
  });
});

/** A small seeded generator, so a failing sequence can be run again by its number. */
const seeded = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const settled = () => new Promise<void>((r) => setTimeout(r, 0));

describe('T-1962 any order of presses, answers and leavings', () => {
  it('a press never buys what the screen promised to finish, and what was answered off the screen is told once', async () => {
    const counts = { bought: 0, held: 0, told: 0, words: 0, opened: 0 };
    for (let seed = 1; seed <= 300; seed += 1) {
      const random = seeded(seed);
      const pick = <T>(list: readonly T[]) => list[Math.floor(random() * list.length)]!;
      forgetEsimPurchase();
      const asks = createUnansweredAsks();
      let at = 0;
      let keys = 0;
      const orders = new Map<string, AddonOrder>();
      const sent = new Set<string>();
      const installed = new Set<string>();
      type Call = { key: string; sku: string; from: number; answer: (how: 'ok' | 'refunded' | 'lost' | 'refused') => void };
      const calls: Call[] = [];
      let screens = 0;
      /** Keys answered where no screen showed it, with the screen that then did. */
      const owed = new Map<string, number | undefined>();
      let current: { id: number; model: ReturnType<typeof createEsimModel>; leave: () => void } | undefined;
      let promised = new Set<string>();
      const trail: string[] = [];
      const why = () => `seed ${seed}: ${trail.join(', ')}`;
      const render = () => {
        if (!current) return;
        const { model, id } = current;
        promised = new Set(items.map((i) => i.sku).filter((sku) => asks.keyOf({ member: 'local', kind: 'esim', intent: [sku] }) !== undefined));
        for (const w of model.lateWords()) {
          if (!owed.has(w.id)) continue;
          expect(owed.get(w.id) ?? id, why()).toBe(id);
          owed.set(w.id, id);
        }
      };
      const open = async () => {
        const id = ++screens;
        const club = {
          listCatalogue: async () => ({ items }),
          getCapabilities: async () => ({ features: {}, entitlements: {} }),
          createAddonOrder: ({ sku }: { sku: string }, key: string) =>
            new Promise<AddonOrder>((resolve, reject) => {
              sent.add(key);
              calls.push({
                key,
                sku,
                from: id,
                answer: (how) => {
                  const made = orders.get(key);
                  if (how === 'refused' && !made) return reject(new ApiError(422, { type: 'about:blank', title: 'INSUFFICIENT_FUNDS', status: 422, code: 'INSUFFICIENT_FUNDS' } as never));
                  const order = made ?? ({ id: `o${orders.size + 1}`, sku, state: how === 'refunded' ? 'refunded' : 'fulfilled', ...(how === 'refunded' ? {} : { fulfilment: { iccid: '899', installUrl: INSTALL } }) } as AddonOrder);
                  if (how !== 'lost' || random() < 0.5) orders.set(key, order);
                  if (how === 'lost') return reject(new TypeError('Network request failed'));
                  resolve(order);
                },
              });
            }),
        } as unknown as ClubApi;
        const model = createEsimModel({ club, device: fakeDevice(), opener: recordingOpener(), router: memoryRouter('/club/esim'), now: () => new Date(at), newKey: () => `key-${++keys}`, asks });
        current = { id, model, leave: model.attach() };
        await model.loadPlans();
        render();
      };
      await open();
      let raced = false;
      for (let step = 0; step < 40; step += 1) {
        // An answer that lands between what a screen has said and the press is the race this is about: go for it often.
        const action = raced && random() < 0.7 ? 'press' : pick(['press', 'press', 'press', 'answer', 'answer', 'select', 'leave', 'return', 'wait', 'render', 'signOut'] as const);
        if (action === 'wait') at += pick([READ_MS, 30_000]);
        if (action === 'render') render();
        if (action === 'return' && !current) await open();
        if (action === 'leave' && current) {
          current.leave();
          current = undefined;
        }
        if (action === 'signOut' && random() < 0.2) {
          forgetEsimPurchase();
          asks.clear();
          owed.clear();
          installed.clear();
          promised.clear();
          current?.leave();
          current = undefined;
          calls.length = 0;
        }
        if (action === 'select' && current && !current.model.store.get().busy) {
          current.model.select(pick(items.slice(0, 2)).sku);
          render();
        }
        if (action === 'press') raced = false;
        if (action === 'press' && current?.model.store.get().checkout && !current.model.store.get().busy) {
          const sku = current.model.store.get().checkout!.plan.sku;
          const before = sent.size;
          const promise = promised.has(sku);
          const owes = asks.words('local', 'esim').find((w) => w.intent[0] === sku);
          void current.model.buy().catch(() => undefined);
          await settled();
          if (promise || owes) expect(sent.size, why()).toBe(before);
          if (promise || owes) counts.held += 1;
          if (owes) counts.told += 1;
          if (owes && owed.has(owes.key)) owed.set(owes.key, current.id);
          trail.push(`press ${sku}`);
          render();
          continue;
        }
        if (action === 'answer' && calls.length) {
          const [call] = calls.splice(Math.floor(random() * calls.length), 1);
          const how = pick(['ok', 'ok', 'refunded', 'lost', 'refused'] as const);
          if (call!.from !== current?.id && random() < 0.4) {
            // Another screen stands at the checkout of the same plan and has said its line when the answer lands.
            if (!current) await open();
            if (!current!.model.store.get().busy) {
              current!.model.select(call!.sku);
              render();
            }
          }
          const open_ = () => [...asks.store.get().items].some((x) => x.key === call!.key);
          const wasOpen = open_();
          call!.answer(how);
          await settled();
          trail.push(`answer ${how} ${call!.key} from ${call!.from}`);
          if (wasOpen && !open_() && current?.id !== call!.from) {
            owed.set(call!.key, undefined);
            raced = true;
            counts.words += 1;
          }
          // The screen's own answer is in front of the member, and the install screen it opens shows that order.
          if (current?.id === call!.from) {
            render();
            const made = orders.get(call!.key);
            if (how !== 'lost' && made?.state === 'fulfilled') {
              counts.opened += 1;
              installed.delete(made.id);
              const install = createEsimModel({ club: {} as ClubApi, device: fakeDevice(), opener: recordingOpener(), router: memoryRouter('/club/esim/install'), now: () => new Date(at), newKey: () => 'k', asks });
              install.watch(made.id);
              expect(install.store.get().order?.id, why()).toBe(made.id);
              if (random() < 0.3) {
                install.installed();
                installed.add(made.id);
              }
              install.unwatch();
            }
          }
          expect(heldPurchases.get().orders.filter((h) => installed.has(h.order.id)), why()).toEqual([]);
          continue;
        }
        trail.push(action);
      }
      // Whatever is still owed is shown by the next screen, and by no screen after it.
      current?.leave();
      current = undefined;
      await open();
      current!.leave();
      expect([...owed].filter(([, by]) => by === undefined), why()).toEqual([]);
      expect(asks.words('local', 'esim'), why()).toEqual([]);
      counts.bought += orders.size;
    }
    expect(Math.min(...Object.values(counts))).toBeGreaterThan(20);
  }, 20_000);
});

describe('TST-ESIM-001 the meter is of the order asked for (T-1972)', () => {
  const answered = (id: string) => ({ id, kind: 'esim', state: 'fulfilled', usage: { usedMb: 100, totalMb: 1024, leftPct: 90, expiresAt: '2026-11-20T00:00:00Z', polledAt: '2026-11-01T08:00:00Z' } }) as AddonOrderDetail;
  function held() {
    const reads: { ok(): void; fail(): void }[] = [];
    const club = { getAddonOrder: (id: string) => new Promise((resolve, reject) => void reads.push({ ok: () => resolve(answered(id)), fail: () => reject(new Error('down')) })) } as unknown as ClubApi;
    const model = createEsimModel({ club, device: fakeDevice(), opener: recordingOpener(), router: memoryRouter('/club'), now, newKey: () => 'key-1' });
    return { reads, model };
  }

  it('while another order is read, and after that read failed, no meter of the earlier one is held', async () => {
    const { reads, model } = held();
    const first = model.loadUsage('o1');
    reads[0]!.ok();
    await first;
    const second = model.loadUsage('o2');
    expect(model.store.get()).toMatchObject({ status: 'loading', usage: undefined, usageOrder: undefined });
    reads[1]!.fail();
    await second;
    expect(model.store.get()).toMatchObject({ status: 'error', usage: undefined, usageOrder: undefined });
  });

  it('a second read of the same order keeps its meter', async () => {
    const { reads, model } = held();
    const first = model.loadUsage('o1');
    reads[0]!.ok();
    await first;
    const again = model.loadUsage('o1');
    expect(model.store.get().usageOrder?.id).toBe('o1');
    reads[1]!.fail();
    await again;
    expect(model.store.get()).toMatchObject({ usageOrder: { id: 'o1' }, usage: { totalGb: 1 } });
  });
});

describe('TST-ESIM-001 the price after credit is the server\'s (T-1835, REQ-ESIM-002)', () => {
  const usd = (minor: string) => ({ minor, currency: 'USD' as const });
  type Order = { state?: AddonOrder['state']; price: string; credit: string };
  function shop(item: Partial<CatalogueItem>, opts: { entitlements?: Record<string, { remaining: string; unit: string }>; order?: Order } = {}) {
    const plan: CatalogueItem = { sku: 'p', kind: 'esim', title: 'Israel 5 GB / 30 days', price: usd('1500'), ...item };
    const club = {
      listCatalogue: async () => ({ items: [plan] }),
      getCapabilities: async () => ({ features: {}, entitlements: opts.entitlements ?? { 'esim.dataGb': { remaining: '5', unit: 'gb' } } }),
      createAddonOrder: async () => ({ id: 'o1', sku: 'p', state: opts.order?.state ?? 'fulfilled', price: usd(opts.order!.price), creditApplied: usd(opts.order!.credit), fulfilment: { iccid: '899', installUrl: INSTALL } }),
      getAddonOrder: () => new Promise(() => undefined),
    } as unknown as ClubApi;
    const fresh = () => createEsimModel({ club, device: fakeDevice(), opener: recordingOpener(), router: memoryRouter('/club/esim'), now, newKey: () => 'key-1' });
    return { model: fresh(), fresh };
  }
  async function checkout(item: Partial<CatalogueItem>) {
    const { model } = shop(item);
    await model.loadPlans();
    model.select('p');
    return model.store.get();
  }
  beforeEach(() => forgetEsimPurchase());

  it('the row and the checkout show the server\'s price', async () => {
    // Not the share of 5 GB of 5: the figure is the answer's own, whatever the title and the credit left would give.
    const s = await checkout({ creditApplies: true, priceAfterCredit: usd('701') });
    expect(s.plans[0]).toMatchObject({ price: { minor: 1500n }, priceAfterCredit: { minor: 701n, currency: 'USD' } });
    expect(s.checkout).toMatchObject({ plan: { price: { minor: 1500n } }, total: { minor: 701n, currency: 'USD' }, creditApplied: true });
  });

  it('a partial credit is not shown as free', async () => {
    // The credit left as the screen read it would cover all 5 GB; the catalogue's answer is that part is still to pay.
    const s = await checkout({ price: usd('1500'), creditApplies: true, priceAfterCredit: usd('600') });
    expect(s.checkout).toMatchObject({ total: { minor: 600n }, creditApplied: true });
  });

  it('the credit line reads esim.dataGb', async () => {
    const { model } = shop({}, { entitlements: { 'concierge.calls': { remaining: '2', unit: 'calls' }, 'esim.dataGb': { remaining: '3', unit: 'gb' } } });
    await model.loadPlans();
    expect(model.store.get().credit).toEqual({ remaining: 3, unit: 'GB' });
  });

  it.each([undefined, true])('an item without the field shows its list price (creditApplies: %s)', async (creditApplies) => {
    const s = await checkout(creditApplies === undefined ? {} : { creditApplies });
    expect(s.plans[0]!.priceAfterCredit).toBeUndefined();
    expect(s.checkout).toMatchObject({ total: { minor: 1500n }, creditApplied: false });
  });

  it.each([
    ['more', '1500', '0', '0', true],
    ['less', '0', '1500', '700', true],
    ['the same', '700', '800', '700', false],
  ] as const)('a charge that differs from the shown price is stated: charged %s', async (_name, price, credit, shown, changed) => {
    const { model, fresh } = shop({ creditApplies: true, priceAfterCredit: usd(shown) }, { order: { price, credit } });
    await model.loadPlans();
    model.select('p');
    await model.buy();
    const receipt = { charged: { minor: BigInt(price), currency: 'USD' }, credit: { minor: BigInt(credit), currency: 'USD' }, changed };
    expect(model.store.get().order?.receipt).toEqual(receipt);
    // The install screen has its own model: it shows the same receipt for that order.
    const install = fresh();
    install.watch('o1');
    expect(install.store.get().order?.receipt).toEqual(receipt);
    install.unwatch();
  });

  it('with no credit field the list price is the price shown', async () => {
    const { model } = shop({}, { order: { price: '1500', credit: '0' } });
    await model.loadPlans();
    model.select('p');
    await model.buy();
    expect(model.store.get().order?.receipt).toMatchObject({ changed: false });
  });

  it('an order that is not charged yet has no receipt', async () => {
    const { model } = shop({}, { order: { state: 'created', price: '1500', credit: '0' } });
    await model.loadPlans();
    model.select('p');
    await model.buy();
    expect(model.store.get().order).toBeUndefined();
    expect(model.store.get().error).toBe('esim.notConfirmed');
  });
});

describe('consent and recovery hold (T-1755, REQ-AUTH-003)', () => {
  const UNTIL = '2026-11-02T09:00:00Z';
  const gatedBy = (code: 'CONSENT_REQUIRED' | 'RECOVERY_HOLD') => new ApiError(ERROR_CODES[code], { type: 'about:blank', title: code, status: ERROR_CODES[code], code, ...(code === 'RECOVERY_HOLD' ? { restrictedUntil: UNTIL } : {}) } as ApiProblem);
  const until = new Date(UNTIL).toLocaleString('en-US', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  const consentAt = (back: string) => `/(auth)/consent?returnTo=${encodeURIComponent(back)}`;
  function helper() {
    const gate = createConsentGate();
    const router = memoryRouter('/here');
    return { gate, router, refusals: createRefusals({ gate, router, locale: 'en' }) };
  }
  beforeEach(() => forgetEsimPurchase());

  /** A checkout for one plan; the first order call is refused with `code`. */
  async function checkout(code: 'CONSENT_REQUIRED' | 'RECOVERY_HOLD', refusals: Refusals | undefined, onOrder: () => void = () => {}) {
    const { club, orders } = fakeClub();
    const sent: string[] = [];
    let n = 0;
    const router = memoryRouter('/club/esim');
    const api: ClubApi = {
      ...club,
      createAddonOrder: async (input, key) => {
        sent.push(key);
        onOrder();
        if (sent.length === 1) throw gatedBy(code);
        return club.createAddonOrder(input, key);
      },
    };
    const model = createEsimModel({ club: api, device: fakeDevice(), opener: recordingOpener(), router, now, newKey: () => `key-${++n}`, asks: createUnansweredAsks(), ...(refusals ? { refusals } : {}) });
    await model.loadPlans();
    model.select('esim-il-20gb-30d');
    const kept = () => {
      const s = model.store.get();
      return [s.checkout, s.plans, s.busy, s.order];
    };
    return { model, router, orders, sent, kept: () => [...kept(), model.openLine()] };
  }

  it('a consent owed goes to the consent screen once and keeps the checkout; pressed again after, one order is made', async () => {
    const h = helper();
    const w = await checkout('CONSENT_REQUIRED', h.refusals);
    const before = w.kept();
    await w.model.buy();
    expect(w.kept()).toEqual(before);
    expect([w.model.store.get().error, w.sent.length]).toEqual([undefined, 1]);
    expect(h.gate.get()).toEqual({ pending: true, returnTo: '/club/esim' });
    expect(h.router.history).toEqual([consentAt('/club/esim')]);
    h.gate.set({ pending: false });
    await w.model.buy();
    expect([w.sent, w.orders.size]).toEqual([['key-1', 'key-1'], 1]);
  });

  it('a recovery hold reads as the hold sentence, on the screen too, and keeps the checkout', async () => {
    const h = helper();
    const w = await checkout('RECOVERY_HOLD', h.refusals);
    const before = w.kept();
    await w.model.buy();
    expect(w.kept()).toEqual(before);
    expect(w.model.store.get()).toMatchObject({ error: 'common.recoveryHold', errorVars: { until } });
    expect([w.sent.length, h.gate.get().pending, h.router.history]).toEqual([1, false, ['/here']]);
    const html = renderToStaticMarkup(createElement(RouterProvider, { value: w.router }, createElement(EsimPlansView, { model: w.model })));
    expect(html).toContain(t('common.recoveryHold', 'en', { until }));
  });

  it('an answer that arrives after the screen closed moves nobody', async () => {
    const h = helper();
    let leave = () => {};
    const w = await checkout('CONSENT_REQUIRED', h.refusals, () => leave());
    leave = () => w.model.close();
    await w.model.buy();
    expect([h.gate.get(), h.router.history]).toEqual([{ pending: false }, ['/here']]);
  });

  it.each(['CONSENT_REQUIRED', 'RECOVERY_HOLD'] as const)('without the helper %s is answered in the screen\'s own words', async (code) => {
    const w = await checkout(code, undefined);
    await w.model.buy();
    expect(w.model.store.get()).toMatchObject({ busy: false, error: 'common.error.generic' });
  });
});

describe('TST-ESIM-001 the install screen follows the order (T-1836, REQ-ESIM-001)', () => {
  const usd = (minor: string) => ({ minor, currency: 'USD' as const });
  const LPA = 'LPA:1$smdp.example$FROM-THE-READ';
  const read = (state: AddonOrder['state'], over: Partial<AddonOrderDetail> = {}): AddonOrderDetail => ({
    id: 'ord-1',
    sku: 'esim-il-5gb-30d',
    kind: 'esim',
    title: 'Israel 5 GB / 30 days',
    state,
    price: usd('2500'),
    creditApplied: usd('0'),
    createdAt: '2026-11-01T09:00:00Z',
    updatedAt: '2026-11-01T09:00:00Z',
    ...(state === 'fulfilled' ? { fulfilment: { iccid: '8997200000012345678', lpa: LPA, installUrl: INSTALL } } : {}),
    ...over,
  });
  const noAnswer = () => new TypeError('Network request failed');
  const unknownId = () => Object.assign(new Error('Order not found'), { code: 'NOT_FOUND', status: 404 });

  /** A club whose one-order read answers whatever `now` gives, and the time of each read. */
  function rig(state: AddonOrder['state'] = 'fulfilling') {
    const answer: { now: () => AddonOrderDetail | Promise<AddonOrderDetail> } = { now: () => read(state) };
    const reads: { id: string; at: number }[] = [];
    const start = Date.now();
    const club = {
      getAddonOrder: async (id: string) => {
        reads.push({ id, at: Date.now() - start });
        return answer.now();
      },
    } as unknown as ClubApi;
    const router = memoryRouter('/club/esim/install?order=ord-1');
    const create = () => createEsimModel({ club, device: fakeDevice(), opener: recordingOpener(), router, now: () => new Date(), newKey: () => 'key-1' });
    return { answer, reads, router, create, model: create() };
  }
  const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

  beforeEach(() => {
    vi.useFakeTimers({ now: new Date('2026-11-01T09:00:00Z') });
    forgetEsimPurchase();
  });
  afterEach(() => void vi.useRealTimers());

  it('buying opens the install screen with the order id', async () => {
    const { model, router } = setup({ fulfil: 'later' });
    await model.loadPlans();
    model.select('esim-il-5gb-30d');
    await model.buy();
    expect(router.current()).toBe('/club/esim/install?order=ord-1');
    router.push('/club/esim');
    model.openOrder('ord-1');
    expect(router.current()).toBe('/club/esim/install?order=ord-1');
    expect(router.history.join(' ')).not.toMatch(/LPA/i);
  });

  it('a reload with the id reads the same order', async () => {
    const r = rig('fulfilled');
    for (const visit of [r.model, r.create()]) {
      visit.watch('ord-1');
      expect(visit.store.get()).toMatchObject({ lookup: 'loading', order: undefined, install: undefined });
      await pass(0);
      expect(visit.store.get()).toMatchObject({ lookup: 'ready', order: { id: 'ord-1', state: 'fulfilled', iccid: '8997200000012345678', plan: 'Israel 5 GB / 30 days' } });
      // The code is the read's own, not one worked out of the link.
      expect(visit.store.get().install).toMatchObject({ lpa: LPA, installUrl: INSTALL, oneTap: true });
      visit.unwatch();
    }
    expect(r.reads.map((x) => x.id)).toEqual(['ord-1', 'ord-1']);
    expect(r.router.history.join(' ')).not.toMatch(/LPA/i);
  });

  it.each(['created', 'charged', 'fulfilling'] as const)('an order that is %s is read every 3 seconds, with no install step', async (state) => {
    const r = rig(state);
    r.model.watch('ord-1');
    await pass(9_000);
    expect(r.reads.map((x) => x.at)).toEqual([0, 3_000, 6_000, 9_000]);
    expect(r.model.store.get()).toMatchObject({ order: { state }, install: undefined, slow: false });
    r.model.unwatch();
  });

  it('the poll stops at fulfilled, at refunded and when the screen closes', async () => {
    for (const end of ['fulfilled', 'refunded', 'failed'] as const) {
      const r = rig();
      r.model.watch('ord-1');
      await pass(3_000);
      r.answer.now = () => read(end);
      await pass(60_000);
      expect(r.reads, end).toHaveLength(3);
      // Coming back to the front reads nothing more either.
      r.model.setForeground(false);
      r.model.setForeground(true);
      await pass(60_000);
      expect(r.reads, end).toHaveLength(3);
      r.model.unwatch();
    }
    const closed = rig();
    closed.model.watch('ord-1');
    await pass(3_000);
    closed.model.unwatch();
    await pass(60_000);
    closed.model.setForeground(false);
    closed.model.setForeground(true);
    await pass(60_000);
    expect(closed.reads).toHaveLength(2);
  });

  it('a read on its way when the screen closes changes nothing and reads no more', async () => {
    const r = rig();
    let answer!: (o: AddonOrderDetail) => void;
    r.answer.now = () => new Promise((resolve) => (answer = resolve));
    r.model.watch('ord-1');
    await pass(0);
    r.model.unwatch();
    answer(read('fulfilled'));
    await pass(60_000);
    expect(r.reads).toHaveLength(1);
    expect(r.model.store.get().order).toBeUndefined();
  });

  it('one read at a time: coming back to the front or a retry while one is out sends no second', async () => {
    const r = rig();
    r.answer.now = () => new Promise(() => undefined);
    r.model.watch('ord-1');
    await pass(0);
    r.model.setForeground(false);
    r.model.setForeground(true);
    void r.model.reread();
    await pass(0);
    expect(r.reads).toHaveLength(1);
    r.model.unwatch();
  });

  it('a failed read on its way when the screen closes changes nothing', async () => {
    const r = rig();
    let fail!: () => void;
    r.answer.now = () => new Promise((_resolve, reject) => (fail = () => reject(noAnswer())));
    r.model.watch('ord-1');
    await pass(0);
    r.model.unwatch();
    fail();
    await pass(60_000);
    expect(r.reads).toHaveLength(1);
    expect(r.model.store.get().readFailed).toBe(false);
  });

  it('nothing is read while the app is away, and it is read at once on return', async () => {
    const r = rig();
    r.model.setForeground(false);
    r.model.watch('ord-1');
    await pass(60_000);
    expect(r.reads).toHaveLength(0);
    r.model.setForeground(true);
    await pass(0);
    expect(r.reads).toHaveLength(1);
    r.model.setForeground(false);
    await pass(60_000);
    expect(r.reads).toHaveLength(1);
    r.model.unwatch();
  });

  it('the poll slows after 2 minutes and says so', async () => {
    const r = rig();
    r.model.watch('ord-1');
    await pass(119_999);
    expect(r.model.store.get().slow).toBe(false);
    await pass(1);
    expect(r.model.store.get().slow).toBe(true);
    expect(r.reads).toHaveLength(41);
    await pass(14_999);
    expect(r.reads).toHaveLength(41);
    await pass(1);
    await pass(15_000);
    expect(r.reads.slice(-2).map((x) => x.at)).toEqual([135_000, 150_000]);
    r.answer.now = () => read('fulfilled');
    await pass(15_000);
    expect(r.model.store.get()).toMatchObject({ slow: false, order: { state: 'fulfilled' } });
  });

  it('a failed read keeps the state and the poll', async () => {
    const r = rig();
    r.model.watch('ord-1');
    await pass(0);
    r.answer.now = () => Promise.reject(noAnswer());
    await pass(3_000);
    expect(r.model.store.get()).toMatchObject({ lookup: 'ready', order: { state: 'fulfilling' }, readFailed: true });
    await pass(3_000);
    expect(r.reads).toHaveLength(3);
    r.answer.now = () => read('fulfilled');
    await r.model.reread();
    expect(r.reads).toHaveLength(4);
    expect(r.model.store.get()).toMatchObject({ order: { state: 'fulfilled' }, readFailed: false });
    await pass(60_000);
    expect(r.reads).toHaveLength(4);
    r.model.unwatch();
  });

  it('a read that never answers is given up, and the poll goes on', async () => {
    const r = rig();
    r.answer.now = () => new Promise(() => undefined);
    r.model.watch('ord-1');
    await pass(15_000);
    expect(r.model.store.get()).toMatchObject({ lookup: 'loading', readFailed: true });
    await pass(3_000);
    expect(r.reads).toHaveLength(2);
    r.model.unwatch();
  });

  it('a refunded order shows the amount and no install step', async () => {
    const still = { iccid: '899', lpa: LPA, installUrl: INSTALL };
    for (const state of ['failed', 'refunded'] as const) {
      const r = rig(state);
      r.answer.now = () => read(state, { charged: usd('2100'), fulfilment: still });
      r.model.watch('ord-1');
      await pass(0);
      expect(r.model.store.get()).toMatchObject({ order: { state, charged: { minor: 2100n, currency: 'USD' } }, install: undefined });
      expect(r.model.store.get().order?.receipt).toBeUndefined();
      r.model.unwatch();
      // A price alone is not money taken.
      r.answer.now = () => read(state);
      const none = r.create();
      none.watch('ord-1');
      await pass(0);
      expect(none.store.get().order?.state).toBe(state);
      expect(none.store.get().order?.charged).toBeUndefined();
      none.unwatch();
    }
  });

  it('what the read says of a bought order reaches the plans: install steps once ready, gone once refunded', async () => {
    const { model, orders } = setup({ fulfil: 'later' });
    await model.loadPlans();
    model.select('esim-il-5gb-30d');
    await model.buy();
    const made = orders.get('key-1')!;
    orders.set('key-1', { ...made, state: 'fulfilled', fulfilment: { iccid: '899', installUrl: INSTALL } });
    model.watch('ord-1');
    await pass(0);
    expect(heldPurchases.get().orders.map((h) => h.order.installUrl)).toEqual([INSTALL]);
    orders.set('key-1', { ...made, state: 'refunded' });
    model.watch('ord-1');
    await pass(0);
    expect(heldPurchases.get().orders).toEqual([]);
    model.unwatch();
  });

  it('a charge that differs from the price shown is still said after the order is read', async () => {
    const { model, create, orders } = setup({ fulfil: 'later' });
    await model.loadPlans();
    model.select('esim-il-5gb-30d');
    await model.buy();
    // The charge the server settled on, above the price of nothing that was shown.
    orders.set('key-1', { ...orders.get('key-1')!, price: usd('900') });
    const install = create();
    install.watch('ord-1');
    await pass(0);
    expect(install.store.get().order?.receipt).toMatchObject({ charged: { minor: 900n }, changed: true });
    install.unwatch();
  });

  it('an unknown id offers the plans', async () => {
    const r = rig();
    r.answer.now = () => Promise.reject(unknownId());
    r.model.watch('ord-9');
    await pass(60_000);
    expect(r.reads).toHaveLength(1);
    expect(r.model.store.get()).toMatchObject({ lookup: 'unknown', order: undefined, install: undefined, readFailed: false });
    // Missing, or not an id at all: nothing is asked of the server.
    for (const id of [undefined, '', '..', 'a/b']) {
      r.model.watch(id);
      await pass(60_000);
      expect(r.model.store.get().lookup, String(id)).toBe('unknown');
    }
    expect(r.reads).toHaveLength(1);
    // Another kind of add-on is not an eSIM to install.
    r.answer.now = () => read('fulfilling', { kind: 'insurance' });
    r.model.watch('ord-1');
    await pass(60_000);
    expect(r.model.store.get()).toMatchObject({ lookup: 'unknown', order: undefined });
    r.model.seePlans();
    expect(r.router.history).toEqual(['/club', '/club/esim']);
  });
});

describe('TST-ESIM-002 what an order answer means for the plan at checkout (T-2208, REQ-ESIM-002)', () => {
  const usd = (minor: string) => ({ minor, currency: 'USD' as const });
  type Answer = 'lost' | { state: AddonOrder['state']; price: string };
  function rig(...answers: Answer[]) {
    let at = 0;
    let keys = 0;
    let listed = '1500';
    const sent: string[] = [];
    let before = () => {};
    const club = {
      listCatalogue: async () => ({ items: [{ sku: 'p', kind: 'esim', title: 'Israel 5 GB / 30 days', price: usd(listed) }] }),
      getCapabilities: async () => ({ features: {}, entitlements: {} }),
      createAddonOrder: async (_: { sku: string }, key: string) => {
        sent.push(key);
        before();
        const a = answers.shift()!;
        if (a === 'lost') throw new TypeError('Network request failed');
        return { id: 'o1', sku: 'p', state: a.state, price: usd(a.price), creditApplied: usd('0'), ...(a.state === 'fulfilled' ? { fulfilment: { iccid: '899', installUrl: INSTALL } } : {}) };
      },
    } as unknown as ClubApi;
    const router = memoryRouter('/club/esim');
    const checkout = async () => {
      const model = createEsimModel({ club, device: fakeDevice(), opener: recordingOpener(), router, now: () => new Date(at), newKey: () => `key-${++keys}` });
      model.attach();
      await model.loadPlans();
      model.select('p');
      return model;
    };
    return { checkout, router, sent, read: () => void (at += READ_MS), reprice: (minor: string) => void (listed = minor), onSend: (f: () => void) => void (before = f) };
  }
  const INSTALL_AT = '/club/esim/install?order=o1';
  beforeEach(() => forgetEsimPurchase());

  it('an answer with nothing charged and no eSIM keeps the member on the plan, and a next press sends the same key', async () => {
    const r = rig({ state: 'created', price: '1500' }, { state: 'created', price: '1500' });
    const model = await r.checkout();
    for (const presses of [1, 2]) {
      await model.buy();
      expect(r.sent).toEqual(Array(presses).fill('key-1'));
      expect(model.store.get()).toMatchObject({ checkout: { plan: { sku: 'p' } }, busy: false, error: 'esim.notConfirmed', order: undefined, install: undefined, priceNow: undefined });
      expect(r.router.history).toEqual(['/club/esim']);
      expect(heldPurchases.get().orders).toEqual([]);
      expect(model.openLine()).toBeUndefined();
    }
  });

  it('answered after the screen was left, it is told as not confirmed, and the press after that sends the same key', async () => {
    const r = rig({ state: 'created', price: '1500' }, { state: 'fulfilled', price: '1500' });
    const first = await r.checkout();
    r.onSend(() => first.close());
    await first.buy();
    r.onSend(() => {});
    expect(heldPurchases.get().orders).toEqual([]);
    const next = await r.checkout();
    expect(next.lateWords()).toMatchObject([{ sku: 'p', word: 'esim.notConfirmed' }]);
    await next.buy();
    expect([next.store.get().error, next.store.get().priceNow, r.sent]).toEqual(['esim.notConfirmed', undefined, ['key-1']]);
    r.read();
    await next.buy();
    expect([r.sent, r.router.current()]).toEqual([['key-1', 'key-1'], INSTALL_AT]);
  });

  it('a charge at another price is told on the plan first; a next press, once read, goes on with the same key', async () => {
    const r = rig({ state: 'fulfilled', price: '2000' }, { state: 'fulfilled', price: '2000' });
    const model = await r.checkout();
    await model.buy();
    expect(model.store.get().order?.receipt).toMatchObject({ charged: { minor: 2000n }, changed: true });
    expect(r.router.history).toEqual(['/club/esim']);
    // A fast second tap is not a read one.
    await model.buy();
    expect(r.sent).toHaveLength(1);
    r.read();
    await model.buy();
    expect([r.sent, r.router.current()]).toEqual([['key-1', 'key-1'], INSTALL_AT]);
  });

  it('the price first seen stays with the open order: a second press answered at another price says so', async () => {
    const r = rig('lost', { state: 'fulfilled', price: '2000' });
    await (await r.checkout()).buy();
    r.reprice('2000');
    const next = await r.checkout();
    expect(next.store.get().checkout?.total.minor).toBe(2000n);
    await next.buy();
    expect(r.sent).toEqual(['key-1', 'key-1']);
    expect(next.store.get().order?.receipt).toMatchObject({ charged: { minor: 2000n }, changed: true });
    expect(r.router.history).toEqual(['/club/esim']);
    expect(heldPurchases.get().orders.map((h) => h.shown?.minor)).toEqual([1500n]);
  });

  it('a second press answered at the price first seen goes on, whatever the list says by then', async () => {
    const r = rig('lost', { state: 'fulfilled', price: '1500' });
    await (await r.checkout()).buy();
    r.reprice('2000');
    const next = await r.checkout();
    await next.buy();
    expect(next.store.get().order?.receipt).toMatchObject({ changed: false });
    expect(r.router.current()).toBe(INSTALL_AT);
  });

  it('an order not yet charged at another price says the price before the press that would pay it', async () => {
    const r = rig('lost', { state: 'created', price: '1500' }, { state: 'fulfilled', price: '1500' });
    await (await r.checkout()).buy();
    r.reprice('2000');
    // The order kept the price first seen: nothing to say of it.
    const next = await r.checkout();
    await next.buy();
    expect(next.store.get()).toMatchObject({ error: 'esim.notConfirmed', priceNow: undefined });

    const other = rig({ state: 'created', price: '2000' }, { state: 'fulfilled', price: '2000' });
    forgetEsimPurchase();
    unansweredAsks.clear();
    const model = await other.checkout();
    await model.buy();
    expect(model.store.get()).toMatchObject({ error: 'esim.notConfirmed', priceNow: { minor: 2000n, currency: 'USD' } });
    await model.buy();
    expect(other.sent).toHaveLength(1);
    other.read();
    await model.buy();
    // Told already, so it goes on; the receipt still says the difference.
    expect([other.sent, other.router.current()]).toEqual([['key-1', 'key-1'], INSTALL_AT]);
    expect(model.store.get()).toMatchObject({ priceNow: undefined, order: { receipt: { changed: true } } });
  });

  it('a late answer not yet charged at another price: the next screen says the price with the words', async () => {
    const r = rig({ state: 'created', price: '2000' });
    const first = await r.checkout();
    r.onSend(() => first.close());
    await first.buy();
    const next = await r.checkout();
    await next.buy();
    expect(next.store.get()).toMatchObject({ error: 'esim.notConfirmed', priceNow: { minor: 2000n } });
    expect(r.sent).toHaveLength(1);
    // Choosing a plan anew starts clean.
    next.select('p');
    expect(next.store.get().priceNow).toBeUndefined();
  });
});

describe('TST-ESIM-002 a price that rose is read before it is paid (T-2226, REQ-ESIM-002, REQ-MKT-001)', () => {
  const usd = (minor: string) => ({ minor, currency: 'USD' as const });
  /** `refused`: the API's answer to a price below the one now, with the members of its problem body. */
  type Answer = 'lost' | { refused: object } | { state: AddonOrder['state']; price: string };
  const dearer = (minor: string) => ({ refused: { price: minor, currency: 'USD' } });
  const refusal = (extra: object) => new ApiError(409, { type: 'about:blank', title: 'QUOTE_EXPIRED', status: 409, code: 'QUOTE_EXPIRED', ...extra } as ApiProblem);
  function rig(...answers: Answer[]) {
    let at = 0;
    let keys = 0;
    let listed = '1500';
    let after: string | undefined;
    let currency: 'USD' | 'ILS' = 'USD';
    const currencies: string[] = [];
    let reads = 0;
    let down = false;
    let before = () => {};
    const sent: [string, bigint][] = [];
    const club = {
      listCatalogue: async () => {
        reads += 1;
        if (down) throw new TypeError('Network request failed');
        return { items: [{ sku: 'p', kind: 'esim', title: 'Israel 5 GB / 30 days', price: { minor: listed, currency }, ...(after !== undefined ? { creditApplies: true, priceAfterCredit: { minor: after, currency } } : {}) }] };
      },
      getCapabilities: async () => ({ features: {}, entitlements: {} }),
      createAddonOrder: async ({ expectedPrice }: { sku: string; expectedPrice: Money }, key: string) => {
        sent.push([key, expectedPrice.minor]);
        currencies.push(expectedPrice.currency);
        before();
        const a = answers.shift()!;
        if (a === 'lost') throw new TypeError('Network request failed');
        if ('refused' in a) throw refusal(a.refused);
        return { id: 'o1', sku: 'p', state: a.state, price: usd(a.price), creditApplied: usd('0'), ...(a.state === 'fulfilled' ? { fulfilment: { iccid: '899', installUrl: INSTALL } } : {}) };
      },
    } as unknown as ClubApi;
    const router = memoryRouter('/club/esim');
    const screen = async () => {
      const model = createEsimModel({ club, device: fakeDevice(), opener: recordingOpener(), router, now: () => new Date(at), newKey: () => `key-${++keys}` });
      model.attach();
      await model.loadPlans();
      return model;
    };
    const checkout = async () => {
      const model = await screen();
      model.select('p');
      return model;
    };
    return {
      screen,
      checkout,
      router,
      sent,
      reads: () => reads,
      read: () => void (at += READ_MS),
      reprice: (minor: string, afterCredit?: string) => void ((listed = minor), (after = afterCredit)),
      currencies,
      inShekels: () => void (currency = 'ILS'),
      fail: () => void (down = true),
      onSend: (f: () => void) => void (before = f),
    };
  }
  const INSTALL_AT = '/club/esim/install?order=o1';
  const total = (model: { store: { get(): { checkout?: { total: Money } | undefined } } }) => model.store.get().checkout?.total.minor;
  beforeEach(() => forgetEsimPurchase());

  it('TST-ESIM-001 a press sends the total on the checkout, the price after credit where there is one', async () => {
    const r = rig({ state: 'fulfilled', price: '1500' }, { state: 'fulfilled', price: '600' }, { state: 'fulfilled', price: '0' });
    await (await r.checkout()).buy();
    r.reprice('1500', '600');
    await (await r.checkout()).buy();
    r.reprice('1500', '0');
    await (await r.checkout()).buy();
    expect(r.sent).toEqual([['key-1', 1500n], ['key-2', 600n], ['key-3', 0n]]);
  });

  it('a higher price becomes the total, and the next press that has waited buys at it', async () => {
    const r = rig(dearer('2000'), { state: 'fulfilled', price: '2000' });
    const model = await r.checkout();
    await model.buy();
    expect(model.store.get()).toMatchObject({ busy: false, error: 'esim.price.refused', order: undefined, install: undefined, priceNow: undefined });
    expect(model.store.get().checkout).toMatchObject({ plan: { sku: 'p', price: { minor: 2000n, currency: 'USD' } }, total: { minor: 2000n, currency: 'USD' }, creditApplied: false });
    expect([model.openLine(), r.router.history, heldPurchases.get().orders]).toEqual([undefined, ['/club/esim'], []]);
    // One press, one request; and a fast second tap is not a read one.
    await model.buy();
    expect(r.sent).toEqual([['key-1', 1500n]]);
    r.read();
    await model.buy();
    expect([r.sent, r.router.current()]).toEqual([[['key-1', 1500n], ['key-1', 2000n]], INSTALL_AT]);
    expect(model.store.get().order?.receipt).toMatchObject({ charged: { minor: 2000n }, changed: false });
  });

  it.each([
    ['part of the price', '900', '1500', true],
    ['none of it', '1500', '1500', false],
    ['none of a price above the list price shown', '2000', '2000', false],
  ] as const)('the credit line follows the new total: the credit covers %s', async (_name, now, list, creditApplied) => {
    const r = rig(dearer(now));
    r.reprice('1500', '0');
    const model = await r.checkout();
    await model.buy();
    expect(model.store.get().checkout).toMatchObject({ total: { minor: BigInt(now) }, plan: { price: { minor: BigInt(list) } }, creditApplied });
  });

  it('a press that finishes an earlier try sends the price first shown under its key, where the screen shows more; a refusal then shows the price now', async () => {
    const r = rig('lost', dearer('2000'), { state: 'fulfilled', price: '2000' });
    await (await r.checkout()).buy();
    r.reprice('2000');
    const next = await r.checkout();
    expect(total(next)).toBe(2000n);
    await next.buy();
    expect([next.store.get().error, total(next)]).toEqual(['esim.price.refused', 2000n]);
    r.read();
    await next.buy();
    expect(r.sent).toEqual([['key-1', 1500n], ['key-1', 1500n], ['key-1', 2000n]]);
    expect(r.router.current()).toBe(INSTALL_AT);
  });

  it.each([
    ['a lower list price', '1500', undefined, '1500'],
    ['a credit that makes it free', '2000', '0', '0'],
  ])('a press that finishes an earlier try sends no more than the total on the screen: %s', async (_name, list, credit, now) => {
    const r = rig('lost', { state: 'fulfilled', price: now });
    r.reprice('2000');
    await (await r.checkout()).buy();
    r.reprice(list, credit);
    const next = await r.checkout();
    expect(total(next)).toBe(BigInt(now));
    await next.buy();
    expect(r.sent).toEqual([['key-1', 2000n], ['key-1', BigInt(now)]]);
    // A charge at the total on the screen is the price shown.
    expect(next.store.get().order?.receipt).toMatchObject({ charged: { minor: BigInt(now) }, changed: false });
    expect(heldPurchases.get().orders.map((h) => h.shown?.minor)).toEqual([BigInt(now)]);
    expect(r.router.current()).toBe(INSTALL_AT);
  });

  it('where the currency of the price has changed, a press sends the total on the screen', async () => {
    const r = rig('lost', 'lost');
    r.reprice('2000');
    await (await r.checkout()).buy();
    r.reprice('9000');
    r.inShekels();
    await (await r.checkout()).buy();
    expect([r.sent.map((s) => s[1]), r.currencies]).toEqual([[2000n, 9000n], ['USD', 'ILS']]);
  });

  it('an order not charged yet at the total on the screen says nothing of another price', async () => {
    const r = rig('lost', { state: 'created', price: '1500' });
    r.reprice('2000');
    await (await r.checkout()).buy();
    r.reprice('1500');
    const next = await r.checkout();
    await next.buy();
    expect(next.store.get()).toMatchObject({ error: 'esim.notConfirmed', priceNow: undefined });
  });

  it('an order an earlier try made at its price is compared with that price', async () => {
    const r = rig('lost', { state: 'fulfilled', price: '2000' });
    r.reprice('2000');
    await (await r.checkout()).buy();
    r.reprice('1500');
    const next = await r.checkout();
    await next.buy();
    expect(next.store.get().order?.receipt).toMatchObject({ charged: { minor: 2000n }, changed: false });
    expect(heldPurchases.get().orders.map((h) => h.shown?.minor)).toEqual([2000n]);
  });

  it('no answer keeps the key and its first price', async () => {
    const r = rig('lost', 'lost', { state: 'fulfilled', price: '1500' });
    await (await r.checkout()).buy();
    r.reprice('2000');
    await (await r.checkout()).buy();
    const last = await r.checkout();
    await last.buy();
    expect(r.sent).toEqual([['key-1', 1500n], ['key-1', 1500n], ['key-1', 1500n]]);
    expect(r.router.current()).toBe(INSTALL_AT);
  });

  it.each([
    ['no price', {}],
    ['a price that is not minor units', { price: '20.00', currency: 'USD' }],
    ['a price in no known currency', { price: '2000', currency: 'EUR' }],
  ])('with %s the general words show and the plans are read again before anything can be bought', async (_name, extra) => {
    const r = rig({ refused: extra }, { state: 'fulfilled', price: '2000' });
    const model = await r.checkout();
    r.onSend(() => r.reprice('2000'));
    await model.buy();
    r.onSend(() => {});
    expect(model.store.get()).toMatchObject({ busy: false, status: 'ready', checkout: undefined, error: 'common.error.generic', plans: [{ price: { minor: 2000n } }] });
    expect(r.reads()).toBe(2);
    // With no checkout there is nothing to buy.
    r.read();
    await model.buy();
    expect(r.sent).toHaveLength(1);
    model.select('p');
    await model.buy();
    expect([r.sent.map((s) => s[1]), r.router.current()]).toEqual([[1500n, 2000n], INSTALL_AT]);
  });

  it('where the plans cannot be read again, the screen says so and nothing can be bought', async () => {
    const r = rig({ refused: {} });
    const model = await r.checkout();
    r.onSend(() => r.fail());
    await model.buy();
    expect(model.store.get()).toMatchObject({ busy: false, status: 'error', checkout: undefined, error: 'common.error.generic' });
  });

  it('refused after the screen was left, it is told as a changed price, and a press sends the total on the screen', async () => {
    const r = rig(dearer('2000'), { state: 'fulfilled', price: '2000' });
    const first = await r.checkout();
    r.onSend(() => first.close());
    await first.buy();
    r.onSend(() => {});
    r.reprice('2000');
    const next = await r.checkout();
    expect(next.lateWords()).toMatchObject([{ sku: 'p', word: 'esim.price.refused' }]);
    await next.buy();
    expect([next.store.get().error, r.sent]).toEqual(['esim.price.refused', [['key-1', 1500n]]]);
    r.read();
    await next.buy();
    expect([r.sent.map((s) => s[1]), r.router.current()]).toEqual([[1500n, 2000n], INSTALL_AT]);
  });

  it('where another try under the key bought meanwhile, the screen does not say that nothing was charged', async () => {
    const calls: { resolve(o: object): void; reject(e: Error): void }[] = [];
    const club = {
      listCatalogue: async () => ({ items: [{ sku: 'p', kind: 'esim', title: 'p', price: usd('1500') }] }),
      getCapabilities: async () => ({ features: {}, entitlements: {} }),
      createAddonOrder: () => new Promise((resolve, reject) => void calls.push({ resolve, reject })),
    } as unknown as ClubApi;
    const press = async () => {
      const model = createEsimModel({ club, device: fakeDevice(), opener: recordingOpener(), router: memoryRouter('/club/esim'), now, newKey: () => 'key-1' });
      model.attach();
      await model.loadPlans();
      model.select('p');
      return { model, done: model.buy() };
    };
    const first = await press();
    first.model.close();
    const second = await press();
    calls[0]!.resolve({ id: 'o1', sku: 'p', state: 'fulfilled', fulfilment: { iccid: '899', installUrl: INSTALL } });
    await first.done;
    calls[1]!.reject(refusal({ price: '2000', currency: 'USD' }));
    await second.done;
    expect(second.model.store.get()).toMatchObject({ busy: false, error: undefined, checkout: { total: { minor: 2000n } } });
    expect(second.model.lateWords()).toMatchObject([{ sku: 'p', word: 'esim.was.bought' }]);
  });

  it('a price refused where the member did not see it is not what the next press sends', async () => {
    const r = rig('lost', dearer('2500'), { state: 'fulfilled', price: '1800' });
    await (await r.checkout()).buy();
    const left = await r.checkout();
    r.onSend(() => left.close());
    await left.buy();
    r.onSend(() => {});
    // The earlier try is still open under its key; the screen shows the list price of now.
    r.reprice('1800');
    const next = await r.checkout();
    await next.buy();
    expect(r.sent).toEqual([['key-1', 1500n], ['key-1', 1500n], ['key-1', 1800n]]);
  });
});
