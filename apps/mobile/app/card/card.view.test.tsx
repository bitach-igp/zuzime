// @vitest-environment jsdom
// T-1771 TST-CRD-004: card home rows open their screens for the card shown, and each screen selects that card.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ReactNative from 'react-native';
import type { ComponentType } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ApiError, type ApiProblem } from '@zuz/sdk';
import { ApiProvider, type Api, type Card, type CardsApi } from '../../src/api.ts';
import { DeviceProvider, fakeDevice } from '../../src/device.ts';
import { LocaleProvider, t, type CopyKey, type Locale } from '../../src/i18n.ts';
import { memoryRouter, ParamsProvider, RouterProvider } from '../../src/navigation.ts';
import { FlowEndContext, type FlowEnd } from '../../src/flow-end.ts';
import { createStore } from '../../src/model.ts';
import { ThemeOverrideProvider } from '../../src/theme.ts';
import { contrastRatio, mobileTheme, WCAG_AA_TEXT } from '@zuz/tokens';
import { memorySession, SessionProvider } from '../../src/session.ts';
import { unansweredAsks } from '../../src/unanswered-asks.ts';
import ActivateCardScreen from './activate.tsx';
import CardControlsScreen from './controls.tsx';
import CardHomeScreen, { CardHomeView } from './index.tsx';
import LostCardScreen, { LostCardView } from './lost.tsx';
import PhysicalCardScreen, { PhysicalCardView } from './physical.tsx';
import { createCardModel, EMPTY_ADDRESS, forgetUnsettledOrder } from './card.model.ts';

beforeEach(() => {
  forgetUnsettledOrder();
  unansweredAsks.clear();
});
afterEach(() => {
  cleanup();
  phone.os = 'web';
  phone.listeners.length = 0;
  phone.states.length = 0;
});

// The phone's own back, which react-native-web does not have. The platform is the web's until a test says otherwise.
const phone = vi.hoisted(() => ({ os: 'web', listeners: [] as (() => boolean | null | undefined)[], states: [] as ((state: string) => void)[] }));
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
    AppState: {
      currentState: 'active',
      addEventListener: (_: string, l: (state: string) => void) => {
        phone.states.push(l);
        return { remove: () => void phone.states.splice(phone.states.indexOf(l), 1) };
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

const controls: Card['controls'] = { blockedMccs: [], atm: false, online: true, agentPurchases: { mode: 'off' } };
const virtual: Card = { id: 'card-virtual', type: 'virtual', status: 'active', last4: '1111', controls, lockedByFunder: [], tokens: [] };
const physical: Card = { id: 'card-physical', type: 'physical', status: 'inactive', last4: '2222', controls, lockedByFunder: [], tokens: [] };

const ME = '11111111-1111-7111-8111-111111111111';
const session = memorySession('install-7f3a');
session.signIn({ accessToken: `h.${btoa(JSON.stringify({ sub: ME }))}.s`, refreshToken: 'rt', accessExpiresAt: '2026-11-01T09:10:00Z' });

function mount(Screen: ComponentType, params: Record<string, string> = {}, listCards: CardsApi['listCards'] = async () => ({ items: [virtual, physical] }), { flag = true, virtualFlag = false, orderPhysical, replaceVirtual, locale = 'en', at = '/card', activate: activating, setStatus: setting }: { flag?: boolean; virtualFlag?: boolean; replaceVirtual?: CardsApi['replaceVirtual']; locale?: Locale; orderPhysical?: CardsApi['orderPhysical']; at?: string; activate?: CardsApi['activate']; setStatus?: CardsApi['setStatus'] } = {}) {
  const router = memoryRouter(at);
  const activated: string[] = [];
  const activate = async (id: string) => {
    activated.push(id);
    return id === physical.id ? physical : virtual;
  };
  const statuses: string[] = [];
  const setStatus = async (id: string, status: Card['status']) => {
    statuses.push(`${id}:${status}`);
    return { ...(id === physical.id ? physical : virtual), status };
  };
  const cards = { listCards, activate: activating ?? activate, setStatus: setting ?? setStatus, orderPhysical, replaceVirtual } as unknown as CardsApi;
  const club = { getCapabilities: async () => ({ features: { 'card.physical': flag, 'card.virtual': virtualFlag } }) };
  const end = createStore<FlowEnd | undefined>(undefined);
  const view = render(
    <LocaleProvider value={locale}>
      <ApiProvider value={{ cards, club } as unknown as Api}>
        <DeviceProvider value={fakeDevice()}>
          <SessionProvider value={session}>
            <RouterProvider value={router}>
              <FlowEndContext.Provider value={end}>
                <ParamsProvider value={params}>
                  <Screen />
                </ParamsProvider>
              </FlowEndContext.Provider>
            </RouterProvider>
          </SessionProvider>
        </DeviceProvider>
      </ApiProvider>
    </LocaleProvider>,
  );
  return { router, view, activated, statuses, end };
}
const settle = () => act(async () => undefined);
/** The app leaves the front and comes back to it. */
const toFront = () =>
  act(async () => {
    for (const l of [...phone.states]) {
      l('background');
      l('active');
    }
  });
const press = (name: string | RegExp) => act(async () => void fireEvent.click(screen.getByRole('button', { name })));
const shown = () => document.body.textContent ?? '';

/** Opened screens act on `id`; activate prints no card's digits, so it shows its card by the call it sends. */
async function expectCard(path: string, id: string, activated: string[]) {
  // The physical card is not activated yet (T-2138): it goes by its name, and its digits are on no screen.
  const name = t('card.yourNew', 'en');
  const [own, other] = id === physical.id ? [name, virtual.last4] : [virtual.last4, name];
  expect(document.body.innerHTML).not.toContain(physical.last4);
  if (path !== '/card/activate') {
    expect(shown()).toContain(own);
    expect(shown()).not.toContain(other);
    return;
  }
  // The whole markup: text, field values, placeholders, labels and hints.
  expect(document.body.innerHTML).not.toContain(virtual.last4);
  await act(async () => void fireEvent.change(screen.getByTestId('activate-last4'), { target: { value: '0000' } }));
  await act(async () => void fireEvent.click(screen.getByTestId('activate-submit')));
  expect(activated).toEqual([id]);
}

const ROWS = [
  { label: 'card.activate.title', path: '/card/activate', Target: ActivateCardScreen },
  { label: 'card.controls', path: '/card/controls', Target: CardControlsScreen },
  { label: 'card.lost', path: '/card/lost', Target: LostCardScreen },
] as const;

describe('card home rows (T-1771)', () => {
  it.each(ROWS)('the $path row opens its screen for the card shown', async ({ label, path, Target }) => {
    const home = mount(CardHomeScreen);
    await settle();
    await press(new RegExp(`^${t('card.type.physical', 'en')}\\.`));
    await press(t(label, 'en'));
    expect(home.router.current()).toBe(`${path}?card=${physical.id}`);
    const card = new URLSearchParams(home.router.current().split('?')[1]).get('card')!;
    home.view.unmount();

    const opened = mount(Target, { card });
    await settle();
    expect(shown()).not.toContain(physical.id);
    await expectCard(path, physical.id, opened.activated);
  });

  it.each(ROWS)('the $path row is announced by its label and carries no route hint', async ({ label, path }) => {
    mount(CardHomeScreen);
    await settle();
    await press(new RegExp(`^${t('card.type.physical', 'en')}\\.`));
    const row = screen.getByRole('button', { name: t(label, 'en') });
    expect(row.outerHTML).not.toContain(path);
  });

  it.each(ROWS)('$path with no id, an unknown id or a badly formed id shows the default card, activation the card that waits', async ({ path, Target }) => {
    for (const params of [{}, { card: 'card-unknown' }, { card: '../?x=%' }] as Record<string, string>[]) {
      const opened = mount(Target, params);
      await settle();
      if (params['card']) expect(shown()).not.toContain(params['card']);
      await expectCard(path, path === '/card/activate' ? physical.id : virtual.id, opened.activated);
      cleanup();
    }
  });

  it('a card id in the route leaves a failed load showing its error', async () => {
    mount(LostCardScreen, { card: physical.id }, async () => {
      throw new Error('down');
    });
    await settle();
    expect(shown()).toContain(t('common.error.generic', 'en'));
  });

  it('after closing a virtual card the lost screen keeps showing it and offers nothing for the other card', async () => {
    const { statuses, router } = mount(LostCardScreen, { card: virtual.id });
    await settle();
    await act(async () => void fireEvent.click(screen.getByTestId('lost-lost')));
    expect(statuses).toEqual([`${virtual.id}:closed`]);
    expect(shown()).toContain(t('card.lost.done', 'en'));
    expect(shown()).toContain(virtual.last4);
    expect(document.body.innerHTML).not.toContain(physical.last4);
    for (const reason of ['lost', 'stolen', 'damaged']) expect(screen.queryByTestId(`lost-${reason}`)).toBeNull();
    expect(screen.queryByTestId('lost-freeze')).toBeNull();
    // Only the way out is left (T-1958).
    expect(screen.queryAllByRole('button')).toEqual([screen.getByTestId('flow-done')]);
    expect(router.current()).toBe('/card');
  });

  it('after closing a physical card the member goes on to the replacement order', async () => {
    const { router } = mount(LostCardScreen, { card: physical.id });
    await settle();
    await act(async () => void fireEvent.click(screen.getByTestId('lost-stolen')));
    expect(router.current()).toBe('/card/physical');
    expect(shown()).toContain(physical.last4);
    expect(screen.queryByTestId('lost-stolen')).toBeNull();
  });

  it.each(ROWS)('$path shows and offers nothing for another card while the list is on its way, then the chosen card', async ({ path, Target }) => {
    let arrive!: (v: { items: Card[] }) => void;
    const opened = mount(Target, { card: physical.id }, () => new Promise((resolve) => (arrive = resolve)));
    await settle();
    expect(document.body.innerHTML).not.toContain(virtual.last4);
    expect(document.body.innerHTML).not.toContain(physical.last4);
    for (const button of screen.queryAllByRole('button')) await act(async () => void fireEvent.click(button));
    expect(opened.statuses).toEqual([]);
    expect(opened.activated).toEqual([]);
    await act(async () => arrive({ items: [virtual, physical] }));
    await expectCard(path, physical.id, opened.activated);
  });
});

describe('first physical card (T-1772, TST-CRD-009)', () => {
  const virtualOnly: CardsApi['listCards'] = async () => ({ items: [virtual] });
  const row = () => screen.queryByRole('button', { name: t('card.physical.title', 'en') });
  const fields = () => screen.queryAllByRole('textbox');
  const type = (field: string, value: string) => act(async () => void fireEvent.change(screen.getByTestId(`physical-${field}`), { target: { value } }));
  const fill = async () => {
    await type('name', 'Noa');
    await type('line1', 'Herzl 12');
    await type('city', 'Jerusalem');
    await type('postalCode', '9100000');
  };
  const order = () => act(async () => void fireEvent.click(screen.getByTestId('physical-order')));
  const back = () => press(t('common.back', 'en'));

  it('the card home row opens the order screen', async () => {
    const { router } = mount(CardHomeScreen, {}, virtualOnly);
    await settle();
    await press(t('card.physical.title', 'en'));
    expect(router.current()).toBe('/card/physical');
  });

  it.each([
    ['the flag off', virtualOnly, false],
    ['a physical card held', undefined, true],
    ['an unread card list', async () => Promise.reject(new Error('down')), true],
  ] as [string, CardsApi['listCards'] | undefined, boolean][])('card home has no order row with %s', async (_name, list, flag) => {
    mount(CardHomeScreen, {}, list, { flag });
    await settle();
    expect(row()).toBeNull();
  });

  it('with the flag off the order screen says it is not available, with a way back and no form', async () => {
    const { router } = mount(PhysicalCardScreen, {}, virtualOnly, { flag: false, at: '/card/physical' });
    await settle();
    expect(shown()).toContain(t('card.physical.unavailable', 'en'));
    expect(fields()).toEqual([]);
    expect(screen.queryByTestId('physical-order')).toBeNull();
    await back();
    expect(router.current()).toBe('/card');
  });

  it('with a physical card already held the order screen says so, with a way back and no form', async () => {
    const { router } = mount(PhysicalCardScreen, {}, undefined, { at: '/card/physical' });
    await settle();
    expect(shown()).toContain(t('card.physical.exists', 'en'));
    expect(fields()).toEqual([]);
    expect(screen.queryByTestId('physical-order')).toBeNull();
    await back();
    expect(router.current()).toBe('/card');
  });

  it('an unread card list gives the error and a way back, with no claim about cards and no form', async () => {
    const { router } = mount(PhysicalCardScreen, {}, async () => Promise.reject(new Error('down')), { at: '/card/physical' });
    await settle();
    expect(shown()).toContain(t('common.error.generic', 'en'));
    expect(shown()).not.toContain(t('card.physical.exists', 'en'));
    expect(shown()).not.toContain(t('card.physical.unavailable', 'en'));
    expect(fields()).toEqual([]);
    await back();
    expect(router.current()).toBe('/card');
  });

  it('after an order the screen says the card is on its way, with no form', async () => {
    const { router } = mount(PhysicalCardScreen, {}, virtualOnly, { orderPhysical: async () => physical });
    await settle();
    await fill();
    await order();
    expect(shown()).toContain(t('card.physical.ordered', 'en'));
    expect(shown()).not.toContain(t('card.physical.exists', 'en'));
    expect(fields()).toEqual([]);
    expect(router.current()).toBe('/card');
  });

  it('the address fields ask the keyboard to learn and fill nothing', async () => {
    mount(PhysicalCardScreen, {}, virtualOnly);
    await settle();
    for (const field of fields()) {
      expect(field.getAttribute('autocomplete')).toBe('off');
      expect(field.getAttribute('autocorrect')).toBe('off');
    }
    expect(fields().length).toBeGreaterThan(3);
  });

  it('an unconfirmed order says so and holds the fields as they were sent', async () => {
    mount(PhysicalCardScreen, {}, virtualOnly, { orderPhysical: async () => Promise.reject(new TypeError('Network request failed')) });
    await settle();
    await fill();
    await order();
    expect(shown()).toContain(t('card.physical.unconfirmed', 'en'));
    for (const field of fields()) expect(field.hasAttribute('readonly')).toBe(true);
  });

  it('closing the screen empties the address', async () => {
    const model = createCardModel({ cards: { listCards: virtualOnly } as unknown as CardsApi, router: memoryRouter('/card'), me: ME, newKey: () => 'key-00000001', deviceId: () => 'd', capabilities: async () => ({ features: { 'card.physical': true } }) });
    const view = render(
      <LocaleProvider value="en">
        <RouterProvider value={memoryRouter('/card/physical')}>
          <PhysicalCardView model={model} />
        </RouterProvider>
      </LocaleProvider>,
    );
    await settle();
    await fill();
    expect(model.store.get().address.line1).toBe('Herzl 12');
    view.unmount();
    expect(model.store.get().address).toEqual(EMPTY_ADDRESS);
  });

  const lose = async () => Promise.reject(new TypeError('Network request failed'));
  const country = () => screen.getByRole('switch', { name: t('card.physical.country.US', 'en') });

  it('the country choice is locked, and read as disabled, while the fields are', async () => {
    mount(PhysicalCardScreen, {}, virtualOnly, { orderPhysical: lose });
    await settle();
    expect(country().getAttribute('aria-disabled')).toBeNull();
    await fill();
    await order();
    expect(country().getAttribute('aria-disabled')).toBe('true');
    await act(async () => void fireEvent.click(country()));
    expect(screen.queryByTestId('physical-region')).toBeNull();
  });

  it('a member back after an unconfirmed order is told the card may go to the address given then', async () => {
    const first = mount(PhysicalCardScreen, {}, virtualOnly, { orderPhysical: lose });
    await settle();
    expect(shown()).not.toContain(t('card.physical.earlier', 'en'));
    await fill();
    await order();
    first.view.unmount();
    mount(PhysicalCardScreen, {}, virtualOnly, { orderPhysical: async () => physical });
    await settle();
    expect(shown()).toContain(t('card.physical.earlier', 'en'));
    for (const field of fields()) expect((field as HTMLInputElement).value).toBe('');
    await fill();
    await order();
    expect(shown()).toContain(t('card.physical.ordered', 'en'));
    expect(shown()).toContain(t('card.physical.earlier', 'en'));
  });

  it('a consent refusal offers the documents and a way to return here', async () => {
    const { router } = mount(PhysicalCardScreen, {}, virtualOnly, { at: '/card/physical', orderPhysical: async () => Promise.reject(Object.assign(new Error('consent'), { code: 'CONSENT_REQUIRED', status: 422 })) });
    await settle();
    await fill();
    await order();
    expect(shown()).toContain(t('payout.error.consent', 'en'));
    await press(t('payout.consent.review', 'en'));
    expect(router.current()).toBe('/(auth)/consent?returnTo=%2Fcard%2Fphysical');
  });

  it('card home with an active virtual card shows the ordered card as on its way', async () => {
    mount(CardHomeScreen);
    await settle();
    expect(shown()).toContain(t('card.physical.ordered', 'en'));
    expect(row()).toBeNull();
  });

  it('after a conflict with cards that cannot be read the screen offers to try again', async () => {
    let fail = false;
    const list: CardsApi['listCards'] = async () => (fail ? Promise.reject(new Error('down')) : { items: [virtual] });
    mount(PhysicalCardScreen, {}, list, {
      orderPhysical: async () => {
        fail = true;
        throw Object.assign(new Error('conflict'), { code: 'IDEMPOTENCY_CONFLICT', status: 409 });
      },
    });
    await settle();
    await fill();
    await order();
    expect(shown()).toContain(t('card.physical.unread', 'en'));
    expect(shown()).not.toContain(t('card.physical.settling', 'en'));
    fail = false;
    await press(t('common.retry', 'en'));
    expect(shown()).toContain(t('card.physical.settling', 'en'));
    expect(screen.queryByRole('button', { name: t('common.retry', 'en') })).toBeNull();
  });
});

describe('the ends of the card flows (T-1958)', () => {
  const virtualOnly: CardsApi['listCards'] = async () => ({ items: [virtual] });
  const closedToo: CardsApi['listCards'] = async () => ({ items: [{ ...virtual, status: 'closed' }, physical] });
  const activatedToo: CardsApi['listCards'] = async () => ({ items: [virtual, { ...physical, status: 'active' }] });
  const tap = (id: string) => act(async () => void fireEvent.click(screen.getByTestId(id)));
  const type = (id: string, value: string) => act(async () => void fireEvent.change(screen.getByTestId(id), { target: { value } }));

  /** Opens a screen with the card screen behind it. */
  function open(Screen: ComponentType, path: string, params: Record<string, string> = {}, list?: CardsApi['listCards'], opts: Parameters<typeof mount>[3] = {}) {
    const it = mount(Screen, params, list, opts);
    it.router.push(path);
    return it;
  }
  const activate = async () => {
    const it = open(ActivateCardScreen, '/card/activate', { card: physical.id });
    await settle();
    await type('activate-last4', '2222');
    await tap('activate-submit');
    return it;
  };
  const lose = async () => {
    const it = open(LostCardScreen, '/card/lost', { card: virtual.id });
    await settle();
    await tap('lost-lost');
    return it;
  };
  const order = async () => {
    const it = open(PhysicalCardScreen, '/card/physical', {}, virtualOnly, { orderPhysical: async () => physical });
    await settle();
    for (const [f, v] of [['name', 'Noa'], ['line1', 'Herzl 12'], ['city', 'Jerusalem'], ['postalCode', '9100000']] as const) await type(`physical-${f}`, v);
    await tap('physical-order');
    return it;
  };

  it.each([
    ['an activated card', activate, 'flow-done'],
    ['a card reported lost', lose, 'flow-done'],
    ['an ordered physical card', order, 'physical-back'],
  ] as const)('%s: the button, the context and the phone back go to the card screen with nothing behind', async (_name, reach, button) => {
    const by = await reach();
    expect(by.end.get()).toEqual({ href: '/card', blocked: false });
    await tap(button);
    expect(by.router.history).toEqual(['/card']);
    cleanup();
    phone.os = 'android';
    const back = await reach();
    expect(await pressPhoneBack()).toBe(true);
    expect(back.router.history).toEqual(['/card']);
  });

  it('after an activation the field and its button are gone, and coming back activates nothing', async () => {
    const it = await activate();
    expect(screen.queryByTestId('activate-last4')).toBeNull();
    expect(screen.queryByTestId('activate-submit')).toBeNull();
    expect(screen.getByTestId('activate-done')).toBeTruthy();
    expect(shown()).not.toContain(t('card.activate.body', 'en'));
    expect(it.activated).toEqual([physical.id]);
    cleanup();
    const again = open(ActivateCardScreen, '/card/activate', { card: physical.id }, activatedToo);
    await settle();
    expect(screen.queryByTestId('activate-last4')).toBeNull();
    expect(screen.queryByTestId('activate-submit')).toBeNull();
    expect(screen.getByTestId('flow-done')).toBeTruthy();
    expect(again.activated).toEqual([]);
  });

  it('a wrong number stays with ordinary back', async () => {
    phone.os = 'android';
    const asked: string[] = [];
    const it = open(ActivateCardScreen, '/card/activate', { card: physical.id }, undefined, {
      activate: async (_id, last4) => {
        asked.push(last4);
        throw Object.assign(new Error('wrong'), { code: 'VALIDATION_FAILED', status: 422 });
      },
    });
    await settle();
    await type('activate-last4', '9999');
    await tap('activate-submit');
    expect(asked).toEqual(['9999']);
    expect(shown()).toContain(t('card.activate.wrong', 'en'));
    expect(screen.getByTestId('activate-last4')).toBeTruthy();
    expect(it.end.get()).toBeUndefined();
    expect(await pressPhoneBack()).toBe(false);
  });

  it('a card still loading stays with ordinary back', async () => {
    phone.os = 'android';
    const loading = open(ActivateCardScreen, '/card/activate', {}, () => new Promise(() => undefined));
    await settle();
    expect(loading.end.get()).toBeUndefined();
    expect(await pressPhoneBack()).toBe(false);
  });

  it('coming back to the report of a closed card reports nothing and offers only Done', async () => {
    const it = open(LostCardScreen, '/card/lost', { card: virtual.id }, closedToo);
    await settle();
    for (const reason of ['lost', 'stolen', 'damaged']) expect(screen.queryByTestId(`lost-${reason}`)).toBeNull();
    expect(screen.getByTestId('flow-done')).toBeTruthy();
    expect(it.statuses).toEqual([]);
  });

  it.each([
    ['fails', { status: 500 }, 'common.error.generic'],
    ['asks for the passkey', { code: 'STEP_UP_REQUIRED', status: 401 }, 'card.stepUp'],
  ] as const)('a report that %s stays, says so, with ordinary back', async (_name, refusal, said) => {
    phone.os = 'android';
    let reports = 0;
    const it = open(LostCardScreen, '/card/lost', { card: virtual.id }, undefined, {
      setStatus: async () => {
        reports += 1;
        throw Object.assign(new Error('no'), refusal);
      },
    });
    await settle();
    await tap('lost-lost');
    expect(reports).toBe(1);
    expect(shown()).toContain(t(said, 'en'));
    expect(screen.queryByTestId('flow-done')).toBeNull();
    expect(it.end.get()).toBeUndefined();
    expect(await pressPhoneBack()).toBe(false);
  });

  it('a report screen whose cards cannot be read stays with ordinary back', async () => {
    phone.os = 'android';
    const it = open(LostCardScreen, '/card/lost', {}, async () => Promise.reject(new Error('down')));
    await settle();
    expect(it.end.get()).toBeUndefined();
    expect(await pressPhoneBack()).toBe(false);
  });

  it('a report answered after the member left does not move them', async () => {
    let answer!: (c: Card) => void;
    const router = memoryRouter('/card');
    router.push('/card/lost');
    const model = createCardModel({ cards: { listCards: async () => ({ items: [{ ...physical, status: 'active' }] }), setStatus: () => new Promise<Card>((r) => (answer = r)) } as unknown as CardsApi, router, me: ME, newKey: () => 'key-00000001', deviceId: () => 'd', capabilities: async () => ({ features: { 'card.physical': true } }) });
    const view = render(
      <LocaleProvider value="en">
        <RouterProvider value={router}>
          <LostCardView model={model} />
        </RouterProvider>
      </LocaleProvider>,
    );
    await settle();
    await tap('lost-lost');
    router.back();
    view.unmount();
    await act(async () => answer({ ...physical, status: 'closed' }));
    expect(router.history).toEqual(['/card']);
  });

  it('an order screen that is not at its end keeps its own Back and ordinary phone back', async () => {
    phone.os = 'android';
    const it = open(PhysicalCardScreen, '/card/physical', {}, virtualOnly, { flag: false });
    await settle();
    expect(it.end.get()).toBeUndefined();
    expect(await pressPhoneBack()).toBe(false);
    await tap('physical-back');
    // T-1972: Back goes to the card screen behind, not to a second one.
    expect(it.router.history).toEqual(['/card']);
  });
});

describe('a report and the way back while it is out (T-1958)', () => {
  /** A card service that holds the report until the test answers it, and lists what it then holds. */
  function service(card: Card, others: Card[] = []) {
    let held: Card[] = [{ ...card, status: 'active' }, ...others];
    let answer!: (ok: boolean, landed: boolean) => void;
    const listCards: CardsApi['listCards'] = async () => ({ items: held });
    const setStatus: CardsApi['setStatus'] = (id, status) =>
      new Promise((resolve, reject) => {
        answer = (ok, landed) => {
          if (landed) held = held.map((c) => (c.id === id ? { ...c, status } : c));
          if (!ok) return reject(Object.assign(new Error('down'), { status: 500 }));
          resolve({ ...card, status });
        };
      });
    return { listCards, setStatus, answer: (ok: boolean, landed = ok) => act(async () => answer(ok, landed)) };
  }
  async function reported(card: Card, others: Card[] = []) {
    const api = service(card, others);
    const lost = mount(LostCardScreen, { card: card.id }, api.listCards, { setStatus: api.setStatus });
    lost.router.push('/card/lost');
    await settle();
    await act(async () => void fireEvent.click(screen.getByTestId('lost-lost')));
    return { api, lost };
  }
  const cardScreen = async (api: ReturnType<typeof service>) => {
    const home = mount(CardHomeScreen, {}, api.listCards, { setStatus: api.setStatus });
    await settle();
    return home;
  };
  const said = (key: 'card.lost.done' | 'card.lost.unconfirmed') => shown().includes(t(key, 'en'));

  it('back does nothing while the report is out, and works again after the time limit', async () => {
    vi.useFakeTimers();
    try {
      phone.os = 'android';
      const { lost } = await reported(virtual);
      expect(lost.end.get()).toEqual({ href: '/card', blocked: true });
      expect(await pressPhoneBack()).toBe(true);
      expect(lost.router.history).toEqual(['/card', '/card/lost']);
      await act(async () => void vi.advanceTimersByTime(30_000));
      expect(lost.end.get()).toEqual({ href: '/card', blocked: false });
      await pressPhoneBack();
      expect(lost.router.history).toEqual(['/card']);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([true, false])('answered before the member leaves (ok: %s), it is said there and not again on the card screen', async (ok) => {
    const { api, lost } = await reported(virtual);
    await api.answer(ok);
    expect(shown()).toContain(t(ok ? 'card.lost.done' : 'common.error.generic', 'en'));
    lost.view.unmount();
    await cardScreen(api);
    expect(said('card.lost.done')).toBe(false);
    expect(said('card.lost.unconfirmed')).toBe(false);
  });

  const orders = [
    ['before the card screen opens', true],
    ['after the card screen has opened', false],
  ] as const;

  it.each(orders)('a failed report answered %s is said on the card screen, once', async (_name, first) => {
    const { api, lost } = await reported(virtual);
    lost.view.unmount();
    if (first) await api.answer(false);
    const home = await cardScreen(api);
    if (!first) {
      expect(said('card.lost.unconfirmed')).toBe(false);
      await api.answer(false);
    }
    expect(said('card.lost.unconfirmed')).toBe(true);
    expect(said('card.lost.done')).toBe(false);
    home.view.unmount();
    await cardScreen(api);
    expect(said('card.lost.unconfirmed')).toBe(false);
  });

  it.each(orders)('a virtual card closed, answered %s, shows as closed and says so', async (_name, first) => {
    const { api, lost } = await reported(virtual);
    lost.view.unmount();
    if (first) await api.answer(true);
    await cardScreen(api);
    if (!first) await api.answer(true);
    expect(said('card.lost.done')).toBe(true);
    expect(shown()).toContain(t('card.onlyClosed.title', 'en'));
    expect(screen.queryByRole('button', { name: t('card.lost.replace', 'en') })).toBeNull();
  });

  it.each(orders)('a physical card closed, answered %s, says so and offers the replacement', async (_name, first) => {
    for (const others of [[], [virtual]]) {
      const { api, lost } = await reported(physical, others);
      lost.view.unmount();
      if (first) await api.answer(true);
      const home = await cardScreen(api);
      if (!first) await api.answer(true);
      expect(said('card.lost.done')).toBe(true);
      await press(t('card.lost.replace', 'en'));
      expect(home.router.current()).toBe('/card/physical');
      cleanup();
      forgetUnsettledOrder();
    }
  });

  it('a report whose answer was lost after the card closed is said as closed', async () => {
    const { api, lost } = await reported(virtual);
    lost.view.unmount();
    await api.answer(false, true);
    await cardScreen(api);
    expect(said('card.lost.done')).toBe(true);
    expect(said('card.lost.unconfirmed')).toBe(false);
  });

  it('a slower, older read never covers the one made after the answer', async () => {
    const { api, lost } = await reported(virtual);
    lost.view.unmount();
    let stale!: () => void;
    let reads = 0;
    mount(CardHomeScreen, {}, async () => {
      if (++reads > 1) return api.listCards();
      return new Promise((resolve) => (stale = () => resolve({ items: [virtual] })));
    });
    await settle();
    await api.answer(true);
    await act(async () => stale());
    expect(shown()).toContain(t('card.onlyClosed.title', 'en'));
  });

  it('a sign-out drops what the report answered, before or after', async () => {
    for (const first of [true, false]) {
      const { api, lost } = await reported(virtual);
      lost.view.unmount();
      if (first) await api.answer(false);
      forgetUnsettledOrder();
      if (!first) await api.answer(false);
      await cardScreen(api);
      expect(said('card.lost.unconfirmed')).toBe(false);
      cleanup();
    }
  });
});

describe('card controls with no card to show (T-1964)', () => {
  const toggles = () => screen.queryByTestId('control-atm');
  const back = () => act(async () => void fireEvent.click(screen.getByTestId('controls-back')));
  const skeleton = () => screen.queryByTestId('skeleton');

  it('while the cards are read: a skeleton and nothing else', async () => {
    mount(CardControlsScreen, {}, () => new Promise(() => undefined));
    await settle();
    expect(skeleton()).toBeTruthy();
    expect(screen.queryByTestId('controls-back')).toBeNull();
    expect(toggles()).toBeNull();
  });

  it('a failed read says so, with Try again, which reads once more, and a way to the card screen', async () => {
    let reads = 0;
    const { router } = mount(CardControlsScreen, {}, async () => {
      if (++reads === 1) throw new Error('down');
      return { items: [virtual] };
    });
    router.push('/card/controls');
    await settle();
    expect(shown()).toContain(t('common.error.generic', 'en'));
    expect(skeleton()).toBeNull();
    expect(screen.getByTestId('controls-back')).toBeTruthy();
    await press(t('common.retry', 'en'));
    expect(reads).toBe(2);
    expect(toggles()).toBeTruthy();
    expect(screen.queryByTestId('controls-back')).toBeNull();
  });

  it('the way out of a failed read leads to the card screen', async () => {
    const { router } = mount(CardControlsScreen, {}, async () => Promise.reject(new Error('down')), { at: '/card/controls' });
    await settle();
    await back();
    expect(router.current()).toBe('/card');
  });

  it.each([
    ['no card at all', [], 'card.none.title'],
    ['only closed cards', [{ ...virtual, status: 'closed' }], 'card.controls.closed.title'],
  ] as [string, Card[], CopyKey][])('%s: it says so, with a way to the card screen and no controls', async (_name, items, words) => {
    const { router } = mount(CardControlsScreen, {}, async () => ({ items }), { at: '/card/controls' });
    await settle();
    expect(shown()).toContain(t(words, 'en'));
    expect(skeleton()).toBeNull();
    expect(toggles()).toBeNull();
    await back();
    expect(router.current()).toBe('/card');
  });
});

describe('TST-CRD-001 get a new card (T-1778)', () => {
  const closedCard: Card = { ...virtual, status: 'closed' };
  const fresh: Card = { ...virtual, id: 'card-fresh', last4: '3333' };
  const button = () => screen.queryByTestId('card-new');
  const tap = (id: string) => act(async () => void fireEvent.click(screen.getByTestId(id)));
  const refusal = (status: number, code: ApiProblem['code']) => new ApiError(status, { type: 'about:blank', title: code, status, code });

  /** The member's cards on the server: a report closes one, and each new-card call takes the next answer. */
  function server(cards: Card[], ...answers: ((land: () => Card) => Promise<Card>)[]) {
    let held = cards;
    const keys: string[] = [];
    const land = () => {
      held = [fresh, ...held];
      return fresh;
    };
    return {
      keys,
      list: (async () => ({ items: held })) as CardsApi['listCards'],
      opts: {
        virtualFlag: true,
        setStatus: (async (id, status) => {
          held = held.map((c) => (c.id === id ? { ...c, status } : c));
          return held.find((c) => c.id === id)!;
        }) as CardsApi['setStatus'],
        replaceVirtual: ((key) => {
          keys.push(key);
          return (answers[keys.length - 1] ?? (async (l) => l()))(land);
        }) as CardsApi['replaceVirtual'],
      },
    };
  }

  it.each(['en', 'he'] as const)('card home with only a closed virtual card offers a new one, and shows it (%s)', async (locale) => {
    const it = server([closedCard]);
    mount(CardHomeScreen, {}, it.list, { ...it.opts, locale });
    await settle();
    expect(button()!.textContent).toBe(t('card.new.action', locale));
    expect(shown()).toContain(t('card.new.title', locale));
    expect(screen.queryByTestId('card-verify')).toBeNull();
    await tap('card-new');
    expect(it.keys).toHaveLength(1);
    expect(shown()).toContain(t('card.new.done', locale));
    expect(shown()).toContain(fresh.last4);
    expect(shown()).toContain(t('card.status.closed', locale));
    expect(button()).toBeNull();
  });

  it('card home with a live physical card offers it beside that card', async () => {
    const it = server([closedCard, { ...physical, status: 'active' }]);
    mount(CardHomeScreen, {}, it.list, it.opts);
    await settle();
    expect(screen.getByTestId('card-freeze')).toBeTruthy();
    await tap('card-new');
    expect(shown()).toContain(t('card.new.done', 'en'));
    expect(shown()).toContain(t('card.ending', 'en', { last4: fresh.last4! }));
  });

  it.each([['no card at all', [], true]] as [string, Card[], boolean][])('card home with %s shows the identity step', async (_name, cards, virtualFlag) => {
    const { router } = mount(CardHomeScreen, {}, async () => ({ items: cards }), { virtualFlag });
    await settle();
    expect(button()).toBeNull();
    expect(shown()).toContain(t('card.none.title', 'en'));
    await tap('card-verify');
    expect(router.current()).toBe('/kyc');
  });

  it('the button is off while the request runs, and card home shows no skeleton for it', async () => {
    const it = server([closedCard], () => new Promise(() => undefined));
    mount(CardHomeScreen, {}, it.list, it.opts);
    await settle();
    await tap('card-new');
    expect(button()!.getAttribute('aria-disabled')).toBe('true');
    expect(screen.queryByTestId('skeleton')).toBeNull();
    await tap('card-new');
    expect(it.keys).toHaveLength(1);
  });

  it.each(['en', 'he'] as const)('the lost screen offers it beside the closed notice, then shows the new card with nothing to report (%s)', async (locale) => {
    const it = server([virtual]);
    const lost = mount(LostCardScreen, { card: virtual.id }, it.list, { ...it.opts, locale });
    lost.router.push('/card/lost');
    await settle();
    expect(button()).toBeNull();
    await tap('lost-lost');
    expect(shown()).toContain(t('card.lost.done', locale));
    expect(button()!.textContent).toBe(t('card.new.action', locale));
    await tap('card-new');
    expect(shown()).toContain(t('card.new.done', locale));
    expect(shown()).toContain(fresh.last4);
    expect(shown()).not.toContain(t('card.lost.title', locale));
    expect(screen.queryAllByRole('button')).toEqual([screen.getByTestId('flow-done')]);
    await tap('flow-done');
    expect(lost.router.history).toEqual(['/card']);
  });

  it('a conflict on the lost screen shows the card that is there with nothing to report', async () => {
    const it = server([virtual], async (land) => {
      land();
      throw refusal(409, 'IDEMPOTENCY_CONFLICT');
    });
    mount(LostCardScreen, { card: virtual.id }, it.list, it.opts);
    await settle();
    await tap('lost-lost');
    await tap('card-new');
    expect(shown()).toContain(t('card.new.exists', 'en'));
    expect(shown()).toContain(fresh.last4);
    expect(screen.queryAllByRole('button')).toEqual([screen.getByTestId('flow-done')]);
  });

  it.each([
    ['a conflict with no new card in the list', async () => Promise.reject(refusal(409, 'IDEMPOTENCY_CONFLICT')), 'card.new.settling'],
    ['a card closed since', async () => ({ ...fresh, status: 'closed' as const }), 'card.physical.closed'],
  ] as [string, () => Promise<Card>, 'card.new.settling' | 'card.physical.closed'][])('the lost screen of a closed card stays on that card after %s, and never turns to the physical one', async (_name, answer, word) => {
    const it = server([{ ...physical, status: 'active' }, closedCard], answer);
    mount(LostCardScreen, { card: virtual.id }, it.list, it.opts);
    await settle();
    await tap('card-new');
    expect(shown()).toContain(t(word, 'en'));
    expect(shown()).toContain(t('card.ending', 'en', { last4: virtual.last4! }));
    expect(shown()).not.toContain(physical.last4);
    expect(screen.getAllByRole('button').map((b) => b.getAttribute('data-testid')).sort()).toEqual(['card-new', 'flow-done']);
  });

  it('a new card not confirmed keeps the closed notice, says so and leaves the button', async () => {
    const it = server([virtual], async () => Promise.reject(refusal(503, 'PROVIDER_UNAVAILABLE')));
    mount(LostCardScreen, { card: virtual.id }, it.list, it.opts);
    await settle();
    await tap('lost-lost');
    await tap('card-new');
    expect(shown()).toContain(t('card.lost.done', 'en'));
    expect(shown()).toContain(t('card.new.unconfirmed', 'en'));
    await tap('card-new');
    expect(it.keys).toEqual([it.keys[0], it.keys[0]]);
  });

  it.each([
    ['live', virtual],
    ['closed', closedCard],
  ])('a physical card reported lost offers no new virtual card there while one is %s', async (_name, other) => {
    const it = server([{ ...physical, status: 'active' }, other]);
    mount(LostCardScreen, { card: physical.id }, it.list, { ...it.opts, flag: false });
    await settle();
    await tap('lost-lost');
    expect(shown()).toContain(t('card.lost.done', 'en'));
    expect(button()).toBeNull();
  });

  it.each([
    ['card home', CardHomeScreen, closedCard],
    ['the lost screen', LostCardScreen, virtual],
  ] as [string, ComponentType, Card][])('on %s a consent refusal offers the documents and the way back to the card screen', async (_name, Screen, card) => {
    const it = server([card], async () => Promise.reject(refusal(422, 'CONSENT_REQUIRED')));
    const { router } = mount(Screen, { card: card.id }, it.list, it.opts);
    await settle();
    if (Screen === LostCardScreen) await tap('lost-lost');
    expect(screen.queryByTestId('card-consent')).toBeNull();
    await tap('card-new');
    expect(shown()).toContain(t('payout.error.consent', 'en'));
    await tap('card-consent');
    expect(router.current()).toBe('/(auth)/consent?returnTo=%2Fcard');
  });

  it('a cancelled passkey on card home says what to do and leaves the button', async () => {
    const it = server([closedCard], async () => Promise.reject(refusal(401, 'STEP_UP_REQUIRED')));
    mount(CardHomeScreen, {}, it.list, it.opts);
    await settle();
    await tap('card-new');
    expect(shown()).toContain(t('card.stepUp', 'en'));
    expect(button()!.getAttribute('aria-disabled')).not.toBe('true');
  });

  it.each([
    ['the lost screen', LostCardScreen, virtual],
    ['card home', CardHomeScreen, closedCard],
  ] as [string, ComponentType, Card][])('a card answered after %s was left shows on card home, and is said once', async (_name, Screen, card) => {
    let answer!: () => void;
    const it = server([card], (land) => new Promise((resolve) => (answer = () => resolve(land()))));
    const asked = mount(Screen, { card: virtual.id }, it.list, it.opts);
    await settle();
    if (Screen === LostCardScreen) await tap('lost-lost');
    await tap('card-new');
    asked.view.unmount();
    const home = mount(CardHomeScreen, {}, it.list, it.opts);
    await settle();
    expect(button()).toBeTruthy();
    await act(async () => answer());
    expect(shown()).toContain(t('card.new.done', 'en'));
    expect(shown()).toContain(fresh.last4);
    expect(button()).toBeNull();
    home.view.unmount();
    mount(CardHomeScreen, {}, it.list, it.opts);
    await settle();
    expect(shown()).toContain(fresh.last4);
    expect(shown()).not.toContain(t('card.new.done', 'en'));
  });

  it('the key is kept for the member signed in', async () => {
    const it = server([closedCard], async () => Promise.reject(new TypeError('Network request failed')));
    const home = mount(CardHomeScreen, {}, it.list, it.opts);
    await settle();
    await tap('card-new');
    expect(unansweredAsks.open(ME, 'new-card')).toBe(true);
    home.view.unmount();
    mount(CardHomeScreen, {}, it.list, it.opts);
    await settle();
    await tap('card-new');
    expect(it.keys).toEqual([it.keys[0], it.keys[0]]);
  });
});

describe('the card picture (T-1950, TST-UX-001)', () => {
  /** Any computed colour as #RRGGBB. */
  const hex = (colour: string) =>
    colour.startsWith('#') ? colour.toUpperCase() : `#${colour.match(/\d+/g)!.slice(0, 3).map((n) => Number(n).toString(16).padStart(2, '0')).join('')}`.toUpperCase();
  const mix = (a: string, b: string, x: number) =>
    `#${[1, 3, 5].map((i) => Math.round(parseInt(a.slice(i, i + 2), 16) * (1 - x) + parseInt(b.slice(i, i + 2), 16) * x).toString(16).padStart(2, '0')).join('')}`.toUpperCase();
  const stops = (image: string) => [...image.matchAll(/(#[0-9a-f]{6}|rgba?\([^)]*\))\s+\d+%/gi)].map((m) => hex(m[1]!));

  async function picture(mode: 'light' | 'dark', status: Card['status'], locale: 'en' | 'he' = 'en') {
    const shownCard: Card = { ...virtual, status };
    const model = createCardModel({ cards: { listCards: async () => ({ items: [shownCard, { ...physical, status: 'active' }] }) } as unknown as CardsApi, me: 'p', router: memoryRouter('/card'), newKey: () => 'key-00000001', deviceId: () => 'd', capabilities: async () => ({ features: {} }) });
    render(
      <ThemeOverrideProvider value={mode}>
        <LocaleProvider value={locale}>
          <RouterProvider value={memoryRouter('/card')}>
            <CardHomeView model={model} />
          </RouterProvider>
        </LocaleProvider>
      </ThemeOverrideProvider>,
    );
    await settle();
    await act(async () => model.select(shownCard.id));
    const art = screen.getByTestId('card-art');
    const overlay = screen.queryByTestId('card-art-overlay');
    const texts = Array.from(art.querySelectorAll('[dir]')).filter((el) => !overlay?.contains(el) && el.textContent && !el.querySelector('[dir]'));
    return { art, texts, theme: mobileTheme[mode] };
  }

  for (const mode of ['light', 'dark'] as const) {
    it(`${mode}: an active card has the balance card's gradient, and its text is 4.5:1 on all of it`, async () => {
      const { art, texts, theme } = await picture(mode, 'active');
      const image = getComputedStyle(art).backgroundImage;
      expect(image).toMatch(/^linear-gradient\(135deg,/);
      const { start, mid, end } = theme.color.hero;
      expect(stops(image)).toEqual([start, mid, end]);
      const under = [start, mid, end].flatMap((a, i, all) => (all[i + 1] ? Array.from({ length: 101 }, (_, n) => mix(a, all[i + 1]!, n / 100)) : []));
      expect(texts.length).toBeGreaterThanOrEqual(2);
      for (const el of texts) {
        const ink = hex(getComputedStyle(el).color);
        expect(Math.min(...under.map((bg) => contrastRatio(ink, bg)))).toBeGreaterThanOrEqual(WCAG_AA_TEXT);
      }
    });

    it.each(['frozen', 'inactive', 'closed'] as const)(`${mode}: a %s card keeps the plain muted fill, with its text 4.5:1`, async (status) => {
      const { art, texts } = await picture(mode, status);
      expect(getComputedStyle(art).backgroundImage || 'none').toBe('none');
      const fill = hex(getComputedStyle(art).backgroundColor);
      expect(fill).toBe(mobileTheme[mode].color.text.secondary);
      for (const el of texts) expect(contrastRatio(hex(getComputedStyle(el).color), fill)).toBeGreaterThanOrEqual(WCAG_AA_TEXT);
    });
  }

  it('in Hebrew the gradient is mirrored with the text, and the number stays left to right', async () => {
    const { art } = await picture('light', 'active', 'he');
    expect(getComputedStyle(art).backgroundImage).toMatch(/^linear-gradient\(225deg,/);
    expect(getComputedStyle(screen.getByTestId('card-art-number')).direction).toBe('ltr');
    expect(getComputedStyle(art).direction).toBe('rtl');
  });
});

describe('the look of the card screens (T-1950)', () => {
  it('the card being shown is marked selected among the cards, not with a dot', async () => {
    mount(CardHomeScreen);
    await settle();
    const row = screen.getByRole('button', { name: new RegExp(`^${t('card.type.virtual', 'en')}\\.`) });
    expect(row.getAttribute('aria-pressed')).toBe('true');
    expect(shown()).not.toContain('•\u200b');
    expect(screen.queryByText('•', { exact: true })).toBeNull();
  });

  it('controls with only closed cards say the card is closed, and do not ask to verify identity', async () => {
    mount(CardControlsScreen, {}, async () => ({ items: [{ ...virtual, status: 'closed' }] }));
    await settle();
    expect(shown()).toContain(t('card.controls.closed.title', 'en'));
    expect(shown()).toContain(t('card.controls.closed.body', 'en'));
    expect(shown()).not.toContain(t('card.none.body', 'en'));
  });

  it('in Hebrew the closed-card words address the member in the same number as the card screen title', () => {
    expect(t('card.title', 'he')).toContain('שלכם');
    expect(t('card.controls.closed.title', 'he')).toContain('שלכם');
  });

  it('controls with no card at all keep the words of the card screen', async () => {
    mount(CardControlsScreen, {}, async () => ({ items: [] }));
    await settle();
    expect(shown()).toContain(t('card.none.body', 'en'));
    expect(shown()).not.toContain(t('card.controls.closed.title', 'en'));
  });

  /** Which of these buttons are drawn filled with the primary colour. */
  const primaries = (...ids: string[]) => ids.filter((id) => getComputedStyle(screen.getByTestId(id)).backgroundColor === rgb(mobileTheme.light.color.action.primary));
  const rgb = (h: string) => `rgb(${[1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)).join(', ')})`;
  const closedVirtual: Card = { ...virtual, status: 'closed' };

  it('a frozen card with a new card on offer has one primary button: "Unfreeze"', async () => {
    mount(CardHomeScreen, {}, async () => ({ items: [closedVirtual, { ...physical, status: 'frozen' }] }), { virtualFlag: true });
    await settle();
    await press(new RegExp(`^${t('card.type.physical', 'en')}\\.`));
    expect(primaries('card-unfreeze', 'card-new')).toEqual(['card-unfreeze']);
  });

  it('with no primary button in the footer the offer is the primary one', async () => {
    mount(CardHomeScreen, {}, async () => ({ items: [closedVirtual, { ...physical, status: 'active' }] }), { virtualFlag: true });
    await settle();
    expect(primaries('card-new')).toEqual(['card-new']);
  });

  it('after a report, with a new card on offer, "Done" is the second button', async () => {
    mount(LostCardScreen, { card: virtual.id }, async () => ({ items: [closedVirtual] }), { virtualFlag: true });
    await settle();
    expect(primaries('card-new', 'flow-done')).toEqual(['card-new']);
  });

  it('after a report with nothing on offer, "Done" is the primary button', async () => {
    mount(LostCardScreen, { card: virtual.id }, async () => ({ items: [closedVirtual] }));
    await settle();
    expect(primaries('flow-done')).toEqual(['flow-done']);
  });

  it('the ways to report a card are in the danger colour', async () => {
    mount(LostCardScreen);
    await settle();
    const danger = rgb(mobileTheme.light.color.status.danger);
    for (const reason of ['lost', 'stolen', 'damaged']) {
      const label = screen.getByTestId(`lost-${reason}`).querySelector('[dir]')!;
      expect(getComputedStyle(label).color).toBe(danger);
    }
  });

  it('the way out of controls leaves the card screen in history once', async () => {
    const { router } = mount(CardControlsScreen, {}, async () => Promise.reject(new Error('down')));
    router.push('/card/controls');
    await settle();
    await act(async () => void fireEvent.click(screen.getByTestId('controls-back')));
    expect(router.history).toEqual(['/card']);
  });
});

describe('TST-CRD-004 two card paths and only closed cards (T-1972)', () => {
  const closedVirtual: Card = { ...virtual, status: 'closed' };

  it.each(['en', 'he'] as const)('card home with only closed cards and no new one on offer has its own words, and asks for no identity check (%s)', async (locale) => {
    mount(CardHomeScreen, {}, async () => ({ items: [closedVirtual] }), { locale });
    await settle();
    expect(shown()).toContain(t('card.onlyClosed.title', locale));
    expect(shown()).toContain(t('card.onlyClosed.body', locale));
    expect(shown()).not.toContain(t('card.none.title', locale));
    expect(screen.queryByTestId('card-verify')).toBeNull();
    expect(screen.queryByTestId('card-new')).toBeNull();
  });

  it('Back on the physical card screen leaves one card screen in history', async () => {
    const { router } = mount(PhysicalCardScreen, {}, undefined, { flag: false });
    router.push('/card/physical');
    await settle();
    await act(async () => void fireEvent.click(screen.getByTestId('physical-back')));
    expect(router.history).toEqual(['/card']);
  });

  it('a closed card chosen beside an open one has no toggle on controls, and a way to the card screen', async () => {
    const { router } = mount(CardControlsScreen, { card: virtual.id }, async () => ({ items: [closedVirtual, physical] }), { at: '/card/controls' });
    await settle();
    expect(shown()).toContain(t('card.controls.closed.title', 'en'));
    expect(screen.queryByTestId('control-atm')).toBeNull();
    expect(screen.queryByTestId('control-online')).toBeNull();
    await act(async () => void fireEvent.click(screen.getByTestId('controls-back')));
    expect(router.current()).toBe('/card');
  });
});

describe.each(['en', 'he'] as const)('TST-CRD-009 a replacement card from card home, %s (T-2244)', (locale) => {
  const lost: Card = { ...physical, status: 'closed' };
  const closedVirtual: Card = { ...virtual, status: 'closed' };
  const home = async (items: Card[], opts: Parameters<typeof mount>[3] = {}) => {
    const it = mount(CardHomeScreen, {}, async () => ({ items }), { locale, ...opts });
    await settle();
    return it;
  };
  const replace = () => screen.queryByRole('button', { name: t('card.lost.replace', locale) });
  const primary = `rgb(${[1, 3, 5].map((i) => parseInt(mobileTheme.light.color.action.primary.slice(i, i + 2), 16)).join(', ')})`;
  const filled = (id: string) => getComputedStyle(screen.getByTestId(id)).backgroundColor === primary;

  it('after leaving the order form with no other card, card home offers the order and opens it', async () => {
    const list: CardsApi['listCards'] = async () => ({ items: [lost] });
    const form = mount(PhysicalCardScreen, {}, list, { locale });
    form.router.push('/card/physical');
    await settle();
    expect(screen.getByTestId('physical-order')).toBeTruthy();
    form.view.unmount();
    const it = await home([lost]);
    expect(shown()).toContain(t('card.onlyClosed.title', locale));
    expect(shown()).toContain(t('card.onlyClosed.replace.body', locale));
    expect(shown()).not.toContain(t('card.onlyClosed.body', locale));
    expect(filled('card-replace')).toBe(true);
    await press(t('card.lost.replace', locale));
    expect(it.router.current()).toBe('/card/physical');
  });

  it('with a new virtual card on offer too, both are there and the new card is the first button', async () => {
    const it = await home([closedVirtual, lost], { virtualFlag: true });
    const buttons = screen.getAllByRole('button').map((b) => b.getAttribute('data-testid'));
    expect(buttons).toEqual(['card-new', 'card-replace']);
    expect([filled('card-new'), filled('card-replace')]).toEqual([true, false]);
    await press(t('card.lost.replace', locale));
    expect(it.router.current()).toBe('/card/physical');
  });

  it.each([false, true])('with ordering off the words point to Help and nothing is to be ordered (new card on offer: %s)', async (virtualFlag) => {
    await home([virtualFlag ? closedVirtual : lost, ...(virtualFlag ? [lost] : [])], { flag: false, virtualFlag });
    expect(replace()).toBeNull();
    expect(shown()).toContain(t(virtualFlag ? 'card.new.body' : 'card.onlyClosed.body', locale));
  });

  it.each([true, false])('the lost screen of a virtual card beside an earlier closed physical one says what card home then offers (ordering: %s)', async (flag) => {
    mount(LostCardScreen, { card: virtual.id }, async () => ({ items: [virtual, lost] }), { locale, flag });
    await settle();
    expect(shown().includes(t('card.lost.body', locale))).toBe(flag);
    expect(shown().includes(t('card.lost.body.noReplacement', locale))).toBe(!flag);
    cleanup();
    await home([closedVirtual, lost], { flag });
    expect(replace() !== null).toBe(flag);
  });
});

describe.each(['en', 'he'] as const)('TST-CRD-009 an inactive card on the screens, %s (T-2138)', (locale) => {
  const waiting: Card = { ...physical, last4: '4242' };
  const SCREENS = [
    { path: '/card', Target: CardHomeScreen },
    { path: '/card/controls', Target: CardControlsScreen },
    { path: '/card/lost', Target: LostCardScreen },
    { path: '/card/activate', Target: ActivateCardScreen },
  ] as const;

  it.each(SCREENS)('$path holds none of its digits in text, label or picture', async ({ Target }) => {
    mount(Target, { card: waiting.id }, async () => ({ items: [waiting] }), { locale });
    await settle();
    expect(document.body.innerHTML).not.toContain('4242');
  });

  it.each(SCREENS.slice(0, 3))('$path names it your new card', async ({ Target }) => {
    mount(Target, { card: waiting.id }, async () => ({ items: [waiting] }), { locale });
    await settle();
    expect(shown()).toContain(t('card.yourNew', locale));
  });

  it('the picture is read out and drawn as your new card', async () => {
    mount(CardHomeScreen, {}, async () => ({ items: [waiting] }), { locale });
    await settle();
    expect(screen.getByTestId('card-art').getAttribute('aria-label')).toContain(t('card.yourNew', locale));
    expect(screen.getByTestId('card-art-number').textContent).toBe(t('card.yourNew', locale));
  });

  it.each(SCREENS.slice(0, 3))('$path shows the digits once the card is activated', async ({ Target }) => {
    mount(Target, { card: waiting.id }, async () => ({ items: [{ ...waiting, status: 'active' }] }), { locale });
    await settle();
    expect(shown()).toContain(t('card.ending', locale, { last4: '4242' }));
    expect(shown()).not.toContain(t('card.yourNew', locale));
  });

  it('activation: a short entry sends nothing, a wrong one gives no hint, the right one shows the digits on card home', async () => {
    let held = waiting;
    const asked: string[] = [];
    const listCards = async () => ({ items: [held] });
    const activate: CardsApi['activate'] = async (_id, last4) => {
      asked.push(last4);
      if (last4 !== held.last4) throw Object.assign(new Error('wrong'), { code: 'VALIDATION_FAILED', status: 422 });
      held = { ...held, status: 'active' };
      return held;
    };
    const enter = async (value: string) => {
      await act(async () => void fireEvent.change(screen.getByTestId('activate-last4'), { target: { value } }));
      await act(async () => void fireEvent.click(screen.getByTestId('activate-submit')));
    };
    const opened = mount(ActivateCardScreen, { card: waiting.id }, listCards, { locale, activate });
    await settle();
    expect(shown()).toContain(t('card.activate.body', locale));
    await enter('424');
    expect(asked).toEqual([]);
    await enter('9999');
    expect(shown()).toContain(t('card.activate.wrong', locale));
    expect(document.body.innerHTML).not.toContain('4242');
    await enter('4242');
    expect(asked).toEqual(['9999', '4242']);
    expect(shown()).toContain(t('card.activate.done', locale));
    opened.view.unmount();

    mount(CardHomeScreen, {}, listCards, { locale });
    await settle();
    expect(shown()).toContain(t('card.ending', locale, { last4: '4242' }));
  });
});

describe('TST-CRD-001 the card screens read again on return (T-2209)', () => {
  const open: Card = { ...physical, status: 'active' };
  /** A card list the test changes, and can hold back: `answer` lets the held read go with what was there when it was asked. */
  function listed(...first: Card[]) {
    const server = { held: first, reads: 0, hold: false, fail: false, answer: async () => undefined as void };
    const list: CardsApi['listCards'] = async () => {
      server.reads += 1;
      if (server.fail) throw new Error('down');
      const items = server.held;
      if (!server.hold) return { items };
      return new Promise((resolve) => (server.answer = () => act(async () => resolve({ items }))));
    };
    return { server, list };
  }
  const closedBanner = () => screen.queryByTestId('card-banner-closed');

  it('a card closed elsewhere is shown closed after a return', async () => {
    const { server, list } = listed(virtual, open);
    const first = mount(CardHomeScreen, {}, list);
    await settle();
    expect(closedBanner()).toBeNull();
    first.view.unmount();
    server.held = [virtual, { ...open, status: 'closed' }];
    mount(CardHomeScreen, {}, list);
    await settle();
    expect(shown()).toContain(t('card.status.closed', 'en'));
    expect(screen.queryByTestId('card-freeze')).toBeTruthy();
  });

  it('a card closed elsewhere is shown closed once the app comes to the front, and what is shown stays until then', async () => {
    const { server, list } = listed(virtual, open);
    mount(CardHomeScreen, {}, list);
    await settle();
    server.held = [virtual, { ...open, status: 'closed' }];
    server.hold = true;
    await toFront();
    expect(server.reads).toBe(2);
    expect(screen.queryByTestId('skeleton')).toBeNull();
    expect(screen.getByTestId('card-freeze')).toBeTruthy();
    expect(closedBanner()).toBeNull();
    await server.answer();
    expect(closedBanner()).toBeTruthy();
    expect(screen.queryByTestId('card-freeze')).toBeNull();
  });

  it('a read at the front that fails leaves what is shown', async () => {
    const { server, list } = listed(virtual, open);
    mount(CardHomeScreen, {}, list);
    await settle();
    server.fail = true;
    await toFront();
    expect(screen.getByTestId('card-freeze')).toBeTruthy();
    expect(shown()).not.toContain(t('common.error.generic', 'en'));
  });

  it('a freeze made while a read is out stands', async () => {
    const { server, list } = listed(virtual, open);
    mount(CardHomeScreen, {}, list);
    await settle();
    server.hold = true;
    await toFront();
    await press(t('card.freeze', 'en'));
    await server.answer();
    expect(screen.getByTestId('card-banner-frozen')).toBeTruthy();
    expect(screen.getByTestId('card-unfreeze')).toBeTruthy();
  });

  it('a screen that was left reads nothing at the front', async () => {
    const { server, list } = listed(virtual, open);
    const home = mount(CardHomeScreen, {}, list);
    await settle();
    home.view.unmount();
    await toFront();
    expect(server.reads).toBe(1);
  });

  it('the line that a new card is ready ends with a freeze, with what is shown left in place', async () => {
    const closed: Card = { ...virtual, status: 'closed' };
    const fresh: Card = { ...virtual, id: 'card-fresh', last4: '3333' };
    const { server, list } = listed(closed);
    let answer!: () => void;
    const replaceVirtual: CardsApi['replaceVirtual'] = () =>
      new Promise((resolve) => {
        answer = () => {
          server.held = [fresh, closed];
          resolve(fresh);
        };
      });
    const asked = mount(CardHomeScreen, {}, list, { virtualFlag: true, replaceVirtual });
    await settle();
    await act(async () => void fireEvent.click(screen.getByTestId('card-new')));
    asked.view.unmount();
    mount(CardHomeScreen, {}, list, { virtualFlag: true, replaceVirtual });
    await settle();
    await act(async () => answer());
    expect(shown()).toContain(t('card.new.done', 'en'));
    const reads = server.reads;
    await press(t('card.freeze', 'en'));
    expect(screen.getByTestId('card-banner-frozen')).toBeTruthy();
    expect(shown()).not.toContain(t('card.new.done', 'en'));
    expect(screen.queryByTestId('skeleton')).toBeNull();
    expect(server.reads).toBe(reads);
  });

  it.each([
    ['lost', LostCardScreen],
    ['activation', ActivateCardScreen],
  ] as [string, ComponentType][])('Try again on the %s screen reads once more', async (_name, Target) => {
    const { server, list } = listed(virtual, physical);
    server.fail = true;
    mount(Target, {}, list);
    await settle();
    expect(server.reads).toBe(1);
    server.fail = false;
    await press(t('common.retry', 'en'));
    expect(server.reads).toBe(2);
    expect(screen.queryByRole('button', { name: t('common.retry', 'en') })).toBeNull();
  });
});

describe.each(['en', 'he'] as const)('TST-CRD-009 which card the activation screen is for, %s (T-2209)', (locale) => {
  const open: Card = { ...physical, status: 'active' };
  const nothing = () => shown().includes(t('card.activate.none.title', locale));
  const field = () => screen.queryByTestId('activate-last4');

  it.each([
    ['no card named', {}],
    ['a virtual card named', { card: virtual.id }],
    ['the card that waits named', { card: physical.id }],
  ] as [string, Record<string, string>][])('with %s the field is for the physical card that waits', async (_name, params) => {
    const opened = mount(ActivateCardScreen, params, undefined, { locale });
    await settle();
    expect(shown()).toContain(t('card.activate.body', locale));
    await act(async () => void fireEvent.change(screen.getByTestId('activate-last4'), { target: { value: '2222' } }));
    await act(async () => void fireEvent.click(screen.getByTestId('activate-submit')));
    expect(opened.activated).toEqual([physical.id]);
  });

  it.each([
    ['no card named, beside an active physical card', {}, [virtual, open]],
    ['a virtual card named, beside an active physical card', { card: virtual.id }, [virtual, open]],
    ['an active physical card named', { card: physical.id }, [virtual, open]],
    ['no card named and only a virtual card', {}, [virtual]],
    ['a virtual card named and no other', { card: virtual.id }, [virtual]],
    ['only a closed virtual card', {}, [{ ...virtual, status: 'closed' }]],
    ['no card named and every card closed', {}, [{ ...virtual, status: 'closed' }, { ...physical, status: 'closed' }]],
  ] as [string, Record<string, string>, Card[]][])('with %s it says there is nothing to activate, with no field', async (_name, params, items) => {
    mount(ActivateCardScreen, params, async () => ({ items }), { locale });
    await settle();
    expect(nothing()).toBe(true);
    expect(field()).toBeNull();
    expect(screen.queryByTestId('activate-submit')).toBeNull();
    expect(screen.queryAllByRole('button')).toHaveLength(1);
  });

  it('a closed physical card named says it is closed', async () => {
    mount(ActivateCardScreen, { card: physical.id }, async () => ({ items: [virtual, { ...physical, status: 'closed' }] }), { locale });
    await settle();
    expect(shown()).toContain(t('card.banner.closed', locale));
    expect(nothing()).toBe(false);
    expect(field()).toBeNull();
  });

  it('after an activation the screen says the card is active, not that there was nothing to activate', async () => {
    let held = physical;
    mount(ActivateCardScreen, {}, async () => ({ items: [virtual, held] }), { locale, activate: async () => (held = { ...physical, status: 'active' }) });
    await settle();
    await act(async () => void fireEvent.change(screen.getByTestId('activate-last4'), { target: { value: '2222' } }));
    await act(async () => void fireEvent.click(screen.getByTestId('activate-submit')));
    expect(shown()).toContain(t('card.activate.done', locale));
    expect(nothing()).toBe(false);
  });
});

describe.each(['en', 'he'] as const)('TST-CRD-009 the recovery hold on the screens, %s (T-2256)', (locale) => {
  const UNTIL = '2026-11-02T09:00:00Z';
  const held = async (): Promise<never> => {
    throw new ApiError(403, { type: 'about:blank', title: 'RECOVERY_HOLD', status: 403, code: 'RECOVERY_HOLD', restrictedUntil: UNTIL } as ApiProblem);
  };
  const sentence = () => t('common.recoveryHold', locale, { until: new Date(UNTIL).toLocaleString(locale === 'he' ? 'he-IL' : 'en-US', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) });
  const value = (testID: string) => (screen.getByTestId(testID) as HTMLInputElement).value;

  it('the activation screen says until when, and the digits and the button stay', async () => {
    mount(ActivateCardScreen, { card: physical.id }, undefined, { locale, activate: held });
    await settle();
    await act(async () => void fireEvent.change(screen.getByTestId('activate-last4'), { target: { value: '2222' } }));
    await act(async () => void fireEvent.click(screen.getByTestId('activate-submit')));
    expect(screen.getByTestId('activate-error').textContent).toContain(sentence());
    expect(value('activate-last4')).toBe('2222');
    expect(screen.getByTestId('activate-submit')).toBeTruthy();
  });

  it('the order form says until when and keeps the address', async () => {
    mount(PhysicalCardScreen, {}, async () => ({ items: [virtual] }), { locale, orderPhysical: held });
    await settle();
    for (const [f, v] of [['name', 'Noa'], ['line1', 'Herzl 12'], ['city', 'Jerusalem'], ['postalCode', '9100000']] as const) await act(async () => void fireEvent.change(screen.getByTestId(`physical-${f}`), { target: { value: v } }));
    await act(async () => void fireEvent.click(screen.getByTestId('physical-order')));
    expect(screen.getByTestId('physical-error').textContent).toContain(sentence());
    expect(['name', 'line1', 'city', 'postalCode'].map((f) => value(`physical-${f}`))).toEqual(['Noa', 'Herzl 12', 'Jerusalem', '9100000']);
  });
});

describe.each(['en', 'he'] as const)('TST-CRD-002 the words of the card screens, %s (T-2209)', (locale) => {
  const open: Card = { ...physical, status: 'active' };

  it.each([
    ['a physical card, orders on', true, [virtual, open], open.id, true],
    ['the only card, a physical one, whose report leads on to the order', true, [open], open.id, true],
    ['a physical card, orders off', false, [virtual, open], open.id, false],
    ['a virtual card beside a physical one', true, [virtual, open], virtual.id, false],
    ['the only card, a virtual one', true, [virtual], virtual.id, false],
    ['a virtual card with only a closed physical one beside it', true, [virtual, { ...physical, status: 'closed' }], virtual.id, true],
  ] as [string, boolean, Card[], string, boolean][])('the lost screen of %s words the replacement by what is offered after the report', async (_name, flag, items, card, named) => {
    mount(LostCardScreen, { card }, async () => ({ items }), { flag, locale });
    await settle();
    expect(shown().includes(t('card.lost.body', locale))).toBe(named);
    expect(shown().includes(t('card.lost.body.noReplacement', locale))).toBe(!named);
  });

  it('an earlier order still being settled says that ordering again with the same address completes it', async () => {
    mount(PhysicalCardScreen, {}, async () => ({ items: [virtual] }), {
      locale,
      orderPhysical: async () => {
        throw Object.assign(new Error('conflict'), { code: 'IDEMPOTENCY_CONFLICT', status: 409 });
      },
    });
    await settle();
    for (const [f, v] of [['name', 'Noa'], ['line1', 'Herzl 12'], ['city', 'Jerusalem'], ['postalCode', '9100000']] as const) await act(async () => void fireEvent.change(screen.getByTestId(`physical-${f}`), { target: { value: v } }));
    await act(async () => void fireEvent.click(screen.getByTestId('physical-order')));
    expect(shown()).toContain(locale === 'en' ? 'An earlier card order is still being settled. Order again with the same address to complete it.' : 'הזמנת כרטיס קודמת עדיין בטיפול. הזמינו שוב עם אותה כתובת כדי להשלים אותה.');
  });
});
