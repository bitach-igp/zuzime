// The per-diem send whose answer is not known yet (T-1900, REQ-PAY-005). ONE thing is kept for each member on this device: its
// Idempotency-Key, as plain text. No recipient, amount, note, institution or enrolment: `closeSendKey` settles a key without them.
//
// Sign-out does not touch it: the key works only with that member's own session, and the same member signing in again must find it
// before anything can be sent. Nothing here sends, retries or closes, and no key reaches a log or an error.
import { createContext, useContext } from 'react';
import type { InstallIdStore } from './session.ts';

/** `unreadable`: the store cannot say, so no per-diem send is started while that lasts. */
export type OpenSend = { state: 'none' } | { state: 'open'; key: string } | { state: 'unreadable' };

export interface OpenSends {
  open(partyId: string): OpenSend;
  /**
   * Call before the first byte of the send, and send nothing on false. True only when this key can be read back. A different key
   * already open for the member (another screen, another tab) is false and is not written over.
   */
  remember(partyId: string, key: string): boolean;
  /** Empties the record only while it still holds this key. */
  settle(partyId: string, key: string): void;
}

/** An emptied record. Written, never deleted, so a late delete cannot remove a newer record. */
const NONE = 'none';
/** An Idempotency-Key is 8 to 128 characters; a stored text of any other length was not written by this app. */
const isKey = (v: unknown): v is string => typeof v === 'string' && v.length >= 8 && v.length <= 128;
/** The secure store allows only these in a name; a party id outside them names no record. */
const PARTY = /^[A-Za-z0-9._-]+$/;
const nameOf = (partyId: string): string | undefined => (PARTY.test(partyId) ? `zuz.openSend.${partyId}` : undefined);

/** `store`: the secure store on a phone, the browser's storage on web; with none, nothing can be remembered. */
export function createOpenSends(store: InstallIdStore | undefined): OpenSends {
  const open = (partyId: string): OpenSend => {
    const name = nameOf(partyId);
    if (!store || !name) return { state: 'unreadable' };
    try {
      const held = store.getItem(name);
      return isKey(held) ? { state: 'open', key: held } : { state: 'none' };
    } catch {
      return { state: 'unreadable' };
    }
  };
  const holds = (partyId: string, key: string): boolean => {
    const now = open(partyId);
    return now.state === 'open' && now.key === key;
  };
  /** A write that fails is left for the read that follows it to notice. */
  const put = (partyId: string, value: string): void => {
    try {
      store?.setItem(nameOf(partyId)!, value);
    } catch {
      // nothing to report: the record is as it was
    }
  };
  return {
    open,
    remember(partyId, key) {
      if (!isKey(key)) return false;
      const now = open(partyId);
      if (now.state === 'unreadable') return false;
      if (now.state === 'open') return now.key === key;
      put(partyId, key);
      return holds(partyId, key);
    },
    settle(partyId, key) {
      if (holds(partyId, key)) put(partyId, NONE);
    },
  };
}

const OpenSendsContext = createContext<OpenSends | undefined>(undefined);
export const OpenSendsProvider = OpenSendsContext.Provider;
export function useOpenSends(): OpenSends {
  const s = useContext(OpenSendsContext);
  if (!s) throw new Error('OpenSendsProvider is missing');
  return s;
}
