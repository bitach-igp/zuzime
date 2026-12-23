// Settings, "My referral code" (T-1137): the member's active code, the three counts, a share button and "Get a new code" with a confirm
// step. See referral.model.ts. The share sheet is injected here (React Native `Share`); the view takes a model so tests drive it
// without it. While the flag is off the screen shows one notice and no control.
import { useEffect, useMemo } from 'react';
import { Share, useWindowDimensions, View } from 'react-native';
import { useApi } from '../../src/api.ts';
import { Banner, Button, Card, ListRow, Screen, SectionTitle, Skeleton, Txt } from '../../src/components/index.ts';
import { Words } from '../../src/components/ListRow.tsx';
import { t, useLocale } from '../../src/i18n.ts';
import { useStore } from '../../src/model.ts';
import { useTheme } from '../../src/theme.ts';
import { createReferralModel, type ReferralModel } from './referral.model.ts';

export default function ReferralScreen() {
  const api = useApi();
  const locale = useLocale();
  const model = useMemo(() => createReferralModel({ referral: api.referral, share: (message) => Share.share({ message }), locale }), [api, locale]);
  return <ReferralView model={model} />;
}

export function ReferralView({ model }: { model: ReferralModel }) {
  const s = useStore(model.store);
  const locale = useLocale();
  const th = useTheme();
  const { width } = useWindowDimensions();
  useEffect(() => void model.load(), [model]);
  if (s.status === 'off') {
    return (
      <Screen title={t('referral.title', locale)} testID="screen-referral">
        <Banner tone="info" body={t('referral.unavailable', locale)} testID="referral-unavailable" />
      </Screen>
    );
  }
  return (
    <Screen writing={s.busy} title={t('referral.title', locale)} subtitle={t('referral.subtitle', locale)} testID="screen-referral">
      {s.status === 'loading' ? <Skeleton /> : null}
      {s.status === 'error' ? <Banner tone="danger" body={t(s.error ?? 'common.error.generic', locale)} action={{ label: t('common.retry', locale), onPress: () => void model.load() }} testID="referral-load-error" /> : null}
      {s.status === 'ready' && s.error ? <Banner tone="danger" body={t(s.error, locale)} testID="referral-error" /> : null}
      {s.status === 'ready' && s.notice ? <Banner tone="success" body={t(s.notice, locale)} testID="referral-notice" /> : null}
      {s.status === 'ready' && s.code ? (
        <>
          <Card testID="referral-code-card">
            <Txt variant="caption" tone="secondary">
              {t('referral.code.label', locale)}
            </Txt>
            <Words text={s.code} room={width - 2 * th.layout.gutter.mobile - 2 * th.space[4]} whole variant="title1" tabular selectable testID="referral-code" />
            <Button label={t('referral.share', locale)} onPress={() => void model.shareCode()} testID="referral-share" />
          </Card>
          <View style={{ gap: th.space[2] }}>
            <SectionTitle title={t('referral.counts.title', locale)} small />
            <Card testID="referral-counts">
              <ListRow title={t('referral.counts.signUps', locale)} trailing={String(s.signUps)} testID="referral-count-signups" />
              <ListRow title={t('referral.counts.verified', locale)} trailing={String(s.verified)} testID="referral-count-verified" />
              <ListRow title={t('referral.counts.firstTransfer', locale)} trailing={String(s.firstTransfer)} last testID="referral-count-first" />
              <Txt variant="caption" tone="secondary">
                {t('referral.counts.note', locale)}
              </Txt>
            </Card>
          </View>
          {s.confirming ? (
            <Card testID="referral-confirm">
              <Txt variant="headline">{t('referral.rotate.title', locale)}</Txt>
              <Txt tone="secondary">{t('referral.rotate.body', locale)}</Txt>
              <Button label={t('referral.rotate.confirm', locale)} variant="destructive" onPress={() => void model.confirmRotate()} loading={s.busy} testID="referral-confirm-yes" />
              <Button label={t('common.cancel', locale)} variant="tertiary" onPress={model.cancelRotate} testID="referral-confirm-no" />
            </Card>
          ) : (
            <Button label={t('referral.rotate', locale)} variant="secondary" onPress={model.askRotate} testID="referral-rotate" />
          )}
        </>
      ) : null}
      {s.status === 'ready' && !s.code ? (
        <Card testID="referral-none">
          <Txt tone="secondary">{t('referral.none', locale)}</Txt>
          <Button label={t('referral.make', locale)} onPress={() => void model.make()} loading={s.busy} testID="referral-make" />
        </Card>
      ) : null}
    </Screen>
  );
}
