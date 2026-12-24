// @vitest-environment jsdom
// T-1947 (REQ-UX-001, REQ-WAL-008, TST-WAL-008): the wallet's rows have Home's icons and words, under day titles; with two purses a
// control picks one; the chosen filter is spoken as selected.
import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { Account, CardsApi, KycApi, Transaction, WalletApi } from '../../src/api.ts';
import { COPY, LocaleProvider, type Locale } from '../../src/i18n.ts';
import { memoryRouter, RouterProvider } from '../../src/navigation.ts';
import { createHomeModel, FILTERS } from '../(tabs)/home.model.ts';
import { ApiProvider, type Api } from '../../src/api.ts';
import { NowProvider } from '../../src/clock.ts';
import { ParamsProvider } from '../../src/navigation.ts';
import { memorySession, SessionProvider } from '../../src/session.ts';
import { WalletView } from './index.tsx';
import TransactionScreen from './transaction.tsx';

afterEach(cleanup);

const at = (d: number, h: number, min = 0) => new Date(2026, 10, d, h, min).toISOString();
const acc = (id: string, currency: 'ILS' | 'USD'): Account => ({ id, currency, settled: { minor: '5000', currency }, holds: { minor: '0', currency }, available: { minor: '5000', currency } });
const COFFEE: Transaction = { id: 'c', kind: 'card', mcc: '5814', direction: 'out', amount: { minor: '1800', currency: 'ILS' }, at: at(10, 9, 12), state: 'pending', counterparty: 'Corner Coffee' };
const TRAIN: Transaction = { id: 't', kind: 'card', mcc: '4111', direction: 'out', amount: { minor: '900', currency: 'ILS' }, at: at(8, 7, 30), state: 'settled', counterparty: 'Train' };
const MOM: Transaction = { id: 'm', kind: 'load', direction: 'in', amount: { minor: '25000', currency: 'USD' }, at: at(9, 18, 0), state: 'settled', counterparty: 'From Mom' };

async function mount(locale: Locale = 'en', opts: { accountId?: string | null; accounts?: Account[]; fail?: string } = {}) {
  const calls: string[] = [];
  const router = memoryRouter();
  const wallet = {
    listAccounts: async () => ({ items: opts.accounts ?? [acc('usd', 'USD'), acc('ils', 'ILS')] }),
    listTransactions: async (id: string) => {
      calls.push(id);
      if (opts.fail === id) throw Object.assign(new Error('down'), { code: 'INTERNAL', status: 500 });
      return { items: id === 'ils' ? [COFFEE, TRAIN] : [MOM] };
    },
  } as unknown as WalletApi;
  const model = createHomeModel({
    wallet,
    kyc: { status: async () => ({ status: 'approved', approvedTier: 'T2' }) } as unknown as KycApi,
    cards: { listCards: async () => ({ items: [] }) } as unknown as CardsApi,
    router,
    now: () => new Date(2026, 10, 10, 15),
    locale,
  });
  const accountId = opts.accountId === undefined ? 'ils' : (opts.accountId ?? undefined);
  render(
    <RouterProvider value={router}>
      <LocaleProvider value={locale}>
        <WalletView model={model} accountId={accountId} />
      </LocaleProvider>
    </RouterProvider>,
  );
  await act(async () => void (await new Promise((r) => setTimeout(r, 0))));
  return { model, router, calls };
}
const press = (id: string) => act(async () => void fireEvent.click(screen.getByTestId(id)));
const text = (id: string) => screen.getByTestId(id).textContent ?? '';

describe.each(['en', 'he'] as const)('the wallet (%s)', (locale) => {
  const copy = COPY[locale];

  it('writes a row with its icon, the state and the time only, and the signed amount', async () => {
    await mount(locale);
    const row = screen.getByTestId('wallet-tx-c');
    expect(row.textContent).toContain(`${copy['tx.state.pending']} · 9:12`);
    expect(row.textContent).not.toContain(copy['wallet.day.today']);
    expect(row.textContent).toContain(locale === 'he' ? '\u2066−18.00\u00a0₪\u2069' : '\u2066−₪18.00\u2069');
    expect(row.getAttribute('aria-label')).toContain(locale === 'he' ? '−18.00\u00a0₪' : '−₪18.00');
    expect(row.querySelector('[data-icon="coffee"], svg')).toBeTruthy();
  });

  it('puts the day titles outside the cards', async () => {
    await mount(locale);
    const heads = screen.getAllByRole('heading').map((h) => h.textContent);
    expect(heads).toContain(copy['wallet.day.today']);
    const card = screen.getByTestId('wallet-tx-c').parentElement!;
    expect(card.textContent).not.toContain(copy['wallet.day.today']);
  });

  it('speaks the chosen filter as selected, with no written mark', async () => {
    await mount(locale);
    const chosen = () => FILTERS.filter((f) => screen.getByTestId(`wallet-filter-${f}`).getAttribute('aria-pressed') === 'true');
    expect(chosen()).toEqual(['all']);
    await press('wallet-filter-card');
    expect(chosen()).toEqual(['card']);
    expect(text('screen-wallet')).not.toContain('✓');
    for (const f of FILTERS) expect(screen.getByTestId(`wallet-filter-${f}`).getAttribute('aria-pressed')).toBe(String(f === 'card'));
  });
});

describe('the wallet with two purses', () => {
  it('shows the purse in the address first, and a pick on the control shows the other, keeping filter and search', async () => {
    const { model, router, calls } = await mount('en', { accountId: 'usd' });
    expect(screen.getByTestId('wallet-purse-USD').getAttribute('aria-checked')).toBe('true');
    expect(screen.getByTestId('wallet-tx-m')).toBeTruthy();
    expect(screen.queryByTestId('wallet-tx-c')).toBeNull();
    await press('wallet-filter-card');
    await act(async () => model.setQuery('coffee'));
    await press('wallet-purse-ILS');
    expect(screen.getByTestId('wallet-tx-c')).toBeTruthy();
    expect(screen.queryByTestId('wallet-tx-t')).toBeNull();
    expect(screen.queryByTestId('wallet-tx-m')).toBeNull();
    expect(model.store.get()).toMatchObject({ filter: 'card', query: 'coffee' });
    expect([...calls].sort()).toEqual(['ils', 'usd']);
    await press('wallet-tx-c');
    expect(router.current()).toBe('/wallet/transaction?id=c&account=ils');
  });

  it('opens the first purse when the address has none, and has no control with one purse', async () => {
    await mount('en', { accountId: null });
    expect(screen.getByTestId('wallet-purse-ILS').getAttribute('aria-checked')).toBe('true');
    cleanup();
    await mount('en', { accounts: [acc('ils', 'ILS')] });
    expect(screen.queryByTestId('wallet-purse-ILS')).toBeNull();
    expect(screen.getByTestId('wallet-tx-c')).toBeTruthy();
  });

  it('a purse that could not be read says so, and the other still shows', async () => {
    await mount('en', { accountId: 'usd', fail: 'usd' });
    expect(text('screen-wallet')).toContain(COPY.en['home.unavailable']);
    expect(text('screen-wallet')).not.toContain(COPY.en['wallet.empty.body']);
    await press('wallet-purse-ILS');
    expect(screen.getByTestId('wallet-tx-c')).toBeTruthy();
    expect(text('screen-wallet')).not.toContain(COPY.en['home.unavailable']);
  });
});

describe('a row opens its own purse\'s transaction', () => {
  it('a conversion opened for the dollar purse shows the dollars, never the shekels on the way', async () => {
    const off = () => Promise.reject(Object.assign(new Error('FEATURE_OFF'), { code: 'FEATURE_OFF', status: 404 }));
    const offAll = new Proxy({}, { get: () => off });
    const conversion = (currency: 'ILS' | 'USD', minor: string) => ({ ...COFFEE, id: 'x', kind: 'fx', amount: { minor, currency }, state: 'settled' });
    let dollars: (() => void) | undefined;
    const api = new Proxy(
      {
        wallet: {
          listAccounts: async () => ({ items: [acc('ils', 'ILS'), acc('usd', 'USD')] }),
          listTransactions: async (id: string) => {
            if (id === 'ils') return { items: [conversion('ILS', '37000')] };
            await new Promise<void>((r) => (dollars = r));
            return { items: [conversion('USD', '10000')] };
          },
        },
        kyc: { status: async () => ({ status: 'approved', approvedTier: 'T2' }) },
        cards: { listCards: async () => ({ items: [] }) },
      } as Record<string, unknown>,
      { get: (target, name) => target[name as string] ?? offAll },
    ) as unknown as Api;
    render(
      <ApiProvider value={api}>
        <SessionProvider value={memorySession('d')}>
          <NowProvider value={() => new Date(2026, 10, 10, 15)}>
            <RouterProvider value={memoryRouter()}>
              <LocaleProvider value="en">
                <ParamsProvider value={{ id: 'x', account: 'usd' }}>
                  <TransactionScreen />
                </ParamsProvider>
              </LocaleProvider>
            </RouterProvider>
          </NowProvider>
        </SessionProvider>
      </ApiProvider>,
    );
    await act(async () => void (await new Promise((r) => setTimeout(r, 0))));
    expect(document.body.textContent).not.toContain('₪');
    await act(async () => void dollars!());
    await act(async () => void (await new Promise((r) => setTimeout(r, 0))));
    expect(screen.getByTestId('screen-tx').textContent).toContain('$100.00');
    expect(document.body.textContent).not.toContain('₪');
  });
});

describe.each(['en', 'he'] as const)('the wallet with nothing to list (%s)', (locale) => {
  const copy = COPY[locale];
  const none = () => {
    for (const id of ['wallet-search', 'wallet-filter-all', 'wallet-purse-ILS', 'wallet-more']) expect(screen.queryByTestId(id), id).toBeNull();
  };

  it('with the balances unread it says so and tries again', async () => {
    let down = true;
    const wallet = { listAccounts: async () => (down ? Promise.reject(Object.assign(new Error('down'), { status: 503 })) : { items: [acc('ils', 'ILS')] }), listTransactions: async () => ({ items: [COFFEE] }) } as unknown as WalletApi;
    const model = createHomeModel({ wallet, kyc: { status: async () => ({ status: 'none' }) } as unknown as KycApi, cards: { listCards: async () => ({ items: [] }) } as unknown as CardsApi, router: memoryRouter(), now: () => new Date(2026, 10, 10, 15), locale });
    render(
      <RouterProvider value={memoryRouter()}>
        <LocaleProvider value={locale}>
          <WalletView model={model} accountId={undefined} />
        </LocaleProvider>
      </RouterProvider>,
    );
    await act(async () => void (await new Promise((r) => setTimeout(r, 0))));
    expect(text('screen-wallet-error')).toContain(copy['common.error.unavailable']);
    none();
    down = false;
    await press('wallet-retry');
    await act(async () => void (await new Promise((r) => setTimeout(r, 0))));
    expect(screen.getByTestId('wallet-tx-c')).toBeTruthy();
  });

  it('with no purse it shows the empty state, and no search or filters', async () => {
    await mount(locale, { accounts: [], accountId: null });
    expect(text('screen-wallet')).toContain(copy['wallet.empty.title']);
    expect(text('screen-wallet')).toContain(copy['wallet.empty.body']);
    none();
  });
});

describe.each(['en', 'he'] as const)('the wallet\'s filters (T-1953, TST-UX-001) (%s)', (locale) => {
  it('are chips in one row that scrolls sideways, each at least 44 points, the chosen one spoken and checked', async () => {
    await mount(locale);
    const row = screen.getByTestId('wallet-filters');
    const style = getComputedStyle(row);
    expect([style.overflowX, style.overflowY]).toEqual(['auto', 'hidden']);
    const chips = FILTERS.map((f) => screen.getByTestId(`wallet-filter-${f}`));
    const track = chips[0]!.parentElement!;
    expect(row.contains(track)).toBe(true);
    expect(getComputedStyle(track).flexDirection).toBe('row');
    expect(chips.every((c) => c.parentElement === track)).toBe(true);
    for (const [i, chip] of chips.entries()) {
      expect(parseFloat(getComputedStyle(chip).minHeight)).toBeGreaterThanOrEqual(44);
      expect(chip.getAttribute('role')).toBe('button');
      expect(chip.getAttribute('aria-label')).toBe(COPY[locale][`wallet.filter.${FILTERS[i]!}`]);
    }
    await press('wallet-filter-fx');
    expect(chips.map((c) => c.querySelectorAll('img').length)).toEqual(FILTERS.map((f) => (f === 'fx' ? 1 : 0)));
  });
});
