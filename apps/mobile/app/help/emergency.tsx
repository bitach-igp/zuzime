// M32 Emergency: one button that calls the emergency line (T-1856). Without a number, a not-available state (T-1267).
import { useMemo } from 'react';
import { useWindowDimensions } from 'react-native';
import { Banner, Button, Card, Screen } from '../../src/components/index.ts';
import { Words } from '../../src/components/ListRow.tsx';
import { t, useLocale } from '../../src/i18n.ts';
import { useOpener } from '../../src/linking.ts';
import { useStore } from '../../src/model.ts';
import { useTheme } from '../../src/theme.ts';
import { useSupport } from '../../src/support.ts';
import { createEmergencyModel, type EmergencyModel } from './emergency.model.ts';

export default function EmergencyScreen() {
  const opener = useOpener();
  const support = useSupport();
  const model = useMemo(() => createEmergencyModel({ opener, support }), [opener, support]);
  return <EmergencyView model={model} />;
}

export function EmergencyView({ model }: { model: EmergencyModel }) {
  const s = useStore(model.store);
  const locale = useLocale();
  const support = useSupport();
  const th = useTheme();
  const { width } = useWindowDimensions();
  if (!model.available) {
    return (
      <Screen title={t('emergency.title', locale)} testID="screen-emergency">
        <Banner tone="info" body={t('emergency.unavailable', locale)} testID="emergency-unavailable" />
      </Screen>
    );
  }
  // Left to right in either language.
  const phone = `\u2066${support.emergency ?? ''}\u2069`;
  return (
    <Screen
      title={t('emergency.title', locale)}
      subtitle={t('emergency.subtitle', locale)}
      testID="screen-emergency"
      footer={<Button label={t('emergency.button', locale)} variant="destructive" onPress={() => void model.callForHelp()} testID="emergency-call" />}
    >
      {s.dialFailed ? <Banner tone="danger" body={t('emergency.dialFailed', locale, { phone })} testID="emergency-dial-failed" /> : null}
      <Card>
        <Words text={t('emergency.notReady', locale, { phone })} room={width - 2 * th.layout.gutter.mobile - 2 * th.space[4]} variant="title2" testID="emergency-number" />
      </Card>
    </Screen>
  );
}
