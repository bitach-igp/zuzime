// Tab bar (T-0671): a row of tabs along the bottom, each at least 44 points tall, the active one marked with `selected` and the
// brand colour. On native the row mirrors with I18nManager (start/end edges only); on react-native-web it sets `direction` from the locale,
// so the first tab sits at the reading start in both. Each tab is its icon over its label (T-1939); the active one has the heavier icon,
// a bold label and the action colour. The bar keeps its labels above the phone's home bar (T-1943), and they grow with the phone's
// text size to 130% only: five share a 320-point phone, and a larger label would crowd its neighbour. A screen reader has the label whole.
import { Platform, Pressable, StyleSheet, useWindowDimensions, View, type TextStyle } from 'react-native';
import { useLocale } from '../i18n.ts';
import { useInsets } from '../insets';
import { useTheme } from '../theme.ts';
import { Icon, type TabIconName } from './Icon.tsx';
import { scaledLineHeight, Txt } from './Txt.tsx';

export const TAB_LABEL_SCALE = 1.3;

export interface TabItem {
  key: string;
  label: string;
  /** The icon above the label; decorative, hidden from screen readers. */
  icon: TabIconName;
}

export interface TabBarProps {
  items: readonly TabItem[];
  active: string;
  onSelect(key: string): void;
  testID?: string;
}

export function TabBar({ items, active, onSelect, testID }: TabBarProps) {
  const th = useTheme();
  const locale = useLocale();
  const insets = useInsets();
  const { fontScale } = useWindowDimensions();
  const lineHeight = scaledLineHeight(th.typography.micro.lineHeight, Math.min(fontScale, TAB_LABEL_SCALE));
  const webDirection = Platform.OS === 'web' ? { direction: locale === 'he' ? ('rtl' as const) : ('ltr' as const) } : null;
  return (
    <View
      testID={testID}
      accessibilityRole="tablist"
      style={[styles.bar, { backgroundColor: th.color.bg.surface, borderTopWidth: th.borderWidth.default, borderTopColor: th.color.border.default, paddingHorizontal: th.space[2], paddingBottom: insets.bottom }, webDirection]}
    >
      {items.map((t) => {
        const on = t.key === active;
        return (
          <Pressable key={t.key} accessibilityRole="tab" accessibilityLabel={t.label} accessibilityState={{ selected: on }} aria-selected={on} onPress={() => onSelect(t.key)} style={[styles.tab, { minHeight: 44, paddingTop: 10, paddingBottom: th.space[2], gap: th.space[1] }]}>
            <Icon name={on ? `${t.icon}-active` : t.icon} size={th.icon.size.lg} color={on ? th.color.action.primary : th.color.text.secondary} />
            <Txt variant="micro" tone={on ? 'action' : 'secondary'} maxFontSizeMultiplier={TAB_LABEL_SCALE} style={{ lineHeight, textAlign: 'center', fontWeight: String(on ? th.font.weight.bold : th.font.weight.medium) as TextStyle['fontWeight'] }}>
              {t.label}
            </Txt>
          </Pressable>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({ bar: { flexDirection: 'row', alignSelf: 'stretch' }, tab: { flex: 1, alignItems: 'center', justifyContent: 'center' } });
