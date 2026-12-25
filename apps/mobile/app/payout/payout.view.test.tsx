// @vitest-environment jsdom
// T-1775 (TST-PO-001): the review shows what will be sent, in both languages; with payouts off there is no field.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as ReactNative from 'react-native';
import { memoryRouter, RouterProvider } from '../../src/navigation.ts';
import { FlowEndContext, type FlowEnd } from '../../src/flow-end.ts';
import { createStore } from '../../src/model.ts';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ApiError } from '@zuz/sdk';
import { ApiProvider, type Api } from '../../src/api.ts';
import { intlLocale, LocaleProvider, t, type Locale } from '../../src/i18n.ts';
import { PasskeyCancelled } from '../../src/passkeys.ts';
import NewPayoutScreen, { NewPayoutView } from './new.tsx';
import { createPayoutModel, forgetUnanswered } from './payout.model.ts';
import PayoutDetailScreen from './[id].tsx';
import PayoutListScreen from './index.tsx';
import { CloseView } from '../settings/close.tsx';
import { createCloseModel } from '../settings/close.model.ts';
import { ParamsProvider } from '../../src/navigation.ts';

afterEach(() => {
  cleanup();
  forgetUnanswered();
  phone.os = 'web';
  phone.listeners.length = 0;
});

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

async function mount(locale: Locale, payouts = 'ok', failures: Error[] = []) {
  const api = {
    status: { get: async () => ({ capabilities: { payouts } }) },
    wallet: { listAccounts: async () => ({ items: [{ currency: 'ILS', available: { minor: '800000', currency: 'ILS' } }] }) },
    payouts: {
      create: async () => {
        const failure = failures.shift();
        if (failure) throw failure;
        return { id: 'p1', state: 'cooling_off', amount: { minor: '125050', currency: 'ILS' }, scheduledFor: '2026-12-23T10:00:00Z' };
      },
    },
  } as unknown as Api;
  const router = memoryRouter('/payout/new');
  const view = render(
    <LocaleProvider value={locale}>
      <ApiProvider value={api}>
        <RouterProvider value={router}>
          <NewPayoutScreen />
        </RouterProvider>
      </ApiProvider>
    </LocaleProvider>,
  );
  await act(async () => undefined);
  return { router, view };
}
const type = (field: string, value: string) => act(async () => void fireEvent.change(screen.getByTestId(`payout-${field}`), { target: { value } }));
const press = (id: string) => act(async () => void fireEvent.click(screen.getByTestId(id)));
const shown = () => document.body.textContent ?? '';
async function fill() {
  await type('name', 'Dana Levi');
  await type('iban', 'IL62 0108 0000 0009 9999 999');
  await type('amount', '1250.50');
  await type('reference', 'Rent');
  await press('payout-next');
}

describe('payout screen (T-1775)', () => {
  it.each(['en', 'he'] as const)('reviews name, IBAN, amount and reference, then opens the payout (%s)', async (locale) => {
    const { router } = await mount(locale);
    await fill();
    for (const value of ['Dana Levi', 'IL620108000000099999999', locale === 'en' ? '₪1,250.50' : '1,250.50\u00a0₪', 'Rent', t('payout.review.wait', locale)]) expect(shown()).toContain(value);
    expect(getComputedStyle(screen.getByTestId('payout-review-iban')).direction).toBe('ltr');
    await press('payout-confirm');
    expect(router.current()).toBe('/payout/p1?from=new');
    expect(shown()).not.toContain('IL620108000000099999999');
    expect(shown()).not.toContain('Dana Levi');
  });

  it('with an outcome unknown, a cancelled passkey keeps the warning and no text says nothing was sent', async () => {
    await mount('en', 'ok', [new TypeError('network'), new PasskeyCancelled()]);
    await fill();
    await press('payout-confirm');
    await press('payout-confirm');
    expect(shown()).toContain(t('payout.unknown', 'en'));
    expect(shown()).toContain(t('payout.stepUp', 'en'));
    expect(shown()).not.toMatch(/nothing (is|was|has been) sent|not (been )?sent yet/i);
  });

  it.each(['en', 'he'] as const)('for an edited payout, and after reopening, says Confirm sends another one (%s)', async (locale) => {
    const earlier = t('payout.earlier', locale, { amount: locale === 'en' ? '₪1,250.50' : '1,250.50\u00a0₪' });
    const { view } = await mount(locale, 'ok', [new TypeError('network')]);
    await fill();
    await press('payout-confirm');
    expect(shown()).toContain(t('payout.unknown', locale));
    await press('payout-edit');
    await type('amount', '20');
    await press('payout-next');
    expect(shown()).toContain(earlier);
    expect(shown()).not.toContain(t('payout.unknown', locale));
    view.unmount();
    await mount(locale);
    expect(shown()).toContain(earlier);
    expect(shown()).not.toContain('Dana Levi');
  });

  it('CONSENT_REQUIRED offers the documents and comes back to the form', async () => {
    const { router } = await mount('en', 'ok', [new ApiError(422, { type: 'about:blank', title: 'x', status: 422, code: 'CONSENT_REQUIRED' } as ApiError['problem'])]);
    await fill();
    await press('payout-confirm');
    expect(shown()).toContain(t('payout.error.consent', 'en'));
    await press('payout-consent');
    expect(router.current()).toBe('/(auth)/consent?returnTo=%2Fpayout%2Fnew');
  });

  it('closing the screen drops what was typed', async () => {
    const model = createPayoutModel({ payouts: { create: async () => ({}) as never }, status: { get: async () => ({ capabilities: { payouts: 'ok' } }) as never }, wallet: { listAccounts: async () => ({ items: [] }) }, newKey: () => 'key-00000000' });
    const view = render(
      <LocaleProvider value="en">
        <RouterProvider value={memoryRouter()}>
          <NewPayoutView model={model} />
        </RouterProvider>
      </LocaleProvider>,
    );
    await act(async () => undefined);
    await type('iban', 'IL620108000000099999999');
    view.unmount();
    expect(model.store.get().form.iban).toBe('');
  });

  it('links to the list', async () => {
    const { router } = await mount('en');
    await press('payout-list');
    expect(router.current()).toBe('/payout');
  });

  it('with payouts off shows no field', async () => {
    await mount('en', 'off');
    expect(shown()).toContain(t('payout.off', 'en'));
    expect(document.querySelectorAll('input')).toHaveLength(0);
    expect(screen.queryAllByRole('button')).toEqual([]);
  });
});

const IBAN = 'IL620108000000099999999';
// An answer with more than the screens may show: nothing but the last four digits reaches them.
const mine = (over: Record<string, unknown> = {}) => ({ id: 'p1', state: 'cooling_off', amount: { minor: '125050', currency: 'ILS' }, payee: { name: 'Dana Levi', ibanLast4: '9999', iban: IBAN }, reference: 'Rent', createdAt: '2026-12-22T10:00:00Z', scheduledFor: '2026-12-23T10:00:00Z', cancellable: true, ...over });

async function open(locale: Locale, path: '/payout' | '/payout/p1', payouts: Partial<Api['payouts']>) {
  const router = memoryRouter(path);
  render(
    <LocaleProvider value={locale}>
      <ApiProvider value={{ payouts } as unknown as Api}>
        <RouterProvider value={router}>
          <ParamsProvider value={path === '/payout' ? {} : { id: 'p1' }}>{path === '/payout' ? <PayoutListScreen /> : <PayoutDetailScreen />}</ParamsProvider>
        </RouterProvider>
      </ApiProvider>
    </LocaleProvider>,
  );
  await act(async () => undefined);
  return router;
}

describe('payout list and detail screens (T-1776)', () => {
  it.each(['en', 'he'] as const)('the list shows each payout and opens it (%s)', async (locale) => {
    const router = await open(locale, '/payout', { list: async () => ({ items: [mine()], nextCursor: 'c' }) as never });
    for (const value of ['Dana Levi', t('payout.state.cooling_off', locale), locale === 'en' ? '₪1,250.50' : '1,250.50\u00a0₪', t('payout.list.more', locale)]) expect(shown()).toContain(value);
    expect(shown()).not.toContain(IBAN);
    await press('payout-row-p1');
    expect(router.current()).toBe('/payout/p1');
  });

  it.each(['en', 'he'] as const)('an empty list offers a new payout (%s)', async (locale) => {
    const router = await open(locale, '/payout', { list: async () => ({ items: [] }) });
    expect(shown()).toContain(t('payout.list.empty', locale));
    await press('payout-new');
    expect(router.current()).toBe('/payout/new');
  });

  it.each(['en', 'he'] as const)('the detail shows the last four digits only, and asks before it cancels (%s)', async (locale) => {
    let cancels = 0;
    await open(locale, '/payout/p1', { get: async () => mine() as never, cancel: async () => (cancels++, { id: 'p1', state: 'cancelled', amount: { minor: '125050', currency: 'ILS' } }) });
    for (const value of ['Dana Levi', '9999', 'Rent', t('payout.state.cooling_off', locale), t('payout.receipt.due', locale)]) expect(shown()).toContain(value);
    expect(shown()).not.toContain(IBAN);
    expect(getComputedStyle(screen.getByTestId('payout-last4')).direction).toBe('ltr');
    await press('payout-cancel');
    expect(cancels).toBe(0);
    expect(shown()).toContain(t('payout.cancel.ask', locale));
    await press('payout-cancel-yes');
    expect(cancels).toBe(1);
    expect(shown()).toContain(t('payout.state.cancelled', locale));
    expect(screen.queryByTestId('payout-cancel')).toBeNull();
    expect(shown()).not.toContain(t('payout.receipt.due', locale));
  });

  it.each(['en', 'he'] as const)('a payout being checked says so on the list and on its own screen (%s)', async (locale) => {
    const held = () => mine({ state: 'processing', beingChecked: true, cancellable: false, scheduledFor: undefined });
    await open(locale, '/payout', { list: async () => ({ items: [held()] }) as never });
    expect(shown()).toContain(t('payout.state.beingChecked', locale));
    expect(shown()).not.toContain(t('payout.state.processing', locale));
    cleanup();
    await open(locale, '/payout/p1', { get: async () => held() as never });
    for (const key of ['payout.state.beingChecked', 'payout.detail.beingChecked'] as const) expect(shown()).toContain(t(key, locale));
    expect(shown()).not.toContain(t('payout.state.processing', locale));
    expect(screen.queryByTestId('payout-cancel')).toBeNull();
  });

  it.each(['en', 'he'] as const)('a reversed payout says why in plain words and that the money is back (%s)', async (locale) => {
    await open(locale, '/payout/p1', { get: async () => mine({ state: 'reversed', failureCode: 'ACCOUNT_CLOSED', cancellable: false }) as never });
    for (const key of ['payout.state.reversed', 'payout.failure.ACCOUNT_CLOSED', 'payout.detail.returned'] as const) expect(shown()).toContain(t(key, locale));
    expect(shown()).not.toContain('ACCOUNT_CLOSED');
    // The answer still carries a due time; it is shown only while the payout cools off.
    expect(shown()).not.toContain(t('payout.receipt.due', locale));
    expect(screen.queryByTestId('payout-cancel')).toBeNull();
  });

  it('a code with no words of its own is never shown; a payout with no funds to set aside claims no return', async () => {
    await open('en', '/payout/p1', { get: async () => mine({ state: 'failed', failureCode: 'BANK_SAYS_X17', cancellable: false }) as never });
    expect(shown()).toContain(t('payout.failure.other', 'en'));
    expect(shown()).not.toContain('X17');
    cleanup();
    await open('en', '/payout/p1', { get: async () => mine({ state: 'failed', failureCode: 'INSUFFICIENT_FUNDS', cancellable: false }) as never });
    expect(shown()).not.toContain(t('payout.detail.returned', 'en'));
  });

  it.each(['/payout', '/payout/p1'] as const)('%s with payouts off says so and offers nothing', async (path) => {
    const gone = async () => Promise.reject(new ApiError(404, { type: 'about:blank', title: 'x', status: 404, code: 'FEATURE_OFF' } as ApiError['problem']));
    await open('en', path, { list: gone, get: gone });
    expect(shown()).toContain(t('payout.off', 'en'));
    expect(screen.queryAllByRole('button')).toEqual([]);
  });
});

describe('payout screens, further (T-1776)', () => {
  it('a return to the list reads it again from the first page', async () => {
    const asked: (string | undefined)[] = [];
    let state = 'cooling_off';
    const list = async (cursor?: string) => (asked.push(cursor), { items: [mine({ state, id: cursor ? 'p2' : 'p1' })], ...(cursor ? {} : { nextCursor: 'c1' }) }) as never;
    await open('en', '/payout', { list });
    await press('payout-more');
    // The root layout renders only the current route, so going to a payout unmounts the list and Back mounts it anew.
    cleanup();
    state = 'cancelled';
    await open('en', '/payout', { list });
    expect(asked).toEqual([undefined, 'c1', undefined]);
    expect(shown()).toContain(t('payout.state.cancelled', 'en'));
    expect(screen.queryByTestId('payout-row-p2')).toBeNull();
  });

  it.each(['en', 'he'] as const)('an unknown state and reason show general words, and Cancel follows cancellable alone (%s)', async (locale) => {
    const odd = { state: 'on_review_at_bank', failureCode: 'BANK_SAYS_X17' };
    await open(locale, '/payout/p1', { get: async () => mine({ ...odd, cancellable: undefined }) as never });
    expect(shown()).toContain(t('payout.state.other', locale));
    expect(shown()).not.toMatch(/on_review|X17|payout\.state/);
    expect(screen.queryByTestId('payout-cancel')).toBeNull();
    cleanup();
    await open(locale, '/payout/p1', { get: async () => mine(odd) as never });
    expect(screen.getByTestId('payout-cancel')).toBeTruthy();
    cleanup();
    await open(locale, '/payout', { list: async () => ({ items: [mine(odd)] }) as never });
    expect(shown()).toContain(t('payout.state.other', locale));
    expect(shown()).not.toMatch(/on_review|X17|payout\.state/);
  });

  it.each(['en', 'he'] as const)('closing: the words fit the button, and point at support without it (%s)', async (locale) => {
    for (const on of [true, false]) {
      const closure = { state: 'blocked', blockedReason: 'NO_REFUND_SOURCE', balances: [{ currency: 'ILS', available: { minor: '12000', currency: 'ILS' }, holds: { minor: '0', currency: 'ILS' } }], refunds: [] };
      const model = createCloseModel({ closure: { get: async () => closure as never, close: async () => closure as never }, status: { get: async () => ({ capabilities: { payouts: on ? 'ok' : 'off' } }) as never }, newKey: () => 'key-00000000' });
      const router = memoryRouter('/settings/close');
      render(
        <LocaleProvider value={locale}>
          <RouterProvider value={router}>
            <CloseView model={model} />
          </RouterProvider>
        </LocaleProvider>,
      );
      await act(async () => undefined);
      expect(shown()).toContain(t(on ? 'close.blocked.NO_REFUND_SOURCE.payout' : 'close.blocked.NO_REFUND_SOURCE', locale));
      if (on) {
        await press('close-payout');
        expect(router.current()).toBe('/payout/new');
      } else expect(screen.queryByTestId('close-payout')).toBeNull();
      cleanup();
    }
  });
});

describe('telling payouts apart, and a cancel in flight (T-1776)', () => {
  const when = (iso: string, locale: Locale) => new Date(iso).toLocaleString(intlLocale(locale));
  const [OLD, NEW] = ['2026-11-20T08:15:00Z', '2026-12-22T10:00:00Z'];

  it.each(['en', 'he'] as const)('two payouts alike in all but the time show and speak their own date and time (%s)', async (locale) => {
    const settled = { state: 'settled', cancellable: false, scheduledFor: undefined };
    await open(locale, '/payout', { list: async () => ({ items: [mine({ ...settled, id: 'p1', createdAt: NEW }), mine({ ...settled, id: 'p2', createdAt: OLD })] }) as never });
    expect(when(NEW, locale)).not.toBe(when(OLD, locale));
    for (const [id, at] of [['p1', NEW], ['p2', OLD]] as const) {
      const el = screen.getByTestId(`payout-row-${id}`);
      expect(el.textContent).toContain(when(at, locale));
      for (const value of ['Dana Levi', t('payout.state.settled', locale), locale === 'en' ? '₪1,250.50' : '1,250.50\u00a0₪', when(at, locale)]) expect(el.getAttribute('aria-label')).toContain(value);
    }
  });

  it.each(['en', 'he'] as const)('the detail shows when the payout was made (%s)', async (locale) => {
    await open(locale, '/payout/p1', { get: async () => mine({ createdAt: OLD }) as never });
    expect(shown()).toContain(t('payout.detail.created', locale));
    expect(shown()).toContain(when(OLD, locale));
  });

  it('Retry is not offered while a cancel is in flight', async () => {
    let reads = 0;
    let cancels = 0;
    await open('en', '/payout/p1', {
      get: async () => (++reads === 2 ? Promise.reject(new TypeError('network')) : (mine() as never)),
      cancel: async () => (++cancels === 1 ? Promise.reject(new TypeError('network')) : new Promise<never>(() => undefined)),
    });
    await press('payout-cancel');
    await press('payout-cancel-yes');
    await press('payout-retry');
    await press('payout-cancel');
    await press('payout-cancel-yes');
    expect(screen.queryByTestId('payout-retry')).toBeNull();
  });
});

describe('TST-PO-001 no cancel on an earlier read (T-2206, REQ-PO-001)', () => {
  it.each(['en', 'he'] as const)('offers no cancel and no question while the payout could not be read again, and both after a good read (%s)', async (locale) => {
    let reads = 0;
    await open(locale, '/payout/p1', {
      get: async () => (++reads === 2 ? Promise.reject(new TypeError('network')) : (mine() as never)),
      cancel: async () => Promise.reject(new TypeError('network')),
    });
    await press('payout-cancel');
    await press('payout-cancel-yes');
    expect(screen.getByTestId('payout-detail')).toBeTruthy();
    expect(screen.getByTestId('payout-retry')).toBeTruthy();
    for (const id of ['payout-cancel', 'payout-cancel-yes', 'payout-cancel-no']) expect(screen.queryByTestId(id), id).toBeNull();
    expect(shown()).not.toContain(t('payout.cancel.ask', locale));
    await press('payout-retry');
    await press('payout-cancel');
    expect(screen.getByTestId('payout-cancel-yes')).toBeTruthy();
  });
});

describe('the payout amount (T-1892, TST-PAY-001)', () => {
  it.each(['en', 'he'] as const)('"1,50" shows the field words and no review (%s)', async (locale) => {
    await mount(locale);
    await fill();
    await press('payout-edit');
    await type('amount', '1,50');
    await press('payout-next');
    expect(shown()).toContain(t('payout.amount.invalid', locale));
    expect(screen.queryByTestId('payout-review')).toBeNull();
  });
});

describe('the end of a payout just asked for (T-1958)', () => {
  const HOME = '/(tabs)/home';

  /** The detail screen at an address, with the list and the form behind it, as expo-router's params give it. */
  async function detail(address: string, get: () => Promise<unknown>, locale: Locale = 'en') {
    const [path, query] = address.split('?') as [string, string | undefined];
    const router = memoryRouter('/payout');
    router.push(address);
    const end = createStore<FlowEnd | undefined>(undefined);
    render(
      <LocaleProvider value={locale}>
        <ApiProvider value={{ payouts: { get, cancel: async () => ({ id: 'p1', state: 'cancelled' }) } } as unknown as Api}>
          <RouterProvider value={router}>
            <FlowEndContext.Provider value={end}>
              <ParamsProvider value={{ id: path.split('/').pop()!, ...Object.fromEntries(new URLSearchParams(query ?? '')) }}>
                <PayoutDetailScreen />
              </ParamsProvider>
            </FlowEndContext.Provider>
          </RouterProvider>
        </ApiProvider>
      </LocaleProvider>,
    );
    await act(async () => undefined);
    return { router, end };
  }
  const problem = (status: number, code: string) => async () => Promise.reject(new ApiError(status, { type: 'about:blank', title: 'x', status, code } as ApiError['problem']));
  const STATES: [string, () => Promise<unknown>][] = [
    ['loading', () => new Promise(() => undefined)],
    ['off', problem(404, 'FEATURE_OFF')],
    ['missing', problem(404, 'NOT_FOUND')],
    ['not loaded', async () => Promise.reject(new TypeError('network'))],
    ['cooling off', async () => mine()],
    ['settled', async () => mine({ state: 'settled', cancellable: false })],
  ];

  it('the form is left behind: the payout opens with from=new, Done goes to Home, and coming back sends nothing', async () => {
    let creates = 0;
    const api = { status: { get: async () => ({ capabilities: { payouts: 'ok' } }) }, wallet: { listAccounts: async () => ({ items: [{ currency: 'ILS', available: { minor: '800000', currency: 'ILS' } }] }) }, payouts: { create: async () => (creates++, { id: 'p1', state: 'cooling_off', amount: { minor: '125050', currency: 'ILS' } }) } } as unknown as Api;
    const form = () => {
      const router = memoryRouter('/payout/new');
      const view = render(
        <LocaleProvider value="en">
          <ApiProvider value={api}>
            <RouterProvider value={router}>
              <NewPayoutScreen />
            </RouterProvider>
          </ApiProvider>
        </LocaleProvider>,
      );
      return { router, view };
    };
    const first = form();
    await act(async () => undefined);
    await fill();
    await press('payout-confirm');
    expect(first.router.history).toEqual(['/payout/p1?from=new']);
    first.view.unmount();
    const { router } = await detail(first.router.current(), async () => mine());
    await press('flow-done');
    expect(router.history).toEqual([HOME]);
    cleanup();
    form();
    await act(async () => undefined);
    expect((screen.getByTestId('payout-name') as HTMLInputElement).value).toBe('');
    expect(screen.queryByTestId('payout-confirm')).toBeNull();
    expect(creates).toBe(1);
  });

  it.each(STATES)('%s: Done, the context and the phone back all say Home', async (_name, get) => {
    for (const locale of ['en', 'he'] as const) {
      phone.os = 'web';
      const by = await detail('/payout/p1?from=new', get, locale);
      expect(screen.getByTestId('flow-done').textContent).toBe(t('common.done', locale));
      expect(by.end.get()).toEqual({ href: HOME, blocked: false });
      await press('flow-done');
      expect(by.router.history).toEqual([HOME]);
      cleanup();
      phone.os = 'android';
      const back = await detail('/payout/p1?from=new', get, locale);
      expect(await pressPhoneBack()).toBe(true);
      expect(back.router.history).toEqual([HOME]);
      cleanup();
    }
  });

  it('cancelling keeps Done in every step', async () => {
    await detail('/payout/p1?from=new', async () => mine());
    await press('payout-cancel');
    expect(screen.getByTestId('flow-done')).toBeTruthy();
    await press('payout-cancel-yes');
    expect(screen.getByTestId('flow-done')).toBeTruthy();
    expect(screen.queryByTestId('payout-cancel')).toBeNull();
  });

  it.each(['/payout/p1', '/payout/p1?from=list', '/payout/p1?from=NEW', '/payout/p1?from='])('%s is the list detail: no Done, and ordinary back', async (address) => {
    phone.os = 'android';
    for (const [, get] of STATES) {
      const it = await detail(address, get);
      expect(screen.queryByTestId('flow-done')).toBeNull();
      expect(it.end.get()).toBeUndefined();
      expect(await pressPhoneBack()).toBe(false);
      it.router.back();
      expect(it.router.history).toEqual(['/payout']);
      cleanup();
    }
  });
});
