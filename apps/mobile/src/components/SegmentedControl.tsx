// One choice of a few, side by side (T-1941). A radio group to a screen reader. A label is never cut: it wraps,
// and segments that do not fit one row go to a second. On native the row mirrors with I18nManager; on
// react-native-web it sets `direction` from the locale.
import { Platform, Pressable, StyleSheet, View } from 'react-native';
import { useLocale } from '../i18n.ts';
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
}

export function SegmentedControl<V extends string>({ options, value, onChange, label }: SegmentedControlProps<V>) {
  const th = useTheme();
  const locale = useLocale();
  const webDirection = Platform.OS === 'web' ? { direction: locale === 'he' ? ('rtl' as const) : ('ltr' as const) } : null;
  return (
    <View
      accessibilityRole="radiogroup"
      accessibilityLabel={label}
      style={[styles.track, { backgroundColor: th.color.segment.track, borderRadius: th.radius.segment, padding: th.space[1], gap: th.space[1] }, webDirection]}
    >
      {options.map((o) => {
        const on = o.value === value;
        return (
          <Pressable
            key={o.value}
            accessibilityRole="radio"
            accessibilityLabel={o.accessibilityLabel ?? o.label}
            accessibilityState={{ checked: on }}
            aria-checked={on}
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
