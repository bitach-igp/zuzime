// An icon (T-1939): a white image from assets/icons, tinted, so it needs no SVG package or native module. It is always
// decorative, hidden from screen readers and never the only name of a control. In Hebrew the icons that point along the
// reading direction are mirrored; no other.
import { Image, type ColorValue } from 'react-native';
import { isRtl, useLocale } from '../i18n.ts';
import { ICONS, type IconName } from './icons.generated.ts';

export type { IconName };

/** A tab's icon: a name that also has the heavier `-active` file. */
export type TabIconName = { [K in IconName]: `${K}-active` extends IconName ? K : never }[IconName];

const MIRRORED: ReadonlySet<IconName> = new Set<IconName>(['chevron-left', 'chevron-right', 'arrow-up-right', 'arrow-down-left', 'tab-pay', 'tab-pay-active']);

export interface IconProps {
  name: IconName;
  /** Width and height, from the tokens. */
  size: number;
  /** From the tokens. */
  color: ColorValue;
  testID?: string;
}

export function Icon({ name, size, color, testID }: IconProps) {
  const mirrored = isRtl(useLocale()) && MIRRORED.has(name);
  return (
    <Image
      testID={testID}
      source={ICONS[name]}
      tintColor={color}
      // Android fades an image in by default; an icon is there at once.
      fadeDuration={0}
      aria-hidden
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[{ width: size, height: size }, mirrored ? { transform: [{ scaleX: -1 }] } : null]}
    />
  );
}
