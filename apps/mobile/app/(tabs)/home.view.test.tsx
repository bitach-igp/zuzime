// @vitest-environment jsdom
// T-1260 (TST-WAL-005): the Close account row is the last row of the settings card on Home in English and Hebrew, whatever the
// status and capabilities say, and pressing it goes to the close screen.
import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { Account, CardsApi, KycApi, StatusApi, WalletApi } from '../../src/api.ts';
import { COPY, LocaleProvider, type Locale } from '../../src/i18n.ts';
import { memoryRouter, RouterProvider } from '../../src/navigation.ts';
import { ApiProvider, type Api } from '../../src/api.ts';
import { SeenStoreProvider } from '../../src/seen-store.ts';
import { memorySession, SessionProvider } from '../../src/session.ts';
import { SignOutProvider } from '../../src/sign-out.ts';
import { createHomeModel } from './home.model.ts';
import HomeScreen, { HomeView } from './home.tsx';

afterEach(cleanup);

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

async function mount(locale: Locale, opts: { features?: Record<string, boolean>; statusFails?: boolean; capsOff?: boolean; perDiems?: string[]; funded?: { institutionName: string; memberName?: string }[]; qualification?: 'on' | 'off' } = {}) {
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
    ...(opts.capsOff ? { capabilities: off as never } : {}),
    ...(opts.features ? { capabilities: async () => ({ features: opts.features! }) } : {}),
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

const rows = () => Array.from(screen.getByTestId('home-settings').querySelectorAll('[data-testid^="home-"]')).map((e) => e.getAttribute('data-testid'));

describe('Home settings card: Close account (T-1260)', () => {
  for (const locale of ['en', 'he'] as const) {
    for (const [name, opts] of [
      ['status unknown', {}],
      ['a failed status read', { statusFails: true }],
      ['every capability off', { capsOff: true }],
    ] as const) {
      it(`${locale}, ${name}: the row is there, last, with its copy`, async () => {
        await mount(locale, opts);
        const row = screen.getByTestId('home-close');
        expect(row.textContent).toContain(COPY[locale]['close.entry']);
        expect(row.textContent).toContain(COPY[locale]['close.entry.hint']);
        const ids = rows();
        expect(ids[ids.length - 1]).toBe('home-close');
        expect(ids.indexOf('home-legal')).toBeLessThan(ids.indexOf('home-close'));
      });
    }
  }

  it('pressing it goes to the close screen', async () => {
    const router = await mount('en');
    fireEvent.click(screen.getByTestId('home-close'));
    expect(router.current()).toBe('/settings/close');
  });

  it('English and Hebrew copy carry no product name', () => {
    for (const l of ['en', 'he'] as const) {
      for (const k of ['close.entry', 'close.entry.hint'] as const) expect(COPY[l][k]).not.toMatch(/zuz|זוז/i);
    }
  });
});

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
  it('an empty list shows no per-diem card and Close account stays last in settings', async () => {
    await mount('en', { perDiems: [] });
    expect(screen.queryByTestId('home-per-diem')).toBeNull();
    const ids = rows();
    expect(ids[ids.length - 1]).toBe('home-close');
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
  it('an empty list shows no funded card and Close account stays last in settings', async () => {
    await mount('en', { funded: [] });
    expect(screen.queryByTestId('home-funded-per-diem')).toBeNull();
    const ids = rows();
    expect(ids[ids.length - 1]).toBe('home-close');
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
      it(`${locale}, ${name}: none of the money surfaces, no add-money or card copy, the settings rows stay`, async () => {
        await mountPosture(locale, o);
        for (const id of MONEY_IDS) expect(screen.queryByTestId(id), id).toBeNull();
        const text = screen.getByTestId('screen-home').textContent ?? '';
        for (const k of MONEY_COPY) expect(text, k).not.toContain(COPY[locale][k]);
        if (locale === 'en') expect(text).not.toMatch(/add money|your card|your balance|payments|recent activity/i);
        // Home itself is still a Home: the greeting and the settings card are there, Close account last.
        expect(screen.getByTestId('home-greeting')).toBeTruthy();
        const ids = rows();
        expect(ids[ids.length - 1]).toBe('home-close');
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

describe('Home funding-links row (T-1758, REQ-WAL-015)', () => {
  for (const locale of ['en', 'he'] as const) {
    it(`${locale}: with only wallet.funderLink on the row is in the settings card, Close account stays last, and it opens the screen`, async () => {
      const router = await mount(locale, { features: { 'wallet.funderLink': true } });
      expect(screen.getByTestId('home-funding-links').textContent).toContain(COPY[locale]['fundingLinks.title']);
      expect(screen.queryByTestId('home-profile')).toBeNull();
      const ids = rows();
      expect(ids).toContain('home-funding-links');
      expect(ids[ids.length - 1]).toBe('home-close');
      fireEvent.click(screen.getByTestId('home-funding-links'));
      expect(router.current()).toBe('/settings/funding-links');
    });
  }

  it('is absent with the flag off or a failed read', async () => {
    await mount('en', { features: { 'wallet.funderLink': false } });
    expect(screen.queryByTestId('home-funding-links')).toBeNull();
    cleanup();
    await mount('en', { capsOff: true });
    expect(screen.queryByTestId('home-funding-links')).toBeNull();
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

  it('asks and writes the flag there; a member it already holds is not asked', async () => {
    const items = new Map<string, string>();
    expect(await launch('0190aaaa-0000-7000-8000-0000000000e1', items)).toContain('/(auth)/profile');
    expect([...items]).toEqual([['profile.prompted.0190aaaa-0000-7000-8000-0000000000e1', '1']]);
    cleanup();
    const seen = '0190aaaa-0000-7000-8000-0000000000e2';
    expect(await launch(seen, new Map([[`profile.prompted.${seen}`, '1'], [`intent.seen.${seen}`, '1']]))).toBe('/(tabs)/home');
  });
});

describe('Home qualification row (T-1756)', () => {
  for (const locale of ['en', 'he'] as const) {
    it(`${locale}: the row is in the settings card while the read answers, Close account stays last, and it opens the screen`, async () => {
      const router = await mount(locale, { qualification: 'on' });
      expect(screen.getByTestId('home-qualification').textContent).toContain(COPY[locale]['qualification.entry']);
      const ids = rows();
      expect(ids).toContain('home-qualification');
      expect(ids[ids.length - 1]).toBe('home-close');
      fireEvent.click(screen.getByTestId('home-qualification'));
      expect(router.current()).toBe('/settings/qualification');
    });

    it(`${locale}: a refused read leaves no row and Home loads`, async () => {
      await mount(locale, { qualification: 'off' });
      expect(screen.queryByTestId('home-qualification')).toBeNull();
      expect(screen.getByTestId('home-close')).toBeTruthy();
    });
  }

  it('the screen the app mounts asks the API for the row', async () => {
    const api = { wallet, kyc, cards, qualification: { mine: async () => ({ status: null, reasonCategory: null, updatedAt: null }) }, club: { getCapabilities: off } } as unknown as Api;
    render(
      <RouterProvider value={memoryRouter()}>
        <SessionProvider value={memorySession('install-1')}>
          <SeenStoreProvider value={{ getItem: () => null, setItem: () => undefined }}>
            <ApiProvider value={api}>
              <HomeScreen />
            </ApiProvider>
          </SeenStoreProvider>
        </SessionProvider>
      </RouterProvider>,
    );
    await act(async () => undefined);
    expect(screen.getByTestId('home-qualification')).toBeTruthy();
  });
});

describe('Home sign-out row (T-1743, REQ-AUTH-007)', () => {
  async function home(locale: Locale, accounts: () => Promise<unknown> = wallet.listAccounts) {
    const router = memoryRouter('/(tabs)/home');
    const session = memorySession('install-1');
    session.signIn({ accessToken: `h.${btoa(JSON.stringify({ sub: 'party-1' }))}.s`, refreshToken: 'r', accessExpiresAt: '2030-01-01T00:00:00Z' });
    const api = { wallet: { ...wallet, listAccounts: accounts }, kyc, cards, club: { getCapabilities: off } } as unknown as Api;
    render(
      <RouterProvider value={router}>
        <LocaleProvider value={locale}>
          <ApiProvider value={api}>
            <SessionProvider value={session}>
              <SignOutProvider value={() => session.signOut()}>
                <SeenStoreProvider value={{ getItem: () => '1', setItem: () => undefined }}>
                  <HomeScreen />
                </SeenStoreProvider>
              </SignOutProvider>
            </SessionProvider>
          </ApiProvider>
        </LocaleProvider>
      </RouterProvider>,
    );
    await act(async () => undefined);
    return { router, session };
  }
  const press = (id: string) => fireEvent.click(screen.getByTestId(id));

  for (const locale of ['en', 'he'] as const) {
    it(`${locale}: directly above Close account, which stays last; the first tap asks in place and cancel keeps the session`, async () => {
      const { router, session } = await home(locale);
      expect(rows().slice(-2)).toEqual(['home-sign-out', 'home-close']);
      expect(screen.getByTestId('home-sign-out').textContent).toContain(COPY[locale]['signOut.entry']);
      press('home-sign-out');
      expect(screen.getByTestId('home-sign-out-ask').textContent).toContain(COPY[locale]['signOut.ask']);
      expect(screen.getByText(COPY[locale]['signOut.ask']).getAttribute('aria-live')).toBe('polite');
      expect(rows().at(-1)).toBe('home-close');
      expect(session.current()).toBeDefined();
      press('home-sign-out-cancel');
      expect(screen.queryByTestId('home-sign-out-ask')).toBeNull();
      expect(rows().slice(-2)).toEqual(['home-sign-out', 'home-close']);
      expect(session.current()).toBeDefined();
      expect(router.history).toEqual(['/(tabs)/home']);
    });

    it(`${locale}: confirm signs out and lands on sign-in`, async () => {
      const { router, session } = await home(locale);
      press('home-sign-out');
      expect(screen.getByTestId('home-sign-out-confirm').textContent).toContain(COPY[locale]['signOut.entry']);
      router.push('/(tabs)/home');
      press('home-sign-out-confirm');
      expect(session.current()).toBeUndefined();
      expect(router.history).toEqual(['/(auth)/sign-in']);
    });

    it(`${locale}: a question asked while Home loads stays open when the answer comes`, async () => {
      let answer!: (v: unknown) => void;
      await home(locale, () => new Promise((resolve) => void (answer = resolve)));
      press('home-sign-out');
      await act(async () => answer({ items: [acc] }));
      expect(screen.getByTestId('home-settings')).toBeTruthy();
      expect(screen.getByTestId('home-sign-out-ask')).toBeTruthy();
    });

    for (const [name, accounts, shown] of [
      ['could not load', () => Promise.reject(Object.assign(new Error('down'), { status: 503 })), 'home-retry'],
      ['is still loading', () => new Promise(() => undefined), 'skeleton'],
    ] as const) {
      it(`${locale}: when Home ${name}, the row is there, asks once and signs out`, async () => {
        const { router, session } = await home(locale, accounts);
        expect(screen.getByTestId(shown)).toBeTruthy();
        expect(screen.getByTestId('home-sign-out').textContent).toContain(COPY[locale]['signOut.entry']);
        press('home-sign-out');
        press('home-sign-out-cancel');
        expect(session.current()).toBeDefined();
        press('home-sign-out');
        expect(screen.getByTestId('home-sign-out-ask').textContent).toContain(COPY[locale]['signOut.ask']);
        press('home-sign-out-confirm');
        expect(session.current()).toBeUndefined();
        expect(router.current()).toBe('/(auth)/sign-in');
      });
    }
  }
});
