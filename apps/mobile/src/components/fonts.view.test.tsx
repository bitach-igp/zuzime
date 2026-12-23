// @vitest-environment jsdom
// T-2042 (TST-UX-001): every place that sets a family asks for the bundled one, with the system font behind it in a browser.
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { LocaleProvider, type Locale } from '../i18n.ts';
import { AmountEntry } from './AmountEntry.tsx';
import { Button } from './Button.tsx';
import { TextField } from './TextField.tsx';
import { Txt } from './Txt.tsx';

afterEach(cleanup);

const family = (el: Element) => getComputedStyle(el).fontFamily.replace(/["']/g, '');
const show = (locale: Locale) =>
  render(
    <LocaleProvider value={locale}>
      <Txt testID="txt">a</Txt>
      <TextField label="Name" testID="field" />
      <AmountEntry currency="ILS" value="5" onChangeText={() => undefined} purses={[]} onCurrency={() => undefined} groupLabel="c" testPrefix="p" testID="amount" />
      <Button label="Send ₪1,240.50" onPress={() => undefined} testID="whole" wholeNumbers />
      <Button label="Plain" onPress={() => undefined} testID="plain" />
    </LocaleProvider>,
  );

describe('TST-UX-001 the family each text asks for', () => {
  it.each([
    ['en', 'Inter, Rubik, system-ui, sans-serif'],
    ['he', 'Rubik, Inter, system-ui, sans-serif'],
  ] as const)('in %s, Txt, the text field and the amount ask for %s', (locale, stack) => {
    show(locale);
    for (const id of ['txt', 'field', 'amount', 'p-sign']) expect(family(screen.getByTestId(id)), id).toBe(stack);
    expect(family(screen.getByText('Plain'))).toBe(stack);
  });

  it('draws the figures of a label that keeps its numbers whole with one width each, which fitFontSize counts on', () => {
    show('en');
    expect(getComputedStyle(screen.getByText('Send ₪1,240.50')).fontVariant).toBe('tabular-nums');
    expect(getComputedStyle(screen.getByText('Plain')).fontVariant).not.toBe('tabular-nums');
  });
});
