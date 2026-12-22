// M32 emergency (T-0730, T-1856): one button calls the emergency line. It needs the opener and the configured number only, and
// dials before anything else, so no network or account data can delay the call.
import type { Opener } from '../../src/linking.ts';
import { createStore, type Store } from '../../src/model.ts';
import { telUrl, type SupportContacts } from '../../src/support.ts';

export interface EmergencyState {
  /** The last tap could not start a call: the screen shows the number to dial by hand. */
  dialFailed: boolean;
}

export interface EmergencyDeps {
  opener: Opener;
  support: SupportContacts;
}

export interface EmergencyModel {
  store: Store<EmergencyState>;
  /** The one button: dial the emergency line. Every tap dials. */
  callForHelp(): Promise<void>;
  /** False when no emergency number is configured: nothing is dialled (T-1267). */
  readonly available: boolean;
}

export function createEmergencyModel(deps: EmergencyDeps): EmergencyModel {
  const store = createStore<EmergencyState>({ dialFailed: false });
  const number = deps.support.emergency;

  return {
    store,
    available: Boolean(number),

    async callForHelp() {
      if (!number) return;
      store.patch({ dialFailed: false });
      try {
        await deps.opener.openURL(telUrl(number));
      } catch {
        store.patch({ dialFailed: true });
      }
    },
  };
}
