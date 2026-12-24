// Buttons from the component library (T-1941): primary / secondary / tertiary (the quiet one) / destructive (the
// danger one) / quietDanger. 58 high, 44 for the quiet one and 48 for the quiet danger one, always as a minimum
// and never a fixed height, so a scaled label still fits.
import { ActivityIndicator, Pressable, StyleSheet, useWindowDimensions, View, type ViewStyle } from 'react-native';
import { fitFontSize, wordsOf } from '../fit-text.ts';
import { useTheme, type Theme } from '../theme.ts';
import { useWholeWords, WHOLE_WORDS } from '../whole-words.ts';
import { MAX_FONT_SCALE, scaledLineHeight, Txt, type TxtProps } from './Txt.tsx';

export type ButtonVariant = 'primary' | 'secondary' | 'tertiary' | 'destructive' | 'quietDanger';

export interface ButtonProps {
  label: string;
  onPress: () => void;
  variant?: ButtonVariant;
  disabled?: boolean;
  loading?: boolean;
  accessibilityLabel?: string;
  accessibilityHint?: string;
  testID?: string;
  /** The label holds amounts and the button has a screen's width: with large text no number is broken (T-1954). */
  wholeNumbers?: boolean;
}

/**
 * For a text with amounts in it, on a line of `room` points: a browser is told not to break a word and is measured, and with
 * large text the size is one at which the longest word fits, never below the usual size on the screen (T-1954). Words may
 * still go to the next line.
 */
export function useWholeNumbers(on: boolean, text: string, variant: 'button' | 'callout', room: number): Partial<Pick<TxtProps, 'ref' | 'style'>> {
  const th = useTheme();
  const { fontScale } = useWindowDimensions();
  const ref = useWholeWords();
  if (!on) return {};
  const type = th.typography[variant];
  const min = Math.ceil(type.fontSize / Math.min(Math.max(fontScale, 1), MAX_FONT_SCALE));
  const size = Math.min(...wordsOf(text).map((word) => fitFontSize({ text: word, base: type.fontSize, width: room, fontScale, min })));
  const smaller = size < type.fontSize ? { fontSize: size, lineHeight: scaledLineHeight(Math.ceil((size * type.lineHeight) / type.fontSize), fontScale) } : null;
  return { ref, style: [styles.line, styles.figures, smaller, WHOLE_WORDS] };
}

function look(th: Theme, variant: ButtonVariant) {
  const { action, status, text } = th.color;
  switch (variant) {
    case 'primary':
      return { fill: action.primary, tone: 'onAction', ink: text.onAction, minHeight: th.size.button } as const;
    case 'secondary':
      return { fill: action.primarySubtle, tone: 'onSubtle', ink: action.onSubtle, minHeight: th.size.button } as const;
    case 'tertiary':
      return { fill: 'transparent', tone: 'action', ink: action.primary, minHeight: th.size.touch } as const;
    case 'destructive':
      return { fill: status.danger, tone: 'onAction', ink: text.onAction, minHeight: th.size.button } as const;
    case 'quietDanger':
      return { fill: 'transparent', tone: 'danger', ink: status.danger, minHeight: th.space[12] } as const;
  }
}

export function Button({ label, onPress, variant = 'primary', disabled = false, loading = false, accessibilityLabel, accessibilityHint, testID, wholeNumbers = false }: ButtonProps) {
  const th = useTheme();
  const { fill, tone, ink, minHeight } = look(th, variant);
  const inactive = disabled || loading;
  const { width } = useWindowDimensions();
  const whole = useWholeNumbers(wholeNumbers, label, 'button', width - 2 * th.layout.gutter.mobile - 2 * th.space[5]);
  const glow: ViewStyle | null = variant === 'primary' && !disabled ? { boxShadow: th.glow.button } : null;
  // The primary one darkens (or, in dark, lightens) when pressed; the others have no second fill, so they fade.
  const down: ViewStyle = variant === 'primary' ? { backgroundColor: th.color.action.primaryHover } : { opacity: 0.7 };
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      {...(accessibilityHint !== undefined ? { accessibilityHint } : {})}
      accessibilityState={{ disabled: inactive, busy: loading }}
      aria-disabled={inactive}
      aria-busy={loading}
      disabled={inactive}
      onPress={onPress}
      testID={testID}
      style={({ pressed }) => [
        styles.base,
        { minHeight, paddingHorizontal: th.space[5], borderRadius: th.radius.button, backgroundColor: fill, opacity: disabled ? 0.4 : 1 },
        glow,
        pressed ? [down, styles.pressed] : null,
      ]}
    >
      <View style={[styles.content, wholeNumbers ? styles.line : null]}>
        {loading ? <ActivityIndicator accessibilityLabel={label} color={ink} /> : null}
        <Txt {...(whole.ref ? { ref: whole.ref } : {})} variant="button" tone={tone} style={[styles.label, { paddingVertical: th.space[3] }, whole.style, loading ? styles.hidden : null]}>
          {label}
        </Txt>
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  // flexShrink: two buttons side by side share a narrow row and wrap their labels.
  base: { alignSelf: 'stretch', alignItems: 'center', justifyContent: 'center', flexShrink: 1 },
  content: { alignItems: 'center', justifyContent: 'center' },
  label: { textAlign: 'center' },
  // The text has the button's whole width, so that a browser can tell a word that is wider than its line.
  line: { alignSelf: 'stretch' },
  // Figures of one width, which is what `fitFontSize` counts (T-2042).
  figures: { fontVariant: ['tabular-nums'] },
  hidden: { position: 'absolute', opacity: 0 },
  pressed: { transform: [{ scale: 0.98 }] },
});
