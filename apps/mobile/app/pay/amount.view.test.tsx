// @vitest-environment jsdom
// T-1892: the amount screen says why an amount cannot be used.
import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { uuidv7 } from '@zuz/domain';
import type { PayApi } from '../../src/api.ts';
import { COPY, LocaleProvider } from '../../src/i18n.ts';
import { memoryRouter } from '../../src/navigation.ts';
import { createSpentFlows } from '../../src/spent-flows.ts';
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

// T-1957: an amount step reached again after a send with no answer says so.
describe.each(['en', 'he'] as const)('M14 after no answer (T-1957, %s)', (locale) => {
  it('says to check the activity, and typing takes the words away', async () => {
    const pay = { listAccounts: async () => ({ items: [] }), listRequests: async () => ({ items: [] }) } as unknown as PayApi;
    const flow = uuidv7();
    const spent = createSpentFlows({ getItem: () => null, setItem: () => undefined });
    spent.mark('11111111-1111-7111-8111-111111111111', flow);
    const model = createPayModel({ pay, router: memoryRouter('/pay/amount'), newKey: () => 'k-1', now: () => new Date(), me: '11111111-1111-7111-8111-111111111111', spent }, { recipient: '22222222-2222-7222-8222-222222222222', flow });
    render(
      <LocaleProvider value={locale}>
        <AmountView model={model} />
      </LocaleProvider>,
    );
    await act(async () => undefined);
    expect(screen.getByTestId('amount-unanswered').textContent).toBe(COPY[locale]['pay.amount.unanswered']);
    fireEvent.change(screen.getByTestId('amount-input'), { target: { value: '50' } });
    expect(screen.queryByTestId('amount-unanswered')).toBeNull();
  });
});
