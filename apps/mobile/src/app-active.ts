// The app coming back to the front (T-1770), over React Native's `AppState`.
import { AppState } from 'react-native';
import type { AppStateSource } from './scanner.ts';

/** Calls `listener` on each change into `active`; the returned function stops it. */
export function onAppActive(listener: () => void, source: AppStateSource & { currentState?: string | null | undefined } = AppState): () => void {
  let last = source.currentState;
  const sub = source.addEventListener('change', (state) => {
    const was = last;
    last = state;
    if (state === 'active' && was !== 'active') listener();
  });
  return () => sub.remove();
}
