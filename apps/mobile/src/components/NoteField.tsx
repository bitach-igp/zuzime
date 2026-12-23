// The note of the send and request screens (T-1948): member text the recipient sees as written. The line that says so shows while the
// field has focus or text, so that an empty screen stays quiet; a screen reader has it with the field at all times.
import { useState } from 'react';
import { Platform, View } from 'react-native';
import { t, useLocale } from '../i18n.ts';
import { TextField } from './TextField.tsx';
import { Txt } from './Txt.tsx';

export interface NoteFieldProps {
  value: string;
  onChangeText(text: string): void;
  editable?: boolean;
  testID: string;
}

export function NoteField({ value, onChangeText, editable = true, testID }: NoteFieldProps) {
  const locale = useLocale();
  const [focused, setFocused] = useState(false);
  const help = t('pay.amount.noteHelper', locale);
  const id = `${testID}-help`;
  // react-native-web has no `accessibilityHint`: there the field is described by a line that is not drawn.
  const web = Platform.OS === 'web';
  return (
    <View>
      <TextField
        label={t('pay.amount.note', locale)}
        {...(focused || value ? { helper: help } : {})}
        {...(web ? ({ 'aria-describedby': id } as object) : { accessibilityHint: help })}
        value={value}
        onChangeText={onChangeText}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        editable={editable}
        maxLength={140}
        testID={testID}
      />
      {web ? (
        <Txt nativeID={id} style={{ display: 'none' }}>
          {help}
        </Txt>
      ) : null}
    </View>
  );
}
