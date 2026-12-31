// "Funding details" (T-1759): the member's own contact details. See funding-details.model.ts. Nothing links here until T-1760.
import { useEffect, useMemo } from 'react';
import { Platform, View } from 'react-native';
import { subjectOf, useApi } from '../../src/api.ts';
import { Banner, Button, Card, Screen, Skeleton, TextField, Txt } from '../../src/components/index.ts';
import { isRtl, t, useLocale, type CopyKey } from '../../src/i18n.ts';
import { useStore } from '../../src/model.ts';
import { useParams, useRouter } from '../../src/navigation.ts';
import { useSession } from '../../src/session.ts';
import { useTheme } from '../../src/theme.ts';
import { createFundingDetailsModel, type DetailsField, type FundingDetailsModel } from './funding-details.model.ts';

export default function FundingDetailsScreen() {
  const api = useApi();
  const router = useRouter();
  const session = useSession();
  const returnTo = useParams()['returnTo'];
  const model = useMemo(
    () => createFundingDetailsModel({ fundingDetails: api.fundingDetails, router, returnTo, account: () => subjectOf(session.accessToken()) ?? (session.accessToken() === undefined ? undefined : 'signed-in') }),
    [api, router, returnTo, session],
  );
  return <FundingDetailsView model={model} />;
}

const DATE_PARTS = [
  ['day', 'fundingDetails.day', 2, 'birthdate-day'],
  ['month', 'fundingDetails.month', 2, 'birthdate-month'],
  ['year', 'fundingDetails.year', 4, 'birthdate-year'],
] as const;

export function FundingDetailsView({ model }: { model: FundingDetailsModel }) {
  const s = useStore(model.store);
  const locale = useLocale();
  const th = useTheme();
  useEffect(() => {
    void model.load();
    // Leaving the screen, which a session that ends does too, forgets what it held.
    return () => model.clear();
  }, [model]);
  const problem = (field: DetailsField) => (s.problems.includes(field) ? t(`fundingDetails.problem.${field}` as CopyKey, locale) : undefined);
  const error = (field: DetailsField) => {
    const text = problem(field);
    return text ? { error: text } : {};
  };
  // On native the row mirrors with I18nManager; react-native-web needs `dir`.
  const webDirection: object = Platform.OS === 'web' ? { dir: isRtl(locale) ? 'rtl' : 'ltr' } : {};
  const dobProblem = problem('dateOfBirth');
  return (
    <Screen writing={s.saving} title={t('fundingDetails.title', locale)} subtitle={t('fundingDetails.why', locale)} testID="screen-funding-details">
      {s.status === 'loading' || s.status === 'idle' ? <Skeleton /> : null}
      {s.notice ? <Banner tone="success" body={t(s.notice, locale)} testID="funding-details-notice" /> : null}
      {s.error ? <Banner tone="danger" body={t(s.error, locale)} action={{ label: t('common.retry', locale), onPress: () => void model.retry() }} testID="funding-details-error" /> : null}
      {s.status === 'ready' ? (
        <Card>
          <TextField label={t('fundingDetails.first', locale)} value={s.firstName} onChangeText={(v) => model.set('firstName', v)} autoComplete="given-name" textContentType="givenName" maxLength={80} {...error('firstName')} testID="funding-details-first" />
          <TextField label={t('fundingDetails.last', locale)} value={s.lastName} onChangeText={(v) => model.set('lastName', v)} autoComplete="family-name" textContentType="familyName" maxLength={80} {...error('lastName')} testID="funding-details-last" />
          <TextField label={t('fundingDetails.email', locale)} value={s.email} onChangeText={(v) => model.set('email', v)} keyboardType="email-address" autoCapitalize="none" autoCorrect={false} autoComplete="email" textContentType="emailAddress" maxLength={254} ltr {...error('email')} testID="funding-details-email" />
          <View style={{ gap: th.space[2] }} testID="funding-details-dob">
            <Txt variant="label" style={{ paddingStart: th.space[1] }}>
              {t('fundingDetails.dob', locale)}
            </Txt>
            <View {...webDirection} style={{ flexDirection: 'row', flexWrap: 'wrap', gap: th.space[2] }} testID="funding-details-date">
              {DATE_PARTS.map(([part, label, length, autoComplete]) => (
                <View key={part} style={{ flexGrow: part === 'year' ? 2 : 1, flexShrink: 1, flexBasis: 0 }}>
                  <TextField label={t(label, locale)} value={s[part]} onChangeText={(v) => model.set(part, v)} keyboardType="number-pad" autoComplete={autoComplete} maxLength={length} testID={`funding-details-${part}`} />
                </View>
              ))}
            </View>
            {dobProblem ? (
              <Txt variant="caption" tone="danger" accessibilityRole="alert" accessibilityLiveRegion="polite">
                {dobProblem}
              </Txt>
            ) : null}
          </View>
          <Button label={t('fundingDetails.save', locale)} onPress={() => void model.save()} loading={s.saving} testID="funding-details-save" />
        </Card>
      ) : null}
    </Screen>
  );
}
