// Settings, Notifications (T-1844, REQ-NOT-001): the language of messages, quiet hours and what the member wants to receive.
// The state holds only what the server has answered. Each change saves by itself and sends only its own field; changes are
// sent one at a time in the order they were made, each worked out from the latest answer. The time zone changes only when the
// member presses for the phone's. The queue of saves belongs to the `api`, so a screen opened again waits for what is still going;
// it ends with the sign-out. A save with no known outcome is followed by a read, so the screen shows what the server has; while
// that read is owed, nothing more is sent before one succeeds. Every request goes through `request`, which ties it to the
// sign-in it began in and ends it after NOTIFICATIONS_TIMEOUT_MS.
import { errorIs, type NotificationPreferences, type NotificationPreferencesApi, type NotificationPreferencesPatch } from '../../src/api.ts';
import type { CopyKey } from '../../src/i18n.ts';
import { createStore, type Store } from '../../src/model.ts';

export type Receive = NotificationPreferences['optOut'][number];
export const RECEIVE: readonly Receive[] = ['money', 'service', 'marketing'];
export type Control = 'language' | 'quiet' | 'zone' | Receive;

/** What turning quiet hours on offers. */
export const QUIET_DEFAULT = { start: '23:00', end: '07:00' } as const;

const HALF_HOURS: readonly string[] = Array.from({ length: 48 }, (_, i) => `${String(Math.floor(i / 2)).padStart(2, '0')}:${i % 2 ? '30' : '00'}`);

/** The times offered for one end: each half hour and the stored time, never the other end (equal times mean off). */
export const timeOptions = (current: string, other: string): string[] => [...new Set([...HALF_HOURS, current])].filter((v) => v !== other).sort();

/** The phone's zone name, as the runtime reports it. */
export const deviceTimeZone = (): string | undefined => Intl.DateTimeFormat().resolvedOptions().timeZone;

/** The phone's zone while it is another name than the stored one. */
export const offeredZone = ({ prefs, phoneZone }: NotificationsState): string | undefined => (prefs && phoneZone && phoneZone !== prefs.timeZone ? phoneZone : undefined);

export interface NotificationsState {
  status: 'idle' | 'loading' | 'ready' | 'error';
  prefs?: NotificationPreferences | undefined;
  /** Read at load; absent when the phone gives no name. */
  phoneZone?: string | undefined;
  /** One entry per change not yet answered. */
  busy: readonly Control[];
  error?: CopyKey | undefined;
}

export interface NotificationsModel {
  store: Store<NotificationsState>;
  load(): Promise<void>;
  setLanguage(language: NotificationPreferences['language']): Promise<void>;
  setReceive(category: Receive, on: boolean): Promise<void>;
  setQuiet(on: boolean): Promise<void>;
  setTime(end: 'start' | 'end', value: string): Promise<void>;
  /** Stores the offered zone. */
  useZone(): Promise<void>;
}

/** The patch that makes the change on top of what is stored; undefined when there is nothing to send. */
type Change = (stored: NotificationPreferences) => NotificationPreferencesPatch | undefined;

/** A request that has not answered by now counts as unanswered, as for the token refresh. */
export const NOTIFICATIONS_TIMEOUT_MS = 15_000;

/** Counts sign-outs: a queue, and whatever waits in it, belongs to the count it began in. */
let signOuts = 0;
interface Saves {
  signOuts: number;
  tail: Promise<void>;
}
const queues = new WeakMap<NotificationPreferencesApi, Saves>();

/** The root layout calls this on sign-out. */
export const forgetNotificationSaves = (): void => void (signOuts += 1);

const savesOf = (api: NotificationPreferencesApi): Saves => {
  let saves = queues.get(api);
  if (!saves || saves.signOuts !== signOuts) queues.set(api, (saves = { signOuts, tail: Promise.resolve() }));
  return saves;
};

/**
 * The only way to the api. `began` is the sign-out count at the press or the load. After a sign-out nothing is sent, and the
 * promise never settles, so nothing that follows an await of it runs: no further request and nothing shown. A request is
 * aborted at the limit and fails then; an answer that comes later is ignored.
 */
const request = <T>(began: number, call: (signal: AbortSignal) => Promise<T>): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    if (began !== signOuts) return;
    const abort = new AbortController();
    const end = (settle: () => void) => {
      clearTimeout(timer);
      if (began === signOuts) settle();
    };
    const timer = setTimeout(() => {
      abort.abort();
      end(() => reject(new Error('No answer in time')));
    }, NOTIFICATIONS_TIMEOUT_MS);
    void new Promise<T>((answer) => answer(call(abort.signal))).then(
      (value) => end(() => resolve(value)),
      (error: unknown) => end(() => reject(error)),
    );
  });

/** The server answered no. No answer, a timeout or a server error leave the outcome unknown. */
const refused = (e: unknown): boolean => {
  const status = (e as { status?: unknown } | null)?.status;
  return typeof status === 'number' && status >= 400 && status < 500 && status !== 408;
};

export function createNotificationsModel(deps: { notificationPreferences: NotificationPreferencesApi; phoneTimeZone?: () => string | undefined }): NotificationsModel {
  const store = createStore<NotificationsState>({ status: 'idle', busy: [] });

  /** Set while a change's outcome is unknown and no read has answered since: the stored values may be old. */
  let stale = false;

  const read = async (began: number): Promise<NotificationPreferences> => {
    const prefs = await request(began, (signal) => deps.notificationPreferences.get(signal));
    stale = false;
    store.patch({ prefs });
    return prefs;
  };

  const phoneZone = (): string | undefined => {
    try {
      return (deps.phoneTimeZone ?? deviceTimeZone)();
    } catch {
      return undefined;
    }
  };

  const send = async (control: Control, change: Change, began: number): Promise<void> => {
    if (stale) {
      try {
        await read(began);
      } catch {
        store.patch({ error: 'notifications.unconfirmed' });
        return;
      }
    }
    const patch = change(store.get().prefs!);
    if (!patch) return;
    try {
      store.patch({ prefs: await request(began, (signal) => deps.notificationPreferences.set(patch, signal)) });
    } catch (e) {
      if (refused(e)) {
        store.patch({ error: control === 'zone' && errorIs(e, { code: 'VALIDATION_FAILED' }) ? 'notifications.quiet.zoneRefused' : 'notifications.saveFailed' });
        return;
      }
      try {
        const prefs = await read(began);
        // Nothing left to change: it did save.
        if (change(prefs)) store.patch({ error: 'notifications.saveFailed' });
      } catch {
        stale = true;
        store.patch({ error: 'notifications.unconfirmed' });
      }
    }
  };

  const save = (control: Control, change: Change): Promise<void> => {
    const { busy, error } = store.get();
    // A failure stays on screen while changes made before it was shown are still going through.
    store.patch({ busy: [...busy, control], error: busy.length ? error : undefined });
    const saves = savesOf(deps.notificationPreferences);
    const began = saves.signOuts;
    saves.tail = saves.tail.then(async () => {
      await send(control, change, began);
      const left = [...store.get().busy];
      left.splice(left.indexOf(control), 1);
      store.patch({ busy: left });
    });
    return saves.tail;
  };

  return {
    store,
    async load() {
      const began = signOuts;
      store.patch({ status: 'loading', error: undefined, phoneZone: phoneZone() });
      try {
        await savesOf(deps.notificationPreferences).tail;
        await read(began);
        store.patch({ status: 'ready' });
      } catch {
        store.patch({ status: 'error', error: 'common.error.generic' });
      }
    },
    setLanguage: (language) => save('language', (p) => (p.language === language ? undefined : { language })),
    setReceive: (category, on) =>
      save(category, (p) => {
        if (p.optOut.includes(category) !== on) return undefined;
        return { optOut: on ? p.optOut.filter((c) => c !== category) : [...p.optOut, category] };
      }),
    setQuiet: (on) =>
      save('quiet', (p) => {
        if ((p.quietHours !== null) === on) return undefined;
        if (on) return { quietHours: { ...QUIET_DEFAULT } };
        return { quietHours: { start: p.quietHours!.start, end: p.quietHours!.start } };
      }),
    setTime: (end, value) =>
      save('quiet', (p) => {
        if (!p.quietHours || p.quietHours[end] === value) return undefined;
        const next = { ...p.quietHours, [end]: value };
        return next.start === next.end ? undefined : { quietHours: next };
      }),
    useZone: () =>
      save('zone', (p) => {
        const zone = offeredZone({ ...store.get(), prefs: p });
        return zone ? { timeZone: zone } : undefined;
      }),
  };
}
