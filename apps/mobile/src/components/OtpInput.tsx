// OTP input: 6 drawn boxes with one transparent TextInput over all of them, so a tap on any box, SMS
// autofill (oneTimeCode / sms-otp) and long-press paste reach the input. The input has focus whenever
// a code can be typed (T-1935). A code is read left to right in every language, so it never mirrors.
import { useCallback, useEffect, useRef, useState, type ComponentRef } from 'react';
import { AccessibilityInfo, Keyboard, Platform, StyleSheet, TextInput, useWindowDimensions, View } from 'react-native';
import { useTheme } from '../theme.ts';
import { MAX_FONT_SCALE, Txt } from './Txt.tsx';

export interface OtpInputProps {
  value: string;
  onChange(code: string): void;
  label: string;
  error?: string;
  /** No code can be typed: the input is read-only and lets the keyboard go. */
  disabled?: boolean;
  /** An answer is awaited: typing changes nothing, and the input keeps focus and the keyboard. */
  busy?: boolean;
  testID?: string;
}

export const OTP_LENGTH = 6;
/** A box's resting line, as a text field's (T-1941). The border tokens are whole points. */
const REST_BORDER = 1.5;

/**
 * The code after a change. The input has no maxLength, because the platforms cut a paste before its
 * spaces and dashes are dropped. A whole code pasted after digits already there replaces them.
 */
export function codeFrom(previous: string, text: string): string {
  const digits = text.replace(/\D/g, '');
  const added = text.startsWith(previous) ? digits.slice(previous.length) : '';
  return (added.length >= OTP_LENGTH ? added : digits).slice(0, OTP_LENGTH);
}

/** Android keeps focus when the keyboard is closed, and focusing a focused input opens nothing: blur first. */
function releaseIfClosed(input: ComponentRef<typeof TextInput> | null) {
  if (Platform.OS === 'android' && input?.isFocused() && !Keyboard.isVisible()) input.blur();
}

export function OtpInput({ value, onChange, label, error, disabled = false, busy = false, testID = 'otp' }: OtpInputProps) {
  const th = useTheme();
  const { fontScale } = useWindowDimensions();
  const input = useRef<ComponentRef<typeof TextInput>>(null);
  // A long-press selection is left alone: moving the caret would close its paste menu.
  const [selecting, setSelecting] = useState(false);
  const digits = Array.from({ length: OTP_LENGTH }, (_, i) => value[i] ?? '');
  const end = value.length;
  const boxWidth = 48 * Math.min(Math.max(fontScale, 1), MAX_FONT_SCALE);

  // Focus on opening and on being enabled again is the platform's (autoFocus, below). This covers what
  // happens to an input that is already there: the answer to a code arrives, or an error appears.
  const before = useRef({ busy, disabled, error });
  useEffect(() => {
    const was = before.current;
    before.current = { busy, disabled, error };
    const failed = error !== undefined && error !== was.error;
    if (failed && Platform.OS === 'ios') AccessibilityInfo.announceForAccessibility(error);
    if (busy || disabled || was.disabled || !(was.busy || failed)) return;
    releaseIfClosed(input.current);
    input.current?.focus();
  }, [busy, disabled, error]);

  const onSelectionChange = useCallback((e: { nativeEvent: { selection: { start: number; end: number } } }) => {
    const { start, end: stop } = e.nativeEvent.selection;
    setSelecting(start !== stop);
    // In a browser a click moves the caret without a render, so it is put back here.
    const node = input.current as unknown as { value?: string; setSelectionRange?(from: number, to: number): void } | null;
    if (start === stop && node?.setSelectionRange && node.value !== undefined && start !== node.value.length) node.setSelectionRange(node.value.length, node.value.length);
  }, []);

  return (
    <View style={{ gap: th.space[2] }}>
      {/* The input carries the label, so a screen reader meets one element. */}
      <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" aria-hidden>
        <Txt variant="label" style={{ paddingStart: th.space[1] }}>
          {label}
        </Txt>
      </View>
      <View style={LTR}>
        <View style={[styles.boxes, { gap: th.space[2] }]} accessibilityElementsHidden importantForAccessibility="no-hide-descendants" aria-hidden>
          {digits.map((d, i) => (
            <View
              key={i}
              style={{
                // Six boxes share a narrow screen: each shrinks from its size at this font scale.
                flexBasis: boxWidth,
                flexShrink: 1,
                minWidth: 0,
                minHeight: th.size.field,
                borderRadius: th.radius.tile,
                backgroundColor: th.color.bg.surface,
                borderWidth: error ? th.borderWidth.error : i === value.length ? th.borderWidth.focus : REST_BORDER,
                borderColor: error ? th.color.status.danger : i === value.length ? th.color.border.focus : th.color.border.strong,
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <Txt variant="title2" tabular>
                {d}
              </Txt>
            </View>
          ))}
        </View>
        <TextInput
          // Made again when it is enabled again, so autoFocus applies then too. A focus() sent with the
          // prop change can reach Android before the input is enabled.
          key={disabled ? 'disabled' : 'enabled'}
          ref={input}
          accessibilityLabel={label}
          {...(value && Platform.OS !== 'web' ? { accessibilityValue: { text: digits.slice(0, end).join(' ') } } : {})}
          testID={testID}
          value={value}
          autoFocus={!disabled}
          editable={!disabled}
          onChangeText={(text) => {
            if (!busy && !disabled) onChange(codeFrom(value, text));
          }}
          onPress={() => releaseIfClosed(input.current)}
          {...(selecting && end > 0 ? {} : { selection: { start: end, end } })}
          onSelectionChange={onSelectionChange}
          keyboardType="number-pad"
          inputMode="numeric"
          textContentType="oneTimeCode"
          autoComplete="sms-otp"
          allowFontScaling
          // Nothing of the input is drawn. caretHidden would also remove Android's long-press paste, so
          // the phones get transparent colours and only the browser hides the caret by that prop.
          caretHidden={Platform.OS === 'web'}
          cursorColor="transparent"
          selectionColor="transparent"
          selectionHandleColor="transparent"
          underlineColorAndroid="transparent"
          style={styles.overlay}
        />
      </View>
      {error ? (
        <Txt variant="caption" tone="danger" accessibilityRole="alert" accessibilityLiveRegion="polite">
          {error}
        </Txt>
      ) : null}
    </View>
  );
}

// Digits read left to right in Hebrew too. Kept out of StyleSheet.create: React Native Web applies
// `direction` but its dev-mode validator rejects it there, and the error toast covers the screen.
const LTR = { direction: 'ltr' } as const;

const styles = StyleSheet.create({
  boxes: { flexDirection: 'row' },
  // Over the boxes and see-through by colour: iOS gives no touches to a view with an opacity near zero.
  overlay: { position: 'absolute', top: 0, bottom: 0, start: 0, end: 0, padding: 0, borderWidth: 0, color: 'transparent', backgroundColor: 'transparent' },
});
