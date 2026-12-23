// An icon on a tint (T-1942): 40 points with radius 14, or small, 36 with radius 12; the icon is 20 points. Decorative,
// as the icon is: what the tile stands for is said by the text beside it.
import { View } from 'react-native';
import { useTheme } from '../theme.ts';
import { Icon, type IconName } from './Icon.tsx';

export type TileTint = 'blue' | 'green' | 'orange' | 'pink';

export interface IconTileProps {
  name: IconName;
  tint: TileTint;
  small?: boolean;
  testID?: string;
}

export function IconTile({ name, tint, small = false, testID }: IconTileProps) {
  const th = useTheme();
  const { fill, ink } = th.color.tint[tint];
  const side = small ? th.size.tileSm : th.size.tile;
  return (
    <View testID={testID} style={{ width: side, height: side, borderRadius: small ? th.radius.tileSm : th.radius.tile, backgroundColor: fill, alignItems: 'center', justifyContent: 'center' }}>
      <Icon name={name} size={th.icon.size.md} color={ink} />
    </View>
  );
}
