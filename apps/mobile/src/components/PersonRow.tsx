// Who the money is for, or is asked from (T-1948): a pink avatar, the name the API gives, "Zuz member" and "Change". With no name it
// says "a Zuz member", never an id or a number. The name is member text: its own run, shown as written. With large text or on a narrow
// phone "Change" goes under the name, as Edit does on Settings.
import { Platform, Pressable, StyleSheet, useWindowDimensions, View } from 'react-native';
import { isRtl, t, useLocale } from '../i18n.ts';
import { useTheme } from '../theme.ts';
import { Avatar } from './Avatar.tsx';
import { Txt } from './Txt.tsx';

export interface PersonRowProps {
  name?: string | undefined;
  /** Absent: no "Change". */
  onChange?: (() => void) | undefined;
  testID: string;
  changeTestID: string;
}

export function PersonRow({ name, onChange, testID, changeTestID }: PersonRowProps) {
  const th = useTheme();
  const locale = useLocale();
  const { width, fontScale } = useWindowDimensions();
  const stacked = fontScale > 1.3 || width < 340;
  // On native the row mirrors with I18nManager; react-native-web needs the direction.
  const webDirection = Platform.OS === 'web' ? { direction: isRtl(locale) ? ('rtl' as const) : ('ltr' as const) } : null;
  const change = onChange ? (
    <Pressable accessibilityRole="button" onPress={onChange} testID={changeTestID} style={({ pressed }) => [styles.change, { minHeight: th.size.touch, minWidth: th.size.touch, opacity: pressed ? 0.7 : 1 }]}>
      <Txt variant="label" tone="action">
        {t('pay.amount.change', locale)}
      </Txt>
    </Pressable>
  ) : null;
  return (
    <View testID={testID} style={[styles.row, { gap: th.space[3], paddingVertical: th.space[3], paddingHorizontal: th.space[4], borderRadius: th.radius.button, backgroundColor: th.color.bg.surface }, webDirection]}>
      <Avatar {...(name ? { name } : {})} tone="pink" />
      <View style={styles.text}>
        <Txt variant="body" style={{ fontWeight: '600' }}>
          {name ? `\u2068${name}\u2069` : t('pay.confirm.aMember', locale)}
        </Txt>
        {name ? (
          <Txt variant="caption" tone="secondary" style={styles.regular}>
            {t('pay.amount.member', locale)}
          </Txt>
        ) : null}
        {stacked ? change : null}
      </View>
      {stacked ? null : change}
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center' },
  text: { flex: 1 },
  regular: { fontWeight: '400' },
  change: { justifyContent: 'center', alignItems: 'flex-start' },
});
