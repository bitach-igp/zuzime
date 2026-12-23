// The title over a part of a screen (T-1942): 18/700 with an optional action at the end, or small, 14/600 secondary,
// over a group of rows. A heading to a screen reader. The row wraps, so a long title or action is never cut.
import { Platform, Pressable, StyleSheet, View } from 'react-native';
import { useLocale } from '../i18n.ts';
import { useTheme } from '../theme.ts';
import { Txt } from './Txt.tsx';

export interface SectionTitleProps {
  title: string;
  small?: boolean;
  action?: { label: string; onPress: () => void; testID?: string };
  testID?: string;
}

export function SectionTitle({ title, small = false, action, testID }: SectionTitleProps) {
  const th = useTheme();
  const locale = useLocale();
  // On native the row mirrors with I18nManager; react-native-web needs the direction.
  const webDirection = Platform.OS === 'web' ? { direction: locale === 'he' ? ('rtl' as const) : ('ltr' as const) } : null;
  return (
    <View testID={testID} style={[styles.row, { columnGap: th.space[3], paddingStart: small ? th.space[1] : 0 }, webDirection]}>
      <Txt variant={small ? 'label' : 'section'} tone={small ? 'secondary' : 'primary'} accessibilityRole="header" style={styles.title}>
        {title}
      </Txt>
      {action ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={action.label}
          onPress={action.onPress}
          testID={action.testID}
          style={({ pressed }) => [styles.action, { minHeight: th.size.touch, minWidth: th.size.touch, opacity: pressed ? 0.7 : 1 }]}
        >
          <Txt variant="label" tone="action">
            {action.label}
          </Txt>
        </Pressable>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between' },
  // The title takes almost all the free space, so the action is at the far edge, and an action wrapped to its own line takes the
  // whole line. No side margin: react-native-web resolves one without the `direction` set above (T-1947).
  title: { flexShrink: 1, flexGrow: 1000 },
  action: { flexGrow: 1, alignItems: 'flex-end', justifyContent: 'center' },
});
