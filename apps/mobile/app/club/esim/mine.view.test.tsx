// @vitest-environment jsdom
// TST-ESIM-001 (T-1837, REQ-ESIM-001, REQ-ESIM-003): the My eSIMs screen in English and Hebrew.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { AddonOrderDetail, AddonOrderPage, ClubApi } from '../../../src/api.ts';
import { LocaleProvider, t, type Locale } from '../../../src/i18n.ts';
import { memoryRouter, RouterProvider } from '../../../src/navigation.ts';
import { createMineModel } from './mine.model.ts';
import { EsimMineView } from './mine.tsx';

afterEach(cleanup);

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
const usage = (usedMb: number, expiresAt: string) => ({ usedMb, totalMb: 5120, leftPct: 0, expiresAt, polledAt: '2026-11-01T08:00:00Z' });

async function open(list: () => Promise<AddonOrderPage>, locale: Locale = 'en') {
  const router = memoryRouter('/club');
  router.push('/club/esim/mine');
  const model = createMineModel({ club: { listAddonOrders: list } as unknown as ClubApi, router, now: () => new Date('2026-11-01T09:00:00Z') });
  render(
    <LocaleProvider value={locale}>
      <RouterProvider value={router}>
        <EsimMineView model={model} />
      </RouterProvider>
    </LocaleProvider>,
  );
  await act(async () => undefined);
  return { router };
}
const text = (id: string) => screen.getByTestId(id).textContent ?? '';
const tap = (id: string) => act(async () => void fireEvent.click(screen.getByTestId(id)));

describe.each(['en', 'he'] as const)('My eSIMs in %s (T-1837)', (locale) => {
  it('shows each plan with its state, the data left and the days left', async () => {
    const items = [
      order('o1', 'fulfilling'),
      order('o2', 'fulfilled', { usage: usage(4096, '2026-11-05T09:00:00Z') }),
      order('o3', 'fulfilled'),
      order('o4', 'fulfilled', { usage: usage(0, '2026-10-01T09:00:00Z') }),
      order('o5', 'fulfilled', { usage: usage(0, '2026-11-01T09:00:01Z') }),
      order('o6', 'refunded'),
    ];
    await open(async () => ({ items }), locale);
    expect(document.body.textContent).toContain(t('esim.mine.title', locale));
    expect(text('esim-mine-o1')).toContain(`Plan o1${t('esim.mine.preparing', locale)}`);
    const left = `\u2068${t('usage.remaining', locale, { gb: 1, total: 5 })}\u2069`;
    expect(text('esim-mine-o2')).toContain(`${t('esim.mine.ready', locale)} · ${left} · ${t('usage.daysLeft', locale, { days: 4 })}`);
    expect(text('esim-mine-o3')).toContain(`${t('esim.mine.ready', locale)} · ${t('usage.pending', locale)}`);
    expect(text('esim-mine-o4')).toContain(t('usage.expired', locale));
    expect(text('esim-mine-o4')).not.toContain(t('esim.mine.ready', locale));
    expect(text('esim-mine-o5')).toContain(t('usage.daysLeft', locale, { days: 1 }));
    expect(screen.queryByTestId('esim-mine-o6')).toBeNull();
  });

  it('a row opens its usage, and one on its way opens the install screen', async () => {
    const { router } = await open(async () => ({ items: [order('o1', 'fulfilled'), order('o2', 'charged')] }), locale);
    await tap('esim-mine-o1');
    expect(router.current()).toBe('/club/esim/usage?order=o1');
    await tap('esim-mine-o2');
    expect(router.current()).toBe('/club/esim/install?order=o2');
  });

  it('reads, then offers the plans when there is none', async () => {
    const { router } = await open(async () => ({ items: [] }), locale);
    expect(document.body.textContent).toContain(t('esim.mine.empty.title', locale));
    expect(document.body.textContent).toContain(t('esim.mine.empty.body', locale));
    await tap('esim-mine-plans');
    expect(router.current()).toBe('/club/esim');
  });

  it('a failed read offers Try again', async () => {
    let reads = 0;
    await open(async () => {
      if (++reads === 1) throw new Error('down');
      return { items: [order('o1', 'fulfilled')] };
    }, locale);
    expect(document.body.textContent).toContain(t('common.error.generic', locale));
    expect(screen.queryByTestId('skeleton')).toBeNull();
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: t('common.retry', locale) })));
    expect(screen.getByTestId('esim-mine-o1')).toBeTruthy();
  });

  it('shows the next page under the first, and retries it where it failed', async () => {
    const pages: (AddonOrderPage | Error)[] = [{ items: [order('o2', 'fulfilled')], nextCursor: 'b' }, new Error('down'), { items: [order('o1', 'fulfilled')] }];
    await open(async () => {
      const next = pages.shift()!;
      if (next instanceof Error) throw next;
      return next;
    }, locale);
    await tap('esim-mine-more');
    expect(document.body.textContent).toContain(t('common.error.generic', locale));
    expect(screen.getByTestId('esim-mine-o2')).toBeTruthy();
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: t('common.retry', locale) })));
    expect(screen.getByTestId('esim-mine-o1')).toBeTruthy();
    expect(screen.getByTestId('esim-mine-o2')).toBeTruthy();
    expect(screen.queryByTestId('esim-mine-more')).toBeNull();
  });
});

describe('My eSIMs while reading (T-1837)', () => {
  it('shows a skeleton', async () => {
    await open(() => new Promise(() => undefined));
    expect(screen.getByTestId('skeleton')).toBeTruthy();
    expect(screen.queryByTestId('esim-mine-plans')).toBeNull();
  });
});
