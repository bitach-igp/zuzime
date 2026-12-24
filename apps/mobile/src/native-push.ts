// The phone's push token over `expo-notifications` and `expo-constants` (T-1255), behind the `PushSource` seam of `push.ts`.
// This file imports only TYPES from the two modules and takes each module as an argument; `native-bindings.native.ts` is the one file
// that imports the native code, so Vitest and the web bundle never load it.
//
// - Permission is asked once, and only while it is undetermined: a member who said no is never asked again (no nag), and one who said yes
//   earlier is not asked at all.
// - The Expo token needs the EAS project id. A build with none (no `eas init` yet) skips push entirely: no prompt, no channel, no call.
// - Android needs a notification channel before the first prompt (Android 13 shows the prompt only once one exists); it is made once.
// - A token change event is passed on with no argument: the device token it carries is never read, only the Expo token is fetched again.
// - A tap (T-1855) is read once: the response is cleared, and its id is kept on the phone, because the system can hand the response that
//   started the app over again on a later launch. Only the id is kept, and only the response's data is passed on.
//
// Nothing here logs, and no failure carries a message on: a module that throws is "no token".
import type ExpoConstants from 'expo-constants';
import type * as ExpoNotifications from 'expo-notifications';
import type { PushSource } from './push.ts';
import type { InstallIdStore } from './session.ts';

/** What this app uses of `expo-notifications`: permission, the Expo push token, its change event, the Android channel and the taps. */
export type NotificationsModule = Pick<typeof ExpoNotifications, 'getPermissionsAsync' | 'requestPermissionsAsync' | 'getExpoPushTokenAsync' | 'addPushTokenListener' | 'setNotificationChannelAsync' | 'AndroidImportance' | 'addNotificationResponseReceivedListener' | 'getLastNotificationResponse' | 'clearLastNotificationResponse'>;
/** What this app reads of `expo-constants`: the EAS project id, from the app config or the EAS config. */
export type ConstantsModule = Pick<typeof ExpoConstants, 'expoConfig' | 'easConfig'>;

export type NativeOs = 'ios' | 'android';

/** Where the ids of the handled taps are kept, and how many. */
const HANDLED_KEY = 'zuz.noticeTaps';
const HANDLED_KEPT = 16;

/** The EAS project id of this build, or undefined before `eas init` has written one. */
export function projectIdOf(constants: ConstantsModule): string | undefined {
  const fromApp: unknown = (constants.expoConfig?.extra as { eas?: { projectId?: unknown } } | undefined)?.eas?.projectId;
  const id = typeof fromApp === 'string' && fromApp !== '' ? fromApp : constants.easConfig?.projectId;
  return typeof id === 'string' && id !== '' ? id : undefined;
}

export function nativePush(modules: { notifications: NotificationsModule; constants: ConstantsModule; store?: InstallIdStore }, os: NativeOs): PushSource {
  const { notifications, constants, store } = modules;
  let channel: Promise<void> | undefined;
  let permission: Promise<boolean> | undefined;

  /** The default channel, made once; a failure to make it does not stop the token. */
  const ensureChannel = (): Promise<void> => {
    channel ??= (async () => {
      try {
        await notifications.setNotificationChannelAsync('default', { name: 'Zuz', importance: notifications.AndroidImportance.DEFAULT });
      } catch {
        // the channel is a courtesy to Android 13's prompt, not a precondition of a token
      }
    })();
    return channel;
  };

  /** Granted, asking only while undetermined; two callers at once share one prompt. A denied answer is not asked again. */
  const granted = (): Promise<boolean> => {
    permission ??= (async () => {
      if (os === 'android') await ensureChannel();
      let current = await notifications.getPermissionsAsync();
      if (current.status === 'undetermined') current = await notifications.requestPermissionsAsync();
      return current.status === 'granted';
    })().catch((): boolean => {
      permission = undefined;
      return false;
    });
    return permission;
  };

  let handled: string[] | undefined;
  const readHandled = (): string[] => {
    try {
      const kept: unknown = JSON.parse(store?.getItem(HANDLED_KEY) ?? '[]');
      return Array.isArray(kept) ? kept.filter((id): id is string => typeof id === 'string') : [];
    } catch {
      return [];
    }
  };
  /** False for a response already handled, in this launch or an earlier one. */
  const firstTime = (id: string): boolean => {
    handled ??= readHandled();
    if (handled.includes(id)) return false;
    handled = [...handled, id].slice(-HANDLED_KEPT);
    try {
      store?.setItem(HANDLED_KEY, JSON.stringify(handled));
    } catch {
      // kept in memory for this launch
    }
    return true;
  };

  return {
    token: async () => {
      const projectId = projectIdOf(constants);
      if (!projectId) return undefined;
      try {
        if (!(await granted())) return undefined;
        const token = await notifications.getExpoPushTokenAsync({ projectId });
        return token.data || undefined;
      } catch {
        return undefined;
      }
    },
    onTokenChange: (listener) => {
      const subscription = notifications.addPushTokenListener(() => listener());
      return () => subscription.remove();
    },
    onTap: (listener) => {
      const take = (response: ExpoNotifications.NotificationResponse | null) => {
        try {
          const request = response?.notification?.request;
          if (!request || !firstTime(request.identifier)) return;
          try {
            notifications.clearLastNotificationResponse();
          } catch {
            // the kept id still stops a second read
          }
          listener(request.content?.data);
        } catch {
          // a response of another shape is no tap
        }
      };
      let subscription: { remove(): void } | undefined;
      try {
        subscription = notifications.addNotificationResponseReceivedListener(take);
        take(notifications.getLastNotificationResponse());
      } catch {
        // no taps in this build
      }
      return () => subscription?.remove();
    },
  };
}
