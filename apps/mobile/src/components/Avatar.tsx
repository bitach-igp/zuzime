// A circle that stands for a person (T-1942): the first letter of the name, 44 points or large, 60; the person icon
// with no name. `pink` is another person, not the member. The name is member text and only its first character is
// drawn. Decorative: the name itself, or the control around it, says who it is. It grows with the phone's text size.
import { useWindowDimensions, View } from 'react-native';
import { initialOf } from '../i18n.ts';
import { useTheme } from '../theme.ts';
import { Icon } from './Icon.tsx';
import { scaledLineHeight, Txt } from './Txt.tsx';

export interface AvatarProps {
  name?: string;
  large?: boolean;
  tone?: 'pink';
  testID?: string;
}

export function Avatar({ name, large = false, tone, testID }: AvatarProps) {
  const th = useTheme();
  const { fontScale } = useWindowDimensions();
  const { fill, ink } = tone ? th.color.tint[tone] : th.color.avatar;
  const letter = initialOf(name ?? '');
  const variant = large ? 'title1' : 'button';
  const side = Math.max(large ? th.size.avatarLg : th.size.avatar, scaledLineHeight(th.typography[variant].lineHeight, fontScale));
  return (
    <View
      testID={testID}
      aria-hidden
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={{ minWidth: side, minHeight: side, borderRadius: th.radius.full, backgroundColor: fill, alignItems: 'center', justifyContent: 'center' }}
    >
      {letter ? (
        <Txt variant={variant} style={{ color: ink }}>
          {letter}
        </Txt>
      ) : (
        <Icon name="user-round" size={large ? th.icon.size.lg : th.icon.size.md} color={ink} />
      )}
    </View>
  );
}
