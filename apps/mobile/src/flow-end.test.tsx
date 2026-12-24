// @vitest-environment jsdom
// T-1957 (TST-PAY-005): a finished send, request or split has its own way out, and nothing the member can go back, forward or reload
// to offers the same payment again. The app is the real pay screens over `memoryRouter`, built again from the address at every move, as
// the root navigator builds them.
import { useReducer, type ReactElement } from 'react';
import { ApiError } from '@zuz/sdk';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ReactNative from 'react-native';
import AmountScreen from '../app/pay/amount.tsx';
import ConfirmScreen from '../app/pay/confirm.tsx';
import PayHomeScreen from '../app/pay/index.tsx';
import RecipientScreen from '../app/pay/recipient.tsx';
import RequestScreen from '../app/pay/request.tsx';
import SplitScreen from '../app/pay/split.tsx';
import { ApiProvider, type Api } from './api.ts';
import { DeviceProvider, fakeDevice } from './device.ts';
import { COPY, LocaleProvider, type Locale } from './i18n.ts';
import { OpenerProvider } from './linking.ts';
import { createOpenSends } from './open-send.ts';
import { createPerDiemSends, PerDiemSendsProvider } from './per-diem-send.ts';
import { memoryRouter, ParamsProvider, RouterProvider, type Router } from './navigation.ts';
import { FlowEndContext, useFlowEnd } from './flow-end.ts';
import { createStore } from './model.ts';
import { memorySession, SessionProvider } from './session.ts';
import { spentFlows } from './spent-flows.ts';

// The phone's own back, which react-native-web does not have: the newest listener is asked first, and true stops it.
const phone = vi.hoisted(() => ({ listeners: [] as (() => boolean | null | undefined)[] }));
vi.mock('react-native', async (orig) => ({
  ...(await orig<typeof ReactNative>()),
  // A phone: the browser this runs on has no back button of its own.
  Platform: { ...(await orig<typeof ReactNative>()).Platform, OS: 'android' },
  BackHandler: {
    addEventListener: (_: string, l: () => boolean) => {
      phone.listeners.push(l);
      return { remove: () => void phone.listeners.splice(phone.listeners.indexOf(l), 1) };
    },
  },
}));

const ME = '11111111-1111-7111-8111-111111111111';
const BOB = '22222222-2222-7222-8222-222222222222';
const HOME = '/(tabs)/home';
const settle = () => act(async () => undefined);
const unheard = createStore<unknown>(undefined);

function memoryStorage() {
  const items = new Map<string, string>();
  return { getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => void items.set(k, v) };
}

type Answer = 'settled' | 'held' | 'none' | 'refused' | 'waits';
function fakeApi(opts: { answer?: Answer; scanOn?: boolean } = {}) {
  const sends: string[] = [];
  const requests: string[] = [];
  const splits: string[] = [];
  let release = (): void => undefined;
  const money = { minor: '100000', currency: 'ILS' };
  const api = {
    pay: {
      listAccounts: async () => ({ items: [{ id: 'a', currency: 'ILS', settled: money, holds: { minor: '0', currency: 'ILS' }, available: money }] }),
      listRequests: async () => ({ items: [] }),
      resolveRecipient: async () => ({ partyId: BOB, displayName: 'Bob E.', canReceive: true }),
      preview: async (i: { amount: unknown }) => ({ amount: i.amount, received: i.amount }),
      send: async (i: { amount: unknown }, key: string) => {
        sends.push(key);
        const answer = opts.answer ?? 'settled';
        if (answer === 'none') throw new Error('network');
        if (answer === 'refused') throw new ApiError(422, { type: 'about:blank', title: 'LIMIT_EXCEEDED', status: 422, code: 'LIMIT_EXCEEDED' });
        if (answer === 'waits') await new Promise<void>((r) => (release = r));
        return { id: 't-1', state: answer === 'held' ? 'pending_hold' : 'settled', amount: i.amount, ...(answer === 'held' ? { holdReleasesAt: '2026-11-11T09:00:00Z' } : {}) };
      },
      // T-1960: what is read before a send; nothing earlier on it.
      listSends: async () => ({ items: [] }),
      cancelTransfer: async () => ({ id: 't-1', state: 'cancelled', amount: { minor: '5000', currency: 'ILS' } }),
      createRequest: async (_: unknown, key: string) => (requests.push(key), {}),
      createSplit: async (_: unknown, key: string) => (splits.push(key), { requests: [{}] }),
    },
    club: { getCapabilities: async () => ({ features: opts.scanOn ? { 'p2p.scanCode': true } : {}, entitlements: {} }) },
    perDiem: { list: async () => ({ items: [], alsoSentFrom: [] }) },
    requestLinks: { list: async () => Promise.reject(new Error('off')) },
    recipientInvites: { list: async () => Promise.reject(new Error('off')) },
  } as unknown as Api;
  return { api, sends, requests, splits, release: () => release() };
}

function app(api: Api, opts: { start?: string; locale?: Locale; scan?: string; context?: ReturnType<typeof createStore<unknown>>; me?: string } = {}) {
  const memory = memoryRouter(opts.start ?? '/pay/recipient');
  const seen: string[] = [memory.current()];
  let redraw = (): void => undefined;
  let visit = 0;
  const move = (f: () => void) => {
    f();
    visit += 1;
    seen.push(memory.current());
    redraw();
  };
  const router: Router = { push: (h) => move(() => memory.push(h)), replace: (h) => move(() => memory.replace(h)), back: () => move(() => memory.back()), finish: (h) => move(() => memory.finish(h)) };
  const session = memorySession('device-1');
  session.signIn({ accessToken: `x.${btoa(JSON.stringify({ sub: opts.me ?? ME }))}.y`, refreshToken: 'rt', accessExpiresAt: '2030-01-01T00:00:00Z' });
  const device = fakeDevice({}, undefined, opts.scan ? { scan: { status: 'granted', payload: opts.scan } } : {});
  const opener = { openURL: async () => undefined, openSettings: async () => undefined };
  const pages: Record<string, () => ReactElement> = { '/pay': PayHomeScreen, '/pay/recipient': RecipientScreen, '/pay/amount': AmountScreen, '/pay/confirm': ConfirmScreen, '/pay/request': RequestScreen, '/pay/split': SplitScreen };
  // T-1933: the screens need the per-diem service. A member with no per-diem: nothing of it shows, and no send is held up.
  const perDiemSends = createPerDiemSends({ api: { list: async () => ({ items: [] }) } as unknown as Parameters<typeof createPerDiemSends>[0]['api'], openSends: createOpenSends(memoryStorage()), session, locks: 'one_screen' });
  function App() {
    redraw = useReducer((n: number) => n + 1, 0)[1];
    const [path, query] = memory.current().split('?') as [string, string | undefined];
    const Page = pages[path];
    return (
      <LocaleProvider value={opts.locale ?? 'en'}>
        <ApiProvider value={api}>
         <PerDiemSendsProvider value={perDiemSends}>
          <SessionProvider value={session}>
            <DeviceProvider value={device}>
              <OpenerProvider value={opener}>
                <RouterProvider value={router}>
                  <FlowEndContext.Provider value={(opts.context ?? unheard) as never}>
                    <ParamsProvider value={Object.fromEntries(new URLSearchParams(query ?? ''))}>{Page ? <Page key={visit} /> : <div data-testid="elsewhere" />}</ParamsProvider>
                  </FlowEndContext.Provider>
                </RouterProvider>
              </OpenerProvider>
            </DeviceProvider>
          </SessionProvider>
         </PerDiemSendsProvider>
        </ApiProvider>
      </LocaleProvider>
    );
  }
  const view = render(<App />);
  return { memory, seen, router, unmount: view.unmount };
}

const click = async (id: string) => {
  fireEvent.click(screen.getByTestId(id));
  await settle();
};
const type = (id: string, value: string) => fireEvent.change(screen.getByTestId(id), { target: { value } });
const amountShown = () => (screen.queryByTestId('amount-input') as HTMLInputElement | null)?.value;
const pressPhoneBack = async () => {
  let taken = false;
  await act(async () => void (taken = [...phone.listeners].reverse().some((l) => l() === true)));
  return taken;
};
async function toConfirm() {
  await settle();
  type('recipient-input', BOB);
  await click('recipient-continue');
  type('amount-input', '50');
  await click('amount-continue');
}
/** Every address the member has been on, opened again: the browser's back and forward, an old link, a reload. */
async function openEverything(it: ReturnType<typeof app>, addresses: readonly string[]) {
  for (const address of addresses.filter((a) => a.startsWith('/pay/amount') || a.startsWith('/pay/confirm'))) {
    await act(async () => it.router.push(address));
    await settle();
    expect(amountShown() ?? '', address).toBe('');
    expect(screen.queryByTestId('confirm-send'), address).toBeNull();
    const next = screen.queryByTestId('amount-continue');
    if (next) await click('amount-continue');
    expect(it.memory.current(), address).toBe(address);
  }
}
/** A reload, or a new launch: a new app over the same store, the same member signed in again. */
function reload(storage: ReturnType<typeof memoryStorage>, before: ReturnType<typeof app>, api: Api, locale?: Locale) {
  before.unmount();
  spentFlows.bind(storage);
  return app(api, { start: '/', ...(locale ? { locale } : {}) });
}

let storage = memoryStorage();
beforeEach(() => {
  storage = memoryStorage();
  spentFlows.bind(storage);
});
afterEach(() => {
  cleanup();
  phone.listeners.length = 0;
  vi.useRealTimers();
});

describe.each(['en', 'he'] as const)('after a payment (%s)', (locale) => {
  it.each(['settled', 'held', 'none'] as const)('%s: going back, forward and reloading finds an empty step, and one send was made', async (answer) => {
    const fake = fakeApi({ answer });
    const first = app(fake.api, { locale });
    await toConfirm();
    const confirmAt = first.memory.current();
    expect(confirmAt).toContain('amount=50');
    await click('confirm-send');
    expect(fake.sends).toHaveLength(1);
    await act(async () => first.router.back());
    await settle();
    expect(amountShown()).toBe('');
    await openEverything(first, [...first.seen]);
    const second = reload(storage, first, fake.api, locale);
    await openEverything(second, [...first.seen, confirmAt]);
    expect(fake.sends).toHaveLength(1);
    if (answer === 'none') {
      await act(async () => second.router.push(confirmAt.replace('/pay/confirm', '/pay/amount')));
      await settle();
      expect(screen.getByTestId('amount-unanswered').textContent).toBe(COPY[locale]['pay.amount.unanswered']);
    }
  });

  it('a held send that was cancelled is as spent', async () => {
    const fake = fakeApi({ answer: 'held' });
    const first = app(fake.api, { locale });
    await toConfirm();
    await click('confirm-send');
    expect(screen.getByTestId('flow-done')).toBeTruthy();
    await click('confirm-cancel-hold');
    expect(screen.queryByTestId('confirm-send')).toBeNull();
    await click('flow-done');
    expect(first.memory.history).toEqual([HOME]);
    await openEverything(first, [...first.seen]);
    expect(fake.sends).toHaveLength(1);
  });

  it('an amount that came in the address, from a scanned code, is spent as a typed one is', async () => {
    const fake = fakeApi({ scanOn: true });
    const first = app(fake.api, { locale, start: '/pay', scan: `zuz://pay?to=${BOB}&amount=5000&currency=ILS` });
    await settle();
    await click('pay-scan');
    const scanned = first.memory.current();
    expect(scanned).toContain('/pay/amount?');
    expect(amountShown()).toBe('50.00');
    await click('amount-continue');
    await click('confirm-send');
    await openEverything(first, [...first.seen]);
    const second = reload(storage, first, fake.api, locale);
    await openEverything(second, [scanned]);
    expect(fake.sends).toHaveLength(1);
  });

  it('after a refusal nothing was sent, so the step is as it was', async () => {
    const fake = fakeApi({ answer: 'refused' });
    const first = app(fake.api, { locale });
    await toConfirm();
    const confirmAt = first.memory.current();
    await click('confirm-send');
    expect(screen.getByTestId('confirm-send')).toBeTruthy();
    expect(screen.queryByTestId('flow-done')).toBeNull();
    expect(await pressPhoneBack()).toBe(false);
    await act(async () => first.router.push(confirmAt));
    await settle();
    expect(screen.getByTestId('confirm-send').textContent).toContain('50');
  });

  it('the same person and amount typed again is one new key and one new call', async () => {
    const fake = fakeApi();
    const first = app(fake.api, { locale });
    await toConfirm();
    await click('confirm-send');
    await click('flow-done');
    await act(async () => first.router.push('/pay/recipient'));
    await toConfirm();
    await click('confirm-send');
    expect(fake.sends).toHaveLength(2);
    expect(new Set(fake.sends).size).toBe(2);
  });

  it('typing on a step that was found empty starts a new pass, which sends once', async () => {
    const fake = fakeApi();
    const first = app(fake.api, { locale });
    await toConfirm();
    await click('confirm-send');
    await act(async () => first.router.back());
    await settle();
    type('amount-input', '50');
    await click('amount-continue');
    await click('confirm-send');
    expect(fake.sends).toHaveLength(2);
  });
});

describe.each(['en', 'he'] as const)('a store that cannot be read, and another member (%s)', (locale) => {
  const throwing = { getItem: (): string | null => { throw new Error('locked'); }, setItem: () => { throw new Error('locked'); } };

  it('a throwing store does not block a send; after a reload the old address is empty and says what to do', async () => {
    spentFlows.bind(throwing);
    const fake = fakeApi();
    const first = app(fake.api, { locale });
    await toConfirm();
    const confirmAt = first.memory.current();
    await click('confirm-send');
    expect(fake.sends).toHaveLength(1);
    first.unmount();
    spentFlows.bind(throwing);
    const second = app(fake.api, { locale, start: confirmAt });
    await settle();
    expect(screen.queryByTestId('confirm-send')).toBeNull();
    expect(screen.getByTestId('confirm-nothing').textContent).toBe(COPY[locale]['pay.unchecked']);
    await act(async () => second.router.push(confirmAt.replace('/pay/confirm', '/pay/amount')));
    await settle();
    expect(amountShown()).toBe('');
    expect(screen.getByTestId('amount-unchecked').textContent).toBe(COPY[locale]['pay.unchecked']);
    type('amount-input', '50');
    expect(screen.queryByTestId('amount-unchecked')).toBeNull();
    await click('amount-continue');
    await click('confirm-send');
    expect(fake.sends).toHaveLength(2);
  });

  it('another member of this browser finds no amount at the first member\'s address, sent or not', async () => {
    for (const sent of [false, true]) {
      spentFlows.bind(storage);
      const fake = fakeApi();
      const first = app(fake.api, { locale });
      await toConfirm();
      const confirmAt = first.memory.current();
      if (sent) await click('confirm-send');
      first.unmount();
      const second = app(fake.api, { locale, start: confirmAt, me: '33333333-3333-7333-8333-333333333333' });
      await settle();
      expect(screen.queryByTestId('confirm-send'), String(sent)).toBeNull();
      await act(async () => second.router.push(confirmAt.replace('/pay/confirm', '/pay/amount')));
      await settle();
      expect(amountShown()).toBe('');
      second.unmount();
    }
  });
});

describe('the way out', () => {
  it('Done, the phone\'s back and the router\'s back all leave nothing of the flow', async () => {
    for (const way of ['done', 'phone', 'router'] as const) {
      const fake = fakeApi();
      const it = app(fake.api);
      await toConfirm();
      await click('confirm-send');
      if (way === 'done') await click('flow-done');
      if (way === 'phone') expect(await pressPhoneBack()).toBe(true);
      if (way === 'router') {
        await act(async () => it.router.back());
        await settle();
        expect(amountShown()).toBe('');
      } else expect(it.memory.history, way).toEqual([HOME]);
      cleanup();
      phone.listeners.length = 0;
    }
  });

  it('a send on its way: the phone\'s back does nothing, and the one call ends on the finished sheet', async () => {
    const fake = fakeApi({ answer: 'waits' });
    const it = app(fake.api);
    await toConfirm();
    const at = it.memory.current();
    await click('confirm-send');
    expect(await pressPhoneBack()).toBe(true);
    expect(it.memory.current()).toBe(at);
    await act(async () => fake.release());
    expect(screen.getByTestId('flow-done')).toBeTruthy();
    expect(fake.sends).toHaveLength(1);
  });

  it('after 30 seconds without an answer the phone\'s back leaves, and the pass stays spent', async () => {
    const fake = fakeApi({ answer: 'waits' });
    const first = app(fake.api);
    await toConfirm();
    const at = first.memory.current();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await click('confirm-send');
    await act(async () => void vi.advanceTimersByTime(29_999));
    await pressPhoneBack();
    expect(first.memory.current()).toBe(at);
    await act(async () => void vi.advanceTimersByTime(1));
    expect(await pressPhoneBack()).toBe(true);
    expect(first.memory.history).toEqual([HOME]);
    await openEverything(first, [at]);
    expect(fake.sends).toHaveLength(1);
  });

  it('says what holds through its context, for the header\'s back button', async () => {
    const said = createStore<unknown>(undefined);
    const fake = fakeApi({ answer: 'waits' });
    app(fake.api, { context: said });
    await toConfirm();
    expect(said.get()).toBeUndefined();
    await click('confirm-send');
    expect(said.get()).toEqual({ href: HOME, blocked: true });
    await act(async () => fake.release());
    expect(said.get()).toEqual({ href: HOME, blocked: false });
  });

  it('a request: Done, no second "Send request" until it is typed again, and nothing filled behind it', async () => {
    const fake = fakeApi();
    const it = app(fake.api, { start: '/pay/request' });
    await settle();
    type('request-recipient', BOB);
    type('request-amount', '20');
    await click('request-send');
    expect(screen.queryByTestId('request-send')).toBeNull();
    type('request-amount', '20');
    expect(screen.getByTestId('request-send')).toBeTruthy();
    expect(screen.queryByTestId('flow-done')).toBeNull();
    await click('request-send');
    await click('flow-done');
    expect(it.memory.history).toEqual([HOME]);
    expect(new Set(fake.requests).size).toBe(2);
  });

  it('a split: two presses after the answer make one split', async () => {
    const fake = fakeApi();
    const it = app(fake.api, { start: '/pay/split' });
    await settle();
    type('split-total', '90');
    type('split-add', BOB);
    fireEvent.keyDown(screen.getByTestId('split-add'), { key: 'Enter' });
    await click('split-create');
    expect(screen.queryByTestId('split-create')).toBeNull();
    expect((screen.getByTestId('split-total') as HTMLInputElement).value).toBe('');
    expect(screen.queryByTestId('split-participant-0')).toBeNull();
    await click('flow-done');
    expect(it.memory.history).toEqual([HOME]);
    expect(fake.splits).toHaveLength(1);
  });
});

describe('leaving either way says so (T-1949)', () => {
  it('the phone\'s back and the returned function both run `onEnd` before going', async () => {
    const onEnd = vi.fn();
    const router = memoryRouter('/(auth)/invite');
    let leave!: () => void;
    function Page() {
      leave = useFlowEnd({ href: HOME, onEnd });
      return null;
    }
    render(
      <RouterProvider value={router}>
        <Page />
      </RouterProvider>,
    );
    await act(async () => void phone.listeners.at(-1)!());
    expect([onEnd.mock.calls.length, router.current()]).toEqual([1, HOME]);
    act(() => leave());
    expect(onEnd).toHaveBeenCalledTimes(2);
  });
});
