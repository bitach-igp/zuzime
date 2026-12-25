// @vitest-environment jsdom
// T-0524 screen smoke test through react-native-web: each state of P07 renders (form, the club-rate
// quote, ACH with its notice, the receipt settled, held and processing, an error), in English and Hebrew.
// Behaviour lives in add-money.model.test.ts.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as ReactNative from 'react-native';
import type { FundApi, FundMember, Load } from '../../src/api.ts';
import { recordingOpener } from '../../src/linking.ts';
import { COPY, LocaleProvider, type Locale } from '../../src/i18n.ts';
import { memoryRouter, RouterProvider } from '../../src/navigation.ts';
import { ApiError, type ApiProblem } from '@zuz/sdk';
import { FlowEndContext, type FlowEnd } from '../../src/flow-end.ts';
import { createStore } from '../../src/model.ts';
import { ApiProvider, type Api, type MyPerDiem } from '../../src/api.ts';
import { OpenerProvider } from '../../src/linking.ts';
import { SessionProvider, memorySession } from '../../src/session.ts';
import { NowProvider } from '../../src/clock.ts';
import { pendingLoad } from '../../src/pending-load.ts';
import { createPendingLoadStore, type PendingLoadStore } from '../../src/pending-load.ts';
import { createAddMoneyModel, fmt } from './add-money.model.ts';
import AddMoneyScreen, { AddMoneyView } from './add-money.tsx';

const NOW = new Date('2026-11-01T09:00:00Z');

const router = memoryRouter('/fund/add-money');

function mount(load: Load | (() => Load), opts: { ach?: boolean; capabilities?: () => Promise<{ features: Record<string, boolean> }>; locale?: Locale; sheet?: false; members?: FundMember[]; pending?: PendingLoadStore; now?: () => Date; list?: () => readonly MyPerDiem[] } = {}) {
  const fund: FundApi = { members: async () => opts.members ?? [{ partyId: 'p1', self: true }], createLoad: async () => (typeof load === 'function' ? load() : load) };
  const model = createAddMoneyModel({
    fund,
    perDiem: { list: async () => ({ items: opts.list?.() ?? [] }) },
    fx: { quote: async (i) => ({ quoteId: 'q', from: i.from, total: { minor: '37000', currency: 'ILS' }, markup: { minor: '278', currency: 'ILS' }, markupBps: 75, rate: '3.7000', rateVersion: 12, quotedAt: NOW.toISOString(), expiresAt: new Date(NOW.getTime() + 30_000).toISOString() }) },
    capabilities: opts.capabilities ?? (async () => ({ features: { 'funding.ach': opts.ach ?? false } })),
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

// The phone's own back, which react-native-web does not have. The platform is the web's until a test says otherwise.
const phone = vi.hoisted(() => ({ os: 'web', listeners: [] as (() => boolean | null | undefined)[] }));
vi.mock('react-native', async (orig) => {
  const real = await orig<typeof ReactNative>();
  return {
    ...real,
    Platform: {
      ...real.Platform,
      get OS() {
        return phone.os;
      },
    },
    BackHandler: {
      addEventListener: (_: string, l: () => boolean) => {
        phone.listeners.push(l);
        return { remove: () => void phone.listeners.splice(phone.listeners.indexOf(l), 1) };
      },
    },
  };
});
const pressPhoneBack = async () => {
  let taken = false;
  await act(async () => void (taken = [...phone.listeners].reverse().some((l) => l() === true)));
  return taken;
};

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

  it.each(['en', 'he'] as const)('a processing receipt does not say the money was added; a settled one does (%s)', async (locale) => {
    for (const [state, title] of [['requires_action', 'fund.receipt.processingTitle'], ['settled', 'fund.receipt.title']] as const) {
      const model = mount({ id: 'l1', amount: { minor: '2500', currency: 'USD' }, state, ...(state === 'requires_action' ? { clientSecret: 's' } : {}) }, { locale });
      await screen.findByTestId('fund-amount');
      await act(async () => model.setMethod('card'));
      await act(async () => model.setAmount('25'));
      await act(async () => model.confirm());
      const card = screen.getByTestId('fund-receipt');
      expect(card.textContent).toContain(COPY[locale][title]);
      if (state === 'requires_action') expect(card.textContent).not.toContain(COPY[locale]['fund.receipt.title']);
      cleanup();
    }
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

describe('TST-WAL-002 the end of adding money (T-1958)', () => {
  afterEach(() => {
    phone.os = 'web';
    phone.listeners.length = 0;
  });
  const HOME = '/(tabs)/home';
  const settled: Load = { id: 'l1', amount: { minor: '5000', currency: 'USD' }, state: 'settled' };

  /** A screen over the given store of pending payments, with something behind it, as the member reaches it. */
  function open(answer: () => Load, pending: PendingLoadStore, locale: Locale = 'en') {
    const calls: string[] = [];
    const router = memoryRouter(HOME);
    router.push('/fund/add-money');
    const end = createStore<FlowEnd | undefined>(undefined);
    const model = createAddMoneyModel({
      fund: { members: async () => [{ partyId: 'p1', self: true }], createLoad: async (_, key) => (calls.push(key), answer()) },
      perDiem: { list: async () => ({ items: [] }) },
      fx: { quote: async () => Promise.reject(new Error('no quote')) },
      capabilities: async () => ({ features: { 'funding.ach': true } }),
      paymentSheet: { present: async () => 'completed' as const },
      opener: recordingOpener(),
      newKey: () => 'key-00000001',
      now: () => NOW,
      pending,
      partyId: () => 'p1',
    });
    const view = render(
      <LocaleProvider value={locale}>
        <RouterProvider value={router}>
          <FlowEndContext.Provider value={end}>
            <AddMoneyView model={model} />
          </FlowEndContext.Provider>
        </RouterProvider>
      </LocaleProvider>,
    );
    return { model, router, end, calls, view };
  }
  async function receipt(pending = createPendingLoadStore(), locale: Locale = 'en') {
    const s = open(() => settled, pending, locale);
    await screen.findByTestId('fund-amount');
    await act(async () => s.model.setMethod('card'));
    await act(async () => s.model.setAmount('50'));
    await act(async () => s.model.confirm());
    await screen.findByTestId('fund-receipt');
    return s;
  }

  it.each(['en', 'he'] as const)('the receipt has Done to Home, and Add again beside it (%s)', async (locale) => {
    const s = await receipt(createPendingLoadStore(), locale);
    expect(screen.getByTestId('flow-done').textContent).toBe(COPY[locale]['common.done']);
    expect(screen.getByTestId('fund-again')).toBeTruthy();
    expect(s.end.get()).toEqual({ href: HOME, blocked: false });
    await act(async () => void fireEvent.click(screen.getByTestId('flow-done')));
    expect(s.router.history).toEqual([HOME]);
  });

  it("the phone's back on the receipt goes where Done does", async () => {
    phone.os = 'android';
    const s = await receipt();
    expect(await pressPhoneBack()).toBe(true);
    expect(s.router.history).toEqual([HOME]);
  });

  it('coming back after the receipt makes no second load', async () => {
    const pending = createPendingLoadStore();
    const first = await receipt(pending);
    first.view.unmount();
    const again = open(() => settled, pending);
    await screen.findByTestId('fund-amount');
    expect(screen.queryByTestId('flow-done')).toBeNull();
    expect(again.end.get()).toBeUndefined();
    expect(first.calls.length + again.calls.length).toBe(1);
  });

  it('Add again returns the form, with ordinary back', async () => {
    const s = await receipt();
    await act(async () => void fireEvent.click(screen.getByTestId('fund-again')));
    expect(screen.getByTestId('fund-amount')).toBeTruthy();
    expect(screen.queryByTestId('flow-done')).toBeNull();
    expect(s.end.get()).toBeUndefined();
  });

  it('a hosted payment being waited for has Check, ordinary back, and is found on return', async () => {
    phone.os = 'android';
    const pending = createPendingLoadStore();
    const page = (): Load => ({ ...settled, state: 'requires_action', action: { type: 'payment_page', url: 'https://pay.simulator.invalid/l1' } });
    const first = open(page, pending);
    await screen.findByTestId('fund-amount');
    await act(async () => first.model.setMethod('hosted'));
    await act(async () => first.model.setAmount('50'));
    await act(async () => first.model.setConsent(true));
    await act(async () => first.model.confirm());
    expect(screen.getByTestId('fund-hosted-check')).toBeTruthy();
    expect(screen.queryByTestId('flow-done')).toBeNull();
    expect(first.end.get()).toBeUndefined();
    expect(await pressPhoneBack()).toBe(false);
    first.router.back();
    expect(first.router.history).toEqual([HOME]);
    first.view.unmount();
    const again = open(page, pending);
    await screen.findByTestId('fund-hosted-pending');
    expect(again.calls).toEqual(['key-00000001']);
  });
});

describe('TST-WAL-002 the choice of institution on the screen (T-1781)', () => {
  const page: Load = { id: 'l1', amount: { minor: '10000', currency: 'USD' }, state: 'requires_action', action: { type: 'payment_page', url: 'https://pay.simulator.invalid/l1' } };
  const item = (enrolmentId: string, institutionName: string): MyPerDiem => ({ enrolmentId, institutionId: `i-${enrolmentId}`, institutionName, hasCard: false });
  const TWO = [item('e1', 'North <b>Seminary</b>'), item('e2', 'ישיבת הדרום (Beit Shemesh)')];
  const which = () => new ApiError(422, { type: 'about:blank', title: 'x', status: 422, code: 'VALIDATION_FAILED', enrolmentRequired: true } as ApiProblem);
  const disabled = (id: string) => screen.getByTestId(id).getAttribute('aria-disabled') === 'true';
  const press = (id: string) => act(async () => void fireEvent.click(screen.getByTestId(id)));

  async function confirming(answer: Load | (() => Load), locale: Locale, list: () => readonly MyPerDiem[] = () => TWO) {
    const m = mount(answer, { ach: true, sheet: false, locale, list });
    await screen.findByTestId('fund-hosted-consent');
    await act(async () => m.setAmount('100'));
    await press('fund-hosted-consent');
    expect(screen.queryByTestId('fund-institutions')).toBeNull();
    await press('fund-confirm');
    return m;
  }
  const askedFirst = () => {
    let posts = 0;
    return () => {
      if (++posts === 1) throw which();
      return page;
    };
  };

  it.each(['en', 'he'] as const)('names both as plain text in their own direction, marks the one picked, and only then lets Confirm go (%s)', async (locale) => {
    await confirming(askedFirst(), locale);
    expect(screen.getByTestId('fund-error').textContent).toContain(COPY[locale]['fund.hosted.enrolment']);
    expect(screen.getByTestId('fund-institutions').textContent).toContain(COPY[locale]['fund.hosted.enrolment.label']);
    for (const i of TWO) expect(screen.getByTestId(`fund-institution-${i.enrolmentId}`).textContent).toBe(`\u2068${i.institutionName}\u2069`);
    const picked = () => TWO.map((i) => screen.getByTestId(`fund-institution-${i.enrolmentId}`).getAttribute('aria-pressed'));
    expect([picked(), disabled('fund-confirm')]).toEqual([['false', 'false'], true]);
    await press('fund-institution-e2');
    expect([picked(), disabled('fund-confirm')]).toEqual([['false', 'true'], false]);
    expect(screen.queryByTestId('fund-error')).toBeNull();
    await press('fund-confirm');
    expect(screen.getByTestId('fund-hosted-pending')).toBeTruthy();
    expect(screen.queryByTestId('fund-institutions')).toBeNull();
  });

  it.each(['en', 'he'] as const)('a list that fails says so with Retry, which shows the names (%s)', async (locale) => {
    let reads = 0;
    await confirming(askedFirst(), locale, () => {
      if (++reads === 1) throw new TypeError('Failed to fetch');
      return TWO;
    });
    expect(screen.getByTestId('fund-institutions-failed').textContent).toContain(COPY[locale]['fund.hosted.enrolment.failed']);
    expect(disabled('fund-confirm')).toBe(true);
    await press('fund-institutions-retry');
    expect(screen.getByTestId('fund-institution-e1')).toBeTruthy();
  });

  it.each(['en', 'he'] as const)('with fewer than two to choose from the support line stays, also after a new amount (%s)', async (locale) => {
    const m = await confirming(askedFirst(), locale, () => TWO.slice(0, 1));
    await act(async () => m.setAmount('50'));
    await act(async () => m.setConsent(true));
    expect(screen.getByTestId('fund-institutions-support').textContent).toContain(COPY[locale]['fund.hosted.enrolment.support']);
    expect(screen.queryByTestId('fund-institution-e1')).toBeNull();
    expect(disabled('fund-confirm')).toBe(true);
  });

  it('a member with one enrolment never sees it', async () => {
    await confirming(page, 'en', () => TWO.slice(0, 1));
    expect(screen.getByTestId('fund-hosted-pending')).toBeTruthy();
    expect(screen.queryByTestId('fund-institutions')).toBeNull();
  });

  it('the choice is drawn only with the payment page', async () => {
    const m = mount(askedFirst(), { ach: true, list: () => TWO });
    await screen.findByTestId('fund-method-hosted');
    await act(async () => m.setAmount('100'));
    await act(async () => m.setConsent(true));
    await act(async () => m.confirm());
    expect(screen.getByTestId('fund-institutions')).toBeTruthy();
    await act(async () => m.setMethod('card'));
    expect(screen.queryByTestId('fund-institutions')).toBeNull();
    expect(disabled('fund-confirm')).toBe(false);
  });
});

/** The names of the chosen options of the radio groups on the screen, and how many options each has. */
const groups = () => screen.queryAllByRole('radiogroup').map((g) => Array.from(g.querySelectorAll('[role="radio"]')).map((r) => `${r.getAttribute('data-testid')}${r.getAttribute('aria-checked') === 'true' ? '*' : ''}`));

describe('P07 the look of adding money (T-1953, TST-UX-001)', () => {
  const settled: Load = { id: 'l1', amount: { minor: '2500', currency: 'USD' }, state: 'settled' };

  it.each(['en', 'he'] as const)('a processing receipt says where the money goes once confirmed, never that it is in the purse (%s)', async (locale) => {
    const model = mount({ id: 'l1', amount: { minor: '2500', currency: 'USD' }, state: 'requires_action', clientSecret: 's' }, { locale });
    await screen.findByTestId('fund-amount');
    await act(async () => model.setAmount('25'));
    await act(async () => model.confirm());
    const line = screen.getByTestId('fund-receipt-credited').textContent!;
    const amount = fmt({ minor: 2500n, currency: 'USD' }, locale);
    expect(line).toBe(COPY[locale]['fund.receipt.toCredit'].replace('{credited}', amount));
    expect(line).not.toBe(COPY[locale]['fund.receipt.credited'].replace('{credited}', amount));
  });

  it('a settled receipt says the money is in the purse', async () => {
    const model = mount(settled);
    await screen.findByTestId('fund-amount');
    await act(async () => model.setAmount('25'));
    await act(async () => model.confirm());
    expect(screen.getByTestId('fund-receipt-credited').textContent).toBe(COPY.en['fund.receipt.credited'].replace('{credited}', '$25.00'));
  });

  const CHOICES = [
    ['fund-currency-USD*', 'fund-currency-ILS'],
    ['fund-purse-USD*', 'fund-purse-ILS'],
  ];

  it('the currency, the purse and up to three methods are segmented controls', async () => {
    mount(settled);
    await screen.findByTestId('fund-method-card');
    expect(groups()).toEqual([...CHOICES, ['fund-method-card*', 'fund-method-apple_pay', 'fund-method-google_pay']]);
  });

  it('more than three methods are rows, the chosen one spoken as selected', async () => {
    const model = mount(settled, { ach: true });
    await screen.findByTestId('fund-method-ach');
    await act(async () => model.setMethod('card'));
    expect(groups()).toEqual(CHOICES);
    const chosen = () => ['card', 'apple_pay', 'google_pay', 'ach', 'hosted'].filter((m) => screen.getByTestId(`fund-method-${m}`).getAttribute('aria-pressed') === 'true');
    expect(chosen()).toEqual(['card']);
    await act(async () => void fireEvent.click(screen.getByTestId('fund-method-ach')));
    expect(chosen()).toEqual(['ach']);
  });

  it('on a phone too, each segment keeps the name its button had', async () => {
    phone.os = 'android';
    try {
      mount(settled);
      await screen.findByTestId('fund-method-card');
      const name = (id: string) => screen.getByTestId(id).getAttribute('aria-label');
      expect(['fund-currency-USD', 'fund-purse-ILS', 'fund-method-card'].map(name)).toEqual(['USD', COPY.en['fund.purse.ILS'], COPY.en['fund.method.card']]);
    } finally {
      phone.os = 'web';
    }
  });

  it('the member is chosen on rows, spoken as selected', async () => {
    mount(settled, { members: [{ partyId: 'p1', self: true }, { partyId: 'p2', self: false, name: 'Noa' }] });
    const row = (id: string) => screen.getByTestId(`fund-member-${id}`).getAttribute('aria-pressed');
    await screen.findByTestId('fund-member-p2');
    expect([row('p1'), row('p2')]).toEqual(['true', 'false']);
    await act(async () => void fireEvent.click(screen.getByTestId('fund-member-p2')));
    expect([row('p1'), row('p2')]).toEqual(['false', 'true']);
  });
});

describe('P07 the receipt says only what the load says (T-2032, TST-WAL-006)', () => {
  const usd = { minor: '2500', currency: 'USD' as const };

  async function receipt(state: string, locale: Locale) {
    const model = mount({ id: 'l1', amount: usd, state: state as Load['state'], ...(state === 'on_hold' ? { holdUntil: '2026-11-04' } : {}) }, { locale });
    await screen.findByTestId('fund-amount');
    await act(async () => model.setAmount('25'));
    await act(async () => model.confirm());
    return screen.getByTestId('fund-receipt').textContent!;
  }
  const words = (locale: Locale, key: keyof (typeof COPY)['en']) => COPY[locale][key].replace(/\{(paid|credited)\}/, fmt({ minor: 2500n, currency: 'USD' }, locale));

  it.each(['en', 'he'] as const)('a state that is not settled or held reads as being confirmed, with no "You paid" (%s)', async (locale) => {
    for (const state of ['processing', 'created', 'a_state_of_later']) {
      const card = await receipt(state, locale);
      for (const key of ['fund.receipt.processingTitle', 'fund.receipt.asked', 'fund.receipt.toCredit', 'fund.receipt.processing'] as const) expect(card, `${state} ${key}`).toContain(words(locale, key));
      for (const key of ['fund.receipt.title', 'fund.receipt.paid', 'fund.receipt.credited'] as const) expect(card, `${state} ${key}`).not.toContain(words(locale, key));
      cleanup();
    }
  });

  it.each(['en', 'he'] as const)('only a settled load says the money was added and is in the purse (%s)', async (locale) => {
    const settled = await receipt('settled', locale);
    for (const key of ['fund.receipt.title', 'fund.receipt.paid', 'fund.receipt.credited'] as const) expect(settled).toContain(words(locale, key));
    cleanup();
    const held = await receipt('on_hold', locale);
    for (const key of ['fund.receipt.heldTitle', 'fund.receipt.paid', 'fund.receipt.heldCredit'] as const) expect(held).toContain(words(locale, key));
    for (const key of ['fund.receipt.title', 'fund.receipt.credited'] as const) expect(held).not.toContain(words(locale, key));
  });

  it.each(['en', 'he'] as const)('the quote shows the markup it carries, as Convert does (%s)', async (locale) => {
    const model = mount({ id: 'l1', amount: usd, state: 'settled' }, { locale });
    await screen.findByTestId('fund-amount');
    await act(async () => model.setAmount('100'));
    await act(async () => model.setPurse('ILS'));
    const line = COPY[locale]['fx.markup'].replace('{percent}', '0.75%').replace('{markup}', fmt({ minor: 278n, currency: 'ILS' }, locale));
    expect(screen.getByTestId('fund-quote-card').textContent).toContain(line);
  });
});

describe('TST-WAL-002 no dead ends on Add money (T-1278)', () => {
  const settled: Load = { id: 'l1', amount: { minor: '5000', currency: 'USD' }, state: 'settled' };
  const walletOff = async () => ({ features: { 'wallet.enabled': false, 'funding.ach': true } });

  it.each(['en', 'he'] as const)('with the wallet off the screen says so and has no control (%s)', async (locale) => {
    mount(settled, { capabilities: walletOff, locale });
    expect((await screen.findByTestId('fund-off')).textContent).toBe(COPY[locale]['fund.off']);
    for (const id of ['fund-amount', 'fund-confirm', 'fund-quote', 'fund-method-only', 'fund-hosted-consent', 'fund-auto-reload']) expect(screen.queryByTestId(id), id).toBeNull();
  });

  it('with the wallet off a payment not yet finished keeps Check payment', async () => {
    const pending = createPendingLoadStore();
    pending.write('p1', { partyId: 'p1', key: 'earlier-key', body: { memberPartyId: 'p1', amount: { minor: '10000', currency: 'USD' }, method: 'card', purseCurrency: 'USD' } });
    mount(
      () => {
        throw new ApiError(404, { type: 'about:blank', title: 'FEATURE_OFF', status: 404, code: 'FEATURE_OFF' } as ApiProblem);
      },
      { capabilities: walletOff, pending },
    );
    expect(await screen.findByTestId('fund-hosted-check')).toBeTruthy();
    expect(screen.getByTestId('fund-continuing')).toBeTruthy();
    expect(screen.queryByTestId('fund-off')).toBeNull();
  });

  it('with the wallet off a kept payment the server answers as settled shows its receipt', async () => {
    const pending = createPendingLoadStore();
    pending.write('p1', { partyId: 'p1', key: 'earlier-key', body: { memberPartyId: 'p1', amount: { minor: '5000', currency: 'USD' }, method: 'card', purseCurrency: 'USD' } });
    mount(settled, { capabilities: walletOff, pending });
    expect(await screen.findByTestId('fund-receipt')).toBeTruthy();
    expect(screen.queryByTestId('fund-off')).toBeNull();
  });

  it.each([
    ['card', 'fund.declined'],
    ['hosted', 'fund.hosted.failed'],
  ] as const)('with the wallet off a kept %s payment the server answers as failed says so beside the off line', async (method, key) => {
    const pending = createPendingLoadStore();
    pending.write('p1', { partyId: 'p1', key: 'earlier-key', body: { memberPartyId: 'p1', amount: { minor: '5000', currency: 'USD' }, method, purseCurrency: 'USD' } });
    mount({ ...settled, state: 'failed' }, { capabilities: walletOff, pending });
    expect((await screen.findByTestId('fund-error')).textContent).toBe(COPY.en[key]);
    expect(screen.getByTestId('fund-off').textContent).toBe(COPY.en['fund.off']);
  });

  it('with the wallet off a kept payment the refusal lets go of shows the off line once', async () => {
    const pending = createPendingLoadStore();
    const sent = mount(
      () => {
        throw new Error('network');
      },
      { ach: true, sheet: false, pending },
    );
    await screen.findByTestId('fund-hosted-consent');
    await act(async () => sent.setAmount('50'));
    await act(async () => sent.setConsent(true));
    await act(async () => sent.confirm());
    cleanup();
    mount(
      () => {
        throw new ApiError(404, { type: 'about:blank', title: 'FEATURE_OFF', status: 404, code: 'FEATURE_OFF' } as ApiProblem);
      },
      { capabilities: walletOff, pending },
    );
    await screen.findByTestId('fund-off');
    expect(screen.queryByTestId('fund-error')).toBeNull();
    expect(screen.queryByTestId('fund-hosted-check')).toBeNull();
  });

  it.each(['en', 'he'] as const)('a screen that could not be loaded says so, with Try again and no form (%s)', async (locale) => {
    let reads = 0;
    mount(settled, {
      locale,
      capabilities: async () => {
        if ((reads += 1) === 1) throw Object.assign(new Error('down'), { code: 'PROVIDER_UNAVAILABLE', status: 503 });
        return { features: {} };
      },
    });
    expect((await screen.findByTestId('fund-error')).textContent).toBe(COPY[locale]['common.error.unavailable']);
    for (const id of ['fund-no-member', 'fund-amount', 'fund-auto-reload']) expect(screen.queryByTestId(id), id).toBeNull();
    await act(async () => void fireEvent.click(screen.getByTestId('fund-retry')));
    expect(await screen.findByTestId('fund-amount')).toBeTruthy();
    expect(screen.queryByTestId('fund-retry')).toBeNull();
  });
});

describe('TST-WAL-002 Add money says what is offered (T-2207)', () => {
  const page: Load = { id: 'l1', amount: { minor: '10000', currency: 'USD' }, state: 'requires_action', action: { type: 'payment_page', url: 'https://pay.simulator.invalid/l1' } };
  const BOTH: FundMember[] = [{ partyId: 'p1', self: true }, { partyId: 'p2', self: false, name: 'Dana' }];
  const PAID = { en: 'If you have already paid, do not pay again on the payment page.', he: 'אם כבר שילמתם, אל תשלמו שוב בדף התשלום.' } as const;
  const words = () => screen.getByTestId('screen-add-money').textContent!;

  it.each(['en', 'he'] as const)('with no way to add money the screen says only that, with no line about a payment (%s)', async (locale) => {
    const model = mount(page, { ach: true, sheet: false, members: BOTH, locale });
    await screen.findByTestId('fund-amount');
    expect(words()).toContain(COPY[locale]['fund.subtitle']);
    await act(async () => model.setMember('p2'));
    expect(screen.getByTestId('fund-unavailable')).toBeTruthy();
    expect(words()).not.toContain(COPY[locale]['fund.subtitle']);
    await act(async () => model.setMember('p1'));
    expect(words()).toContain(COPY[locale]['fund.subtitle']);
  });

  it.each(['en', 'he'] as const)('a waiting hosted payment says beside Open again not to pay a second time, first shown and reopened (%s)', async (locale) => {
    const pending = createPendingLoadStore();
    const card = () => screen.getByTestId('fund-hosted-pending').textContent;
    const model = mount(page, { ach: true, sheet: false, locale, pending });
    await screen.findByTestId('fund-hosted-consent');
    await act(async () => model.setAmount('100'));
    await act(async () => model.setConsent(true));
    await act(async () => model.confirm());
    expect(screen.getByTestId('fund-hosted-reopen')).toBeTruthy();
    expect(card()).toContain(PAID[locale]);
    await act(async () => void fireEvent.click(screen.getByTestId('fund-hosted-reopen')));
    expect(card()).toContain(PAID[locale]);
    cleanup();
    mount(page, { ach: true, sheet: false, locale, pending });
    await screen.findByTestId('fund-hosted-pending');
    expect(screen.getByTestId('fund-hosted-reopen')).toBeTruthy();
    expect(card()).toContain(PAID[locale]);
  });

  it.each([
    ['on', true],
    ['off', false],
  ])('the screen the app builds binds no payment sheet, so it offers the hosted way only (funding.ach %s)', async (_name, ach) => {
    pendingLoad.bind(undefined);
    const session = memorySession('device-1');
    session.signIn({ accessToken: `h.${btoa(JSON.stringify({ sub: 'p1' }))}.s`, refreshToken: 'r', accessExpiresAt: '2026-11-01T10:00:00Z' });
    const api = { fund: { members: async () => BOTH }, fx: {}, club: { getCapabilities: async () => ({ features: { 'funding.ach': ach } }) } } as unknown as Api;
    render(
      <ApiProvider value={api}>
        <SessionProvider value={session}>
          <OpenerProvider value={recordingOpener()}>
            <RouterProvider value={memoryRouter('/fund/add-money')}>
              <AddMoneyScreen />
            </RouterProvider>
          </OpenerProvider>
        </SessionProvider>
      </ApiProvider>,
    );
    await screen.findByTestId('fund-member-p2');
    if (ach) expect(screen.getByTestId('fund-method-only').textContent).toBe(COPY.en['fund.method.hosted']);
    else expect(screen.getByTestId('fund-unavailable')).toBeTruthy();
    for (const m of ['card', 'apple_pay', 'google_pay', 'ach']) expect(screen.queryByTestId(`fund-method-${m}`), m).toBeNull();
    await act(async () => void fireEvent.click(screen.getByTestId('fund-member-p2')));
    expect(screen.getByTestId('fund-unavailable')).toBeTruthy();
    expect(screen.queryByTestId('fund-method-only')).toBeNull();
    expect(words()).not.toContain(COPY.en['fund.subtitle']);
  });
});
