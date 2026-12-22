// Where the one-time prompts are remembered (T-1758, REQ-WAL-015): the native secure store on a phone, localStorage on the web. The gates
// (app/intent.model.ts) write only the flag value, under an account-keyed name the secure store's key rule accepts, and keep the answer
// in memory for the run when there is no store or a write throws.
import { createContext, useContext } from 'react';
import type { IntentSeenStore } from '../app/intent.model.ts';
import { secureInstallIdStore, type SecureKeyStore } from './secure-session.ts';

/** The secure store when the phone has one (writes stay on this device), otherwise the browser's storage, otherwise none. */
export function createSeenStore({ secure, storage }: { secure?: SecureKeyStore | undefined; storage?: IntentSeenStore | undefined }): IntentSeenStore | undefined {
  return secure ? secureInstallIdStore(secure) : storage;
}

const SeenStoreContext = createContext<IntentSeenStore | undefined>(undefined);
export const SeenStoreProvider = SeenStoreContext.Provider;
export const useSeenStore = (): IntentSeenStore | undefined => useContext(SeenStoreContext);
