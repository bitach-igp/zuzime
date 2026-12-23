// The large amount of the send and request screens (T-1948): the currency control when there are two purses, one input with the
// currency sign before it, and a line under it where an amount problem takes its place. What is typed is passed on as typed.
// The size follows the width and the phone's text size (`fitFontSize`); the input is one line, so a number is never broken.
import { useEffect, useRef, type ComponentRef } from 'react';
import { AccessibilityInfo, Platform, Pressable, StyleSheet, TextInput, useWindowDimensions, View } from 'react-native';
import type { Currency } from '@zuz/domain';
import { fitFontSize } from '../fit-text.ts';
import { t, useLocale, type CopyKey, type Locale } from '../i18n.ts';
import { useTheme } from '../theme.ts';
import { SegmentedControl } from './SegmentedControl.tsx';
import { MAX_FONT_SCALE, scaledLineHeight, Txt } from './Txt.tsx';

/** A long amount shrinks to stay on one line down to this many points on the screen. */
const LEAST = 28;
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
  fitFontSize({ text, base, width, fontScale, min: Math.ceil(LEAST / Math.min(Math.max(fontScale, 1), MAX_FONT_SCALE)) });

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
  /** Focus on opening, when there is no amount yet. */
  autoFocus?: boolean;
}

export function AmountEntry({ currency, value, onChangeText, purses, onCurrency, groupLabel, testPrefix, testID, note, problem, problemTestID, autoFocus = false }: AmountEntryProps) {
  const th = useTheme();
  const locale = useLocale();
  const { width, fontScale } = useWindowDimensions();
  const input = useRef<ComponentRef<typeof TextInput>>(null);
  const name = (c: Currency) => t(c === 'USD' ? 'pay.amount.dollars' : 'pay.amount.shekels', locale);
  const type = th.typography.moneyEntry;
  const sign = SIGN[currency];
  const room = width - 2 * th.layout.gutter.mobile - 2 * CARET;
  const shown = `${sign}${value || '0'}`;
  const size = amountSize(shown, type.fontSize, room, fontScale);
  // Too long even at the smallest size: the input takes the row and scrolls inside it.
  const long = fitFontSize({ text: shown, base: type.fontSize, width: room, fontScale, min: 1 }) < size;
  const digits = { fontSize: size, lineHeight: scaledLineHeight(Math.ceil((size * type.lineHeight) / type.fontSize), fontScale), letterSpacing: (size * type.letterSpacing) / type.fontSize };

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
        <View style={[styles.amount, long ? styles.rest : null]}>
          {/* Unseen: it gives the input the width of what is typed. */}
          <View aria-hidden accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
            <Txt variant="moneyEntry" style={[digits, styles.unseen]}>
              {long ? '0' : value || '0'}
            </Txt>
          </View>
          <TextInput
            ref={input}
            accessibilityLabel={`${t('pay.amount.label', locale)}, ${name(currency)}`}
            testID={testID}
            value={value}
            onChangeText={onChangeText}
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
                fontFamily: locale === 'he' ? th.font.family.hebrew : type.fontFamily,
                fontWeight: type.fontWeight as '700',
                fontVariant: ['tabular-nums'],
              },
            ]}
          />
        </View>
      </Pressable>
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
  rest: { flex: 1 },
  unseen: { color: 'transparent' },
  input: { position: 'absolute', top: 0, bottom: 0, start: 0, end: 0, width: '100%', padding: 0, borderWidth: 0, textAlign: 'center', writingDirection: 'ltr', backgroundColor: 'transparent', outlineStyle: 'solid', outlineWidth: 0 },
  line: { textAlign: 'center' },
  regular: { fontWeight: '400' },
});
