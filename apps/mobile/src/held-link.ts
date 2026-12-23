// The link the root layout holds for after sign-in (T-1949). A screen that offers "Not now" on such a link says it was
// declined, so that the layout forgets it, token and all.
//
// The layout is also the one place that decides where a member goes after sign-in (T-1975). The sign-in screen only says
// that it is finishing one, so that the layout waits while the screen walks the steps owed; it then ends at "/", and the
// layout sends the member from there to the held link, or Home.
import { createContext, useContext } from 'react';

export const DeclineLinkContext = createContext<() => void>(() => undefined);

export const useDeclineLink = (): (() => void) => useContext(DeclineLinkContext);

export const FinishingSignInContext = createContext<() => void>(() => undefined);

export const useFinishingSignIn = (): (() => void) => useContext(FinishingSignInContext);
