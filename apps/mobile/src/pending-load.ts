// The payment still being made (T-1769, REQ-WAL-002): its Idempotency-Key and exact request body, so that leaving Add money or restarting
// the app repeats the same request and never makes a second one. One entry, on this device only, for one party. Never the payment page's
// address, which a repeat of the request answers again. Nothing held here goes into a log or an error.
import type { LoadRequest } from './api.ts';
import type { SecureKeyStore } from './secure-session.ts';

export const PENDING_LOAD_KEY = 'zuz.pendingLoad';
/** What a removed record is overwritten with: a write is synchronous, so it can never land after a later record. */
const NONE = 'none';
const FAILED = { read: 'Secure store read failed', write: 'Secure store write failed', delete: 'Secure store delete failed' } as const;

export interface PendingLoad {
  partyId: string;
  key: string;
  body: LoadRequest;
  /** The server has answered this key with a load, so one exists. */
  answered?: boolean;
}

export interface PendingLoadStore {
  /** Binds the native store and forgets what memory holds; absent (web, tests), the record lives in memory for the life of the app. */
  bind(secure: SecureKeyStore | undefined, onError?: (error: Error) => void): void;
  /** The record of this party; a damaged one or another party's is deleted. */
  read(partyId: string): PendingLoad | undefined;
  write(partyId: string, record: PendingLoad): void;
  /** The record as it is, whoever's; deletes nothing. */
  peek(): PendingLoad | undefined;
  /** Sign-out: removes the record. */
  clear(): void;
  /** How many times `clear` has run, so a request that outlives a sign-out can tell. */
  signOuts(): number;
  /** Removes the record only while it is the one under this key, so a late answer leaves a later record alone. */
  done(key: string): void;
  /** Notes that a request is about to be made under this key; `posts` says how many have been since the record was last removed. */
  posting(key: string): void;
  posts(key: string): number;
}

const isText = (v: unknown): v is string => typeof v === 'string' && v.length > 0;

/** The known fields of a well-formed record and nothing else, or undefined. */
function shape(value: unknown): PendingLoad | undefined {
  const r = value as { partyId?: unknown; key?: unknown; body?: Record<string, unknown> } | null;
  const b = r?.body;
  const amount = b?.['amount'] as { minor?: unknown; currency?: unknown } | null | undefined;
  const currency = (v: unknown): v is 'USD' | 'ILS' => v === 'USD' || v === 'ILS';
  if (!r || !b || !amount || !isText(r.partyId) || !isText(r.key) || !isText(b['memberPartyId'])) return undefined;
  const { method, purseCurrency, consent, enrolmentId, quoteId } = b;
  if (typeof amount.minor !== 'string' || !/^\d+$/.test(amount.minor) || !currency(amount.currency) || !currency(purseCurrency)) return undefined;
  if (method !== 'card' && method !== 'apple_pay' && method !== 'google_pay' && method !== 'ach' && method !== 'hosted') return undefined;
  if (consent !== undefined && typeof consent !== 'boolean') return undefined;
  // Never dropped in silence: a repeat without it would be another request.
  if (enrolmentId !== undefined && !isText(enrolmentId)) return undefined;
  if (quoteId !== undefined && !isText(quoteId)) return undefined;
  const answered = (r as { answered?: unknown }).answered;
  if (answered !== undefined && typeof answered !== 'boolean') return undefined;
  return { ...(answered ? { answered } : {}), partyId: r.partyId, key: r.key, body: { memberPartyId: b['memberPartyId'], amount: { minor: amount.minor, currency: amount.currency }, method, purseCurrency, ...(consent === undefined ? {} : { consent }), ...(enrolmentId === undefined ? {} : { enrolmentId }), ...(quoteId === undefined ? {} : { quoteId }) } };
}

const parse = (raw: string): PendingLoad | undefined => {
  try {
    return shape(JSON.parse(raw));
  } catch {
    return undefined;
  }
};

export function createPendingLoadStore(): PendingLoadStore {
  let secure: SecureKeyStore | undefined;
  let report: (error: Error) => void = () => undefined;
  /** Authoritative for the life of the app once set: a store that fails leaves the payment working from here. */
  let memory: string | undefined;
  const posted = new Map<string, number>();
  const fail = (step: keyof typeof FAILED) => report(new Error(FAILED[step]));
  const raw = (): string => {
    if (memory !== undefined) return memory;
    if (!secure) return NONE;
    try {
      return (memory = secure.getItem(PENDING_LOAD_KEY) ?? NONE);
    } catch {
      fail('read');
      return NONE;
    }
  };
  const put = (value: string): boolean => {
    memory = value;
    try {
      secure?.setItem(PENDING_LOAD_KEY, value, { keychainAccessible: secure.WHEN_UNLOCKED_THIS_DEVICE_ONLY });
      return true;
    } catch {
      fail('write');
      return false;
    }
  };
  let signOuts = 0;
  const remove = () => {
    posted.clear();
    if (!put(NONE)) void secure?.deleteItemAsync(PENDING_LOAD_KEY).catch(() => fail('delete'));
  };
  return {
    bind(next, onError = () => undefined) {
      secure = next;
      report = onError;
      memory = undefined;
      posted.clear();
    },
    read(partyId) {
      const held = raw();
      if (held === NONE) return undefined;
      const record = parse(held);
      if (record?.partyId === partyId) return record;
      remove();
      return undefined;
    },
    write(partyId, record) {
      const kept = shape({ ...record, partyId });
      if (kept) put(JSON.stringify(kept));
    },
    peek: () => parse(raw()),
    clear() {
      signOuts += 1;
      remove();
    },
    signOuts: () => signOuts,
    done(key) {
      posted.delete(key);
      if (parse(raw())?.key === key) remove();
    },
    posting: (key) => void posted.set(key, (posted.get(key) ?? 0) + 1),
    posts: (key) => posted.get(key) ?? 0,
  };
}

/** The app's one record: the layout binds it to the phone's store and empties it on sign-out. */
export const pendingLoad = createPendingLoadStore();
