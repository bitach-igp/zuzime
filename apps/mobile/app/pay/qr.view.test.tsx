// @vitest-environment jsdom
// T-1892: my code says when its amount cannot be read, and then the code asks for no amount.
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { PayApi } from '../../src/api.ts';
import { COPY, LocaleProvider, type Locale } from '../../src/i18n.ts';
import { memoryRouter } from '../../src/navigation.ts';
import { createPayModel, parseQr } from './pay.model.ts';
import { QrView } from './qr.tsx';

afterEach(cleanup);
const ME = '11111111-1111-7111-8111-111111111111';

function type(amount: string, locale: Locale) {
  const model = createPayModel({ pay: {} as PayApi, router: memoryRouter('/pay/qr'), newKey: () => 'k-1', now: () => new Date(0), me: ME }, { currency: 'ILS' });
  render(
    <LocaleProvider value={locale}>
      <QrView model={model} />
    </LocaleProvider>,
  );
  fireEvent.change(screen.getByTestId('qr-amount'), { target: { value: amount } });
  return parseQr(model.qrPayload());
}

describe('M19 the amount on my code (TST-PAY-001)', () => {
  it.each(['en', 'he'] as const)('an amount that cannot be read shows the field words and is left out of the code (%s)', (locale) => {
    expect(type('1,50', locale)).toEqual({ to: ME });
    expect(screen.getByText(COPY[locale]['pay.amount.invalid'])).toBeTruthy();
  });

  it('zero shows its own words', () => {
    expect(type('0', 'en')).toEqual({ to: ME });
    expect(screen.getByText(COPY.en['pay.amount.zero'])).toBeTruthy();
  });

  it.each([['', undefined], [' ', undefined], ['1,500', 150_000n], ['49.90', 4_990n]] as const)('"%s" shows no error and the code asks for what was typed', (amount, minor) => {
    expect(type(amount, 'en')).toEqual({ to: ME, ...(minor === undefined ? {} : { amount: { minor, currency: 'ILS' } }) });
    expect(screen.queryByText(COPY.en['pay.amount.invalid'])).toBeNull();
    expect(screen.queryByText(COPY.en['pay.amount.zero'])).toBeNull();
  });
});

describe.each(['en', 'he'] as const)('M19 with no member id (%s, T-1952)', (locale) => {
  it('draws no code, which would have no payee, and says so in words', () => {
    const model = createPayModel({ pay: {} as PayApi, router: memoryRouter('/pay/qr'), newKey: () => 'k-1', now: () => new Date(0), me: '' }, { currency: 'ILS' });
    render(
      <LocaleProvider value={locale}>
        <QrView model={model} />
      </LocaleProvider>,
    );
    expect(screen.getByTestId('qr-unavailable').textContent).toBe(COPY[locale]['pay.qr.unavailable']);
    expect(screen.queryByLabelText(COPY[locale]['pay.qr.label'])).toBeNull();
    expect(screen.queryByTestId('qr-amount')).toBeNull();
    expect(screen.queryByText(COPY[locale]['pay.qr.body'])).toBeNull();
    expect(document.body.textContent).not.toContain('zuz://');
  });

  it('with a member id the code is there', () => {
    type('', locale);
    expect(screen.getByLabelText(COPY[locale]['pay.qr.label'])).toBeTruthy();
    expect(screen.queryByTestId('qr-unavailable')).toBeNull();
  });
});
