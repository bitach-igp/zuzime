// M19 my code: the member's pay code, with an optional fixed amount. Scanning lives on M13. T-1281: the code is drawn only once
// `p2p.scanCode` reads on. Until then, and when it is off or cannot be read, the screen says how to be paid instead.
import { useEffect } from 'react';
import { Banner, Button, QrCode, Screen, TextField } from '../../src/components/index.ts';
import { t, useLocale } from '../../src/i18n.ts';
import { useStore } from '../../src/model.ts';
import { PerDiemNotice, usePayModel } from './index.tsx';
import { parseAmount, parseQr, type PayModel } from './pay.model.ts';

export default function QrScreen() {
  return <QrView model={usePayModel()} />;
}

export function QrView({ model }: { model: PayModel }) {
  const s = useStore(model.store);
  const locale = useLocale();
  const amount = s.qrAmountText.trim() ? parseAmount(s.qrAmountText, s.currency) : undefined;
  const payload = model.qrPayload();
  useEffect(() => void model.loadCodeUse(), [model]);
  // A session with no member id would make a code with no payee, which nobody can pay: words instead.
  if (!parseQr(payload)) {
    return (
      <Screen title={t('pay.qr.title', locale)} testID="screen-pay-qr">
        <PerDiemNotice model={model} />
        <Banner tone="info" body={t('pay.qr.unavailable', locale)} testID="qr-unavailable" />
      </Screen>
    );
  }
  if (s.codeUse !== 'on') {
    const [body, testID] = s.codeUse === 'off' ? (['pay.qr.off', 'qr-off'] as const) : s.codeUse === 'failed' ? (['pay.qr.unchecked', 'qr-unchecked'] as const) : (['pay.qr.checking', 'qr-checking'] as const);
    return (
      <Screen title={t('pay.qr.title', locale)} testID="screen-pay-qr">
        <PerDiemNotice model={model} />
        <Banner tone="info" body={t(body, locale)} testID={testID} />
        {s.codeUse === 'failed' ? <Button label={t('common.retry', locale)} variant="secondary" onPress={() => void model.loadCodeUse()} testID="qr-retry" /> : null}
      </Screen>
    );
  }
  return (
    <Screen title={t('pay.qr.title', locale)} subtitle={t('pay.qr.body', locale)} testID="screen-pay-qr">
      <PerDiemNotice model={model} />
      <QrCode payload={payload} label={t('pay.qr.label', locale)} copy />
      <TextField label={t('pay.qr.amount', locale)} value={s.qrAmountText} onChangeText={model.setQrAmount} keyboardType="decimal-pad" testID="qr-amount" {...(amount && 'problem' in amount ? { error: t(amount.problem, locale) } : {})} />
    </Screen>
  );
}
