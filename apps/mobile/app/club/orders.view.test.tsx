// @vitest-environment jsdom
// TST-MKT-001 (T-1838, REQ-MKT-001, REQ-UX-001): the order history screen and the hub's link to it, in English and Hebrew.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { AddonOrderDetail, AddonOrderPage, ClubApi } from '../../src/api.ts';
import { LocaleProvider, t, type Locale } from '../../src/i18n.ts';
import { memoryRouter, RouterProvider } from '../../src/navigation.ts';
import { createHubModel } from './hub.model.ts';
import { ClubHubView } from './index.tsx';
import { createOrdersModel } from './orders.model.ts';
import { OrdersView } from './orders.tsx';

afterEach(cleanup);

const usd = (minor: string) => ({ minor, currency: 'USD' as const });
const order = (id: string, state: AddonOrderDetail['state'], over: Partial<AddonOrderDetail> = {}): AddonOrderDetail => ({
  id,
  sku: 'esim-il-5gb-30d',
  kind: 'esim',
  title: `Plan ${id}`,
  state,
  price: usd('1500'),
  creditApplied: usd('0'),
  charged: usd('1500'),
  createdAt: '2026-11-01T09:00:00Z',
  updatedAt: '2026-11-01T09:00:00Z',
  ...over,
});

async function open(list: () => Promise<AddonOrderPage>, locale: Locale = 'en') {
  const router = memoryRouter('/club');
  router.push('/club/orders');
  const model = createOrdersModel({ club: { listAddonOrders: list } as unknown as ClubApi, router });
  render(
    <LocaleProvider value={locale}>
      <RouterProvider value={router}>
        <OrdersView model={model} />
      </RouterProvider>
    </LocaleProvider>,
  );
  await act(async () => undefined);
  return { router };
}
const text = (id: string) => (screen.getByTestId(id).textContent ?? '').replace(/[\u2066-\u2069]/g, '');
const spoken = (id: string) => (screen.getByTestId(id).getAttribute('aria-label') ?? '').replace(/[\u2066-\u2069]/g, '');
const tap = (id: string) => act(async () => void fireEvent.click(screen.getByTestId(id)));
const retry = (locale: Locale) => act(async () => void fireEvent.click(screen.getByRole('button', { name: t('common.retry', locale) })));

describe.each(['en', 'he'] as const)('order history in %s (T-1838)', (locale) => {
  const sum = locale === 'he' ? '15.00\u00a0$' : '$15.00';

  it('shows each order with its title, amount and state, and reads the state out', async () => {
    await open(async () => ({ items: [order('o2', 'fulfilled'), order('o1', 'refunded')] }), locale);
    expect(document.body.textContent).toContain(t('orders.title', locale));
    expect(text('order-o2')).toContain('Plan o2');
    expect(text('order-o2')).toContain(t('orders.state.ready', locale));
    expect(text('order-o2')).toContain(`−${sum}`);
    expect(text('order-o1')).toContain(t('orders.state.refunded', locale, { amount: `+${sum}` }));
    expect(spoken('order-o2')).toContain(t('orders.state.ready', locale));
    expect(spoken('order-o2')).toContain(`−${sum}`);
    // A row that opens nothing is no button: its words are read as they stand.
    expect(screen.getByTestId('order-o1').getAttribute('role')).toBeNull();
    expect(screen.getAllByRole('button').map((b) => b.getAttribute('data-testid'))).toEqual(['order-o2']);
  });

  it('a row opens its screen', async () => {
    const { router } = await open(async () => ({ items: [order('o2', 'fulfilled'), order('o1', 'charged')] }), locale);
    await tap('order-o2');
    expect(router.current()).toBe('/club/esim/usage?order=o2');
    await tap('order-o1');
    expect(router.current()).toBe('/club/esim/install?order=o1');
  });

  it('a failed read offers Try again, and a failed next page keeps the rows', async () => {
    const pages: (AddonOrderPage | Error)[] = [new Error('down'), { items: [order('o2', 'fulfilled')], nextCursor: 'b' }, new Error('down'), { items: [order('o1', 'fulfilled')] }];
    await open(async () => {
      const next = pages.shift()!;
      if (next instanceof Error) throw next;
      return next;
    }, locale);
    expect(document.body.textContent).toContain(t('common.error.generic', locale));
    await retry(locale);
    await tap('orders-more');
    expect(document.body.textContent).toContain(t('common.error.generic', locale));
    expect(screen.getByTestId('order-o2')).toBeTruthy();
    await retry(locale);
    expect(screen.getByTestId('order-o1')).toBeTruthy();
    expect(screen.getByTestId('order-o2')).toBeTruthy();
    expect(screen.queryByTestId('orders-more')).toBeNull();
  });

  it('says when there is none, and leads to the add-ons', async () => {
    const { router } = await open(async () => ({ items: [] }), locale);
    expect(document.body.textContent).toContain(t('orders.empty.title', locale));
    expect(document.body.textContent).toContain(t('orders.empty.body', locale));
    expect(screen.getByTestId('orders-addons').textContent).toBe(locale === 'he' ? 'לתוספות' : 'See the add-ons');
    await tap('orders-addons');
    expect(router.history).toEqual(['/club']);
  });

  it('the hub links to the history once there is an order', async () => {
    const router = memoryRouter('/club');
    const club = { getCapabilities: async () => ({ features: {}, entitlements: {} }), listAddonOrders: async () => ({ items: [order('o1', 'fulfilled')] }) } as unknown as ClubApi;
    render(
      <LocaleProvider value={locale}>
        <RouterProvider value={router}>
          <ClubHubView model={createHubModel({ club, router })} />
        </RouterProvider>
      </LocaleProvider>,
    );
    await act(async () => undefined);
    expect(text('hub-orders')).toContain(t('orders.title', locale));
    expect(document.body.textContent).not.toContain(t('hub.nothing.title', locale));
    await tap('hub-orders');
    expect(router.current()).toBe('/club/orders');
  });
});

describe('the hub with no order (T-1838)', () => {
  it('draws no link to the history', async () => {
    const router = memoryRouter('/club');
    const club = { getCapabilities: async () => ({ features: {}, entitlements: {} }), listAddonOrders: async () => ({ items: [] }) } as unknown as ClubApi;
    render(
      <RouterProvider value={router}>
        <ClubHubView model={createHubModel({ club, router })} />
      </RouterProvider>,
    );
    await act(async () => undefined);
    expect(screen.queryByTestId('hub-orders')).toBeNull();
    expect(document.body.textContent).toContain(t('hub.nothing.title', 'en'));
  });
});

describe('order history while reading (T-1838)', () => {
  it('shows a skeleton', async () => {
    await open(() => new Promise(() => undefined));
    expect(screen.getByTestId('skeleton')).toBeTruthy();
  });
});

describe.each(['en', 'he'] as const)('TST-MKT-001 an order not paid in %s (T-2208)', (locale) => {
  it('reads as not paid; on its way is only for a paid one', async () => {
    await open(async () => ({ items: [order('o2', 'created', { charged: usd('0') }), order('o1', 'charged')] }), locale);
    expect(text('order-o2')).toContain(t('orders.state.notPaid', locale));
    expect(text('order-o2')).not.toContain(t('orders.state.onItsWay', locale));
    expect(spoken('order-o2')).toContain(t('orders.state.notPaid', locale));
    expect(text('order-o1')).toContain(t('orders.state.onItsWay', locale));
  });
});
