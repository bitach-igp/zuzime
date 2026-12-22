// @vitest-environment jsdom
// T-1771 TST-CRD-004: card home rows open their screens for the card shown, and each screen selects that card.
import { afterEach, describe, expect, it } from 'vitest';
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

afterEach(cleanup);

const controls: Card['controls'] = { blockedMccs: [], atm: false, online: true, agentPurchases: { mode: 'off' } };
const virtual: Card = { id: 'card-virtual', type: 'virtual', status: 'active', last4: '1111', controls, lockedByFunder: [], tokens: [] };
const physical: Card = { id: 'card-physical', type: 'physical', status: 'inactive', last4: '2222', controls, lockedByFunder: [], tokens: [] };

function mount(Screen: ComponentType, params: Record<string, string> = {}, listCards: CardsApi['listCards'] = async () => ({ items: [virtual, physical] })) {
  const router = memoryRouter('/card');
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
  const cards = { listCards, activate, setStatus } as unknown as CardsApi;
  const view = render(
    <LocaleProvider value="en">
      <ApiProvider value={{ cards } as unknown as Api}>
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
