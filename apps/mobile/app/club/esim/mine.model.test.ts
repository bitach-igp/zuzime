// TST-ESIM-001 (T-1837, REQ-ESIM-001, REQ-ESIM-003): the member's eSIMs, from the order list.
import { describe, expect, it } from 'vitest';
import type { AddonOrderDetail, AddonOrderPage, ClubApi } from '../../../src/api.ts';
import { memoryRouter } from '../../../src/navigation.ts';
import { createMineModel } from './mine.model.ts';

const order = (id: string, state: AddonOrderDetail['state'], over: Partial<AddonOrderDetail> = {}): AddonOrderDetail => ({
  id,
  sku: 'esim-il-5gb-30d',
  kind: 'esim',
  title: `Plan ${id}`,
  state,
  price: { minor: '1500', currency: 'USD' },
  creditApplied: { minor: '0', currency: 'USD' },
  createdAt: '2026-11-01T09:00:00Z',
  updatedAt: '2026-11-01T09:00:00Z',
  ...over,
});
const usage = { usedMb: 4200, totalMb: 5120, leftPct: 17, expiresAt: '2026-11-05T09:00:00Z', polledAt: '2026-11-01T08:00:00Z' };
const down = () => Object.assign(new Error('down'), { code: 'PROVIDER_UNAVAILABLE', status: 503 });

/** A list that answers by cursor, the first page under ''. A page that is an Error is thrown once per entry of `fails`. */
function rig(pages: Record<string, AddonOrderPage>) {
  const asked: { kind?: string; cursor?: string }[] = [];
  const fails: Error[] = [];
  const club = {
    listAddonOrders: async (query: { kind?: 'esim'; cursor?: string } = {}) => {
      asked.push(query);
      const fail = fails.shift();
      if (fail) throw fail;
      return pages[query.cursor ?? '']!;
    },
  } as unknown as ClubApi;
  const router = memoryRouter('/club/esim/mine');
  return { model: createMineModel({ club, router, now: () => new Date('2026-11-01T09:00:00Z') }), router, asked, fails };
}
const ids = (r: ReturnType<typeof rig>) => r.model.store.get().rows.map((x) => x.id);

describe('My eSIMs (T-1837)', () => {
  it('lists fulfilled and pending eSIMs newest first', async () => {
    const r = rig({ '': { items: [order('o4', 'created'), order('o3', 'fulfilled', { usage }), order('o2', 'charged'), order('o1', 'fulfilling'), order('i1', 'fulfilled', { kind: 'insurance' })] } });
    await r.model.load();
    expect(r.asked).toEqual([{ kind: 'esim' }]);
    expect(ids(r)).toEqual(['o4', 'o3', 'o2', 'o1']);
    expect(r.model.store.get()).toMatchObject({ status: 'ready', next: undefined });
    expect(r.model.store.get().rows.map((x) => x.onItsWay)).toEqual([true, false, true, true]);
    expect(r.model.store.get().rows[1]).toMatchObject({ title: 'Plan o3', usage: { remainingGb: 0.9, totalGb: 5, daysLeft: 4, expired: false } });
  });

  it('failed and refunded orders are not here', async () => {
    const r = rig({ '': { items: [order('o3', 'failed'), order('o2', 'refunded'), order('o1', 'fulfilled')] } });
    await r.model.load();
    expect(ids(r)).toEqual(['o1']);
  });

  it('a row opens usage by order id', async () => {
    const r = rig({ '': { items: [order('o1', 'fulfilled')] } });
    await r.model.load();
    r.model.open('o1');
    expect(r.router.current()).toBe('/club/esim/usage?order=o1');
  });

  it('a pending row opens install', async () => {
    for (const state of ['created', 'charged', 'fulfilling'] as const) {
      const r = rig({ '': { items: [order('o1', state)] } });
      await r.model.load();
      r.model.open('o1');
      expect(r.router.current(), state).toBe('/club/esim/install?order=o1');
    }
  });

  it('the next page appends', async () => {
    const r = rig({ '': { items: [order('o3', 'fulfilled')], nextCursor: 'b' }, b: { items: [order('o2', 'refunded'), order('o1', 'fulfilled')] } });
    await r.model.load();
    expect(r.model.store.get().next).toBe('b');
    await Promise.all([r.model.more(), r.model.more()]);
    expect(ids(r)).toEqual(['o3', 'o1']);
    expect(r.model.store.get()).toMatchObject({ next: undefined, loadingMore: false });
    await r.model.more();
    expect(r.asked).toEqual([{ kind: 'esim' }, { kind: 'esim', cursor: 'b' }]);
  });

  it('a page with nothing to show is read past, not called empty', async () => {
    const r = rig({ '': { items: [order('o2', 'refunded')], nextCursor: 'b' }, b: { items: [order('o1', 'fulfilled')] } });
    await r.model.load();
    expect([r.model.store.get().status, ids(r)]).toEqual(['ready', ['o1']]);
  });

  it('an error offers a retry', async () => {
    const r = rig({ '': { items: [order('o2', 'fulfilled')], nextCursor: 'b' }, b: { items: [order('o1', 'fulfilled')] } });
    r.fails.push(down());
    await r.model.load();
    expect(r.model.store.get()).toMatchObject({ status: 'error', error: 'common.error.unavailable', rows: [] });
    await r.model.load();
    expect(r.model.store.get()).toMatchObject({ status: 'ready', error: undefined });
    // A later page that fails keeps what is shown.
    r.fails.push(new Error('x'));
    await r.model.more();
    expect(r.model.store.get()).toMatchObject({ status: 'ready', error: 'common.error.generic', next: 'b', loadingMore: false });
    expect(ids(r)).toEqual(['o2']);
    await r.model.more();
    expect([r.model.store.get().error, ids(r)]).toEqual([undefined, ['o2', 'o1']]);
  });

  it('the empty state offers the plans', async () => {
    const r = rig({ '': { items: [order('o1', 'failed')] } });
    await r.model.load();
    expect(r.model.store.get()).toMatchObject({ status: 'empty', rows: [] });
    r.model.seePlans();
    expect(r.router.current()).toBe('/club/esim');
  });

  it('a next page that answers after a reload is dropped', async () => {
    for (const late of ['answer', 'failure'] as const) {
      const held: { resolve: (p: AddonOrderPage) => void; reject: (e: Error) => void }[] = [];
      const club = { listAddonOrders: () => new Promise<AddonOrderPage>((resolve, reject) => held.push({ resolve, reject })) } as unknown as ClubApi;
      const model = createMineModel({ club, router: memoryRouter('/club'), now: () => new Date(0) });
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

  it('only the newest load is shown', async () => {
    const answers: ((p: AddonOrderPage) => void)[] = [];
    const club = { listAddonOrders: () => new Promise((resolve) => answers.push(resolve)) } as unknown as ClubApi;
    const model = createMineModel({ club, router: memoryRouter('/club'), now: () => new Date(0) });
    const first = model.load();
    const second = model.load();
    answers[1]!({ items: [order('o2', 'fulfilled')] });
    await second;
    answers[0]!({ items: [order('o1', 'fulfilled')] });
    await first;
    expect(model.store.get().rows.map((x) => x.id)).toEqual(['o2']);
  });
});
