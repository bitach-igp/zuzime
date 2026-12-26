// Text field from the component library (T-1941): label above, at least 56 high, error below (announced).
// The entry follows the locale's writing direction instead of a physical left or right alignment; an address is `ltr` (T-1759).
import { useState } from 'react';
import { TextInput, View, type TextInputProps } from 'react-native';
import { useTheme } from '../theme.ts';
import { fontStack } from '../font-stack.ts';
import { isRtl, useLocale } from '../i18n.ts';
import { Txt } from './Txt.tsx';

export interface TextFieldProps extends Omit<TextInputProps, 'style'> {
  label: string;
  helper?: string;
  error?: string;
  testID?: string;
  /** What is typed reads left to right in either language, as an email address does. */
  ltr?: boolean;
}

/** The resting border. The border tokens are whole points (1, or 2 for focus and error). */
const REST_BORDER = 1.5;

export function TextField({ label, helper, error, testID, ltr = false, onFocus, onBlur, ...input }: TextFieldProps) {
  const th = useTheme();
  const locale = useLocale();
  const [focused, setFocused] = useState(false);
  const borderColor = error ? th.color.status.danger : focused ? th.color.border.focus : th.color.border.strong;
  const borderWidth = error ? th.borderWidth.error : focused ? th.borderWidth.focus : REST_BORDER;
  return (
    <View style={{ gap: th.space[2] }}>
      <Txt variant="label" nativeID={`${testID ?? label}-label`} style={{ paddingStart: th.space[1] }}>
        {label}
      </Txt>
      <TextInput
        accessibilityLabel={label}
        accessibilityLabelledBy={`${testID ?? label}-label`}
        allowFontScaling
        placeholderTextColor={th.color.text.secondary}
        testID={testID}
        onFocus={(e) => {
          setFocused(true);
          onFocus?.(e);
        }}
        onBlur={(e) => {
          setFocused(false);
          onBlur?.(e);
        }}
        style={{
          minHeight: th.size.field,
          borderRadius: th.radius.md,
          backgroundColor: th.color.bg.surface,
          borderColor,
          borderWidth,
          // The border above is the focus mark; on the web the browser's own ring would cover its colour. With an error
          // the border stays in the danger colour, so focus is a ring outside it, which moves nothing.
          outlineStyle: 'solid',
          outlineWidth: error && focused ? th.borderWidth.focus : 0,
          outlineColor: th.color.border.focus,
          outlineOffset: th.borderWidth.focusOffset,
          // A thicker border takes its extra points from the padding, so the text does not move on focus.
          padding: th.space[4] - (borderWidth - REST_BORDER),
          color: th.color.text.primary,
          fontSize: th.typography.body.fontSize,
          fontFamily: fontStack(locale === 'he' ? th.font.family.hebrew : th.typography.body.fontFamily),
          writingDirection: !ltr && isRtl(locale) ? 'rtl' : 'ltr',
        }}
        {...input}
      />
      {error ? (
        <Txt variant="caption" tone="danger" accessibilityRole="alert" accessibilityLiveRegion="polite">
          {error}
        </Txt>
      ) : helper ? (
        <Txt variant="caption" tone="secondary">
          {helper}
        </Txt>
      ) : null}
    </View>
  );
}
