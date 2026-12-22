// @vitest-environment jsdom
// T-1892: the amount screen says why an amount cannot be used.
import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { PayApi } from '../../src/api.ts';
import { COPY, LocaleProvider } from '../../src/i18n.ts';
import { memoryRouter } from '../../src/navigation.ts';
import { AmountView } from './amount.tsx';
import { createPayModel } from './pay.model.ts';

afterEach(cleanup);

describe('M14 the amount (TST-PAY-001)', () => {
  it.each(['en', 'he'] as const)('"1,50" shows the field words and goes nowhere (%s)', async (locale) => {
    const pay = { listAccounts: async () => ({ items: [] }), listRequests: async () => ({ items: [] }) } as unknown as PayApi;
    const router = memoryRouter('/pay/amount');
    const model = createPayModel({ pay, router, newKey: () => 'k-1', now: () => new Date(0), me: '11111111-1111-7111-8111-111111111111' }, { recipient: '22222222-2222-7222-8222-222222222222' });
    render(
      <LocaleProvider value={locale}>
        <AmountView model={model} />
      </LocaleProvider>,
    );
    await act(async () => undefined);
    fireEvent.change(screen.getByTestId('amount-input'), { target: { value: '1,50' } });
    await act(async () => void fireEvent.click(screen.getByTestId('amount-continue')));
    expect(screen.getByText(COPY[locale]['pay.amount.invalid'])).toBeTruthy();
    expect(router.current()).toBe('/pay/amount');
  });
});
