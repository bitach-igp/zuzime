// Navigation seam. Screens get a `Router` through `useRouter()`; the real app binds expo-router
// (see README.md: a one-line adapter maps `useRouter` from expo-router onto this interface).
// Keeping the seam lets the view models and tests run without the Expo SDK.
import { createContext, useContext } from 'react';
import type { ServiceStatus } from './api.ts';
import type { TabIconName } from './components/Icon.tsx';
import type { CopyKey } from './i18n.ts';

export type Href = string;

/** The 'What do you want to do today?' choice (T-1113): outside the tabs, so it has no tab bar and the member leaves it with Skip to home. */
export const INTENT_HREF = '/intent';

export const SIGN_IN_HREF = '/(auth)/sign-in';
export const EMERGENCY_HREF = '/help/emergency';

/** The emergency screen (T-2137) opens with no session and whatever the member owes: it shows nothing of an account and asks the API for nothing. */
export const isEmergency = (segments: readonly string[]): boolean => `/${segments.join('/')}` === EMERGENCY_HREF;

export interface Router {
  push(href: Href): void;
  replace(href: Href): void;
  back(): void;
  /** Whether `back` leads anywhere (T-1943). The app and `memoryRouter` have it. */
  canGoBack?(): boolean;
  /** Goes to a screen and leaves nothing of the flow behind it (T-1957). The app and `memoryRouter` always have it; call `finish()`. */
  finish?(href: Href): void;
}

/** Leaves a finished flow through `router.finish`; a stand-in without it has no stack to empty, so it replaces. */
export function finish(router: Router, to: Href): void {
  if (router.finish) router.finish(to);
  else router.replace(to);
}

export const RouterContext = createContext<Router | undefined>(undefined);
export const RouterProvider = RouterContext.Provider;

export function useRouter(): Router {
  const r = useContext(RouterContext);
  if (!r) throw new Error('RouterProvider is missing');
  return r;
}

/** Route params come from the URL on the real app; tests pass them directly. */
export const ParamsContext = createContext<Readonly<Record<string, string | undefined>>>({});
export const ParamsProvider = ParamsContext.Provider;
export const useParams = (): Readonly<Record<string, string | undefined>> => useContext(ParamsContext);

/** In-memory router for tests and previews. */
export function memoryRouter(initial: Href = '/'): Required<Router> & { history: Href[]; current: () => Href } {
  const history: Href[] = [initial];
  return {
    history,
    current: () => history[history.length - 1] ?? initial,
    push: (href) => void history.push(href),
    replace: (href) => void history.splice(history.length - 1, 1, href),
    back: () => void (history.length > 1 && history.pop()),
    canGoBack: () => history.length > 1,
    finish: (href) => void history.splice(0, history.length, href),
  };
}

/** Builds a route with query params; values are encoded, never trusted as structure. */
export function href(path: string, params: Record<string, string | undefined> = {}): Href {
  const q = Object.entries(params)
    .filter((e): e is [string, string] => e[1] !== undefined)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&');
  return q ? `${path}?${q}` : path;
}

/** The five bottom tabs (T-0673): each is the root of a screen group that already exists, so no route moves and every deep link still lands where it did. */
export interface TabDef {
  key: 'home' | 'card' | 'club' | 'pay' | 'help';
  /** The first route segment of every screen the tab owns. */
  root: string;
  href: Href;
  label: CopyKey;
  icon: TabIconName;
}
export const TABS: readonly TabDef[] = [
  { key: 'home', root: '(tabs)', href: '/(tabs)/home', label: 'tabs.home', icon: 'tab-home' },
  { key: 'card', root: 'card', href: '/card', label: 'tabs.card', icon: 'tab-card' },
  { key: 'club', root: 'club', href: '/club', label: 'tabs.club', icon: 'tab-club' },
  { key: 'pay', root: 'pay', href: '/pay', label: 'tabs.pay', icon: 'tab-pay' },
  { key: 'help', root: 'help', href: '/help', label: 'tabs.help', icon: 'tab-help' },
];

/** The tab a route belongs to, or undefined for a screen outside the tabs (sign-in, add money, wallet detail, settings). */
export const activeTab = (segments: readonly string[]): TabDef['key'] | undefined => TABS.find((t) => t.root === segments[0])?.key;

/** The add-on flags the Club tab opens onto (config/flags.json); the API reports them under `features`. */
const CLUB_FLAGS = ['esim.airalo', 'esim.holafly', 'insurance.coverGenius', 'concierge.partner'] as const;

/**
 * The tabs worth showing (T-1266), in `TABS` order. Home and Help always. Card while the card capability answers (ok or degraded: Home shows
 * the incident). Pay while p2p does, or the request-link or recipient-invite surface answers. Club while any add-on flag is on.
 * Anything not read (no status, no features, a failed probe) leaves its tab out: a tab stays hidden until it is known to lead somewhere.
 */
export function visibleTabs(input: { status: ServiceStatus | undefined; features: Readonly<Record<string, boolean>> | undefined; requestLinkOn: boolean; inviteOn: boolean }): readonly TabDef[] {
  const up = (s: string | undefined) => s === 'ok' || s === 'degraded';
  const caps = input.status?.capabilities;
  const on: Record<TabDef['key'], boolean> = {
    home: true,
    help: true,
    card: up(caps?.card),
    pay: up(caps?.p2p) || input.requestLinkOn || input.inviteOn,
    club: CLUB_FLAGS.some((f) => input.features?.[f] === true),
  };
  return TABS.filter((t) => on[t.key]);
}


/** True on the first screen of a tab, where the tab bar is the way around (T-1943). */
export const isTabRoot = (segments: readonly string[]): boolean => TABS.some((t) => t.root === segments[0] && segments.length === (t.key === 'home' ? 2 : 1));

/**
 * Whether a route has a back button (T-1943), and where it leads when nothing is behind (a link, a notice, a reload): the first screen
 * of the route's tab, or Home. Undefined, for no button: signed out, a tab's first screen, the first-time choice and the `(auth)`
 * screens, all but the identity check, which is opened from Home. Signed out, only the emergency screen has one, to sign-in (T-2137).
 */
export function backParent(segments: readonly string[], signedIn: boolean): Href | undefined {
  const [first] = segments;
  if (!signedIn) return isEmergency(segments) ? SIGN_IN_HREF : undefined;
  if (first === undefined || first.startsWith('+') || `/${first}` === INTENT_HREF || isTabRoot(segments)) return undefined;
  if (first === '(auth)' && segments[1] !== 'kyc') return undefined;
  return (TABS.find((t) => t.root === first) ?? TABS[0]!).href;
}

/** The header's back button: the root layout decides it, `Screen` draws it. */
export interface Back {
  /** A finished flow's send is on its way (T-1957): the button is there and does nothing. */
  off: boolean;
  press(): void;
}

export const BackContext = createContext<Back | undefined>(undefined);
export const useBack = (): Back | undefined => useContext(BackContext);
