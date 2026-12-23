// The profile step after sign-up (T-1102) and, reused, the Settings screen: category, program, Israel connection.
// The member's text is shown only as text. No fixed heights, start/end edges only, so it mirrors in Hebrew and grows
// with Dynamic Type. See profile.model.ts for the rules (no skip while the flag is on; skipped silently when it is off).
import { useEffect, useMemo } from 'react';
import { View } from 'react-native';
import { useApi } from '../../src/api.ts';
import { Banner, Button, Card, ListRow, Screen, SectionTitle, Skeleton, TextField, Txt } from '../../src/components/index.ts';
import { t, useLocale } from '../../src/i18n.ts';
import { useStore } from '../../src/model.ts';
import { useParams, useRouter } from '../../src/navigation.ts';
import { useSeenStore } from '../../src/seen-store.ts';
import { useSession } from '../../src/session.ts';
import { useTheme } from '../../src/theme.ts';
import { createProfileGate } from '../intent.model.ts';
import { partyIdOf } from '../pay/pay.model.ts';
import { CATEGORIES, categoryCopy, CONNECTION_MAX, createProfileModel, PROGRAM_MAX, type ProfileModel } from './profile.model.ts';

/** Route component: `?returnTo=` is where the member was going. */
export default function ProfileScreen() {
  const api = useApi();
  const router = useRouter();
  const returnTo = useParams()['returnTo'];
  const account = partyIdOf(useSession().accessToken());
  const seen = useSeenStore();
  const model = useMemo(() => createProfileModel({ profile: api.recipientProfile, router, context: 'onboarding', returnTo, gate: createProfileGate({ store: seen, accountId: account }) }), [api, router, returnTo, account, seen]);
  return <ProfileView model={model} context="onboarding" />;
}

export function ProfileView({ model, context }: { model: ProfileModel; context: 'onboarding' | 'settings' }) {
  const s = useStore(model.store);
  const locale = useLocale();
  const th = useTheme();
  useEffect(() => void model.load(), [model]);
  const title = t(context === 'onboarding' ? 'profile.title' : 'profile.settings.title', locale);
  const footer =
    s.mode === 'ready' ? (
      <>
        <Button label={t(context === 'onboarding' ? 'profile.continue' : 'profile.save', locale)} onPress={() => void model.save()} loading={s.busy} disabled={!model.canContinue()} testID="profile-save" />
        {s.canSkip ? <Button label={t('profile.continueWithout', locale)} variant="tertiary" onPress={model.continueWithout} testID="profile-continue-without" /> : null}
      </>
    ) : undefined;

  if (s.mode === 'loading' || s.mode === 'done') {
    return (
      <Screen title={title} testID={`screen-profile-${context}`}>
        <Skeleton />
      </Screen>
    );
  }
  if (s.mode === 'unavailable') {
    return (
      <Screen title={title} testID={`screen-profile-${context}`}>
        <Txt tone="secondary" testID="profile-unavailable">
          {t('profile.unavailable', locale)}
        </Txt>
      </Screen>
    );
  }
  if (s.mode === 'error') {
    return (
      <Screen title={title} testID={`screen-profile-${context}`} {...(context === 'onboarding' ? { footer: <Button label={t('profile.continueWithout', locale)} variant="tertiary" onPress={model.continueWithout} testID="profile-continue-without" /> } : {})}>
        <Banner tone="warning" body={t(s.error ?? 'profile.error.generic', locale)} action={{ label: t('common.retry', locale), onPress: () => void model.load() }} testID="profile-load-error" />
      </Screen>
    );
  }
  return (
    <Screen writing={s.busy} title={title} {...(context === 'onboarding' ? { subtitle: t('profile.subtitle', locale) } : {})} testID={`screen-profile-${context}`} {...(footer ? { footer } : {})}>
      {s.notice ? <Banner tone="success" body={t(s.notice, locale)} testID="profile-notice" /> : null}
      {s.error ? <Banner tone="danger" body={t(s.error, locale)} action={{ label: t('common.retry', locale), onPress: () => void model.save() }} testID="profile-error" /> : null}
      <View style={{ gap: th.space[2] }}>
        <SectionTitle title={t('profile.category.label', locale)} small />
        <Card>
          {CATEGORIES.map((c) => (
            <ListRow key={c} title={t(categoryCopy(c), locale)} selected={s.category === c} onPress={() => model.setCategory(c)} accessibilityLabel={t(categoryCopy(c), locale)} testID={`profile-category-${c}`} />
          ))}
        </Card>
        {s.problem === 'category' ? (
          <Txt variant="caption" tone="danger" accessibilityRole="alert" accessibilityLiveRegion="polite">
            {t('profile.problem.category', locale)}
          </Txt>
        ) : null}
      </View>
      {/* The member's own text: held and shown as plain text, one line. */}
      <TextField label={t('profile.program.label', locale)} helper={t('profile.program.helper', locale)} value={s.program} onChangeText={model.setProgram} maxLength={PROGRAM_MAX} {...(s.problem === 'program' ? { error: t('profile.problem.program', locale) } : {})} testID="profile-program" />
      <TextField label={t('profile.connection.label', locale)} helper={t('profile.connection.helper', locale)} value={s.israelConnection} onChangeText={model.setIsraelConnection} maxLength={CONNECTION_MAX} {...(s.problem === 'israelConnection' ? { error: t('profile.problem.israelConnection', locale) } : {})} testID="profile-connection" />
      <Txt variant="caption" tone="secondary" testID="profile-count">
        {t('profile.connection.count', locale, { count: model.count(), max: CONNECTION_MAX })}
      </Txt>
    </Screen>
  );
}
