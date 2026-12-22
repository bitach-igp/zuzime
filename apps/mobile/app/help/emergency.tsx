// M32 Emergency: one button that calls the emergency line (T-1856). Without a number, a not-available state (T-1267).
import { useMemo } from 'react';
import { Banner, Button, Screen, Txt } from '../../src/components/index.ts';
import { t, useLocale } from '../../src/i18n.ts';
import { useOpener } from '../../src/linking.ts';
import { useStore } from '../../src/model.ts';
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
  if (!model.available) {
    return (
      <Screen title={t('emergency.title', locale)} testID="screen-emergency">
        <Banner tone="info" body={t('emergency.unavailable', locale)} testID="emergency-unavailable" />
      </Screen>
    );
  }
  const phone = support.emergency ?? '';
  return (
    <Screen
      title={t('emergency.title', locale)}
      subtitle={t('emergency.subtitle', locale)}
      testID="screen-emergency"
      footer={<Button label={t('emergency.button', locale)} variant="destructive" onPress={() => void model.callForHelp()} testID="emergency-call" />}
    >
      {s.dialFailed ? <Banner tone="danger" body={t('emergency.dialFailed', locale, { phone })} testID="emergency-dial-failed" /> : null}
      <Txt variant="caption" tone="secondary">
        {t('emergency.notReady', locale, { phone })}
      </Txt>
    </Screen>
  );
}
