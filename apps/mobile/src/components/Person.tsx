// A person on the family and membership screens (T-1955): a pink avatar, a name and, under it, a line about them, as `PersonRow`
// draws one, with no action of its own. The avatar is decoration: the words say who it is.
import { Platform, StyleSheet, View } from 'react-native';
import { isRtl, useLocale } from '../i18n.ts';
import { useTheme } from '../theme.ts';
import { Avatar } from './Avatar.tsx';
import { Txt } from './Txt.tsx';

export interface PersonProps {
  /** Member text or what the funder typed: only its first character is drawn in the avatar. */
  name?: string | undefined;
  title: string;
  subtitle?: string;
  testID: string;
}

export function Person({ name, title, subtitle, testID }: PersonProps) {
  const th = useTheme();
  const locale = useLocale();
  // On native the row mirrors with I18nManager; react-native-web needs the direction.
  const webDirection = Platform.OS === 'web' ? { direction: isRtl(locale) ? ('rtl' as const) : ('ltr' as const) } : null;
  return (
    <View testID={testID} style={[styles.row, { gap: th.space[3] }, webDirection]}>
      <Avatar {...(name ? { name } : {})} tone="pink" testID={`${testID}-avatar`} />
      <View style={styles.text}>
        <Txt variant="headline">{title}</Txt>
        {subtitle ? (
          <Txt variant="caption" tone="secondary">
            {subtitle}
          </Txt>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({ row: { flexDirection: 'row', alignItems: 'center' }, text: { flex: 1 } });
