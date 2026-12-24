// List row (T-1942): an optional icon tile, title and subtitle, then a value, an amount or a mark, and a chevron or a
// check at the end. At least 56 high, 62 with a subtitle, with no line between rows. The chevron is an icon that points
// onward in reading order. With large text or on a narrow phone the value and the amount move under the title instead
// of squeezing it. A long word of a title or subtitle gets smaller and is never broken inside itself (T-1946), and so does
// an amount under the title. An amount is one line, and a long one is under the title at any size: a number never breaks (T-1947).
import { Platform, Pressable, StyleSheet, useWindowDimensions, View } from 'react-native';
import { fitFontSize, wordsOf } from '../fit-text.ts';
import { useLocale } from '../i18n.ts';
import { useTheme } from '../theme.ts';
import { useWholeWords, WHOLE_WORDS } from '../whole-words.ts';
import { Icon, type IconName } from './Icon.tsx';
import { IconTile, type TileTint } from './IconTile.tsx';
import { MAX_FONT_SCALE, scaledLineHeight, Txt, type TxtProps } from './Txt.tsx';

export interface ListRowProps {
  title: string;
  subtitle?: string;
  /** An amount or a short mark at the end. */
  trailing?: string;
  /** The current choice behind the row, in quieter text before the chevron. */
  value?: string;
  icon?: { name: IconName; tint: TileTint; small?: boolean };
  /** A check at the end, spoken as selected. A row that is one of a choice has no chevron. */
  selected?: boolean;
  /** `trailing` is money that came in. */
  amountTone?: 'in';
  onPress?: () => void;
  accessibilityLabel?: string;
  accessibilityHint?: string;
  /** `disabled` also stops the press. */
  accessibilityState?: { selected?: boolean; busy?: boolean; disabled?: boolean };
  testID?: string;
  /** No line is drawn between rows; screens still pass this. */
  last?: boolean;
}

/** A glyph of the longest word, as a share of the font size: a little over the usual lowercase and Hebrew letter. */
const LETTER = 0.58;

/** An amount of more characters than this ("−₪99,999.99" fits) takes the line under the title. */
const LONG_AMOUNT = 11;
/** The figures and signs of an amount: not its direction isolates or the space before a symbol. */
const drawn = (text: string): number => text.replace(/[\s\u2066-\u2069]/g, '').length;
/** A browser may break a line after a sign and before a currency; a phone has a size that fits instead. A plain object wins over the text's own class. */
const ONE_LINE = Platform.OS === 'web' ? ({ whiteSpace: 'nowrap' } as object) : null;

/** A word with figures or a currency sign is sized by the widest glyphs (`fitFontSize`), not by the usual letter (T-2042). */
const FIGURES = /[\d₪$]/;

/**
 * The row's words, and other large figures (T-1951). With large text one too long for the line gets a smaller size, never below the
 * usual size on the screen. An amount gets it at any text size that would cut it. A line with figures has them one width each.
 */
export function Words({ text, room, whole = false, variant = 'body', tabular = false, style, ...rest }: Omit<TxtProps, 'children'> & { text: string; room: number; whole?: boolean }) {
  const th = useTheme();
  const { fontScale } = useWindowDimensions();
  const ref = useWholeWords();
  const type = th.typography[variant];
  const scale = Math.min(Math.max(fontScale, 1), MAX_FONT_SCALE);
  const min = Math.ceil(type.fontSize / scale);
  const sizeFor = (word: string): number => {
    if (whole || FIGURES.test(word)) return fitFontSize({ text: word, base: type.fontSize, width: room, fontScale, min });
    return scale > 1.3 ? Math.min(type.fontSize, Math.max(min, Math.floor(room / (drawn(word) * LETTER * scale)))) : type.fontSize;
  };
  // `whole`: the text is one word, spaces and all.
  const size = Math.min(...(whole ? [text] : wordsOf(text)).map(sizeFor));
  const smaller = size < type.fontSize ? { fontSize: size, lineHeight: scaledLineHeight(Math.ceil((size * type.lineHeight) / type.fontSize), fontScale) } : null;
  return (
    <Txt ref={ref} variant={variant} tabular={tabular || /\d/.test(text)} style={[style, smaller, WHOLE_WORDS, whole ? ONE_LINE : null]} {...rest}>
      {text}
    </Txt>
  );
}

/** An amount is told by its currency sign, or by the tone only an amount has. */
const AMOUNT = /[₪$]/;

export function ListRow({ title, subtitle, trailing, value, icon, selected, amountTone, onPress, accessibilityLabel, accessibilityHint, accessibilityState, testID }: ListRowProps) {
  const th = useTheme();
  const locale = useLocale();
  // On native the row mirrors with I18nManager; react-native-web needs the direction.
  const webDirection = Platform.OS === 'web' ? { direction: locale === 'he' ? ('rtl' as const) : ('ltr' as const) } : null;
  const { width, fontScale } = useWindowDimensions();
  const stacked = fontScale > 1.3 || width < 340;
  // The points the title has in a card of a screen: less the gutters, the card's sides, and what stands beside the words.
  const room = width - 2 * th.layout.gutter.mobile - 2 * th.space[4] - (icon ? (icon.small ? th.size.tileSm : th.size.tile) + th.space[3] : 0) - (onPress ? th.icon.size.sm + th.space[3] : 0);
  const amount = trailing !== undefined && (amountTone !== undefined || AMOUNT.test(trailing));
  const state = selected === undefined ? accessibilityState : { ...accessibilityState, selected };
  const label = accessibilityLabel ?? [title, subtitle, value].filter(Boolean).join('. ');
  const valueText = value ? (
    <Txt variant="label" tone="secondary" style={styles.regular}>
      {value}
    </Txt>
  ) : null;
  // A one-character mark takes no room from the title, so it stays at the end.
  const trailingUnder = trailing !== undefined && ((stacked && trailing.length > 1) || (amount && drawn(trailing) > LONG_AMOUNT));
  const trailingStyle = amountTone === 'in' ? { color: th.color.money.in } : null;
  const trailingText =
    trailing === undefined ? null : amount && trailingUnder ? (
      <Words text={trailing} room={room} whole variant="rowTitle" tabular style={trailingStyle} />
    ) : (
      <Txt variant={amount ? 'rowTitle' : 'body'} tabular style={[trailingStyle, amount ? ONE_LINE : null]}>
        {trailing}
      </Txt>
    );
  const body = (
    <View style={[styles.row, { minHeight: subtitle ? th.size.rowTwoLine : th.size.row, paddingVertical: th.space[2], gap: th.space[3] }, webDirection]}>
      {icon ? <IconTile name={icon.name} tint={icon.tint} {...(icon.small ? { small: true } : {})} /> : null}
      <View style={styles.text}>
        <Words text={title} room={room} variant={amount ? 'rowTitle' : 'body'} style={amount ? null : styles.title} />
        {subtitle ? <Words text={subtitle} room={room} variant="caption" tone="secondary" style={styles.regular} /> : null}
        {stacked ? valueText : null}
        {trailingUnder ? trailingText : null}
      </View>
      {stacked ? null : valueText}
      {trailingUnder ? null : trailingText}
      {selected ? <Icon name="check" size={th.icon.size.md} color={th.color.action.primary} /> : null}
      {onPress && trailing === undefined && selected === undefined ? <Icon name="chevron-right" size={th.icon.size.sm} color={th.color.icon.muted} /> : null}
    </View>
  );
  if (!onPress)
    return (
      <View testID={testID} {...(selected === undefined ? {} : { accessible: true, accessibilityLabel: label, accessibilityState: { selected }, 'aria-selected': selected })}>
        {body}
      </View>
    );
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      {...(accessibilityHint !== undefined ? { accessibilityHint } : {})}
      {...(state ? { accessibilityState: state } : {})}
      {...(state?.selected !== undefined ? { 'aria-pressed': state.selected } : {})}
      {...(state?.busy !== undefined ? { 'aria-busy': state.busy } : {})}
      {...(state?.disabled !== undefined ? { 'aria-disabled': state.disabled, disabled: state.disabled } : {})}
      onPress={onPress}
      testID={testID}
      style={({ pressed }) => (pressed ? { backgroundColor: th.color.bg.sunken, borderRadius: th.radius.tileSm } : null)}
    >
      {body}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center' },
  text: { flex: 1, gap: 2 },
  title: { fontWeight: '500' },
  regular: { fontWeight: '400' },
});
