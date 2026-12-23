// Settings, "Sign-in methods" (T-1920, REQ-AUTH-013): the passkey as the main method, then Apple and Google, each added or removed here. A
// removal asks first; both take the passkey. Every state shown for a provider is what the server last answered.
import { useEffect, useMemo } from 'react';
import { View } from 'react-native';
import { useApi } from '../../src/api.ts';
import { useBrowserSignIn } from '../../src/browser-sign-in.ts';
import { useNow } from '../../src/clock.ts';
import { Banner, Button, Card, ListRow, Screen, Skeleton, Txt } from '../../src/components/index.ts';
import { intlLocale, t, useLocale, type Locale } from '../../src/i18n.ts';
import { useStore } from '../../src/model.ts';
import { useSession } from '../../src/session.ts';
import { useTheme } from '../../src/theme.ts';
import { createSignInMethodsModel, offersAdd, PROVIDER_NAME, shownMethods, type Line, type SignInMethodsModel } from './sign-in-methods.model.ts';

export function useSignInMethodsModel(): SignInMethodsModel {
  const { signInMethods } = useApi();
  const session = useSession();
  const now = useNow();
  const browser = useBrowserSignIn();
  return useMemo(() => createSignInMethodsModel({ signInMethods, session, now, browser }), [signInMethods, session, now, browser]);
}

export default function SignInMethodsScreen() {
  return <SignInMethodsView model={useSignInMethodsModel()} />;
}

const when = (iso: string, locale: Locale): string => new Date(iso).toLocaleString(intlLocale(locale), { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

const words = (line: Line, locale: Locale): string => t(line.key, locale, line.provider ? { provider: PROVIDER_NAME[line.provider] } : {});

export function SignInMethodsView({ model }: { model: SignInMethodsModel }) {
  const s = useStore(model.store);
  const locale = useLocale();
  const th = useTheme();
  useEffect(() => {
    void model.load();
    return () => model.leave();
  }, [model]);

  const shown = shownMethods(s);
  const retry = s.mode === 'error' ? { footer: <Button label={t('common.retry', locale)} onPress={() => void model.load()} testID="signin-methods-retry" /> } : {};
  return (
    <Screen writing={s.busy} title={t('signInMethods.title', locale)} testID="screen-sign-in-methods" {...retry}>
      {s.notice ? <Banner tone="success" body={words(s.notice, locale)} testID="signin-methods-notice" /> : null}
      {s.error ? <Banner tone="danger" body={words(s.error, locale)} testID="signin-methods-error" /> : null}
      {s.holdUntil && shown.some((m) => offersAdd(s, m)) ? <Banner tone="info" body={t('signInMethods.hold', locale, { until: when(s.holdUntil, locale) })} testID="signin-methods-hold" /> : null}
      {s.mode === 'loading' ? <Skeleton /> : null}
      {s.mode === 'ready' || s.mode === 'off' ? (
        <Card>
          <ListRow title={t('signInMethods.passkey', locale)} subtitle={t('signInMethods.passkey.main', locale)} icon={{ name: 'lock', tint: 'blue', small: true }} last testID="signin-methods-passkey" />
          <Txt tone="secondary">{t('signInMethods.about.passkey', locale)}</Txt>
        </Card>
      ) : null}
      {shown.map((m) => {
        const provider = PROVIDER_NAME[m.provider];
        return (
          <Card key={m.provider}>
            <ListRow title={provider} subtitle={t(m.linked ? 'signInMethods.added' : 'signInMethods.notAdded', locale)} icon={{ name: 'link', tint: 'green', small: true }} last testID={`signin-methods-${m.provider}`} />
            {offersAdd(s, m) ? (
              <Button
                label={t('signInMethods.add', locale, { provider })}
                variant="secondary"
                onPress={() => void model.add(m.provider)}
                loading={s.adding === m.provider}
                disabled={s.holdUntil !== undefined || (s.busy && s.adding !== m.provider)}
                testID={`signin-methods-add-${m.provider}`}
              />
            ) : null}
            {m.linked && s.confirming !== m.provider ? (
              <Button label={t('signInMethods.remove', locale, { provider })} variant="secondary" onPress={() => model.askRemove(m.provider)} disabled={s.busy} testID={`signin-methods-remove-${m.provider}`} />
            ) : null}
            {s.confirming === m.provider ? (
              <View testID="signin-methods-confirm" style={{ gap: th.space[3] }}>
                <Txt>{t('signInMethods.remove.ask', locale, { provider })}</Txt>
                <Button label={t('signInMethods.remove.yes', locale, { provider })} variant="destructive" onPress={() => void model.confirmRemove()} loading={s.busy} testID="signin-methods-remove-yes" />
                <Button label={t('common.cancel', locale)} variant="secondary" onPress={model.cancelRemove} disabled={s.busy} testID="signin-methods-remove-no" />
              </View>
            ) : null}
          </Card>
        );
      })}
      {s.mode === 'ready' ? <Txt tone="secondary">{t('signInMethods.about.privacy', locale)}</Txt> : null}
      {s.mode === 'off' ? <Txt tone="secondary" testID="signin-methods-off">{t('signInMethods.off', locale)}</Txt> : null}
    </Screen>
  );
}
