// @vitest-environment jsdom
// T-1892: the amount screen says why an amount cannot be used. T-1948: who it goes to, the currency control, the large amount and
// "Request it instead".
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { uuidv7, type Currency } from '@zuz/domain';
import { ApiError } from '@zuz/sdk';
import { ApiProvider, type Account, type Api } from '../../src/api.ts';
import type { PayApi, PerDiemApi, PerDiemSendApi } from '../../src/api.ts';
import { createOpenSends } from '../../src/open-send.ts';
import { createPerDiemSends } from '../../src/per-diem-send.ts';
import { memorySession } from '../../src/session.ts';
import { COPY, LocaleProvider } from '../../src/i18n.ts';
import { memoryRouter, RouterProvider } from '../../src/navigation.ts';
import { createSpentFlows } from '../../src/spent-flows.ts';
import { createUnansweredAsks } from '../../src/unanswered-asks.ts';
import { AmountView } from './amount.tsx';
import { createPayModel, formatMoney, type PayState } from './pay.model.ts';
import { RequestView } from './request.tsx';
import { ConfirmView } from './confirm.tsx';
import PayHomeScreen, { PayHomeView, PerDiemNotice } from './index.tsx';
import { SessionProvider } from '../../src/session.ts';
import { RecipientView } from './recipient.tsx';
import { WhoView } from './who.tsx';
import { SplitView } from './split.tsx';
import { QrView } from './qr.tsx';
import { RequestLinkView } from './request-link.tsx';
import { createRequestLinkModel } from './request-link.model.ts';
import { InboxView } from './inbox.tsx';

afterEach(cleanup);

describe('M14 the amount (TST-PAY-001)', () => {
  it.each(['en', 'he'] as const)('"1,50" shows the field words and goes nowhere (%s)', async (locale) => {
    const pay = { listAccounts: async () => ({ items: [] }), listRequests: async () => ({ items: [] }) } as unknown as PayApi;
    const router = memoryRouter('/pay/amount');
    const model = createPayModel({ pay, router, newKey: () => 'k-1', now: () => new Date(0), me: '11111111-1111-7111-8111-111111111111' }, { recipient: '22222222-2222-7222-8222-222222222222' });
    render(
      <LocaleProvider value={locale}>
        <RouterProvider value={router}>
          <AmountView model={model} />
        </RouterProvider>
      </LocaleProvider>,
    );
    await act(async () => undefined);
    fireEvent.change(screen.getByTestId('amount-input'), { target: { value: '1,50' } });
    await act(async () => void fireEvent.click(screen.getByTestId('amount-continue')));
    expect(screen.getByText(COPY[locale]['pay.amount.invalid'])).toBeTruthy();
    expect(router.current()).toBe('/pay/amount');
  });
});

// T-1957: an amount step reached again after a send with no answer says so.
describe.each(['en', 'he'] as const)('M14 after no answer (T-1957, %s)', (locale) => {
  it('says to check the activity, and typing takes the words away', async () => {
    const pay = { listAccounts: async () => ({ items: [] }), listRequests: async () => ({ items: [] }) } as unknown as PayApi;
    const flow = uuidv7();
    const spent = createSpentFlows({ getItem: () => null, setItem: () => undefined });
    spent.mark('11111111-1111-7111-8111-111111111111', flow);
    const model = createPayModel({ pay, router: memoryRouter('/pay/amount'), newKey: () => 'k-1', now: () => new Date(), me: '11111111-1111-7111-8111-111111111111', spent }, { recipient: '22222222-2222-7222-8222-222222222222', flow });
    render(
      <LocaleProvider value={locale}>
        <RouterProvider value={memoryRouter('/pay/amount')}>
          <AmountView model={model} />
        </RouterProvider>
      </LocaleProvider>,
    );
    await act(async () => undefined);
    expect(screen.getByTestId('amount-unanswered').textContent).toBe(COPY[locale]['pay.amount.unanswered']);
    fireEvent.change(screen.getByTestId('amount-input'), { target: { value: '50' } });
    expect(screen.queryByTestId('amount-unanswered')).toBeNull();
  });
});

const ME = '11111111-1111-7111-8111-111111111111';
const BOB = '22222222-2222-7222-8222-222222222222';
const purse = (currency: Currency, minor: string): Account => ({ id: `acc-${currency}`, currency, settled: { minor, currency }, holds: { minor: '0', currency }, available: { minor, currency } });
const TWO = [purse('ILS', '124050'), purse('USD', '50000')];
const apiError = (status: number, code: 'NOT_FOUND' | 'RATE_LIMITED') => new ApiError(status, { type: 'about:blank', title: code, status, code });

interface Setup {
  locale?: 'en' | 'he';
  accounts?: Account[];
  resolve?: PayApi['resolveRecipient'];
  initial?: Partial<Pick<PayState, 'recipient' | 'amountText' | 'note' | 'currency' | 'flow'>>;
}

async function mount({ locale = 'en', accounts = TWO, resolve = async () => ({ partyId: BOB, displayName: 'Avi E.', canReceive: true }), initial = {} }: Setup = {}) {
  const wrote = vi.fn();
  const pay = { listAccounts: async () => ({ items: accounts }), listRequests: async () => ({ items: [] }), resolveRecipient: vi.fn(resolve), send: wrote, createRequest: wrote, preview: wrote } as unknown as PayApi;
  const router = memoryRouter('/pay/amount');
  const model = createPayModel({ pay, router, newKey: () => 'k-1', now: () => new Date(), me: ME }, { recipient: BOB, ...initial });
  const view = render(
    <LocaleProvider value={locale}>
      <RouterProvider value={router}>
        <AmountView model={model} />
      </RouterProvider>
    </LocaleProvider>,
  );
  await act(async () => undefined);
  return { pay, router, model, wrote, view };
}
const type = (value: string) => fireEvent.change(screen.getByTestId('amount-input'), { target: { value } });
const press = (id: string) => act(async () => void fireEvent.click(screen.getByTestId(id)));
const disabled = (id: string) => screen.getByTestId(id).getAttribute('aria-disabled') === 'true';
const person = () => screen.getByTestId('amount-person');
const run = (v: string) => `\u2068${v}\u2069`;

describe.each(['en', 'he'] as const)('M14 who it goes to (TST-PAY-001, %s)', (locale) => {
  const copy = COPY[locale];
  const member = copy['pay.confirm.aMember'];

  it('is the name the API gives, as its own run, asked by member id once, and the id is nowhere on the page', async () => {
    const t = await mount({ locale });
    expect(person().textContent).toContain(run('Avi E.'));
    expect(person().textContent).toContain(copy['pay.amount.member']);
    expect(person().textContent).toContain(copy['pay.amount.change']);
    expect(vi.mocked(t.pay.resolveRecipient).mock.calls).toEqual([[{ memberId: BOB }]]);
    expect(document.body.innerHTML).not.toContain(BOB);
  });

  it('is "a Zuz member" until the name is known and when there is none', async () => {
    await mount({ locale, resolve: () => new Promise(() => undefined) });
    expect(person().textContent).toContain(member);
    cleanup();
    await mount({ locale, resolve: async () => ({ partyId: BOB, canReceive: true }) });
    expect(person().textContent).toBe(`${member}${copy['pay.amount.change']}`);
    expect(document.body.innerHTML).not.toContain(BOB);
  });

  it.each([
    ['gone', async () => { throw apiError(404, 'NOT_FOUND'); }, 'pay.confirm.recipientGone'],
    ['not verified', async () => ({ partyId: BOB, displayName: 'Avi E.', canReceive: false }), 'pay.confirm.unverified'],
  ] as const)('a recipient who is %s shows what the confirm sheet shows, keeps it while typing, and Continue still works', async (_n, resolve, key) => {
    const t = await mount({ locale, resolve: resolve as PayApi['resolveRecipient'] });
    expect(screen.getByTestId('amount-problem').textContent).toBe(copy[key]);
    type('50');
    expect(screen.getByTestId('amount-problem').textContent).toBe(copy[key]);
    await press('amount-continue');
    expect(t.router.current()).toContain('/pay/confirm?');
    expect(document.body.innerHTML).not.toContain(BOB);
  });

  it('a lookup that fails any other way shows nothing and names nobody', async () => {
    await mount({ locale, resolve: async () => { throw apiError(429, 'RATE_LIMITED'); } });
    expect(person().textContent).toContain(member);
    expect(screen.queryByTestId('amount-problem')).toBeNull();
  });

  it('a name with markup shows as text', async () => {
    const name = '<b>x</b><img src=x>';
    await mount({ locale, resolve: async () => ({ partyId: BOB, displayName: name, canReceive: true }) });
    expect(person().textContent).toContain(name);
    expect(person().querySelector('b')).toBeNull();
    expect(person().querySelector('img[src="x"]')).toBeNull();
  });

  it('"Change" opens the recipient step with nothing in the address', async () => {
    const t = await mount({ locale, initial: { amountText: '50', note: 'for Avi', currency: 'USD' } });
    await press('amount-change');
    expect(t.router.current()).toBe('/pay/recipient');
  });
});

describe.each(['en', 'he'] as const)('M14 the currency and what is available (TST-PAY-001, %s)', (locale) => {
  const copy = COPY[locale];
  const line = (amount: string) => copy['pay.amount.purseAvailable'].replace('{available}', run(amount));
  const money = (minor: bigint, currency: Currency) => formatMoney({ minor, currency }, locale);

  it('the control changes the currency and the line under the amount, and not what was typed', async () => {
    const t = await mount({ locale, initial: { currency: 'USD' } });
    expect(screen.getByRole('radiogroup').getAttribute('aria-label') ?? '').toBe(copy['pay.amount.purse']);
    expect(screen.getByTestId('amount-purse-USD').getAttribute('aria-label')).toBe(`${copy['pay.amount.dollars']}, ${line(money(50_000n, 'USD'))}`);
    type('12.5');
    expect(screen.getByTestId('amount-under').textContent).toBe(line(money(50_000n, 'USD')));
    await press('amount-purse-ILS');
    expect(t.model.store.get().currency).toBe('ILS');
    expect(screen.getByTestId('amount-under').textContent).toBe(line(money(124_050n, 'ILS')));
    expect((screen.getByTestId('amount-input') as HTMLInputElement).value).toBe('12.5');
    expect(screen.getByTestId('amount-sign').textContent).toBe('₪');
  });

  it('keeps the purse the model chose', async () => {
    await mount({ locale, accounts: [purse('ILS', '0'), purse('USD', '50000')] });
    expect(screen.getByTestId('amount-purse-USD').getAttribute('aria-checked')).toBe('true');
    expect(screen.getByTestId('amount-sign').textContent).toBe('$');
  });

  it('with one purse, and with none, there is no control', async () => {
    await mount({ locale, accounts: [purse('USD', '50000')] });
    expect(screen.queryByRole('radiogroup')).toBeNull();
    expect(screen.getByTestId('amount-under').textContent).toBe(line(money(50_000n, 'USD')));
    cleanup();
    await mount({ locale, accounts: [] });
    expect(screen.queryByRole('radiogroup')).toBeNull();
  });

  // The recipient step puts its currency in the address, held or not.
  it('with one purse and the other currency in the address, both are offered, so the member can leave it', async () => {
    const t = await mount({ locale, accounts: [purse('USD', '50000')], initial: { currency: 'ILS', amountText: '5' } });
    expect(screen.getByTestId('amount-purse-ILS').getAttribute('aria-checked')).toBe('true');
    expect(screen.getByTestId('amount-under').textContent).toBe(line(money(0n, 'ILS')));
    await press('amount-purse-USD');
    expect(t.model.store.get().currency).toBe('USD');
    expect(screen.queryByRole('radiogroup')).toBeNull();
  });

  it('says nothing is available only once the accounts are read', async () => {
    const pay = { listAccounts: () => new Promise(() => undefined), listRequests: async () => ({ items: [] }) } as unknown as PayApi;
    const router = memoryRouter('/pay/amount');
    render(
      <LocaleProvider value={locale}>
        <RouterProvider value={router}>
          <AmountView model={createPayModel({ pay, router, newKey: () => 'k', now: () => new Date(), me: ME }, { recipient: BOB })} />
        </RouterProvider>
      </LocaleProvider>,
    );
    await act(async () => undefined);
    expect(screen.queryByTestId('amount-under')).toBeNull();
  });
});

describe.each(['en', 'he'] as const)('M14 what cannot be sent (TST-PAY-001, %s)', (locale) => {
  const copy = COPY[locale];

  it.each([
    ['1,50', 'pay.amount.invalid'],
    ['0', 'pay.amount.zero'],
  ] as const)('%s: the words are by the amount and announced, and nothing is sent', async (text, key) => {
    const t = await mount({ locale, initial: { currency: 'USD' } });
    type(text);
    await press('amount-continue');
    const said = screen.getByRole('alert');
    expect([said.textContent, said.getAttribute('data-testid')]).toEqual([copy[key], 'amount-error']);
    expect(screen.queryByTestId('amount-problem')).toBeNull();
    expect(t.router.current()).toBe('/pay/amount');
    expect(t.wrote).not.toHaveBeenCalled();
  });

  it.each(['500.01', '1'.repeat(17)])('%s is more than is available: said by the amount, with what is', async (text) => {
    const t = await mount({ locale, initial: { currency: 'USD' } });
    type(text);
    await press('amount-continue');
    const available = t.model.store.get().error?.vars?.['available'] as string;
    expect(available).toContain('500.00');
    expect(screen.getByTestId('amount-error').textContent).toBe(copy['pay.amount.insufficient'].replace('{available}', run(available)));
    expect(t.router.current()).toBe('/pay/amount');
    expect(t.wrote).not.toHaveBeenCalled();
  });

  it('25 digits are no amount, as the model has it', async () => {
    const t = await mount({ locale, initial: { currency: 'USD' } });
    type('1'.repeat(25));
    await press('amount-continue');
    expect(screen.getByTestId('amount-error').textContent).toBe(copy['pay.amount.invalid']);
    expect(t.router.current()).toBe('/pay/amount');
  });

  it('with no amount, or only spaces, neither button does anything', async () => {
    const t = await mount({ locale });
    for (const text of ['', '  ']) {
      type(text);
      expect([disabled('amount-continue'), disabled('amount-request')], JSON.stringify(text)).toEqual([true, true]);
    }
    await press('amount-request');
    expect(t.router.current()).toBe('/pay/amount');
    type('5');
    expect([disabled('amount-continue'), disabled('amount-request')]).toEqual([false, false]);
  });

  it('nothing is sent from this step: Continue only opens the sheet, with the four values', async () => {
    const t = await mount({ locale, initial: { currency: 'USD', flow: 'f-1' } });
    type('50');
    fireEvent.change(screen.getByTestId('amount-note'), { target: { value: 'groceries' } });
    await press('amount-continue');
    expect(t.router.current()).toBe(`/pay/confirm?to=${BOB}&amount=50&currency=USD&note=groceries`);
    expect(t.wrote).not.toHaveBeenCalled();
  });
});

describe.each(['en', 'he'] as const)('M14 "Request it instead" (TST-PAY-004, %s)', (locale) => {
  it('carries person, amount, currency, note and pass; the request goes out once, only after "Send request", and the pass is spent', async () => {
    const spent = createSpentFlows({ getItem: () => null, setItem: () => undefined });
    const asks = createUnansweredAsks();
    const calls: unknown[][] = [];
    const pay = { listAccounts: async () => ({ items: TWO }), listRequests: async () => ({ items: [] }), resolveRecipient: async () => ({ partyId: BOB, displayName: 'Avi E.', canReceive: true }), createRequest: async (...a: unknown[]) => (calls.push(a), { id: 'r-1', status: 'open' }) } as unknown as PayApi;
    const router = memoryRouter('/pay/amount');
    let keys = 0;
    const deps = { pay, router, newKey: () => `key-${++keys}`, now: () => new Date(), me: ME, spent, asks };
    const draw = (node: React.ReactNode) =>
      render(
        <LocaleProvider value={locale}>
          <ApiProvider value={{ requestLinks: { list: async () => ({ items: [] }) } } as unknown as Api}>
            <RouterProvider value={router}>{node}</RouterProvider>
          </ApiProvider>
        </LocaleProvider>,
      );
    const amount = createPayModel(deps, { recipient: BOB, currency: 'ILS' });
    draw(<AmountView model={amount} />);
    await act(async () => undefined);
    await press('amount-purse-USD');
    type('49.90');
    fireEvent.change(screen.getByTestId('amount-note'), { target: { value: 'Shabbat & more' } });
    await press('amount-request');
    const address = router.current();
    const [path, query] = address.split('?') as [string, string];
    const q = Object.fromEntries(new URLSearchParams(query));
    expect(path).toBe('/pay/request');
    expect(q).toEqual({ to: BOB, amount: '49.90', currency: 'USD', note: 'Shabbat & more', flow: amount.store.get().flow });
    expect(calls).toEqual([]);
    cleanup();
    draw(<RequestView model={createPayModel(deps, { recipient: q['to']!, amountText: q['amount']!, currency: q['currency'] as Currency, note: q['note']!, flow: q['flow']! })} />);
    await act(async () => undefined);
    expect(calls).toEqual([]);
    await press('request-send');
    expect(screen.queryByTestId('request-send')).toBeNull();
    expect(calls).toEqual([[{ payerPartyId: BOB, amount: { minor: '4990', currency: 'USD' }, note: 'Shabbat & more' }, 'key-1']]);
    cleanup();
    draw(<AmountView model={createPayModel(deps, { recipient: BOB, amountText: q['amount']!, currency: 'USD', note: q['note']!, flow: q['flow']! })} />);
    await act(async () => undefined);
    expect((screen.getByTestId('amount-input') as HTMLInputElement).value).toBe('');
    expect((screen.getByTestId('amount-note') as HTMLInputElement).value).toBe('');
  });
});

describe.each(['en', 'he'] as const)('M14 the note (TST-PAY-001, %s)', (locale) => {
  const help = COPY[locale]['pay.amount.noteHelper'];
  const note = () => screen.getByTestId('amount-note');
  const shown = () => screen.queryAllByText(help).filter((e) => !e.closest('#amount-note-help'));
  const described = () => document.getElementById(note().getAttribute('aria-describedby') ?? '')?.textContent;

  it('says who sees it only while it has focus or text, and a screen reader always has it', async () => {
    await mount({ locale });
    expect(shown()).toHaveLength(0);
    expect(described()).toBe(help);
    act(() => void note().focus());
    expect(shown()).toHaveLength(1);
    act(() => void note().blur());
    // T-1952: the line keeps its place, unseen, so that nothing under it moves while a button is pressed.
    expect(shown()).toHaveLength(1);
    expect(shown()[0]!.style.opacity).toBe('0');
    expect(shown()[0]!.getAttribute('aria-hidden')).toBe('true');
    act(() => void note().focus());
    expect(shown()[0]!.style.opacity).toBe('');
    act(() => void note().blur());
    fireEvent.change(note(), { target: { value: 'x' } });
    expect(shown()).toHaveLength(1);
    expect(described()).toBe(help);
  });
});

describe('M14 while a write is out (T-1948)', () => {
  it('neither the amount, the currency, the note nor the person can be changed', async () => {
    const t = await mount({ initial: { amountText: '50', currency: 'USD' } });
    act(() => t.model.store.patch({ busy: true }));
    await press('amount-purse-ILS');
    type('7');
    fireEvent.change(screen.getByTestId('amount-note'), { target: { value: 'other' } });
    const s = t.model.store.get();
    expect([s.currency, s.amountText, s.note]).toEqual(['USD', '50', '']);
    expect(screen.queryByTestId('amount-change')).toBeNull();
  });
});

describe('M14 the layout (T-1948)', () => {
  it('fills the screen so that the buttons sit at the bottom when there is room, and scroll with it when there is not', async () => {
    await mount();
    const request = screen.getByTestId('amount-request');
    let scroller: HTMLElement | null = request;
    while (scroller && !/auto|scroll/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
    expect(scroller).not.toBeNull();
    expect(scroller!.contains(screen.getByTestId('amount-continue'))).toBe(true);
    expect(scroller!.contains(screen.getByTestId('amount-input'))).toBe(true);
    expect(getComputedStyle(scroller!.firstElementChild!).flexGrow).toBe('1');
  });
});

// T-1933: the per-diem source and what its bank answers, on the screens. The send service is the real one over a fake server.
const DIEM = '44444444-4444-7444-8444-444444444444';
const jwt = (sub: string) => `h.${btoa(JSON.stringify({ sub }))}.s`;

function diemWorld(over: { list?: 'ok' | 'none' | 'off' | 'fails'; send?: object | 'lost' | 'waits'; get?: object; reach?: 'no' | 'down' } = {}) {
  const world = { list: 'ok', send: { id: 's1', state: 'settled', amount: { minor: '5000', currency: 'USD' }, createdAt: '2026-12-23T00:00:00Z' } as object | string, get: {} as object, ...over };
  const calls: string[] = [];
  const api = {
    list: async () => {
      if (world.list === 'off') throw new ApiError(404, { type: 'about:blank', title: 'FEATURE_OFF', status: 404, code: 'FEATURE_OFF' });
      if (world.list === 'fails') throw new Error('down');
      return { items: world.list === 'none' ? [] : [{ enrolmentId: DIEM, institutionId: 'i', institutionName: 'The School', hasCard: false }] };
    },
    resolveRecipient: async () => {
      if (world.reach === 'down') throw new Error('down');
      if (world.reach === 'no') throw new ApiError(404, { type: 'about:blank', title: 'NOT_FOUND', status: 404, code: 'NOT_FOUND' });
      return { partyId: BOB };
    },
    sends: async () => ({ items: [] }),
    send: async () => {
      calls.push('send');
      if (world.send === 'lost') throw new Error('lost');
      if (world.send === 'waits') await new Promise(() => undefined);
      return world.send;
    },
    getSend: async () => (calls.push('get'), world.get),
    cancelSend: async () => world.get,
    closeSendKey: async () => ({ closed: true as const }),
  } as unknown as PerDiemApi & PerDiemSendApi;
  const items = new Map<string, string>();
  const store = { getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => void items.set(k, v) };
  /** A run of the app over the same device. */
  const run = () => {
    const session = memorySession('d');
    session.signIn({ accessToken: jwt(ME), refreshToken: 'r', accessExpiresAt: '2099-01-01T00:00:00Z' });
    return createPerDiemSends({ api, openSends: createOpenSends(store), session, locks: 'one_screen' });
  };
  return { world, calls, api, run };
}

describe.each(['en', 'he'] as const)('M14 pay from a per-diem (T-1933, %s)', (locale) => {
  async function diemMount(over: Parameters<typeof diemWorld>[0] = {}) {
    const d = diemWorld(over);
    const pay = { listAccounts: async () => ({ items: TWO }), listRequests: async () => ({ items: [] }), resolveRecipient: async () => ({ partyId: BOB, displayName: 'Avi E.', canReceive: true }) } as unknown as PayApi;
    const router = memoryRouter('/pay/amount');
    const sends = d.run();
    const model = createPayModel({ pay, router, newKey: () => 'k-1', now: () => new Date(), me: ME, perDiem: { api: d.api, sends }, names: new Map() }, { recipient: BOB });
    render(
      <LocaleProvider value={locale}>
        <RouterProvider value={router}>
          <AmountView model={model} />
        </RouterProvider>
      </LocaleProvider>,
    );
    await act(async () => undefined);
    return { ...d, router, model, sends };
  }

  it('with one, lists it above the purses, chosen, with no purse control and no balance of its own', async () => {
    const t = await diemMount();
    const row = screen.getByTestId(`amount-source-${DIEM}`);
    expect(row.textContent).toContain('The School');
    const selected = (id: string) => screen.getByTestId(id).getAttribute('aria-selected') ?? screen.getByTestId(id).getAttribute('aria-pressed');
    expect([selected(`amount-source-${DIEM}`), selected('amount-purse-ILS'), selected('amount-purse-USD')]).toEqual(['true', 'false', 'false']);
    expect(t.model.store.get().source).toBe(DIEM);
    expect(screen.queryByRole('radiogroup')).toBeNull();
    expect(screen.getByTestId('amount-purse-ILS').textContent).toContain('1,240.50');
    expect(screen.getByTestId('amount-sources').textContent!.indexOf('The School')).toBeLessThan(screen.getByTestId('amount-sources').textContent!.indexOf('1,240.50'));
    fireEvent.change(screen.getByTestId('amount-input'), { target: { value: '900' } });
    await press('amount-request');
    expect(t.router.current()).toContain('/pay/request?');
    expect(t.router.current()).toContain('currency=USD');
    expect(t.router.current()).not.toContain(DIEM);
  });

  it('one that cannot pay this person is shown off with its reason, and Continue waits for a tap on a purse', async () => {
    await diemMount({ reach: 'no' });
    expect(screen.getByTestId(`amount-source-${DIEM}`).textContent).toContain(COPY[locale]['pay.perDiem.cannotPay']);
    fireEvent.change(screen.getByTestId('amount-input'), { target: { value: '5' } });
    expect(disabled('amount-continue')).toBe(true);
    await press('amount-purse-ILS');
    expect(disabled('amount-continue')).toBe(false);
  });

  it('a check that fails is said on the account, with Try again', async () => {
    const t = await diemMount({ reach: 'down' });
    expect(screen.getByTestId(`amount-source-${DIEM}`).textContent).toContain(COPY[locale]['pay.perDiem.notChecked']);
    delete t.world.reach;
    await press('amount-source-retry');
    expect(screen.queryByTestId('amount-source-retry')).toBeNull();
    expect(t.model.store.get().source).toBe(DIEM);
  });

  it('Continue is off until the list is read and a source is chosen', async () => {
    const d = diemWorld();
    d.api.list = () => new Promise(() => undefined);
    const pay = { listAccounts: async () => ({ items: TWO }), listRequests: async () => ({ items: [] }), resolveRecipient: async () => ({ partyId: BOB, canReceive: true }) } as unknown as PayApi;
    const router = memoryRouter('/pay/amount');
    const model = createPayModel({ pay, router, newKey: () => 'k-1', now: () => new Date(), me: ME, perDiem: { api: d.api, sends: d.run() }, names: new Map() }, { recipient: BOB });
    render(
      <LocaleProvider value={locale}>
        <RouterProvider value={router}>
          <AmountView model={model} />
        </RouterProvider>
      </LocaleProvider>,
    );
    await act(async () => undefined);
    fireEvent.change(screen.getByTestId('amount-input'), { target: { value: '5' } });
    expect(disabled('amount-continue')).toBe(true);
  });

  it.each(['none', 'off', 'fails'] as const)('with the list %s, the step has the control and no list', async (list) => {
    await diemMount({ list });
    expect(screen.queryByTestId('amount-sources')).toBeNull();
    expect(screen.getByTestId('amount-purse-USD')).toBeTruthy();
  });

  it.each(['off', 'fails'] as const)('a kept outcome is shown with the list %s, and closed only by its button', async (list) => {
    const d = diemWorld();
    const sends = d.run();
    await sends.send({ enrolmentId: DIEM, body: { toPartyId: BOB, amount: { minor: '5000', currency: 'USD' } } });
    d.world.list = list;
    const pay = { listAccounts: async () => ({ items: TWO }), listRequests: async () => ({ items: [] }), resolveRecipient: async () => ({ partyId: BOB, canReceive: true }) } as unknown as PayApi;
    const router = memoryRouter('/pay');
    const make = () => createPayModel({ pay, router, newKey: () => 'k-1', now: () => new Date(), me: ME, perDiem: { api: d.api, sends }, names: new Map() }, { recipient: BOB });
    const screens = [() => <AmountView model={make()} />, () => <PayHomeView model={make()} me={ME} />, () => <InboxView model={make()} me={ME} />, () => <ConfirmView model={make()} />];
    for (const Page of screens) {
      render(
        <LocaleProvider value={locale}>
          <RouterProvider value={router}>
            <Page />
          </RouterProvider>
        </LocaleProvider>,
      );
      await act(async () => undefined);
      expect(screen.getByTestId('diem-kept')).toBeTruthy();
      cleanup();
    }
  });
});

// Review of T-1933: the source shown is the source used, and a kept outcome is on every pay screen.
describe.each(['en', 'he'] as const)('M14 with a per-diem in the address (T-1933, %s)', (locale) => {
  const copy = COPY[locale];
  let reaching: 'no' | undefined;
  async function mountFrom(list: 'ok' | 'none' | 'off' | 'fails', from = DIEM) {
    const d = diemWorld({ list, ...(reaching ? { reach: reaching } : {}) });
    reaching = undefined;
    const pay = { listAccounts: async () => ({ items: TWO }), listRequests: async () => ({ items: [] }), resolveRecipient: async () => ({ partyId: BOB, canReceive: true }) } as unknown as PayApi;
    const router = memoryRouter('/pay/amount');
    const model = createPayModel({ pay, router, newKey: () => 'k-1', now: () => new Date(), me: ME, perDiem: { api: d.api, sends: d.run() }, names: new Map() }, { recipient: BOB, amountText: '5', currency: 'USD', source: from });
    render(
      <LocaleProvider value={locale}>
        <RouterProvider value={router}>
          <AmountView model={model} />
        </RouterProvider>
      </LocaleProvider>,
    );
    await act(async () => undefined);
    return { ...d, model, router };
  }
  const marked = (id: string) => screen.getByTestId(id).getAttribute('aria-selected') ?? screen.getByTestId(id).getAttribute('aria-pressed');

  it.each(['off', 'fails'] as const)('a list that is %s is said, with a retry; no purse is marked and Continue waits', async (list) => {
    const t = await mountFrom(list);
    expect(screen.getByTestId('amount-source-failed').textContent).toBe(copy['pay.perDiem.listFailed']);
    expect([marked('amount-purse-ILS'), marked('amount-purse-USD')]).toEqual(['false', 'false']);
    expect(screen.queryByRole('radiogroup')).toBeNull();
    expect(disabled('amount-continue')).toBe(true);
    t.world.list = 'ok';
    await press('amount-source-retry');
    expect(screen.queryByTestId('amount-source-failed')).toBeNull();
    expect(marked(`amount-source-${DIEM}`)).toBe('true');
    expect(disabled('amount-continue')).toBe(false);
  });

  it('an account in the address that cannot pay this person keeps Continue waiting, and a purse is offered', async () => {
    reaching = 'no';
    await mountFrom('ok');
    expect(marked(`amount-source-${DIEM}`)).toBe('true');
    expect(screen.getByTestId(`amount-source-${DIEM}`).textContent).toContain(copy['pay.perDiem.cannotPay']);
    expect(disabled('amount-continue')).toBe(true);
    await press('amount-purse-ILS');
    expect(disabled('amount-continue')).toBe(false);
  });

  it('a tap on a purse is the way on, and it is then the source', async () => {
    const t = await mountFrom('fails');
    await press('amount-purse-ILS');
    expect([t.model.store.get().source, t.model.store.get().currency]).toEqual(['purse', 'ILS']);
    expect(screen.queryByTestId('amount-source-failed')).toBeNull();
    expect(disabled('amount-continue')).toBe(false);
  });

  it.each([['ok', '99999999-9999-7999-8999-999999999999'], ['none', DIEM]] as const)('an account that is not in the list (%s) is said, and a purse is offered', async (list, from) => {
    await mountFrom(list, from);
    expect(screen.getByTestId('amount-source-gone').textContent).toBe(copy['pay.perDiem.gone']);
    expect(disabled('amount-continue')).toBe(true);
    await press('amount-purse-USD');
    expect(screen.queryByTestId('amount-source-gone')).toBeNull();
    expect(disabled('amount-continue')).toBe(false);
  });
});

describe.each(['en', 'he'] as const)('a kept outcome on the other pay screens (T-1933, %s)', (locale) => {
  it('is on the recipient, who, request, split, code and request link screens', async () => {
    const d = diemWorld();
    const sends = d.run();
    await sends.send({ enrolmentId: DIEM, body: { toPartyId: BOB, amount: { minor: '5000', currency: 'USD' } } });
    const pay = { listAccounts: async () => ({ items: TWO }), listRequests: async () => ({ items: [] }), resolveRecipient: async () => ({ partyId: BOB, canReceive: true }), organizations: async () => ({ items: [] }) } as unknown as PayApi;
    const router = memoryRouter('/pay');
    const make = () => createPayModel({ pay, router, newKey: () => 'k-1', now: () => new Date(), me: ME, perDiem: { api: d.api, sends }, names: new Map() }, { recipient: BOB });
    const links = () => createRequestLinkModel({ links: { list: async () => ({ items: [] }) } as never, share: async () => undefined, router, linkBase: 'https://zuz.test', locale });
    const screens = [() => <RecipientView model={make()} />, () => <WhoView model={make()} />, () => <RequestView model={make()} />, () => <SplitView model={make()} />, () => <QrView model={make()} />, () => <RequestLinkView model={links()} notice={<PerDiemNotice model={make()} />} />];
    for (const Page of screens) {
      render(
        <LocaleProvider value={locale}>
          <ApiProvider value={{ requestLinks: { list: async () => ({ items: [] }) }, pay } as unknown as Api}>
            <RouterProvider value={router}>
              <Page />
            </RouterProvider>
          </ApiProvider>
        </LocaleProvider>,
      );
      await act(async () => undefined);
      expect(screen.queryAllByTestId('diem-kept')).toHaveLength(1);
      cleanup();
    }
  });
});

describe('the pay screens in the app (T-1933)', () => {
  it('without the per-diem service a screen is an error, not a screen with no lock', () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const api = { pay: {}, perDiem: {}, club: {}, recipientInvites: {} } as unknown as Api;
    expect(() =>
      render(
        <ApiProvider value={api}>
          <SessionProvider value={memorySession('d')}>
            <RouterProvider value={memoryRouter('/pay')}>
              <PayHomeScreen />
            </RouterProvider>
          </SessionProvider>
        </ApiProvider>,
      ),
    ).toThrow('PerDiemSendsProvider is missing');
    quiet.mockRestore();
  });
});
