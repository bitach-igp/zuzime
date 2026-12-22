// @vitest-environment jsdom
// T-1771 TST-CRD-004: card home rows open their screens for the card shown, and each screen selects that card.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ComponentType } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ApiProvider, type Api, type Card, type CardsApi } from '../../src/api.ts';
import { DeviceProvider, fakeDevice } from '../../src/device.ts';
import { LocaleProvider, t } from '../../src/i18n.ts';
import { memoryRouter, ParamsProvider, RouterProvider } from '../../src/navigation.ts';
import ActivateCardScreen from './activate.tsx';
import CardControlsScreen from './controls.tsx';
import CardHomeScreen from './index.tsx';
import LostCardScreen from './lost.tsx';
import PhysicalCardScreen, { PhysicalCardView } from './physical.tsx';
import { createCardModel, EMPTY_ADDRESS, forgetUnsettledOrder } from './card.model.ts';

beforeEach(() => forgetUnsettledOrder());
afterEach(cleanup);

const controls: Card['controls'] = { blockedMccs: [], atm: false, online: true, agentPurchases: { mode: 'off' } };
const virtual: Card = { id: 'card-virtual', type: 'virtual', status: 'active', last4: '1111', controls, lockedByFunder: [], tokens: [] };
const physical: Card = { id: 'card-physical', type: 'physical', status: 'inactive', last4: '2222', controls, lockedByFunder: [], tokens: [] };

function mount(Screen: ComponentType, params: Record<string, string> = {}, listCards: CardsApi['listCards'] = async () => ({ items: [virtual, physical] }), { flag = true, orderPhysical, at = '/card' }: { flag?: boolean; orderPhysical?: CardsApi['orderPhysical']; at?: string } = {}) {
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
  const cards = { listCards, activate, setStatus, orderPhysical } as unknown as CardsApi;
  const club = { getCapabilities: async () => ({ features: { 'card.physical': flag } }) };
  const view = render(
    <LocaleProvider value="en">
      <ApiProvider value={{ cards, club } as unknown as Api}>
        <DeviceProvider value={fakeDevice()}>
          <RouterProvider value={router}>
            <ParamsProvider value={params}>
              <Screen />
            </ParamsProvider>
          </RouterProvider>
        </DeviceProvider>
      </ApiProvider>
    </LocaleProvider>,
  );
  return { router, view, activated, statuses };
}
const settle = () => act(async () => undefined);
const press = (name: string | RegExp) => act(async () => void fireEvent.click(screen.getByRole('button', { name })));
const shown = () => document.body.textContent ?? '';

/** Opened screens act on `id`; activate prints no card's digits, so it shows its card by the call it sends. */
async function expectCard(path: string, id: string, activated: string[]) {
  const [own, other] = id === physical.id ? [physical.last4, virtual.last4] : [virtual.last4, physical.last4];
  if (path !== '/card/activate') {
    expect(shown()).toContain(own);
    expect(shown()).not.toContain(other);
    return;
  }
  // The whole markup: text, field values, placeholders, labels and hints.
  expect(document.body.innerHTML).not.toContain(own);
  expect(document.body.innerHTML).not.toContain(other);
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

  it.each(ROWS)('$path with no id, an unknown id or a badly formed id shows the default card', async ({ path, Target }) => {
    for (const params of [{}, { card: 'card-unknown' }, { card: '../?x=%' }] as Record<string, string>[]) {
      const opened = mount(Target, params);
      await settle();
      if (params['card']) expect(shown()).not.toContain(params['card']);
      await expectCard(path, virtual.id, opened.activated);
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
    expect(screen.queryAllByRole('button')).toEqual([]);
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
    const model = createCardModel({ cards: { listCards: virtualOnly } as unknown as CardsApi, router: memoryRouter('/card'), newKey: () => 'key-00000001', deviceId: () => 'd', capabilities: async () => ({ features: { 'card.physical': true } }) });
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

  it.each([
    [true, 'card.lost.body', 'card.lost.body.noReplacement'],
    [false, 'card.lost.body.noReplacement', 'card.lost.body'],
  ] as const)('with the flag %s the lost screen says %s', async (flag, said, unsaid) => {
    mount(LostCardScreen, {}, virtualOnly, { flag });
    await settle();
    expect(shown()).toContain(t(said, 'en'));
    expect(shown()).not.toContain(t(unsaid, 'en'));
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
