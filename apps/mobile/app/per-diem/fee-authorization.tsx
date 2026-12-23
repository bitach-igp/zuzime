// Monthly fee authorization screen (T-1528, ADR-019 decision 5, owner decision F8), route /per-diem/fee-authorization?id=<enrolmentId>.
// Laid out like the T-0062 consent from existing components and tokens only: the full agreement as plain text (never markup or links),
// the other language one tap away, an "I have read and agree" toggle that starts off, then Authorize (the passkey step-up is taken by the
// SDK). While the screen shows a live authorization: when it was authorized and Withdraw, which asks first. T-1538: with billing.monthlyFee off and an
// authorization live, the read answers the withdraw-only body and the screen offers Withdraw only (nothing can be granted). Records a consent; moves no money.
import { useEffect, useMemo } from 'react';
import { uuidv7 } from '@zuz/domain';
import { useApi } from '../../src/api.ts';
import { Banner, Button, Card, EmptyState, Screen, Skeleton, Toggle, Txt } from '../../src/components/index.ts';
import { intlLocale, t, useLocale } from '../../src/i18n.ts';
import { useStore } from '../../src/model.ts';
import { useParams } from '../../src/navigation.ts';
import { fmt } from '../(tabs)/home.model.ts';
import { createFeeAuthorizationModel, type FeeAuthorizationModel } from './fee-authorization.model.ts';

export default function FeeAuthorizationScreen() {
  const api = useApi();
  const locale = useLocale();
  const id = useParams()['id'];
  // Spelled out in full so Expo inlines it (as `legalBuild` does).
  const isProd = process.env.EXPO_PUBLIC_APP_ENV === 'prod';
  const model = useMemo(() => createFeeAuthorizationModel({ feeAuthorization: api.feeAuthorization, enrolmentId: id, locale, newKey: uuidv7, ...(isProd ? { isProd } : {}) }), [api, id, locale, isProd]);
  return <FeeAuthorizationView model={model} />;
}

export function FeeAuthorizationView({ model }: { model: FeeAuthorizationModel }) {
  const s = useStore(model.store);
  const locale = useLocale();
  useEffect(() => void model.load(), [model]);
  const title = t('feeAuth.title', locale);

  if (s.mode === 'loading') {
    return (
      <Screen writing={s.busy} title={title} testID="screen-fee-auth">
        <Skeleton />
      </Screen>
    );
  }
  if (s.mode === 'withdrawn') {
    return (
      <Screen writing={s.busy} title={title} testID="screen-fee-auth-withdrawn">
        <EmptyState title={title} body={t('feeAuth.withdrawn', locale)} />
      </Screen>
    );
  }
  if (s.mode === 'withdrawOnly' && s.summary) return <WithdrawOnly model={model} />;
  if (s.mode === 'off' || s.mode === 'missing' || !s.agreement) {
    if (s.mode === 'error') {
      return (
        <Screen writing={s.busy} title={title} testID="screen-fee-auth-error" footer={<Button label={t('feeAuth.retry', locale)} onPress={() => void model.load()} testID="fee-auth-retry" />}>
          <Banner tone="danger" body={t(s.error ?? 'feeAuth.error', locale)} testID="fee-auth-error" />
        </Screen>
      );
    }
    return (
      <Screen writing={s.busy} title={title} testID="screen-fee-auth-off">
        <EmptyState title={title} body={t('feeAuth.off', locale)} />
      </Screen>
    );
  }

  const a = s.agreement;
  const other = s.shown === 'en' ? 'he' : 'en';
  const feeLine = a.fee.minor === 0n ? t('feeAuth.noFee', locale) : t('feeAuth.fee', locale, { amount: fmt(a.fee, locale) });
  const grantedOn = s.live ? new Date(s.live.grantedAt).toLocaleDateString(intlLocale(locale), { day: 'numeric', month: 'long', year: 'numeric' }) : undefined;

  return (
    <Screen writing={s.busy} title={title} testID="screen-fee-auth">
      {s.placeholder ? <Banner tone="warning" body={t('feeAuth.draft', locale)} testID="fee-auth-draft" /> : null}
      {s.changed ? <Banner tone="info" body={t('feeAuth.changed', locale)} testID="fee-auth-changed" /> : null}
      {s.error ? <Banner tone="danger" body={t(s.error, locale)} testID="fee-auth-error" /> : null}
      <Txt tone="secondary">{t('feeAuth.intro', locale)}</Txt>
      <Txt variant="headline" testID="fee-auth-fee">
        {feeLine}
      </Txt>
      <Card>
        <Txt variant="headline">{a.title[s.shown]}</Txt>
        <Txt testID="fee-auth-body">{a.body[s.shown]}</Txt>
      </Card>
      <Button label={t(`feeAuth.read.${other}`, locale)} variant="secondary" onPress={() => model.showLanguage(other)} testID="fee-auth-language" />
      {s.live && grantedOn ? (
        <>
          <Txt testID="fee-auth-live">{t('feeAuth.live', locale, { date: grantedOn })}</Txt>
          {s.confirmingRevoke ? (
            <Card>
              <Txt variant="headline">{t('feeAuth.revoke.title', locale)}</Txt>
              <Txt tone="secondary">{t('feeAuth.revoke.body', locale)}</Txt>
              <Button label={t('feeAuth.revoke.confirm', locale)} onPress={() => void model.confirmRevoke()} loading={s.busy} testID="fee-auth-revoke-confirm" />
              <Button label={t('feeAuth.revoke.cancel', locale)} variant="secondary" onPress={model.cancelRevoke} disabled={s.busy} testID="fee-auth-revoke-cancel" />
            </Card>
          ) : (
            <Button label={t('feeAuth.revoke', locale)} variant="secondary" onPress={model.revoke} testID="fee-auth-revoke" />
          )}
        </>
      ) : (
        <>
          <Txt tone="secondary" testID="fee-auth-none">
            {t('feeAuth.none', locale)}
          </Txt>
          {s.canAuthorize ? (
            <>
              <Toggle label={t('feeAuth.agree', locale)} value={s.agreed} onChange={model.setAgreed} testID="fee-auth-agree" />
              <Button label={t('feeAuth.authorize', locale)} onPress={() => void model.authorize()} loading={s.busy} disabled={!s.agreed} testID="fee-auth-authorize" />
            </>
          ) : null}
        </>
      )}
    </Screen>
  );
}

/** T-1538: `billing.monthlyFee` is off and an authorization is live: the summary, when it was authorized, and Withdraw. Nothing can be granted. */
function WithdrawOnly({ model }: { model: FeeAuthorizationModel }) {
  const s = useStore(model.store);
  const locale = useLocale();
  const a = s.summary;
  if (!a || !s.live) return null;
  const feeLine = a.fee.minor === 0n ? t('feeAuth.noFee', locale) : t('feeAuth.fee', locale, { amount: fmt(a.fee, locale) });
  const grantedOn = new Date(s.live.grantedAt).toLocaleDateString(intlLocale(locale), { day: 'numeric', month: 'long', year: 'numeric' });
  return (
    <Screen writing={s.busy} title={t('feeAuth.title', locale)} testID="screen-fee-auth">
      {s.error ? <Banner tone="danger" body={t(s.error, locale)} testID="fee-auth-error" /> : null}
      <Txt tone="secondary">{t('feeAuth.withdrawOnlyIntro', locale)}</Txt>
      <Card>
        <Txt variant="headline">{a.title[locale]}</Txt>
        <Txt testID="fee-auth-fee">{feeLine}</Txt>
      </Card>
      <Txt testID="fee-auth-live">{t('feeAuth.live', locale, { date: grantedOn })}</Txt>
      {s.confirmingRevoke ? (
        <Card>
          <Txt variant="headline">{t('feeAuth.revoke.title', locale)}</Txt>
          <Txt tone="secondary">{t('feeAuth.revoke.body', locale)}</Txt>
          <Button label={t('feeAuth.revoke.confirm', locale)} onPress={() => void model.confirmRevoke()} loading={s.busy} testID="fee-auth-revoke-confirm" />
          <Button label={t('feeAuth.revoke.cancel', locale)} variant="secondary" onPress={model.cancelRevoke} disabled={s.busy} testID="fee-auth-revoke-cancel" />
        </Card>
      ) : (
        <Button label={t('feeAuth.revoke', locale)} variant="secondary" onPress={model.revoke} testID="fee-auth-revoke" />
      )}
    </Screen>
  );
}
