// @vitest-environment jsdom
// T-1948 (TST-PAY-001, REQ-UX-001): the large amount of the send and request screens. One input that passes on what is typed, the
// sign before it, sized so that a long amount stays on one line, the currency control only with two purses, and a problem announced.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import * as ReactNative from 'react-native';
import { AccessibilityInfo, Keyboard, Platform } from 'react-native';
import { parseMajor } from '@zuz/domain';
import { mobileTheme } from '@zuz/tokens';
import { fitFontSize } from '../fit-text.ts';
import { COPY, LocaleProvider, type Locale } from '../i18n.ts';
import { AmountEntry, amountSize, type AmountEntryProps } from './AmountEntry.tsx';

vi.mock('react-native', async (original) => ({ ...(await original<typeof ReactNative>()), useWindowDimensions: vi.fn(() => ({ width: 390, height: 844, scale: 2, fontScale: 1 })) }));
const window = (width: number, fontScale: number) => vi.mocked(ReactNative.useWindowDimensions).mockReturnValue({ width, height: 844, scale: 2, fontScale });

afterEach(() => {
  cleanup();
  window(390, 1);
});

const nothing = () => undefined;
const props = (over: Partial<AmountEntryProps> = {}): AmountEntryProps => ({ currency: 'USD', value: '', onChangeText: nothing, onCurrency: nothing, purses: [], groupLabel: 'Pay from', testPrefix: 'amount', testID: 'amount-input', ...over });
const show = (over: Partial<AmountEntryProps> = {}, locale: Locale = 'en') =>
  render(
    <LocaleProvider value={locale}>
      <AmountEntry {...props(over)} />
    </LocaleProvider>,
  );
const input = () => screen.getByTestId('amount-input') as HTMLInputElement;
const size = () => parseFloat(getComputedStyle(input()).fontSize);

describe.each(['en', 'he'] as const)('the input (%s)', (locale) => {
  it('is a decimal one, named "Amount" with the currency, with 0 as its placeholder, and passes on what is typed as typed', () => {
    const onChangeText = vi.fn();
    show({ onChangeText }, locale);
    expect(input().getAttribute('inputmode')).toBe('decimal');
    expect(input().getAttribute('placeholder')).toBe('0');
    expect(input().getAttribute('aria-label')).toBe(`${COPY[locale]['pay.amount.label']}, ${COPY[locale]['pay.amount.dollars']}`);
    fireEvent.change(input(), { target: { value: ' 1,50x' } });
    expect(onChangeText.mock.calls).toEqual([[' 1,50x']]);
  });

  it('has the sign of its currency before it, left to right in Hebrew too', () => {
    show({ currency: 'ILS', value: '50' }, locale);
    const sign = screen.getByTestId('amount-sign');
    expect(sign.textContent).toBe('₪');
    expect(sign.compareDocumentPosition(input()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(getComputedStyle(screen.getByTestId('amount-row')).direction).toBe('ltr');
    expect(getComputedStyle(input()).direction).toBe('ltr');
  });
});

it('a press anywhere on the row focuses the input, and the row is no stop of its own', () => {
  show();
  expect(document.activeElement).not.toBe(input());
  fireEvent.click(screen.getByTestId('amount-row'));
  expect(document.activeElement).toBe(input());
  expect(screen.getByTestId('amount-row').getAttribute('tabindex')).toBe('-1');
});

it('takes focus when it opens with no amount and is asked to, and not otherwise', () => {
  show({ autoFocus: true });
  expect(document.activeElement).toBe(input());
  cleanup();
  show({ autoFocus: true, value: '50' });
  expect(document.activeElement).not.toBe(input());
  cleanup();
  show();
  expect(document.activeElement).not.toBe(input());
});

describe('the size', () => {
  const base = mobileTheme.light.typography.moneyEntry.fontSize;

  it('is the type style’s own for a short amount', () => {
    show({ value: '50' });
    expect(size()).toBe(base);
  });

  it('shrinks for a long one by fitFontSize, over the sign and the amount together', () => {
    show({ value: '12345.67' });
    expect(size()).toBeLessThan(base);
    expect(size()).toBe(fitFontSize({ text: '$12345.67', base, width: 390 - 40 - 4, fontScale: 1, min: 28 }));
  });

  // At 320 wide the line has 280 points, and the text is at most twice the size asked for.
  it.each(['100000.00', '1,000,000.00', '99999999.99'])('%s with its sign fits 320 wide with text at 200%%, at 28 points or more on the screen', (value) => {
    for (const sign of ['$', '₪']) {
      const got = amountSize(`${sign}${value}`, base, 276, 2);
      const units = [...`${sign}${value}`].reduce((n, c) => n + (c === '₪' ? 0.98 : c === ',' || c === '.' ? 0.32 : 0.67), 0);
      expect(got * 2 * units, sign).toBeLessThanOrEqual(276);
      expect(got * 2).toBeGreaterThanOrEqual(28);
    }
  });

  // Nothing is ever hidden: past the sizes above it goes on shrinking instead of scrolling a digit out of sight.
  it.each([1, 2])('the whole of 25 digits, and of a pasted 32, fits 320 wide at text size %i', (fontScale) => {
    window(320, fontScale);
    for (const digits of [25, 32]) {
      const long = '9'.repeat(digits);
      show({ value: long });
      expect(size() * fontScale * 0.67 * (digits + 1)).toBeLessThanOrEqual(276);
      expect(screen.getByTestId('amount-row').textContent).toContain(long);
      cleanup();
    }
  });
});

describe('locked', () => {
  it('neither takes typing nor a choice', () => {
    const onChangeText = vi.fn();
    const onCurrency = vi.fn();
    show({ locked: true, onChangeText, onCurrency, value: '5', purses: [{ currency: 'USD' }, { currency: 'ILS' }] });
    fireEvent.change(input(), { target: { value: '7' } });
    fireEvent.click(screen.getByTestId('amount-purse-ILS'));
    expect([onChangeText.mock.calls, onCurrency.mock.calls]).toEqual([[], []]);
    expect(input().hasAttribute('readonly')).toBe(true);
  });
});

describe('the currency control', () => {
  const two = [{ currency: 'USD' as const, spoken: 'Dollars, $5.00 available' }, { currency: 'ILS' as const }];

  it('is there with two purses, Dollars then Shekels, each with its test id and spoken name, and tells the choice', () => {
    const onCurrency = vi.fn();
    show({ purses: two, onCurrency });
    expect(screen.getByRole('radiogroup').getAttribute('aria-label')).toBe('Pay from');
    expect(screen.getAllByRole('radio').map((r) => [r.textContent, r.getAttribute('aria-label'), r.getAttribute('data-testid')])).toEqual([
      ['Dollars', 'Dollars, $5.00 available', 'amount-purse-USD'],
      ['Shekels', 'Shekels', 'amount-purse-ILS'],
    ]);
    fireEvent.click(screen.getByTestId('amount-purse-ILS'));
    expect(onCurrency.mock.calls).toEqual([['ILS']]);
  });

  it.each([0, 1])('is not there with %i purses', (n) => {
    show({ purses: two.slice(0, n) });
    expect(screen.queryByRole('radiogroup')).toBeNull();
  });
});

describe('a finished amount reads with two decimals (T-2053)', () => {
  const PADDED: [string, string][] = [['50', '50.00'], ['50.5', '50.50'], ['50.55', '50.55'], ['0', '0.00'], ['1,234', '1,234.00'], ['1234567.5', '1234567.50']];
  const LEFT = ['', '50.', '.5', '12.345', '1,50', '$50', '1 234', '12x'];

  it.each(PADDED)('"%s" reads "%s" once the input is left, and the amount it stands for is the same', (value, shown) => {
    const onChangeText = vi.fn();
    show({ value, onChangeText });
    expect(input().value).toBe(shown);
    expect(parseMajor(shown, 'USD')).toBe(parseMajor(value, 'USD'));
    expect(onChangeText).not.toHaveBeenCalled();
  });

  it.each(LEFT)('"%s" is left as typed', (value) => {
    show({ value });
    expect(input().value).toBe(value);
  });

  it('is as typed while the input has the focus, and padded again when it loses it', () => {
    const onChangeText = vi.fn();
    show({ value: '50', onChangeText });
    fireEvent.focus(input());
    expect(input().value).toBe('50');
    fireEvent.blur(input());
    expect(input().value).toBe('50.00');
    expect(onChangeText).not.toHaveBeenCalled();
  });

  it('leaves the input when the phone’s keyboard is put away, which alone does not', () => {
    const remove = vi.fn();
    const listen = vi.spyOn(Keyboard, 'addListener').mockReturnValue({ remove } as unknown as ReturnType<typeof Keyboard.addListener>);
    show({ autoFocus: true });
    const [event, hidden] = listen.mock.calls[0]!;
    expect(event).toBe('keyboardDidHide');
    expect(document.activeElement).toBe(input());
    act(() => (hidden as () => void)());
    expect(document.activeElement).not.toBe(input());
    cleanup();
    expect(remove).toHaveBeenCalled();
    listen.mockRestore();
  });

  it('is sized by what it shows', () => {
    window(320, 2);
    show({ value: '123456' });
    expect(size()).toBe(amountSize('$123456.00', mobileTheme.light.typography.moneyEntry.fontSize, 320 - 40 - 4, 2));
  });
});

describe('under the amount', () => {
  const web = Platform.OS;
  beforeEach(() => vi.spyOn(AccessibilityInfo, 'announceForAccessibility'));
  afterEach(() => {
    Platform.OS = web;
    vi.restoreAllMocks();
  });

  it('is the line given, or the problem in its place, announced', () => {
    show({ note: '$5.00 available' });
    expect(screen.getByTestId('amount-under').textContent).toBe('$5.00 available');
    expect(screen.queryByRole('alert')).toBeNull();
    cleanup();
    show({ note: '$5.00 available', problem: 'Too much', problemTestID: 'amount-error' });
    const problem = screen.getByRole('alert');
    expect([problem.textContent, problem.getAttribute('data-testid'), problem.getAttribute('aria-live')]).toEqual(['Too much', 'amount-error', 'polite']);
    expect(screen.queryByTestId('amount-under')).toBeNull();
    const rgb = `rgb(${[1, 3, 5].map((i) => parseInt(mobileTheme.light.color.status.danger.slice(i, i + 2), 16)).join(', ')})`;
    expect(getComputedStyle(problem).color).toBe(rgb);
    expect(AccessibilityInfo.announceForAccessibility).not.toHaveBeenCalled();
  });

  it('is spoken on an iPhone, which reads no live region', () => {
    Platform.OS = 'ios';
    show({ problem: 'Too much' });
    expect(vi.mocked(AccessibilityInfo.announceForAccessibility).mock.calls).toEqual([['Too much']]);
  });
});

describe.each(['en', 'he'] as const)('a long amount is shown grouped below (%s, T-1952)', (locale) => {
  const grouped = () => screen.queryByTestId('amount-grouped');

  it.each([
    ['12345678901234567', '$12,345,678,901,234,567.00'],
    ['1234567.', '$1,234,567.'],
    ['1234567.5', '$1,234,567.50'],
    ['1,234,567', '$1,234,567.00'],
    ['1000000', '$1,000,000.00'],
  ])('%s reads as %s, left to right', (value, shown) => {
    show({ value }, locale);
    expect(grouped()!.textContent).toBe(shown);
    expect(getComputedStyle(grouped()!).direction).toBe('ltr');
    // What is typed is left as typed while it is being typed.
    fireEvent.focus(input());
    expect(input().value).toBe(value);
  });

  it.each(['', '999999', '999999.99', '1,50', '12345x67', '1,234567'])('"%s" has no such line', (value) => {
    show({ value }, locale);
    expect(grouped()).toBeNull();
  });

  it('keeps the line beside a problem, and fits it at 320 with large text', () => {
    window(320, 2);
    show({ value: '12345678901234567', problem: 'Too much' }, locale);
    const size = parseFloat(getComputedStyle(grouped()!).fontSize);
    expect(size).toBe(amountSize('$12,345,678,901,234,567.00', mobileTheme.light.typography.label.fontSize, 320 - 40, 2));
    expect(screen.getByText('Too much')).toBeTruthy();
  });
});
