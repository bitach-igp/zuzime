// T-0308 P01–P03 (TST-BIL-001 and TST-BIL-002 at the screen): the plans offered in a market as cards, money in bigint
// and the monthly price as the API worked it out; switching market lists that market's plans; the card is saved on the
// vendor's sheet, and a cancelled sheet saves nothing; Continue goes to identity verification while T1 is not
// approved, asks for a plan and a card first, and only then opens the invite with the chosen plan.
import { describe, expect, it } from 'vitest';
import { money } from '@zuz/domain';
import type { FunderApi, KycApi, OfferedPlan } from '../../src/api.ts';
import { createPlansModel, planCard, type CardSheet } from './plans.model.ts';

const US: OfferedPlan = { planCode: 'demo-club-us', name: 'Demo Club US', version: 1, market: 'US', price: { minor: '4900', currency: 'USD' }, termMonths: 10, monthlyPrice: { minor: '490', currency: 'USD' }, entitlements: { 'esim.dataGb': { limit: '5', unit: 'gb', period: 'month' }, 'p2p.monthlySendMinor': { limit: '100', unit: 'minor', period: 'month' } }, fxMarkupBps: 75 };
const IL: OfferedPlan = { ...US, planCode: 'demo-club-il', name: 'Demo Club Israel', market: 'IL', price: { minor: '18000', currency: 'ILS' }, monthlyPrice: { minor: '1800', currency: 'ILS' }, entitlements: { 'concierge.calls': { limit: '3', unit: 'calls', period: 'term' } } };

function setup(opts: { tier?: 'T1' | 'T2'; sheet?: 'completed' | 'cancelled'; capabilities?: () => Promise<{ features: Record<string, boolean> }>; onSheet?: () => void } = {}) {
  const pushed: string[] = [];
  const secrets: string[] = [];
  const funder: Pick<FunderApi, 'plans' | 'setupSheet'> = {
    plans: async (market) => ({ items: market === 'US' ? [US] : [IL] }),
    setupSheet: async () => ({ clientSecret: 'seti_cus_1_secret_sim', wallets: { applePay: true, googlePay: false } }),
  };
  const kyc: Pick<KycApi, 'status'> = { status: async () => ({ status: opts.tier ? 'approved' : 'none', ...(opts.tier ? { approvedTier: opts.tier } : {}) }) as Awaited<ReturnType<KycApi['status']>> };
  const sheet: CardSheet = {
    async present(secret) {
      secrets.push(secret);
      opts.onSheet?.();
      return opts.sheet ?? 'completed';
    },
  };
  const model = createPlansModel({ funder, kyc, sheet, router: { push: (h) => void pushed.push(h), replace: () => undefined, back: () => undefined }, ...(opts.capabilities ? { capabilities: opts.capabilities } : {}) });
  return { model, pushed, secrets };
}

describe('T-1273 plans know billing is off up front', () => {
  it('billing.stripe off in the capabilities is the off state, with no plans, card or Continue; on, or an unreadable answer, is unchanged', async () => {
    const off = setup({ tier: 'T1', capabilities: async () => ({ features: { 'billing.stripe': false } }) });
    await off.model.load();
    expect(off.model.store.get()).toMatchObject({ mode: 'off', plans: [] });
    const on = setup({ tier: 'T1', capabilities: async () => ({ features: { 'billing.stripe': true } }) });
    await on.model.load();
    expect(on.model.store.get().mode).toBe('ready');
    const broken = setup({ tier: 'T1', capabilities: () => Promise.reject(new Error('down')) });
    await broken.model.load();
    expect(broken.model.store.get().mode).toBe('ready');
  });
});

describe('T-0308 plans in funder mode', () => {
  it('shows the offered plans in bigint with the monthly price, and only the entitlements the app can put in words', async () => {
    expect(planCard(US)).toEqual({ planCode: 'demo-club-us', name: 'Demo Club US', price: money(4_900n, 'USD'), termMonths: 10, monthly: money(490n, 'USD'), includes: [{ key: 'funder.includes.esim', vars: { count: '5' } }] });
    const { model } = setup({ tier: 'T1' });
    await model.load();
    expect(model.store.get()).toMatchObject({ mode: 'ready', market: 'US', chosen: 'demo-club-us', verified: true });
    await model.setMarket('IL');
    expect(model.store.get().plans.map((p) => [p.planCode, p.price])).toEqual([['demo-club-il', money(18_000n, 'ILS')]]);
    expect(model.store.get().chosen).toBe('demo-club-il');
  });

  it('a funder not yet verified at T1 goes to verification first', async () => {
    const { model, pushed } = setup();
    await model.load();
    expect(model.store.get().verified).toBe(false);
    model.next();
    expect(pushed).toEqual(['/kyc']);
  });

  it('asks for a card before inviting; a cancelled sheet saves nothing; then Continue opens P04 with the chosen plan', async () => {
    const cancelled = setup({ tier: 'T2', sheet: 'cancelled' });
    await cancelled.model.load();
    await cancelled.model.saveCard();
    expect(cancelled.model.store.get()).toMatchObject({ cardSaved: false, notice: 'funder.card.cancelled' });
    cancelled.model.next();
    expect(cancelled.model.store.get().notice).toBe('funder.card.needed');
    expect(cancelled.pushed).toEqual([]);

    const { model, pushed, secrets } = setup({ tier: 'T1' });
    await model.load();
    await model.saveCard();
    expect(secrets).toEqual(['seti_cus_1_secret_sim']);
    expect(model.store.get().cardSaved).toBe(true);
    model.next();
    expect(pushed).toEqual(['/funder/invite?plan=demo-club-us']);
  });
});

describe('T-1173 plans with the feature off', () => {
  const problem = (code: string, status: number) => Object.assign(new Error(code), { code, status });
  const build = (over: Partial<Pick<FunderApi, 'plans' | 'setupSheet'>>) => {
    const funder: Pick<FunderApi, 'plans' | 'setupSheet'> = { plans: async () => ({ items: [US] }), setupSheet: async () => ({ clientSecret: 'seti_cus_1_secret_sim', wallets: { applePay: false, googlePay: false } }), ...over };
    const kyc: Pick<KycApi, 'status'> = { status: async () => ({ status: 'approved', approvedTier: 'T1' }) as Awaited<ReturnType<KycApi['status']>> };
    return createPlansModel({ funder, kyc, sheet: { present: async () => 'completed' }, router: { push: () => undefined, replace: () => undefined, back: () => undefined } });
  };

  it('FEATURE_OFF on load, on a market switch or on the card sheet is the calm off state with no error; other failures are unchanged', async () => {
    const load = build({ plans: () => Promise.reject(problem('FEATURE_OFF', 404)) });
    await load.load();
    expect(load.store.get()).toMatchObject({ mode: 'off', error: undefined });

    const swap = build({ plans: async (m) => (m === 'US' ? { items: [US] } : Promise.reject(problem('FEATURE_OFF', 404))) });
    await swap.load();
    await swap.setMarket('IL');
    expect(swap.store.get()).toMatchObject({ mode: 'off', busy: false, error: undefined });

    const sheet = build({ setupSheet: () => Promise.reject(problem('FEATURE_OFF', 404)) });
    await sheet.load();
    await sheet.saveCard();
    expect(sheet.store.get()).toMatchObject({ mode: 'off', busy: false, cardSaved: false, error: undefined });

    const down = build({ plans: () => Promise.reject(problem('PROVIDER_UNAVAILABLE', 503)) });
    await down.load();
    expect([down.store.get().mode, down.store.get().error]).toEqual(['error', 'common.error.generic']);
    const sheetDown = build({ setupSheet: () => Promise.reject(problem('PROVIDER_UNAVAILABLE', 503)) });
    await sheetDown.load();
    await sheetDown.saveCard();
    expect(sheetDown.store.get()).toMatchObject({ mode: 'ready', error: 'common.error.generic' });
  });
});

describe('saving a card holds the way back; reading another market does not (T-1943)', () => {
  it('savingCard is true only while the card is being saved', async () => {
    const seen: (boolean | undefined)[] = [];
    const out: { model?: ReturnType<typeof setup>['model'] } = {};
    const t = setup({ tier: 'T1', onSheet: () => seen.push(out.model!.store.get().savingCard) });
    const model = (out.model = t.model);
    await model.load();
    model.store.subscribe(() => seen.push(model!.store.get().savingCard));
    await model.setMarket('IL');
    expect(seen).not.toContain(true);
    await model.saveCard();
    expect(seen).toContain(true);
    expect(model.store.get().savingCard).toBe(false);
  });
});

describe('the plans shown are those of the market chosen (T-1955)', () => {
  const kyc: Pick<KycApi, 'status'> = { status: async () => ({ status: 'approved', approvedTier: 'T1' }) as Awaited<ReturnType<KycApi['status']>> };
  /** Every read after the first waits until the test answers it. */
  function held() {
    const reads: { market: string; answer: () => void; fail: (code: string) => void }[] = [];
    const pushed: string[] = [];
    let first = true;
    const plans: FunderApi['plans'] = (market) => {
      const items = { items: [market === 'US' ? US : IL] };
      if (first) {
        first = false;
        return Promise.resolve(items);
      }
      return new Promise((resolve, reject) => reads.push({ market: market!, answer: () => resolve(items), fail: (code) => reject(Object.assign(new Error(code), { code })) }));
    };
    const model = createPlansModel({ funder: { plans, setupSheet: async () => ({ clientSecret: 'seti_cus_1_secret_sim', wallets: { applePay: false, googlePay: false } }) }, kyc, sheet: { present: async () => 'completed' }, router: { push: (h) => void pushed.push(h), replace: () => undefined, back: () => undefined } });
    return { model, reads, pushed };
  }
  const shown = (t: ReturnType<typeof held>) => ({ market: t.model.store.get().market, plans: t.model.store.get().plans.map((p) => p.planCode), chosen: t.model.store.get().chosen, busy: t.model.store.get().busy, error: t.model.store.get().error, mode: t.model.store.get().mode });
  const us = { market: 'US', plans: ['demo-club-us'], chosen: 'demo-club-us', busy: false, error: undefined, mode: 'ready' };

  it('while a market is read no plan of the other one is shown or can be taken on', async () => {
    const t = held();
    await t.model.load();
    await t.model.saveCard();
    const switching = t.model.setMarket('IL');
    expect(shown(t)).toEqual({ market: 'IL', plans: [], chosen: undefined, busy: true, error: undefined, mode: 'ready' });
    t.model.next();
    expect(t.pushed).toEqual([]);
    t.reads[0]!.answer();
    await switching;
    expect(shown(t)).toEqual({ market: 'IL', plans: ['demo-club-il'], chosen: 'demo-club-il', busy: false, error: undefined, mode: 'ready' });
  });

  it.each(['answer', 'INTERNAL', 'FEATURE_OFF'])('Israel then United States: a late Israel %s changes nothing', async (late) => {
    const t = held();
    await t.model.load();
    const il = t.model.setMarket('IL');
    const back = t.model.setMarket('US');
    t.reads[1]!.answer();
    await back;
    expect(shown(t)).toEqual(us);
    if (late === 'answer') t.reads[0]!.answer();
    else t.reads[0]!.fail(late);
    await il;
    expect(shown(t)).toEqual(us);
  });

  it('a late answer while the newer read is still out leaves it busy', async () => {
    const t = held();
    await t.model.load();
    const il = t.model.setMarket('IL');
    const back = t.model.setMarket('US');
    t.reads[0]!.answer();
    await il;
    expect(shown(t)).toMatchObject({ market: 'US', plans: [], busy: true });
    t.reads[1]!.answer();
    await back;
    expect(shown(t)).toEqual(us);
  });

  it('a switch while a card is being saved changes nothing, and no second save starts', async () => {
    let finish!: (outcome: 'completed') => void;
    let sheets = 0;
    const markets: string[] = [];
    const model = createPlansModel({
      funder: { plans: async (market) => (markets.push(market!), { items: [market === 'US' ? US : IL] }), setupSheet: async () => (sheets++, { clientSecret: 'seti_cus_1_secret_sim', wallets: { applePay: false, googlePay: false } }) },
      kyc,
      sheet: { present: () => new Promise((done) => (finish = done)) },
      router: { push: () => undefined, replace: () => undefined, back: () => undefined },
    });
    await model.load();
    const saving = model.saveCard();
    await model.setMarket('IL');
    await model.saveCard();
    expect(model.store.get()).toMatchObject({ market: 'US', chosen: 'demo-club-us', busy: true, savingCard: true });
    finish('completed');
    await saving;
    expect(model.store.get()).toMatchObject({ busy: false, cardSaved: true });
    expect({ sheets, markets }).toEqual({ sheets: 1, markets: ['US'] });
  });

  it('a failed switch keeps none of the old market’s plans, and Continue goes nowhere', async () => {
    const t = held();
    await t.model.load();
    await t.model.saveCard();
    const switching = t.model.setMarket('IL');
    t.reads[0]!.fail('INTERNAL');
    await switching;
    expect(shown(t)).toEqual({ market: 'IL', plans: [], chosen: undefined, busy: false, error: 'common.error.generic', mode: 'ready' });
    t.model.next();
    expect(t.pushed).toEqual([]);
  });
});
