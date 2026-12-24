// The large amount of the send and request screens (T-1948): the currency control when there are two purses, one input with the
// currency sign before it, and a line under it where an amount problem takes its place. What is typed is passed on as typed.
// Once the input is left, a finished amount is shown with two decimals (T-2053); the text passed on does not change.
// The size follows the width and the phone's text size (`fitFontSize`), as small as the whole amount needs: the input is one line, so
// a number is never broken, and no digit is scrolled out of sight.
import { useEffect, useRef, useState, type ComponentRef } from 'react';
import { AccessibilityInfo, Keyboard, Platform, Pressable, StyleSheet, TextInput, useWindowDimensions, View } from 'react-native';
import { parseMajor, type Currency } from '@zuz/domain';
import { fitFontSize } from '../fit-text.ts';
import { fontStack } from '../font-stack.ts';
import { t, useLocale, type CopyKey, type Locale } from '../i18n.ts';
import { useTheme } from '../theme.ts';
import { SegmentedControl } from './SegmentedControl.tsx';
import { MAX_FONT_SCALE, scaledLineHeight, Txt } from './Txt.tsx';

/** Room beside the digits for the caret. */
const CARET = 2;
const SIGN: Record<Currency, string> = { USD: '$', ILS: '₪' };

/** The errors of the pay model that are about the amount, and so are said beside it. */
const AMOUNT_PROBLEMS: readonly CopyKey[] = ['pay.amount.invalid', 'pay.amount.zero', 'pay.amount.insufficient'];
export const isAmountProblem = (key: CopyKey): boolean => AMOUNT_PROBLEMS.includes(key);

/** A problem's words, with each amount or name in them as its own run, so it keeps its sign in Hebrew. */
export const problemWords = (p: { key: CopyKey; vars?: Record<string, string | number> }, locale: Locale): string =>
  t(p.key, locale, p.vars ? Object.fromEntries(Object.entries(p.vars).map(([k, v]) => [k, typeof v === 'string' ? `\u2068${v}\u2069` : v])) : undefined);

/** The size, before the phone's text size is applied, at which the sign and the amount fit `width`. */
export const amountSize = (text: string, base: number, width: number, fontScale: number): number =>
  fitFontSize({ text, base, width, fontScale, min: 1 });

/** `50` as `50.00`: only a plain amount the pay model reads, so what is shown stands for the same minor units. */
function twoDecimals(value: string, currency: Currency): string {
  const m = /^([\d,]+)(?:\.(\d{1,2}))?$/.exec(value);
  return m && parseMajor(value, currency) !== undefined ? `${m[1]}.${(m[2] ?? '').padEnd(2, '0')}` : value;
}

/** An amount of this many whole digits or more is hard to count in the input, where it has no separators. */
const LONG = 7;
/** What is typed, with separators, or nothing where it is short or is not a plain number. Text only: no number is made of it. */
function groupedLong(value: string): string | undefined {
  const m = /^(\d+|\d{1,3}(?:,\d{3})+)(\.\d*)?$/.exec(value.trim());
  const whole = m?.[1]!.replace(/,/g, '');
  return whole && whole.length >= LONG ? `${whole.replace(/\B(?=(\d{3})+$)/g, ',')}${m![2] ?? ''}` : undefined;
}

export interface AmountEntryProps {
  currency: Currency;
  value: string;
  onChangeText(text: string): void;
  /** The purses the member holds, Dollars first; `spoken` says more than the label to a screen reader. With fewer than two, no control. */
  purses: readonly { currency: Currency; spoken?: string }[];
  onCurrency(currency: Currency): void;
  /** Names the currency control to a screen reader. */
  groupLabel: string;
  /** `<testPrefix>-purse-USD`, `-sign`, `-row`, `-under`. */
  testPrefix: string;
  testID: string;
  /** The line under the amount. */
  note?: string | undefined;
  /** Takes the line's place, in the danger colour, and is announced. */
  problem?: string | undefined;
  problemTestID?: string;
  /** A write is out: neither the amount nor the currency can be changed. */
  locked?: boolean;
  /** Focus on opening, when there is no amount yet. */
  autoFocus?: boolean;
}

export function AmountEntry({ currency, value, onChangeText, purses, onCurrency, groupLabel, testPrefix, testID, note, problem, problemTestID, autoFocus = false, locked = false }: AmountEntryProps) {
  const th = useTheme();
  const locale = useLocale();
  const { width, fontScale } = useWindowDimensions();
  const input = useRef<ComponentRef<typeof TextInput>>(null);
  const name = (c: Currency) => t(c === 'USD' ? 'pay.amount.dollars' : 'pay.amount.shekels', locale);
  const [typing, setTyping] = useState(false);
  const shown = typing ? value : twoDecimals(value, currency);
  const type = th.typography.moneyEntry;
  const sign = SIGN[currency];
  const room = width - 2 * th.layout.gutter.mobile - 2 * CARET;
  const size = amountSize(`${sign}${shown || '0'}`, type.fontSize, room, fontScale);
  const digits = { fontSize: size, lineHeight: scaledLineHeight(Math.ceil((size * type.lineHeight) / type.fontSize), fontScale), letterSpacing: (size * type.letterSpacing) / type.fontSize };

  const long = groupedLong(shown);
  const grouped = long === undefined ? undefined : `${sign}${long}`;
  const small = th.typography.label;
  const groupedSize = grouped === undefined ? small.fontSize : amountSize(grouped, small.fontSize, room, fontScale);

  // A keyboard put away (Android's back) leaves the input focused; the amount is finished then too.
  useEffect(() => {
    const hidden = Keyboard.addListener('keyboardDidHide', () => input.current?.blur());
    return () => hidden.remove();
  }, []);

  // iOS reads no live region.
  useEffect(() => {
    if (problem && Platform.OS === 'ios') AccessibilityInfo.announceForAccessibility(problem);
  }, [problem]);

  return (
    <View style={[styles.block, { gap: th.space[3] }]}>
      {purses.length > 1 ? (
        <SegmentedControl
          label={groupLabel}
          value={currency}
          onChange={onCurrency}
          disabled={locked}
          options={purses.map((p) => ({ value: p.currency, label: name(p.currency), ...(p.spoken ? { accessibilityLabel: p.spoken } : {}), testID: `${testPrefix}-purse-${p.currency}` }))}
        />
      ) : null}
      {/* A press anywhere on the row is a press on the input; the input is what a screen reader meets. */}
      <Pressable accessible={false} tabIndex={-1} onPress={() => input.current?.focus()} testID={`${testPrefix}-row`} style={[styles.row, LTR]}>
        <View aria-hidden accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
          <Txt variant="moneyEntry" style={digits} testID={`${testPrefix}-sign`}>
            {sign}
          </Txt>
        </View>
        <View style={styles.amount}>
          {/* Unseen: it gives the input the width of what is typed. */}
          <View aria-hidden accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
            <Txt variant="moneyEntry" style={[digits, styles.unseen]}>
              {shown || '0'}
            </Txt>
          </View>
          <TextInput
            ref={input}
            accessibilityLabel={`${t('pay.amount.label', locale)}, ${name(currency)}`}
            testID={testID}
            value={shown}
            onFocus={() => setTyping(true)}
            onBlur={() => setTyping(false)}
            onChangeText={(text) => {
              if (!locked) onChangeText(text);
            }}
            editable={!locked}
            autoFocus={autoFocus && value === ''}
            keyboardType="decimal-pad"
            placeholder="0"
            placeholderTextColor={th.color.text.secondary}
            allowFontScaling
            maxFontSizeMultiplier={MAX_FONT_SCALE}
            underlineColorAndroid="transparent"
            style={[
              styles.input,
              {
                color: th.color.text.primary,
                fontSize: size,
                letterSpacing: digits.letterSpacing,
                fontFamily: fontStack(locale === 'he' ? th.font.family.hebrew : type.fontFamily),
                fontWeight: type.fontWeight as '700',
                fontVariant: ['tabular-nums'],
              },
            ]}
          />
        </View>
      </Pressable>
      {grouped !== undefined ? (
        <Txt variant="label" tone="secondary" tabular testID={`${testPrefix}-grouped`} style={[styles.line, LTR, { fontSize: groupedSize, lineHeight: scaledLineHeight(Math.ceil((groupedSize * small.lineHeight) / small.fontSize), fontScale) }]}>
          {grouped}
        </Txt>
      ) : null}
      {problem ? (
        <Txt variant="label" tone="danger" accessibilityRole="alert" accessibilityLiveRegion="polite" testID={problemTestID} style={styles.line}>
          {problem}
        </Txt>
      ) : note ? (
        <Txt variant="label" tone="secondary" testID={`${testPrefix}-under`} style={[styles.line, styles.regular]}>
          {note}
        </Txt>
      ) : null}
    </View>
  );
}

// An amount reads left to right in Hebrew too, sign first. Kept out of StyleSheet.create, as in OtpInput.
const LTR = { direction: 'ltr' } as const;

const styles = StyleSheet.create({
  block: { alignSelf: 'stretch', alignItems: 'center' },
  row: { alignSelf: 'stretch', flexDirection: 'row', alignItems: 'center', justifyContent: 'center' },
  amount: { flexShrink: 1, minWidth: 0, overflow: 'hidden', paddingHorizontal: CARET },
  unseen: { color: 'transparent' },
  input: { position: 'absolute', top: 0, bottom: 0, start: 0, end: 0, width: '100%', padding: 0, borderWidth: 0, textAlign: 'center', writingDirection: 'ltr', backgroundColor: 'transparent', outlineStyle: 'solid', outlineWidth: 0 },
  line: { textAlign: 'center' },
  regular: { fontWeight: '400' },
});
