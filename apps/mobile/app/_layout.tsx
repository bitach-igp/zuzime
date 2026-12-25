// Root layout (T-0033): binds the seams every screen reads (README "Shape") and keeps the signed-out
// member on sign-in and the signed-in one off it. `RootLayoutView` takes its deps and the current route
// segments, so tests render it without Expo; the default export binds expo-router, the SDK client
// against EXPO_PUBLIC_API_URL, react-native's Linking and the authenticator for this build.
//
// Which authenticator is decided by the build alone: `process.env.EXPO_PUBLIC_APP_ENV` is spelled out,
// so the bundler inlines it and drops the development branch, the demo personas and their seeded
// passkeys from every other bundle. Nothing the API answers can switch it.
import '../src/fonts';
import { type ComponentType, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Linking, Pressable, StyleSheet, View } from 'react-native';
import { Slot, useGlobalSearchParams, useRootNavigationState, useRouter as useExpoRouter, useSegments, type Href as ExpoHref } from 'expo-router';
import { uuidv7 } from '@zuz/domain';
import { createClient } from '@zuz/sdk';
import { ApiProvider, SEND_CALL_TIMEOUT_MS, sdkApi, subjectOf, surfaceOn, type Api, type Capabilities, type SavedPaymentMethod, type ServiceStatus } from '../src/api.ts';
import { Banner, Skeleton, TabBar, Txt } from '../src/components/index.ts';
import { BottomTakenContext, AboveContext, TopTakenContext } from '../src/components/Screen.tsx';
import { FlowEndContext } from '../src/flow-end.ts';
import { declineLink, DeclineLinkContext, FinishingSignInContext, isTokenLink, NO_LINK, seeLink, type HeldLink } from '../src/held-link.ts';
import { BrowserSignInProvider, type BrowserSignIn } from '../src/browser-sign-in.ts';
import { type Now } from '../src/clock.ts';
import { buildEnv, parseMobileConfig, type AppEnv, type MobileConfig } from '../src/config.ts';
import { DeviceProvider, type Device } from '../src/device.ts';
import { appLocale } from '../src/device-language.ts';
import { LocaleProvider, t, useLocale, type Locale } from '../src/i18n.ts';
import { useInsets } from '../src/insets';
import { OpenerProvider, type Opener } from '../src/linking.ts';
import { forgetUnsettledOrder } from './card/card.model.ts';
import { forgetEsimPurchase } from './club/esim.model.ts';
import { forgetUnanswered } from './payout/payout.model.ts';
import { forgetNotificationSaves } from './settings/notifications.model.ts';
import { forgetLeftForEmergency } from './(auth)/sign-in.tsx';
import { CONSENT_HREF, ConsentGateProvider, createConsentGate, legalBuild, type ConsentGate } from '../src/consent.ts';
import { createStore, useStore } from '../src/model.ts';
import { NO_SUPPORT, SupportProvider, type SupportContacts } from '../src/support.ts';
import { activeTab, BackContext, backParent, finish, isEmergency, isTabRoot, ParamsProvider, RouterProvider, SIGN_IN_HREF, visibleTabs, type Href, type Router, type TabDef } from '../src/navigation.ts';
import { AuthenticatorProvider, seededAuthenticator, webAuthnAuthenticator, type Authenticator, type SeededDevice } from '../src/passkeys.ts';
// No extension on this one: Metro then picks native-bindings.native.ts on iOS and Android and native-bindings.ts on web and in Vitest.
import { nativeBindings, type NativeBindings } from '../src/native-bindings';
import { expectedRpId, nativeAuthenticator } from '../src/native-passkeys.ts';
import { NOTICE_HOME_HREF, noticeStillWaits, routeForNotice, type WaitingNotice } from '../src/notice-routes.ts';
import { createOpenSends, OpenSendsProvider, type OpenSends } from '../src/open-send.ts';
import { pendingLoad } from '../src/pending-load.ts';
import { createPerDiemSends, PerDiemSendsProvider, type PerDiemSends, type WebLocks } from '../src/per-diem-send.ts';
import { secureInstallIdStore, secureSession } from '../src/secure-session.ts';
import { createSeenStore, SeenStoreProvider } from '../src/seen-store.ts';
import { spentFlows } from '../src/spent-flows.ts';
import { unansweredAsks } from '../src/unanswered-asks.ts';
import type { IntentSeenStore } from './intent.model.ts';
import { withPush, type PushRegistrar } from '../src/push.ts';
import { API_TIMEOUT_MS, createSessionRefresher, sdkRefresh } from '../src/session-refresh.ts';
import { installId, memorySession, SessionProvider, type Session } from '../src/session.ts';
import { createSignOut, SignOutProvider } from '../src/sign-out.ts';
import { ThemeOverrideProvider, useTheme } from '../src/theme.ts';
import { asTheme, createSharedAppearance, overrideOf, resetSharedAppearance, SharedAppearanceProvider, type SharedAppearance } from './settings/appearance.model.ts';
import { webDevice, type BrowserNavigator } from '../src/web-device.ts';
import { createLinkEntry, createRequestLinkModel, type LinkEntry, type LinkEntryState } from './pay/request-link.model.ts';

export { SIGN_IN_HREF };
export const HOME_HREF = '/(tabs)/home';

export interface DemoPersona {
  key: string;
  name: string;
  market: string;
}

/** Development builds only: the seeded people (T-0032) and which one signs in. */
export interface PersonaPicker {
  load(): Promise<readonly DemoPersona[]>;
  current(): string | undefined;
  choose(key: string): void;
}

export interface RootDeps {
  api: Api;
  session: Session;
  /** The member's own sign-out (T-1743): clears the phone at once and ends the server session. */
  signOut: () => void;
  /** The key of a per-diem send that got no answer, for each member (T-1900). Kept through sign-out. */
  openSends: OpenSends;
  /** The one service for per-diem sends and the lock while one is unanswered (T-1937). */
  perDiemSends: PerDiemSends;
  authenticator: Authenticator;
  opener: Opener;
  locale: Locale;
  device: Device;
  /** The phone's scanner sheet (T-1922); absent on web: no camera. */
  scanSheet?: ComponentType | undefined;
  /** The phone's sign-in browser (T-1919); absent on web. */
  browserSignIn?: BrowserSignIn | undefined;
  /** Where the one-time prompts are remembered (T-1758); absent: in memory for the run. */
  seenStore?: IntentSeenStore | undefined;
  /** Held while the member owes a consent (T-0062). */
  consent: ConsentGate;
  personas?: PersonaPicker | undefined;
  /** The member's stored appearance (T-1021): `system` until a signed-in member's preference is read. */
  appearance: SharedAppearance;
  /** The support contacts from the build config (T-1267); absent only in a development build with none, which lists no contact. */
  support?: SupportContacts | undefined;
  /** The web base request links open on (T-1136); absent: the app takes no request link. */
  linkBase?: string | undefined;
  /** URLs that open the app (T-1136): the one it launched on, and later ones. Absent: none. */
  urls?: UrlSource | undefined;
  /** Removes the `#fragment` from the address bar on web after a request link was tried (no-op on native); injected so tests use a fake. */
  scrubUrl?: (() => void) | undefined;
  /** The launch's restore of the stored session (T-1251): settles once the member is signed in or known to be signed out. Absent on web: nothing to restore. */
  restore?: Promise<void> | undefined;
  /** Taps on notices (T-1855): the data of the one that started the app, then of each later one. Untrusted. Absent on web. */
  taps?: ((listener: (data: unknown) => void) => () => void) | undefined;
  /** Whose pair the previous launch left, read before the restore (T-1855): a notice tapped before a sign-in is theirs. */
  storedMember?: string | undefined;
  /** True while the session stands ended by a refused refresh, and not by the member (T-1975). Absent: nothing expires. */
  sessionExpired?: (() => boolean) | undefined;
  /** Calls the listener when a refused refresh (T-1251) or the member (T-1743) signs out, so the layout re-reads the session. Returns its remover. */
  watchSignOut?: ((listener: () => void) => () => void) | undefined;
}

/** The platform's deep links (react-native `Linking`), injected so tests drive them. */
export interface UrlSource {
  initial(): Promise<string | null | undefined>;
  subscribe(listener: (url: string) => void): () => void;
}

/** How long a signed-in launch waits for the stored appearance before it renders in the system mode (T-1021). */
export const APPEARANCE_HOLD_MS = 1500;

/** Where the member belongs for these segments, or undefined to stay; `resume` replaces Home after sign-in. */
export function guard(signedIn: boolean, segments: readonly string[], resume?: string, consentPending = false, refusedOn?: string): string | undefined {
  const inAuth = segments[0] === '(auth)';
  // The emergency screen is a place to stay for everyone (T-2137): signed out, and while a consent is owed.
  if (isEmergency(segments)) return undefined;
  if (!signedIn) return inAuth && segments[1] !== 'consent' && segments[1] !== 'profile' ? undefined : SIGN_IN_HREF;
  // While a consent is owed (T-0062) every route but the consent screen sends the member there, whatever opened it
  // (a deep link, the URL bar, a push); they come back to where they were headed once they have accepted.
  if (consentPending) {
    if (inAuth && segments[1] === 'consent') return undefined;
    // A held token link is not put in an address: it is held, and "/" leads to it (T-1975).
    // T-1754: after a refused action the way back is that step with its parameters, which the segments do not carry.
    const here = refusedOn ?? (segments.length === 0 || inAuth || segments.some((x) => x.startsWith('+') || x.startsWith('[')) ? (resume !== undefined && !isTokenLink(resume) ? resume : '/') : `/${segments.join('/')}`);
    return `${CONSENT_HREF}?returnTo=${encodeURIComponent(here)}`;
  }
  // An invite link is read signed out and accepted signed in (T-0626), and a funder's invite (T-0309) and a funding link (T-1373) are read and
  // accepted signed in, the profile step (T-1102) follows sign-in, and the identity check (T-1957) is opened from Home: the auth screens that keep a member.
  if (inAuth && (segments[1] === 'kyc' || segments[1] === 'invite' || segments[1] === 'join' || segments[1] === 'link' || segments[1] === 'consent' || segments[1] === 'profile')) return undefined;
  const nowhere = segments.length === 0 || segments[0]!.startsWith('+') || segments[0]!.startsWith('[');
  return inAuth || nowhere ? (resume ?? HOME_HREF) : undefined;
}

/**
 * A screen worth coming back to after sign-in: an assistant's consent request (T-1017), a roster invite
 * (T-0626) or a funder's invite (T-0309), each arriving from outside the app, often before the member has signed in on that browser.
 * Anything else starts at Home.
 */
export function resumable(segments: readonly string[], params: Readonly<Record<string, string | undefined>>): string | undefined {
  const id = params['id'];
  if (segments[0] === 'connect' && id) return `/connect/${encodeURIComponent(id)}`;
  const token = params['token'];
  const link = segments[1];
  return segments[0] === '(auth)' && (link === 'invite' || link === 'join' || link === 'link') && token ? `/(auth)/${link}?token=${encodeURIComponent(token)}` : undefined;
}

export function RootLayoutView({ deps, router, segments, params = {}, ready = true, restoring = false, children }: { deps: RootDeps; router: Router; segments: readonly string[]; params?: Readonly<Record<string, string | undefined>>; ready?: boolean; /** True while the launch restores the stored session (T-1251): the screen stays mounted but covered, and no redirect is made. */ restoring?: boolean; children?: ReactNode }) {
  const signedIn = deps.session.accessToken() !== undefined;
  const { pending: pendingConsent, returnTo: refusedOn } = useStore(deps.consent);
  // The sign-in screen is finishing a sign-in (T-1975): it walks the steps owed itself, and nothing moves it meanwhile. It is
  // over once the screen has sent the member on and they are seen off the sign-in screen, wherever they went from it before.
  const finishing = useRef<'walking' | 'sent' | undefined>(undefined);
  const onSignIn = segments[0] === '(auth)' && segments[1] === 'sign-in';
  // The emergency screen, opened from the sign-in one, is not having left it (T-2137): what it still owes is followed on the way back.
  const onEmergency = isEmergency(segments);
  if (!signedIn || (finishing.current === 'sent' && !onSignIn && !onEmergency)) finishing.current = undefined;
  // What was left for the emergency screen waits only there (T-2137): a link that leads elsewhere ends the wait.
  useEffect(() => {
    if (!onSignIn && !onEmergency) forgetLeftForEmergency(deps.session);
  }, [onSignIn, onEmergency, deps.session]);
  const finishingSignIn = useCallback(() => {
    finishing.current = 'walking';
    return () => void (finishing.current = 'sent');
  }, []);
  // The link held for after sign-in (T-1949, T-1975): every change to it is in `src/held-link.ts`.
  const offered = resumable(segments, params);
  const link = useRef<HeldLink>(NO_LINK);
  link.current = seeLink(link.current, { screen: offered, signedIn, member: subjectOf(deps.session.accessToken()), expired: deps.sessionExpired?.() ?? false, waiting: pendingConsent || finishing.current !== undefined });
  const offeredNow = useRef(offered);
  offeredNow.current = offered;
  const decline = useCallback(() => void (link.current = declineLink(link.current, offeredNow.current)), []);
  const wasSignedIn = useRef(signedIn);
  const [received, setReceived] = useState(0);
  // Who is signed in, for the request-link entry: a link never passes from one account to another (see `createLinkEntry`).
  const account = signedIn ? (subjectOf(deps.session.accessToken()) ?? 'signed-in') : undefined;
  const accountNow = useRef(account);
  accountNow.current = account;
  const entry = useLinkEntry(deps, router, accountNow, () => setReceived((n) => n + 1));
  // Signing out of a signed-in session clears any held link and its notices; one held while signed out waits for the sign-in.
  useEffect(() => {
    if (wasSignedIn.current && !signedIn) {
      entry?.dismiss();
      // Only on leaving a signed-in session (T-1769): a launch that is still restoring keeps the pending payment.
      pendingLoad.clear();
      unansweredAsks.clear();
      forgetNotificationSaves();
      deps.perDiemSends.dropIntents();
      // The step a member was refused on (T-1754) is theirs, not the next member's.
      if (deps.consent.get().returnTo !== undefined) deps.consent.set({ pending: deps.consent.get().pending });
    }
    wasSignedIn.current = signedIn;
  }, [signedIn, entry, deps.perDiemSends, deps.consent]);
  // The lock of whoever is signed in now, not the last member's (T-1937).
  useEffect(() => void deps.perDiemSends.refresh(), [account, deps.perDiemSends]);
  // A request link (T-1136): held in memory when the app opens on one, claimed once the member is signed in, owes no consent and
  // is past the sign-up screens (consent, profile, verification are (auth) screens), and T1 is approved. The token never enters a
  // route, a query string or a log, so the sign-in redirect does not carry it: this holder does.
  // Nor does a link or a notice take the member off the emergency screen while a sign-in is being finished (T-2137).
  const settled = signedIn && !pendingConsent && !(finishing.current && onEmergency) && segments.length > 0 && segments[0] !== '(auth)' && !segments[0]!.startsWith('+') && !segments[0]!.startsWith('[');
  useEffect(() => {
    if (entry && settled && account) void entry.settle(account);
  }, [entry, settled, account, received, segments.join('/')]);
  const target = signedIn && finishing.current ? undefined : guard(signedIn, segments, link.current.held, pendingConsent, refusedOn);
  // The stored appearance (T-1021): read once per sign-in, held back for at most APPEARANCE_HOLD_MS behind a neutral
  // system-themed frame, and written to the shared store even when it arrives later (the mode then switches once).
  // Signed out there is no account, so the system decides and the store goes back to `system`.
  const shared = deps.appearance;
  const theme = useStore(shared.store).theme;
  const [released, setReleased] = useState(false);
  useEffect(() => {
    if (!signedIn) {
      resetSharedAppearance(shared);
      forgetUnanswered();
      forgetUnsettledOrder();
      forgetEsimPurchase();
      setReleased(false);
      return;
    }
    let live = true;
    // A choice the member makes (or a read the Appearance screen does) while this one is late wins over it.
    const began = shared.store.get();
    const release = () => live && setReleased(true);
    const timer = setTimeout(release, APPEARANCE_HOLD_MS);
    // A stub or demo double may throw at once or have no preferences at all: that is a failed read, not a crash.
    let read: Promise<unknown>;
    try {
      read = Promise.resolve(deps.api.preferences.get());
    } catch (e) {
      read = Promise.reject(e);
    }
    read.then(
      (p) => {
        if (!live) return;
        if (shared.store.get() === began) shared.store.patch({ theme: asTheme((p as { theme?: unknown } | undefined)?.theme) });
        release();
      },
      release,
    );
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [signedIn, shared, deps.api]);
  const held = restoring || (signedIn && !released);
  // A tapped notice (T-1855) opens once the app shows a signed-in screen: past a consent, the sign-up screens and the launch.
  useNoticeTap(deps, router, segments, signedIn, ready && !held && settled);
  const ScanSheet = deps.scanSheet;
  // The tab bar (T-1266): Card, Club and Pay show only while something behind them is on. A deep link to a hidden tab goes Home
  // once the reads are in; until then only Home and Help show.
  const tabs = useTabs(deps.api, account);
  const here = activeTab(segments);
  const hiddenHere = signedIn && tabs.read && here !== undefined && !tabs.shown.some((x) => x.key === here);
  useEffect(() => {
    if (ready && !restoring && hiddenHere) router.replace(HOME_HREF);
  }, [ready, restoring, hiddenHere, router]);
  // The header's back button (T-1943), for the route it is on.
  const back = useHeaderBack(router, backParent(segments, signedIn));
  // expo-router refuses to navigate before its root navigator has mounted.
  useEffect(() => {
    if (!ready || restoring || !target) return;
    router.replace(target);
  }, [ready, restoring, target, router]);
  return (
    <ThemeOverrideProvider value={held || !signedIn ? undefined : overrideOf(theme)}>
      <LocaleProvider value={deps.locale}>
        <ApiProvider value={deps.api}>
          <SharedAppearanceProvider value={shared}>
            <ConsentGateProvider value={deps.consent}>
              <SessionProvider value={deps.session}>
               <SignOutProvider value={deps.signOut}>
               <OpenSendsProvider value={deps.openSends}>
               <PerDiemSendsProvider value={deps.perDiemSends}>
               <SeenStoreProvider value={deps.seenStore}>
                <AuthenticatorProvider value={deps.authenticator}>
                 <BrowserSignInProvider value={deps.browserSignIn}>
                  <OpenerProvider value={deps.opener}>
                    <DeviceProvider value={deps.device}>
                     <SupportProvider value={deps.support ?? NO_SUPPORT}>
                      <RouterProvider value={router}>
                       <DeclineLinkContext.Provider value={decline}>
                       <FinishingSignInContext.Provider value={finishingSignIn}>
                        <ParamsProvider value={params}>
                          <View style={{ flex: 1 }}>
                          {/* While held the screen stays mounted (the router's Slot keeps its place and the sign-in redirect lands), but covered, inert and hidden from screen readers. */}
                          <View
                            style={{ flex: 1, opacity: held ? 0 : 1 }}
                            pointerEvents={held ? 'none' : 'auto'}
                            {...(held ? { 'aria-hidden': true, accessibilityElementsHidden: true, importantForAccessibility: 'no-hide-descendants' as const } : {})}
                          >
                            <TopOfScreen entry={entry} personas={segments[0] === '(auth)' ? deps.personas : undefined}>
                              <BackContext.Provider value={back}>
                                <Chrome signedIn={signedIn} segments={segments} router={router} tabs={tabs.shown}>
                                  {children}
                                </Chrome>
                              </BackContext.Provider>
                            </TopOfScreen>
                          </View>
                          {held ? <HeldFrame /> : null}
                          {/* Mounted for a signed-in member only (T-1922): signing out takes it from the tree, which ends an open scan. */}
                          {signedIn && ScanSheet ? <ScanSheet /> : null}
                          </View>
                        </ParamsProvider>
                       </FinishingSignInContext.Provider>
                       </DeclineLinkContext.Provider>
                      </RouterProvider>
                     </SupportProvider>
                    </DeviceProvider>
                  </OpenerProvider>
                 </BrowserSignInProvider>
                </AuthenticatorProvider>
               </SeenStoreProvider>
               </PerDiemSendsProvider>
               </OpenSendsProvider>
               </SignOutProvider>
              </SessionProvider>
            </ConsentGateProvider>
          </SharedAppearanceProvider>
        </ApiProvider>
      </LocaleProvider>
    </ThemeOverrideProvider>
  );
}

/**
 * Which tabs to show for this account: the status, the club features and the two surface probes, each read once per sign-in (not per
 * tab press). A failed read counts as off. `read` turns true once all four have answered or failed, so a hidden tab's deep link is
 * not sent Home before it is known to be hidden.
 */
function useTabs(api: Api, account: string | undefined): { shown: readonly TabDef[]; read: boolean } {
  const [state, setState] = useState<{ account: string; shown: readonly TabDef[] } | undefined>(undefined);
  useEffect(() => {
    if (!account) {
      setState(undefined);
      return;
    }
    let live = true;
    // A stub or demo double may throw at once or lack a read: that is a failed read.
    const ask = <T,>(read: () => Promise<T>): Promise<T | undefined> => {
      try {
        return read().then((v) => v, () => undefined);
      } catch {
        return Promise.resolve(undefined);
      }
    };
    const on = (read: () => Promise<unknown>) => surfaceOn(read).catch(() => false);
    void Promise.all([
      ask<ServiceStatus>(() => api.status.get()),
      ask<Capabilities>(() => api.club.getCapabilities()),
      on(() => api.requestLinks.list()),
      on(() => api.recipientInvites.list()),
    ]).then(([status, caps, requestLinkOn, inviteOn]) => {
      if (live) setState({ account, shown: visibleTabs({ status, features: caps?.features, requestLinkOn, inviteOn }) });
    });
    return () => void (live = false);
  }, [api, account]);
  const read = state !== undefined && state.account === account;
  return { shown: read ? state.shown : visibleTabs({ status: undefined, features: undefined, requestLinkOn: false, inviteOn: false }), read };
}

/**
 * A tapped notice (T-1855): the screen its template names waits in memory until `open`, for NOTICE_WAIT_MS, and for the member it was
 * tapped for, who is the one signed in, or else the last one. Only a route of the fixed map is kept, never the data.
 */
function useNoticeTap(deps: RootDeps, router: Router, segments: readonly string[], signedIn: boolean, open: boolean): void {
  const member = signedIn ? subjectOf(deps.session.accessToken()) : undefined;
  const last = useRef(deps.storedMember);
  if (signedIn) last.current = member;
  const waiting = useRef<WaitingNotice | undefined>(undefined);
  const [received, setReceived] = useState(0);
  useEffect(
    () =>
      deps.taps?.((data) => {
        waiting.current = { route: routeForNotice(data), at: Date.now(), member: last.current };
        setReceived((n) => n + 1);
      }),
    [deps],
  );
  const onHome = `/${segments.join('/')}` === NOTICE_HOME_HREF;
  useEffect(() => {
    const notice = waiting.current;
    if (!notice || !signedIn) return;
    const waits = noticeStillWaits(notice, member, Date.now());
    if (waits && !open) return;
    waiting.current = undefined;
    if (waits && !(onHome && notice.route === NOTICE_HOME_HREF)) router.push(notice.route);
  }, [received, signedIn, member, open, onHome, router]);
}

/**
 * What the header's back button does on this route (T-1943). Where the screen has said where it leads (a finished flow, T-1957), it goes
 * there as "Done" does, leaving nothing of the flow behind, and does nothing while a send is on its way. Otherwise it goes one step back,
 * and with nothing behind (a link, a notice, a reload) to the first screen of the route's tab, or Home.
 */
function useHeaderBack(router: Router, parent: Href | undefined) {
  const flow = useContext(FlowEndContext);
  const end = useStore(flow);
  if (parent === undefined) return undefined;
  return {
    off: end?.blocked === true,
    press: () => {
      const now = flow.get();
      if (now) {
        if (!now.blocked) finish(router, now.href);
      } else if (router.canGoBack?.() ?? true) router.back();
      else finish(router, parent);
    },
  };
}

/** Stands in for the request-link entry's store where the build takes no link. */
const NO_ENTRY = createStore<LinkEntryState>({ waiting: false });

/**
 * What sits above every screen: a tapped link's notice and the development persona bar. With either there, it takes the top safe area
 * and the screen under it does not. The tree keeps one shape, so a notice that comes or goes never remounts the screen.
 */
function TopOfScreen({ entry, personas, children }: { entry: LinkEntry | undefined; personas: PersonaPicker | undefined; children: ReactNode }) {
  const locale = useLocale();
  const insets = useInsets();
  const s = useStore(entry?.store ?? NO_ENTRY);
  const text = s.waiting ? t('pay.link.waitingVerify', locale) : s.message ? t(s.message.key, locale, s.message.vars) : undefined;
  const taken = !!text || personas !== undefined;
  // The keyboard code measures the screen from its parent, so it is told how much of the window is above it.
  const [above, setAbove] = useState(0);
  const tone = s.waiting ? 'info' : s.message?.key === 'pay.link.claimed' ? 'success' : 'warning';
  return (
    <>
      <View testID="screen-top" style={{ paddingTop: taken ? insets.top : 0 }} onLayout={(e) => setAbove(e.nativeEvent.layout.height)}>
        {entry && text ? <Banner tone={tone} body={text} action={{ label: t('pay.link.dismiss', locale), onPress: entry.dismiss }} testID="link-notice" /> : null}
        {personas ? <PersonaBar picker={personas} /> : null}
      </View>
      <TopTakenContext.Provider value={taken}>
        <AboveContext.Provider value={taken ? above : 0}>{children}</AboveContext.Provider>
      </TopTakenContext.Provider>
    </>
  );
}

/** The request-link entry for this app instance: it listens for URLs and holds the one request link until it can be claimed. */
function useLinkEntry(deps: RootDeps, router: Router, account: { current: string | undefined }, onReceive: () => void): LinkEntry | undefined {
  const latest = useRef(router);
  latest.current = router;
  const made = useRef<{ deps: RootDeps; entry: LinkEntry | undefined } | undefined>(undefined);
  if (made.current?.deps !== deps) {
    const base = deps.linkBase;
    let entry: LinkEntry | undefined;
    if (base) {
      const model = createRequestLinkModel({ links: deps.api.requestLinks, share: () => Promise.resolve(), router: { push: (h) => latest.current.push(h), replace: (h) => latest.current.replace(h), back: () => latest.current.back(), finish: (h) => finish(latest.current, h) }, linkBase: base, locale: deps.locale, gate: deps.consent });
      entry = createLinkEntry({ model, kyc: deps.api.kyc, base, scrub: deps.scrubUrl });
    }
    made.current = { deps, entry };
  }
  const entry = made.current.entry;
  useEffect(() => {
    const urls = deps.urls;
    if (!entry || !urls) return;
    let live = true;
    const take = (u: string) => {
      if (entry.receive(u, account.current)) onReceive();
    };
    void urls.initial().then((u) => live && u && take(u), () => undefined);
    const off = urls.subscribe(take);
    return () => {
      live = false;
      off();
    };
  }, [entry, deps.urls]);
  return entry;
}

/** Shown while a signed-in launch waits for the stored appearance: the loading skeleton on the system canvas, no content. */
function HeldFrame() {
  const th = useTheme();
  const insets = useInsets();
  return (
    <View testID="appearance-held" style={{ ...StyleSheet.absoluteFill, padding: th.space[4], paddingTop: insets.top || th.space[4], backgroundColor: th.color.bg.canvas }}>
      <Skeleton />
    </View>
  );
}

/**
 * The screen, with the five-tab bar under it for a signed-in member on a tab's first screen (T-0673, T-1943); a deeper screen has the
 * back button instead. The tree keeps one shape either way, so going deeper does not remount the router's `Slot`.
 */
function Chrome({ signedIn, segments, router, tabs, children }: { signedIn: boolean; segments: readonly string[]; router: Router; tabs: readonly TabDef[]; children?: ReactNode }) {
  const locale = useLocale();
  const active = isTabRoot(segments) ? activeTab(segments) : undefined;
  const bar = signedIn && active !== undefined;
  return (
    <View style={{ flex: 1 }}>
      <BottomTakenContext.Provider value={bar}>
        <View style={{ flex: 1 }}>{children}</View>
      </BottomTakenContext.Provider>
      {bar ? (
        <TabBar
          testID="tab-bar"
          active={active}
          items={tabs.map((x) => ({ key: x.key, label: t(x.label, locale), icon: x.icon }))}
          onSelect={(key) => {
            const tab = tabs.find((x) => x.key === key);
            if (tab) finish(router, tab.href);
          }}
        />
      ) : null}
    </View>
  );
}

/** The development build's strip above sign-in: which seeded person the passkey belongs to. */
function PersonaBar({ picker }: { picker: PersonaPicker }) {
  const th = useTheme();
  const locale = useLocale();
  const [people, setPeople] = useState<readonly DemoPersona[]>([]);
  const [current, setCurrent] = useState(picker.current());
  useEffect(() => {
    let live = true;
    void picker.load().then((p) => live && setPeople(p));
    return () => void (live = false);
  }, [picker]);
  return (
    <View testID="dev-persona-bar" style={{ padding: th.space[3], gap: th.space[2], backgroundColor: th.color.bg.surface, borderBottomWidth: th.borderWidth.default, borderBottomColor: th.color.border.strong }}>
      <Txt variant="caption" tone="secondary">{t(current ? 'dev.persona.label' : 'dev.persona.none', locale)}</Txt>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: th.space[2] }}>
        {people.map((p) => (
          <Pressable
            key={p.key}
            testID={`dev-persona-${p.key}`}
            accessibilityRole="radio"
            accessibilityState={{ selected: p.key === current }}
            onPress={() => {
              picker.choose(p.key);
              setCurrent(p.key);
            }}
            style={{ paddingHorizontal: th.space[3], paddingVertical: th.space[2], borderRadius: th.radius.md, backgroundColor: p.key === current ? th.color.action.primarySubtle : 'transparent', borderWidth: th.borderWidth.default, borderColor: p.key === current ? th.color.action.primary : th.color.border.strong }}
          >
            <Txt variant="caption">{`${p.name} · ${p.market}`}</Txt>
          </Pressable>
        ))}
      </View>
    </View>
  );
}

/**
 * The development build signs as a picked persona. Every other build uses the platform's passkeys: the phone's, bound to this
 * build's relying party, when the native bindings are present (T-1252), otherwise the browser's WebAuthn.
 */
export function chooseAuthenticator(persona: () => string | undefined, credentials?: CredentialsContainer, native?: NativeBindings, appEnv?: AppEnv): Authenticator {
  if (process.env.EXPO_PUBLIC_APP_ENV === 'development') {
    const devices = new Map<string, Promise<SeededDevice>>();
    return seededAuthenticator(async () => {
      const key = persona();
      if (!key) return undefined;
      if (!devices.has(key)) devices.set(key, import('@zuz/ports/seeded').then(({ SeededPasskey }) => SeededPasskey.fromSeed(key) as Promise<SeededDevice>));
      return devices.get(key);
    });
  }
  if (native && appEnv) return nativeAuthenticator(native.passkey, expectedRpId(appEnv));
  return webAuthnAuthenticator(credentials);
}

/**
 * Saved payment methods are P08's, which is not built: a development build offers the simulator's card
 * fixture so the auto-reload rule (T-0525) can be set against the local stack; other builds have none yet.
 */
const simulatorCard: (() => Promise<readonly SavedPaymentMethod[]>) | undefined =
  process.env.EXPO_PUBLIC_APP_ENV === 'development' ? async () => [{ id: 'pm_ok', label: 'Simulator test card' }] : undefined;

const loadPersonas: (() => Promise<readonly DemoPersona[]>) | undefined =
  process.env.EXPO_PUBLIC_APP_ENV === 'development' ? () => import('@zuz/demo/personas').then((m) => m.PERSONAS.map(({ key, name, market }) => ({ key, name, market }))) : undefined;

export interface Platform {
  fetch?: typeof fetch;
  credentials?: CredentialsContainer | undefined;
  storage?: Storage | undefined;
  /** `?persona=` on web: a recording opens the app already signed-in-ready as someone. */
  persona?: string | undefined;
  /** The browser's language. A phone's comes with its native bindings (T-1931). */
  language?: string | undefined;
  /** The browser's navigator, for the device binding (T-0528). */
  navigator?: BrowserNavigator | undefined;
  /** The browser's locks, which keep two tabs from sending at once (T-1937); a phone needs none. */
  locks?: WebLocks | undefined;
  /** The native modules of a phone build (T-1250); absent on web and in tests. */
  native?: NativeBindings | undefined;
  /** The clock the session refresh reads expiry from (T-1251); the real one when absent. */
  now?: Now | undefined;
  /** The server side of push registration (T-1255); absent: the app's own, bound to the push-token operations (T-1258). Only used when native bindings are present. */
  pushRegistrar?: PushRegistrar | undefined;
}

export function createRootDeps(config: MobileConfig, platform: Platform = {}): RootDeps {
  // On a phone the tokens and the install id live in the secure store; on web and in tests (no native bindings) it is memory plus localStorage.
  const secure = platform.native?.secureStore;
  // A store failure is reported in fixed words that hold nothing of the record.
  pendingLoad.bind(secure, (e) => console.warn(e.message));
  // The passes through the pay flow that left the phone (T-1957): this device only, kept through sign-out.
  spentFlows.bind(secure ? secureInstallIdStore(secure) : platform.storage, platform.now);
  const stored = secure ? secureSession(secure, installId(secureInstallIdStore(secure), () => uuidv7())) : memorySession(installId(platform.storage, () => uuidv7()));
  // On a phone the push token follows the session (T-1255): registered after sign-in and a restored session, removed on sign-out. Never on web.
  // The wrapper is the session everything else sees (the refresh, the client, the screens), so no sign-in or sign-out goes around it.
  // The registrar is the API's (T-1258), read through `api` once it exists: the client below reads the session, and the session wraps the registrar.
  const session = platform.native ? withPush(stored, platform.pushRegistrar ?? { register: (t) => api.push.register(t), remove: (a) => api.push.remove(a) }, platform.native.push) : stored;
  // On a phone the stored session is restored at launch and refreshed before it expires (T-1251); on web nothing is restored (refresh on web is out of scope).
  const signOutListeners = new Set<() => void>();
  const signedOut = () => signOutListeners.forEach((l) => l());
  // Which count of the session a refused refresh ended: any sign-in or sign-out after it moves the count on.
  let expiredAt: number | undefined;
  const refresher = secure
    ? createSessionRefresher({
        session,
        now: platform.now ?? (() => new Date()),
        refresh: sdkRefresh({ baseUrl: config.apiUrl, fetch: platform.fetch }),
        onSignedOut: () => {
          expiredAt = session.generation();
          signedOut();
        },
      })
    : undefined;
  // Read before the restore, which takes the stored pair.
  const storedMember = subjectOf(session.stored()?.accessToken);
  const restore = refresher?.restore();
  const push = platform.native?.push;
  let persona = platform.persona;
  const authenticator = chooseAuthenticator(() => persona, platform.credentials, platform.native, config.appEnv);
  // Every money call carries a fresh passkey step-up (REQ-AUTH-006): the client asks for one just before
  // it sends, and this build's authenticator signs the challenge. `limitMs` cuts off either of the two requests, never the passkey sheet.
  const stepUp = async (limitMs?: number): Promise<string> => {
    const limited = async <T,>(request: (signal?: AbortSignal) => Promise<T>): Promise<T> => {
      if (limitMs === undefined) return request();
      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(), limitMs);
      try {
        return await request(abort.signal);
      } finally {
        clearTimeout(timer);
      }
    };
    const { options } = await limited((signal) => client.post('/auth/step-up', { body: {}, ...(signal ? { signal } : {}) }));
    const response = (await authenticator.get(options)) as Record<string, never>;
    const { stepUpToken } = await limited((signal) => client.post('/auth/step-up', { body: { response }, ...(signal ? { signal } : {}) }));
    if (!stepUpToken) throw new Error('Step-up returned no token');
    return stepUpToken;
  };
  const client: ReturnType<typeof createClient> = createClient({
    baseUrl: config.apiUrl,
    timeoutMs: API_TIMEOUT_MS,
    // The one-time-code token goes only with a request made with no member signed in: a member's own request never takes it.
    getAccessToken: refresher
      ? async () => {
          const asMember = session.accessToken() !== undefined;
          return (await refresher.accessToken()) ?? (asMember ? undefined : session.otpSession());
        }
      : () => session.accessToken() ?? session.otpSession(),
    getStepUpToken: () => stepUp(),
    ...(platform.fetch ? { fetch: platform.fetch } : {}),
  });
  // A client that sends the given access token, and the step-up token taken for it, and no other.
  const clientFor = (accessToken: string, stepUpToken?: string) =>
    createClient({ baseUrl: config.apiUrl, timeoutMs: API_TIMEOUT_MS, getAccessToken: () => accessToken, ...(stepUpToken ? { getStepUpToken: () => stepUpToken } : {}), ...(platform.fetch ? { fetch: platform.fetch } : {}) });
  // A per-diem send takes its step-up before it pins the token (T-1738), and a step-up that never answers must not hold the send for ever.
  const api = sdkApi(client, session, { clientFor, stepUp: () => stepUp(SEND_CALL_TIMEOUT_MS), ...(refresher ? { renew: () => refresher.accessToken() } : {}), ...(simulatorCard ? { paymentMethods: simulatorCard } : {}) });
  const consent = createConsentGate();
  // The listeners re-render the layout, which drops what the session held and sends the member to sign-in, as when a refresh is refused.
  const signOut = createSignOut({
    session,
    client: api.session.signOut,
    afterClear: () => {
      consent.set({ pending: false });
      signedOut();
    },
    recheck: refresher?.check,
  });
  const opener: Opener = { openURL: (url) => Linking.openURL(url).then(() => undefined), openSettings: () => Linking.openSettings() };
  // This device only, as the install id; the browser's storage on web (T-1900).
  const openSends = createOpenSends(secure ? secureInstallIdStore(secure) : platform.storage);
  return {
    api,
    session,
    signOut,
    openSends,
    perDiemSends: createPerDiemSends({ api: api.perDiem, openSends, session, locks: secure ? 'one_screen' : platform.locks }),
    authenticator,
    opener,
    // A phone's own language (T-1931), which holds a choice made for this app in the phone's settings; a browser's on web.
    locale: appLocale(platform.native ? platform.native.language : platform.language),
    // A phone answers from its own modules (T-1254); web and tests keep the browser's.
    device: platform.native?.device ?? webDevice(platform.navigator),
    ...(platform.native?.scanSheet ? { scanSheet: platform.native.scanSheet } : {}),
    ...(platform.native?.browserSignIn ? { browserSignIn: platform.native.browserSignIn } : {}),
    seenStore: createSeenStore({ secure, storage: platform.storage }),
    consent,
    appearance: createSharedAppearance(),
    ...(restore ? { restore } : {}),
    ...(push?.onTap ? { taps: push.onTap.bind(push) } : {}),
    ...(storedMember ? { storedMember } : {}),
    sessionExpired: () => expiredAt === session.generation(),
    watchSignOut: (listener) => {
      signOutListeners.add(listener);
      return () => void signOutListeners.delete(listener);
    },
    ...(config.support ? { support: config.support } : {}),
    linkBase: legalBuild().webBaseUrl,
    scrubUrl: () => {
      // Web only: native has no address bar. Keeps the path and query, drops the fragment (the request link's token).
      const w = globalThis as { location?: { hash?: string; pathname?: string; search?: string }; history?: { replaceState?: (s: unknown, t: string, u: string) => void } };
      if (w.location?.hash && w.history?.replaceState) w.history.replaceState(null, '', `${w.location.pathname ?? '/'}${w.location.search ?? ''}`);
    },
    urls: { initial: () => Linking.getInitialURL(), subscribe: (listener) => {
        const sub = Linking.addEventListener('url', ({ url }) => listener(url));
        return () => sub.remove();
      },
    },
    ...(loadPersonas ? { personas: { load: loadPersonas, current: () => persona, choose: (key: string) => void (persona = key) } } : {}),
  };
}

const first = (v: string | string[] | undefined): string | undefined => (Array.isArray(v) ? v[0] : v);

/** The app's `Router` over expo-router's. `dismissAll` is asked for only with something to close: with nothing, no screen handles it. */
export function bindRouter(expo: ReturnType<typeof useExpoRouter>): Required<Router> {
  return {
    push: (h) => expo.push(h as ExpoHref),
    replace: (h) => expo.replace(h as ExpoHref),
    back: () => expo.back(),
    canGoBack: () => expo.canGoBack(),
    finish: (h) => {
      if (expo.canDismiss()) expo.dismissAll();
      expo.replace(h as ExpoHref);
    },
  };
}

export default function RootLayout() {
  const expo = useExpoRouter();
  const segments = useSegments();
  const search = useGlobalSearchParams();
  const ready = useRootNavigationState()?.key !== undefined;
  const params = useMemo(() => Object.fromEntries(Object.entries(search).map(([k, v]) => [k, first(v)])), [search]);
  const router = useMemo<Router>(() => bindRouter(expo), [expo]);
  const deps = useRef<RootDeps | undefined>(undefined);
  const [, setSessionTick] = useState(0);
  deps.current ??= createRootDeps(parseMobileConfig(buildEnv()), {
    credentials: globalThis.navigator?.credentials,
    storage: typeof localStorage === 'undefined' ? undefined : localStorage,
    persona: params['persona'],
    language: globalThis.navigator?.language,
    navigator: globalThis.navigator,
    locks: globalThis.navigator?.locks,
    native: nativeBindings(),
  });
  const root = deps.current;
  // The launch restores the stored session before the member is routed (T-1251); a refused refresh later re-renders so the guard sees the sign-out.
  const [restoring, setRestoring] = useState(root.restore !== undefined);
  useEffect(() => {
    let live = true;
    // Whatever the restore does, the cover comes off: a launch must never hang behind it.
    void root.restore?.catch(() => undefined).finally(() => live && setRestoring(false));
    const off = root.watchSignOut?.(() => setSessionTick((n) => n + 1));
    return () => {
      live = false;
      off?.();
    };
  }, [root]);
  return (
    <RootLayoutView deps={root} router={router} segments={segments} params={params} ready={ready} restoring={restoring}>
      <Slot />
    </RootLayoutView>
  );
}
