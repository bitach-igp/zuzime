// TST-MKT-001 (T-1838, REQ-MKT-001, REQ-UX-001): the member's add-on order history.
import { describe, expect, it } from 'vitest';
import type { AddonOrderDetail, AddonOrderPage, ClubApi } from '../../src/api.ts';
import { COPY, type Locale } from '../../src/i18n.ts';
import { memoryRouter } from '../../src/navigation.ts';
import { createOrdersModel, orderText } from './orders.model.ts';

const usd = (minor: string) => ({ minor, currency: 'USD' as const });
const order = (id: string, state: AddonOrderDetail['state'], over: Partial<AddonOrderDetail> = {}): AddonOrderDetail => ({
  id,
  sku: 'esim-il-5gb-30d',
  kind: 'esim',
  title: `Plan ${id}`,
  state,
  price: usd('1500'),
  creditApplied: usd('0'),
  createdAt: '2026-11-01T09:00:00Z',
  updatedAt: '2026-11-01T09:00:00Z',
  ...over,
});
const charged = { charged: usd('1500') };
const down = () => Object.assign(new Error('down'), { code: 'PROVIDER_UNAVAILABLE', status: 503 });

/** A list that answers by cursor, the first page under ''. An entry of `fails` is thrown once. */
function rig(pages: Record<string, AddonOrderPage>) {
  const asked: { kind?: string; cursor?: string }[] = [];
  const fails: Error[] = [];
  const club = {
    listAddonOrders: async (query: { cursor?: string } = {}) => {
      asked.push(query);
      const fail = fails.shift();
      if (fail) throw fail;
      return pages[query.cursor ?? '']!;
    },
  } as unknown as ClubApi;
  const router = memoryRouter('/club/orders');
  return { model: createOrdersModel({ club, router }), router, asked, fails };
}
async function lines(items: AddonOrderDetail[], locale: Locale = 'en') {
  const r = rig({ '': { items } });
  await r.model.load();
  return r.model.store.get().rows.map((row) => orderText(row, locale));
}
const said = (text: string) => text.replace(/[\u2066-\u2069]/g, '');
const ids = (r: ReturnType<typeof rig>) => r.model.store.get().rows.map((x) => x.id);

describe('add-on order history (T-1838)', () => {
  it('every state has its words, one row each', async () => {
    const got = await lines([
      order('o6', 'created'),
      order('o5', 'charged', charged),
      order('o4', 'fulfilling', charged),
      order('o3', 'fulfilled', charged),
      order('o2', 'failed', charged),
      order('o1', 'refunded', charged),
    ]);
    expect(got.map((x) => said(x.subtitle))).toEqual([
      'Nov 1, 2026 · Not paid',
      'Nov 1, 2026 · On its way',
      'Nov 1, 2026 · On its way',
      'Nov 1, 2026 · Ready',
      'Nov 1, 2026 · Could not be bought, refund on its way',
      'Nov 1, 2026 · Refunded +$15.00',
    ]);
    // An order nothing was taken for yet shows no amount paid.
    expect(got.map((x) => x.trailing && said(x.trailing))).toEqual([undefined, '−$15.00', '−$15.00', '−$15.00', '−$15.00', '−$15.00']);
  });

  it.each([
    ['created', 'Not paid', 'On its way'],
    ['charged', 'Not paid', 'On its way'],
    ['fulfilling', 'Not paid', 'On its way'],
    ['fulfilled', 'Ready', 'Ready'],
    ['failed', 'Could not be bought', 'Could not be bought, refund on its way'],
    ['refunded', 'Could not be bought', 'Refunded +$15.00'],
  ] as const)('%s reads %s with nothing taken and %s after a charge', async (state, without, after) => {
    const [a, b] = await lines([order('o1', state), order('o2', state, charged)]);
    expect([said(a!.subtitle), said(b!.subtitle)]).toEqual([`Nov 1, 2026 · ${without}`, `Nov 1, 2026 · ${after}`]);
  });

  it('a charge of zero is no charge; an order with nothing to pay is on its way once past created', async () => {
    const [zero] = await lines([order('o1', 'charged', { charged: usd('0') })]);
    expect(said(zero!.subtitle)).toBe('Nov 1, 2026 · Not paid');
    const credited = { price: usd('0'), creditApplied: usd('1500') };
    const got = await lines([order('o3', 'created', credited), order('o2', 'charged', credited), order('o1', 'fulfilling', credited)]);
    expect(got.map((x) => said(x.subtitle).split(' · ')[1])).toEqual(['Not paid', 'On its way', 'On its way']);
  });

  it('money comes back only where money was taken', async () => {
    for (const state of ['failed', 'refunded'] as const) {
      const [line] = await lines([order('o1', state)]);
      expect(said(line!.subtitle), state).toBe('Nov 1, 2026 · Could not be bought');
      expect(line!.trailing, state).toBeUndefined();
    }
  });

  it('a refunded order shows the amount returned with a plus', async () => {
    const [en] = await lines([order('o1', 'refunded', charged)]);
    expect(said(en!.subtitle)).toContain('Refunded +$15.00');
    expect(said(en!.trailing!)).toBe('−$15.00');
    // Each signed amount keeps its sign beside its figures in a Hebrew line.
    const [he] = await lines([order('o1', 'refunded', charged)], 'he');
    expect(he!.subtitle).toContain('\u2066+15.00\u00a0$\u2069');
    expect(he!.trailing).toBe('\u2066−15.00\u00a0$\u2069');
  });

  it('a fully credited order shows a price of zero and the credit', async () => {
    const [line] = await lines([order('o1', 'fulfilled', { price: usd('0'), creditApplied: usd('1500') })]);
    expect(said(line!.trailing!)).toBe('$0.00');
    expect(said(line!.subtitle)).toBe('Nov 1, 2026 · Ready · Credit used $15.00');
  });

  it('a refunded order names no credit as used', async () => {
    const [line] = await lines([order('o1', 'refunded', { price: usd('0'), creditApplied: usd('1500') })]);
    expect(said(line!.subtitle)).toBe('Nov 1, 2026 · Could not be bought');
  });

  it('pages append without repeats', async () => {
    const r = rig({ '': { items: [order('o3', 'fulfilled'), order('o2', 'refunded')], nextCursor: 'b' }, b: { items: [order('o2', 'refunded'), order('o1', 'failed')] } });
    await r.model.load();
    expect(r.model.store.get()).toMatchObject({ status: 'ready', next: 'b' });
    await Promise.all([r.model.more(), r.model.more()]);
    expect(ids(r)).toEqual(['o3', 'o2', 'o1']);
    expect(r.model.store.get()).toMatchObject({ next: undefined, loadingMore: false });
    await r.model.more();
    expect(r.asked).toEqual([{}, { cursor: 'b' }]);
  });

  it('rows open the right screen, a refunded row opens none', async () => {
    const opens = async (state: AddonOrderDetail['state'], over: Partial<AddonOrderDetail> = {}) => {
      const r = rig({ '': { items: [order('o1', state, over)] } });
      await r.model.load();
      r.model.open('o1');
      return r.router.current();
    };
    expect(await opens('fulfilled')).toBe('/club/esim/usage?order=o1');
    for (const state of ['created', 'charged', 'fulfilling'] as const) expect(await opens(state), state).toBe('/club/esim/install?order=o1');
    for (const state of ['failed', 'refunded'] as const) expect(await opens(state), state).toBe('/club/orders');
    for (const kind of ['insurance', 'concierge'] as const) expect(await opens('fulfilled', { kind }), kind).toBe('/club/orders');
  });

  it('an order of another kind is listed by its title', async () => {
    const [line] = await lines([order('o1', 'fulfilled', { kind: 'insurance', title: 'Travel cover', ...charged })]);
    expect(line).toMatchObject({ title: 'Travel cover' });
  });

  it('an error keeps the rows and offers a retry', async () => {
    const r = rig({ '': { items: [order('o2', 'fulfilled')], nextCursor: 'b' }, b: { items: [order('o1', 'fulfilled')] } });
    r.fails.push(down());
    await r.model.load();
    expect(r.model.store.get()).toMatchObject({ status: 'error', error: 'common.error.unavailable', rows: [] });
    await r.model.load();
    expect(r.model.store.get()).toMatchObject({ status: 'ready', error: undefined });
    r.fails.push(new Error('x'));
    await r.model.more();
    expect(r.model.store.get()).toMatchObject({ status: 'ready', error: 'common.error.generic', next: 'b', loadingMore: false });
    expect(ids(r)).toEqual(['o2']);
    await r.model.more();
    expect([r.model.store.get().error, ids(r)]).toEqual([undefined, ['o2', 'o1']]);
  });

  it('no order is the empty state', async () => {
    const r = rig({ '': { items: [] } });
    await r.model.load();
    expect(r.model.store.get()).toMatchObject({ status: 'empty', rows: [] });
  });

  it('only the newest load is shown', async () => {
    const answers: ((p: AddonOrderPage) => void)[] = [];
    const club = { listAddonOrders: () => new Promise((resolve) => answers.push(resolve)) } as unknown as ClubApi;
    const model = createOrdersModel({ club, router: memoryRouter('/club') });
    const first = model.load();
    const second = model.load();
    answers[1]!({ items: [order('o2', 'fulfilled')] });
    await second;
    answers[0]!({ items: [order('o1', 'fulfilled')] });
    await first;
    expect(model.store.get().rows.map((x) => x.id)).toEqual(['o2']);
  });

  it('a next page that answers after a newer load changes nothing', async () => {
    for (const late of ['answer', 'failure'] as const) {
      const held: { resolve: (p: AddonOrderPage) => void; reject: (e: Error) => void }[] = [];
      const club = { listAddonOrders: () => new Promise<AddonOrderPage>((resolve, reject) => held.push({ resolve, reject })) } as unknown as ClubApi;
      const model = createOrdersModel({ club, router: memoryRouter('/club') });
      const first = model.load();
      held[0]!.resolve({ items: [order('o2', 'fulfilled')], nextCursor: 'b' });
      await first;
      const more = model.more();
      const again = model.load();
      held[2]!.resolve({ items: [order('o3', 'fulfilled')], nextCursor: 'c' });
      await again;
      if (late === 'answer') held[1]!.resolve({ items: [order('o1', 'fulfilled')] });
      else held[1]!.reject(new Error('down'));
      await more;
      expect(model.store.get().rows.map((x) => x.id), late).toEqual(['o3']);
      expect(model.store.get(), late).toMatchObject({ status: 'ready', next: 'c', loadingMore: false, error: undefined });
    }
  });

  it('every state word is in both languages', () => {
    for (const key of ['orders.state.notPaid', 'orders.state.onItsWay', 'orders.state.ready', 'orders.state.refundDue', 'orders.state.refunded', 'orders.state.notBought'] as const) {
      expect(COPY.en[key], key).toBeTruthy();
      expect(COPY.he[key], key).toMatch(/[א-ת]/);
    }
  });
});
