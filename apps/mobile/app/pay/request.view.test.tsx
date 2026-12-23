// @vitest-environment jsdom
// T-1892: the request screen says why an amount cannot be used. T-1948: a person from the address is shown by name, the amount is
// the large one, with the currency control.
import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ApiError } from '@zuz/sdk';
import { ApiProvider, type Api, type PayApi } from '../../src/api.ts';
import { COPY, LocaleProvider } from '../../src/i18n.ts';
import { memoryRouter, RouterProvider } from '../../src/navigation.ts';
import { createUnansweredAsks, type UnansweredAsks } from '../../src/unanswered-asks.ts';
import { createPayModel } from './pay.model.ts';
import { RequestView } from './request.tsx';

afterEach(cleanup);

describe('M16 the amount (TST-PAY-001)', () => {
  it.each(['en', 'he'] as const)('"1,50" shows the field words and asks for nothing (%s)', async (locale) => {
    const asked: unknown[] = [];
    const pay = { createRequest: async (i: unknown) => void asked.push(i) } as unknown as PayApi;
    const router = memoryRouter('/pay/request');
    const model = createPayModel({ pay, router, newKey: () => 'k-1', now: () => new Date(0), me: '11111111-1111-7111-8111-111111111111' }, { recipient: '22222222-2222-7222-8222-222222222222' });
    render(
      <LocaleProvider value={locale}>
        <ApiProvider value={{ requestLinks: { list: async () => ({ items: [] }) } } as unknown as Api}>
          <RouterProvider value={router}>
            <RequestView model={model} />
          </RouterProvider>
        </ApiProvider>
      </LocaleProvider>,
    );
    fireEvent.change(screen.getByTestId('request-amount'), { target: { value: '1,50' } });
    await act(async () => void fireEvent.click(screen.getByTestId('request-send')));
    expect(screen.getByText(COPY[locale]['pay.amount.invalid'])).toBeTruthy();
    expect(asked).toEqual([]);
  });
});

describe('TST-PAY-004 a request with no answer (T-1959)', () => {
  const BOB = '22222222-2222-7222-8222-222222222222';
  const ME = '11111111-1111-7111-8111-111111111111';
  let ticks = 0;
  function mount(locale: 'en' | 'he', asks: UnansweredAsks, createRequest: PayApi['createRequest']) {
    const router = memoryRouter('/pay/request');
    let n = 0;
    const model = createPayModel({ pay: { createRequest, listRequests: async () => ({ items: [] }) } as unknown as PayApi, router, newKey: () => `key-${++n}`, now: () => new Date((ticks += 5_000)), me: ME, asks }, { recipient: BOB, amountText: '50' });
    render(
      <LocaleProvider value={locale}>
        <ApiProvider value={{ requestLinks: { list: async () => ({ items: [] }) } } as unknown as Api}>
          <RouterProvider value={router}>
            <RequestView model={model} />
          </RouterProvider>
        </ApiProvider>
      </LocaleProvider>,
    );
    const press = () => act(async () => void fireEvent.click(screen.getByTestId('request-send')));
    return { model, router, press };
  }
  const lost = async (): Promise<never> => {
    throw new TypeError('Network request failed');
  };

  it.each(['en', 'he'] as const)('says so with a way to the requests, only once the call is over, and not after the answer (%s)', async (locale) => {
    const keys: string[] = [];
    let fail: (e: Error) => void = () => undefined;
    const calls = [() => new Promise<never>((_, r) => (fail = r)), async () => ({ id: 'r-1' }) as never];
    const t = mount(locale, createUnansweredAsks(), (_i, key) => (keys.push(key), calls.shift()!()));
    await t.press();
    expect(screen.queryByTestId('request-unanswered')).toBeNull();
    await act(async () => fail(new TypeError('Network request failed')));
    expect(screen.getByTestId('request-unanswered').textContent).toContain(COPY[locale]['pay.ask.unanswered']);
    expect(screen.queryByTestId('request-error')).toBeNull();
    fireEvent.click(screen.getByText(COPY[locale]['pay.ask.check']));
    expect(t.router.current()).toBe('/pay/inbox');
    await t.press();
    expect(screen.queryByTestId('request-unanswered')).toBeNull();
    expect(keys).toEqual(['key-1', 'key-1']);
  });

  it('is there for a screen opened again, and goes when the call still out is answered', async () => {
    const asks = createUnansweredAsks();
    let finish: (v: never) => void = () => undefined;
    const first = mount('en', asks, () => new Promise<never>((r) => (finish = r)));
    await first.press();
    cleanup();
    mount('en', asks, lost);
    // Whatever else redraws this screen has done so before the old call answers.
    await act(async () => undefined);
    expect(screen.getByTestId('request-unanswered')).toBeTruthy();
    await act(async () => finish({ id: 'r-1' } as never));
    expect(screen.queryByTestId('request-unanswered')).toBeNull();
  });

  it.each(['en', 'he'] as const)('a conflict says to look at the requests first, with the way there (%s)', async (locale) => {
    const t = mount(locale, createUnansweredAsks(), async () => {
      throw new ApiError(409, { type: 'about:blank', title: 'IDEMPOTENCY_CONFLICT', status: 409, code: 'IDEMPOTENCY_CONFLICT' });
    });
    await t.press();
    expect(screen.getByTestId('request-error').textContent).toContain(COPY[locale]['pay.ask.conflict']);
    expect(screen.queryByTestId('request-unanswered')).toBeNull();
    fireEvent.click(screen.getByText(COPY[locale]['pay.ask.check']));
    expect(t.router.current()).toBe('/pay/inbox');
  });

  it.each(['en', 'he'] as const)('says other words once the fields are not those of the open one (%s)', async (locale) => {
    const t = mount(locale, createUnansweredAsks(), lost);
    await t.press();
    const words = () => screen.getByTestId('request-unanswered').textContent;
    expect(words()).toContain(COPY[locale]['pay.ask.unanswered']);
    fireEvent.change(screen.getByTestId('request-amount'), { target: { value: '51' } });
    expect(words()).toContain(COPY[locale]['pay.ask.unanswered.other']);
    expect(words()).not.toContain(COPY[locale]['pay.ask.unanswered']);
    fireEvent.change(screen.getByTestId('request-amount'), { target: { value: '50' } });
    expect(words()).toContain(COPY[locale]['pay.ask.unanswered']);
  });

  it.each(['en', 'he'] as const)('says what became of an earlier one, with the way to the requests (%s)', async (locale) => {
    let down = true;
    const t = mount(locale, createUnansweredAsks(), async () => {
      if (down) throw new TypeError('down');
      return { id: 'r-1', status: 'cancelled' } as never;
    });
    await t.press();
    down = false;
    await t.press();
    expect(screen.getByTestId('request-error').textContent).toContain(COPY[locale]['pay.ask.was.cancelled']);
    expect(screen.queryByText(COPY[locale]['pay.request.sent'])).toBeNull();
    fireEvent.click(screen.getByText(COPY[locale]['pay.ask.check']));
    expect(t.router.current()).toBe('/pay/inbox');
  });

  it.each(['en', 'he'] as const)('says an earlier one went through when it was answered after the member left, until that screen is left (%s)', async (locale) => {
    const asks = createUnansweredAsks();
    let finish: (v: never) => void = () => undefined;
    const first = mount(locale, asks, () => new Promise<never>((r) => (finish = r)));
    await first.press();
    cleanup();
    await act(async () => finish({ id: 'r-1', status: 'open' } as never));
    mount(locale, asks, lost);
    expect(screen.getByTestId('request-landed').textContent).toContain(COPY[locale]['pay.ask.landed.request']);
    cleanup();
    mount(locale, asks, lost);
    expect(screen.queryByTestId('request-landed')).toBeNull();
  });
});

describe.each(['en', 'he'] as const)('M16 who and in what (T-1948, TST-PAY-004, %s)', (locale) => {
  const BOB = '22222222-2222-7222-8222-222222222222';
  const ME = '11111111-1111-7111-8111-111111111111';
  const copy = COPY[locale];
  const purse = (currency: 'ILS' | 'USD', minor: string) => ({ id: currency, currency, settled: { minor, currency }, holds: { minor: '0', currency }, available: { minor, currency } });
  type Initial = Parameters<typeof createPayModel>[1];

  async function mount(initial: Initial, over: Partial<PayApi> = {}) {
    const calls: unknown[][] = [];
    let n = 0;
    const router = memoryRouter('/pay/request');
    const pay = {
      listAccounts: async () => ({ items: [purse('ILS', '0'), purse('USD', '50000')] }),
      listRequests: async () => ({ items: [] }),
      resolveRecipient: async () => ({ partyId: BOB, displayName: 'Avi E.', canReceive: true }),
      createRequest: async (...a: unknown[]) => (calls.push(a), { id: 'r-1', status: 'open' }),
      ...over,
    } as unknown as PayApi;
    const model = createPayModel({ pay, router, newKey: () => `key-${++n}`, now: () => new Date(), me: ME, asks: createUnansweredAsks() }, initial);
    render(
      <LocaleProvider value={locale}>
        <ApiProvider value={{ requestLinks: { list: async () => ({ items: [] }) } } as unknown as Api}>
          <RouterProvider value={router}>
            <RequestView model={model} />
          </RouterProvider>
        </ApiProvider>
      </LocaleProvider>,
    );
    await act(async () => undefined);
    return { router, model, calls };
  }
  const press = (id: string) => act(async () => void fireEvent.click(screen.getByTestId(id)));
  const type = (value: string) => fireEvent.change(screen.getByTestId('request-amount'), { target: { value } });

  it('shows a person from the address by name, with no field and no id', async () => {
    await mount({ recipient: BOB });
    expect(screen.getByTestId('request-person').textContent).toContain('Avi E.');
    expect(screen.queryByTestId('request-recipient')).toBeNull();
    expect(document.body.innerHTML).not.toContain(BOB);
  });

  it.each(['', '+15555550102'])('asks for the person as before when the address has %j', async (recipient) => {
    const t = await mount({ recipient });
    expect(screen.queryByTestId('request-person')).toBeNull();
    fireEvent.change(screen.getByTestId('request-recipient'), { target: { value: BOB } });
    // Typing a whole id keeps the field.
    expect(screen.getByTestId('request-recipient')).toBeTruthy();
    type('5');
    await press('request-send');
    expect(t.calls).toHaveLength(1);
  });

  it('"Change" opens the request screen with nothing in the address, and is gone once the request is sent', async () => {
    const t = await mount({ recipient: BOB, amountText: '50', note: 'for Avi', currency: 'USD' });
    await press('request-change');
    expect(t.router.current()).toBe('/pay/request');
    await press('request-send');
    expect(screen.getByTestId('flow-done')).toBeTruthy();
    expect(screen.queryByTestId('request-change')).toBeNull();
  });

  it('has no "Change" while the request is out', async () => {
    await mount({ recipient: BOB, amountText: '50' }, { createRequest: () => new Promise(() => undefined) });
    await press('request-send');
    expect(screen.queryByTestId('request-change')).toBeNull();
  });

  it('has the currency control with two purses, and asks in the one chosen; no balance is shown', async () => {
    const t = await mount({ recipient: BOB, currency: 'USD' });
    expect(screen.getByRole('radiogroup').getAttribute('aria-label') ?? '').toBe(copy['pay.request.currency']);
    expect(screen.getByTestId('request-purse-USD').getAttribute('aria-label')).toBe(copy['pay.amount.dollars']);
    expect(screen.queryByTestId('amount-under')).toBeNull();
    expect(document.body.textContent).not.toContain('500.00');
    type('20');
    await press('request-purse-ILS');
    await press('request-send');
    expect(t.calls[0]![0]).toEqual({ payerPartyId: BOB, amount: { minor: '2000', currency: 'ILS' } });
  });

  it('has no control with one purse', async () => {
    await mount({ recipient: BOB }, { listAccounts: async () => ({ items: [purse('USD', '1')] }) });
    expect(screen.queryByRole('radiogroup')).toBeNull();
  });

  it('with one purse of the other currency, both are offered', async () => {
    const t = await mount({ recipient: BOB }, { listAccounts: async () => ({ items: [purse('USD', '1')] }) });
    // The model opens on the purse with money, so there is nothing to choose; an address in shekels leaves a choice.
    cleanup();
    const other = await mount({ recipient: BOB, currency: 'ILS' }, { listAccounts: async () => ({ items: [purse('USD', '1')] }) });
    await press('request-purse-USD');
    expect([t.model.store.get().currency, other.model.store.get().currency]).toEqual(['USD', 'USD']);
  });

  it.each([
    ['typed', {}, '20'],
    ['from the address', { amountText: '20' }, undefined],
  ] as const)('an amount %s before the accounts are read keeps the currency it was shown in', async (_n, initial, text) => {
    let answer: (v: { items: never[] }) => void = () => undefined;
    const t = await mount({ recipient: BOB, ...initial }, { listAccounts: () => new Promise((r) => (answer = r)) });
    if (text) type(text);
    expect(screen.getByTestId('request-sign').textContent).toBe('₪');
    await act(async () => answer({ items: [purse('ILS', '0'), purse('USD', '50000')] as never[] }));
    expect(screen.getByTestId('request-sign').textContent).toBe('₪');
    await press('request-send');
    expect(t.calls[0]![0]).toMatchObject({ amount: { minor: '2000', currency: 'ILS' } });
  });
});
