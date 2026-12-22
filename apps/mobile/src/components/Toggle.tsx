// Toggle (51 × 31 track, action.primary when on) with label and hint on the start side.
import { Pressable, StyleSheet, Switch, View } from 'react-native';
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
  return (
    <Pressable accessibilityRole="switch" accessibilityLabel={label} {...(hint !== undefined ? { accessibilityHint: hint } : {})} accessibilityState={{ checked: value, disabled }} aria-checked={value} aria-disabled={disabled} disabled={disabled} onPress={() => onChange(!value)} testID={testID} style={[styles.row, { gap: th.space[3], minHeight: 44, opacity: disabled ? 0.4 : 1 }]}>
      <View style={styles.text}>
        <Txt variant="body">{label}</Txt>
        {hint ? (
          <Txt variant="caption" tone="secondary">
            {hint}
          </Txt>
        ) : null}
      </View>
      <Switch value={value} disabled={disabled} onValueChange={onChange} trackColor={{ true: th.color.action.primary, false: th.color.border.strong }} accessibilityElementsHidden importantForAccessibility="no-hide-descendants" />
    </Pressable>
  );
}

const styles = StyleSheet.create({ row: { flexDirection: 'row', alignItems: 'center' }, text: { flex: 1, gap: 2 } });
