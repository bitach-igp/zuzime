// M03 sign in / sign up view model (T-0113). Passkey is the default credential (REQ-AUTH-002); the
// OTP path exists for sign-up and recovery only (REQ-AUTH-001, REQ-AUTH-003). Pure over injected deps.
import { errorIs, problemOf, subjectOf, type AuthApi, type LegalApi, type OtpPurpose, type PasskeyRegisterResult, type RecipientProfileApi, type SocialApi, type SocialProvider } from '../../src/api.ts';
import type { BrowserSignIn } from '../../src/browser-sign-in.ts';
import { routeIfPending, type ConsentGate } from '../../src/consent.ts';
import type { CopyKey, Locale } from '../../src/i18n.ts';
import { createStore, type Store } from '../../src/model.ts';
import { href, type Router } from '../../src/navigation.ts';
import { NoPasskey, PasskeyCancelled, type Authenticator } from '../../src/passkeys.ts';
import type { Session, TokenPair } from '../../src/session.ts';
import { PROFILE_HREF, routeIfProfileUnset } from './profile.model.ts';

export type SignInMode = 'passkey' | 'recovery' | 'signup' | 'verify' | 'locked' | 'birth' | 'enrol' | 'done';

/** The date of birth as it is typed (T-2303). Digits only. */
export interface BirthFields {
  day: string;
  month: string;
  year: string;
}
const NO_DATE: BirthFields = { day: '', month: '', year: '' };

/** `YYYY-MM-DD` of a real date from 1900 to today, or undefined. */
function birthDate({ day, month, year }: BirthFields, now: Date): string | undefined {
  if (!/^\d{4}$/.test(year) || !day || !month) return undefined;
  const iso = `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
  const at = new Date(`${iso}T00:00:00.000Z`);
  // A day that the month does not have either fails to parse or rolls over to another date.
  if (Number.isNaN(at.getTime()) || at.toISOString().slice(0, 10) !== iso) return undefined;
  return year >= '1900' && at.getTime() <= now.getTime() ? iso : undefined;
}

export interface SignInState {
  mode: SignInMode;
  purpose: OtpPurpose;
  phone: string;
  code: string;
  otpId?: string | undefined;
  expiresAt?: string | undefined;
  attemptsLeft: number;
  busy: boolean;
  error?: CopyKey | undefined;
  /** A line that is no failure: the number typed on sign-up has an account (T-2303). */
  notice?: CopyKey | undefined;
  /** The date step of a first sign-in (T-2303). Emptied once the call with it has answered, and when the step is left. */
  birth: BirthFields;
  /** The dates that can still be tried, as the API counts them. */
  triesLeft: number;
  /** The API was asked, and this recovery will have its 24 h hold: the passkey step says so. */
  holdAhead: boolean;
  /** Set after a recovery sign-in: 24 h restriction (REQ-AUTH-003). */
  recoveryHold: boolean;
  /** An optional referral code (T-1110), typed or carried by a link. Sent once, with the sign-up's passkey step; never shown back as known or unknown. */
  referralCode: string;
  /** Whether the sign-up form shows the referral field (T-1712, T-1716): when the link that opened the app carried a non-blank code, or the public `growth.referral` answer is on. It never clears `referralCode`. */
  referralFieldShown: boolean;
  /** Whether the Apple and Google buttons show (T-1919): both, once the API has listed both, and only in a build with the browser. */
  socialOffered: boolean;
  /** The provider whose flow is open. Not `busy`: the passkey stays ready, and pressing it ends the flow. */
  socialRunning?: SocialProvider | undefined;
}

export interface SignInDeps {
  api: AuthApi;
  authenticator: Authenticator;
  session: Session;
  router: Router;
  now: () => Date;
  locale: Locale;
  deviceName?: string | undefined;
  homeHref?: string | undefined;
  /** Called as a sign-in succeeds, before the session changes (T-1975): the layout waits while this model walks the steps
   * owed. What it answers is called once the member has been sent on. */
  finishing?: (() => () => void) | undefined;
  /** The terms check after sign-in (T-0062): a member owing a consent goes to the consent screen first, then on to `homeHref`. */
  legal?: Pick<LegalApi, 'mine'> | undefined;
  /** Held while a consent is owed, so the route guard keeps the member on the consent screen. */
  gate?: ConsentGate | undefined;
  /** The profile step (T-1102): after consent and before home (and so KYC), only when the API says it is unset and the flag is on. */
  profile?: Pick<RecipientProfileApi, 'get'> | undefined;
  /** A referral code a link carried (`sign-in?ref=`): it pre-fills the sign-up field. */
  referralCode?: string | undefined;
  /**
   * The public answer for `growth.referral` (T-1716), read once when the model is created and never awaited by the screen.
   * `true` shows the sign-up referral field even without a link code; a rejection, a throw, a `false` or an answer later than
   * `REFERRAL_FLAG_WAIT_MS` leaves the field to the link code alone (fail closed).
   */
  referralFlag?: (() => Promise<boolean>) | undefined;
  /** Apple and Google (T-1919). Without both of these no button shows and nothing is asked. */
  social?: SocialApi | undefined;
  browser?: BrowserSignIn | undefined;
  /** Ends the server session of a pair that is not used (T-2202). */
  endSession?: ((refreshToken: string) => Promise<unknown>) | undefined;
}

/** How long the model waits for the flag answer before it is ignored. */
export const REFERRAL_FLAG_WAIT_MS = 3000;

const E164 = /^\+[1-9]\d{6,14}$/;
export const isE164 = (phone: string): boolean => E164.test(phone);

/** Keeps digits and one leading +, so "+972 50-123 4567" becomes E.164 before validation. */
export const normalisePhone = (raw: string): string => {
  const digits = raw.replace(/[^\d+]/g, '');
  return digits.startsWith('+') ? `+${digits.slice(1).replace(/\+/g, '')}` : digits.replace(/\+/g, '');
};

const initial: SignInState = { mode: 'passkey', purpose: 'register', phone: '', code: '', attemptsLeft: 0, busy: false, birth: NO_DATE, triesLeft: 0, holdAhead: false, recoveryHold: false, referralCode: '', referralFieldShown: false, socialOffered: false };

/** Offered together or not at all (REQ-AUTH-004), in this order. */
export const SOCIAL_BUTTONS = ['apple', 'google'] as const satisfies readonly SocialProvider[];

/** What is kept of a typed or linked code: no spaces, upper case, at most 12 characters (8 plus room for a hyphen). The server decides whether it is a code. */
export const cleanReferralCode = (raw: string | undefined): string => (raw ?? '').replace(/\s/g, '').toUpperCase().slice(0, 12);

export interface SignInModel {
  store: Store<SignInState>;
  signInWithPasskey(): Promise<void>;
  /** Signs in through the browser with a provider this member has linked. */
  continueWith(provider: SocialProvider): Promise<void>;
  cantUsePasskey(): void;
  startSignUp(): void;
  backToPasskey(): void;
  setPhone(phone: string): void;
  setCode(code: string): void;
  setReferralCode(code: string): void;
  sendCode(): Promise<void>;
  resendCode(): Promise<void>;
  submitCode(): Promise<void>;
  createPasskey(): Promise<void>;
  setBirth(part: keyof BirthFields, value: string): void;
  /** Sends the typed date of a first sign-in and, when it is the one on file, makes the passkey (T-2303). */
  submitBirth(): Promise<void>;
  /** Goes on from the words about a hold (T-2202): consent, profile, home. */
  continueAfterHold(): void;
  /** The screen is gone, so there is no Continue to press: a step owed is not held back. */
  leave(): void;
}

export function createSignInModel(deps: SignInDeps): SignInModel {
  const linkedCode = cleanReferralCode(deps.referralCode);
  const start: SignInState = { ...initial, referralCode: linkedCode, referralFieldShown: linkedCode !== '' };
  const store = createStore<SignInState>(start);
  let flagOn = false;
  const fieldShown = (): boolean => linkedCode !== '' || flagOn;
  if (deps.referralFlag) {
    // One read, not awaited: the screen never waits on it, and a late, failed or false answer changes nothing.
    let open = true;
    const timer = setTimeout(() => {
      open = false;
    }, REFERRAL_FLAG_WAIT_MS);
    void (async () => deps.referralFlag!())().then(
      (on) => {
        clearTimeout(timer);
        if (!open || on !== true) return;
        flagOn = true;
        store.patch({ referralFieldShown: true });
      },
      () => clearTimeout(timer),
    );
  }
  const home = deps.homeHref ?? '/';

  const { social, browser } = deps;
  if (social && browser) {
    // One read, not awaited. A list that fails or lacks one of the two offers neither.
    void (async () => (await social.providers()).providers)()
      .then((listed) => store.patch({ socialOffered: SOCIAL_BUTTONS.every((p) => listed.includes(p)) }))
      .catch(() => undefined);
  }
  // Each flow has a number: what an earlier one brings is dropped, and a token pair's session is ended.
  let socialFlow = 0;
  const endSocial = () => {
    if (store.get().socialRunning === undefined) return;
    socialFlow += 1;
    browser?.end();
    store.patch({ socialRunning: undefined });
  };

  /** The last request out that can sign a member in: an unused pair is ended only once it has answered. */
  let wayIn: Promise<unknown> = Promise.resolve();
  const asWayIn = <T,>(request: Promise<T>): Promise<T> => {
    wayIn = request;
    return request;
  };
  const endUnused = async (unused: TokenPair): Promise<void> => {
    try {
      await wayIn.catch(() => undefined);
      // The server ends every session of the member on this device, so a member signed in here keeps theirs (as in sign-out.ts).
      const now = deps.session.current();
      if (now) {
        const [was, is] = [subjectOf(unused.accessToken), subjectOf(now.accessToken)];
        if (was === undefined || is === undefined || was === is) return;
      }
      await deps.endSession?.(unused.refreshToken);
    } catch {
      // nothing on the screen depends on it
    }
  };
  /** The steps owed after a sign-in that answered a hold, until Continue. */
  let afterHold: (() => void) | undefined;
  let gone = false;
  const goOnAfterHold = () => {
    const goOn = afterHold;
    if (!goOn) return;
    afterHold = undefined;
    // The session can end while the words are read: then there is nothing to go on to.
    if (deps.session.accessToken() === undefined) return backToPasskey();
    store.patch({ busy: true });
    goOn();
  };
  /** Counts the times the code's own steps were left: an answer that comes after that is dropped (T-2303). */
  let left = 0;
  const backToPasskey = () => {
    left += 1;
    afterHold = undefined;
    store.set({ ...start, referralFieldShown: fieldShown(), socialOffered: store.get().socialOffered });
  };

  const fail = (error: CopyKey, extra: Partial<SignInState> = {}) => store.patch({ busy: false, error, ...extra });

  const apiFailure = (e: unknown): CopyKey => {
    if (errorIs(e, { code: 'RATE_LIMITED' }) || errorIs(e, { status: 429 })) return 'signin.error.rateLimited';
    if (errorIs(e, { code: 'FORBIDDEN' }) || errorIs(e, { status: 403 }) || errorIs(e, { status: 423 })) return 'signin.error.locked';
    if (errorIs(e, { code: 'PROVIDER_UNAVAILABLE' }) || errorIs(e, { code: 'FEATURE_OFF' })) return 'common.error.unavailable';
    // T-1700: a number the service does not send codes to (a well-formed number, so not the format hint above): its own line, asking for another number.
    if (errorIs(e, { code: 'VALIDATION_FAILED' }) && problemOf(e)?.['reason'] === 'phone_unsupported') return 'signin.error.phoneUnsupported';
    return 'common.error.generic';
  };

  const socialFailure = (e: unknown): CopyKey => {
    if (errorIs(e, { code: 'NOT_FOUND' })) return 'signin.social.notLinked';
    if (errorIs(e, { code: 'UNAUTHENTICATED' }) || errorIs(e, { code: 'VALIDATION_FAILED' })) return 'signin.social.refused';
    if (errorIs(e, { code: 'PROVIDER_UNAVAILABLE' }) || errorIs(e, { code: 'FEATURE_OFF' })) return 'signin.social.unavailable';
    return apiFailure(e);
  };

  const finish = (tokens: { accessToken: string; refreshToken: string; accessExpiresAt: string; restrictedUntil?: string }) => {
    const done = deps.finishing?.();
    deps.session.signIn(tokens);
    const held = tokens.restrictedUntil !== undefined;
    store.patch({ mode: 'done', busy: false, socialRunning: undefined, error: undefined, recoveryHold: held, code: '' });
    // Signed in either way (a restricted recovery included). The order is consent (if owed), then the profile (if unset and
    // the flag is on), then home, and so KYC and money. A pending consent returns to the profile screen, which skips itself
    // when there is nothing to ask; no step sends the member back to an earlier one. "Home" here is "/": the root layout
    // decides where that leads (T-1975). A hold is read first: the order starts at Continue (T-2202).
    const profile = deps.profile;
    const goHome = () => {
      deps.router.replace(home);
      done?.();
    };
    const next = (): void => void (profile ? routeIfProfileUnset({ profile, router: deps.router }, home).then((routed) => (routed ? done?.() : goHome())) : goHome());
    const walk = () => {
      if (deps.legal && deps.gate) void routeIfPending({ legal: deps.legal, router: deps.router, gate: deps.gate }, profile ? href(PROFILE_HREF, { returnTo: home }) : home).then((routed) => (routed ? done?.() : next()));
      else next();
    };
    if (held && !gone) afterHold = walk;
    else walk();
  };

  const signInWithPasskey = async (): Promise<void> => {
    store.patch({ busy: true, error: undefined });
    try {
      const start = await deps.api.authenticatePasskey({});
      if (!start.options) return fail('common.error.generic');
      const response = await deps.authenticator.get(start.options);
      const done = await deps.api.authenticatePasskey({ response });
      if (!done.tokens) return fail('common.error.generic');
      finish(done.tokens);
    } catch (e) {
      if (e instanceof PasskeyCancelled) return fail('signin.error.cancelled');
      if (e instanceof NoPasskey) return fail('signin.error.noPasskey');
      fail(apiFailure(e));
    }
  };

  // The name goes both times: the server takes it from the request that brings the response.
  const named = (purpose: OtpPurpose) => ({ purpose, ...(deps.deviceName ? { deviceName: deps.deviceName } : {}) });

  /** Where a recovery goes after an answer without tokens: the date step of a first sign-in, or the passkey step with its hold (T-2303). */
  const goOnFrom = ({ firstSignIn }: PasskeyRegisterResult) => {
    const at = { busy: false, code: '', birth: NO_DATE, triesLeft: firstSignIn?.triesLeft ?? 0 };
    const asks = firstSignIn?.dateOfBirth;
    if (asks === 'required') return store.patch({ ...at, mode: 'birth', error: undefined });
    if (asks === 'no_match') return store.patch({ ...at, mode: 'birth', error: 'signin.first.noMatch' });
    if (asks === 'matched') return store.patch({ ...at, mode: 'birth', error: 'signin.first.passkeyFailed' });
    store.patch({ ...at, mode: 'enrol', holdAhead: true, error: asks === 'spent' ? 'signin.first.spent' : undefined });
  };

  /** Asked as soon as the code is right, so that the hold is not announced to a person who will have none. */
  const askIfFirst = async (): Promise<void> => {
    const since = left;
    try {
      const answer = await deps.api.registerPasskey(named('recovery'));
      if (since === left) goOnFrom(answer);
    } catch (e) {
      // Not known: nothing is said of a hold, and Create passkey asks again.
      if (since === left) fail(apiFailure(e), { mode: 'enrol', code: '' });
    }
  };

  const submitBirth = async (): Promise<void> => {
    const s = store.get();
    if (s.mode !== 'birth' || s.busy) return;
    const dateOfBirth = birthDate(s.birth, deps.now());
    if (dateOfBirth === undefined) return fail('signin.first.dateInvalid');
    const since = left;
    store.patch({ busy: true, error: undefined });
    try {
      const dated = { ...named('recovery'), dateOfBirth };
      const first = await deps.api.registerPasskey(dated);
      if (since !== left) return;
      if (first.firstSignIn?.dateOfBirth !== 'matched' || !first.options) return goOnFrom(first);
      store.patch({ birth: NO_DATE });
      const response = await deps.authenticator.create(first.options);
      if (since !== left) return;
      const done = await deps.api.registerPasskey({ ...dated, response });
      if (since !== left) return void (done.tokens && endUnused(done.tokens));
      if (!done.tokens) return goOnFrom(done);
      finish(done.tokens);
    } catch (e) {
      if (since !== left) return;
      // The code has run out, or the account changed meanwhile: a new code settles both.
      if (errorIs(e, { code: 'UNAUTHENTICATED' })) return fail('verify.expired', { mode: 'recovery', birth: NO_DATE });
      fail(e instanceof PasskeyCancelled ? 'signin.first.passkeyFailed' : apiFailure(e), { birth: NO_DATE });
    }
  };

  const createPasskey = async (): Promise<void> => {
    store.patch({ busy: true, error: undefined });
    // A recovery verification's otp-session enrols through the recovery ceremony (REQ-AUTH-003).
    const { purpose, referralCode } = store.get();
    try {
      const first = await deps.api.registerPasskey(named(purpose));
      // Without the date the passkey would bring the hold (T-2303).
      if (purpose === 'recovery' && first.firstSignIn?.dateOfBirth === 'required') return goOnFrom(first);
      if (!first.options) return fail('verify.passkey.failed');
      const response = await deps.authenticator.create(first.options);
      // A referral code rides only on a brand-new account's last step; a recovery never carries one.
      const done = await deps.api.registerPasskey({ ...named(purpose), response, ...(purpose === 'register' && referralCode ? { referralCode } : {}) });
      if (!done.tokens) return fail('verify.passkey.failed');
      finish(done.tokens);
    } catch (e) {
      if (e instanceof PasskeyCancelled) return fail('verify.passkey.failed');
      // The API says so only to the holder of the code (T-2303). That code was for a sign-up; signing in takes its own.
      if (purpose === 'register' && errorIs(e, { code: 'IDEMPOTENCY_CONFLICT' })) {
        deps.session.setOtpSession(undefined);
        return store.patch({ mode: 'recovery', purpose: 'recovery', busy: false, code: '', notice: 'signin.hasAccount' });
      }
      fail(apiFailure(e));
    }
  };

  return {
    store,

    signInWithPasskey() {
      endSocial();
      return asWayIn(signInWithPasskey());
    },

    async continueWith(provider) {
      const s = store.get();
      if (!social || !browser || !s.socialOffered || s.mode !== 'passkey' || s.busy || s.socialRunning === provider) return;
      const flow = ++socialFlow;
      store.patch({ socialRunning: provider, error: undefined });
      let error: CopyKey | undefined;
      try {
        const back = await browser.run(async (challenge) => (await social.start({ provider, challenge })).url);
        if (flow !== socialFlow) return;
        if (back.status === 'code') {
          const { tokens } = await asWayIn(social.exchange({ code: back.code, verifier: back.verifier }));
          // Another way in was chosen meanwhile: the pair is not used.
          if (flow !== socialFlow) return void endUnused(tokens);
          return finish(tokens);
        }
        if (back.status !== 'cancelled') error = `signin.social.${back.status}`;
      } catch (e) {
        if (flow !== socialFlow) return;
        error = socialFailure(e);
      }
      store.patch({ socialRunning: undefined, error });
    },

    cantUsePasskey() {
      endSocial();
      store.patch({ mode: 'recovery', purpose: 'recovery', error: undefined, notice: undefined, code: '' });
    },

    startSignUp() {
      endSocial();
      store.patch({ mode: 'signup', purpose: 'register', error: undefined, notice: undefined, code: '' });
    },

    backToPasskey,

    setPhone(phone) {
      store.patch({ phone, error: undefined, notice: undefined });
    },

    setCode(code) {
      store.patch({ code: code.replace(/\D/g, '').slice(0, 6), error: undefined });
    },

    setReferralCode(code) {
      store.patch({ referralCode: cleanReferralCode(code) });
    },

    async sendCode() {
      const s = store.get();
      const phone = normalisePhone(s.phone);
      if (!isE164(phone)) return fail('signin.phone.invalid');
      store.patch({ busy: true, error: undefined, phone });
      try {
        const start = await deps.api.startOtp({ phone, locale: deps.locale });
        store.patch({ mode: 'verify', busy: false, notice: undefined, holdAhead: false, otpId: start.otpId, expiresAt: start.expiresAt, attemptsLeft: start.attemptsAllowed, code: '' });
      } catch (e) {
        fail(apiFailure(e));
      }
    },

    async resendCode() {
      const s = store.get();
      store.patch({ mode: s.purpose === 'register' ? 'signup' : 'recovery' });
      await this.sendCode();
    },

    async submitCode() {
      const s = store.get();
      if (s.mode !== 'verify' || !s.otpId) return;
      if (s.code.length !== 6) return; // the input only enables submit at 6 digits
      if (s.expiresAt && deps.now().getTime() > Date.parse(s.expiresAt)) return fail('verify.expired', { code: '' });
      const since = left;
      store.patch({ busy: true, error: undefined });
      try {
        const r = await deps.api.verifyOtp({ otpId: s.otpId, code: s.code, purpose: s.purpose });
        if (since !== left) return;
        if (r.verified && r.otpSessionToken) {
          deps.session.setOtpSession(r.otpSessionToken);
          if (s.purpose === 'recovery') return await askIfFirst();
          store.patch({ mode: 'enrol', busy: false, code: '' });
          return;
        }
        if (r.attemptsLeft <= 0) return fail('verify.locked', { mode: 'locked', attemptsLeft: 0, code: '' });
        fail('verify.wrong', { attemptsLeft: r.attemptsLeft, code: '' });
      } catch (e) {
        if (since !== left) return;
        if (errorIs(e, { code: 'RATE_LIMITED' }) || errorIs(e, { status: 429 })) return fail('verify.locked', { mode: 'locked', attemptsLeft: 0, code: '' });
        fail(apiFailure(e), { code: '' });
      }
    },

    createPasskey: () => asWayIn(createPasskey()),

    setBirth(part, value) {
      store.patch({ birth: { ...store.get().birth, [part]: value.replace(/\D/g, '').slice(0, part === 'year' ? 4 : 2) }, error: undefined });
    },

    submitBirth: () => asWayIn(submitBirth()),

    continueAfterHold: goOnAfterHold,

    leave() {
      gone = true;
      left += 1;
      if (store.get().birth !== NO_DATE) store.patch({ birth: NO_DATE });
      goOnAfterHold();
    },
  };
}
