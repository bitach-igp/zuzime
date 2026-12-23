// TST-ESIM-001 (REQ-ESIM-001): buy, one-tap install (iOS 17.4+ universal link; Android link or QR) and usage.
import { beforeEach, describe, expect, it } from 'vitest';
import { ApiError } from '@zuz/sdk';
import type { AddonOrder, CatalogueItem, ClubApi, EsimUsageApi } from '../../src/api.ts';
import { fakeDevice, supportsOneTapInstall } from '../../src/device.ts';
import { recordingOpener } from '../../src/linking.ts';
import { memoryRouter } from '../../src/navigation.ts';
import { unansweredAsks } from '../../src/unanswered-asks.ts';
import { createUnansweredAsks, READ_MS } from '../../src/unanswered-asks.ts';
import { createEsimModel, forgetEsimPurchase, lpaFromInstallUrl, usageView, heldPurchases } from './esim.model.ts';

const INSTALL = 'https://esimsetup.apple.com/esim_qrcode_provisioning?carddata=LPA%3A1%24smdp.example%24ABC-123';

const items: CatalogueItem[] = [
  { sku: 'esim-il-5gb-30d', kind: 'esim', title: 'Israel 5 GB / 30 days', price: { minor: '1500', currency: 'USD' }, creditApplies: true },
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
      const order: AddonOrder = {
        id: `ord-${orders.size + 1}`,
        sku,
        price: item.price,
        creditApplied: item.creditApplies ? item.price : { minor: '0', currency: item.price.currency },
        state: opts.fulfil === 'later' ? 'fulfilling' : 'fulfilled',
        ...(opts.fulfil === 'later' ? {} : { fulfilment: { iccid: '8997200000012345678', installUrl: INSTALL } }),
      };
      orders.set(key, order);
      return order;
    },
    async getCapabilities() {
      return { features: { 'esim.airalo': true }, entitlements: { 'esim.dataGb': { remaining: '5', limit: '5', unit: 'gb', resetsAt: '2026-12-01T00:00:00Z' } } };
    },
  };
  const esim: EsimUsageApi = { getUsage: async (iccid) => ({ iccid, usedMb: 4200, totalMb: 5120, expiresAt: '2026-11-05T09:00:00Z' }) };
  return { club, esim, orders };
}

const now = () => new Date('2026-11-01T09:00:00Z');
beforeEach(() => unansweredAsks.clear());

function setup(clubOpts: Parameters<typeof fakeClub>[0] = {}, device = fakeDevice()) {
  const { club, esim, orders } = fakeClub(clubOpts);
  const opener = recordingOpener();
  const router = memoryRouter('/club/esim');
  let n = 0;
  const model = createEsimModel({ club, esim, device, opener, router, now, newKey: () => `key-${++n}` });
  return { model, orders, opener, router, device };
}

describe('M26 plans', () => {
  it('lists only eSIM plans, with the monthly credit applied to the covered plan', async () => {
    const { model } = setup();
    await model.loadPlans();
    const s = model.store.get();
    expect(s.plans.map((p) => p.sku)).toEqual(['esim-il-5gb-30d', 'esim-il-20gb-30d']);
    expect(s.plans[0]).toMatchObject({ dataGb: 5, days: 30, covered: true });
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
    expect(router.current()).toBe('/club/esim/install');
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
  it('shows a data meter, days left, and low-data / expiring / expired states', async () => {
    const { model } = setup();
    await model.loadUsage('8997200000012345678');
    expect(model.store.get().usage).toMatchObject({ remainingGb: 0.9, totalGb: 5, pctLeft: 18, daysLeft: 4, low: true, expiring: false, expired: false });
    expect(usageView({ iccid: 'x', usedMb: 100, totalMb: 1024, expiresAt: '2026-11-03T08:00:00Z' }, now())).toMatchObject({ daysLeft: 2, expiring: true, low: false });
    expect(usageView({ iccid: 'x', usedMb: 1024, totalMb: 1024, expiresAt: '2026-12-01T00:00:00Z' }, now())).toMatchObject({ pctLeft: 0, expired: true });
    expect(usageView({ iccid: 'x', usedMb: 0, totalMb: 1024, expiresAt: '2026-10-31T00:00:00Z' }, now())).toMatchObject({ daysLeft: 0, expired: true });
  });

  it('top up goes back to plans for the same ICCID', async () => {
    const { model, router } = setup();
    await model.loadUsage('8997200000012345678');
    model.topUp();
    expect(router.current()).toBe('/club/esim?iccid=8997200000012345678');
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

  it('with an ICCID: the usage screen with the club behind it', async () => {
    const { model, router, orders } = await bought('now');
    model.installed();
    expect(router.history).toEqual(['/club', '/club/esim/usage?iccid=8997200000012345678']);
    router.back();
    expect(router.history).toEqual(['/club']);
    expect(orders.size).toBe(1);
  });

  it('without one: the club, with nothing behind', async () => {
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
        const model = createEsimModel({ club, esim: {} as EsimUsageApi, device: fakeDevice(), opener: recordingOpener(), router: memoryRouter('/club/esim'), now: () => new Date(at), newKey: () => `key-${++keys}`, asks });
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
              const install = createEsimModel({ club: {} as ClubApi, esim: {} as EsimUsageApi, device: fakeDevice(), opener: recordingOpener(), router: memoryRouter('/club/esim/install'), now: () => new Date(at), newKey: () => 'k', asks });
              expect(install.store.get().order?.id, why()).toBe(made.id);
              if (random() < 0.3) {
                install.installed();
                installed.add(made.id);
              }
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

describe('TST-ESIM-001 the meter is of the number asked for (T-1972)', () => {
  const usage = (iccid: string) => ({ iccid, usedMb: 100, totalMb: 1024, expiresAt: '2026-11-20T00:00:00Z' });
  function held() {
    const reads: { ok(): void; fail(): void }[] = [];
    const esim: EsimUsageApi = { getUsage: (iccid) => new Promise((resolve, reject) => void reads.push({ ok: () => resolve(usage(iccid)), fail: () => reject(new Error('down')) })) };
    const model = createEsimModel({ club: {} as ClubApi, esim, device: fakeDevice(), opener: recordingOpener(), router: memoryRouter('/club'), now, newKey: () => 'key-1' });
    return { reads, model };
  }

  it('while another number is read, and after that read failed, no meter of the earlier one is held', async () => {
    const { reads, model } = held();
    const first = model.loadUsage('899');
    reads[0]!.ok();
    await first;
    const second = model.loadUsage('900');
    expect(model.store.get()).toMatchObject({ status: 'loading', usage: undefined });
    reads[1]!.fail();
    await second;
    expect(model.store.get()).toMatchObject({ status: 'error', usage: undefined });
  });

  it('a second read of the same number keeps its meter', async () => {
    const { reads, model } = held();
    const first = model.loadUsage('899');
    reads[0]!.ok();
    await first;
    const again = model.loadUsage('899');
    expect(model.store.get().usage?.iccid).toBe('899');
    reads[1]!.fail();
    await again;
    expect(model.store.get().usage?.iccid).toBe('899');
  });
});

describe('TST-ESIM-001 what the credit covers at checkout (T-1972, REQ-ESIM-002)', () => {
  async function checkout(remaining: string, plan: { title: string; minor: string; creditApplies?: boolean }) {
    const item: CatalogueItem = { sku: 'p', kind: 'esim', title: plan.title, price: { minor: plan.minor, currency: 'USD' }, ...(plan.creditApplies === undefined ? {} : { creditApplies: plan.creditApplies }) };
    const club = {
      listCatalogue: async () => ({ items: [item] }),
      getCapabilities: async () => ({ features: {}, entitlements: { 'esim.dataGb': { remaining, limit: '20', unit: 'gb' } } }),
    } as unknown as ClubApi;
    const model = createEsimModel({ club, esim: {} as EsimUsageApi, device: fakeDevice(), opener: recordingOpener(), router: memoryRouter('/club/esim'), now, newKey: () => 'key-1' });
    await model.loadPlans();
    model.select('p');
    return model.store.get().checkout!;
  }

  it('the whole plan: nothing to pay, and the units of the plan', async () => {
    expect(await checkout('8', { title: 'IL 5 GB / 30 days', minor: '1199', creditApplies: true })).toMatchObject({ creditApplied: true, units: 5, credit: { minor: 1199n }, total: { minor: 0n }, unstated: undefined });
  });

  it('part of the plan: the matching share, rounded down as the server does, and the rest to pay', async () => {
    expect(await checkout('3', { title: 'IL 7 GB / 30 days', minor: '1000', creditApplies: true })).toMatchObject({ creditApplied: true, units: 3, credit: { minor: 428n }, total: { minor: 572n }, unstated: undefined });
  });

  it('no credit left: the price, and nothing said of credit', async () => {
    expect(await checkout('0', { title: 'IL 5 GB / 30 days', minor: '1199', creditApplies: true })).toMatchObject({ creditApplied: false, credit: undefined, total: { minor: 1199n }, unstated: undefined });
  });

  it('a catalogue that does not say the credit covers the plan: the price, and that the charge may be lower', async () => {
    expect(await checkout('5', { title: 'IL 5 GB / 30 days', minor: '1199' })).toMatchObject({ creditApplied: false, credit: undefined, total: { minor: 1199n }, unstated: 5 });
  });

  it('a plan whose size the title does not say: no figure is made up', async () => {
    expect(await checkout('5', { title: 'IL Unlimited', minor: '1199', creditApplies: true })).toMatchObject({ creditApplied: false, total: { minor: 1199n }, unstated: 5 });
  });
});
