// @vitest-environment jsdom
// T-1892: split says why its total cannot be used.
import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { PayApi } from '../../src/api.ts';
import { COPY, LocaleProvider, type Locale } from '../../src/i18n.ts';
import { memoryRouter, RouterProvider } from '../../src/navigation.ts';
import { createUnansweredAsks } from '../../src/unanswered-asks.ts';
import { createPayModel } from './pay.model.ts';
import { SplitView } from './split.tsx';

afterEach(cleanup);

function mount(locale: Locale) {
  const model = createPayModel({ pay: {} as PayApi, router: memoryRouter('/pay/split'), newKey: () => 'k-1', now: () => new Date(0), me: '11111111-1111-7111-8111-111111111111' });
  render(
    <LocaleProvider value={locale}>
      <RouterProvider value={memoryRouter('/pay/split')}>
        <SplitView model={model} />
      </RouterProvider>
    </LocaleProvider>,
  );
  return (value: string) => fireEvent.change(screen.getByTestId('split-total'), { target: { value } });
}

describe('M17 the total (TST-PAY-001)', () => {
  it.each(['en', 'he'] as const)('says under the field why a total cannot be used, and nothing for an empty or a good one (%s)', (locale) => {
    const type = mount(locale);
    const words = () => [COPY[locale]['pay.amount.invalid'], COPY[locale]['pay.amount.zero']].map((w) => screen.queryByText(w) !== null);
    expect(words()).toEqual([false, false]);
    type('1,50');
    expect(words()).toEqual([true, false]);
    type('0');
    expect(words()).toEqual([false, true]);
    for (const good of ['', '  ', '1,500', '49.90']) {
      type(good);
      expect(words(), good).toEqual([false, false]);
    }
  });
});

describe('TST-PAY-004 a split with no answer (T-1959)', () => {
  const ME = '11111111-1111-7111-8111-111111111111';
  const BOB = '22222222-2222-7222-8222-222222222222';
  it.each(['en', 'he'] as const)('says so with a way to the requests; a changed total waits for a second press; the answer takes the line away (%s)', async (locale) => {
    const keys: string[] = [];
    let down = true;
    const pay = {
      createSplit: async (_i: unknown, key: string) => {
        keys.push(key);
        if (down) throw new TypeError('Network request failed');
        return { id: 's-1', requests: [{ id: 'r-1' }] };
      },
      listRequests: async () => ({ items: [] }),
    } as unknown as PayApi;
    const router = memoryRouter('/pay/split');
    let n = 0;
    const model = createPayModel({ pay, router, newKey: () => `key-${++n}`, now: () => new Date(0), me: ME, asks: createUnansweredAsks() });
    model.addParticipant(BOB);
    model.setSplitTotal('50');
    render(
      <LocaleProvider value={locale}>
        <RouterProvider value={router}>
          <SplitView model={model} />
        </RouterProvider>
      </LocaleProvider>,
    );
    const press = () => act(async () => void fireEvent.click(screen.getByTestId('split-create')));
    await press();
    expect(screen.getByTestId('split-unanswered').textContent).toContain(COPY[locale]['pay.ask.unanswered']);
    expect(screen.queryByTestId('split-error')).toBeNull();
    fireEvent.click(screen.getByText(COPY[locale]['pay.ask.check']));
    expect(router.current()).toBe('/pay/inbox');
    down = false;
    fireEvent.change(screen.getByTestId('split-total'), { target: { value: '60' } });
    await press();
    expect(keys).toEqual(['key-1']);
    await press();
    expect(keys).toEqual(['key-1', 'key-2']);
    // The first split is still open, and the finished screen says nothing of it: there is no button here to press again.
    expect(screen.queryByTestId('split-unanswered')).toBeNull();
    fireEvent.change(screen.getByTestId('split-total'), { target: { value: '5' } });
    expect(screen.getByTestId('split-unanswered')).toBeTruthy();
  });
});
