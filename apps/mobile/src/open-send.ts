// The per-diem send whose answer is not known yet (T-1900, REQ-PAY-005). ONE thing is kept for each member on this device: its
// Idempotency-Key, as plain text. No recipient, amount, note, institution or enrolment: `closeSendKey` settles a key without them.
//
// Sign-out does not touch it: the key works only with that member's own session, and the same member signing in again must find it
// before anything can be sent. Nothing here sends, retries or closes, and no key reaches a log or an error.
import { createContext, useContext } from 'react';
import type { InstallIdStore } from './session.ts';

export type OpenSend =
  /** The record was emptied by this app: nothing is open. */
  | { state: 'none' }
  /** No record: never written, or lost (Android's secure store deletes a value it cannot decrypt and then answers null). */
  | { state: 'absent' }
  | { state: 'open'; key: string }
  /** The store cannot say, or holds a text that is not a key (`clearable`). No per-diem send is started while this lasts. */
  | { state: 'unreadable'; clearable: boolean };

export interface OpenSends {
  open(partyId: string): OpenSend;
  /**
   * Call before the first byte of the send, and send nothing on false. True only when this key can be read back. A different key
   * already open for the member (another screen, another tab) is false and is not written over, and so is an unreadable record.
   */
  remember(partyId: string, key: string): boolean;
  /** Empties the record only while it still holds this key. */
  settle(partyId: string, key: string): void;
  /** Empties a record only while it holds a text that is not a key; a key is never removed by this. */
  clearUnreadable(partyId: string): void;
}

/** An emptied record. Written, never deleted, so a late delete cannot remove a newer record. */
const NONE = 'none';
/** An Idempotency-Key that can be sent in a header: 8 to 128 visible ASCII characters. */
const isKey = (v: unknown): v is string => typeof v === 'string' && /^[\x21-\x7e]{8,128}$/.test(v);
/** The secure store allows only these in a name; a party id outside them names no record. */
const PARTY = /^[A-Za-z0-9._-]+$/;
const nameOf = (partyId: string): string | undefined => (PARTY.test(partyId) ? `zuz.openSend.${partyId}` : undefined);

/** `store`: the secure store on a phone, the browser's storage on web; with none, nothing can be remembered. */
export function createOpenSends(store: InstallIdStore | undefined): OpenSends {
  const open = (partyId: string): OpenSend => {
    const name = nameOf(partyId);
    if (!store || !name) return { state: 'unreadable', clearable: false };
    try {
      const held = store.getItem(name);
      // This app never writes an empty text, so one is no record either.
      if (held === null || held === undefined || held === '') return { state: 'absent' };
      if (held === NONE) return { state: 'none' };
      return isKey(held) ? { state: 'open', key: held } : { state: 'unreadable', clearable: true };
    } catch {
      return { state: 'unreadable', clearable: false };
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
    clearUnreadable(partyId) {
      const now = open(partyId);
      if (now.state === 'unreadable' && now.clearable) put(partyId, NONE);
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
