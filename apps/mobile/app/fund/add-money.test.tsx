// @vitest-environment jsdom
// T-0524 screen smoke test through react-native-web: each state of P07 renders (form, the club-rate
// quote, ACH with its notice, the receipt settled, held and processing, an error), in English and Hebrew.
// Behaviour lives in add-money.model.test.ts.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FundApi, FundMember, Load } from '../../src/api.ts';
import { recordingOpener } from '../../src/linking.ts';
import { COPY, LocaleProvider, type Locale } from '../../src/i18n.ts';
import { memoryRouter, RouterProvider } from '../../src/navigation.ts';
import { ApiProvider, type Api } from '../../src/api.ts';
import { OpenerProvider } from '../../src/linking.ts';
import { SessionProvider, memorySession } from '../../src/session.ts';
import { NowProvider } from '../../src/clock.ts';
import { pendingLoad } from '../../src/pending-load.ts';
import { createPendingLoadStore, type PendingLoadStore } from '../../src/pending-load.ts';
import { createAddMoneyModel } from './add-money.model.ts';
import AddMoneyScreen, { AddMoneyView } from './add-money.tsx';

const NOW = new Date('2026-11-01T09:00:00Z');

const router = memoryRouter('/fund/add-money');

function mount(load: Load | (() => Load), opts: { ach?: boolean; locale?: Locale; sheet?: false; members?: FundMember[]; pending?: PendingLoadStore; now?: () => Date } = {}) {
  const fund: FundApi = { members: async () => opts.members ?? [{ partyId: 'p1', self: true }], createLoad: async () => (typeof load === 'function' ? load() : load) };
  const model = createAddMoneyModel({
    fund,
    fx: { quote: async (i) => ({ quoteId: 'q', from: i.from, total: { minor: '37000', currency: 'ILS' }, markup: { minor: '278', currency: 'ILS' }, markupBps: 75, rate: '3.7000', rateVersion: 12, quotedAt: NOW.toISOString(), expiresAt: new Date(NOW.getTime() + 30_000).toISOString() }) },
    capabilities: async () => ({ features: { 'funding.ach': opts.ach ?? false } }),
    ...(opts.sheet === false ? {} : { paymentSheet: { present: async () => 'completed' as const } }),
    opener: recordingOpener(),
    newKey: () => 'k',
    now: opts.now ?? (() => NOW),
    ...(opts.pending ? { pending: opts.pending, partyId: () => 'p1' } : {}),
  });
  render(
    <LocaleProvider value={opts.locale ?? 'en'}>
      <RouterProvider value={router}>
        <AddMoneyView model={model} />
      </RouterProvider>
    </LocaleProvider>,
  );
  return model;
}

afterEach(cleanup);

describe('P07 add money screen (T-0524)', () => {
  it('shows the form, then the receipt with what was paid and credited', async () => {
    const model = mount({ id: 'l1', amount: { minor: '5000', currency: 'USD' }, state: 'settled' });
    await screen.findByTestId('fund-amount');
    expect(screen.queryByTestId('fund-method-ach')).toBeNull();
    await act(async () => model.setAmount('50'));
    expect(screen.getByTestId('fund-confirm').textContent).toContain('$50.00');
    await act(async () => model.confirm());
    expect(screen.getByTestId('fund-receipt-paid').textContent).toContain('$50.00');
    expect(screen.getByTestId('fund-receipt-credited').textContent).toContain('$50.00');
  });

  it('shows the club-rate quote for the other purse, with what lands and the rate version', async () => {
    const model = mount({ id: 'l1', amount: { minor: '10000', currency: 'USD' }, credited: { minor: '37000', currency: 'ILS' }, rateVersion: 12, state: 'settled' });
    await screen.findByTestId('fund-amount');
    await act(async () => model.setAmount('100'));
    await act(async () => model.setPurse('ILS'));
    const quote = screen.getByTestId('fund-quote-card').textContent!;
    expect(quote).toContain('370.00');
    expect(quote).toContain('version 12');
    await act(async () => model.confirm());
    expect(screen.getByTestId('fund-receipt-credited').textContent).toContain('370.00');
  });

  it('offers ACH while funding.ach is on, says it is held, and shows the release date on the receipt', async () => {
    const model = mount({ id: 'l1', amount: { minor: '5000', currency: 'USD' }, state: 'on_hold', holdUntil: '2026-11-04T00:00:00Z' }, { ach: true });
    await screen.findByTestId('fund-method-ach');
    await act(async () => model.setMethod('ach'));
    expect(screen.getByTestId('fund-ach-notice')).toBeTruthy();
    await act(async () => model.setAmount('50'));
    await act(async () => model.confirm());
    expect(screen.getByTestId('fund-receipt-hold').textContent).toContain('Nov');
  });

  it('shows processing after the payment sheet, and an error banner on a refusal', async () => {
    const model = mount({ id: 'l1', amount: { minor: '2500', currency: 'USD' }, state: 'requires_action', clientSecret: 's' });
    await screen.findByTestId('fund-amount');
    await act(async () => model.setAmount('abc'));
    await act(async () => model.confirm());
    expect(screen.getByTestId('fund-error')).toBeTruthy();
    await act(async () => model.setAmount('25'));
    await act(async () => model.confirm());
    expect(screen.getByTestId('fund-receipt-processing')).toBeTruthy();
  });

  it('links to auto-reload (T-0525)', async () => {
    mount({ id: 'l1', amount: { minor: '5000', currency: 'USD' }, state: 'settled' });
    const link = await screen.findByTestId('fund-auto-reload');
    await act(async () => void fireEvent.click(link));
    expect(router.current()).toBe('/fund/auto-reload');
  });

  it('renders in Hebrew', async () => {
    mount({ id: 'l1', amount: { minor: '5000', currency: 'USD' }, state: 'settled' }, { locale: 'he' });
    await screen.findByTestId('fund-amount');
    expect(screen.getByTestId('screen-add-money').textContent).toContain('הוספת כסף');
  });

  it('V1 the payment page flow renders: consent, pending card, check, receipt', async () => {
    let next: Load = { id: 'l1', amount: { minor: '10000', currency: 'USD' }, state: 'requires_action', action: { type: 'payment_page', url: 'https://pay.simulator.invalid/l1' } };
    mount(() => next, { ach: false });
    await screen.findByTestId('fund-amount');
    expect(screen.queryByTestId('fund-method-hosted')).toBeNull();
    cleanup();
    let calls = 0;
    const m = mount(() => (calls++, next), { ach: true });
    await screen.findByTestId('fund-method-hosted');
    await act(async () => void fireEvent.click(screen.getByTestId('fund-method-hosted')));
    expect(screen.getByTestId('fund-hosted-consent')).toBeTruthy();
    expect(screen.getByTestId('fund-hosted-notice')).toBeTruthy();
    await act(async () => m.setAmount('100'));
    await act(async () => void fireEvent.click(screen.getByTestId('fund-confirm')));
    expect(m.store.get().pending).toBeUndefined();
    expect(calls).toBe(0);
    await act(async () => void fireEvent.click(screen.getByTestId('fund-hosted-consent')));
    await act(async () => void fireEvent.click(screen.getByTestId('fund-confirm')));
    expect(screen.getByTestId('fund-hosted-pending')).toBeTruthy();
    expect(screen.getByTestId('fund-hosted-reopen')).toBeTruthy();
    expect(screen.queryByTestId('fund-amount')).toBeNull();
    next = { id: 'l1', amount: { minor: '10000', currency: 'USD' }, state: 'on_hold', holdUntil: '2026-11-04T00:00:00Z' };
    await act(async () => void fireEvent.click(screen.getByTestId('fund-hosted-check')));
    expect(screen.getByTestId('fund-receipt-hold')).toBeTruthy();
  });

  it('V2 the pending card reads in Hebrew', async () => {
    const m = mount({ id: 'l1', amount: { minor: '10000', currency: 'USD' }, state: 'requires_action', action: { type: 'payment_page', url: 'https://pay.simulator.invalid/l1' } }, { ach: true, locale: 'he' });
    await screen.findByTestId('fund-method-hosted');
    await act(async () => m.setMethod('hosted'));
    await act(async () => m.setAmount('100'));
    await act(async () => m.setConsent(true));
    await act(async () => m.confirm());
    expect(screen.getByTestId('fund-hosted-pending').textContent).toContain('ממתינים לתשלום בדף התשלום');
  });
});

describe('methods that can complete (T-1768)', () => {
  const load: Load = { id: 'l1', amount: { minor: '5000', currency: 'USD' }, state: 'settled' };
  const BOTH: FundMember[] = [{ partyId: 'p1', self: true }, { partyId: 'p2', self: false, name: 'Dana' }];

  it('the payment page is selected on first paint: its consent toggle shows, the one method is named and no chooser is drawn', async () => {
    mount(load, { ach: true, sheet: false });
    await screen.findByTestId('fund-hosted-consent');
    expect(screen.getByTestId('fund-method-only').textContent).toBe(COPY.en['fund.method.hosted']);
    expect(screen.queryByTestId('fund-method-hosted')).toBeNull();
  });

  it('with no method the screen says adding money is not available here, with no form and no confirm', async () => {
    const model = mount(load, { ach: true, sheet: false, members: BOTH });
    await screen.findByTestId('fund-amount');
    await act(async () => model.setMember('p2'));
    expect(screen.getByTestId('fund-unavailable').textContent).toBe(COPY.en['fund.unavailable']);
    for (const id of ['fund-amount', 'fund-confirm', 'fund-quote', 'fund-method-only', 'fund-hosted-consent']) expect(screen.queryByTestId(id)).toBeNull();
    await act(async () => void fireEvent.click(screen.getByTestId('fund-member-p1')));
    expect(screen.getByTestId('fund-amount')).toBeTruthy();
    expect(screen.queryByTestId('fund-unavailable')).toBeNull();
  });

  it('with no one to add for and no method, one line shows', async () => {
    mount(load, { sheet: false, members: [] });
    await screen.findByTestId('fund-no-member');
    expect(screen.queryByTestId('fund-unavailable')).toBeNull();
    expect(screen.queryByTestId('fund-amount')).toBeNull();
    expect(screen.queryByTestId('fund-confirm')).toBeNull();
  });

  it('the subtitle and the new line are in both languages', async () => {
    for (const locale of ['en', 'he'] as const) {
      for (const key of ['fund.subtitle', 'fund.unavailable'] as const) {
        expect(COPY[locale][key]).toBeTruthy();
        expect(COPY[locale][key]).not.toMatch(/top[- ]?up|wallet|soon|stripe|ארנק|בקרוב/i);
      }
    }
    mount(load, { sheet: false, locale: 'he' });
    await screen.findByTestId('fund-unavailable');
    expect(screen.getByTestId('screen-add-money').textContent).toContain(COPY.he['fund.unavailable']);
  });
});

describe('the typed amount on the screen (T-1892, TST-WAL-002)', () => {
  const load: Load = { id: 'l1', amount: { minor: '5000', currency: 'USD' }, state: 'settled' };
  const type = (value: string) => act(async () => void fireEvent.change(screen.getByTestId('fund-amount'), { target: { value } }));
  const words = (locale: Locale) => [COPY[locale]['fund.amount.invalid'], COPY[locale]['fund.amount.zero']].map((w) => screen.queryByText(w) !== null);

  it.each(['en', 'he'] as const)('says under the field why an amount cannot be used, and nothing for an empty or a good one (%s)', async (locale) => {
    mount(load, { locale });
    await screen.findByTestId('fund-amount');
    expect(words(locale)).toEqual([false, false]);
    await type('1,50');
    expect(words(locale)).toEqual([true, false]);
    await type('0');
    expect(words(locale)).toEqual([false, true]);
    for (const good of ['', '  ', '1,500', '49.90']) {
      await type(good);
      expect(words(locale), good).toEqual([false, false]);
    }
  });
});

describe('TST-WAL-002 a payment being continued (T-1769)', () => {
  const body = { memberPartyId: 'p1', amount: { minor: '5000', currency: 'USD' }, method: 'card', purseCurrency: 'USD' } as const;

  it.each(['en', 'he'] as const)('says so with its amount while it is sent again, and hides the form (%s)', async (locale) => {
    const pending = createPendingLoadStore();
    pending.write('p1', { partyId: 'p1', key: 'key-0001', body });
    mount(() => { throw new TypeError('Failed to fetch'); }, { locale, pending });
    const banner = await screen.findByTestId('fund-continuing');
    expect(banner.textContent).toContain('50.00');
    expect(banner.textContent).toContain(COPY[locale]['fund.continuing'].split('{amount}')[0]);
    expect(screen.getByTestId('fund-hosted-check')).toBeTruthy();
    expect(screen.queryByTestId('fund-amount')).toBeNull();
    expect(screen.queryByTestId('fund-confirm')).toBeNull();
  });

  it('the app screen reads the record kept for the signed-in member', async () => {
    pendingLoad.bind(undefined);
    pendingLoad.write('p1', { partyId: 'p1', key: 'key-0001', body });
    const session = memorySession('device-1');
    session.signIn({ accessToken: `h.${btoa(JSON.stringify({ sub: 'p1' }))}.s`, refreshToken: 'r', accessExpiresAt: '2026-11-01T10:00:00Z' });
    const keys: string[] = [];
    const api = { fund: { members: async () => [{ partyId: 'p1', self: true }], createLoad: async (_b: unknown, key: string) => (keys.push(key), { id: 'l1', amount: body.amount, state: 'settled' }) }, fx: {}, club: { getCapabilities: async () => ({ features: {} }) } } as unknown as Api;
    render(
      <ApiProvider value={api}>
        <SessionProvider value={session}>
          <OpenerProvider value={recordingOpener()}>
            <RouterProvider value={router}>
              <AddMoneyScreen />
            </RouterProvider>
          </OpenerProvider>
        </SessionProvider>
      </ApiProvider>,
    );
    await screen.findByTestId('fund-receipt');
    expect(keys).toEqual(['key-0001']);
  });

  it('the words promise nothing about the charge and say not to pay again', () => {
    expect(COPY.en['fund.continuing']).toContain('do not pay again');
    expect(COPY.en['fund.continuing']).not.toMatch(/charged|twice/i);
    expect(COPY.he['fund.continuing']).not.toContain('תחויבו');
  });
});

describe('TST-WAL-002 return and expiry on the screen (T-1770)', () => {
  const page: Load = { id: 'l1', amount: { minor: '10000', currency: 'USD' }, state: 'requires_action', action: { type: 'payment_page', url: 'https://pay.simulator.invalid/l1', expiresAt: '2026-11-01T10:00:00Z' } };
  afterEach(() => vi.useRealTimers());

  async function paying(locale: Locale, now: () => Date = () => NOW) {
    const m = mount(page, { ach: true, locale, now });
    await screen.findByTestId('fund-method-hosted');
    await act(async () => m.setMethod('hosted'));
    await act(async () => m.setAmount('100'));
    await act(async () => m.setConsent(true));
    await act(async () => m.confirm());
    return m;
  }

  it.each(['en', 'he'] as const)('the screen making its first payment shows the page without the continuing words, and shows them once a check has no answer (%s)', async (locale) => {
    let answer: Load | Error = page;
    const m = mount(() => { if (answer instanceof Error) throw answer; return answer; }, { ach: true, locale });
    await screen.findByTestId('fund-method-hosted');
    await act(async () => m.setMethod('hosted'));
    await act(async () => m.setAmount('100'));
    await act(async () => m.setConsent(true));
    await act(async () => m.confirm());
    expect(screen.getByTestId('fund-hosted-pending')).toBeTruthy();
    expect(screen.queryByTestId('fund-continuing')).toBeNull();
    answer = new TypeError('Failed to fetch');
    await act(async () => m.checkPending());
    expect(screen.getByTestId('fund-continuing').textContent).toContain(COPY[locale]['fund.continuing'].split('{amount}')[1]);
  });

  it('a payment taken up from an earlier visit shows the continuing words above its page', async () => {
    const pending = createPendingLoadStore();
    pending.write('p1', { partyId: 'p1', key: 'key-0001', body: { memberPartyId: 'p1', amount: page.amount, method: 'hosted', purseCurrency: 'USD', consent: true } });
    mount(page, { ach: true, pending });
    await screen.findByTestId('fund-hosted-pending');
    expect(screen.getByTestId('fund-continuing')).toBeTruthy();
  });

  it('a failed answer after a processing receipt shows no receipt', async () => {
    let state: Load['state'] = 'requires_action';
    const m = mount(() => ({ ...page, state }), { ach: true });
    await screen.findByTestId('fund-method-hosted');
    await act(async () => m.setMethod('hosted'));
    await act(async () => m.setAmount('100'));
    await act(async () => m.setConsent(true));
    await act(async () => m.confirm());
    state = 'processing';
    await act(async () => m.checkPending());
    expect(screen.getByTestId('fund-receipt')).toBeTruthy();
    state = 'failed';
    await act(async () => m.checkPending());
    expect(screen.queryByTestId('fund-receipt')).toBeNull();
    expect(screen.getByTestId('fund-error').textContent).toBe(COPY.en['fund.hosted.failed']);
  });

  it.each(['en', 'he'] as const)('an expired page shows Check and not Reopen (%s)', async (locale) => {
    let at = NOW;
    await paying(locale, () => at);
    expect(screen.getByTestId('fund-hosted-reopen')).toBeTruthy();
    vi.useFakeTimers();
    cleanup();
    const m = mount(page, { ach: true, locale, now: () => at });
    await act(async () => vi.advanceTimersByTimeAsync(0));
    await act(async () => m.setMethod('hosted'));
    await act(async () => m.setAmount('100'));
    await act(async () => m.setConsent(true));
    await act(async () => m.confirm());
    at = new Date('2026-11-01T10:00:01Z');
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    const card = screen.getByTestId('fund-hosted-pending').textContent!;
    expect(card).toContain(COPY[locale]['fund.hosted.expired.title']);
    expect(card).toContain(COPY[locale]['fund.hosted.expired.body']);
    expect(card).not.toContain(COPY[locale]['fund.hosted.pending.body']);
    expect(screen.getByTestId('fund-hosted-check')).toBeTruthy();
    expect(screen.queryByTestId('fund-hosted-reopen')).toBeNull();
  });

  it('the expired words name the payment page, say not to pay again and promise nothing', () => {
    for (const k of ['fund.hosted.expired.title', 'fund.hosted.expired.body'] as const) {
      expect(COPY.en[k]).not.toMatch(/top[- ]?up|wallet|soon|stripe|crowded/i);
      expect(COPY.he[k]).not.toMatch(/ארנק|בקרוב|טעינה/);
    }
    expect(COPY.en['fund.hosted.expired.title']).toContain('payment page');
    expect(COPY.en['fund.hosted.expired.body']).toContain('do not pay again');
    expect(COPY.he['fund.hosted.expired.title']).toContain('דף התשלום');
  });

  it('the app screen checks on coming back to the front, and stops once it is gone', async () => {
    let visibility = 'visible';
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
    const to = (state: string) => act(async () => { visibility = state; document.dispatchEvent(new Event('visibilitychange')); });
    pendingLoad.bind(undefined);
    pendingLoad.write('p1', { partyId: 'p1', key: 'key-0001', body: { memberPartyId: 'p1', amount: page.amount, method: 'hosted', purseCurrency: 'USD', consent: true } });
    const session = memorySession('device-1');
    session.signIn({ accessToken: `h.${btoa(JSON.stringify({ sub: 'p1' }))}.s`, refreshToken: 'r', accessExpiresAt: '2026-11-01T10:00:00Z' });
    const keys: string[] = [];
    const api = { fund: { members: async () => [{ partyId: 'p1', self: true }], createLoad: async (_b: unknown, key: string) => (keys.push(key), page) }, fx: {}, club: { getCapabilities: async () => ({ features: { 'funding.ach': true } }) } } as unknown as Api;
    let at = NOW.getTime();
    const view = render(
      <ApiProvider value={api}>
        <SessionProvider value={session}>
          <OpenerProvider value={recordingOpener()}>
            <RouterProvider value={router}>
              <NowProvider value={() => new Date(at)}>
                <AddMoneyScreen />
              </NowProvider>
            </RouterProvider>
          </OpenerProvider>
        </SessionProvider>
      </ApiProvider>,
    );
    await screen.findByTestId('fund-hosted-pending');
    expect(keys).toEqual(['key-0001']);
    at += 60_000;
    await to('hidden');
    await to('visible');
    expect(keys).toEqual(['key-0001', 'key-0001']);
    view.unmount();
    at += 60_000;
    await to('hidden');
    await to('visible');
    expect(keys).toHaveLength(2);
    pendingLoad.clear();
  });
});
