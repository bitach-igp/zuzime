// @vitest-environment jsdom
// T-1892: the request screen says why an amount cannot be used.
import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ApiProvider, type Api, type PayApi } from '../../src/api.ts';
import { COPY, LocaleProvider } from '../../src/i18n.ts';
import { memoryRouter, RouterProvider } from '../../src/navigation.ts';
import { createPayModel } from './pay.model.ts';
import { RequestView } from './request.tsx';

afterEach(cleanup);

describe('M16 the amount (TST-PAY-001)', () => {
  it.each(['en', 'he'] as const)('"1,50" shows the field words and asks for nothing (%s)', async (locale) => {
    const asked: unknown[] = [];
    const pay = { createRequest: async (i: unknown) => void asked.push(i) } as unknown as PayApi;
    const router = memoryRouter('/pay/request');
    const model = createPayModel({ pay, router, newKey: () => 'k-1', now: () => new Date(0), me: '11111111-1111-7111-8111-111111111111' }, { recipient: '22222222-2222-7222-8222-222222222222' });
    render(
      <LocaleProvider value={locale}>
        <ApiProvider value={{ requestLinks: { list: async () => ({ items: [] }) } } as unknown as Api}>
          <RouterProvider value={router}>
            <RequestView model={model} />
          </RouterProvider>
        </ApiProvider>
      </LocaleProvider>,
    );
    fireEvent.change(screen.getByTestId('request-amount'), { target: { value: '1,50' } });
    await act(async () => void fireEvent.click(screen.getByTestId('request-send')));
    expect(screen.getByText(COPY[locale]['pay.amount.invalid'])).toBeTruthy();
    expect(asked).toEqual([]);
  });
});
