// Toggle (51 × 31 track, action.primary when on) with label and hint on the start side, at the row's type and height
// (T-1942).
import { Platform, Pressable, StyleSheet, Switch, View } from 'react-native';
import { useLocale } from '../i18n.ts';
import { useTheme } from '../theme.ts';
import { Txt } from './Txt.tsx';

export interface ToggleProps {
  label: string;
  hint?: string;
  value: boolean;
  onChange(next: boolean): void;
  disabled?: boolean;
  testID?: string;
}

export function Toggle({ label, hint, value, onChange, disabled = false, testID }: ToggleProps) {
  const th = useTheme();
  const locale = useLocale();
  // On native the row mirrors with I18nManager; react-native-web needs the direction.
  const webDirection = Platform.OS === 'web' ? { direction: locale === 'he' ? ('rtl' as const) : ('ltr' as const) } : null;
  // react-native-web places the knob wrongly right to left, off its track: there the switch is drawn left to right and mirrored (T-1949).
  const webMirrored = Platform.OS === 'web' && locale === 'he' ? { style: { direction: 'ltr' as const, transform: [{ scaleX: -1 }] } } : {};
  return (
    <Pressable accessibilityRole="switch" accessibilityLabel={label} {...(hint !== undefined ? { accessibilityHint: hint } : {})} accessibilityState={{ checked: value, disabled }} aria-checked={value} aria-disabled={disabled} disabled={disabled} onPress={() => onChange(!value)} testID={testID} style={[styles.row, { gap: th.space[3], minHeight: hint ? th.size.rowTwoLine : th.size.row, paddingVertical: th.space[2], opacity: disabled ? 0.4 : 1 }, webDirection]}>
      <View style={styles.text}>
        <Txt variant="body" style={styles.label}>
          {label}
        </Txt>
        {hint ? (
          <Txt variant="caption" tone="secondary" style={styles.hint}>
            {hint}
          </Txt>
        ) : null}
      </View>
      {/* Track and knob from the tokens in every state: react-native-web's own knob is green when on (T-1949). `thumbColor` is both states' on a phone, and the off one on the web. The off knob has its own token: on a dark card one in the card's colour is lost (T-2053). An iPhone paints the off track from `ios_backgroundColor` alone. */}
      <Switch value={value} disabled={disabled} onValueChange={onChange} trackColor={{ true: th.color.action.primary, false: th.color.border.strong }} ios_backgroundColor={th.color.border.strong} thumbColor={value ? th.color.text.onAction : th.color.switch.thumbOff} {...(Platform.OS === 'web' ? { activeThumbColor: th.color.text.onAction } : {})} {...webMirrored} accessibilityElementsHidden importantForAccessibility="no-hide-descendants" />
    </Pressable>
  );
}

const styles = StyleSheet.create({ row: { flexDirection: 'row', alignItems: 'center' }, text: { flex: 1, gap: 2 }, label: { fontWeight: '500' }, hint: { fontWeight: '400' } });
