// @vitest-environment jsdom
// T-1695: the identity banner on Home shows only while the identity surface answers. A status read that answers FEATURE_OFF
// leaves no banner (and no "Verify now" action) in English and Hebrew; an answered status keeps its banner.
import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import type { Account, CardsApi, KycApi, StatusApi, WalletApi } from '../../src/api.ts';
import { LocaleProvider, type Locale } from '../../src/i18n.ts';
import { memoryRouter, RouterProvider } from '../../src/navigation.ts';
import { createHomeModel } from './home.model.ts';
import { HomeView } from './home.tsx';

afterEach(cleanup);

const acc: Account = { id: 'a1', currency: 'USD', settled: { minor: '0', currency: 'USD' }, holds: { minor: '0', currency: 'USD' }, available: { minor: '0', currency: 'USD' } };
const wallet = { async listAccounts() { return { items: [acc] }; }, async listTransactions() { return { items: [] }; } } as unknown as WalletApi;
const cards = { async listCards() { return { items: [] }; } } as unknown as CardsApi;
const kycThat = (status: () => Promise<unknown>): KycApi => ({ status, async start() { throw new Error('not here'); } }) as unknown as KycApi;
const featureOff = () => Promise.reject(Object.assign(new Error('FEATURE_OFF'), { code: 'FEATURE_OFF', status: 404 }));

async function mount(locale: Locale, kyc: KycApi) {
  const router = memoryRouter();
  // The wallet is on, so the identity banner is not hidden by the money posture (T-1696): only the identity read decides here.
  const status = { get: async () => ({ capabilities: { wallet: 'ok', p2p: 'off', fx: 'off', card: 'off', payouts: 'off' } }) } as unknown as StatusApi;
  const model = createHomeModel({ wallet, kyc, cards, status, router, now: () => new Date('2026-12-19T09:00:00Z'), locale });
  render(
    <RouterProvider value={router}>
      <LocaleProvider value={locale}>
        <HomeView model={model} />
      </LocaleProvider>
    </RouterProvider>,
  );
  await act(async () => undefined);
}

describe('Home identity banner (T-1695)', () => {
  for (const locale of ['en', 'he'] as const) {
    it(`${locale}: FEATURE_OFF on the status read leaves no banner`, async () => {
      await mount(locale, kycThat(featureOff));
      expect(screen.queryByTestId('home-kyc')).toBeNull();
    });

    it(`${locale}: an answered status keeps its banner`, async () => {
      await mount(locale, kycThat(async () => ({ status: 'pending' })));
      expect(screen.getByTestId('home-kyc')).toBeTruthy();
    });
  }
});
