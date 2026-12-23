// Inline banner (T-1942): subtle fill in the tone, a small icon tile at the start, optional action. The tile is on the
// surface colour, so it stands out on every fill; the icon takes the tone's colour.
import { Platform, StyleSheet, useWindowDimensions, View } from 'react-native';
import { useLocale } from '../i18n.ts';
import { useTheme } from '../theme.ts';
import { Txt } from './Txt.tsx';
import { Button, useWholeNumbers } from './Button.tsx';
import { Icon } from './Icon.tsx';

export type BannerTone = 'warning' | 'danger' | 'success' | 'info';

export interface BannerProps {
  tone: BannerTone;
  title?: string;
  body: string;
  action?: { label: string; onPress: () => void };
  testID?: string;
  /** The body holds amounts and the banner is in a screen's own column: with large text no number is broken (T-1954). */
  wholeNumbers?: boolean;
}

export function Banner({ tone, title, body, action, testID, wholeNumbers = false }: BannerProps) {
  const th = useTheme();
  const locale = useLocale();
  const { width } = useWindowDimensions();
  // Less the gutters, the banner's sides, the icon tile and the gap beside it.
  const whole = useWholeNumbers(wholeNumbers, body, 'callout', width - 2 * th.layout.gutter.mobile - 2 * th.space[4] - th.size.tileSm - th.space[3]);
  // On native the row mirrors with I18nManager; react-native-web needs the direction.
  const webDirection = Platform.OS === 'web' ? { direction: locale === 'he' ? ('rtl' as const) : ('ltr' as const) } : null;
  const ink = tone === 'info' ? th.color.action.onSubtle : th.color.status[tone];
  const fill = tone === 'info' ? th.color.action.primarySubtle : th.color.status[`${tone}Subtle`];
  return (
    <View
      accessibilityRole={tone === 'danger' ? 'alert' : 'summary'}
      accessibilityLiveRegion="polite"
      testID={testID}
      style={[styles.wrap, { backgroundColor: fill, borderRadius: th.radius.button, padding: th.space[4], gap: th.space[3] }, webDirection]}
    >
      <View style={{ width: th.size.tileSm, height: th.size.tileSm, borderRadius: th.radius.tileSm, backgroundColor: th.color.bg.surface, alignItems: 'center', justifyContent: 'center' }}>
        <Icon name={tone === 'success' ? 'check' : 'bell'} size={th.icon.size.md} color={ink} />
      </View>
      <View style={[styles.text, { gap: th.space[2] }]}>
        {title ? <Txt variant="headline">{title}</Txt> : null}
        <Txt {...whole} variant="callout">
          {body}
        </Txt>
        {action ? <Button variant="tertiary" label={action.label} onPress={action.onPress} /> : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({ wrap: { alignSelf: 'stretch', flexDirection: 'row', alignItems: 'flex-start' }, text: { flex: 1 } });
