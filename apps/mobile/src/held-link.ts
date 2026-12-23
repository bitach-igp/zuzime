// The link the root layout holds for after sign-in (T-1949, T-1975), as one small state: the address, for whom it waits,
// and whether it has been opened (an opened link is held no longer). Every transition is here; the layout only calls them.
//
// The layout is also the one place that decides where a member goes after sign-in. The sign-in screen only says that it is
// finishing one, so that the layout waits while the screen walks the steps owed; it then ends at "/", and the layout sends
// the member from there to the held link, or Home.
import { createContext, useContext } from 'react';

export interface HeldLink {
  /** Where the member goes once signed in and past every step owed. */
  held?: string | undefined;
  /** A link a session expired on: it waits for that member and no other, also when it is left and opened again. */
  bound?: { link: string; member: string } | undefined;
  /** A link that was declined, or whose session ended on it: not taken up again for as long as its screen is still there. */
  declined?: string | undefined;
  signedIn: boolean;
  /** The signed-in member, where the token says. */
  member?: string | undefined;
}

export const NO_LINK: HeldLink = { signedIn: false };

export interface LinkSeen {
  /** The link screen on top, as an address (`resumable`); undefined on any other screen. */
  screen?: string | undefined;
  signedIn: boolean;
  member?: string | undefined;
  /** The session stands ended by a refused refresh, not by the member. */
  expired: boolean;
  /** A step is still owed, or may be: a consent, or a sign-in being finished. A link reached now is not opened yet. */
  waiting: boolean;
}

/** The links that carry a token; the other held address is an assistant's request (`/connect/…`). */
export const isTokenLink = (link: string): boolean => link.startsWith('/(auth)/');

/** What is held after this look at the app. The same look twice answers the same. */
export function seeLink(state: HeldLink, now: LinkSeen): HeldLink {
  const { screen, signedIn, member } = now;
  let { held, bound } = state;
  let declined = screen === state.declined ? state.declined : undefined;
  if (state.signedIn && !signedIn) {
    // The session ended. What was held goes with it, unless it expired: then the link on screen, or else the one not yet
    // opened, waits for the member whose session it was.
    const token = screen !== undefined && isTokenLink(screen) ? screen : undefined;
    const kept = now.expired && state.member !== undefined ? (token !== undefined && token !== declined ? token : held) : undefined;
    held = kept;
    bound = kept === undefined ? undefined : { link: kept, member: state.member! };
    declined = kept === undefined ? token : undefined;
  } else if (!state.signedIn && signedIn) {
    if (bound && bound.link === held && bound.member !== member) held = undefined;
    bound = undefined;
  }
  if (screen !== undefined) {
    if (signedIn) held = now.waiting && declined === undefined ? screen : undefined; // a link reached signed in takes the place of the held one
    else if (declined === undefined) held = screen;
  }
  return { held, bound, declined, signedIn, member: signedIn ? member : undefined };
}

/** "Not now", or the phone's back, on the link screen: nothing of it is kept. */
export function declineLink(state: HeldLink, screen: string | undefined): HeldLink {
  return { ...state, held: undefined, bound: state.bound?.link === screen ? undefined : state.bound, declined: screen };
}

export const DeclineLinkContext = createContext<() => void>(() => undefined);

export const useDeclineLink = (): (() => void) => useContext(DeclineLinkContext);

/** Says a sign-in is being finished; the answer is called once the screen has sent the member on. */
export const FinishingSignInContext = createContext<() => () => void>(() => () => undefined);

export const useFinishingSignIn = (): (() => () => void) => useContext(FinishingSignInContext);
