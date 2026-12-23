// One choice of a few, side by side (T-1941). A radio group to a screen reader. A label is never cut: it wraps,
// and segments that do not fit one row go to a second. On native the row mirrors with I18nManager; on
// react-native-web it sets `direction` from the locale.
// On the web it is one tab stop, Space selects and the arrows move and select, as a radio group does. A phone does
// not read the name of a group that is not itself a stop, so there each option says it ("Currency, Dollars").
import { Platform, Pressable, StyleSheet, View } from 'react-native';
import { isRtl, useLocale } from '../i18n.ts';
import { useTheme } from '../theme.ts';
import { Txt } from './Txt.tsx';

export interface SegmentOption<V extends string> {
  value: V;
  label: string;
  accessibilityLabel?: string;
  testID?: string;
}

export interface SegmentedControlProps<V extends string> {
  options: readonly SegmentOption<V>[];
  value: V;
  onChange(value: V): void;
  /** What is being chosen; read by a screen reader, not drawn. */
  label: string;
  /** No choice can be made: faded, and says so. */
  disabled?: boolean;
  /** T-1955: each option keeps its own spoken name on a phone, without the group's in front of it. */
  plainNames?: boolean;
}

/** What react-native-web hands `onKeyDown`, which React Native's own types do not have. */
interface WebKey {
  key: string;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  preventDefault(): void;
  currentTarget: { parentElement: { querySelectorAll(selector: string): ArrayLike<{ focus(): void }> } | null };
}

export function SegmentedControl<V extends string>({ options, value, onChange, label, disabled = false, plainNames = false }: SegmentedControlProps<V>) {
  const th = useTheme();
  const locale = useLocale();
  const web = Platform.OS === 'web';
  const webDirection = web ? { direction: isRtl(locale) ? ('rtl' as const) : ('ltr' as const) } : null;
  const tabStop = options.some((o) => o.value === value) ? value : options[0]?.value;
  const onKey = (from: number) => (e: WebKey) => {
    // With one of these held the key is the browser's: back, forward, a tab.
    if (disabled || e.altKey || e.ctrlKey || e.metaKey) return;
    const onward = isRtl(locale) ? 'ArrowLeft' : 'ArrowRight';
    const back = isRtl(locale) ? 'ArrowRight' : 'ArrowLeft';
    const step = e.key === onward || e.key === 'ArrowDown' ? 1 : e.key === back || e.key === 'ArrowUp' ? -1 : 0;
    // Enter is Pressable's own; Space it takes for a button only.
    if (step === 0 && e.key !== ' ') return;
    e.preventDefault();
    const to = (from + step + options.length) % options.length;
    e.currentTarget.parentElement?.querySelectorAll('[role="radio"]')[to]?.focus();
    const next = options[to];
    if (next && next.value !== value) onChange(next.value);
  };
  return (
    <View
      accessibilityRole="radiogroup"
      {...(web ? { accessibilityLabel: label } : {})}
      style={[styles.track, { backgroundColor: th.color.segment.track, borderRadius: th.radius.segment, padding: th.space[1], gap: th.space[1], opacity: disabled ? 0.4 : 1 }, webDirection]}
    >
      {options.map((o, i) => {
        const on = o.value === value;
        const name = o.accessibilityLabel ?? o.label;
        return (
          <Pressable
            key={o.value}
            accessibilityRole="radio"
            accessibilityLabel={web || plainNames ? name : `${label}, ${name}`}
            {...(web ? ({ tabIndex: o.value === tabStop ? 0 : -1, onKeyDown: onKey(i) } as object) : {})}
            accessibilityState={{ checked: on, disabled }}
            aria-checked={on}
            aria-disabled={disabled}
            disabled={disabled}
            onPress={() => {
              if (!on) onChange(o.value);
            }}
            testID={o.testID}
            style={[styles.segment, { minHeight: th.size.touch, minWidth: th.size.touch, paddingHorizontal: th.space[4], paddingVertical: th.space[2], borderRadius: th.radius.segmentThumb }, on ? { backgroundColor: th.color.segment.thumb } : null]}
          >
            <Txt variant="label" style={[styles.label, on ? null : { color: th.color.segment.text }]}>
              {o.label}
            </Txt>
          </Pressable>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  track: { flexDirection: 'row', flexWrap: 'wrap', alignSelf: 'center', justifyContent: 'center', maxWidth: '100%' },
  segment: { flexGrow: 1, flexShrink: 1, alignItems: 'center', justifyContent: 'center' },
  label: { textAlign: 'center' },
});
