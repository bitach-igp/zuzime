// @vitest-environment jsdom
// T-1892: split says why its total cannot be used.
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { PayApi } from '../../src/api.ts';
import { COPY, LocaleProvider, type Locale } from '../../src/i18n.ts';
import { memoryRouter } from '../../src/navigation.ts';
import { createPayModel } from './pay.model.ts';
import { SplitView } from './split.tsx';

afterEach(cleanup);

function mount(locale: Locale) {
  const model = createPayModel({ pay: {} as PayApi, router: memoryRouter('/pay/split'), newKey: () => 'k-1', now: () => new Date(0), me: '11111111-1111-7111-8111-111111111111' });
  render(
    <LocaleProvider value={locale}>
      <SplitView model={model} />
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
