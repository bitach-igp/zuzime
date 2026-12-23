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
import { createPayModel, formatMoney } from './pay.model.ts';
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
    expect(screen.getByTestId('request-landed').textContent).toContain(COPY[locale]['pay.ask.landed.request'].split('{amount}')[1]);
    // The amount is its own run, so the other writing direction leaves the sentence where it is.
    expect(screen.getByTestId('request-landed').textContent).toMatch(/\u2068[^\u2069]*50\.00[^\u2069]*\u2069/);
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
        <ApiProvider value={{ pay, requestLinks: { list: async () => ({ items: [] }) } } as unknown as Api}>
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

  it('has no control with one purse, in that currency', async () => {
    await mount({ recipient: BOB, currency: 'USD' }, { listAccounts: async () => ({ items: [purse('USD', '1')] }) });
    expect(screen.queryByRole('radiogroup')).toBeNull();
  });

  it('with one purse of the other currency, both are offered, and it does not choose for the member', async () => {
    const t = await mount({ recipient: BOB }, { listAccounts: async () => ({ items: [purse('USD', '1')] }) });
    expect(screen.getByTestId('request-sign').textContent).toBe('₪');
    await press('request-purse-USD');
    expect(t.model.store.get().currency).toBe('USD');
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

  const failing = async (): Promise<never> => {
    throw new TypeError('Network request failed');
  };

  it('a read that fails says nothing: the form works, and asks in the currency it shows', async () => {
    const t = await mount({ recipient: BOB }, { listAccounts: failing, listRequests: failing, resolveRecipient: failing });
    expect(screen.queryByTestId('request-error')).toBeNull();
    expect(screen.queryByTestId('request-person-problem')).toBeNull();
    expect(screen.queryByText(copy['common.error.generic'])).toBeNull();
    expect(screen.queryByRole('radiogroup')).toBeNull();
    type('5');
    await press('request-send');
    expect(t.calls[0]![0]).toMatchObject({ amount: { minor: '500', currency: 'ILS' } });
    // "Request sent" stands alone, with nothing red beside it.
    expect(screen.getByTestId('request-notice')).toBeTruthy();
    expect(screen.queryByTestId('request-error')).toBeNull();
  });

  it.each(['the accounts', 'the name'])('a late failure of %s does not take away or cover what the request said', async (which) => {
    let fail: (e: Error) => void = () => undefined;
    const late = () => new Promise<never>((_, r) => (fail = r));
    await mount({ recipient: BOB, amountText: '5' }, { ...(which === 'the name' ? { resolveRecipient: late } : { listAccounts: late }), createRequest: async () => Promise.reject(new ApiError(409, { type: 'about:blank', title: 'IDEMPOTENCY_CONFLICT', status: 409, code: 'IDEMPOTENCY_CONFLICT' })) });
    await press('request-send');
    await act(async () => fail(new ApiError(404, { type: 'about:blank', title: 'NOT_FOUND', status: 404, code: 'NOT_FOUND' })));
    expect(screen.getByTestId('request-error').textContent).toContain(copy['pay.ask.conflict']);
    expect(screen.queryByText(copy['common.error.generic'])).toBeNull();
    // One thing is said in red, not two.
    expect(screen.queryByTestId('request-person-problem')).toBeNull();
  });

  const gone = async (): Promise<never> => {
    throw new ApiError(404, { type: 'about:blank', title: 'NOT_FOUND', status: 404, code: 'NOT_FOUND' });
  };

  it('a person who is gone is told in words about asking, from the lookup and from the send', async () => {
    await mount({ recipient: BOB }, { resolveRecipient: gone });
    expect(screen.getByTestId('request-person-problem').textContent).toBe(copy['pay.request.recipientGone']);
    expect(screen.queryByText(copy['pay.confirm.recipientGone'])).toBeNull();
    cleanup();
    await mount({ recipient: BOB, amountText: '5' }, { resolveRecipient: failing, createRequest: gone });
    await press('request-send');
    expect(screen.getByTestId('request-error').textContent).toBe(copy['pay.request.recipientGone']);
    expect(screen.queryByText(copy['pay.confirm.recipientGone'])).toBeNull();
  });

  it('a person who has not finished verifying is said so', async () => {
    await mount({ recipient: BOB }, { resolveRecipient: async () => ({ partyId: BOB, canReceive: false }) as never });
    expect(screen.getByTestId('request-person-problem').textContent).toBe(copy['pay.confirm.unverified']);
  });

  it('while the request is out nothing of it can be changed', async () => {
    let finish: (v: never) => void = () => undefined;
    const t = await mount({ recipient: BOB, amountText: '50', currency: 'USD', note: 'rent' }, { createRequest: () => new Promise((r) => (finish = r)) });
    await press('request-send');
    expect(screen.getByTestId('request-purse-ILS').getAttribute('aria-disabled')).toBe('true');
    await press('request-purse-ILS');
    type('7');
    fireEvent.change(screen.getByTestId('request-note'), { target: { value: 'other' } });
    const s = t.model.store.get();
    expect([s.currency, s.amountText, s.note]).toEqual(['USD', '50', 'rent']);
    expect(screen.getByTestId('request-sign').textContent).toBe('$');
    expect(screen.getByTestId('request-amount').hasAttribute('readonly')).toBe(true);
    expect(screen.getByTestId('request-note').hasAttribute('readonly')).toBe(true);
    await act(async () => finish({ id: 'r-1', status: 'open' } as never));
    expect(screen.getByTestId('request-purse-ILS').getAttribute('aria-disabled')).not.toBe('true');
  });

  it('while the request is out the typed person cannot be changed either', async () => {
    const t = await mount({ recipient: '', amountText: '50' }, { createRequest: () => new Promise(() => undefined) });
    fireEvent.change(screen.getByTestId('request-recipient'), { target: { value: BOB } });
    await press('request-send');
    fireEvent.change(screen.getByTestId('request-recipient'), { target: { value: ME } });
    expect(t.model.store.get().recipient).toBe(BOB);
    expect(screen.getByTestId('request-recipient').hasAttribute('readonly')).toBe(true);
  });

  const usd = (minor: bigint) => `\u2068${formatMoney({ minor, currency: 'USD' }, locale)}\u2069`;
  const said = () => screen.getByTestId('request-notice').textContent;
  const fill = (key: 'pay.request.sentTo' | 'pay.request.sentAmount', amount: string) => copy[key].replace('{amount}', amount).replace('{name}', '\u2068Avi E.\u2069');

  it('"Request sent" names the amount and the person, and keeps naming them when the screen changes', async () => {
    await mount({ recipient: BOB, amountText: '50', currency: 'USD' });
    await press('request-send');
    expect(said()).toBe(fill('pay.request.sentTo', usd(5000n)));
    await press('request-purse-ILS');
    type('1,50');
    await press('request-send');
    expect(said()).toBe(fill('pay.request.sentTo', usd(5000n)));
  });

  it('names the second amount after a second request', async () => {
    await mount({ recipient: BOB, amountText: '50', currency: 'USD' });
    await press('request-send');
    type('7');
    // The sent one took the flow's end; typing starts another.
    await press('request-send');
    expect(said()).toBe(fill('pay.request.sentTo', usd(700n)));
  });

  it('a press that sends nothing leaves the sent one named as it was', async () => {
    await mount({ recipient: '', currency: 'USD' });
    fireEvent.change(screen.getByTestId('request-recipient'), { target: { value: BOB } });
    type('50');
    await press('request-send');
    fireEvent.change(screen.getByTestId('request-recipient'), { target: { value: 'nobody' } });
    type('7');
    await press('request-send');
    expect(screen.getByTestId('request-error').textContent).toBe(copy['pay.recipient.invalid']);
    expect(said()).toBe(fill('pay.request.sentAmount', usd(5000n)));
  });

  // A name ends with its own full stop ("Avi E."), so the sentence must not add one after it.
  it('does not put a full stop straight after the name', () => {
    expect(copy['pay.request.sentTo']).not.toMatch(/\{name\}\./);
  });

  it('with no name it names the amount alone', async () => {
    await mount({ recipient: '', currency: 'USD' });
    fireEvent.change(screen.getByTestId('request-recipient'), { target: { value: BOB } });
    type('50');
    await press('request-send');
    expect(said()).toBe(fill('pay.request.sentAmount', usd(5000n)));
  });
});

describe('T-1952 the name belongs to its member id', () => {
  it('shows no frame of the last member\'s name when the screen gets another member', async () => {
    const [BOB, DANA, ME] = ['22222222-2222-7222-8222-222222222222', '33333333-3333-7333-8333-333333333333', '11111111-1111-7111-8111-111111111111'];
    const api = { requestLinks: { list: async () => ({ items: [] }) }, pay: { listAccounts: async () => ({ items: [] }), resolveRecipient: async ({ memberId }: { memberId: string }) => (memberId === BOB ? { partyId: BOB, displayName: 'Bob E.', canReceive: false } : new Promise<never>(() => undefined)) } } as unknown as Api;
    const model = (recipient: string) => createPayModel({ pay: api.pay, router: memoryRouter('/pay/request'), newKey: () => 'k', now: () => new Date(0), me: ME }, { recipient });
    const view = (m: ReturnType<typeof model>) => (
      <LocaleProvider value="en">
        <ApiProvider value={api}>
          <RouterProvider value={memoryRouter('/pay/request')}>
            <RequestView model={m} />
          </RouterProvider>
        </ApiProvider>
      </LocaleProvider>
    );
    const shown = render(view(model(BOB)));
    await act(async () => undefined);
    expect(screen.getByTestId('request-person').textContent).toContain('Bob E.');
    expect(screen.getByTestId('request-person-problem')).toBeTruthy();
    const next = model(DANA);
    // What is on the screen as the first effect of the new member runs: the frame a member could see.
    const frames: string[] = [];
    const attach = next.attach;
    next.attach = (kind) => {
      frames.push(screen.getByTestId('screen-pay-request').textContent ?? '');
      return attach(kind);
    };
    shown.rerender(view(next));
    await act(async () => undefined);
    expect(frames.length).toBeGreaterThan(0);
    expect(frames[0]).not.toContain('Bob E.');
    expect(frames[0]).not.toContain(COPY.en['pay.confirm.unverified']);
    expect(screen.getByTestId('request-person').textContent).not.toContain('Bob E.');
  });
});
