// Text with the type scale from the tokens. Font scaling is always on (Dynamic Type up to 200%);
// no fixed heights anywhere so text reflows. The token line height is scaled with the font, because
// React Native scales the glyphs but not a fixed lineHeight, and a 200% label would clip. Alignment is
// natural (start), so Hebrew sits on the right under native RTL; never a physical left or right.
import type { ComponentProps } from 'react';
import { Platform, Text, useWindowDimensions, type TextProps, type TextStyle } from 'react-native';
import { useTheme, type Theme } from '../theme.ts';
import { useLocale } from '../i18n.ts';
import { fontStack } from '../font-stack.ts';

/** Every style of the app's type scale. */
type Variant = keyof Theme['typography'];
type Tone = 'primary' | 'secondary' | 'disabled' | 'action' | 'danger' | 'success' | 'warning' | 'onAction' | 'onSubtle' | 'heroText' | 'heroLabel';

export interface TxtProps extends TextProps {
  variant?: Variant;
  tone?: Tone;
  tabular?: boolean;
  /** The drawn line, for `useWholeWords` (T-1946). */
  ref?: ComponentProps<typeof Text>['ref'];
}

/** Dynamic Type is honoured up to this multiple. */
export const MAX_FONT_SCALE = 2;

/** The token line height at the device's font scale, capped where the font itself stops growing. */
export function scaledLineHeight(lineHeight: number, fontScale: number): number {
  return Math.ceil(lineHeight * Math.min(Math.max(fontScale, 1), MAX_FONT_SCALE));
}

export function Txt({ variant = 'body', tone = 'primary', tabular = false, style, ...rest }: TxtProps) {
  const th = useTheme();
  const locale = useLocale();
  const { fontScale } = useWindowDimensions();
  const type = th.typography[variant];
  const color =
    tone === 'action' ? th.color.action.primary
    : tone === 'danger' ? th.color.status.danger
    : tone === 'success' ? th.color.status.success
    : tone === 'warning' ? th.color.status.warning
    : tone === 'onSubtle' ? th.color.action.onSubtle
    : tone === 'heroText' ? th.color.hero.text
    : tone === 'heroLabel' ? th.color.hero.label
    : th.color.text[tone];
  const base: TextStyle = {
    fontFamily: fontStack(locale === 'he' ? th.font.family.hebrew : type.fontFamily),
    fontSize: type.fontSize,
    lineHeight: scaledLineHeight(type.lineHeight, fontScale),
    fontWeight: type.fontWeight as TextStyle['fontWeight'],
    color,
    writingDirection: locale === 'he' ? 'rtl' : 'ltr',
    textAlign: 'auto',
    ...('letterSpacing' in type ? { letterSpacing: type.letterSpacing } : {}),
    // The money styles carry tabular figures in the token.
    ...(tabular || 'fontVariant' in type ? { fontVariant: ['tabular-nums'] } : {}),
  };
  // A browser knows nothing of a cap on the text size. The screenshot tool, which imitates large text there, reads it (T-1951).
  const cap = Platform.OS === 'web' && rest.maxFontSizeMultiplier != null ? ({ dataSet: { fontCap: String(rest.maxFontSizeMultiplier) } } as object) : null;
  return <Text allowFontScaling maxFontSizeMultiplier={MAX_FONT_SCALE} style={[base, style]} {...cap} {...rest} />;
}
