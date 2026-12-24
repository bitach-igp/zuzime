// @vitest-environment jsdom
// The invites screen and pay home's row to it (T-1757), in English and Hebrew.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ApiProvider, type Api, type PayApi, type RecipientInvite, type RecipientInvitesApi } from '../../src/api.ts';
import { DeviceProvider, type Device } from '../../src/device.ts';
import { COPY, LocaleProvider, t, type Locale } from '../../src/i18n.ts';
import { memoryRouter, RouterProvider } from '../../src/navigation.ts';
import { createOpenSends } from '../../src/open-send.ts';
import { createPerDiemSends, PerDiemSendsProvider } from '../../src/per-diem-send.ts';
import { memorySession, SessionProvider } from '../../src/session.ts';
import PayHomeScreen, { PayHomeView } from './index.tsx';
import { createInvitesModel } from './invites.model.ts';
import InvitesScreen, { InvitesView } from './invites.tsx';
import { createPayModel } from './pay.model.ts';

afterEach(cleanup);
const ME = '11111111-1111-7111-8111-111111111111';
const BOB = '22222222-2222-7222-8222-222222222222';
const LOCALES: Locale[] = ['en', 'he'];
const invite = (id: string, status: RecipientInvite['status'], over: Partial<RecipientInvite> = {}): RecipientInvite => ({ id, status, createdAt: '2026-12-01T09:00:00Z', expiresAt: '2026-12-15T09:00:00Z', ...over });
/** The words the card fixes for a row, the claimed one claiming no payment, and the line on telling invites apart. */
const WORDS = {
  en: { invited: 'Invited {date}', claimed: 'Joined. Send opened', how: 'Phone numbers are not shown here. Tell your invites apart by date, time and amount.' },
  he: { invited: 'הוזמנו ב־{date}', claimed: 'הצטרפו. השליחה נפתחה', how: 'מספרי טלפון לא מוצגים כאן. אפשר להבדיל בין ההזמנות לפי התאריך, השעה והסכום.' },
} as const;
const when = (iso: string, locale: Locale) => new Date(iso).toLocaleString(locale === 'he' ? 'he-IL' : 'en-US', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
const ALL = [invite('a', 'open'), invite('b', 'claimable', { amountHint: { minor: '12000', currency: 'USD' }, category: 'soldier' }), invite('c', 'claimed'), invite('d', 'expired')];

const payApi = { listAccounts: async () => ({ items: [] }), listRequests: async () => ({ items: [] }) } as unknown as PayApi;

function invitesApi(items: RecipientInvite[], displayName?: string, canReceive = true): RecipientInvitesApi {
  return {
    create: async () => Promise.reject(new Error('not used')),
    list: async () => ({ items }),
    claim: vi.fn(async (id: string) => ({ invite: { ...items.find((i) => i.id === id)!, status: canReceive ? ('claimed' as const) : ('claimable' as const) }, recipient: { partyId: BOB, canReceive, ...(displayName ? { displayName } : {}) } })),
  };
}

async function mount(locale: Locale, api: RecipientInvitesApi, capabilities?: () => Promise<{ features: Record<string, boolean> }>) {
  const router = memoryRouter('/pay/invites');
  const pay = createPayModel({ pay: payApi, router, newKey: () => 'key-12345678', now: () => new Date(), me: ME, locale, ...(capabilities ? { capabilities } : {}) });
  const model = createInvitesModel({ invites: api, pay, router, locale });
  const view = render(
    <RouterProvider value={router}>
      <LocaleProvider value={locale}>
        <InvitesView model={model} pay={pay} />
      </LocaleProvider>
    </RouterProvider>,
  );
  await act(async () => undefined);
  return { router, view };
}

describe.each(LOCALES)('the invites screen (%s)', (locale) => {
  it('lists each invite with its state, its date and time, and the amount and category where given', async () => {
    await mount(locale, invitesApi(ALL));
    for (const i of ALL) expect(screen.getByTestId(`invite-${i.id}`).textContent).toContain(t(`pay.invites.state.${i.status}`, locale));
    const ready = screen.getByTestId('invite-b').textContent ?? '';
    expect(ready).toContain('120.00');
    expect(ready).toContain(t('profile.category.soldier', locale));
    expect(ready).toContain(WORDS[locale].invited.replace('{date}', when('2026-12-01T09:00:00Z', locale)));
    expect(screen.getByTestId('invite-c').textContent).toContain(WORDS[locale].claimed);
    expect(screen.getByTestId('invites-how').textContent).toBe(WORDS[locale].how);
    expect(screen.getByTestId('invite-send-b').textContent).toContain(t('pay.invites.send', locale));
    for (const id of ['a', 'c', 'd']) expect(screen.queryByTestId(`invite-send-${id}`)).toBeNull();
  });

  it('tells two invites of the same day, with no amount, apart by their time', async () => {
    const times = ['2026-12-01T09:05:00Z', '2026-12-01T14:40:00Z'] as const;
    await mount(locale, invitesApi([invite('early', 'claimable', { createdAt: times[0] }), invite('late', 'claimable', { createdAt: times[1] })]));
    const lines = times.map((at) => WORDS[locale].invited.replace('{date}', when(at, locale)));
    expect(lines[0]).not.toBe(lines[1]);
    for (const [i, id] of ['early', 'late'].entries()) {
      expect(screen.getByTestId(`invite-${id}`).textContent).toContain(lines[i]);
      expect(screen.getByTestId(`invite-send-${id}`).getAttribute('aria-label')).toContain(lines[i]);
    }
  });

  it('says so when there are none', async () => {
    await mount(locale, invitesApi([]));
    expect(screen.getByText(t('pay.invites.empty.title', locale))).toBeTruthy();
  });

  it('says it is not available when the feature is off', async () => {
    await mount(locale, { ...invitesApi([]), list: async () => Promise.reject(Object.assign(new Error('off'), { code: 'FEATURE_OFF', status: 404 })) });
    expect(screen.getByTestId('invites-off').textContent).toContain(t('pay.invites.unavailable', locale));
    expect(screen.queryByText(t('pay.invites.empty.title', locale))).toBeNull();
  });

  it('says a list that could not be read, and not that there are none', async () => {
    await mount(locale, { ...invitesApi([]), list: async () => Promise.reject(new Error('offline')) });
    expect(screen.getByTestId('invites-error').textContent).toContain(t('common.error.generic', locale));
    expect(screen.queryByText(t('pay.invites.empty.title', locale))).toBeNull();
  });

  it('shows a name with markup as written', async () => {
    const name = '<img src=x onerror=alert(1)> E.';
    const { view } = await mount(locale, invitesApi(ALL, name, false));
    await act(async () => void fireEvent.click(screen.getByTestId('invite-send-b')));
    expect(screen.getByTestId('invites-error').textContent).toContain(name);
    expect(view.container.querySelector('img[src="x"]')).toBeNull();
  });

  it('has its copy', () => {
    for (const key of Object.keys(COPY.en).filter((k) => k.startsWith('pay.invites.'))) expect(COPY.he[key as keyof typeof COPY.he]).toBeTruthy();
  });
});

describe.each(LOCALES)('pay home and the row to the invites (%s)', (locale) => {
  async function home(invited?: () => Promise<boolean>) {
    const router = memoryRouter('/pay');
    const model = createPayModel({ pay: payApi, router, newKey: () => 'k', now: () => new Date(), me: ME, locale });
    render(
      <RouterProvider value={router}>
        <LocaleProvider value={locale}>
          <PayHomeView model={model} me={ME} {...(invited ? { invited } : {})} />
        </LocaleProvider>
      </RouterProvider>,
    );
    await act(async () => undefined);
    return router;
  }

  it('shows the row with an answer that has items, and it leads to the list', async () => {
    const router = await home(async () => true);
    expect(screen.getByTestId('pay-invites').textContent).toContain(t('pay.invites.title', locale));
    fireEvent.click(screen.getByTestId('pay-invites'));
    expect(router.current()).toBe('/pay/invites');
  });

  it('has no row without one', async () => {
    await home(async () => false);
    expect(screen.getByTestId('pay-inbox')).toBeTruthy();
    expect(screen.queryByTestId('pay-invites')).toBeNull();
    cleanup();
    await home();
    expect(screen.queryByTestId('pay-invites')).toBeNull();
  });
});

describe('leaving the invites screen (T-1757)', () => {
  it('a claim answered after the screen is gone opens nothing', async () => {
    let answer = (): void => undefined;
    const api = invitesApi(ALL);
    const claimed = await api.claim('b');
    const { router, view } = await mount('en', { ...api, claim: () => new Promise((resolve) => (answer = () => resolve(claimed))) });
    await act(async () => void fireEvent.click(screen.getByTestId('invite-send-b')));
    view.unmount();
    await act(async () => answer());
    expect(router.history).toEqual(['/pay/invites']);
  });

  it('nor does the next step, when the screen goes while it is being chosen', async () => {
    let answer = (): void => undefined;
    const { router, view } = await mount('en', invitesApi(ALL), () => new Promise((resolve) => (answer = () => resolve({ features: {} }))));
    await act(async () => void fireEvent.click(screen.getByTestId('invite-send-b')));
    view.unmount();
    await act(async () => answer());
    expect(router.history).toEqual(['/pay/invites']);
  });
});

describe('the screens in the app (T-1757)', () => {
  const session = memorySession('device-1');
  async function app(invites: RecipientInvitesApi, page: 'home' | 'invites') {
    const router = memoryRouter(page === 'home' ? '/pay' : '/pay/invites');
    const api = { pay: payApi, perDiem: {}, club: { getCapabilities: async () => ({ features: {} }) }, recipientInvites: invites } as unknown as Api;
    const sends = createPerDiemSends({ api: {} as never, openSends: createOpenSends({ getItem: () => null, setItem: () => undefined }), session, locks: 'one_screen' });
    render(
      <ApiProvider value={api}>
        <SessionProvider value={session}>
          <DeviceProvider value={{} as Device}>
            <PerDiemSendsProvider value={sends}>
              <RouterProvider value={router}>{page === 'home' ? <PayHomeScreen /> : <InvitesScreen />}</RouterProvider>
            </PerDiemSendsProvider>
          </DeviceProvider>
        </SessionProvider>
      </ApiProvider>,
    );
    await act(async () => undefined);
    return router;
  }

  it('pay home asks the list for its row', async () => {
    await app(invitesApi(ALL), 'home');
    expect(screen.getByTestId('pay-invites')).toBeTruthy();
    cleanup();
    await app(invitesApi([]), 'home');
    expect(screen.queryByTestId('pay-invites')).toBeNull();
  });

  it('Send now claims the invite and opens the amount step', async () => {
    const invites = invitesApi(ALL);
    const router = await app(invites, 'invites');
    await act(async () => void fireEvent.click(screen.getByTestId('invite-send-b')));
    expect(invites.claim).toHaveBeenCalledExactlyOnceWith('b');
    expect(router.current()).toMatch(new RegExp(`^/pay/amount\\?to=${BOB}&amount=120\\.00&currency=USD`));
  });
});
