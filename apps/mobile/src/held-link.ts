// The link the root layout holds for after sign-in (T-1949). A screen that offers "Not now" on such a link says it was
// declined, so that the layout forgets it, token and all.
import { createContext, useContext } from 'react';

export const DeclineLinkContext = createContext<() => void>(() => undefined);

export const useDeclineLink = (): (() => void) => useContext(DeclineLinkContext);
