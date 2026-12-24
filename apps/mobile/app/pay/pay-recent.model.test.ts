// @vitest-environment jsdom
// T-1960 (TST-PAY-005, REQ-PAY-001, REQ-PAY-005): before each new send the server's lists are read, and one that matches is shown
// and confirmed. The three flows: a per-diem send, a purse send and paying a request. The per-diem service is the real one.
import { createElement, type FunctionComponent } from 'react';
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { ApiError, type ApiProblem } from '@zuz/sdk';
import { ApiProvider, type Api, type PayApi, type PerDiemApi, type PerDiemSendApi } from '../../src/api.ts';
import { DeviceProvider, fakeDevice } from '../../src/device.ts';
import { COPY, LocaleProvider, t, type Locale } from '../../src/i18n.ts';
import { memoryRouter, ParamsProvider, RouterProvider } from '../../src/navigation.ts';
import { createOpenSends } from '../../src/open-send.ts';
import { createPerDiemSends, PerDiemSendsProvider } from '../../src/per-diem-send.ts';
import type { RecentLists } from '../../src/recent-send.ts';
import { memorySession, SessionProvider } from '../../src/session.ts';
import { ConfirmView } from './confirm.tsx';
import { InboxView } from './inbox.tsx';
import { usePayModel } from './index.tsx';
import { createPayModel, formatMoney, type PayModel, type PayState } from './pay.model.ts';

afterEach(cleanup);
const ME = '11111111-1111-7111-8111-111111111111';
const BOB = '22222222-2222-7222-8222-222222222222';
const E1 = '44444444-4444-7444-8444-444444444444';
const jwt = (sub: string) => `h.${btoa(JSON.stringify({ sub }))}.s`;
const refusal = (code: ApiProblem['code'], status: number, extra: Record<string, unknown> = {}) => new ApiError(status, { type: 'about:blank', title: code, status, code, ...extra } as ApiProblem);
const usd = (minor: string) => ({ minor, currency: 'USD' as const });
const account = (currency: 'ILS' | 'USD') => ({ id: currency, currency, settled: { minor: '100000', currency }, holds: { minor: '0', currency }, available: { minor: '100000', currency } });
const recently = () => new Date(Date.now() - 60_000).toISOString();
const paid = (id: string, extra: Record<string, unknown> = {}) => ({ id, state: 'settled', toPartyId: BOB, amount: usd('5000'), createdAt: recently(), ...extra });
const diemPaid = (id: string, extra: Record<string, unknown> = {}) => ({ id, state: 'settled', toPartyId: BOB, amount: usd('5000'), createdAt: recently(), ...extra });

type Bad = Error | 'no' | undefined;
interface World {
  /** A list that fails answers this. */
  diemList: Bad;
  diemSends: Bad;
  purse: Bad;
  rows: unknown[];
  diemRows: unknown[];
  /** The enrolment has ended: the list names it in `alsoSentFrom` only (T-2048). */
  ended: boolean;
  send: Error | undefined;
  pay: Error | undefined;
}

function setup(over: Partial<World> = {}) {
  const world: World = { diemList: undefined, diemSends: undefined, purse: undefined, rows: [], diemRows: [], ended: false, send: undefined, pay: undefined, ...over };
  const calls: string[] = [];
  const answer = <T>(bad: Bad, ok: T): Promise<T> => (bad === undefined ? Promise.resolve(ok) : bad instanceof Error ? Promise.reject(bad) : Promise.resolve('<html>' as T));
  const perDiemApi = {
    list: async () => {
      const mine = [{ enrolmentId: E1, institutionId: 'i', institutionName: 'School 1', hasCard: false }];
      return answer(world.diemList, world.ended ? { items: [], alsoSentFrom: mine } : { items: mine, alsoSentFrom: [] });
    },
    sends: async () => answer(world.diemSends, { items: world.diemRows }),
    resolveRecipient: async () => ({ partyId: BOB }),
    send: async (_: string, __: unknown, key: string) => {
      calls.push(`diem.send ${key}`);
      if (world.send) throw world.send;
      return { id: 'new', state: 'settled', toPartyId: BOB, amount: usd('5000'), createdAt: recently() };
    },
  } as unknown as PerDiemApi & PerDiemSendApi;
  const request = { id: 'r1', requesterPartyId: BOB, requesterName: 'Bob E.', payerPartyId: ME, amount: usd('5000'), status: 'open', createdAt: '2026-12-20T00:00:00Z', expiresAt: '2099-01-01T00:00:00Z' };
  const pay = {
    listAccounts: async () => ({ items: [account('USD')] }),
    listRequests: async () => ({ items: [request, { ...request, id: 'r2' }] }),
    resolveRecipient: async () => ({ partyId: BOB, displayName: 'Bob E.', canReceive: true }),
    preview: async (i: { amount: unknown }) => ({ amount: i.amount }),
    send: async (i: { amount: unknown }, key: string) => {
      calls.push(`pay.send ${key}`);
      if (world.send) throw world.send;
      return { id: 't', state: 'settled', amount: i.amount };
    },
    payRequest: async (id: string) => {
      calls.push(`pay.request ${id}`);
      if (world.pay) throw world.pay;
      return { transfer: { id: 't', state: 'settled' } };
    },
  } as unknown as PayApi;
  Object.assign(pay, { listSends: async () => answer(world.purse, { items: world.rows }) });
  const recent = { perDiem: perDiemApi, pay } as unknown as RecentLists;
  const items = new Map<string, string>();
  const session = memorySession('d');
  session.signIn({ accessToken: jwt(ME), refreshToken: 'r', accessExpiresAt: '2099-01-01T00:00:00Z' });
  let keys = 0;
  const sends = createPerDiemSends({ api: perDiemApi, openSends: createOpenSends({ getItem: (k) => items.get(k) ?? null, setItem: (k, v) => void items.set(k, v) }), session, locks: 'one_screen', newKey: () => `diem-key-${++keys}` });
  const make = (initial: Parameters<typeof createPayModel>[1] = {}, locale: Locale = 'en') => {
    const m = createPayModel({ pay, router: memoryRouter('/pay'), newKey: () => `key-${++keys}`, now: () => new Date(), me: ME, perDiem: { api: perDiemApi, sends }, recent, names: new Map(), locale }, initial);
    m.diemOpen();
    return m;
  };
  return { world, make, sends, calls, recent, perDiemApi, pay, session };
}

const sheet = async (over: Partial<World> = {}, source = 'purse') => {
  const w = setup(over);
  const m = w.make({ recipient: BOB, amountText: '50', currency: 'USD', ...(source === 'purse' ? {} : { source }) });
  await m.load();
  if (source !== 'purse') await m.loadPerDiems();
  return { ...w, m };
};
const inbox = async (over: Partial<World> = {}) => {
  const w = setup(over);
  const m = w.make();
  await m.load();
  return { ...w, m };
};
const shown = (s: PayState) => s.repeat?.sends.map((x) => x.id);
const missed = (s: PayState) => s.repeat?.unread.map((u) => u.list);

const flows = [
  { name: 'a purse send', open: (o?: Partial<World>) => sheet(o), press: (m: PayModel) => m.send(), call: /^pay\.send/ },
  { name: 'paying a request', open: inbox, press: (m: PayModel) => m.payRequest('r1'), call: /^pay\.request/ },
  { name: 'a per-diem send', open: (o?: Partial<World>) => sheet(o, E1), press: (m: PayModel) => m.send(), call: /^diem\.send/ },
];

describe.each(flows)('$name asks before its call (TST-PAY-005)', ({ open, press, call }) => {
  const made = (calls: string[]) => calls.filter((c) => call.test(c)).length;

  // A per-diem send cannot start from an ended enrolment, so here it is another, current one that pays.
  it('a send from a per-diem that has since ended is shown and confirmed first', async () => {
    const w = await open({ diemRows: [diemPaid('gone')] });
    w.world.ended = true;
    await press(w.m);
    expect([made(w.calls), shown(w.m.store.get())]).toEqual([0, ['gone']]);
    await w.m.confirmRepeat();
    expect(made(w.calls)).toBe(1);
  });

  it('with nothing alike on the lists, it goes at once', async () => {
    const w = await open({ rows: [paid('p', { amount: usd('900') })], diemRows: [diemPaid('d', { toPartyId: ME })] });
    await press(w.m);
    expect([made(w.calls), w.m.store.get().repeat, w.m.store.get().busy]).toEqual([1, undefined, false]);
  });

  it('a send alike on either list is shown, and no call is made until confirmed', async () => {
    const w = await open({ rows: [paid('p', { state: 'failed' })], diemRows: [diemPaid('d', { state: 'returned' })] });
    await press(w.m);
    expect([made(w.calls), shown(w.m.store.get())?.sort(), w.m.store.get().busy]).toEqual([0, ['d', 'p'], false]);
    // A second press is no confirmation.
    await press(w.m);
    expect(made(w.calls)).toBe(0);
    await w.m.confirmRepeat();
    expect([made(w.calls), w.m.store.get().repeat]).toEqual([1, undefined]);
  });

  // T-2047: a send is read from when it is recorded. `created` reads as `pending`; neither need have a journal.
  it('a created and a failed send with no journal are shown and confirmed first', async () => {
    const w = await open({ rows: [paid('created', { state: 'pending' }), paid('failed', { state: 'failed' })] });
    await press(w.m);
    expect([made(w.calls), w.m.store.get().repeat?.sends.map((s) => s.state).sort()]).toEqual([0, ['failed', 'pending']]);
    await w.m.confirmRepeat();
    expect(made(w.calls)).toBe(1);
  });

  it('one that appeared since is shown again', async () => {
    const w = await open({ rows: [paid('p')] });
    await press(w.m);
    w.world.diemRows = [diemPaid('d')];
    await w.m.confirmRepeat();
    expect([made(w.calls), shown(w.m.store.get())?.sort()]).toEqual([0, ['d', 'p']]);
    await w.m.confirmRepeat();
    expect(made(w.calls)).toBe(1);
  });

  it('"Don\'t send" takes the question away and sends nothing', async () => {
    const w = await open({ rows: [paid('p')] });
    await press(w.m);
    w.m.keepRepeat();
    await w.m.confirmRepeat();
    expect([made(w.calls), w.m.store.get().repeat]).toEqual([0, undefined]);
  });

  it('two presses at once read once and call once', async () => {
    const w = await open();
    await Promise.all([press(w.m), press(w.m)]);
    expect(made(w.calls)).toBe(1);
  });
});

const failures: Record<string, Bad> = {
  429: refusal('RATE_LIMITED', 429),
  500: new ApiError(500, { type: 'about:blank', title: 'Unexpected response', status: 500, code: 'PROVIDER_UNAVAILABLE' } as ApiProblem),
  503: refusal('PROVIDER_UNAVAILABLE', 503),
  'no answer': new Error('lost'),
  'an unreadable body': 'no',
};
const places = [
  { list: 'GET /per-diem', key: 'diemList', unread: 'per_diems' },
  { list: 'a sends read', key: 'diemSends', unread: 'per_diem' },
  { list: 'a purse list', key: 'purse', unread: 'purses' },
] as const;

describe.each(places)('when $list cannot be read (TST-PAY-005)', ({ key, unread }) => {
  describe.each(Object.entries(failures))('%s', (_name, bad) => {
    it.each(flows.slice(0, 2))('$name: the first press makes no call; the later one says what was not checked and calls once confirmed', async ({ open, press, call }) => {
      const w = await open({ [key]: bad });
      const made = () => w.calls.filter((c) => call.test(c)).length;
      await press(w.m);
      expect([made(), w.m.store.get().error?.key, w.m.store.get().repeat, w.m.store.get().busy]).toEqual([0, 'pay.repeat.tryAgain', undefined, false]);
      await press(w.m);
      expect([made(), missed(w.m.store.get()), w.m.store.get().error]).toEqual([0, [unread], undefined]);
      await w.m.confirmRepeat();
      expect(made()).toBe(1);
    });

    it('a per-diem send never starts', async () => {
      const w = await sheet({}, E1);
      w.world[key] = bad;
      for (let i = 0; i < 3; i++) {
        await w.m.send();
        await w.m.confirmRepeat();
      }
      expect([w.calls, w.m.store.get().diemSaid?.key, w.m.store.get().repeat, w.m.store.get().busy]).toEqual([[], 'pay.perDiem.checkFailed', undefined, false]);
    });
  });
});

describe('a list that fails (TST-PAY-005)', () => {
  it('the sends that could be read are shown beside what could not', async () => {
    const w = await sheet({ purse: new Error('lost'), diemRows: [diemPaid('d')] });
    await w.m.send();
    await w.m.send();
    expect([shown(w.m.store.get()), missed(w.m.store.get())]).toEqual([['d'], ['purses']]);
  });

  it('a second list that fails after the confirmation is shown too', async () => {
    const w = await sheet({ purse: new Error('lost') });
    await w.m.send();
    await w.m.send();
    w.world.diemSends = new Error('lost');
    await w.m.confirmRepeat();
    expect([w.calls, missed(w.m.store.get())]).toEqual([[], ['per_diem', 'purses']]);
    await w.m.confirmRepeat();
    expect(w.calls).toHaveLength(1);
  });

  it('another amount is a first press again', async () => {
    const w = await sheet({ purse: new Error('lost') });
    await w.m.send();
    w.m.setAmount('51');
    await w.m.send();
    expect([w.calls, w.m.store.get().error?.key, w.m.store.get().repeat]).toEqual([[], 'pay.repeat.tryAgain', undefined]);
  });

  it.each([
    [{ recentPerDiemSends: false }, 1],
    [{ recentPerDiemSends: true }, 0],
    [{}, 0],
  ])('GET /per-diem off with %o: a purse send goes at once, %i call', async (extra, calls) => {
    const w = await sheet({ diemList: refusal('FEATURE_OFF', 404, extra) });
    await w.m.send();
    expect(w.calls).toHaveLength(calls);
    if (calls) return;
    await w.m.send();
    expect([w.calls, missed(w.m.store.get())]).toEqual([[], ['per_diems']]);
    await w.m.confirmRepeat();
    expect(w.calls).toHaveLength(1);
  });
});

describe('a confirmation is for one payment (TST-PAY-005)', () => {
  const lost = () => new Error('lost');

  it('two requests for the same amount from one person, the purse list unreadable: each is asked about', async () => {
    const w = await inbox({ purse: lost() });
    await w.m.payRequest('r1');
    await w.m.payRequest('r1');
    await w.m.confirmRepeat();
    expect(w.calls).toEqual(['pay.request r1']);
    await w.m.payRequest('r2');
    expect([w.calls.length, w.m.store.get().error?.key]).toEqual([1, 'pay.repeat.tryAgain']);
    await w.m.payRequest('r2');
    expect([w.calls.length, missed(w.m.store.get())]).toEqual([1, ['purses']]);
    await w.m.confirmRepeat();
    expect(w.calls).toEqual(['pay.request r1', 'pay.request r2']);
  });

  it('a send shown for one request is shown for the next, when the first was refused', async () => {
    const w = await inbox({ rows: [paid('p')], pay: refusal('INSUFFICIENT_FUNDS', 422) });
    await w.m.payRequest('r1');
    await w.m.confirmRepeat();
    w.world.pay = undefined;
    await w.m.payRequest('r2');
    expect([w.calls, shown(w.m.store.get())]).toEqual([['pay.request r1'], ['p']]);
  });

  it.each([
    ['201 failed', undefined],
    ['409 start_new_send', refusal('IDEMPOTENCY_CONFLICT', 409, { reason: 'start_new_send' })],
  ])('the confirm sheet after %s asks again about the unread list', async (_name, error) => {
    const w = await sheet({ purse: lost(), send: error });
    let failed = error === undefined;
    const send = w.pay.send;
    w.pay.send = async (...args) => (failed ? { ...(await send(...args)), state: 'failed' as const } : send(...args));
    await w.m.send();
    await w.m.send();
    await w.m.confirmRepeat();
    expect(w.calls).toHaveLength(1);
    failed = false;
    w.world.send = undefined;
    await w.m.send();
    expect([w.calls.length, w.m.store.get().error?.key]).toEqual([1, 'pay.repeat.tryAgain']);
    await w.m.send();
    await w.m.confirmRepeat();
    expect(w.calls).toHaveLength(2);
    // A new send, under a new key.
    expect(new Set(w.calls).size).toBe(2);
  });

  it('a refused purse send keeps its key, and the next press under it asks again', async () => {
    const w = await sheet({ purse: lost(), send: refusal('LIMIT_EXCEEDED', 422) });
    await w.m.send();
    await w.m.send();
    await w.m.confirmRepeat();
    w.world.send = undefined;
    await w.m.send();
    expect([w.calls.length, w.m.store.get().error?.key]).toEqual([1, 'pay.repeat.tryAgain']);
  });

  it('a confirmed call with no answer goes again under its key without a question', async () => {
    for (const open of [() => sheet({ purse: lost(), send: lost() }), () => inbox({ purse: lost(), pay: lost() })]) {
      const w = await open();
      const press = () => (w.world.pay ? w.m.payRequest('r1') : w.m.send());
      await press();
      await press();
      await w.m.confirmRepeat();
      await press();
      expect([w.calls.length, new Set(w.calls).size, w.m.store.get().repeat]).toEqual([2, 1, undefined]);
    }
  });

  it('a refused per-diem send is asked about again', async () => {
    const w = await sheet({ rows: [paid('p')], send: refusal('LIMIT_EXCEEDED', 422) }, E1);
    await w.m.send();
    await w.m.confirmRepeat();
    const lock = w.m.store.get().lock;
    await w.m.diemDismiss(lock && 'kept' in lock ? lock.kept!.id : -1);
    w.world.send = undefined;
    await w.m.send();
    expect([w.calls.length, shown(w.m.store.get())]).toEqual([1, ['p']]);
  });

  /** r1 confirmed with the purse list unreadable; reading again, the per-diem's sends fail too, so the question returns. */
  const askedTwice = async () => {
    const w = await inbox({ purse: lost() });
    await w.m.payRequest('r1');
    await w.m.payRequest('r1');
    w.world.diemSends = lost();
    await w.m.confirmRepeat();
    expect([w.calls, missed(w.m.store.get())]).toEqual([[], ['per_diem', 'purses']]);
    return w;
  };
  const noCall = async (w: Awaited<ReturnType<typeof inbox>>, id: string, calls: string[] = []) => {
    await w.m.payRequest(id);
    expect([w.calls, w.m.store.get().error?.key, w.m.store.get().repeat]).toEqual([calls, 'pay.repeat.tryAgain', undefined]);
    await w.m.payRequest(id);
    expect([w.calls, missed(w.m.store.get())]).toEqual([calls, ['purses']]);
  };

  it.each(['r1', 'r2'])('"Don\'t send" drops what was confirmed: %s then starts with a first press', async (next) => {
    const w = await askedTwice();
    w.m.keepRepeat();
    w.world.diemSends = undefined;
    await noCall(w, next);
  });

  it('pressing another request drops what was confirmed for this one', async () => {
    const w = await askedTwice();
    w.world.diemSends = undefined;
    await noCall(w, 'r2');
    await w.m.confirmRepeat();
    expect(w.calls).toEqual(['pay.request r2']);
    // r2's payment may be on the list that cannot be read: r1 is asked about again.
    await noCall(w, 'r1', ['pay.request r2']);
  });

  it('a retry of another request, which is not checked, drops it too', async () => {
    const twice = ['pay.request r2', 'pay.request r2'];
    const w = await inbox({ pay: lost() });
    await w.m.payRequest('r2');
    Object.assign(w.world, { pay: undefined, purse: lost() });
    await w.m.payRequest('r1');
    await w.m.payRequest('r1');
    w.world.diemSends = lost();
    await w.m.confirmRepeat();
    await w.m.payRequest('r2');
    w.world.diemSends = undefined;
    await noCall(w as Awaited<ReturnType<typeof inbox>>, 'r1', twice);
  });

  it('on the confirm sheet "Don\'t send" drops it: the next press makes no call', async () => {
    const w = await sheet({ purse: lost() });
    await w.m.send();
    await w.m.send();
    w.world.diemSends = lost();
    await w.m.confirmRepeat();
    w.m.keepRepeat();
    w.world.diemSends = undefined;
    await w.m.send();
    expect([w.calls, w.m.store.get().error?.key]).toEqual([[], 'pay.repeat.tryAgain']);
    await w.m.send();
    expect([w.calls, missed(w.m.store.get())]).toEqual([[], ['purses']]);
  });

  it('on a per-diem sheet "Don\'t send" drops the sends that were confirmed', async () => {
    const w = await sheet({ rows: [paid('p')] }, E1);
    await w.m.send();
    w.world.diemRows = [diemPaid('d')];
    await w.m.confirmRepeat();
    w.m.keepRepeat();
    w.world.diemRows = [];
    await w.m.send();
    expect([w.calls, shown(w.m.store.get())]).toEqual([[], ['p']]);
  });

  it('the service\'s own question about a per-diem send under way does not ask this one again', async () => {
    const w = await sheet({ diemRows: [diemPaid('d', { state: 'pending' })] }, E1);
    await w.m.send();
    await w.m.confirmRepeat();
    expect(w.m.store.get().diemOthers?.map((x) => x.id)).toEqual(['d']);
    await w.m.diemConfirm();
    expect([w.calls.length, w.m.store.get().repeat]).toEqual([1, undefined]);
  });
});

describe('a retry under the same key is not a new send (TST-PAY-005)', () => {
  it('a purse send with no answer goes again without a read', async () => {
    const w = await sheet({ send: new Error('lost') });
    await w.m.send();
    // The lists now show it, or cannot be read: neither is asked.
    Object.assign(w.world, { send: undefined, rows: [paid('p')], purse: new Error('lost') });
    await w.m.send();
    expect(w.calls).toEqual(['pay.send key-1', 'pay.send key-1']);
  });

  it('after a refusal the next press is checked', async () => {
    const w = await sheet({ send: refusal('LIMIT_EXCEEDED', 422) });
    await w.m.send();
    Object.assign(w.world, { send: undefined, rows: [paid('p')] });
    await w.m.send();
    expect([w.calls.length, shown(w.m.store.get())]).toEqual([1, ['p']]);
  });

  it('paying a request with no answer goes again without a read', async () => {
    const w = await inbox({ pay: new Error('lost') });
    await w.m.payRequest('r1');
    Object.assign(w.world, { pay: undefined, rows: [paid('p')] });
    await w.m.payRequest('r1');
    expect([w.calls.length, w.m.store.get().repeat]).toEqual([2, undefined]);
  });

  it('a per-diem "Try again" and the same press go without a read', async () => {
    const w = await sheet({ send: new Error('lost') }, E1);
    await w.m.send();
    Object.assign(w.world, { diemList: new Error('lost'), purse: new Error('lost') });
    await w.m.diemRetry();
    // The same payment typed again on another screen is the same key.
    const again = w.make({ recipient: BOB, amountText: '50', source: E1 });
    w.world.diemList = undefined;
    await again.load();
    await again.loadPerDiems();
    w.world.diemList = new Error('lost');
    await again.send();
    expect(w.calls).toHaveLength(3);
    expect(new Set(w.calls).size).toBe(1);
  });
});

describe('a screen that was left while the lists were read sends nothing', () => {
  it('the confirm sheet, closed', async () => {
    const w = await sheet();
    const going = w.m.send();
    w.m.closeConfirm();
    await going;
    expect([w.calls, w.m.store.get().busy]).toEqual([[], false]);
  });

  it('the inbox, left', async () => {
    const w = await inbox();
    const going = w.m.payRequest('r1');
    w.m.leave();
    await going;
    expect([w.calls, w.m.store.get().busy]).toEqual([[], false]);
  });

  it('another member by now', async () => {
    const w = setup();
    let who = ME;
    const m = createPayModel({ pay: w.pay, router: memoryRouter('/pay'), newKey: () => 'k', now: () => new Date(), me: ME, member: () => who, recent: w.recent }, { recipient: BOB, amountText: '50', currency: 'USD' });
    await m.load();
    const going = m.send();
    who = BOB;
    await going;
    expect(w.calls).toEqual([]);
  });
});

const el = (locale: Locale, view: FunctionComponent) => createElement(LocaleProvider, { value: locale }, createElement(view));
const press = async (id: string) => {
  await act(async () => void fireEvent.click(screen.getByTestId(id)));
  await act(async () => new Promise((r) => setTimeout(r, 0)));
};

describe.each(['en', 'he'] as const)('the question on the screens (%s)', (locale) => {
  it('the confirm sheet shows each send with its state and time, and what could not be read', async () => {
    const at = recently();
    const w = setup({ rows: [paid('p', { state: 'held', createdAt: at })], diemSends: new Error('lost') });
    const m = w.make({ recipient: BOB, amountText: '50', currency: 'USD' }, locale);
    render(el(locale, () => createElement(ConfirmView, { model: m })));
    await act(async () => undefined);
    await press('confirm-send');
    expect(screen.getByTestId('confirm-error').textContent).toContain(t('pay.repeat.tryAgain', locale));
    await press('confirm-send');
    const text = screen.getByTestId('repeat').textContent!;
    for (const part of ['Bob E.', t('pay.repeat.state.held', locale), new Date(at).toLocaleString(locale === 'he' ? 'he-IL' : 'en-US'), 'School 1', t('pay.repeat.title', locale)]) expect(text).toContain(part);
    expect(screen.getByTestId('confirm-send').getAttribute('aria-disabled')).toBe('true');
    expect(w.calls).toEqual([]);
    await press('repeat-confirm');
    expect(w.calls).toHaveLength(1);
  });

  it('the inbox asks before paying, and "Don\'t send" closes the question', async () => {
    const w = setup({ rows: [paid('p')] });
    const m = w.make({}, locale);
    render(el(locale, () => createElement(InboxView, { model: m, me: ME })));
    await act(async () => undefined);
    await press('inbox-pay-r1');
    expect(screen.getByTestId('repeat').textContent).toContain('Bob E.');
    await press('repeat-keep');
    expect([screen.queryByTestId('repeat'), w.calls]).toEqual([null, []]);
    await press('inbox-pay-r1');
    await press('repeat-confirm');
    expect(w.calls).toEqual(['pay.request r1']);
  });

  it('with only a list unread, the inbox question says which payment it is about', async () => {
    const w = setup({ purse: new Error('lost') });
    const m = w.make({}, locale);
    render(el(locale, () => createElement(InboxView, { model: m, me: ME })));
    await act(async () => undefined);
    await press('inbox-pay-r1');
    await press('inbox-pay-r1');
    const text = screen.getByTestId('repeat').textContent!;
    for (const part of ['Bob E.', formatMoney(usd('5000'), locale), t('pay.repeat.unchecked', locale)]) expect(text).toContain(part);
  });

  it('every line of the question has its words', () => {
    for (const key of Object.keys(COPY.en).filter((k) => k.startsWith('pay.repeat.'))) expect(COPY[locale][key as keyof typeof COPY.en]).toBeTruthy();
  });
});

describe('the app gives the screens the lists', () => {
  it('a screen\'s model reads them before it sends', async () => {
    const w = setup({ rows: [paid('p')] });
    const api = { pay: w.pay, perDiem: w.perDiemApi, club: { getCapabilities: async () => ({ features: {}, entitlements: {} }) } } as unknown as Api;
    const wrapper = ({ children }: { children?: React.ReactNode }) =>
      createElement(ApiProvider, { value: api }, createElement(RouterProvider, { value: memoryRouter('/pay/confirm') }, createElement(DeviceProvider, { value: fakeDevice() }, createElement(SessionProvider, { value: w.session }, createElement(PerDiemSendsProvider, { value: w.sends }, createElement(ParamsProvider, { value: params }, children))))));
    const params = { to: BOB, currency: 'USD' };
    const { result } = renderHook(() => usePayModel(), { wrapper });
    await act(async () => void (await result.current.load()));
    act(() => {
      result.current.setCurrency('USD');
      result.current.setAmount('50');
    });
    await act(async () => void (await result.current.send()));
    expect([w.calls, shown(result.current.store.get())]).toEqual([[], ['p']]);
  });
});
