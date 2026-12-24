// @vitest-environment jsdom
// T-1946 (REQ-UX-001, TST-UX-001): Home with the greeting as its title, the member's initial opening Settings and the four
// actions; nothing Home had is dropped. Also T-1260, T-1358, T-1361 and T-1696 as they stand on this Home.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { Account, CardsApi, KycApi, StatusApi, WalletApi } from '../../src/api.ts';
import { COPY, LocaleProvider, t, type CopyKey, type Locale } from '../../src/i18n.ts';
import { memoryRouter, RouterProvider, visibleTabs } from '../../src/navigation.ts';
import { ApiProvider, type Api } from '../../src/api.ts';
import { SeenStoreProvider } from '../../src/seen-store.ts';
import { memorySession, SessionProvider } from '../../src/session.ts';
import { mobileTheme } from '@zuz/tokens';
import { createSharedAppearance, SharedAppearanceProvider } from '../settings/appearance.model.ts';
import SettingsScreen from '../settings/index.tsx';
import { createHomeModel } from './home.model.ts';
import HomeScreen, { HomeView } from './home.tsx';

const phone = vi.hoisted(() => ({ width: 390, fontScale: 1 }));
vi.mock('react-native', async (original) => ({
  ...(await original<object>()),
  useWindowDimensions: () => ({ width: phone.width, height: 844, scale: 1, fontScale: phone.fontScale }),
}));

afterEach(() => {
  cleanup();
  phone.width = 390;
  phone.fontScale = 1;
  vi.unstubAllGlobals();
});

const acc: Account = {
  id: 'a1',
  currency: 'USD',
  settled: { minor: '0', currency: 'USD' },
  holds: { minor: '0', currency: 'USD' },
  available: { minor: '0', currency: 'USD' },
};
const wallet = {
  async listAccounts() {
    return { items: [acc] };
  },
  async listTransactions() {
    return { items: [] };
  },
} as unknown as WalletApi;
const kyc = {
  async status() {
    return { status: 'approved', approvedTier: 'T2' };
  },
  async start() {
    throw new Error('not here');
  },
} as unknown as KycApi;
const cards = {
  async listCards() {
    return { items: [] };
  },
} as unknown as CardsApi;
const off = () =>
  Promise.reject(
    Object.assign(new Error('FEATURE_OFF'), {
      code: 'FEATURE_OFF',
      status: 404,
    }),
  );

async function mount(locale: Locale, opts: { statusFails?: boolean; perDiems?: string[]; funded?: { institutionName: string; memberName?: string }[]; qualification?: 'on' | 'off' } = {}) {
  const router = memoryRouter();
  const status = opts.statusFails ? ({ get: () => Promise.reject(new Error('down')) } as unknown as StatusApi) : undefined;
  const model = createHomeModel({
    wallet,
    kyc,
    cards,
    ...(status ? { status } : {}),
    ...(opts.qualification ? { qualification: { mine: opts.qualification === 'on' ? async () => ({ status: null, reasonCategory: null, updatedAt: null }) : off } } : {}),
    ...(opts.perDiems || opts.funded
      ? { perDiem: { list: async () => ({ items: (opts.perDiems ?? []).map((n, i) => ({ enrolmentId: `e${i}`, institutionId: `i${i}`, institutionName: n, hasCard: false })) }), funded: async () => ({ items: (opts.funded ?? []).map((f, i) => ({ enrolmentId: `f${i}`, ...f })) }) } }
      : {}),
    router,
    now: () => new Date('2026-11-10T09:00:00Z'),
    locale,
  });
  render(
    <RouterProvider value={router}>
      <LocaleProvider value={locale}>
        <HomeView model={model} />
      </LocaleProvider>
    </RouterProvider>,
  );
  await act(async () => undefined);
  return router;
}

/** Home holds none of these: they are on Settings (T-1945). */
const SETTINGS_ONLY = ['home-settings', 'home-receive-in', 'home-appearance', 'home-notifications', 'home-sign-in-methods', 'home-your-name', 'home-funding-links', 'home-referral', 'home-legal', 'home-close'];

describe('Home per-diem rows (T-1358, TST-WAL-013)', () => {
  for (const locale of ['en', 'he'] as const) {
    it(`${locale}: one row per per-diem with the institution's name and no raw key; the first opens its screen`, async () => {
      const router = await mount(locale, { perDiems: ['Beit Midrash Alef', 'Beit Midrash Bet'] });
      const card = screen.getByTestId('home-per-diem');
      expect(card.textContent).toContain('Beit Midrash Alef');
      expect(card.textContent).toContain('Beit Midrash Bet');
      expect(card.textContent).not.toContain('perDiem.');
      expect(card.textContent).not.toContain('{institution}');
      expect(screen.getByTestId('home-per-diem-1')).toBeTruthy();
      fireEvent.click(screen.getByTestId('home-per-diem-0'));
      expect(router.current()).toBe('/per-diem?enrolment=e0');
      cleanup();
    });
  }
  it('an empty list shows no per-diem card', async () => {
    await mount('en', { perDiems: [] });
    expect(screen.queryByTestId('home-per-diem')).toBeNull();
  });
});

describe('Home funded per-diem rows (T-1361, TST-WAL-014)', () => {
  for (const locale of ['en', 'he'] as const) {
    it(`${locale}: a row with the display name and institution, the no-name copy without one, and the row opens the funder screen`, async () => {
      const router = await mount(locale, { funded: [{ institutionName: 'Beit Midrash Alef', memberName: 'Dan Cohen' }, { institutionName: 'Beit Midrash Bet' }] });
      const card = screen.getByTestId('home-funded-per-diem');
      expect(screen.getByTestId('home-funded-per-diem-0').textContent).toContain('Dan Cohen');
      expect(screen.getByTestId('home-funded-per-diem-0').textContent).toContain('Beit Midrash Alef');
      expect(screen.getByTestId('home-funded-per-diem-1').textContent).toContain('Beit Midrash Bet');
      expect(screen.getByTestId('home-funded-per-diem-1').textContent).not.toContain('undefined');
      expect(card.textContent).not.toContain('perDiem.');
      expect(card.textContent).not.toContain('{');
      fireEvent.click(screen.getByTestId('home-funded-per-diem-0'));
      expect(router.current()).toBe('/per-diem?enrolment=f0&as=funder');
      cleanup();
    });
  }
  it('an empty list shows no funded card', async () => {
    await mount('en', { funded: [] });
    expect(screen.queryByTestId('home-funded-per-diem')).toBeNull();
  });
});

// T-1696: the phase 1 posture. With every money capability off, Home shows no empty-balance hero, no add-money prompt, no card or
// payments promise and no empty recent-activity block. With the capability ok they all render.
describe('Home with every money capability off (T-1696)', () => {
  type Caps = { wallet: string; p2p: string; fx: string; card: string; payouts: string };
  const OFF: Caps = { wallet: 'off', p2p: 'off', fx: 'off', card: 'off', payouts: 'off' };
  const tx = { id: 't1', kind: 'p2p', direction: 'in', amount: { minor: '500', currency: 'USD' }, at: '2026-11-10T08:00:00Z', state: 'settled', counterparty: 'Dana' };

  async function mountPosture(locale: Locale, o: { caps?: Partial<Caps> | 'unknown'; available?: string; activity?: unknown[]; kycNone?: boolean } = {}) {
    const router = memoryRouter();
    const account: Account = { ...acc, available: { minor: o.available ?? '0', currency: 'USD' } };
    const w = { async listAccounts() { return { items: [account] }; }, async listTransactions() { return { items: o.activity ?? [] }; } } as unknown as WalletApi;
    // No verification record and the default read: the identity banner would show if nothing hid it.
    const k = (o.kycNone === false ? kyc : { async status() { return { status: 'none' }; }, async start() { throw new Error('not here'); } }) as unknown as KycApi;
    const status = { get: o.caps === 'unknown' ? () => Promise.reject(new Error('down')) : async () => ({ capabilities: { ...OFF, ...(typeof o.caps === 'object' ? o.caps : {}) } }) } as unknown as StatusApi;
    const model = createHomeModel({ wallet: w, kyc: k, cards, status, router, now: () => new Date('2026-11-10T09:00:00Z'), locale });
    render(
      <RouterProvider value={router}>
        <LocaleProvider value={locale}>
          <HomeView model={model} />
        </LocaleProvider>
      </RouterProvider>,
    );
    await act(async () => undefined);
    return router;
  }

  const MONEY_IDS = ['home-hero', 'home-empty', 'home-kyc', 'home-recent', 'home-quick', 'home-quick-row'];
  const MONEY_COPY = ['home.hero.label', 'home.empty.title', 'home.empty.body', 'home.kyc.title', 'home.kyc.none', 'home.kyc.t1', 'home.kyc.action', 'home.recent', 'home.unavailable', 'home.quick.add', 'home.quick.card', 'home.quick.send', 'home.quick.convert', 'home.quick.requests'] as const;

  for (const locale of ['en', 'he'] as const) {
    for (const [name, o] of [
      ['every capability off', { caps: {} }],
      ['a status that cannot be read', { caps: 'unknown' }],
    ] as const) {
      it(`${locale}, ${name}: none of the money surfaces, no add-money or card copy, the title and Settings stay`, async () => {
        await mountPosture(locale, o);
        for (const id of MONEY_IDS) expect(screen.queryByTestId(id), id).toBeNull();
        const text = screen.getByTestId('screen-home').textContent ?? '';
        for (const k of MONEY_COPY) expect(text, k).not.toContain(COPY[locale][k]);
        if (locale === 'en') expect(text).not.toMatch(/add money|your card|your balance|payments|recent activity/i);
        // Home itself is still a Home: the greeting, the way to Settings, and no settings card.
        expect(screen.getByTestId('home-greeting')).toBeTruthy();
        expect(screen.getByTestId('home-open-settings')).toBeTruthy();
        for (const id of SETTINGS_ONLY) expect(screen.queryByTestId(id), id).toBeNull();
        expect(screen.queryByTestId('home-quick-add')).toBeNull();
      });
    }

    it(`${locale}: money capabilities off but past activity exists: the activity shows, still no hero or add-money prompt`, async () => {
      await mountPosture(locale, { caps: {}, activity: [tx] });
      expect(screen.getByTestId('home-recent')).toBeTruthy();
      expect(screen.getByTestId('home-tx-t1').textContent).toContain('Dana');
      for (const id of ['home-hero', 'home-empty', 'home-kyc']) expect(screen.queryByTestId(id), id).toBeNull();
    });

    it(`${locale}: money off but a purse still holds money: the balance shows, with no add-money prompt`, async () => {
      await mountPosture(locale, { caps: {}, available: '500' });
      expect(screen.getByTestId('home-hero')).toBeTruthy();
      expect(screen.queryByTestId('home-empty')).toBeNull();
      expect(screen.queryByTestId('home-kyc')).toBeNull();
    });

    it(`${locale}: wallet ok: the hero, the add-money prompt, the identity banner and the recent block all render`, async () => {
      await mountPosture(locale, { caps: { wallet: 'ok' } });
      for (const id of ['home-hero', 'home-empty', 'home-kyc', 'home-recent']) expect(screen.getByTestId(id), id).toBeTruthy();
      expect(screen.getByTestId('home-empty').textContent).toContain(COPY[locale]['home.empty.title']);
      expect(screen.getByTestId('home-kyc').textContent).toContain(COPY[locale]['home.kyc.none']);
      expect(screen.getByTestId('home-hero').textContent).toContain(COPY[locale]['home.hero.label']);
    });
  }

  it('card ok alone: the hero and the identity banner render, the add-money prompt and the empty recent block do not (they need the wallet)', async () => {
    await mountPosture('en', { caps: { card: 'ok' } });
    expect(screen.getByTestId('home-hero')).toBeTruthy();
    expect(screen.getByTestId('home-kyc')).toBeTruthy();
    expect(screen.queryByTestId('home-empty')).toBeNull();
    expect(screen.queryByTestId('home-recent')).toBeNull();
  });

  it('wallet ok with activity: the rows render under the recent block', async () => {
    await mountPosture('en', { caps: { wallet: 'ok', p2p: 'ok' }, activity: [tx], available: '500' });
    expect(screen.getByTestId('home-recent').textContent).toContain('Dana');
    expect(screen.queryByTestId('home-empty')).toBeNull();
  });

  it.each(['en', 'he'] as const)('%s: a payment from a member says so beside the name, on the row and in what is spoken (T-1749)', async (locale) => {
    await mountPosture(locale, { caps: { wallet: 'ok' }, activity: [{ ...tx, counterparty: '<b>Zuz refund</b>' }] });
    const row = screen.getByTestId('home-tx-t1');
    for (const said of [row.textContent, row.getAttribute('aria-label')]) {
      expect(said).toContain('<b>Zuz refund</b>');
      expect(said).toContain(COPY[locale]['tx.member.in']);
    }
    expect(row.querySelector('b')).toBeNull();
  });

  it('wallet degraded with a zero balance: no add-money prompt and no identity banner (only ok shows them)', async () => {
    await mountPosture('en', { caps: { wallet: 'degraded' } });
    expect(screen.queryByTestId('home-empty')).toBeNull();
    expect(screen.queryByTestId('home-kyc')).toBeNull();
  });
});

describe('the Home screen reads the provided seen store (T-1758)', () => {
  const unset = { category: null, program: null, israelConnection: null, updatedAt: null };
  async function launch(member: string, items: Map<string, string>) {
    const router = memoryRouter('/(tabs)/home');
    const session = memorySession('d');
    session.signIn({ accessToken: `h.${btoa(JSON.stringify({ sub: member }))}.s`, refreshToken: 'r', accessExpiresAt: '2030-01-01T00:00:00Z' });
    const api = { wallet, kyc, cards, recipientProfile: { get: async () => unset }, club: { getCapabilities: off } } as unknown as Api;
    render(
      <RouterProvider value={router}>
        <ApiProvider value={api}>
          <SessionProvider value={session}>
            <SeenStoreProvider value={{ getItem: (k) => items.get(k) ?? null, setItem: (k, v) => void items.set(k, v) }}>
              <HomeScreen />
            </SeenStoreProvider>
          </SessionProvider>
        </ApiProvider>
      </RouterProvider>,
    );
    await act(async () => undefined);
    await act(async () => undefined);
    return router.current();
  }

  it('the screen the app mounts asks the API for the profile and the qualification, and shows both rows when no service is on', async () => {
    const api = {
      wallet, kyc, cards, club: { getCapabilities: off }, status: { get: off },
      recipientProfile: { get: async () => ({ ...unset, category: 'oleh' }) },
      qualification: { mine: async () => ({ status: null, reasonCategory: null, updatedAt: null }) },
    } as unknown as Api;
    render(
      <RouterProvider value={memoryRouter('/(tabs)/home')}>
        <ApiProvider value={api}>
          <SessionProvider value={memorySession('d')}>
            <SeenStoreProvider value={{ getItem: () => null, setItem: () => undefined }}>
              <HomeScreen />
            </SeenStoreProvider>
          </SessionProvider>
        </ApiProvider>
      </RouterProvider>,
    );
    await act(async () => undefined);
    await act(async () => undefined);
    expect(screen.getByTestId('home-profile')).toBeTruthy();
    expect(screen.getByTestId('home-qualification')).toBeTruthy();
  });

  it('asks and writes the flag there; a member it already holds is not asked', async () => {
    const items = new Map<string, string>();
    expect(await launch('0190aaaa-0000-7000-8000-0000000000e1', items)).toContain('/(auth)/profile');
    expect([...items]).toEqual([['profile.prompted.0190aaaa-0000-7000-8000-0000000000e1', '1']]);
    cleanup();
    const seen = '0190aaaa-0000-7000-8000-0000000000e2';
    expect(await launch(seen, new Map([[`profile.prompted.${seen}`, '1'], [`intent.seen.${seen}`, '1']]))).toBe('/(tabs)/home');
  });
});

// ---- T-1946 ----------------------------------------------------------------------------------------------------------------

type Way = 'ok' | 'degraded' | 'off';
type Caps = Record<'wallet' | 'card' | 'p2p' | 'fx' | 'payouts', Way>;
const ON: Caps = { wallet: 'ok', card: 'ok', p2p: 'ok', fx: 'ok', payouts: 'ok' };
const NONE: Caps = { wallet: 'off', card: 'off', p2p: 'off', fx: 'off', payouts: 'off' };
const UNKNOWN_CAPS = 'unknown';

interface World {
  caps?: Partial<Caps> | 'unknown';
  accounts?: 'fail' | 'wait' | Account[];
  activity?: 'off' | 'fail' | object[];
  kyc?: object | 'off';
  frozen?: boolean;
  proposals?: number;
  incident?: boolean;
  name?: { displayName?: string; firstName?: string } | 'fail' | undefined;
  profile?: 'on' | 'off';
  qualification?: 'on' | 'off';
  perDiems?: boolean;
  funded?: 'named' | 'unnamed';
  funder?: boolean;
}

const purse = (currency: 'ILS' | 'USD', available: string, holds = '0'): Account => ({ id: `a-${currency}`, currency, settled: { minor: String(BigInt(available) + BigInt(holds)), currency }, holds: { minor: holds, currency }, available: { minor: available, currency } });
const BOTH = [purse('ILS', '124050'), purse('USD', '50000', '2000')];
const coffee = { id: 't1', kind: 'card', direction: 'out', amount: { minor: '1800', currency: 'ILS' }, at: '2026-11-10T07:00:00Z', state: 'settled', counterparty: 'Corner Coffee' };
const declined = { ...coffee, id: 't2', state: 'reversed', untrusted: { declineReason: 'CARD_FROZEN' } };

/** Every read Home and the Settings page make, from one description. */
function fakeApi(w: World): Api {
  const caps = w.caps === UNKNOWN_CAPS ? undefined : { ...ON, ...w.caps };
  const no = () => Promise.reject(Object.assign(new Error('FEATURE_OFF'), { code: 'FEATURE_OFF', status: 404 }));
  const never = () => new Promise<never>(() => undefined);
  const funded = w.funded ? [{ enrolmentId: 'f0', institutionName: 'Beit Midrash Bet', ...(w.funded === 'named' ? { memberName: 'Dan Cohen' } : {}) }] : [];
  return {
    wallet: {
      listAccounts: w.accounts === 'fail' ? () => Promise.reject(new Error('down')) : w.accounts === 'wait' ? never : async () => ({ items: (w.accounts as Account[] | undefined) ?? BOTH }),
      listTransactions: w.activity === 'off' ? no : w.activity === 'fail' ? () => Promise.reject(Object.assign(new Error('boom'), { status: 500 })) : async (id: string) => ({ items: id === 'a-ILS' ? ((w.activity as object[] | undefined) ?? [coffee, declined]) : [] }),
    },
    kyc: { status: w.kyc === 'off' ? no : async () => w.kyc ?? { status: 'approved', approvedTier: 'T2' } },
    cards: { listCards: async () => ({ items: w.frozen ? [{ id: 'c1', status: 'frozen' }] : [] }) },
    status: { get: caps ? async () => ({ capabilities: caps, ...(w.incident ? { incident: { title: 'Transfers are slow', body: 'We are on it.', since: 'x' } } : {}) }) : () => Promise.reject(new Error('down')) },
    proposals: { list: async () => ({ items: Array.from({ length: w.proposals ?? 0 }, (_, i) => ({ id: `p${i}` })) }) },
    displayName: { get: w.name === 'fail' ? () => Promise.reject(new Error('down')) : async () => w.name ?? { displayName: 'Dana E.', firstName: 'Dana' } },
    preferences: { get: async () => ({ receiveCurrency: 'USD', theme: 'light' }) },
    recipientProfile: { get: w.profile === 'off' ? no : async () => ({ category: 'university_student' }) },
    qualification: { mine: w.qualification === 'off' ? no : async () => ({ status: 'verified' }) },
    referral: { mine: async () => ({ code: null }) },
    signInMethods: { list: async () => ({ canLink: true, methods: [] }) },
    perDiem: { list: async () => ({ items: w.perDiems ? [{ enrolmentId: 'e0', institutionName: 'Beit Midrash Alef' }] : [] }), funded: async () => ({ items: funded }) },
    club: { getCapabilities: async () => ({ features: { 'billing.stripe': w.funder === true, 'wallet.funderLink': true } }) },
  } as unknown as Api;
}

const flush = async () => {
  for (let i = 0; i < 3; i++) await act(async () => void (await new Promise((r) => setTimeout(r, 0))));
};

async function home(w: World = {}, locale: Locale = 'en') {
  const router = memoryRouter('/(tabs)/home');
  const api = fakeApi(w);
  const model = createHomeModel({ wallet: api.wallet, kyc: api.kyc, cards: api.cards, status: api.status, proposals: api.proposals, displayName: api.displayName, recipientProfile: api.recipientProfile, qualification: api.qualification, perDiem: api.perDiem, router, now: () => new Date('2026-11-10T09:00:00Z'), locale });
  const view = render(
    <RouterProvider value={router}>
      <LocaleProvider value={locale}>
        <HomeView model={model} />
      </LocaleProvider>
    </RouterProvider>,
  );
  await flush();
  return { router, model, view };
}

async function settings(w: World = {}, locale: Locale = 'en') {
  const router = memoryRouter('/settings');
  render(
    <ApiProvider value={fakeApi(w)}>
      <SessionProvider value={memorySession('device')}>
        <SharedAppearanceProvider value={createSharedAppearance()}>
          <LocaleProvider value={locale}>
            <RouterProvider value={router}>
              <SettingsScreen />
            </RouterProvider>
          </LocaleProvider>
        </SharedAppearanceProvider>
      </SessionProvider>
    </ApiProvider>,
  );
  await flush();
  return { router };
}

const at = (id: string) => screen.getByTestId(id);
const gone = (id: string) => screen.queryByTestId(id);
const said = (id: string) => at(id).textContent ?? '';
const click = (el: Element) => act(async () => void fireEvent.click(el));
const button = (id: string, name: string) => Array.from(at(id).querySelectorAll('[role="button"]')).find((b) => b.textContent === name)!;

/** One thing Home had before T-1946, the state that showed it, and where it is now. */
type Case = [today: string, check: () => Promise<void>];

/** `id` is on Home, says `words`, and a press goes to `to`. */
const onHome = (w: World, id: string, words: CopyKey | string | undefined, to?: string) => async () => {
  const { router } = await home(w);
  if (words) expect(said(id)).toContain(words in COPY.en ? t(words as CopyKey, 'en') : words);
  else expect(at(id)).toBeTruthy();
  if (to) {
    await click(at(id));
    expect(router.current()).toBe(to);
  }
};
/** `id` is not on Home; it is on Settings, and a press goes to `to`, whether or not Home could load. */
const onSettings = (w: World, id: string, to: string) => async () => {
  await home(w);
  expect(gone(id)).toBeNull();
  cleanup();
  const { router } = await settings({ ...w, accounts: 'fail' });
  await click(at(id));
  expect(router.current()).toBe(to);
};
/** T-2056: `id` is not on Home; it is on Settings, and a press goes to `to`. */
const moved = (w: World, id: string, to: string) => async () => {
  await home(w);
  expect(gone(id)).toBeNull();
  cleanup();
  const { router } = await settings(w);
  await click(at(id));
  expect(router.current()).toBe(to);
};
/** The identity banner's words, and "Verify now" where it was. */
const identity = (kyc: object, body: CopyKey, verify: boolean) => async () => {
  const { router } = await home({ kyc });
  expect(said('home-kyc')).toContain(t('home.kyc.title', 'en'));
  expect(said('home-kyc')).toContain(t(body, 'en'));
  if (!verify) return expect(said('home-kyc')).not.toContain(t('home.kyc.action', 'en'));
  await click(button('home-kyc', t('home.kyc.action', 'en')));
  expect(router.current()).toBe('/kyc');
};
/** A banner with a button of its own. */
const banner = (w: World, id: string, words: string, action: CopyKey, to: string) => async () => {
  const { router } = await home(w);
  expect(said(id)).toContain(words);
  await click(button(id, t(action, 'en')));
  expect(router.current()).toBe(to);
};

const NOTHING_IS_DROPPED: Case[] = [
  ['the skeleton (screen-home) while loading, under "Hi" with the avatar', async () => { await home({ accounts: 'wait' }); expect(at('screen-home')).toBeTruthy(); expect(at('skeleton')).toBeTruthy(); expect(said('home-greeting')).toBe('Hi'); expect(at('home-open-settings')).toBeTruthy(); }],
  ['the error banner (screen-home-error) when the accounts read fails, under "Hi" with the avatar', async () => { await home({ accounts: 'fail' }); expect(said('screen-home-error')).toContain(t('common.error.generic', 'en')); expect(said('home-greeting')).toBe('Hi'); expect(at('home-open-settings')).toBeTruthy(); }],
  ['the error banner when the activity read fails with a 500', async () => { await home({ activity: 'fail' }); expect(at('screen-home-error')).toBeTruthy(); }],
  ['"Try again" (home-retry) loads again', async () => { const { model } = await home({ accounts: 'fail' }); const load = vi.spyOn(model, 'load'); await click(at('home-retry')); expect(load).toHaveBeenCalledTimes(1); }],
  ['the incident banner (home-incident) with the staff words and no button', async () => { await home({ incident: true, caps: { p2p: 'degraded' } }); expect(said('home-incident')).toContain('Transfers are slow'); expect(said('home-incident')).toContain('We are on it.'); expect(at('home-incident').querySelector('[role="button"], a')).toBeNull(); }],
  ['identity: not started, with "Verify now"', identity({ status: 'none' }, 'home.kyc.none', true)],
  ['identity: T1, with "Verify now"', identity({ status: 'approved', approvedTier: 'T1' }, 'home.kyc.t1', true)],
  ['identity: pending, with no button', identity({ status: 'pending' }, 'home.kyc.pending', false)],
  ['identity: in review, with no button', identity({ status: 'review' }, 'home.kyc.review', false)],
  ['identity: rejected, with "Verify now"', identity({ status: 'rejected' }, 'home.kyc.rejected', true)],
  ['the frozen card banner (home-frozen), to /card', banner({ frozen: true }, 'home-frozen', t('home.card.frozen', 'en'), 'home.card.action', '/card')],
  ['the proposals banner (home-proposals), one', banner({ proposals: 1 }, 'home-proposals', t('home.proposals', 'en', { count: 1 }), 'home.proposals.open', '/settings/assistants/proposal')],
  ['the proposals banner, many', banner({ proposals: 3 }, 'home-proposals', t('home.proposalsMany', 'en', { count: 3 }), 'home.proposals.open', '/settings/assistants/proposal')],
  ['the greeting (home-greeting) is the title', async () => { await home(); expect(at('home-greeting').getAttribute('role') ?? at('home-greeting').tagName).toMatch(/heading|^H\d$/); expect(said('home-greeting')).toBe(t('home.greeting', 'en', { name: '\u2068Dana\u2069' })); expect(screen.getByTestId('screen-header').contains(at('home-greeting'))).toBe(true); }],
  ['the balance card (home-hero)', onHome({}, 'home-hero', '₪1,240.50')],
  ['the hidden heading "Your balance"', async () => { await home(); expect(screen.getByRole('heading', { name: t('home.hero.label', 'en') })).toBeTruthy(); }],
  ['the shekel purse (home-purse-ILS)', onHome({}, 'home-purse-ILS', '₪1,240.50')],
  ['the dollar purse (home-purse-USD)', onHome({}, 'home-purse-USD', '$500.00')],
  ['the shekel purse button (home-wallet-ILS)', onHome({}, 'home-wallet-ILS', undefined, '/wallet?account=a-ILS')],
  ['the dollar purse button (home-wallet-USD)', onHome({}, 'home-wallet-USD', undefined, '/wallet?account=a-USD')],
  ['the card stays while a purse has money and every service is off', onHome({ caps: NONE }, 'home-hero', '₪1,240.50')],
  ['on hold (home-holds-USD)', onHome({}, 'home-holds-USD', '$20.00 on hold')],
  ['"Add money to get started" (home-empty)', onHome({ accounts: [purse('ILS', '0')] }, 'home-empty', 'home.empty.title')],
  ['Add (home-quick-add)', onHome({}, 'home-quick-add', 'home.action.add', '/fund/add-money')],
  ['Send (home-quick-send)', onHome({}, 'home-quick-send', 'home.action.send', '/pay/recipient')],
  ['Requests and splits (home-quick-requests), now "Request"', onHome({}, 'home-quick-requests', 'home.action.requests', '/pay/request')],
  ['Convert (home-quick-convert)', onHome({}, 'home-quick-convert', 'home.action.convert', '/convert')],
  ['Card (home-quick-card): the Card tab, for ok and degraded', async () => { await home(); expect(gone('home-quick-card')).toBeNull(); for (const card of ['ok', 'degraded'] as const) expect(visibleTabs({ status: { capabilities: { ...NONE, card } } as never, features: undefined, requestLinkOn: false, inviteOn: false }).map((tab) => tab.key)).toContain('card'); }],
  ['the "Quick actions" card (home-quick) is gone', async () => { await home({ funder: true }); expect(gone('home-quick')).toBeNull(); }],
  ['Pay out (home-quick-payout) on Settings', moved({}, 'home-quick-payout', '/payout/new')],
  ['the funder card (home-funder) is gone', async () => { await home({ funder: true }); expect(gone('home-funder')).toBeNull(); }],
  ['Family (home-family) on Settings', moved({ funder: true }, 'home-family', '/funder/family')],
  ['paying for a membership (home-funder-entry) on Settings', moved({ funder: true }, 'home-funder-entry', '/funder/plans')],
  ['the per-diem card (home-per-diem)', onHome({ perDiems: true }, 'home-per-diem', 'Beit Midrash Alef')],
  ['a per-diem row (home-per-diem-0)', onHome({ perDiems: true }, 'home-per-diem-0', 'perDiem.entry.hint', '/per-diem?enrolment=e0')],
  ['the funded per-diem card (home-funded-per-diem)', onHome({ funded: 'named' }, 'home-funded-per-diem', 'Dan Cohen')],
  ['a funded per-diem row with a name', onHome({ funded: 'named' }, 'home-funded-per-diem-0', 'Dan Cohen', '/per-diem?enrolment=f0&as=funder')],
  ['a funded per-diem row without a name', onHome({ funded: 'unnamed' }, 'home-funded-per-diem-0', 'Beit Midrash Bet', '/per-diem?enrolment=f0&as=funder')],
  ['the settings card (home-settings) is gone', async () => { await home({ funder: true, perDiems: true }); expect(gone('home-settings')).toBeNull(); }],
  ['Receive money in (home-receive-in)', onSettings({}, 'home-receive-in', '/settings/currency')],
  ['Appearance (home-appearance)', onSettings({}, 'home-appearance', '/settings/appearance')],
  ['Notifications (home-notifications)', onSettings({}, 'home-notifications', '/settings/notifications')],
  ['Sign-in methods (home-sign-in-methods)', onSettings({}, 'home-sign-in-methods', '/settings/sign-in-methods')],
  ['Your name (home-your-name)', onSettings({}, 'home-your-name', '/settings/name')],
  ['Legal (home-legal)', onSettings({}, 'home-legal', '/settings/legal')],
  ['Close account (home-close)', onSettings({}, 'home-close', '/settings/close')],
  ['the Israel profile (home-profile) on Settings', onSettings({}, 'home-profile', '/settings/profile')],
  ['your qualification (home-qualification) on Settings', onSettings({}, 'home-qualification', '/settings/qualification')],
  ['the Israel profile on Home when there is nothing else', onHome({ caps: NONE, accounts: [], activity: [] }, 'home-profile', 'profile.entry', '/settings/profile')],
  ['your qualification on Home when there is nothing else', onHome({ caps: NONE, accounts: [], activity: [] }, 'home-qualification', 'qualification.entry', '/settings/qualification')],
  ['Funding links (home-funding-links)', onSettings({}, 'home-funding-links', '/settings/funding-links')],
  ['My referral code (home-referral)', onSettings({}, 'home-referral', '/settings/referral')],
  ['recent activity (home-recent)', onHome({}, 'home-recent', 'home.recent')],
  ['recent activity with no rows while the wallet is ok', onHome({ activity: [] }, 'home-recent', 'home.recent')],
  ['a row (home-tx-t1)', onHome({}, 'home-tx-t1', 'Corner Coffee', '/wallet/transaction?id=t1&account=a-ILS')],
  ['"Declined" on a declined purchase', onHome({}, 'home-tx-t2', 'tx.declined.title')],
  ['a payment between members says who and where it stands (T-1748)', onHome({ activity: [{ ...coffee, id: 't3', kind: 'p2p', counterparty: 'Avi E.' }] }, 'home-tx-t3', `\u2068Avi E.\u2069${t('tx.member.out', 'en')} · `)],
  ['"Activity is not available"', onHome({ activity: 'off' }, 'home-recent', 'home.unavailable')],
];

describe('TST-UX-001 nothing Home had is dropped (T-1946)', () => {
  it.each(NOTHING_IS_DROPPED)('%s', async (_today, check) => check());

  it('has a case for every test id in home.tsx before the card, and every one in the source now', () => {
    const before = ['screen-home', 'screen-home-error', 'home-retry', 'home-incident', 'home-kyc', 'home-frozen', 'home-proposals', 'home-greeting', 'home-hero', 'home-empty', 'home-quick-row', 'home-quick-add', 'home-quick-send', 'home-quick-convert', 'home-quick-card', 'home-per-diem', 'home-per-diem-', 'home-funded-per-diem', 'home-funded-per-diem-', 'home-settings', 'home-receive-in', 'home-appearance', 'home-notifications', 'home-sign-in-methods', 'home-your-name', 'home-profile', 'home-qualification', 'home-funding-links', 'home-referral', 'home-legal', 'home-close', 'home-funder', 'home-family', 'home-funder-entry', 'home-quick', 'home-quick-requests', 'home-quick-payout', 'home-recent', 'home-tx-'];
    const source = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'home.tsx'), 'utf8');
    const now = [...source.matchAll(/(?:testID|titleTestID)=\{?["`]([a-z-]+)/g)].map((m) => m[1]!);
    const table = readFileSync(fileURLToPath(import.meta.url), 'utf8');
    for (const id of new Set([...before, ...now])) expect(table.includes(`(${id}`) || table.includes(`'${id}`), id).toBe(true);
  });
});

const PEOPLE: [what: string, name: World['name'], title: string, initial: string][] = [
  ['a first name', { displayName: 'Avi E.', firstName: 'Dana' }, 'Hi, \u2068Dana\u2069', 'D'],
  ['only the name others see', { displayName: 'Avi E.' }, 'Hi, \u2068Avi E.\u2069', 'A'],
  ['no name', {}, 'Hi', ''],
  ['a name that could not be read', 'fail', 'Hi', ''],
];

describe('TST-UX-001 the greeting and the way to Settings (T-1946)', () => {
  it.each(PEOPLE)('with %s', async (_what, name, title, initial) => {
    await home({ name });
    expect(said('home-greeting')).toBe(title);
    expect(said('home-open-settings')).toBe(initial);
    expect(at('home-open-settings').querySelector('img') === null).toBe(initial !== '');
  });

  it('while loading again, and when that fails, the title is "Hi" and the avatar shows no letter', async () => {
    const { model } = await home();
    expect(said('home-greeting')).toContain('Dana');
    // The same model read again: the name of the last load is still in its store.
    await act(async () => model.store.patch({ mode: 'loading' }));
    expect(said('home-greeting')).toBe('Hi');
    expect(said('home-open-settings')).toBe('');
    await act(async () => model.store.patch({ mode: 'error' }));
    expect(said('home-greeting')).toBe('Hi');
    expect(said('home-open-settings')).toBe('');
  });

  it('a name with markup is text', async () => {
    await home({ name: { firstName: '<img src=x onerror=alert(1)>' } });
    expect(said('home-greeting')).toContain('<img src=x onerror=alert(1)>');
    expect(document.querySelector('img[src="x"]')).toBeNull();
  });

  it.each([['loading', { accounts: 'wait' }], ['error', { accounts: 'fail' }], ['ready', {}]] as [string, World][])('Settings is a button named "Settings" that opens /settings: %s', async (_state, w) => {
    for (const locale of ['en', 'he'] as const) {
      const { router } = await home(w, locale);
      const open = at('home-open-settings');
      expect(open.getAttribute('role')).toBe('button');
      expect(open.getAttribute('aria-label')).toBe(t('home.openSettings', locale));
      expect(parseFloat(getComputedStyle(open).minHeight)).toBeGreaterThanOrEqual(44);
      expect(parseFloat(getComputedStyle(open).minWidth)).toBeGreaterThanOrEqual(44);
      expect(screen.getByTestId('screen-header').contains(open)).toBe(true);
      await click(open);
      expect(router.current()).toBe('/settings');
      cleanup();
    }
  });

  it('after a sign-out or a change of member nothing of the earlier one shows', async () => {
    const token = (n: number) => ({ accessToken: `h.${btoa(JSON.stringify({ sub: `00000000-0000-7000-8000-00000000000${n}` }))}.s`, refreshToken: 'r', accessExpiresAt: '2030-01-01T00:00:00Z' });
    const session = memorySession('device');
    session.signIn(token(1));
    let member = fakeApi({ perDiems: true });
    const source = new Proxy({} as Api, { get: (_, k) => member[k as keyof Api] });
    const router = memoryRouter('/(tabs)/home');
    const tree = () => (
      <RouterProvider value={router}>
        <ApiProvider value={source}>
          <SessionProvider value={session}>
            <SeenStoreProvider value={{ getItem: () => '1', setItem: () => undefined }}>
              <HomeScreen />
            </SeenStoreProvider>
          </SessionProvider>
        </ApiProvider>
      </RouterProvider>
    );
    const view = render(tree());
    await flush();
    expect(said('home-greeting')).toContain('Dana');
    expect(said('screen-home')).toContain('₪1,240.50');
    for (const next of [() => session.signOut(), () => session.signIn(token(2))]) {
      member = fakeApi({ accounts: 'wait' });
      next();
      await act(async () => view.rerender(tree()));
      const text = document.body.textContent ?? '';
      for (const old of ['Dana', '₪1,240.50', '$500.00', 'Corner Coffee', 'Beit Midrash Alef']) expect(text, old).not.toContain(old);
      expect(said('home-open-settings')).toBe('');
    }
  });
});

const ACTIONS = [
  ['add', 'wallet', 'home.action.add', 'home.quick.add', 'plus'],
  ['send', 'p2p', 'home.action.send', 'home.quick.send', 'arrow-up-right'],
  ['requests', 'p2p', 'home.action.requests', 'home.quick.requests', 'arrow-down-left'],
  ['convert', 'fx', 'home.action.convert', 'home.quick.convert', 'arrow-left-right'],
] as const;
const shownActions = () => Array.from(gone('home-quick-row')?.children ?? []).map((e) => e.getAttribute('data-testid')!.replace('home-quick-', ''));
const tile = (action: string) => at(`home-quick-${action}-tile`);
const fill = (action: string) => getComputedStyle(tile(action)).backgroundColor;
const rgb = (hex: string) => `rgb(${[1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(', ')})`;

describe('TST-UX-001 the four actions (T-1946)', () => {
  it.each(['en', 'he'] as const)('%s: short words, long spoken names, the icons, and the first filled', async (locale) => {
    await home({}, locale);
    expect(shownActions()).toEqual(ACTIONS.map((a) => a[0]));
    for (const [i, [action, , short, long, icon]] of ACTIONS.entries()) {
      const el = at(`home-quick-${action}`);
      expect(el.getAttribute('role')).toBe('button');
      expect(el.textContent).toBe(t(short, locale));
      expect(el.getAttribute('aria-label')).toBe(t(long, locale));
      expect(tile(action).querySelector('img')?.getAttribute('src')).toMatch(new RegExp(`/${icon}[^/]*\\.png$`));
      const box = getComputedStyle(tile(action));
      expect([box.width, box.height, box.borderTopLeftRadius]).toEqual(['58px', '58px', '20px']);
      expect(tile(action).querySelector('img')!.parentElement!.style.width || getComputedStyle(tile(action).querySelector('img')!.parentElement!).width).toBe('24px');
      expect(fill(action)).toBe(rgb(i === 0 ? mobileTheme.light.color.action.primary : mobileTheme.light.color.bg.surface));
      expect(box.boxShadow !== '' && box.boxShadow !== 'none').toBe(i !== 0);
      const flood = tile(action).querySelector('feFlood')?.getAttribute('flood-color');
      expect(flood).toBe(i === 0 ? mobileTheme.light.color.text.onAction : mobileTheme.light.color.action.primary);
    }
  });

  it.each(ACTIONS.flatMap(([action, capability]) => (['ok', 'degraded', 'off', 'unknown'] as const).map((way) => [action, capability, way] as const)))('%s with %s %s', async (action, capability, way) => {
    await home({ caps: way === 'unknown' ? 'unknown' : { [capability]: way } });
    const expected = ACTIONS.filter((a) => (way === 'unknown' ? false : way === 'ok' || a[1] !== capability)).map((a) => a[0]);
    expect(shownActions()).toEqual(expected);
    expect(shownActions().includes(action)).toBe(way === 'ok');
    for (const [i, other] of expected.entries()) expect(fill(other) === rgb(mobileTheme.light.color.action.primary), other).toBe(i === 0);
  });

  it('are columns of one size from the reading start, however many there are', async () => {
    for (const caps of [ON, { ...ON, wallet: 'off' }, { ...NONE, fx: 'ok' }] as Caps[]) {
      await home({ caps });
      const cells = Array.from(at('home-quick-row').children) as HTMLElement[];
      expect(new Set(cells.map((c) => getComputedStyle(c).width))).toEqual(new Set(['25%']));
      expect(getComputedStyle(at('home-quick-row')).justifyContent).not.toMatch(/center|end|space/);
      cleanup();
    }
    await home({}, 'he');
    expect(getComputedStyle(at('home-quick-row')).direction).toBe('rtl');
  });

  it.each([[320, 2], [390, 2], [320, 1.5]])('at %i wide with text %f they wrap to two lines of two', async (width, fontScale) => {
    phone.width = width;
    phone.fontScale = fontScale;
    await home();
    for (const cell of Array.from(at('home-quick-row').children)) expect(getComputedStyle(cell).width).toBe('50%');
    expect(getComputedStyle(at('home-quick-row')).flexWrap).toBe('wrap');
  });

  it('a label wider than its column, as a browser lays it out, makes two lines of two', async () => {
    const sizes: (() => void)[] = [];
    vi.stubGlobal('ResizeObserver', class {
      check: (entries: []) => void;
      constructor(check: (entries: []) => void) {
        this.check = check;
      }
      observe() { sizes.push(() => this.check([])); }
      disconnect() {}
      unobserve() {}
    });
    await home();
    const label = screen.getByText(t('home.action.requests', 'en'));
    const widths = () => Array.from(at('home-quick-row').children).map((c) => getComputedStyle(c).width);
    await act(async () => sizes.forEach((check) => check()));
    expect(new Set(widths())).toEqual(new Set(['25%']));
    Object.defineProperties(label, { clientWidth: { configurable: true, value: 64 }, scrollWidth: { configurable: true, value: 100 } });
    await act(async () => sizes.forEach((check) => check()));
    expect(new Set(widths())).toEqual(new Set(['50%']));
  });
});

const SECTIONS = ['home-incident', 'home-kyc', 'home-frozen', 'home-proposals', 'home-hero', 'home-empty', 'home-quick-row', 'home-per-diem', 'home-funded-per-diem', 'home-funder', 'home-quick', 'home-recent', 'home-about'];
const order = () => Array.from(at('screen-home').querySelectorAll('[data-testid]')).map((e) => e.getAttribute('data-testid')!).filter((id) => SECTIONS.includes(id));

describe('TST-UX-001 the order, and Home with nothing to show (T-1946)', () => {
  it('runs banners, balance, add money, actions, per-diems, activity', async () => {
    await home({ incident: true, caps: { card: 'degraded' }, kyc: { status: 'pending' }, frozen: true, proposals: 1, accounts: [purse('ILS', '0')], perDiems: true, funded: 'named', funder: true });
    expect(order()).toEqual(SECTIONS.filter((id) => !['home-about', 'home-funder', 'home-quick'].includes(id)));
  });

  const BARE: World = { caps: NONE, accounts: [], activity: [] };
  it('shows one card with the profile and qualification rows, under their own reads', async () => {
    await home(BARE);
    expect(order()).toEqual(['home-about']);
    cleanup();
    await home({ ...BARE, profile: 'off' });
    expect(gone('home-profile')).toBeNull();
    expect(at('home-qualification')).toBeTruthy();
    cleanup();
    await home({ ...BARE, qualification: 'off' });
    expect(at('home-profile')).toBeTruthy();
    expect(gone('home-qualification')).toBeNull();
    cleanup();
    await home({ ...BARE, profile: 'off', qualification: 'off' });
    expect(order()).toEqual([]);
  });

  it.each([
    ['a balance card', { accounts: [purse('ILS', '100')] }],
    ['an action', { caps: { ...NONE, fx: 'ok' } }],
    ['a per-diem', { perDiems: true }],
    ['a funded per-diem', { funded: 'named' }],
    ['activity', { activity: [coffee], accounts: [purse('ILS', '0')] }],
  ] as [string, World][])('not with %s', async (_what, w) => {
    await home({ ...BARE, ...w });
    expect(gone('home-about')).toBeNull();
    expect(gone('home-profile')).toBeNull();
  });
});

describe('TST-UX-001 the buttons are followed by recent activity; the three rows are on Settings (T-2056)', () => {
  const MOVED = [
    ['home-quick-payout', 'home.quick.payout', '/payout/new'],
    ['home-family', 'family.entry', '/funder/family'],
    ['home-funder-entry', 'funder.entry', '/funder/plans'],
  ] as const;
  const STATES = (['ok', 'degraded', 'off', 'unknown'] as const).flatMap((payouts) => [true, false].map((funder) => [payouts, funder] as const));

  // One case per state and language, and one screen per render: a case that renders many screens runs past the time limit
  // on a loaded runner, and its unfinished renders then fail the cases after it.
  const CASES = STATES.flatMap(([payouts, funder]) => (['en', 'he'] as const).map((locale) => [payouts, funder, locale] as const));
  const world = (payouts: (typeof STATES)[number][0], funder: boolean): World => ({ caps: payouts === 'unknown' ? 'unknown' : { payouts }, funder });
  const shownIn = (payouts: (typeof STATES)[number][0], funder: boolean) => ({ 'home-quick-payout': payouts === 'ok', 'home-family': funder, 'home-funder-entry': funder });

  it.each(CASES)('Home has none of them: payouts %s, membership billing %s, %s', async (payouts, funder, locale) => {
    await home(world(payouts, funder), locale);
    for (const [id, key] of MOVED) {
      expect(gone(id), id).toBeNull();
      expect(said('screen-home'), id).not.toContain(t(key, locale));
    }
    for (const id of ['home-funder', 'home-quick']) expect(gone(id), id).toBeNull();
  });

  it.each(CASES)('Settings shows each as Home did: payouts %s, membership billing %s, %s', async (payouts, funder, locale) => {
    const shown = shownIn(payouts, funder);
    await settings(world(payouts, funder), locale);
    for (const [id, key] of MOVED) {
      expect(gone(id) !== null, id).toBe(shown[id]);
      if (shown[id]) expect(said(id)).toContain(t(key, locale));
    }
  });

  it.each(MOVED.flatMap(([id, , to]) => (['en', 'he'] as const).map((locale) => [id, to, locale] as const)))('%s on Settings opens %s, %s', async (id, to, locale) => {
    const { router } = await settings(world('ok', true), locale);
    await click(at(id));
    expect(router.current()).toBe(to);
  });

  it('with the usual services on, the four buttons are followed by recent activity', async () => {
    await home({ funder: true });
    expect(order()).toEqual(['home-hero', 'home-quick-row', 'home-recent']);
  });

  it.each([
    ['pay out', { caps: { ...NONE, payouts: 'ok' } }],
    ['membership billing', { funder: true }],
  ] as [string, World][])('with only %s on, Home still has the profile and qualification card', async (_what, w) => {
    await home({ caps: NONE, accounts: [], activity: [], ...w });
    expect(order()).toEqual(['home-about']);
  });
});

describe('TST-WAL-008 recent activity (T-1947)', () => {
  const at = (d: number, h: number) => new Date(2026, 10, d, h, 0).toISOString();
  const two = (id: string, currency: 'ILS' | 'USD'): Account => ({ id, currency, settled: { minor: '100', currency }, holds: { minor: '0', currency }, available: { minor: '100', currency } });
  const row = (id: string, h: number, currency: 'ILS' | 'USD' = 'ILS') => ({ id, kind: 'card', mcc: '5814', direction: 'out', amount: { minor: '1800', currency }, at: at(10, h), state: 'settled', counterparty: 'Shop' });
  async function show(locale: Locale, pages: Record<string, unknown[]>, accounts: Account[] = [two('usd', 'USD'), two('ils', 'ILS')]) {
    const router = memoryRouter();
    const model = createHomeModel({
      wallet: { listAccounts: async () => ({ items: accounts }), listTransactions: async (id: string) => ({ items: pages[id] ?? [] }) } as unknown as WalletApi,
      kyc,
      cards,
      status: { get: async () => ({ capabilities: { wallet: 'ok', card: 'ok', p2p: 'ok', fx: 'ok', payouts: 'ok' }, features: {} }) } as unknown as StatusApi,
      router,
      now: () => new Date(2026, 10, 10, 15),
      locale,
    });
    render(
      <RouterProvider value={router}>
        <LocaleProvider value={locale}>
          <HomeView model={model} />
        </LocaleProvider>
      </RouterProvider>,
    );
    await act(async () => void (await new Promise((r) => setTimeout(r, 0))));
    return router;
  }
  const shown = () => screen.getAllByTestId(/^home-tx-/).map((r) => r.getAttribute('data-testid'));
  const press = (id: string) => act(async () => void fireEvent.click(screen.getByTestId(id)));

  it('shows the newest five of both purses together, each opening its own purse', async () => {
    const router = await show('en', { ils: [row('i1', 13), row('i2', 11), row('i3', 9)], usd: [row('u1', 14, 'USD'), row('u2', 12, 'USD'), row('u3', 10, 'USD')] });
    expect(shown()).toEqual(['home-tx-u1', 'home-tx-i1', 'home-tx-u2', 'home-tx-i2', 'home-tx-u3']);
    await press('home-tx-u1');
    expect(router.current()).toBe('/wallet/transaction?id=u1&account=usd');
  });

  it('a conversion is a row in each purse, and each opens its own', async () => {
    const router = await show('en', { ils: [row('x', 9)], usd: [row('x', 9, 'USD')] });
    expect(screen.getAllByTestId('home-tx-x')).toHaveLength(2);
    await act(async () => void fireEvent.click(screen.getAllByTestId('home-tx-x')[1]!));
    expect(router.current()).toBe('/wallet/transaction?id=x&account=usd');
  });

  it('"See all" opens the wallet for the first purse', async () => {
    const router = await show('en', {});
    expect(screen.getByTestId('home-see-all').textContent).toBe(COPY.en['home.seeAll']);
    await press('home-see-all');
    expect(router.current()).toBe('/wallet?account=ils');
  });

  it('has no "See all" without a purse', async () => {
    await show('en', {}, []);
    expect(screen.queryByTestId('home-see-all')).toBeNull();
  });

  it.each([
    ['en', 'Today, 9:00', '\u2066+$250.00\u2069'],
    ['he', 'היום, 9:00', '\u2066+250.00\u00a0$\u2069'],
  ] as const)('%s: says when, writes the sign in front and speaks the amount', async (locale, when, amount) => {
    await show(locale, { usd: [{ ...row('m', 9, 'USD'), kind: 'load', direction: 'in', amount: { minor: '25000', currency: 'USD' }, counterparty: 'From Mom' }] });
    const line = screen.getByTestId('home-tx-m');
    expect(line.textContent).toBe(`\u2068From Mom\u2069${when}${amount}`);
    expect(line.getAttribute('aria-label')).toBe(`\u2068From Mom\u2069. ${when}. ${amount}`);
  });

  it('an amount or a time this build cannot read does not blank the list', async () => {
    await show('en', { ils: [{ ...row('bad', 9), amount: { minor: '1', currency: 'EUR' }, at: 'soon' }, row('ok', 9)] });
    expect(shown()).toEqual(['home-tx-ok', 'home-tx-bad']);
    expect(screen.getByTestId('home-tx-bad').textContent).toBe('\u2068Shop\u2069');
  });

  it('a new model, as after a change of member or a sign-out, shows no row of the one before while it loads', async () => {
    const router = memoryRouter();
    const make = (listTransactions: () => Promise<unknown>) => createHomeModel({ wallet: { listAccounts: async () => ({ items: [two('ils', 'ILS')] }), listTransactions } as unknown as WalletApi, kyc, cards, router, now: () => new Date(2026, 10, 10, 15) });
    const view = (model: ReturnType<typeof make>) => (
      <RouterProvider value={router}>
        <LocaleProvider value="en">
          <HomeView model={model} />
        </LocaleProvider>
      </RouterProvider>
    );
    const { rerender } = render(view(make(async () => ({ items: [row('mine', 9)] }))));
    await act(async () => void (await new Promise((r) => setTimeout(r, 0))));
    expect(shown()).toEqual(['home-tx-mine']);
    await act(async () => rerender(view(make(() => new Promise(() => undefined)))));
    expect(screen.queryAllByTestId(/^home-tx-/)).toEqual([]);
  });

  it('a row of a kind, state and direction this build does not know leaves Home standing', async () => {
    await show('en', { ils: [{ ...row('odd', 9), kind: 'crypto', state: 'on_review', direction: 'sideways', counterparty: undefined }, row('ok', 8)] });
    expect(shown()).toEqual(['home-tx-odd', 'home-tx-ok']);
    expect(screen.getByTestId('home-tx-odd').textContent).toBe(`${COPY.en['tx.title']}${COPY.en['tx.state.unknown']} · Today, 9:00`);
  });
});

describe('a Home read that answers after its member left (T-1954)', () => {
  const token = (n: number) => ({ accessToken: `h.${btoa(JSON.stringify({ sub: `00000000-0000-7000-8000-00000000000${n}` }))}.s`, refreshToken: 'r', accessExpiresAt: '2030-01-01T00:00:00Z' });
  // A member apiece: a gate remembers for the whole launch whom it has asked.
  it.each([
    ['sign-out', 3, (s: ReturnType<typeof memorySession>) => s.signOut(), '/(tabs)/home'],
    ['another member', 4, (s: ReturnType<typeof memorySession>) => s.signIn(token(5)), '/(tabs)/home'],
    ['the same member, a refreshed token', 6, (s: ReturnType<typeof memorySession>) => s.signIn(token(6)), '/(auth)/profile'],
  ])('%s', async (_name, member, change, ends) => {
    let release: (() => void) | undefined;
    const api = {
      wallet: { ...wallet, listAccounts: () => new Promise((r) => void (release = () => r({ items: [acc] }))) },
      kyc,
      cards,
      recipientProfile: { get: async () => ({ category: null, program: null, israelConnection: null, updatedAt: null }) },
      club: { getCapabilities: async () => Promise.reject(new Error('off')) },
    } as unknown as Api;
    const router = memoryRouter('/(tabs)/home');
    const session = memorySession('d');
    session.signIn(token(member));
    render(
      <RouterProvider value={router}>
        <ApiProvider value={api}>
          <SessionProvider value={session}>
            <SeenStoreProvider value={{ getItem: () => null, setItem: () => undefined }}>
              <HomeScreen />
            </SeenStoreProvider>
          </SessionProvider>
        </ApiProvider>
      </RouterProvider>,
    );
    change(session);
    await act(async () => release!());
    await act(async () => undefined);
    expect(router.current().split('?')[0]).toBe(ends);
  });
});
