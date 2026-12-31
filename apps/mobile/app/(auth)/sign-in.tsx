// M03 sign in / sign up. One screen, four states: passkey prompt (default), recovery phone,
// sign-up phone, OTP verify, then passkey enrolment. Tab 2: "Locked out, OTP expired" edge states.
import { useCallback, useEffect, useMemo } from 'react';
import { BackHandler, Platform, useWindowDimensions, View } from 'react-native';
import { useApi } from '../../src/api.ts';
import { useBrowserSignIn } from '../../src/browser-sign-in.ts';
import { useDevice } from '../../src/device.ts';
import { Banner, Button, OtpInput, ProviderButton, Screen, TextField, Txt } from '../../src/components/index.ts';
import { useNow } from '../../src/clock.ts';
import { useConsentGate } from '../../src/consent.ts';
import { useFinishingSignIn } from '../../src/held-link.ts';
import { isRtl, t, useLocale } from '../../src/i18n.ts';
import { useStore } from '../../src/model.ts';
import { EMERGENCY_HREF, useParams, useRouter, type Href } from '../../src/navigation.ts';
import { useAuthenticator } from '../../src/passkeys.ts';
import { useSession, type Session } from '../../src/session.ts';
import { emergencyAvailable, useSupport } from '../../src/support.ts';
import { useTheme } from '../../src/theme.ts';
import { createSignInModel, SOCIAL_BUTTONS, type SignInModel } from './signin.model.ts';

const BIRTH_FIELDS = ['day', 'month', 'year'] as const;

/** A sign-in left for the emergency screen (T-2137). */
interface LeftForEmergency {
  model: SignInModel;
  /** The session's count at the time of leaving. After any sign-in or sign-out since, its step and what was typed are not brought back. */
  generation: number;
  /** Where its sign-in led while the member was away: followed when they come back, so the emergency screen stays until then. */
  owed?: Href;
}

/** In memory only, and taken once. */
const leftForEmergency = new WeakMap<Session, LeftForEmergency>();

/** The member is neither there nor back: nothing waits for them, and a sign-in still out, or one held for Continue, leads on by itself. */
export function forgetLeftForEmergency(session: Session): void {
  const left = leftForEmergency.get(session);
  leftForEmergency.delete(session);
  left?.model.leave();
}

export function useSignInModel(): SignInModel {
  const api = useApi();
  const authenticator = useAuthenticator();
  const session = useSession();
  const router = useRouter();
  const now = useNow();
  const locale = useLocale();
  const gate = useConsentGate();
  const referralCode = useParams()['ref'];
  // The model name labels the passkey in the member's device list (T-1254); web has none.
  const deviceName = useDevice().info.model;
  const browser = useBrowserSignIn();
  // The public flag answer for the sign-up referral field (T-1716): GET /status needs no bearer; the model reads it once.
  const referralFlag = useCallback(async () => (await api.status.get()).features['growth.referral'] === true, [api]);
  const finishing = useFinishingSignIn();
  const model = useMemo(() => {
    const left = leftForEmergency.get(session);
    // After a sign-in or sign-out since, it is brought back only for the words about a hold, which still wait for Continue (T-2202).
    if (left && (left.generation === session.generation() || (left.model.store.get().recoveryHold && session.accessToken() !== undefined))) return left.model;
    const replace = (to: Href): void => {
      const away = leftForEmergency.get(session);
      if (away?.model === made) away.owed = to;
      else router.replace(to);
    };
    const made: SignInModel = createSignInModel({ finishing, api: api.auth, legal: api.legal, profile: api.recipientProfile, gate, authenticator, session, router: { ...router, replace }, now, locale, referralCode, referralFlag, social: api.social, endSession: (refreshToken) => api.session.signOut(refreshToken, new AbortController().signal), ...(browser ? { browser } : {}), ...(deviceName ? { deviceName } : {}) });
    return made;
  }, [finishing, api, gate, authenticator, session, router, now, locale, referralCode, referralFlag, browser, deviceName]);
  useEffect(() => {
    const owed = leftForEmergency.get(session)?.owed;
    // Back on the screen: the model is still looked at, so nothing is told to it.
    leftForEmergency.delete(session);
    if (owed !== undefined && session.accessToken() !== undefined) router.replace(owed);
  }, [session]);
  // Gone for anywhere but the emergency screen, there is no Continue to press (T-2202).
  useEffect(
    () => () => {
      if (leftForEmergency.get(session)?.model !== model) model.leave();
    },
    [session, model],
  );
  return model;
}

/** Route component: builds the model from the app contexts. */
export default function SignInScreen() {
  const model = useSignInModel();
  const router = useRouter();
  const session = useSession();
  const support = useSupport();
  const openEmergency = () => {
    leftForEmergency.set(session, { model, generation: session.generation() });
    router.push(EMERGENCY_HREF);
  };
  return <SignInView model={model} {...(emergencyAvailable(support) ? { onEmergency: openEmergency } : {})} />;
}

/** Pure view over a model; tests and previews render this directly. */
export function SignInView({ model, onEmergency }: { model: SignInModel; /** Absent: the build has no emergency number. */ onEmergency?: () => void }) {
  const s = useStore(model.store);
  const locale = useLocale();
  const th = useTheme();
  const { width, fontScale } = useWindowDimensions();
  const err = s.error ? <Banner tone="danger" body={t(s.error, locale)} testID="signin-error" /> : null;
  // In every step, and never held back by one that is busy.
  const emergency = onEmergency ? <Button label={t('help.emergency', locale)} variant="tertiary" accessibilityHint={t('help.emergency.sub', locale)} onPress={onEmergency} testID="signin-emergency" /> : null;
  // The words about a hold stay until Continue (T-2202), and the phone's back does not skip them. A browser has no such button.
  const holding = s.mode === 'done' && s.recoveryHold;
  useEffect(() => {
    if (!holding || Platform.OS === 'web') return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => true);
    return () => sub.remove();
  }, [holding]);

  if (holding) {
    return (
      <Screen
        title={t('signin.title', locale)}
        testID="screen-signin"
        footer={
          <>
            <Button label={t('common.continue', locale)} onPress={model.continueAfterHold} loading={s.busy} testID="hold-continue" />
            {emergency}
          </>
        }
      >
        <Banner tone="warning" body={t('verify.recoveryHold', locale)} testID="recovery-hold" />
      </Screen>
    );
  }

  if (s.mode === 'passkey' || s.mode === 'done') {
    return (
      <Screen
        title={t('signin.title', locale)}
        subtitle={t('signin.subtitle', locale)}
        testID="screen-signin"
        footer={
          <>
            <Button label={t('signin.passkey', locale)} onPress={() => void model.signInWithPasskey()} loading={s.busy} testID="signin-passkey" />
            {s.socialOffered
              ? SOCIAL_BUTTONS.map((p) => (
                  <ProviderButton key={p} provider={p} label={t(`signin.social.${p}`, locale)} onPress={() => void model.continueWith(p)} disabled={s.busy} loading={s.socialRunning === p} testID={`signin-${p}`} />
                ))
              : null}
            <Button label={t('signin.cantUsePasskey', locale)} variant="tertiary" onPress={model.cantUsePasskey} testID="signin-cant-use-passkey" />
            {emergency}
          </>
        }
      >
        {err}
        <Button label={t('signin.switch.toSignup', locale)} variant="tertiary" onPress={model.startSignUp} testID="signin-to-signup" />
      </Screen>
    );
  }

  if (s.mode === 'recovery' || s.mode === 'signup') {
    const signup = s.mode === 'signup';
    return (
      <Screen
        title={t(signup ? 'signin.signup.title' : 'signin.recovery.title', locale)}
        subtitle={t(signup ? 'signin.signup.subtitle' : 'signin.recovery.subtitle', locale)}
        testID={signup ? 'screen-signup' : 'screen-recovery'}
        footer={
          <>
            <Button label={t('signin.sendCode', locale)} onPress={() => void model.sendCode()} loading={s.busy} disabled={s.phone.trim().length < 4} testID="signin-send-code" />
            <Button label={t('common.back', locale)} variant="tertiary" onPress={model.backToPasskey} />
            {emergency}
          </>
        }
      >
        {err}
        {s.notice ? <Banner tone="info" body={t(s.notice, locale)} testID="signin-notice" /> : null}
        <TextField
          label={t('signin.phone.label', locale)}
          helper={t('signin.phone.helper', locale)}
          value={s.phone}
          onChangeText={model.setPhone}
          keyboardType="phone-pad"
          inputMode="tel"
          textContentType="telephoneNumber"
          autoComplete="tel"
          // The first field of the step: without focus a hardware keyboard's first key is spent on focusing it.
          // Not while busy, which is a resend passing through this step on its way back to the code.
          autoFocus={!s.busy}
          testID="signin-phone"
        />
        {signup && s.referralFieldShown ? (
          <TextField
            label={t('signin.referral.label', locale)}
            helper={t('signin.referral.helper', locale)}
            value={s.referralCode}
            onChangeText={model.setReferralCode}
            autoCapitalize="characters"
            autoCorrect={false}
            testID="signin-referral"
          />
        ) : null}
        <Button label={t(signup ? 'signin.switch.toRecovery' : 'signin.switch.toSignup', locale)} variant="tertiary" onPress={signup ? model.cantUsePasskey : model.startSignUp} />
      </Screen>
    );
  }

  if (s.mode === 'verify' || s.mode === 'locked') {
    const locked = s.mode === 'locked';
    return (
      <Screen
        title={t('verify.title', locale)}
        subtitle={t('verify.subtitle', locale, { phone: `\u2066${s.phone}\u2069` })}
        testID="screen-verify"
        footer={
          <>
            <Button label={t('common.continue', locale)} onPress={() => void model.submitCode()} loading={s.busy} disabled={locked || s.code.length !== 6} testID="verify-submit" />
            <Button label={t('verify.resend', locale)} variant="tertiary" onPress={() => void model.resendCode()} disabled={s.busy} testID="verify-resend" />
            {emergency}
          </>
        }
      >
        {locked ? <Banner tone="danger" body={t('verify.locked', locale)} testID="verify-locked" /> : null}
        <OtpInput value={s.code} onChange={model.setCode} label={t('verify.code.label', locale)} disabled={locked} busy={s.busy} {...(s.error && !locked ? { error: t(s.error, locale) } : {})} />
        {!locked && s.attemptsLeft > 0 && s.attemptsLeft < 5 ? (
          <Txt variant="caption" tone="warning" testID="verify-attempts">
            {t('verify.attemptsLeft', locale, { n: s.attemptsLeft })}
          </Txt>
        ) : null}
      </Screen>
    );
  }

  // The first sign-in of a person whose institution made their account (T-2303): a welcome, with no word of a recovery.
  if (s.mode === 'birth') {
    const stacked = fontScale > 1.3 || width < 340;
    return (
      <Screen
        title={t('signin.first.title', locale)}
        subtitle={t('signin.first.subtitle', locale)}
        testID="screen-first-sign-in"
        footer={
          <>
            <Button label={t('common.continue', locale)} onPress={() => void model.submitBirth()} loading={s.busy} disabled={BIRTH_FIELDS.some((f) => s.birth[f] === '')} testID="birth-submit" />
            <Button label={t('common.back', locale)} variant="tertiary" onPress={model.backToPasskey} />
            {emergency}
          </>
        }
      >
        {err}
        <View testID="birth-fields" style={[{ flexDirection: stacked ? 'column' : 'row', gap: th.space[3] }, Platform.OS === 'web' ? { direction: isRtl(locale) ? 'rtl' : 'ltr' } : null]}>
          {BIRTH_FIELDS.map((f) => (
            <View key={f} style={stacked ? null : { flex: 1 }}>
              <TextField
                label={t(`signin.first.${f}`, locale)}
                value={s.birth[f]}
                onChangeText={(v) => model.setBirth(f, v)}
                keyboardType="number-pad"
                inputMode="numeric"
                maxLength={f === 'year' ? 4 : 2}
                autoComplete="off"
                editable={!s.busy}
                autoFocus={f === 'day'}
                testID={`birth-${f}`}
              />
            </View>
          ))}
        </View>
        {s.triesLeft > 0 && s.triesLeft < 3 ? (
          <Txt variant="caption" tone="warning" testID="birth-tries">
            {t('verify.attemptsLeft', locale, { n: s.triesLeft })}
          </Txt>
        ) : null}
      </Screen>
    );
  }

  // enrol
  return (
    <Screen
      title={t('verify.passkey.title', locale)}
      subtitle={t('verify.passkey.subtitle', locale)}
      testID="screen-enrol"
      footer={
        <>
          <Button label={t('verify.passkey.create', locale)} onPress={() => void model.createPasskey()} loading={s.busy} testID="enrol-create" />
          {emergency}
        </>
      }
    >
      {err}
      {s.holdAhead ? <Banner tone="warning" body={t('verify.recoveryHold', locale)} testID="recovery-hold" /> : null}
    </Screen>
  );
}
