// M28 eSIM usage of one order: data meter, days left, when it was last read, the install steps again and another plan.
// Edge: low data, expiring, expired, not read by the provider yet, not ready or not bought, no such order.
import { useEffect } from 'react';
import { View } from 'react-native';
import { Banner, Button, Card, Screen, Skeleton, Txt } from '../../../src/components/index.ts';
import { intlLocale, t, useLocale } from '../../../src/i18n.ts';
import { useStore } from '../../../src/model.ts';
import { finish, useParams, useRouter } from '../../../src/navigation.ts';
import { useTheme } from '../../../src/theme.ts';
import { useEsimModel } from '../esim.tsx';
import type { EsimModel } from '../esim.model.ts';

export default function EsimUsageScreen() {
  const params = useParams();
  return <EsimUsageView model={useEsimModel()} orderId={params['order'] ?? ''} />;
}

export function EsimUsageView({ model, orderId }: { model: EsimModel; orderId: string }) {
  const s = useStore(model.store);
  const locale = useLocale();
  const th = useTheme();
  const router = useRouter();
  useEffect(() => void model.loadUsage(orderId), [model, orderId]);
  const u = s.usage;
  const order = s.usageOrder;
  const state = order?.state;
  // A skeleton only while reading (T-1964): a read that failed has "Try again" and a way to the club.
  const footer = order ? (
    <>
      <Button label={t('usage.buyAnother', locale)} onPress={model.buyAnother} testID="usage-buy-another" />
      {state === 'charged' || state === 'fulfilling' || state === 'fulfilled' ? <Button label={t('esim.late.install', locale)} variant="secondary" onPress={() => model.openOrder(order.id)} testID="usage-install" /> : null}
    </>
  ) : s.status === 'error' ? (
    <Button label={t('common.back', locale)} variant="secondary" onPress={() => finish(router, '/club')} testID="usage-back" />
  ) : undefined;
  return (
    <Screen title={t('usage.title', locale)} testID="screen-esim-usage" footer={footer}>
      {s.status === 'idle' || s.status === 'loading' ? <Skeleton /> : null}
      {s.error ? <Banner tone="warning" body={t(s.error, locale)} action={{ label: t('common.retry', locale), onPress: () => void model.loadUsage(orderId) }} /> : null}
      {state === 'fulfilled' && !u ? <Txt tone="secondary">{t('usage.pending', locale)}</Txt> : null}
      {state === 'created' || state === 'charged' || state === 'fulfilling' ? <Txt tone="secondary">{t('install.preparing', locale)}</Txt> : null}
      {state === 'failed' || state === 'refunded' ? <Banner tone="warning" body={t('install.notBought.title', locale)} /> : null}
      {u?.expired ? <Banner tone="danger" title={t('usage.expired.title', locale)} body={t('usage.expired.body', locale)} testID="usage-expired" /> : null}
      {u?.low ? <Banner tone="warning" title={t('usage.low.title', locale)} body={t('usage.low.body', locale)} testID="usage-low" /> : null}
      {u?.expiring && !u.low ? <Banner tone="warning" title={t('usage.expiring.title', locale)} body={t('usage.expiring.body', locale, { days: u.daysLeft })} testID="usage-expiring" /> : null}
      {u ? (
        <Card testID="usage-meter">
          <Txt variant="title2" tabular>
            {t('usage.remaining', locale, { gb: u.remainingGb, total: u.totalGb })}
          </Txt>
          <View accessibilityRole="progressbar" accessibilityLabel={t('usage.meter', locale)} accessibilityValue={{ min: 0, max: 100, now: u.pctLeft }} style={{ height: 12, borderRadius: th.radius.full, backgroundColor: th.color.bg.sunken, overflow: 'hidden' }}>
            <View style={{ width: `${u.pctLeft}%`, height: '100%', backgroundColor: u.expired ? th.color.status.danger : u.low ? th.color.status.warning : th.color.action.primary }} />
          </View>
          <Txt tone="secondary">{u.expired ? t('usage.expired', locale) : u.daysLeft === 0 ? t('usage.expiresToday', locale) : t('usage.daysLeft', locale, { days: u.daysLeft })}</Txt>
          {u.polledAt ? (
            <Txt variant="caption" tone="secondary">
              {t('usage.lastRead', locale, { when: new Date(u.polledAt).toLocaleString(intlLocale(locale), { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) })}
            </Txt>
          ) : null}
        </Card>
      ) : null}
    </Screen>
  );
}
