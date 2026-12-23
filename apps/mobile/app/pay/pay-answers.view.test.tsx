// @vitest-environment jsdom
// T-1967: what the request and split screens say of one answered after they were left.
import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ApiError } from '@zuz/sdk';
import { ApiProvider, type Api, type PayApi } from '../../src/api.ts';
import { COPY, LocaleProvider, type Locale } from '../../src/i18n.ts';
import { memoryRouter, RouterProvider } from '../../src/navigation.ts';
import { createUnansweredAsks, type UnansweredAsks } from '../../src/unanswered-asks.ts';
import { createPayModel } from './pay.model.ts';
import { RequestView } from './request.tsx';
import { SplitView } from './split.tsx';

afterEach(cleanup);

const ME = '11111111-1111-7111-8111-111111111111';
const BOB = '22222222-2222-7222-8222-222222222222';
const refused = () => new ApiError(422, { type: 'about:blank', title: 'LIMIT_EXCEEDED', status: 422, code: 'LIMIT_EXCEEDED' });

let k = 0;
let at = 0;
function mount(kind: 'request' | 'split', locale: Locale, asks: UnansweredAsks, call: () => Promise<never>) {
  cleanup();
  const router = memoryRouter(`/pay/${kind}`);
  const pay = { createRequest: call, createSplit: call, listRequests: async () => ({ items: [] }) } as unknown as PayApi;
  const model = createPayModel({ pay, router, newKey: () => `key-${++k}`, now: () => new Date((at += 5_000)), me: ME, asks }, { recipient: BOB, amountText: '50' });
  if (kind === 'split') {
    model.setSplitTotal('90');
    model.addParticipant(BOB);
  }
  const View = kind === 'request' ? RequestView : SplitView;
  render(
    <LocaleProvider value={locale}>
      <ApiProvider value={{ requestLinks: { list: async () => ({ items: [] }) } } as unknown as Api}>
        <RouterProvider value={router}>
          <View model={model} />
        </RouterProvider>
      </ApiProvider>
    </LocaleProvider>,
  );
  const press = () => act(async () => void fireEvent.click(screen.getByTestId(kind === 'request' ? 'request-send' : 'split-create')));
  return { press, router };
}
const lost = async (): Promise<never> => {
  throw new TypeError('x');
};
const said = (id: string) => screen.queryByTestId(id)?.textContent ?? '';

describe.each(['request', 'split'] as const)('T-1967 a %s answered after the screen was left', (kind) => {
  it.each(['en', 'he'] as const)('a refusal is told on return, until that screen is left (%s)', async (locale) => {
    const asks = createUnansweredAsks();
    let fail!: (e: unknown) => void;
    const first = mount(kind, locale, asks, () => new Promise<never>((_, r) => (fail = r)));
    await first.press();
    cleanup();
    await act(async () => fail(refused()));
    mount(kind, locale, asks, lost);
    expect(said(`${kind}-refused`)).toContain(COPY[locale][`pay.ask.refused.${kind}`].split('{amount}')[1]);
    expect(said(`${kind}-landed`)).toBe('');
    mount(kind, locale, asks, lost);
    expect(said(`${kind}-refused`)).toBe('');
  });

  it('a word behind the sent confirmation is still owed after that screen is left', async () => {
    const asks = createUnansweredAsks();
    let finish!: (v: never) => void;
    const first = mount(kind, 'en', asks, () => new Promise<never>((r) => (finish = r)));
    await first.press();
    // A second screen makes another one and shows its confirmation while the first is answered.
    const second = mount(kind, 'en', asks, async () => ({ id: 'r-2', status: 'open', requests: [] }) as never);
    if (kind === 'request') fireEvent.change(screen.getByTestId('request-amount'), { target: { value: '7' } });
    else fireEvent.change(screen.getByTestId('split-total'), { target: { value: '7' } });
    await second.press();
    await second.press();
    expect(screen.getByTestId('flow-done')).toBeTruthy();
    await act(async () => finish({ id: 'r-1', status: 'open', requests: [] } as never));
    mount(kind, 'en', asks, lost);
    expect(said(`${kind}-landed`)).toContain(COPY.en[`pay.ask.landed.${kind}`].split('{amount}')[1]);
  });
});
