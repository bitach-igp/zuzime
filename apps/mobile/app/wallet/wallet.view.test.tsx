// @vitest-environment jsdom
// TST-WAL-008 the wallet's screens in English and Hebrew. T-1773: a card purchase shows its category in the app's words and its
// country by name; a value that is not a known category or a country code is not shown, and merchant text is drawn as text.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ApiProvider, type Account, type Api, type CardsApi, type KycApi, type ServiceStatus, type StatusApi, type Transaction, type WalletApi } from '../../src/api.ts';
import { COPY, LocaleProvider, type Locale } from '../../src/i18n.ts';
import { memoryRouter, ParamsProvider, RouterProvider } from '../../src/navigation.ts';
import { memorySession, SessionProvider } from '../../src/session.ts';
import { createHomeModel } from '../(tabs)/home.model.ts';
import { WalletView } from './index.tsx';
import TransactionScreen from './transaction.tsx';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const ils = (minor: string) => ({ minor, currency: 'ILS' as const });
const PURSE: Account = { id: 'a1', currency: 'ILS', settled: ils('60000'), holds: ils('0'), available: ils('60000') };
const CARD: Transaction = { id: 'row', kind: 'card', direction: 'out', amount: ils('1200'), at: '2026-11-10T08:00:00Z', state: 'settled', mcc: '5812', country: 'IL', category: 'food_drink' };
const { mcc: _mcc, country: _country, category: _category, ...BARE } = CARD;

/** The transaction screen on a purse that holds this one row. */
async function open(locale: Locale, row: Transaction) {
  const offAll = new Proxy({}, { get: () => () => Promise.reject(Object.assign(new Error('FEATURE_OFF'), { code: 'FEATURE_OFF', status: 404 })) });
  const wallet = { listAccounts: async () => ({ items: [PURSE] }), listTransactions: async () => ({ items: [row] }) };
  const api = new Proxy({ wallet, kyc: { status: async () => ({ status: 'approved', approvedTier: 'T2' }) }, cards: { listCards: async () => ({ items: [] }) } } as Record<string, unknown>, {
    get: (target, name) => target[name as string] ?? offAll,
  }) as unknown as Api;
  render(
    <ApiProvider value={api}>
      <SessionProvider value={memorySession('d')}>
        <RouterProvider value={memoryRouter()}>
          <LocaleProvider value={locale}>
            <ParamsProvider value={{ id: 'row', account: 'a1' }}>
              <TransactionScreen />
            </ParamsProvider>
          </LocaleProvider>
        </RouterProvider>
      </SessionProvider>
    </ApiProvider>,
  );
  await act(async () => void (await new Promise((r) => setTimeout(r, 0))));
  return screen.getByTestId('screen-tx');
}
const shown = (id: string) => screen.queryByTestId(id)?.textContent;

describe.each([
  ['en', 'Food and drink', 'Israel'],
  ['he', 'אוכל ושתייה', 'ישראל'],
] as const)('TransactionView card purchase (T-1773) (%s)', (locale, category, country) => {
  const labels = [COPY[locale]['tx.category'], COPY[locale]['tx.country']] as const;

  it('shows the category and the country in the words of the language, each under its label', async () => {
    const all = await open(locale, CARD);
    expect([shown('tx-category'), shown('tx-country')]).toEqual([category, country]);
    expect(all.textContent).toContain(`${labels[0]}${category}${labels[1]}${country}`);
  });

  it.each(['QQ', 'ZZ'])('a country code without a name (%s) is shown as the code', async (code) => {
    await open(locale, { ...CARD, country: code });
    expect(shown('tx-country')).toBe(code);
  });

  it('where the platform has no country names, the app names Israel and the United States itself and shows another by its code', async () => {
    vi.stubGlobal('Intl', Object.create(Intl, { DisplayNames: { value: undefined } }));
    for (const [code, name] of [['IL', country], ['US', COPY[locale]['tx.country.US']], ['FR', 'FR']]) {
      await open(locale, { ...CARD, country: code! });
      expect([shown('tx-category'), shown('tx-country')]).toEqual([category, name]);
      cleanup();
    }
  });

  it('one without the other shows only its own label', async () => {
    const all = await open(locale, { ...BARE, category: 'other' });
    expect(shown('tx-category')).toBe(COPY[locale]['member.category.other']);
    expect(all.textContent).not.toContain(labels[1]);
  });

  it('a value that is not a known category or a country code is not shown, nor its label', async () => {
    for (const [word, code] of [['<b>gifts</b>', '<i>Israel</i>'], ['toString', 'Il'], ['', ''], ['gifts', 'ISR']]) {
      const all = await open(locale, { ...CARD, category: word as NonNullable<Transaction['category']>, country: code! });
      expect([shown('tx-category'), shown('tx-country')], `${word} ${code}`).toEqual([undefined, undefined]);
      for (const text of [...labels, 'member.category', 'gifts', 'ISR']) expect(all.textContent).not.toContain(text);
      cleanup();
    }
  });

  it('a row with neither, and a load whatever it carries, show neither label', async () => {
    for (const row of [BARE, { ...CARD, kind: 'load', direction: 'in' }] as Transaction[]) {
      const all = await open(locale, row);
      for (const label of labels) expect(all.textContent, row.kind).not.toContain(label);
      cleanup();
    }
  });

  it('what the merchant sent is still drawn as plain text', async () => {
    const all = await open(locale, { ...CARD, counterparty: '<b>Café</b> {code}', untrusted: { merchant: '<i>Nimrod</i>' } });
    // Each in its own run, so a merchant's words cannot reorder the line around them (T-1951).
    expect(shown('tx-counterparty')).toBe('\u2068<b>Café</b> {code}\u2069');
    expect(shown('tx-untrusted')).toBe(`${COPY[locale]['tx.details']}\u2066merchant: \u2068<i>Nimrod</i>\u2069\u2069`);
    expect(all.querySelector('b, i')).toBeNull();
  });
});

describe.each(['en', 'he'] as const)('no dead ends on the wallet screens (T-1278, TST-WAL-008) (%s)', (locale) => {
  const copy = COPY[locale];
  const tick = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));
  const press = async (id: string) => {
    await act(async () => void fireEvent.click(screen.getByTestId(id)));
    await tick();
  };
  const status = (wallet: 'ok' | 'degraded' | 'off') => ({ get: async () => ({ capabilities: { wallet, card: 'off', p2p: 'off', fx: 'off', payouts: 'off' }, features: {} }) as unknown as ServiceStatus }) as StatusApi;
  /** A purse whose activity read fails until `up` is called. */
  function purse() {
    let down = true;
    const wallet = {
      listAccounts: async () => ({ items: [PURSE] }),
      listTransactions: async () => {
        if (down) throw Object.assign(new Error('down'), { code: 'PROVIDER_UNAVAILABLE', status: 503 });
        return { items: [CARD] };
      },
    } as unknown as WalletApi;
    return { wallet, up: () => void (down = false) };
  }

  async function list(wallet: 'ok' | 'degraded' | 'off') {
    const p = purse();
    const model = createHomeModel({ wallet: p.wallet, kyc: { status: async () => ({ status: 'approved', approvedTier: 'T2' }) } as unknown as KycApi, cards: { listCards: async () => ({ items: [] }) } as unknown as CardsApi, status: status(wallet), router: memoryRouter(), now: () => new Date('2026-11-10T12:00:00Z'), locale });
    render(
      <RouterProvider value={memoryRouter()}>
        <LocaleProvider value={locale}>
          <WalletView model={model} accountId="a1" />
        </LocaleProvider>
      </RouterProvider>,
    );
    await tick();
    return p;
  }

  async function detail(wallet: 'ok' | 'off') {
    const p = purse();
    const offAll = new Proxy({}, { get: () => () => Promise.reject(Object.assign(new Error('FEATURE_OFF'), { code: 'FEATURE_OFF', status: 404 })) });
    const api = new Proxy({ wallet: p.wallet, status: status(wallet), kyc: { status: async () => ({ status: 'approved', approvedTier: 'T2' }) }, cards: { listCards: async () => ({ items: [] }) } } as Record<string, unknown>, {
      get: (target, name) => target[name as string] ?? offAll,
    }) as unknown as Api;
    render(
      <ApiProvider value={api}>
        <SessionProvider value={memorySession('d')}>
          <RouterProvider value={memoryRouter()}>
            <LocaleProvider value={locale}>
              <ParamsProvider value={{ id: 'row', account: 'a1' }}>
                <TransactionScreen />
              </ParamsProvider>
            </LocaleProvider>
          </RouterProvider>
        </SessionProvider>
      </ApiProvider>,
    );
    await tick();
    return p;
  }

  /** A failed read does not look like an empty wallet. */
  const notEmpty = () => {
    const text = screen.getByTestId('screen-wallet').textContent;
    expect(text).toContain(locale === 'en' ? 'Activity not shown' : 'הפעילות לא מוצגת');
    expect(text).not.toContain(copy['wallet.empty.title']);
  };

  it.each(['ok', 'degraded'] as const)('activity that could not be read has Try again, and no search or filters over nothing (wallet %s)', async (wallet) => {
    const p = await list(wallet);
    expect(screen.getByTestId('screen-wallet').textContent).toContain(copy['home.unavailable']);
    notEmpty();
    for (const id of ['wallet-search', 'wallet-filters']) expect(screen.queryByTestId(id), id).toBeNull();
    p.up();
    await press('wallet-unread-retry');
    for (const id of ['wallet-tx-row', 'wallet-search', 'wallet-filters']) expect(screen.getByTestId(id), id).toBeTruthy();
    expect(screen.queryByTestId('wallet-unread-retry')).toBeNull();
  });

  it('with the wallet off there is no Try again', async () => {
    await list('off');
    expect(screen.getByTestId('screen-wallet').textContent).toContain(copy['home.unavailable']);
    notEmpty();
    expect(screen.queryByTestId('wallet-unread-retry')).toBeNull();
  });

  it('a transaction that could not be read has Try again, which shows it', async () => {
    const p = await detail('ok');
    expect(screen.getByTestId('screen-tx-missing').textContent).toContain(copy['common.error.generic']);
    p.up();
    await press('tx-retry');
    expect(screen.getByTestId('screen-tx').textContent).toContain(copy['tx.category']);
    expect(screen.queryByTestId('screen-tx-missing')).toBeNull();
  });

  it('with the wallet off a transaction says activity is not available, with Back and no Try again', async () => {
    await detail('off');
    const missing = screen.getByTestId('screen-tx-missing').textContent!;
    expect(missing).toContain(copy['home.unavailable']);
    expect(missing).toContain(copy['common.back']);
    expect(missing).not.toContain(copy['common.error.generic']);
    expect(screen.queryByTestId('tx-retry')).toBeNull();
  });

  it('the empty list names no kind of activity that may be off', () => {
    expect(copy['wallet.empty.body']).toBe(locale === 'en' ? 'Money coming in and going out shows up here.' : 'כסף שנכנס ויוצא מופיע כאן.');
  });
});
