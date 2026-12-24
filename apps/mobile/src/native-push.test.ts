// T-1255 (no TST id: no REQ covers push registration): the phone's push source over `expo-notifications` and `expo-constants`. Both modules
// are fakes that record what they are asked; nothing here loads the native code.
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { nativePush, projectIdOf, type ConstantsModule, type NotificationsModule } from './native-push.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (file: string) => readFileSync(file, 'utf8');
const PROJECT = '00000000-0000-4000-8000-000000000042';
const PUSH_TOKEN = 'ExponentPushToken[SECRET-PUSH-TOKEN-1]';

type Status = 'granted' | 'denied' | 'undetermined';

function fakeNotifications(opts: { status?: Status; answer?: Status; tokenError?: Error } = {}) {
  const calls: string[] = [];
  const state = { status: opts.status ?? 'undetermined' };
  const listeners = new Set<(t: unknown) => void>();
  const removed = vi.fn();
  const module = {
    AndroidImportance: { DEFAULT: 5 },
    getPermissionsAsync: async () => (calls.push('get'), { status: state.status }),
    requestPermissionsAsync: async () => {
      calls.push('request');
      await Promise.resolve();
      state.status = opts.answer ?? 'granted';
      return { status: state.status };
    },
    getExpoPushTokenAsync: async (o: { projectId?: string }) => {
      calls.push(`token:${o.projectId}`);
      if (opts.tokenError) throw opts.tokenError;
      return { type: 'expo', data: PUSH_TOKEN };
    },
    setNotificationChannelAsync: async (id: string, c: { name: string; importance: number }) => (calls.push(`channel:${id}:${c.importance}`), null),
    addPushTokenListener: (l: (t: unknown) => void) => {
      listeners.add(l);
      return { remove: () => (removed(), void listeners.delete(l)) };
    },
  } as unknown as NotificationsModule;
  return { module, calls, state, listeners, removed };
}

const constants = (over: { extra?: unknown; easProjectId?: string | null } = {}) =>
  ({ expoConfig: { extra: over.extra === undefined ? { eas: { projectId: PROJECT } } : over.extra }, easConfig: over.easProjectId ? { projectId: over.easProjectId } : null }) as unknown as ConstantsModule;

describe('permission and token (T-1255 a)', () => {
  it('asks once when undetermined, then gets the Expo token with the EAS project id', async () => {
    const n = fakeNotifications();
    const push = nativePush({ notifications: n.module, constants: constants() }, 'ios');
    expect(await push.token()).toBe(PUSH_TOKEN);
    expect(n.calls).toEqual(['get', 'request', `token:${PROJECT}`]);
  });

  it('a permission granted earlier does not prompt again', async () => {
    const n = fakeNotifications({ status: 'granted' });
    const push = nativePush({ notifications: n.module, constants: constants() }, 'ios');
    expect(await push.token()).toBe(PUSH_TOKEN);
    expect(await push.token()).toBe(PUSH_TOKEN);
    expect(n.calls.filter((c) => c === 'request')).toEqual([]);
  });

  it('denied earlier means no token, no prompt and no token call, however often it is asked', async () => {
    const n = fakeNotifications({ status: 'denied' });
    const push = nativePush({ notifications: n.module, constants: constants() }, 'ios');
    expect(await push.token()).toBeUndefined();
    expect(await push.token()).toBeUndefined();
    expect(n.calls.filter((c) => c === 'request' || c.startsWith('token:'))).toEqual([]);
  });

  it('a prompt the member refuses gives no token, and no later nag', async () => {
    const n = fakeNotifications({ answer: 'denied' });
    const push = nativePush({ notifications: n.module, constants: constants() }, 'ios');
    expect(await push.token()).toBeUndefined();
    expect(await push.token()).toBeUndefined();
    expect(n.calls.filter((c) => c === 'request')).toHaveLength(1);
    expect(n.calls.some((c) => c.startsWith('token:'))).toBe(false);
  });

  it('two asks at once prompt once', async () => {
    const n = fakeNotifications();
    const push = nativePush({ notifications: n.module, constants: constants() }, 'ios');
    const both = await Promise.all([push.token(), push.token()]);
    expect(both).toEqual([PUSH_TOKEN, PUSH_TOKEN]);
    expect(n.calls.filter((c) => c === 'request')).toHaveLength(1);
  });

  it('any failure of the module is no token, with no message passed on', async () => {
    const n = fakeNotifications({ status: 'granted', tokenError: new Error(`failed for ${PUSH_TOKEN}`) });
    const push = nativePush({ notifications: n.module, constants: constants() }, 'ios');
    await expect(push.token()).resolves.toBeUndefined();
    const failing = { ...n.module, getPermissionsAsync: () => Promise.reject(new Error('x')) } as NotificationsModule;
    await expect(nativePush({ notifications: failing, constants: constants() }, 'android').token()).resolves.toBeUndefined();
  });
});

describe('no project id skips push (T-1255 e)', () => {
  it.each([
    ['no extra', constants({ extra: null })],
    ['no eas block', constants({ extra: {} })],
    ['an empty id', constants({ extra: { eas: { projectId: '' } } })],
    ['an id that is not a string', constants({ extra: { eas: { projectId: 7 } } })],
    ['no config at all', { expoConfig: null, easConfig: null } as unknown as ConstantsModule],
  ])('%s: no prompt, no channel, no token', async (_name, c) => {
    const n = fakeNotifications();
    const push = nativePush({ notifications: n.module, constants: c }, 'android');
    expect(await push.token()).toBeUndefined();
    expect(n.calls).toEqual([]);
  });

  it('reads the id from easConfig when the app config has none', () => {
    expect(projectIdOf(constants({ extra: {}, easProjectId: PROJECT }))).toBe(PROJECT);
    expect(projectIdOf(constants())).toBe(PROJECT);
  });
});

describe('the Android default channel (T-1255 e)', () => {
  it('is created once, before the first prompt', async () => {
    const n = fakeNotifications();
    const push = nativePush({ notifications: n.module, constants: constants() }, 'android');
    await push.token();
    await push.token();
    expect(n.calls.filter((c) => c.startsWith('channel:'))).toEqual(['channel:default:5']);
    expect(n.calls.indexOf('channel:default:5')).toBeLessThan(n.calls.indexOf('request'));
  });

  it('is not created on iOS', async () => {
    const n = fakeNotifications();
    await nativePush({ notifications: n.module, constants: constants() }, 'ios').token();
    expect(n.calls.some((c) => c.startsWith('channel:'))).toBe(false);
  });

  it('a channel that fails to create does not stop the token', async () => {
    const n = fakeNotifications();
    const broken = { ...n.module, setNotificationChannelAsync: () => Promise.reject(new Error('no')) } as NotificationsModule;
    expect(await nativePush({ notifications: broken, constants: constants() }, 'android').token()).toBe(PUSH_TOKEN);
  });
});

describe('a token change (T-1255 c)', () => {
  it('tells the listener with no argument, never passing the device token on, and stops when removed', () => {
    const n = fakeNotifications();
    const push = nativePush({ notifications: n.module, constants: constants() }, 'ios');
    const heard = vi.fn();
    const off = push.onTokenChange(heard);
    n.listeners.forEach((l) => l({ type: 'ios', data: 'DEVICE-TOKEN-SECRET' }));
    expect(heard).toHaveBeenCalledTimes(1);
    expect(heard.mock.calls[0]).toEqual([]);
    off();
    expect(n.removed).toHaveBeenCalledTimes(1);
    expect(n.listeners.size).toBe(0);
  });
});

/** The part of `expo-notifications` that answers taps: the response the app was started by stays until it is cleared. */
function fakeTaps(launch?: { id: string; data: unknown }) {
  const response = (id: string, data: unknown) => ({ actionIdentifier: 'expo.modules.notifications.actions.DEFAULT', notification: { request: { identifier: id, content: { data } } } });
  const state = { last: launch ? response(launch.id, launch.data) : null };
  const listeners = new Set<(r: unknown) => void>();
  const received = vi.fn();
  const module = {
    getLastNotificationResponse: () => state.last,
    clearLastNotificationResponse: () => void (state.last = null),
    addNotificationResponseReceivedListener: (l: (r: unknown) => void) => (listeners.add(l), { remove: () => void listeners.delete(l) }),
    addNotificationReceivedListener: received,
  };
  const tap = (id: string, data: unknown) => {
    state.last = response(id, data);
    listeners.forEach((l) => l(state.last));
  };
  return { module: module as unknown as NotificationsModule, state, listeners, received, tap, response };
}

/** The secure store of one phone: what it holds outlives a launch. */
function handledStore() {
  const items = new Map<string, string>();
  return { items, store: { getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => void items.set(k, v) } };
}

describe('a tap on a notice (T-1855)', () => {
  const source = (module: NotificationsModule, store = handledStore().store) => nativePush({ notifications: module, constants: constants(), store }, 'android');

  it('the tap that started the app is read once', () => {
    const phone = handledStore();
    const n = fakeTaps({ id: 'n-1', data: { template: 'esim.low_data' } });
    const heard = vi.fn();
    source(n.module, phone.store).onTap?.(heard);
    expect(heard.mock.calls).toEqual([[{ template: 'esim.low_data' }]]);
    expect(n.state.last).toBeNull();

    source(n.module, phone.store).onTap?.(heard);
    expect(heard).toHaveBeenCalledTimes(1);

    // A restart on which the system hands the same response over again, to the last-response read and to the listener.
    const again = fakeTaps({ id: 'n-1', data: { template: 'esim.low_data' } });
    source(again.module, phone.store).onTap?.(heard);
    again.tap('n-1', { template: 'esim.low_data' });
    expect(heard).toHaveBeenCalledTimes(1);
    expect([...phone.items.keys()]).toEqual(['zuz.noticeTaps']);
    expect([...phone.items.values()].join()).not.toContain('esim');
  });

  it('a later tap does not let an earlier response be read again', () => {
    const phone = handledStore();
    const n = fakeTaps({ id: 'n-1', data: { template: 'billing.paused' } });
    const heard = vi.fn();
    source(n.module, phone.store).onTap?.(heard);
    n.tap('n-2', { template: 'agent.intent' });
    const restarted = fakeTaps({ id: 'n-1', data: { template: 'billing.paused' } });
    source(restarted.module, phone.store).onTap?.(heard);
    expect(heard).toHaveBeenCalledTimes(2);
  });

  it('keeps a short list of the handled responses', () => {
    const phone = handledStore();
    const n = fakeTaps();
    source(n.module, phone.store).onTap?.(vi.fn());
    for (let i = 0; i < 40; i += 1) n.tap(`n-${i}`, {});
    const kept = JSON.parse([...phone.items.values()][0]!) as string[];
    expect(kept).toHaveLength(16);
    expect(kept.at(-1)).toBe('n-39');
  });

  it('later taps call the listener', () => {
    const n = fakeTaps();
    const heard = vi.fn();
    const off = source(n.module).onTap?.(heard);
    n.tap('n-1', { template: 'money.payout_failed' });
    n.tap('n-2', { template: 'billing.paused' });
    n.tap('n-2', { template: 'billing.paused' });
    expect(heard.mock.calls).toEqual([[{ template: 'money.payout_failed' }], [{ template: 'billing.paused' }]]);
    off?.();
    expect(n.listeners.size).toBe(0);
  });

  it('listens to taps only, never to a notice that arrives', () => {
    const n = fakeTaps();
    source(n.module).onTap?.(vi.fn());
    expect(n.received).not.toHaveBeenCalled();
  });

  it('a module that throws gives no tap', () => {
    const boom = () => {
      throw new Error('no native module');
    };
    const broken = { getLastNotificationResponse: boom, clearLastNotificationResponse: boom, addNotificationResponseReceivedListener: boom } as unknown as NotificationsModule;
    const heard = vi.fn();
    const off = source(broken).onTap?.(heard);
    expect(() => off?.()).not.toThrow();
    expect(heard).not.toHaveBeenCalled();

    // A response of another shape is no tap either.
    const odd = fakeTaps();
    source(odd.module).onTap?.(heard);
    for (const response of [null, undefined, {}, { notification: null }]) expect(() => odd.listeners.forEach((l) => l(response))).not.toThrow();
    expect(heard).not.toHaveBeenCalled();
  });

  it('a clear or a store that fails still hands the tap over once', () => {
    const boom = () => {
      throw new Error('no');
    };
    const n = fakeTaps({ id: 'n-1', data: { template: 'billing.paused' } });
    const module = { ...(n.module as object), clearLastNotificationResponse: boom } as unknown as NotificationsModule;
    const heard = vi.fn();
    source(module, { getItem: boom, setItem: boom }).onTap?.(heard);
    n.tap('n-1', { template: 'billing.paused' });
    expect(heard).toHaveBeenCalledTimes(1);
  });
});

describe('the import rule and the log rule (T-1255 d)', () => {
  const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

  it('native-push.ts imports only types from expo-notifications and expo-constants', () => {
    const imports = strip(read(path.join(here, 'native-push.ts'))).match(/^import .*$/gm) ?? [];
    const native = imports.filter((l) => /expo-notifications|expo-constants/.test(l));
    expect(native.length).toBeGreaterThan(0);
    expect(native.every((l) => l.startsWith('import type'))).toBe(true);
  });

  it('only native-bindings.native.ts imports the native code, so Vitest and the web bundle never load it', () => {
    const app = path.resolve(here, '../app');
    const files = [
      ...readdirSync(here).filter((f) => /\.tsx?$/.test(f)).map((f) => path.join(here, f)),
      ...readdirSync(app, { recursive: true, encoding: 'utf8' }).filter((f) => /\.tsx?$/.test(f)).map((f) => path.join(app, f)),
    ];
    const importers = files.filter((f) => /^import (?!type)[^;]*from 'expo-(notifications|constants)'/m.test(strip(read(f)))).map((f) => path.basename(f));
    expect(importers).toEqual(['native-bindings.native.ts']);
  });

  it('never logs, and never puts a token in an error or a route', () => {
    expect(strip(read(path.join(here, 'native-push.ts')))).not.toMatch(/console\.|new Error|throw |href|router/);
  });
});
