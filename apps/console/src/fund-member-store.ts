// The payment of one member with no outcome yet (T-2384, REQ-INS-029), kept in this browser so that it outlives the page. The record holds what
// the request is built again from: no name, account detail or token. The browser's lock of the same key keeps two tabs' presses apart.
import type { Locale } from './i18n.ts';

export interface Stored {
  amount: { minor: string; currency: 'USD' };
  keys: { schedule: string; run: string };
  /** The schedule once it is made. A run is never sent before the record holds it. */
  made?: { scheduleId: string; date: string | undefined };
  /** The language of the schedule's name. */
  locale: Locale;
}

export interface FundStore {
  /** `damaged`: what is there cannot be read as a payment, or the browser's storage cannot be read. */
  read(): Stored | 'damaged' | undefined;
  /** False when it could not be written. */
  write(record: Stored): boolean;
  remove(): void;
  /** One press at a time among the tabs; `waited` when another press held the lock. With no `navigator.locks` it runs at once. */
  alone<T>(press: (waited: boolean) => Promise<T>): Promise<T>;
}

export type FundStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
export type FundLocks = Pick<LockManager, 'request'>;

const isText = (x: unknown): x is string => typeof x === 'string' && x !== '';

/** The record as written, or nothing when any part of it is not a payment's. The amount's limits are those of a typed one, checked by the reader. */
function parse(raw: string): Stored | undefined {
  const r = (JSON.parse(raw) ?? {}) as Partial<Record<keyof Stored, unknown>>;
  const amount = (r.amount ?? {}) as Record<string, unknown>;
  const keys = (r.keys ?? {}) as Record<string, unknown>;
  const minor = amount['minor'];
  if (typeof minor !== 'string' || !/^[1-9]\d{0,18}$/.test(minor) || amount['currency'] !== 'USD') return undefined;
  if (!isText(keys['schedule']) || !isText(keys['run']) || (r.locale !== 'en' && r.locale !== 'he')) return undefined;
  const made = r.made as Record<string, unknown> | null | undefined;
  const date = made?.['date'];
  if (made !== undefined && (!isText(made?.['scheduleId']) || (date !== undefined && !(typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date))))) return undefined;
  return {
    amount: { minor, currency: 'USD' },
    keys: { schedule: keys['schedule'], run: keys['run'] },
    ...(made ? { made: { scheduleId: made['scheduleId'] as string, date: date as string | undefined } } : {}),
    locale: r.locale,
  };
}

/** `storage` and `locks` are asked for at each use: the server render has neither. */
export function fundStore(
  institutionId: string,
  memberId: string,
  storage: () => FundStorage = () => window.localStorage,
  locks: () => FundLocks | undefined = () => globalThis.navigator?.locks,
): FundStore {
  const key = `zuz.fund-member:${institutionId}:${memberId}`;
  return {
    read() {
      try {
        const raw = storage().getItem(key);
        return raw === null ? undefined : (parse(raw) ?? 'damaged');
      } catch {
        return 'damaged';
      }
    },
    write(record) {
      try {
        storage().setItem(key, JSON.stringify(record));
        return true;
      } catch {
        return false;
      }
    },
    remove() {
      try {
        storage().removeItem(key);
      } catch {
        // The record stays, so the payment is checked again and its outcome is read.
      }
    },
    async alone<T>(press: (waited: boolean) => Promise<T>): Promise<T> {
      const manager = locks();
      if (!manager) return press(false);
      const atOnce: { value: T } | undefined = await manager.request(key, { ifAvailable: true }, async (lock) => (lock ? { value: await press(false) } : undefined));
      return atOnce ? atOnce.value : await manager.request(key, () => press(true));
    },
  };
}
