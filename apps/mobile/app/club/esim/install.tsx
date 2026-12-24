// M27 eSIM install: one tap (iOS 17.4+ / Android), QR for another device, manual activation code. The order is the one named in the
// address, read until it is ready or could not be bought (T-1836).
// Edge: install failed → help; still provisioning → preparing; failed or refunded → what was charged comes back; no such order → plans.
import { useEffect, useState } from 'react';
import { AppState, StyleSheet } from 'react-native';
import { format } from '@zuz/domain';
import { Banner, Button, Card, QrCode, Screen, Skeleton, Txt } from '../../../src/components/index.ts';
import { intlLocale, t, useLocale } from '../../../src/i18n.ts';
import { useStore } from '../../../src/model.ts';
import { useParams } from '../../../src/navigation.ts';
import { useFlowEnd } from '../../../src/flow-end.ts';
import { EsimReceipt, useEsimModel } from '../esim.tsx';
import type { EsimModel } from '../esim.model.ts';

export default function EsimInstallScreen() {
  const params = useParams();
  return <EsimInstallView model={useEsimModel()} orderId={params['order']} />;
}

const front = (state: string | null | undefined) => state !== 'background' && state !== 'inactive';

export function EsimInstallView({ model, orderId }: { model: EsimModel; orderId?: string | undefined }) {
  const s = useStore(model.store);
  const locale = useLocale();
  const [help, setHelp] = useState(false);
  const i = s.install;
  useEffect(() => {
    model.setForeground(front(AppState.currentState));
    model.watch(orderId);
    const sub = AppState.addEventListener('change', (state) => model.setForeground(front(state)));
    return () => {
      sub.remove();
      model.unwatch();
    };
  }, [model, orderId]);
  // After `watch`, which has put what is already known of the order on the screen.
  useEffect(() => model.shown(), [model]);
  // The order is bought by the time this screen shows, so every way out leads to the club (T-1958).
  const leave = useFlowEnd({ href: '/club' });
  const unknown = s.lookup === 'unknown';
  const notBought = s.order?.state === 'failed' || s.order?.state === 'refunded' ? s.order : undefined;
  /** Money is spoken of only where the order read says some was taken. */
  const moneyLine = !notBought
    ? undefined
    : notBought.charged && notBought.charged.minor > 0n
      ? t(notBought.state === 'refunded' ? 'install.notBought.returned' : 'install.notBought.returning', locale, { price: format(notBought.charged, intlLocale(locale)) })
      : t('install.notBought.nothing', locale);
  return (
    <Screen
      title={t('install.title', locale)}
      testID="screen-esim-install"
      footer={
        i ? (
          <>
            {i.oneTap ? <Button label={t('install.oneTap', locale)} accessibilityHint={t('install.oneTap.hint', locale)} onPress={() => void model.installOneTap()} testID="install-one-tap" /> : null}
            <Button label={t('install.done', locale)} variant={i.oneTap ? 'secondary' : 'primary'} onPress={model.installed} testID="install-done" />
            <Button label={t('install.failed.link', locale)} variant="tertiary" onPress={() => setHelp(true)} testID="install-failed-link" />
          </>
        ) : unknown ? (
          <>
            <Button label={t('install.none.plans', locale)} onPress={model.seePlans} testID="install-none-plans" />
            <Button label={t('common.done', locale)} variant="secondary" onPress={leave} testID="flow-done" />
            <Button label={t('install.failed.help', locale)} variant="tertiary" onPress={model.installFailed} testID="install-none-help" />
          </>
        ) : (
          <Button label={t('common.done', locale)} onPress={leave} testID="flow-done" />
        )
      }
    >
      {s.order?.receipt ? <EsimReceipt receipt={s.order.receipt} /> : null}
      {s.readFailed ? <Banner tone="warning" body={t('install.read.failed', locale)} action={{ label: t('common.retry', locale), onPress: () => void model.reread() }} testID="install-read-failed" /> : null}
      {unknown ? (
        <Banner tone="info" title={t('install.none.title', locale)} body={t('install.none.body', locale)} testID="install-none" />
      ) : moneyLine ? (
        <Banner tone="warning" title={t('install.notBought.title', locale)} body={moneyLine} testID="install-not-bought" />
      ) : !i ? (
        <>
          {s.slow ? <Banner tone="info" body={t('install.slow', locale)} testID="install-slow" /> : null}
          {s.order ? <Txt tone="secondary">{t('install.preparing', locale)}</Txt> : null}
          <Skeleton />
        </>
      ) : (
        <>
          {help ? <Banner tone="info" title={t('install.failed.title', locale)} body={t('install.failed.body', locale)} action={{ label: t('install.failed.help', locale), onPress: model.installFailed }} testID="install-help" /> : null}
          {!i.oneTap ? <Banner tone="info" title={t('install.manual.title', locale)} body={t('install.manual.hint', locale)} /> : null}
          <Card>
            <Txt variant="headline">{t('install.qr.title', locale)}</Txt>
            <Txt tone="secondary">{t('install.qr.hint', locale)}</Txt>
            <QrCode payload={i.lpa} label={t('install.qr.label', locale)} />
          </Card>
          <Card>
            <Txt variant="caption" tone="secondary">
              {t('install.lpa.label', locale)}
            </Txt>
            <Txt tabular selectable style={styles.code} testID="install-lpa">
              {i.lpa}
            </Txt>
            <Button label={t(s.copied ? 'install.lpa.copied' : 'install.lpa.copy', locale)} variant="secondary" onPress={() => void model.copyActivationCode()} testID="install-copy" />
            <Txt variant="caption" tone="secondary">
              {t(i.steps, locale)}
            </Txt>
          </Card>
        </>
      )}
    </Screen>
  );
}

/** An activation code reads left to right in every language. */
const styles = StyleSheet.create({ code: { writingDirection: 'ltr', alignSelf: 'flex-start', maxWidth: '100%' } });
