// Settings, Notifications (T-1844, REQ-NOT-001): the language of messages, quiet hours and what the member wants to receive.
// The state holds only what the server has answered. Each change saves by itself and sends only its own field; changes are
// sent one at a time in the order they were made, each worked out from the latest answer. The time zone is only shown.
import type { NotificationPreferences, NotificationPreferencesApi, NotificationPreferencesPatch } from '../../src/api.ts';
import type { CopyKey } from '../../src/i18n.ts';
import { createStore, type Store } from '../../src/model.ts';

export type Receive = NotificationPreferences['optOut'][number];
export const RECEIVE: readonly Receive[] = ['money', 'service', 'marketing'];
export type Control = 'language' | 'quiet' | Receive;

/** What turning quiet hours on offers. */
export const QUIET_DEFAULT = { start: '23:00', end: '07:00' } as const;

const HALF_HOURS: readonly string[] = Array.from({ length: 48 }, (_, i) => `${String(Math.floor(i / 2)).padStart(2, '0')}:${i % 2 ? '30' : '00'}`);

/** The times offered for one end: each half hour and the stored time, never the other end (equal times mean off). */
export const timeOptions = (current: string, other: string): string[] => [...new Set([...HALF_HOURS, current])].filter((v) => v !== other).sort();

export interface NotificationsState {
  status: 'idle' | 'loading' | 'ready' | 'error';
  prefs?: NotificationPreferences | undefined;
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
}

/** The patch that makes the change on top of what is stored; undefined when there is nothing to send. */
type Change = (stored: NotificationPreferences) => NotificationPreferencesPatch | undefined;

export function createNotificationsModel(deps: { notificationPreferences: NotificationPreferencesApi }): NotificationsModel {
  const store = createStore<NotificationsState>({ status: 'idle', busy: [] });
  let queue = Promise.resolve();

  const save = (control: Control, change: Change): Promise<void> => {
    const { busy, error } = store.get();
    // A failure stays on screen while changes made before it was shown are still going through.
    store.patch({ busy: [...busy, control], error: busy.length ? error : undefined });
    queue = queue.then(async () => {
      try {
        const patch = change(store.get().prefs!);
        if (patch) store.patch({ prefs: await deps.notificationPreferences.set(patch) });
      } catch {
        store.patch({ error: 'notifications.saveFailed' });
      }
      const left = [...store.get().busy];
      left.splice(left.indexOf(control), 1);
      store.patch({ busy: left });
    });
    return queue;
  };

  return {
    store,
    async load() {
      store.patch({ status: 'loading', error: undefined });
      try {
        store.patch({ status: 'ready', prefs: await deps.notificationPreferences.get() });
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
  };
}
