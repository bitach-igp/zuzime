// Status badge (T-1941): 12 on 16, at least 20 high, radius sm, on a tint fill with its ink. There is no red tint,
// so danger keeps the status pair.
import { View } from 'react-native';
import { useTheme } from '../theme.ts';
import { Txt } from './Txt.tsx';

export type BadgeTone = 'success' | 'warning' | 'danger' | 'neutral' | 'brand';

export function Badge({ label, tone = 'neutral', testID }: { label: string; tone?: BadgeTone; testID?: string }) {
  const th = useTheme();
  const { tint, status, bg, text } = th.color;
  const { fill, ink } = {
    success: tint.green,
    warning: tint.orange,
    brand: tint.blue,
    danger: { fill: status.dangerSubtle, ink: status.danger },
    neutral: { fill: bg.sunken, ink: text.secondary },
  }[tone];
  return (
    <View testID={testID} style={{ alignSelf: 'flex-start', minHeight: 20, paddingHorizontal: th.space[2], borderRadius: th.radius.sm, backgroundColor: fill, justifyContent: 'center' }}>
      <Txt variant="micro" style={{ color: ink }}>
        {label}
      </Txt>
    </View>
  );
}
