// The way out of a finished flow (T-1957). While a screen gives an address, the phone's own back goes there through `Router.finish`, so
// nothing of the flow stays behind; while the screen is `blocked` (a send on its way) it does nothing, for 30 seconds at most, so a call
// that never answers does not hold the member. What holds is also put in `FlowEndContext`, for the back button of the header.
import { createContext, useContext, useEffect, useRef, useState } from 'react';
import { BackHandler, Platform } from 'react-native';
import { createStore, type Store } from './model.ts';
import { finish, RouterContext, type Href } from './navigation.ts';

export const FLOW_HOME: Href = '/(tabs)/home';
export const BLOCK_MS = 30_000;

export interface FlowEnd {
  href: Href;
  blocked: boolean;
}

export const FlowEndContext = createContext<Store<FlowEnd | undefined>>(createStore<FlowEnd | undefined>(undefined));

/** Answers what "Done" does. With no `href` the screen is not at an end and back is left as it is. `onEnd` runs when the screen is left either way (T-1949). */
export function useFlowEnd({ href, blocked = false, onEnd }: { href?: Href | undefined; blocked?: boolean; onEnd?: () => void }): () => void {
  const ended = useRef(onEnd);
  ended.current = onEnd;
  const router = useContext(RouterContext);
  const store = useContext(FlowEndContext);
  const [waited, setWaited] = useState(false);
  useEffect(() => {
    if (!blocked) return;
    const timer = setTimeout(() => setWaited(true), BLOCK_MS);
    return () => {
      clearTimeout(timer);
      setWaited(false);
    };
  }, [blocked]);
  const held = blocked && !waited;
  useEffect(() => {
    if (href === undefined) return;
    const end = { href, blocked: held };
    store.set(end);
    // A browser has no back button of the phone's, and react-native-web's BackHandler only warns.
    const sub =
      Platform.OS === 'web'
        ? undefined
        : BackHandler.addEventListener('hardwareBackPress', () => {
            if (!held && router) {
              ended.current?.();
              finish(router, href);
            }
            return true;
          });
    return () => {
      sub?.remove();
      if (store.get() === end) store.set(undefined);
    };
  }, [href, held, router, store]);
  return () => {
    if (href === undefined || !router) return;
    ended.current?.();
    finish(router, href);
  };
}
