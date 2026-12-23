// List row (T-1942): an optional icon tile, title and subtitle, then a value, an amount or a mark, and a chevron or a
// check at the end. At least 56 high, 62 with a subtitle, with no line between rows. The chevron is an icon that points
// onward in reading order. With large text or on a narrow phone the value and the amount move under the title instead
// of squeezing it.
import { Platform, Pressable, StyleSheet, useWindowDimensions, View } from 'react-native';
import { useLocale } from '../i18n.ts';
import { useTheme } from '../theme.ts';
import { Icon, type IconName } from './Icon.tsx';
import { IconTile, type TileTint } from './IconTile.tsx';
import { Txt } from './Txt.tsx';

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

/** An amount is told by its currency sign, or by the tone only an amount has. */
const AMOUNT = /[₪$]/;

export function ListRow({ title, subtitle, trailing, value, icon, selected, amountTone, onPress, accessibilityLabel, accessibilityHint, accessibilityState, testID }: ListRowProps) {
  const th = useTheme();
  const locale = useLocale();
  // On native the row mirrors with I18nManager; react-native-web needs the direction.
  const webDirection = Platform.OS === 'web' ? { direction: locale === 'he' ? ('rtl' as const) : ('ltr' as const) } : null;
  const { width, fontScale } = useWindowDimensions();
  const stacked = fontScale > 1.3 || width < 340;
  const amount = trailing !== undefined && (amountTone !== undefined || AMOUNT.test(trailing));
  const state = selected === undefined ? accessibilityState : { ...accessibilityState, selected };
  const label = accessibilityLabel ?? [title, subtitle, value].filter(Boolean).join('. ');
  const valueText = value ? (
    <Txt variant="label" tone="secondary" style={styles.regular}>
      {value}
    </Txt>
  ) : null;
  const trailingText =
    trailing !== undefined ? (
      <Txt variant={amount ? 'rowTitle' : 'body'} tabular style={amountTone === 'in' ? { color: th.color.money.in } : null}>
        {trailing}
      </Txt>
    ) : null;
  // A one-character mark takes no room from the title, so it stays at the end.
  const trailingUnder = stacked && trailing !== undefined && trailing.length > 1;
  const body = (
    <View style={[styles.row, { minHeight: subtitle ? th.size.rowTwoLine : th.size.row, paddingVertical: th.space[2], gap: th.space[3] }, webDirection]}>
      {icon ? <IconTile name={icon.name} tint={icon.tint} {...(icon.small ? { small: true } : {})} /> : null}
      <View style={styles.text}>
        <Txt variant={amount ? 'rowTitle' : 'body'} style={amount ? null : styles.title}>
          {title}
        </Txt>
        {subtitle ? (
          <Txt variant="caption" tone="secondary" style={styles.regular}>
            {subtitle}
          </Txt>
        ) : null}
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
