// @vitest-environment jsdom
// T-0033: the root layout routes on the session, and the authenticator is chosen by the build alone: a
// development build signs as a picked demo persona, every other build uses the platform's WebAuthn even
// when the API sends the simulator's options. The config refuses plain http anywhere but localhost.
import { useEffect, type ComponentType, type ReactNode } from 'react';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthSimulator, type PasskeyAuthenticationOptions, type PasskeyRegistrationOptions } from '@zuz/ports';
import type * as ReactNative from 'react-native';
import type * as SessionRefresh from '../src/session-refresh.ts';
import { COPY } from '../src/i18n.ts';
import { fakeDevice } from '../src/device.ts';
import { memoryRouter, TABS } from '../src/navigation.ts';
import { memorySession } from '../src/session.ts';
import type { NativeBindings } from '../src/native-bindings.ts';
import type { PushRegistrar, PushSource } from '../src/push.ts';
import type { SecureKeyStore } from '../src/secure-session.ts';

// The phone's light or dark setting, which react-native-web reads once at load: a test sets it here instead.
const phone = vi.hoisted(() => ({ scheme: 'light' as 'light' | 'dark' }));
/** How far down the screen the keyboard code is told the screen starts (T-1943). */
const keyboard = vi.hoisted(() => ({ offset: undefined as number | undefined }));
vi.mock('react-native', async (orig) => {
  const real = await orig<typeof ReactNative>();
  const { createElement } = await import('react');
  return {
    ...real,
    useColorScheme: () => phone.scheme,
    KeyboardAvoidingView: ({ behavior: _behavior, keyboardVerticalOffset, ...rest }: ReactNative.KeyboardAvoidingViewProps) => {
      keyboard.offset = keyboardVerticalOffset;
      return createElement(real.View, rest);
    },
  };
});
/** A stand-in for the native passkey module: records the calls, answers a canned credential. */
function fakePasskey() {
  const calls: { method: string; arg: unknown }[] = [];
  const credential = { id: 'Y3JlZC0x', rawId: 'Y3JlZC0x', type: 'public-key', response: { authenticatorData: 'SZYN', clientDataJSON: 'eyJ0', signature: 'MEUC' }, clientExtensionResults: {} };
  const passkey: NativeBindings['passkey'] = {
    isSupported: () => true,
    create: async (r) => (calls.push({ method: 'create', arg: r }), credential as never),
    get: async (r) => (calls.push({ method: 'get', arg: r }), credential as never),
  };
  return { passkey, calls, credential };
}

/** A stand-in for the phone's device facts (T-1254), distinct from what the browser would say. */
const nativeDevice = fakeDevice({ platform: 'android', osVersion: '14', esimCapable: true, model: 'Pixel 8' });

/** A stand-in for the phone's push source (T-1255): answers one token, or none, and lets a test fire the device's token change. */
function fakePush(token: () => Promise<string | undefined> = async () => 'ExponentPushToken[PUSH-SECRET-1]') {
  const listeners = new Set<() => void>();
  const push: PushSource = { token, onTokenChange: (l) => (listeners.add(l), () => void listeners.delete(l)) };
  return { push, changed: () => listeners.forEach((l) => l()) };
}
const noPush = fakePush(async () => undefined).push;

const nav = vi.hoisted(() => ({ router: {} as Record<string, unknown>, native: undefined as unknown, rejectRestore: false, useApi: undefined as (() => unknown) | undefined, api: undefined as { preferences: { get(): Promise<unknown> } } | undefined }));
vi.mock('../src/session-refresh.ts', async (orig) => {
  const real = await orig<typeof SessionRefresh>();
  return { ...real, createSessionRefresher: (o: Parameters<typeof real.createSessionRefresher>[0]) => (nav.rejectRestore ? { restore: () => Promise.reject(new Error('boom')), accessToken: async () => undefined } : real.createSessionRefresher(o)) };
});
vi.mock('../src/native-bindings', () => ({ nativeBindings: () => nav.native }));
/** The phone's safe areas (T-1943): zeros, as on web, unless a test gives a notch and a home bar. */
const safe = vi.hoisted(() => ({ top: 0, bottom: 0 }));
vi.mock('../src/insets', () => ({ useInsets: () => ({ ...safe }) }));
vi.mock('expo-router', () => ({ Slot: () => {
    if (nav.useApi) nav.api = nav.useApi() as never;
    return null;
  }, useRouter: () => nav.router, useSegments: () => [], useGlobalSearchParams: () => ({}), useRootNavigationState: () => ({ key: 'root' }) }));

/** The slice of the browser's Storage the layout reads and writes, in memory. */
class MemoryStorage {
  private items = new Map<string, string>();
  get length() {
    return this.items.size;
  }
  getItem(key: string) {
    return this.items.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    this.items.set(key, value);
  }
}

const COPY_EN = COPY.en;
const config = { apiUrl: 'http://localhost:3000', appEnv: 'development' as const };

/** The layout module as a bundle built with this EXPO_PUBLIC_APP_ENV sees it. */
async function layoutFor(appEnv: string) {
  vi.resetModules();
  vi.stubEnv('EXPO_PUBLIC_APP_ENV', appEnv);
  return import('./_layout.tsx');
}

// The layout pulls in react-native-web and every screen it reaches. Transforming that graph the first time takes a
// second here and five on a busy CI runner, which was charged to whichever test imported it first and timed it out.
// Warm it once with its own budget: each test still re-imports it fresh (resetModules), from the transform cache.
beforeAll(async () => {
  await import('./_layout.tsx');
}, 60_000);

/** A signed-in member's stored appearance is read before the app shows (T-1021): these tests have no API to ask, so it answers `system`. */
function withStoredAppearance<D extends { api: { preferences: object } }>(deps: D): D {
  deps.api = { ...deps.api, preferences: { get: async () => ({ receiveCurrency: 'as_sent', theme: 'system' }), set: async () => ({ receiveCurrency: 'as_sent', theme: 'system' }) } };
  return deps;
}

/** What the tab bar reads (T-1266): the status, the club features and the two surface probes. A key set to `'fail'` rejects. */
interface TabReads {
  card?: 'ok' | 'degraded' | 'off';
  p2p?: 'ok' | 'degraded' | 'off';
  features?: Record<string, boolean>;
  requestLinks?: boolean;
  invites?: boolean;
  fail?: boolean;
}
function withTabReads<D extends { api: object }>(deps: D, reads: TabReads = {}): { deps: D; calls: Record<'status' | 'caps' | 'links' | 'invites', ReturnType<typeof vi.fn>> } {
  const answer = <T,>(v: T) => (reads.fail ? Promise.reject(new Error('offline')) : Promise.resolve(v));
  const gate = (on: boolean | undefined) => (reads.fail || !on ? Promise.reject(new Error('FEATURE_OFF')) : Promise.resolve({ items: [] }));
  const calls = {
    status: vi.fn(() => answer({ capabilities: { card: reads.card ?? 'off', fx: 'off', p2p: reads.p2p ?? 'off', payouts: 'off', wallet: 'off' } })),
    caps: vi.fn(() => answer({ entitlements: {}, features: reads.features ?? {} })),
    links: vi.fn(() => gate(reads.requestLinks)),
    invites: vi.fn(() => gate(reads.invites)),
  };
  deps.api = { ...deps.api, status: { get: calls.status }, club: { getCapabilities: calls.caps }, requestLinks: { list: calls.links }, recipientInvites: { list: calls.invites } };
  return { deps, calls };
}

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('after a flow (T-1957)', () => {
  it('a signed-in member stays on the identity check; a consent owed goes first; signed out stays', async () => {
    const { guard } = await layoutFor('preview');
    expect(guard(true, ['(auth)', 'kyc'])).toBeUndefined();
    expect(guard(true, ['(auth)', 'kyc'], undefined, true)).toContain('/(auth)/consent');
    expect(guard(false, ['(auth)', 'kyc'])).toBeUndefined();
  });

  it('finish closes what is above the first screen only when there is something to close, then replaces', async () => {
    const { bindRouter } = await layoutFor('preview');
    for (const open of [true, false]) {
      const calls: string[] = [];
      const expo = { push: () => undefined, back: () => undefined, replace: (h: string) => void calls.push(`replace ${h}`), canDismiss: () => open, dismissAll: () => void calls.push('dismissAll') };
      bindRouter(expo as never).finish('/(tabs)/home');
      expect(calls).toEqual(open ? ['dismissAll', 'replace /(tabs)/home'] : ['replace /(tabs)/home']);
    }
  });

  it('a press on a tab leaves nothing behind it', async () => {
    const { RootLayoutView, createRootDeps } = await layoutFor('preview');
    const { deps } = withTabReads(withStoredAppearance(createRootDeps(config)), { card: 'ok', p2p: 'ok' });
    deps.session.signIn({ accessToken: 'at', refreshToken: 'rt', accessExpiresAt: '2026-11-01T09:10:00Z' });
    // The bar is on the first screen of a tab only (T-1943), so the screens behind are in the history alone.
    const router = memoryRouter('/pay/amount');
    router.push('/pay');
    render(<RootLayoutView deps={deps} router={router} segments={['pay']} />);
    await act(async () => undefined);
    fireEvent.click(screen.getByRole('tab', { name: new RegExp(COPY_EN['tabs.card']) }));
    expect(router.history).toEqual(['/card']);
  });

  it('the app binds the record of spent passes to the browser storage, and a sign-out keeps it', async () => {
    const { createRootDeps } = await layoutFor('preview');
    const { spentFlows } = await import('../src/spent-flows.ts');
    const { uuidv7 } = await import('@zuz/domain');
    const storage = new MemoryStorage() as unknown as Storage;
    const deps = createRootDeps(config, { storage });
    const id = uuidv7();
    spentFlows.mark('member-1', id);
    deps.session.signOut();
    expect(storage.getItem('zuz.spentFlows.member-1')).toContain(id);
  });
});

describe('routing on the session', () => {
  it('signed out, it routes to (auth)/sign-in; signed in, to (tabs)/home', async () => {
    const { RootLayoutView, createRootDeps } = await layoutFor('preview');
    const deps = createRootDeps(config);
    const router = memoryRouter('/');
    const { rerender } = render(<RootLayoutView deps={deps} router={router} segments={[]} />);
    expect(router.current()).toBe('/(auth)/sign-in');

    deps.session.signIn({ accessToken: 'at', refreshToken: 'rt', accessExpiresAt: '2026-11-01T09:10:00Z' });
    rerender(<RootLayoutView deps={deps} router={router} segments={['(auth)', 'sign-in']} />);
    expect(router.current()).toBe('/(tabs)/home');
  });

  it('leaves a signed-out member on sign-in and a signed-in one on their tab', async () => {
    const { guard } = await layoutFor('preview');
    expect(guard(false, ['(auth)', 'sign-in'])).toBeUndefined();
    expect(guard(true, ['(tabs)', 'home'])).toBeUndefined();
    expect(guard(false, ['(tabs)', 'home'])).toBe('/(auth)/sign-in');
    expect(guard(true, ['+not-found'])).toBe('/(tabs)/home');
    // The terms to accept (T-0062) are read signed in, so the signed-in member stays on that auth screen.
    expect(guard(true, ['(auth)', 'consent'])).toBeUndefined();
    expect(guard(true, ['(auth)', 'sign-in'])).toBe('/(tabs)/home');
  });

  it('signing out empties the open keys of requests and splits, and a restoring launch keeps them (T-1959)', async () => {
    const { RootLayoutView, createRootDeps } = await layoutFor('preview');
    const { unansweredAsks } = await import('../src/unanswered-asks.ts');
    const deps = createRootDeps(config);
    const router = memoryRouter('/');
    await unansweredAsks.send({ member: 'm1', kind: 'request', intent: ['a'] }, () => 'key-0001', () => Promise.reject(new TypeError('down')), () => true).catch(() => undefined);
    // Signed out from the start: nothing left a signed-in session.
    const { rerender } = render(<RootLayoutView deps={deps} router={router} segments={[]} />);
    expect(unansweredAsks.open('m1', 'request')).toBe(true);
    deps.session.signIn({ accessToken: 'at', refreshToken: 'rt', accessExpiresAt: '2026-11-01T09:10:00Z' });
    rerender(<RootLayoutView deps={deps} router={router} segments={['(tabs)', 'home']} />);
    expect(unansweredAsks.open('m1', 'request')).toBe(true);
    deps.session.signOut();
    rerender(<RootLayoutView deps={deps} router={router} segments={['(tabs)', 'home']} />);
    expect(unansweredAsks.open('m1', 'request')).toBe(false);
  });

  it('signing out forgets an unanswered payout (T-1775)', async () => {
    const { RootLayoutView, createRootDeps } = await layoutFor('preview');
    const { unanswered } = await import('./payout/payout.model.ts');
    const deps = createRootDeps(config);
    const router = memoryRouter('/');
    deps.session.signIn({ accessToken: 'at', refreshToken: 'rt', accessExpiresAt: '2026-11-01T09:10:00Z' });
    const { rerender } = render(<RootLayoutView deps={deps} router={router} segments={['(tabs)', 'home']} />);
    unanswered.set({ items: [{ id: 'k', amount: { minor: 100n, currency: 'ILS' }, outcome: 'unknown' }] });
    expect(unanswered.get().items).toHaveLength(1);
    deps.session.signOut();
    rerender(<RootLayoutView deps={deps} router={router} segments={['(auth)', 'sign-in']} />);
    expect(unanswered.get().items).toEqual([]);
  });

  it('signing out forgets the answer to an eSIM purchase and to a lost-card report (T-1958)', async () => {
    const { RootLayoutView, createRootDeps } = await layoutFor('preview');
    const { heldPurchases } = await import('./club/esim.model.ts');
    const { lateReport } = await import('./card/card.model.ts');
    const deps = createRootDeps(config);
    const router = memoryRouter('/');
    deps.session.signIn({ accessToken: 'at', refreshToken: 'rt', accessExpiresAt: '2026-11-01T09:10:00Z' });
    const { rerender } = render(<RootLayoutView deps={deps} router={router} segments={['(tabs)', 'home']} />);
    heldPurchases.set({ orders: [{ order: { id: 'o1', state: 'fulfilled', installUrl: 'LPA:1$a$b' }, sku: 's', n: 1, unseen: true }], open: 'o1' });
    expect(heldPurchases.get().orders).toHaveLength(1);
    lateReport.set({ answer: { cardId: 'c', failed: true, physical: false } });
    deps.session.signOut();
    rerender(<RootLayoutView deps={deps} router={router} segments={['(auth)', 'sign-in']} />);
    expect(heldPurchases.get()).toEqual({ orders: [] });
    expect(lateReport.get()).toEqual({});
  });

  it('signing out drops the pending payment, so the next member finds none; a launch still restoring keeps it (T-1769)', async () => {
    const { RootLayoutView, createRootDeps } = await layoutFor('preview');
    const { pendingLoad } = await import('../src/pending-load.ts');
    const native = fakeNativeStore();
    const body = { memberPartyId: 'p1', amount: { minor: '100', currency: 'USD' }, method: 'card', purseCurrency: 'USD' } as const;
    createRootDeps(config, { native: { ...native, passkey: fakePasskey().passkey } });
    pendingLoad.write('p1', { partyId: 'p1', key: 'key-0001', body });
    // The next launch, before anyone is signed in.
    const deps = createRootDeps(config, { native: { ...native, passkey: fakePasskey().passkey } });
    const router = memoryRouter('/');
    const view = (segments: string[]) => <RootLayoutView deps={deps} router={router} segments={segments} restoring />;
    const { rerender } = render(view(['(tabs)', 'home']));
    expect(pendingLoad.read('p1')?.key).toBe('key-0001');
    deps.session.signIn({ accessToken: 'at', refreshToken: 'rt', accessExpiresAt: '2026-11-01T09:10:00Z' });
    rerender(view(['(tabs)', 'home']));
    deps.session.signOut();
    rerender(view(['(auth)', 'sign-in']));
    expect([pendingLoad.read('p1'), pendingLoad.read('p2')]).toEqual([undefined, undefined]);
  });

  it('a pending-payment store that fails is reported with fixed words and no value (T-1769)', async () => {
    const { createRootDeps } = await layoutFor('preview');
    const { pendingLoad } = await import('../src/pending-load.ts');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const native = fakeNativeStore();
    const failing = () => { throw new Error('key-0001 100'); };
    createRootDeps(config, { native: { ...native, secureStore: { ...native.secureStore, setItem: (k, v) => (k === 'zuz.pendingLoad' ? failing() : native.secureStore.setItem(k, v)) }, passkey: fakePasskey().passkey } });
    pendingLoad.write('p1', { partyId: 'p1', key: 'key-0001', body: { memberPartyId: 'p1', amount: { minor: '100', currency: 'USD' }, method: 'hosted', purseCurrency: 'USD', consent: true } });
    expect(warn.mock.calls).toEqual([['Secure store write failed']]);
    warn.mockRestore();
  });

  it('signing out forgets an unconfirmed card order (T-1772)', async () => {
    const { RootLayoutView, createRootDeps } = await layoutFor('preview');
    const { unsettledOrder } = await import('./card/card.model.ts');
    const deps = createRootDeps(config);
    const router = memoryRouter('/');
    deps.session.signIn({ accessToken: 'at', refreshToken: 'rt', accessExpiresAt: '2026-11-01T09:10:00Z' });
    const { rerender } = render(<RootLayoutView deps={deps} router={router} segments={['(tabs)', 'home']} />);
    unsettledOrder.set({ key: 'key-00000001' });
    deps.session.signOut();
    rerender(<RootLayoutView deps={deps} router={router} segments={['(auth)', 'sign-in']} />);
    expect(unsettledOrder.get().key).toBeUndefined();
  });

  it('signing out ends the waiting notification saves (T-1844)', async () => {
    const { RootLayoutView, createRootDeps } = await layoutFor('preview');
    const { createNotificationsModel } = await import('./settings/notifications.model.ts');
    const deps = createRootDeps(config);
    const router = memoryRouter('/');
    deps.session.signIn({ accessToken: 'at', refreshToken: 'rt', accessExpiresAt: '2026-11-01T09:10:00Z' });
    const { rerender } = render(<RootLayoutView deps={deps} router={router} segments={['(tabs)', 'home']} />);
    const stored = { language: null, effectiveLanguage: 'en' as const, optOut: [], timeZone: 'Asia/Jerusalem', quietHours: null, alwaysOn: [] };
    const sent: unknown[] = [];
    let answer = (): void => undefined;
    const model = createNotificationsModel({ notificationPreferences: { get: async () => stored, set: (patch) => (sent.push(patch), new Promise((resolve) => (answer = () => resolve(stored)))) } });
    await model.load();
    void model.setReceive('money', false);
    void model.setReceive('service', false);
    await act(async () => undefined);
    deps.session.signOut();
    rerender(<RootLayoutView deps={deps} router={router} segments={['(auth)', 'sign-in']} />);
    await act(async () => answer());
    expect(sent).toEqual([{ optOut: ['money'] }]);
  });

  it('a launch that is still signed out leaves a load of the notification settings alone (T-1844)', async () => {
    const { RootLayoutView, createRootDeps } = await layoutFor('preview');
    const { createNotificationsModel } = await import('./settings/notifications.model.ts');
    const stored = { language: null, effectiveLanguage: 'en' as const, optOut: [], timeZone: 'Asia/Jerusalem', quietHours: null, alwaysOn: [] };
    const model = createNotificationsModel({ notificationPreferences: { get: async () => stored, set: async () => stored } });
    // A screen below the layout runs its effects first, so its load has begun when the layout's run.
    void model.load();
    render(<RootLayoutView deps={createRootDeps(config)} router={memoryRouter('/')} segments={['settings', 'notifications']} />);
    await act(async () => undefined);
    expect(model.store.get().status).toBe('ready');
  });

  it('an assistant\'s consent request survives sign-in; nothing else does (T-1017)', async () => {
    const { RootLayoutView, createRootDeps, resumable } = await layoutFor('preview');
    expect([resumable(['connect', '[id]'], { id: 'req 1' }), resumable(['pay'], { id: 'x' }), resumable(['connect', '[id]'], {})]).toEqual(['/connect/req%201', undefined, undefined]);
    const deps = createRootDeps(config);
    const router = memoryRouter('/connect/req-1');
    const { rerender } = render(<RootLayoutView deps={deps} router={router} segments={['connect', '[id]']} params={{ id: 'req-1' }} />);
    expect(router.current()).toBe('/(auth)/sign-in');
    rerender(<RootLayoutView deps={deps} router={router} segments={['(auth)', 'sign-in']} />);
    deps.session.signIn({ accessToken: 'at', refreshToken: 'rt', accessExpiresAt: '2026-11-01T09:10:00Z' });
    rerender(<RootLayoutView deps={deps} router={router} segments={['(auth)', 'sign-in']} />);
    expect(router.current()).toBe('/connect/req-1');
    // Used once: the next time the member signs in, they start at Home.
    deps.session.signOut();
    rerender(<RootLayoutView deps={deps} router={router} segments={['(tabs)', 'home']} />);
    deps.session.signIn({ accessToken: 'at2', refreshToken: 'rt2', accessExpiresAt: '2026-11-01T09:10:00Z' });
    rerender(<RootLayoutView deps={deps} router={router} segments={['(auth)', 'sign-in']} />);
    expect(router.current()).toBe('/(tabs)/home');
  });

  it('a roster invite is read signed out, comes back after sign-in, and keeps the signed-in member (T-0626)', async () => {
    const { RootLayoutView, createRootDeps, guard, resumable } = await layoutFor('preview');
    expect(resumable(['(auth)', 'invite'], { token: 'tok/1' })).toBe('/(auth)/invite?token=tok%2F1');
    // A funder's invite (T-0309) comes back the same way and keeps the signed-in member.
    expect(resumable(['(auth)', 'join'], { token: 'tok/2' })).toBe('/(auth)/join?token=tok%2F2');
    expect([guard(false, ['(auth)', 'join']), guard(true, ['(auth)', 'join'])]).toEqual([undefined, undefined]);
    // A funding link (T-1373) comes back the same way and keeps the signed-in member.
    expect(resumable(['(auth)', 'link'], { token: 'tok/3' })).toBe('/(auth)/link?token=tok%2F3');
    expect([guard(false, ['(auth)', 'link']), guard(true, ['(auth)', 'link'])]).toEqual([undefined, undefined]);
    expect([resumable(['(auth)', 'invite'], {}), resumable(['(auth)', 'sign-in'], { token: 'x' })]).toEqual([undefined, undefined]);
    expect([guard(false, ['(auth)', 'invite']), guard(true, ['(auth)', 'invite'])]).toEqual([undefined, undefined]);
    const deps = createRootDeps(config);
    const router = memoryRouter('/(auth)/invite?token=tok-1');
    const { rerender } = render(<RootLayoutView deps={deps} router={router} segments={['(auth)', 'invite']} params={{ token: 'tok-1' }} />);
    expect(router.current()).toBe('/(auth)/invite?token=tok-1');
    router.push('/(auth)/sign-in');
    rerender(<RootLayoutView deps={deps} router={router} segments={['(auth)', 'sign-in']} />);
    deps.session.signIn({ accessToken: 'at', refreshToken: 'rt', accessExpiresAt: '2026-11-01T09:10:00Z' });
    rerender(<RootLayoutView deps={deps} router={router} segments={['(auth)', 'sign-in']} />);
    expect(router.current()).toBe('/(auth)/invite?token=tok-1');
  });
});

describe('the profile step is a place to stay (T-1102)', () => {
  it('a signed-in member stays on it, a signed-out one does not, and an owed consent still comes first', async () => {
    const { guard } = await layoutFor('preview');
    expect(guard(true, ['(auth)', 'profile'])).toBeUndefined();
    expect(guard(false, ['(auth)', 'profile'])).toBe('/(auth)/sign-in');
    expect(guard(true, ['(auth)', 'profile'], undefined, true)).toBe(`/(auth)/consent?returnTo=${encodeURIComponent('/')}`);
    // Once consent is cleared the same screen is reachable, and sign-in itself still returns a signed-in member home.
    expect(guard(true, ['(auth)', 'sign-in'])).toBe('/(tabs)/home');
  });
});

describe('a consent that is owed keeps the member on the consent screen (T-0062)', () => {
  it('guard sends every route but the consent screen there, and releases the member after acceptance', async () => {
    const { guard } = await layoutFor('preview');
    const consent = (returnTo: string) => `/(auth)/consent?returnTo=${encodeURIComponent(returnTo)}`;
    expect(guard(true, ['(tabs)', 'home'], undefined, true)).toBe(consent('/(tabs)/home'));
    expect(guard(true, ['card'], undefined, true)).toBe(consent('/card'));
    expect(guard(true, ['pay', 'confirm'], undefined, true)).toBe(consent('/pay/confirm'));
    expect(guard(true, ['fund', 'add-money'], undefined, true)).toBe(consent('/fund/add-money'));
    expect(guard(true, ['settings', 'legal'], undefined, true)).toBe(consent('/settings/legal'));
    expect(guard(true, ['(auth)', 'sign-in'], '/connect/x', true)).toBe(consent('/connect/x'));
    expect(guard(true, ['(auth)', 'invite'], undefined, true)).toBe(consent('/'));
    expect(guard(true, ['(auth)', 'consent'], undefined, true)).toBeUndefined();
    // After acceptance the same routes are reachable.
    expect(guard(true, ['(tabs)', 'home'], undefined, false)).toBeUndefined();
    expect(guard(true, ['pay', 'confirm'], undefined, false)).toBeUndefined();
    // Signed out, the consent screen is not a place to stay (sign out lands on sign-in).
    expect(guard(false, ['(auth)', 'consent'])).toBe('/(auth)/sign-in');
  });

  it('the root layout holds the member there while the gate is set, and lets them go back to returnTo once it is cleared', async () => {
    const { RootLayoutView, createRootDeps } = await layoutFor('preview');
    const deps = createRootDeps(config);
    deps.session.signIn({ accessToken: 'at', refreshToken: 'rt', accessExpiresAt: '2026-11-01T09:10:00Z' });
    const router = memoryRouter('/card');
    const { rerender } = render(<RootLayoutView deps={deps} router={router} segments={['card']} />);
    expect(router.current()).toBe('/card');
    act(() => deps.consent.set({ pending: true }));
    expect(router.current()).toBe('/(auth)/consent?returnTo=%2Fcard');
    router.push('/pay');
    rerender(<RootLayoutView deps={deps} router={router} segments={['pay']} />);
    expect(router.current()).toBe('/(auth)/consent?returnTo=%2Fpay');
    // On the consent screen it stays, then the accepted model clears the gate and replaces to returnTo.
    rerender(<RootLayoutView deps={deps} router={router} segments={['(auth)', 'consent']} />);
    expect(router.current()).toBe('/(auth)/consent?returnTo=%2Fpay');
    act(() => deps.consent.set({ pending: false }));
    router.replace('/pay');
    rerender(<RootLayoutView deps={deps} router={router} segments={['pay']} />);
    expect(router.current()).toBe('/pay');
  });
});

describe('the emergency screen opens with no session (T-2137, TST-UX-001)', () => {
  const SIGN_IN = '/(auth)/sign-in';
  const EMERGENCY = '/help/emergency';
  const number = '+97239999999';
  const support = { email: 'support@zuzime.com', emergency: number };
  const AT = ['help', 'emergency'];
  const pair = { accessToken: 'at', refreshToken: 'rt', accessExpiresAt: '2026-11-01T09:10:00Z' };
  const signInAt = ['(auth)', 'sign-in'];

  /** The built app with the screens of this flow, over an API that records every call and answers the ones given. */
  async function app(answers: Record<string, unknown> = {}) {
    const { RootLayoutView, createRootDeps, guard } = await layoutFor('preview');
    const EmergencyScreen = (await import('./help/emergency.tsx')).default;
    const SignInScreen = (await import('./(auth)/sign-in.tsx')).default;
    const fetch = vi.fn(() => Promise.reject(new Error('offline')));
    const deps = createRootDeps({ ...config, support }, { fetch });
    const asked: string[] = [];
    deps.api = new Proxy({}, {
      get: (_t, area: string) => new Proxy({}, {
        get: (_u, op: string) => (...args: unknown[]) => {
          asked.push(`${area}.${op}`);
          const answer = answers[`${area}.${op}`] as ((...a: unknown[]) => unknown) | undefined;
          return answer ? answer(...args) : Promise.reject(new Error('no call is expected'));
        },
      }),
    }) as typeof deps.api;
    const opened: string[] = [];
    deps.opener = { openURL: async (u) => void opened.push(u), openSettings: async () => undefined };
    const view = (router: ReturnType<typeof memoryRouter>, segments: string[], extra: { restoring?: boolean; params?: Record<string, string> } = {}) => (
      <RootLayoutView deps={deps} router={router} segments={segments} {...extra}>
        {segments.join('/') === 'help/emergency' ? <EmergencyScreen /> : segments.join('/') === '(auth)/sign-in' ? <SignInScreen /> : null}
      </RootLayoutView>
    );
    return { deps, asked, opened, fetch, view, guard };
  }

  it('signed out, the emergency screen stays and every other help screen goes to sign-in; a consent owed does not move it either', async () => {
    const { guard } = await layoutFor('preview');
    expect(guard(false, AT)).toBeUndefined();
    for (const segments of [['help'], ['help', 'cases'], ['help', 'case']]) expect(guard(false, segments), segments.join('/')).toBe(SIGN_IN);
    expect(guard(true, AT)).toBeUndefined();
    expect(guard(true, AT, '/connect/x')).toBeUndefined();
    expect(guard(true, AT, undefined, true)).toBeUndefined();
    expect(guard(true, ['help', 'cases'], undefined, true)).toContain('/(auth)/consent');
  });

  it('signed out it shows the build\'s number and a back button, no tab bar, and makes no request', async () => {
    const s = await app();
    const router = memoryRouter(EMERGENCY);
    render(s.view(router, AT));
    await act(async () => undefined);
    expect(router.history).toEqual([EMERGENCY]);
    expect(screen.getByTestId('emergency-number').textContent).toContain(number);
    expect(screen.queryByTestId('tab-bar')).toBeNull();
    fireEvent.click(screen.getByTestId('emergency-call'));
    expect(s.opened).toEqual([`tel:${number}`]);
    fireEvent.click(screen.getByTestId('screen-back'));
    expect(router.history).toEqual([SIGN_IN]);
    expect(s.asked).toEqual([]);
    expect(s.fetch).not.toHaveBeenCalled();
  });

  it('a session that expires while it is open leaves the member on it', async () => {
    const s = await app({ 'preferences.get': async () => ({ theme: 'system' }) });
    s.deps.session.signIn(pair);
    const router = memoryRouter(EMERGENCY);
    const { rerender } = render(s.view(router, AT));
    await act(async () => undefined);
    s.deps.sessionExpired = () => true;
    s.deps.session.signOut();
    rerender(s.view(router, AT));
    await act(async () => undefined);
    expect(router.history).toEqual([EMERGENCY]);
    expect(screen.getByTestId('emergency-call')).toBeTruthy();
    expect(screen.queryByTestId('tab-bar')).toBeNull();
  });

  it('a launch that is still restoring covers it only until the restore is over', async () => {
    const s = await app();
    const router = memoryRouter(EMERGENCY);
    const { rerender } = render(s.view(router, AT, { restoring: true }));
    expect(screen.getByTestId('appearance-held')).toBeTruthy();
    rerender(s.view(router, AT));
    expect(screen.queryByTestId('appearance-held')).toBeNull();
    expect(router.history).toEqual([EMERGENCY]);
  });

  it.each([
    ['a roster invite', ['(auth)', 'invite'], { token: 'tok-1' }, '/(auth)/invite?token=tok-1'],
    ['a consent request', ['connect', '[id]'], { id: 'req-1' }, '/connect/req-1'],
  ] as const)('%s held for after sign-in is still held', async (_name, segments, params, held) => {
    const s = await app();
    const router = memoryRouter('/');
    const { rerender } = render(s.view(router, [...segments], { params }));
    for (const at of [signInAt, AT, signInAt]) rerender(s.view(router, at));
    s.deps.session.signIn(pair);
    rerender(s.view(router, signInAt));
    expect(router.current()).toBe(held);
  });

  it('coming back keeps the step and the phone number typed, and the code', async () => {
    const s = await app({ 'auth.startOtp': async () => ({ otpId: 'o', expiresAt: '2030-01-01T00:00:00Z', attemptsAllowed: 5 }) });
    const router = memoryRouter(SIGN_IN);
    const { rerender } = render(s.view(router, signInAt));
    const roundTrip = () => {
      fireEvent.click(screen.getByTestId('signin-emergency'));
      expect(router.current()).toBe(EMERGENCY);
      rerender(s.view(router, AT));
      fireEvent.click(screen.getByTestId('screen-back'));
      expect(router.current()).toBe(SIGN_IN);
      rerender(s.view(router, signInAt));
    };
    fireEvent.click(screen.getByTestId('signin-cant-use-passkey'));
    fireEvent.change(screen.getByTestId('signin-phone'), { target: { value: '+972501234567' } });
    roundTrip();
    expect(screen.getByTestId('screen-recovery')).toBeTruthy();
    expect((screen.getByTestId('signin-phone') as HTMLInputElement).value).toBe('+972501234567');

    await act(async () => void fireEvent.click(screen.getByTestId('signin-send-code')));
    fireEvent.change(screen.getByTestId('otp'), { target: { value: '123' } });
    roundTrip();
    expect((screen.getByTestId('otp') as HTMLInputElement).value).toBe('123');
    roundTrip(); // and a second time
    expect((screen.getByTestId('otp') as HTMLInputElement).value).toBe('123');

    // Left any other way, the sign-in screen starts over.
    rerender(s.view(router, ['(auth)', 'invite']));
    rerender(s.view(router, signInAt));
    expect(screen.getByTestId('screen-signin')).toBeTruthy();
  });

  /** A passkey sign-in pressed on the sign-in screen, the emergency screen opened while its answer is out. `finish` answers it. */
  async function leftWhileSigningIn(answers: Record<string, unknown> = {}, before: (s: Awaited<ReturnType<typeof app>>) => void = () => undefined) {
    let answer = (_: unknown): void => undefined;
    const s = await app({
      'auth.authenticatePasskey': async (input: { response?: unknown }) => (input.response ? new Promise((resolve) => (answer = resolve)) : { options: {} }),
      'legal.mine': async () => ({ pending: [] }),
      'preferences.get': async () => ({ theme: 'system' }),
      ...answers,
    });
    s.deps.authenticator = { get: async () => ({}), create: async () => ({}) } as never;
    before(s);
    const router = memoryRouter(SIGN_IN);
    const { rerender } = render(s.view(router, signInAt));
    await flush();
    await act(async () => void fireEvent.click(screen.getByTestId('signin-passkey')));
    fireEvent.click(screen.getByTestId('signin-emergency'));
    rerender(s.view(router, AT));
    const finish = async () => {
      await act(async () => answer({ tokens: { ...pair, restrictedUntil: '2030-01-01T00:00:00Z' } }));
      await flush();
    };
    const back = async () => {
      fireEvent.click(screen.getByTestId('screen-back'));
      expect(router.current()).toBe(SIGN_IN);
      rerender(s.view(router, signInAt));
      await flush();
    };
    const goOn = async () => {
      await act(async () => void fireEvent.click(screen.getByTestId('hold-continue')));
      await flush();
    };
    return { s, router, rerender, finish, back, goOn };
  }
  const flush = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));

  it.each([
    ['home', null, '/'],
    ['the profile step it owes', { category: null }, '/(auth)/profile?returnTo=%2F'],
  ])('a sign-in that finishes while it is open leaves the member on it, and back leads to %s', async (_name, profile, next) => {
    const t = await leftWhileSigningIn(profile ? { 'recipientProfile.get': async () => profile } : {});
    await t.finish();
    expect(t.s.deps.session.accessToken()).toBeDefined();
    expect(t.router.current()).toBe(EMERGENCY);
    // The layout looks again, as it does when one of its own reads answers.
    t.rerender(t.s.view(t.router, AT));
    await flush();
    expect(t.router.current()).toBe(EMERGENCY);
    expect(screen.getByTestId('emergency-call')).toBeTruthy();
    await t.back();
    // The answer holds the account: its words are there, and Continue leads on.
    expect(t.router.current()).toBe(SIGN_IN);
    expect(screen.getByTestId('recovery-hold')).toBeTruthy();
    await t.goOn();
    expect(t.router.current()).toBe(next);
  });

  it.each([
    ['the consent owed', [{}], null, `/(auth)/consent?returnTo=${encodeURIComponent('/(auth)/profile?returnTo=%2F')}`],
    ['home', [], null, '/'],
  ])('the guard does not move the member on before Continue, which leads to %s (T-2202)', async (_name, pending, profile, next) => {
    const asked = { 'legal.mine': async () => ({ pending }), ...(profile ? { 'recipientProfile.get': async () => profile } : {}) };
    const s = await app({ 'auth.authenticatePasskey': async (input: { response?: unknown }) => (input.response ? { tokens: { ...pair, restrictedUntil: '2030-01-01T00:00:00Z' } } : { options: {} }), 'preferences.get': async () => ({ theme: 'system' }), ...asked });
    s.deps.authenticator = { get: async () => ({}), create: async () => ({}) } as never;
    const router = memoryRouter(SIGN_IN);
    const { rerender } = render(s.view(router, signInAt));
    await flush();
    await act(async () => void fireEvent.click(screen.getByTestId('signin-passkey')));
    await flush();
    rerender(s.view(router, signInAt));
    await flush();
    expect(s.deps.session.accessToken()).toBeDefined();
    expect(router.history).toEqual([SIGN_IN]);
    expect(screen.getByTestId('recovery-hold')).toBeTruthy();
    expect(s.asked).not.toContain('legal.mine');
    await act(async () => void fireEvent.click(screen.getByTestId('hold-continue')));
    await flush();
    expect(router.current()).toBe(next);
  });

  it.each([
    ['the hold screen', false],
    ['the emergency screen, opened from the hold screen', true],
  ])('a link that leads away from %s does not hold back the consent owed (T-2202)', async (_name, viaEmergency) => {
    const t = await leftWhileSigningIn({ 'legal.mine': async () => ({ pending: [{}] }) });
    await t.finish();
    await t.back();
    if (viaEmergency) {
      fireEvent.click(screen.getByTestId('signin-emergency'));
      t.rerender(t.s.view(t.router, AT));
      await flush();
    }
    expect(t.s.asked).not.toContain('legal.mine');
    t.router.push('/connect/x');
    t.rerender(t.s.view(t.router, ['connect', '[id]'], { params: { id: 'x' } }));
    await flush();
    expect(t.router.current()).toContain('/(auth)/consent');
  });

  it.each([
    ['the consent it owes', [{}], null, `/(auth)/consent?returnTo=${encodeURIComponent('/(auth)/profile?returnTo=%2F')}`],
    ['the profile step it owes', [], { category: null }, '/(auth)/profile?returnTo=%2F'],
  ])('a link that leads away from it while that sign-in is still out does not hold back %s', async (_name, pending, profile, next) => {
    let terms = (_: unknown): void => undefined;
    const t = await leftWhileSigningIn({
      'legal.mine': () => new Promise((resolve) => (terms = resolve)),
      ...(profile ? { 'recipientProfile.get': async () => profile } : {}),
    });
    await t.finish();
    t.router.push('/connect/x');
    t.rerender(t.s.view(t.router, ['connect', '[id]'], { params: { id: 'x' } }));
    await flush();
    expect(t.router.current()).toBe('/connect/x');
    await act(async () => terms({ pending }));
    await flush();
    expect(t.router.current()).toBe(next);
  });

  it('a request link held through that sign-in is claimed only once the member has left it', async () => {
    const base = 'https://app.example.test';
    const t = await leftWhileSigningIn(
      { 'kyc.status': async () => ({ status: 'approved' }), 'requestLinks.claim': async () => ({ id: 'req-1' }) },
      (s) => {
        s.deps.linkBase = base;
        s.deps.urls = { initial: async () => `${base}/r#abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ`, subscribe: () => () => undefined };
      },
    );
    await t.finish();
    t.rerender(t.s.view(t.router, AT));
    await flush();
    expect(t.s.asked).not.toContain('requestLinks.claim');
    expect(t.router.current()).toBe(EMERGENCY);
    await t.back();
    await t.goOn();
    t.rerender(t.s.view(t.router, ['(tabs)', 'home']));
    await flush();
    expect(t.s.asked).toContain('requestLinks.claim');
  });

  it('a sign-in that finished while it was open is not brought back after a sign-out', async () => {
    const t = await leftWhileSigningIn();
    await t.finish();
    t.s.deps.session.signOut();
    await t.back();
    expect(t.router.current()).toBe(SIGN_IN);
    expect(screen.getByTestId('screen-signin')).toBeTruthy();
    expect(screen.queryByTestId('recovery-hold')).toBeNull();
  });

  it('a code that is answered after a sign-in does not bring its step or number back after a sign-out', async () => {
    let code = (_: unknown): void => undefined;
    let terms = (_: unknown): void => undefined;
    const s = await app({
      'auth.startOtp': () => new Promise((resolve) => (code = resolve)),
      'auth.authenticatePasskey': async (input: { response?: unknown }) => (input.response ? { tokens: pair } : { options: {} }),
      'legal.mine': () => new Promise((resolve) => (terms = resolve)),
      'preferences.get': async () => ({ theme: 'system' }),
    });
    s.deps.authenticator = { get: async () => ({}), create: async () => ({}) } as never;
    const router = memoryRouter(SIGN_IN);
    const { rerender } = render(s.view(router, signInAt));
    fireEvent.click(screen.getByTestId('signin-cant-use-passkey'));
    fireEvent.change(screen.getByTestId('signin-phone'), { target: { value: '+972501234567' } });
    fireEvent.click(screen.getByTestId('signin-send-code'));
    fireEvent.click(screen.getByRole('button', { name: COPY_EN['common.back'] }));
    await act(async () => void fireEvent.click(screen.getByTestId('signin-passkey')));
    // Signed in, with the steps owed still being walked: the screen and its link are there.
    fireEvent.click(screen.getByTestId('signin-emergency'));
    rerender(s.view(router, AT));
    await act(async () => code({ otpId: 'o', expiresAt: '2030-01-01T00:00:00Z', attemptsAllowed: 5 }));
    await act(async () => terms({ pending: [] }));
    await flush();
    s.deps.session.signOut();
    rerender(s.view(router, signInAt));
    expect(screen.queryByTestId('screen-verify')).toBeNull();
    expect(screen.getByTestId('screen-signin')).toBeTruthy();
  });
});

describe('the app binds no emergency case operation (T-1856)', () => {
  it('the built API has no concierge entry', async () => {
    const { createRootDeps } = await layoutFor('preview');
    expect(createRootDeps(config).api).not.toHaveProperty('concierge');
  });
});

describe('the built app reads eSIM usage with the order (T-1972, TST-ESIM-001)', () => {
  it('the built API has no separate eSIM entry: the orders are asked of the API (T-1836)', async () => {
    const { createRootDeps } = await layoutFor('preview');
    const asked: string[] = [];
    const fetch = (async (url: URL) => {
      asked.push(new URL(url).pathname + new URL(url).search);
      return new Response(JSON.stringify({ items: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof globalThis.fetch;
    const { api } = createRootDeps(config, { fetch });
    expect(api).not.toHaveProperty('esim');
    await expect(api.club.listAddonOrders({ kind: 'esim' })).resolves.toEqual({ items: [] });
    expect(asked).toEqual(['/addon-orders?kind=esim']);
  });

  it('no cast stands between the layout and the type of what sdkApi is given', () => {
    const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '_layout.tsx'), 'utf8');
    const call = source.split('\n').find((line) => line.includes('const api = sdkApi('))!;
    expect(call).not.toMatch(/\bas (unknown|any|never)\b|Parameters<typeof sdkApi>/);
  });
});

describe('the device reaches every screen (T-0528)', () => {
  it('a screen that reads the device renders under the root layout instead of throwing "DeviceProvider is missing"', async () => {
    const { RootLayoutView, createRootDeps } = await layoutFor('preview');
    const { useDevice } = await import('../src/device.ts');
    const deps = withStoredAppearance(createRootDeps(config, { navigator: { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X)' } }));
    deps.session.signIn({ accessToken: 'at', refreshToken: 'rt', accessExpiresAt: '2026-11-01T09:10:00Z' });
    const Probe = () => <span data-testid="probe">{`${useDevice().info.platform}:${useDevice().info.osVersion}`}</span>;
    render(<RootLayoutView deps={deps} router={memoryRouter('/pay')} segments={['pay']}><Probe /></RootLayoutView>);
    await act(async () => undefined); // the stored appearance is read first (T-1021)
    expect(screen.getByTestId('probe').textContent).toBe('ios:17.4');
  });
});

describe('the authenticator follows the build, never the API', () => {
  const simOptions: PasskeyAuthenticationOptions = { challenge: 'c-from-the-simulator', rpId: 'zuz.example', timeoutMs: 60_000, userVerification: 'required', allowCredentials: [] };

  it('outside development, the platform WebAuthn runs even for the simulator options; no persona picker exists', async () => {
    for (const appEnv of ['preview', 'staging', 'prod', 'test']) {
      const { createRootDeps } = await layoutFor(appEnv);
      const get = vi.fn(async () => ({ toJSON: () => ({ id: 'platform-credential' }) }));
      vi.stubGlobal('PublicKeyCredential', { parseRequestOptionsFromJSON: (o: unknown) => o, parseCreationOptionsFromJSON: (o: unknown) => o });
      const deps = createRootDeps(config, { credentials: { get, create: vi.fn() } as unknown as CredentialsContainer, persona: 'dana' });
      expect(await deps.authenticator.get(simOptions)).toEqual({ id: 'platform-credential' });
      expect(get).toHaveBeenCalledOnce();
      expect(deps.personas).toBeUndefined();
    }
  });

  it('in development, the picked persona registers and signs in with the simulator; none picked is no passkey', async () => {
    const { createRootDeps } = await layoutFor('development');
    const deps = createRootDeps(config);
    await expect(deps.authenticator.get(simOptions)).rejects.toMatchObject({ code: 'NO_PASSKEY' }); // by code: each build's module graph is its own

    const sim = new AuthSimulator();
    deps.personas!.choose('noa');
    const reg: PasskeyRegistrationOptions = await sim.registrationOptions({ id: 'p1', name: 'Noa' });
    const credential = await sim.verifyRegistration(reg, (await deps.authenticator.create(reg)) as never);
    const challenge = await sim.authenticationOptions([credential]);
    expect(await sim.verifyAuthentication(challenge, (await deps.authenticator.get(challenge)) as never, credential)).toMatchObject({ verified: true });
  });

  it('in development, the bar on sign-in lists the seeded people and picks one', async () => {
    const { RootLayoutView, createRootDeps } = await layoutFor('development');
    const deps = createRootDeps(config, { persona: undefined });
    render(<RootLayoutView deps={deps} router={memoryRouter('/(auth)/sign-in')} segments={['(auth)', 'sign-in']} />);
    const dana = await screen.findByTestId('dev-persona-dana');
    expect(screen.getByTestId('dev-persona-noa')).toBeTruthy();
    expect(deps.personas!.current()).toBeUndefined();
    await act(async () => void fireEvent.click(dana));
    expect(deps.personas!.current()).toBe('dana');
  });
});

/** The secure-store half of the native bindings, for tests that care about the passkey half. */
function fakeNativeStore() {
  const items = new Map<string, string>();
  const secureStore: SecureKeyStore = { WHEN_UNLOCKED_THIS_DEVICE_ONLY: 6, getItem: (k) => items.get(k) ?? null, setItem: (k, v) => void items.set(k, v), deleteItemAsync: async (k) => void items.delete(k) };
  return { secureStore, device: nativeDevice, push: noPush };
}

describe('the native bindings choose the session store (T-1250, TST-AUTH-002)', () => {
  /** A fake of expo-secure-store's shape that keeps its items. */
  function fakeNative(initial: Record<string, string> = {}) {
    const items = new Map(Object.entries(initial));
    const secureStore: SecureKeyStore = {
      WHEN_UNLOCKED_THIS_DEVICE_ONLY: 6,
      getItem: (key) => items.get(key) ?? null,
      setItem: (key, value) => void items.set(key, value),
      deleteItemAsync: async (key) => void items.delete(key),
    };
    return { items, native: { secureStore, passkey: fakePasskey().passkey, device: nativeDevice, push: noPush } satisfies NativeBindings };
  }
  const tokens = { accessToken: 'ACCESS-SECRET-1', refreshToken: 'REFRESH-SECRET-1', accessExpiresAt: '2026-12-08T10:00:00.000Z' };

  it('with native bindings the session is the secure one and the install id lives in the secure store, surviving sign-out', async () => {
    const { createRootDeps } = await layoutFor('preview');
    const { items, native } = fakeNative();
    const deps = createRootDeps(config, { native });
    const id = deps.session.deviceId();
    expect(items.get('zuz.installId')).toBe(id);
    deps.session.signIn(tokens);
    expect(JSON.parse(items.get('zuz.session')!)).toEqual(tokens);
    deps.session.signOut();
    expect(deps.session.accessToken()).toBeUndefined();
    await new Promise((r) => setTimeout(r, 0));
    expect(items.has('zuz.session')).toBe(false);
    expect(createRootDeps(config, { native }).session.deviceId()).toBe(id);
  });

  it('with native bindings the browser storage is not used', async () => {
    const { createRootDeps } = await layoutFor('preview');
    const storage = new MemoryStorage();
    createRootDeps(config, { native: fakeNative().native, storage: storage as unknown as Storage });
    expect(storage.length).toBe(0);
  });

  it('with none (web, tests) the session is the in-memory one over localStorage exactly as before', async () => {
    const { createRootDeps } = await layoutFor('preview');
    const storage = new MemoryStorage();
    const deps = createRootDeps(config, { storage: storage as unknown as Storage });
    expect(storage.getItem('zuz.installId')).toBe(deps.session.deviceId());
    deps.session.signIn(tokens);
    expect(deps.session.accessToken()).toBe('ACCESS-SECRET-1');
    expect(storage.length).toBe(1); // the install id alone: no token is ever written to the browser's storage
    expect(createRootDeps(config, { storage: storage as unknown as Storage }).session.deviceId()).toBe(deps.session.deviceId());
  });

  it('with native bindings the device is the phone\'s own; web keeps the browser\'s unchanged (T-1254)', async () => {
    const { createRootDeps } = await layoutFor('preview');
    const { webDevice } = await import('../src/web-device.ts');
    const navigator = { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X)' };
    const phone = createRootDeps(config, { native: fakeNative().native, navigator });
    expect(phone.device).toBe(nativeDevice);
    expect(phone.device.info).toEqual({ platform: 'android', osVersion: '14', esimCapable: true, model: 'Pixel 8' });
    const web = createRootDeps(config, { navigator });
    expect(web.device.info).toEqual(webDevice(navigator).info);
    expect(web.device.info).toEqual({ platform: 'ios', osVersion: '17.4', esimCapable: true });
    expect('model' in web.device.info).toBe(false);
    expect(createRootDeps(config).device.info.platform).toBe('web');
  });

  it('the web and test build of the seam answers no native bindings', async () => {
    const { nativeBindings } = await import('../src/native-bindings.ts');
    expect(nativeBindings()).toBeUndefined();
  });
});

describe('the scanner sheet is the phone\'s alone (T-1922)', () => {
  const Sheet = () => <div data-testid="scan-sheet-host" />;
  const phone = () => ({ ...fakeNativeStore(), passkey: fakePasskey().passkey, scanSheet: Sheet }) satisfies NativeBindings;

  it('the web build has none: no sheet and no camera', async () => {
    const { createRootDeps } = await layoutFor('preview');
    const { nativeBindings } = await import('../src/native-bindings.ts');
    const native = nativeBindings();
    const web = createRootDeps(config, native ? { native } : {});
    expect(web.scanSheet).toBeUndefined();
    expect(web.device.camera).toBeUndefined();
  });

  it('a signed-in member has the sheet mounted; signed out it is not in the tree', async () => {
    const { createRootDeps, RootLayoutView } = await layoutFor('preview');
    const deps = withStoredAppearance(createRootDeps(config, { native: phone() }));
    expect(deps.scanSheet).toBe(Sheet);
    deps.session.signIn({ accessToken: 'at', refreshToken: 'rt', accessExpiresAt: '2099-01-01T00:00:00Z' });
    const view = render(<RootLayoutView deps={deps} router={memoryRouter()} segments={['pay']} />);
    await act(async () => {});
    expect(screen.getByTestId('scan-sheet-host')).toBeTruthy();
    await act(async () => void deps.session.signOut());
    view.rerender(<RootLayoutView deps={deps} router={memoryRouter()} segments={['pay']} />);
    expect(screen.queryByTestId('scan-sheet-host')).toBeNull();
  });
});

describe('the sign-in browser is the phone\'s alone (T-1919, TST-AUTH-004)', () => {
  const browserSignIn = { run: async () => ({ status: 'cancelled' as const }), end: () => undefined };

  /** What a screen under the layout is given. */
  async function given(native: NativeBindings | undefined) {
    const { createRootDeps, RootLayoutView } = await layoutFor('preview');
    const { useBrowserSignIn } = await import('../src/browser-sign-in.ts');
    const seen: unknown[] = [];
    const Probe = () => (seen.push(useBrowserSignIn()), null);
    const deps = createRootDeps(config, native ? { native } : {});
    render(<RootLayoutView deps={deps} router={memoryRouter()} segments={['(auth)', 'sign-in']}><Probe /></RootLayoutView>);
    await act(async () => {});
    return { deps, seen: seen.at(-1) };
  }

  it('the web build has no browser binding', async () => {
    const { nativeBindings } = await import('../src/native-bindings.ts');
    const { deps, seen } = await given(nativeBindings());
    expect('browserSignIn' in deps).toBe(false);
    expect(seen).toBeUndefined();
  });

  it('a phone gives its own to the screens', async () => {
    const { seen } = await given({ ...fakeNativeStore(), passkey: fakePasskey().passkey, browserSignIn });
    expect(seen).toBe(browserSignIn);
  });
});

describe('the layout provides the seen store (T-1758)', () => {
  async function provided(platform: Parameters<Awaited<ReturnType<typeof layoutFor>>['createRootDeps']>[1]) {
    const { RootLayoutView, createRootDeps } = await layoutFor('preview');
    const { useSeenStore } = await import('../src/seen-store.ts');
    let seen: ReturnType<typeof useSeenStore>;
    function Probe() {
      seen = useSeenStore();
      return null;
    }
    render(
      <RootLayoutView deps={createRootDeps(config, platform)} router={memoryRouter('/')} segments={[]}>
        <Probe />
      </RootLayoutView>,
    );
    return seen;
  }

  it('on a phone it is the native secure store', async () => {
    const native = { ...fakeNativeStore(), passkey: fakePasskey().passkey };
    const storage = new MemoryStorage();
    const store = await provided({ native, storage: storage as unknown as Storage });
    store!.setItem('intent.seen.m1', '1');
    expect(native.secureStore.getItem('intent.seen.m1')).toBe('1');
    expect(storage.getItem('intent.seen.m1')).toBeNull();
  });

  it('on the web it is localStorage', async () => {
    const storage = new MemoryStorage();
    expect(await provided({ storage: storage as unknown as Storage })).toBe(storage);
  });
});

describe('the record of an unanswered per-diem send outlives the session (T-1900, TST-PAY-005)', () => {
  const MEMBER = '01890000-0000-7000-8000-00000000000a';
  const OTHER = '01890000-0000-7000-8000-00000000000b';
  const KEY = '01890000-0000-7000-8000-0000000000k1';
  const tokens = { accessToken: 'at', refreshToken: 'rt', accessExpiresAt: '2099-01-01T00:00:00Z' };

  async function mount(platform: Parameters<Awaited<ReturnType<typeof layoutFor>>['createRootDeps']>[1], signedIn = true) {
    const { RootLayoutView, createRootDeps } = await layoutFor('preview');
    const { useOpenSends } = await import('../src/open-send.ts');
    const deps = withStoredAppearance(createRootDeps(config, platform));
    let sends!: ReturnType<typeof useOpenSends>;
    function Probe() {
      sends = useOpenSends();
      return null;
    }
    if (signedIn) deps.session.signIn(tokens);
    const view = () => (
      <RootLayoutView deps={deps} router={memoryRouter('/')} segments={['pay']}>
        <Probe />
      </RootLayoutView>
    );
    const { rerender, unmount } = render(view());
    await act(async () => {});
    return { deps, sends: () => sends, rerender: () => rerender(view()), unmount };
  }

  const phone = () => {
    const native = { ...fakeNativeStore(), passkey: fakePasskey().passkey };
    return { platform: { native }, items: (k: string) => native.secureStore.getItem(k) };
  };
  const web = () => {
    const storage = new MemoryStorage();
    return { platform: { storage: storage as unknown as Storage }, items: (k: string) => storage.getItem(k) };
  };

  it.each([
    ['a phone', phone],
    ['the web', web],
  ])('on %s it survives a restart, a sign-out and the same member signing in again; another member is not held', async (_name, make) => {
    const d = make();
    const first = await mount(d.platform);
    expect(first.sends().remember(MEMBER, KEY)).toBe(true);
    expect(d.items(`zuz.openSend.${MEMBER}`)).toBe(KEY);
    first.unmount();

    const next = await mount(d.platform);
    expect(next.sends().open(MEMBER)).toEqual({ state: 'open', key: KEY });
    await act(async () => void next.deps.session.signOut());
    next.rerender();
    await act(async () => {});
    expect(d.items(`zuz.openSend.${MEMBER}`)).toBe(KEY);
    await act(async () => void next.deps.session.signIn(tokens));
    next.rerender();
    expect(next.sends().open(MEMBER)).toEqual({ state: 'open', key: KEY });
    expect(next.sends().open(OTHER)).toEqual({ state: 'absent' });
  });

  it('the built app renews an expiring token before it closes a key, and sends the renewed one', async () => {
    const { createRootDeps } = await layoutFor('preview');
    const jwt = (n: number) => `h.${btoa(JSON.stringify({ sub: MEMBER, n }))}.s`;
    const sent: [string, string | null][] = [];
    const fetch = (async (url: URL, init?: RequestInit) => {
      const path = new URL(url).pathname;
      sent.push([path, new Headers(init?.headers).get('authorization')]);
      const body = path.endsWith('/refresh') ? { accessToken: jwt(2), refreshToken: 'rt2', accessExpiresAt: '2099-01-01T00:00:00Z' } : { closed: true };
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof globalThis.fetch;
    const deps = createRootDeps(config, { native: { ...fakeNativeStore(), passkey: fakePasskey().passkey }, fetch });
    deps.session.signIn({ ...tokens, accessToken: jwt(1), accessExpiresAt: '2020-01-01T00:00:00Z' });
    expect(await deps.api.perDiem.closeSendKey(KEY, MEMBER)).toEqual({ closed: true });
    expect(sent).toEqual([
      ['/auth/token/refresh', 'Bearer rt'],
      ['/per-diem-sends/close', `Bearer ${jwt(2)}`],
    ]);
  });

  describe('the built app and a per-diem send (T-1738)', () => {
    const jwt = (n: number) => `h.${btoa(JSON.stringify({ sub: MEMBER, n }))}.s`;
    const INPUT = { toPartyId: OTHER, amount: { minor: '2500', currency: 'USD' as const } };
    const sent: { path: string; auth: string | null; stepUp: string | null; body: Record<string, unknown> }[] = [];
    let silent: AbortSignal | undefined;
    /** `hang`: the step-up request with this many earlier ones never answers, until it is aborted. */
    async function built(hang?: number) {
      const { createRootDeps } = await layoutFor('preview');
      sent.length = 0;
      silent = undefined;
      let stepUps = 0;
      const fetch = (async (url: URL, init?: RequestInit) => {
        const path = new URL(url).pathname;
        const headers = new Headers(init?.headers);
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        sent.push({ path, auth: headers.get('authorization'), stepUp: headers.get('x-step-up'), body });
        if (path === '/auth/step-up' && stepUps++ === hang) {
          silent = init!.signal!;
          return new Promise<Response>((_, reject) => silent!.addEventListener('abort', () => reject(new Error('aborted'))));
        }
        const reply =
          path === '/auth/step-up'
            ? body['response'] ? { stepUpToken: 'su_1' } : { options: stagingChallenge }
            : path.endsWith('/refresh') ? { accessToken: jwt(2), refreshToken: 'rt2', accessExpiresAt: '2099-01-01T00:00:00Z' } : { id: 's1', state: 'pending' };
        return new Response(JSON.stringify(reply), { status: 200, headers: { 'content-type': 'application/json' } });
      }) as typeof globalThis.fetch;
      const deps = createRootDeps(config, { native: { ...fakeNativeStore(), passkey: fakePasskey().passkey }, fetch });
      deps.session.signIn({ ...tokens, accessToken: jwt(1) });
      return deps;
    }
    const stagingChallenge = { challenge: 'c1', rpId: 'staging.zuzime.com' };

    it('takes the passkey step-up and sends the send with its token', async () => {
      const deps = await built();
      expect(await deps.api.perDiem.send('e1', INPUT, KEY, MEMBER)).toEqual({ id: 's1', state: 'pending' });
      expect(sent.map((s) => [s.path, s.stepUp])).toEqual([
        ['/auth/step-up', null],
        ['/auth/step-up', null],
        ['/per-diem/e1/sends', 'su_1'],
      ]);
      expect(sent[2]!.auth).toBe(`Bearer ${jwt(1)}`);
    });

    it.each([0, 1])('a step-up request (%i) that never answers is cut off, and nothing is sent', async (which) => {
      const deps = await built(which);
      const { SendNotStarted, SEND_CALL_TIMEOUT_MS } = await import('../src/api.ts');
      vi.useFakeTimers();
      try {
        let outcome: unknown = 'waiting';
        void deps.api.perDiem.send('e1', INPUT, KEY, MEMBER).then(() => (outcome = 'sent'), (e: unknown) => (outcome = e));
        await vi.advanceTimersByTimeAsync(SEND_CALL_TIMEOUT_MS);
        expect(outcome).toBeInstanceOf(SendNotStarted);
        expect(silent?.aborted).toBe(true);
        expect(sent.every((s) => s.path === '/auth/step-up')).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('the built app and the per-diem lock (T-1937)', () => {
    const jwt = `h.${btoa(JSON.stringify({ sub: MEMBER }))}.s`;
    const INPUT = { enrolmentId: 'e1', body: { toPartyId: OTHER, amount: { minor: '2500', currency: 'USD' as const } } };
    const dropped = (async (url: URL) => {
      if (new URL(url).pathname.endsWith('/auth/step-up')) return new Response('{}', { status: 200 });
      throw new TypeError('lost');
    }) as typeof globalThis.fetch;
    const webLocks = (names: string[]) => ({ request: <T,>(name: string, _: object, run: (lock: unknown) => Promise<T>) => (names.push(name), run({})) });

    it('on web takes the browser locks it is given, and without them starts no per-diem send', async () => {
      const { createRootDeps } = await layoutFor('preview');
      const names: string[] = [];
      const storage = new MemoryStorage();
      const without = createRootDeps(config, { storage: storage as unknown as Storage, fetch: dropped });
      without.session.signIn({ ...tokens, accessToken: jwt });
      expect(await without.perDiemSends.send(INPUT)).toEqual({ kind: 'no_locks' });
      storage.setItem(`zuz.openSend.${MEMBER}`, KEY);
      const withLocks = createRootDeps(config, { storage: storage as unknown as Storage, fetch: dropped, locks: webLocks(names) });
      withLocks.session.signIn({ ...tokens, accessToken: jwt });
      expect(await withLocks.perDiemSends.checkAndStop()).toEqual({ kind: 'no_answer' });
      expect(names).toEqual([`zuz.perDiemSend.${MEMBER}`]);
    });

    it('one service for the run, over the phone\'s record, which needs no locks and is provided by context', async () => {
      const { createRootDeps, RootLayoutView } = await layoutFor('preview');
      const { usePerDiemSends } = await import('../src/per-diem-send.ts');
      const native = { ...fakeNativeStore(), passkey: fakePasskey().passkey };
      const deps = createRootDeps(config, { native, fetch: dropped });
      deps.session.signIn({ ...tokens, accessToken: jwt });
      deps.openSends.remember(MEMBER, KEY);
      let given: unknown;
      function Probe() {
        given = usePerDiemSends();
        return null;
      }
      render(<RootLayoutView deps={withStoredAppearance(deps)} router={memoryRouter('/')} segments={['(tabs)', 'home']}><Probe /></RootLayoutView>);
      expect(given).toBe(deps.perDiemSends);
      // Read as soon as a member is signed in.
      expect(deps.perDiemSends.store.get()).toEqual({ state: 'locked', retry: false });
      expect(await deps.perDiemSends.checkAndStop()).toEqual({ kind: 'no_answer' });
    });

    it('drops the typed intent on sign-out and keeps the key', async () => {
      const { createRootDeps, RootLayoutView } = await layoutFor('preview');
      const deps = createRootDeps(config, { storage: new MemoryStorage() as unknown as Storage, locks: webLocks([]) });
      const drop = vi.spyOn(deps.perDiemSends, 'dropIntents');
      deps.session.signIn({ ...tokens, accessToken: jwt });
      const view = (segments: string[]) => <RootLayoutView deps={withStoredAppearance(deps)} router={memoryRouter('/')} segments={segments} />;
      const { rerender } = render(view(['(tabs)', 'home']));
      expect(drop).not.toHaveBeenCalled();
      deps.session.signOut();
      rerender(view(['(auth)', 'sign-in']));
      expect(drop).toHaveBeenCalledTimes(1);
      expect(deps.perDiemSends.store.get()).toEqual({ state: 'signed_out' });
    });
  });

  it('it survives a session that ended by itself', async () => {
    const native = { ...fakeNativeStore(), passkey: fakePasskey().passkey };
    native.secureStore.setItem('zuz.session', JSON.stringify({ ...tokens, accessExpiresAt: '2020-01-01T00:00:00Z' }));
    native.secureStore.setItem(`zuz.openSend.${MEMBER}`, KEY);
    const refused = (async () => new Response(JSON.stringify({ type: 'about:blank', title: 'UNAUTHENTICATED', status: 401, code: 'UNAUTHENTICATED' }), { status: 401 })) as typeof globalThis.fetch;
    const m = await mount({ native, fetch: refused }, false);
    await act(async () => void (await m.deps.restore));
    await act(async () => void (await new Promise((r) => setTimeout(r, 0))));
    m.rerender();
    expect(native.secureStore.getItem('zuz.session')).toBeNull();
    expect(native.secureStore.getItem(`zuz.openSend.${MEMBER}`)).toBe(KEY);
    await act(async () => void m.deps.session.signIn(tokens));
    m.rerender();
    expect(m.sends().open(MEMBER)).toEqual({ state: 'open', key: KEY });
  });
});

describe('launch restores the stored session (T-1251, TST-AUTH-007)', () => {
  const START = Date.parse('2026-12-08T09:00:00.000Z');
  const now = () => new Date(START);
  const pair = (expiresInMs: number) => ({ accessToken: 'ACCESS-SECRET-1', refreshToken: 'REFRESH-SECRET-1', accessExpiresAt: new Date(START + expiresInMs).toISOString() });
  const fresh = { accessToken: 'ACCESS-SECRET-2', refreshToken: 'REFRESH-SECRET-2', accessExpiresAt: new Date(START + 600_000).toISOString() };

  function phone(initial: Record<string, string>) {
    const items = new Map(Object.entries(initial));
    const secureStore: SecureKeyStore = {
      WHEN_UNLOCKED_THIS_DEVICE_ONLY: 6,
      getItem: (key) => items.get(key) ?? null,
      setItem: (key, value) => void items.set(key, value),
      deleteItemAsync: async (key) => void items.delete(key),
    };
    const calls: { path: string; authorization: string | null; body: unknown }[] = [];
    const reply = { status: 200, body: fresh as unknown };
    const fetch = (async (url: URL, init?: RequestInit) => {
      calls.push({ path: new URL(url).pathname, authorization: new Headers(init?.headers).get('authorization'), body: init?.body ? (JSON.parse(String(init.body)) as unknown) : undefined });
      return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { 'content-type': 'application/json' } });
    }) as typeof globalThis.fetch;
    return { items, calls, reply, platform: { native: { secureStore, passkey: fakePasskey().passkey, device: nativeDevice, push: noPush } satisfies NativeBindings, fetch, now } };
  }
  const api = { apiUrl: 'http://localhost:3000/v1', appEnv: 'preview' as const };

  it('a stored pair that is still valid signs in with no network call', async () => {
    const { createRootDeps } = await layoutFor('preview');
    const p = phone({ 'zuz.session': JSON.stringify(pair(600_000)) });
    const deps = createRootDeps(api, p.platform);
    await deps.restore;
    expect(deps.session.accessToken()).toBe('ACCESS-SECRET-1');
    expect(p.calls).toEqual([]);
  });

  it('an expired one makes one refreshToken call with the install id, and the new pair replaces the stored one', async () => {
    const { createRootDeps } = await layoutFor('preview');
    const p = phone({ 'zuz.installId': 'install-7', 'zuz.session': JSON.stringify(pair(-1000)) });
    const deps = createRootDeps(api, p.platform);
    await deps.restore;
    expect(p.calls).toEqual([{ path: '/v1/auth/token/refresh', authorization: 'Bearer REFRESH-SECRET-1', body: { deviceId: 'install-7' } }]);
    expect(deps.session.accessToken()).toBe('ACCESS-SECRET-2');
    expect(JSON.parse(p.items.get('zuz.session')!)).toEqual(fresh);
  });

  it('a refused refresh signs the member out, clears the store and keeps the install id, and the layout is told', async () => {
    const { createRootDeps } = await layoutFor('preview');
    const p = phone({ 'zuz.installId': 'install-7', 'zuz.session': JSON.stringify(pair(-1000)) });
    p.reply.status = 401;
    p.reply.body = { type: 'about:blank', title: 'UNAUTHENTICATED', status: 401, code: 'UNAUTHENTICATED' };
    const deps = createRootDeps(api, p.platform);
    const told = vi.fn();
    deps.watchSignOut?.(told);
    await deps.restore;
    await new Promise((r) => setTimeout(r, 0));
    expect(deps.session.accessToken()).toBeUndefined();
    expect(p.items.has('zuz.session')).toBe(false);
    expect(p.items.get('zuz.installId')).toBe('install-7');
    expect(told).toHaveBeenCalledTimes(1);
  });

  it('web (no native bindings) keeps memorySession: nothing to restore, no refresh', async () => {
    const { createRootDeps } = await layoutFor('preview');
    const calls: unknown[] = [];
    const deps = createRootDeps(api, { fetch: (async (...a: unknown[]) => (calls.push(a), new Response('{}'))) as typeof globalThis.fetch, now });
    expect(deps.restore).toBeUndefined();
    expect(deps.session.stored()).toBeUndefined();
    deps.session.signIn(pair(-1000));
    expect(deps.session.accessToken()).toBe('ACCESS-SECRET-1');
    expect(calls).toEqual([]);
  });

  it('while the launch restores, the member is not sent to sign-in; once it is done, they are sent home', async () => {
    const { RootLayoutView, createRootDeps } = await layoutFor('preview');
    const p = phone({ 'zuz.session': JSON.stringify(pair(600_000)) });
    const deps = withStoredAppearance(createRootDeps(api, p.platform));
    const router = memoryRouter('/');
    const { rerender } = render(<RootLayoutView deps={deps} router={router} segments={[]} restoring />);
    expect(router.history).toEqual(['/']);
    expect(screen.getByTestId('appearance-held')).toBeTruthy();
    await act(async () => void (await deps.restore));
    rerender(<RootLayoutView deps={deps} router={router} segments={[]} />);
    expect(router.current()).toBe('/(tabs)/home');
  });

  it('with nothing to restore the member goes to sign-in as before', async () => {
    const { RootLayoutView, createRootDeps } = await layoutFor('preview');
    const deps = createRootDeps(api, phone({}).platform);
    const router = memoryRouter('/');
    const { rerender } = render(<RootLayoutView deps={deps} router={router} segments={[]} restoring />);
    expect(router.history).toEqual(['/']);
    await act(async () => void (await deps.restore));
    rerender(<RootLayoutView deps={deps} router={router} segments={[]} />);
    expect(router.current()).toBe('/(auth)/sign-in');
  });
});

describe('the real RootLayout waits for the restore (T-1251)', () => {
  const START = Date.parse('2026-12-08T09:00:00.000Z');
  function mount(session: object, fetch: typeof globalThis.fetch) {
    const items = new Map(Object.entries({ 'zuz.installId': 'install-7', ...session } as Record<string, string>));
    nav.native = {
      secureStore: { WHEN_UNLOCKED_THIS_DEVICE_ONLY: 6, getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => void items.set(k, v), deleteItemAsync: async (k: string) => void items.delete(k) },
      passkey: fakePasskey().passkey,
      device: nativeDevice,
      push: noPush,
    };
    nav.router = { replace: vi.fn(), push: vi.fn(), back: vi.fn() };
    vi.stubEnv('EXPO_PUBLIC_API_URL', 'https://api.staging.zuzime.com/v1');
    vi.stubEnv('EXPO_PUBLIC_SUPPORT_EMAIL', 'support@zuzime.com');
    vi.stubGlobal('fetch', fetch);
    return nav.router as { replace: ReturnType<typeof vi.fn> };
  }
  const expired = { 'zuz.session': JSON.stringify({ accessToken: 'ACCESS-SECRET-1', refreshToken: 'REFRESH-SECRET-1', accessExpiresAt: new Date(START - 1000).toISOString() }) };
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(START);
  });
  afterEach(() => {
    vi.useRealTimers();
    nav.native = undefined;
    nav.router = {};
    nav.rejectRestore = false;
    nav.useApi = undefined;
  });

  it('starts covered with no redirect, and uncovers and routes once the restore settles', async () => {
    const { default: RootLayout } = await layoutFor('preview');
    let answer: (r: Response) => void = () => undefined;
    const asked: string[] = [];
    const router = mount(expired, ((url: URL | string) => {
      asked.push(new URL(String(url)).pathname);
      return new Promise<Response>((r) => (answer = r));
    }) as unknown as typeof globalThis.fetch);
    render(<RootLayout />);
    expect(screen.getByTestId('appearance-held')).toBeTruthy();
    expect(router.replace).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(asked).toEqual(['/v1/auth/token/refresh']));
    expect(router.replace).not.toHaveBeenCalled();
    await act(async () => {
      answer(new Response(JSON.stringify({ accessToken: 'ACCESS-SECRET-2', refreshToken: 'REFRESH-SECRET-2', accessExpiresAt: new Date(START + 600_000).toISOString() }), { status: 200, headers: { 'content-type': 'application/json' } }));
    });
    expect(router.replace).toHaveBeenCalledWith('/(tabs)/home');
  });

  it('a restore that rejects still drops the cover', async () => {
    const { default: RootLayout } = await layoutFor('preview');
    const router = mount({}, (async () => new Response('{}')) as typeof globalThis.fetch);
    nav.rejectRestore = true;
    render(<RootLayout />);
    await act(async () => undefined);
    expect(router.replace).toHaveBeenCalledWith('/(auth)/sign-in');
  });

  it('a refresh refused mid-session re-renders the layout so the member is sent to sign-in', async () => {
    const { default: RootLayout } = await layoutFor('preview');
    nav.useApi = (await import('../src/api.ts')).useApi;
    const valid = { 'zuz.session': JSON.stringify({ accessToken: 'ACCESS-SECRET-1', refreshToken: 'REFRESH-SECRET-1', accessExpiresAt: new Date(Date.now() + 120_000).toISOString() }) };
    const refused = new Response(JSON.stringify({ type: 'about:blank', title: 'x', status: 401, code: 'UNAUTHENTICATED' }), { status: 401, headers: { 'content-type': 'application/problem+json' } });
    const router = mount(valid, (async () => refused.clone()) as typeof globalThis.fetch);
    render(<RootLayout />);
    await act(async () => undefined);
    expect(router.replace).toHaveBeenCalledWith('/(tabs)/home');
    router.replace.mockClear();
    vi.setSystemTime(Date.now() + 90_000); // inside the 60 s skew of expiry
    await act(async () => void (await nav.api!.preferences.get().catch(() => undefined)));
    expect(router.replace).toHaveBeenCalledWith('/(auth)/sign-in');
  });
});

describe('the phone signs with the platform passkeys bound to the build (T-1252, TST-AUTH-001, TST-AUTH-002, TST-AUTH-006)', () => {
  const stagingOptions = { challenge: 'c1', rpId: 'staging.zuzime.com', userVerification: 'required', allowCredentials: [] };

  it('with native bindings and any build but development, the native authenticator runs, bound to that build\'s relying party', async () => {
    for (const [appEnv, rpId] of [['staging', 'staging.zuzime.com'], ['preview', 'app.zuzime.com'], ['prod', 'zuzime.com']] as const) {
      const { createRootDeps } = await layoutFor(appEnv);
      const { passkey, calls, credential } = fakePasskey();
      const get = vi.fn();
      vi.stubGlobal('PublicKeyCredential', { parseRequestOptionsFromJSON: (o: unknown) => o });
      const deps = createRootDeps({ ...config, appEnv }, { native: { ...fakeNativeStore(), passkey }, credentials: { get, create: vi.fn() } as unknown as CredentialsContainer, persona: 'dana' });
      expect(await deps.authenticator.get({ ...stagingOptions, rpId })).toEqual(credential);
      await expect(deps.authenticator.get({ ...stagingOptions, rpId: rpId === 'zuzime.com' ? 'staging.zuzime.com' : 'zuzime.com' })).rejects.toMatchObject({ code: 'NO_PASSKEY' });
      expect(calls.map((c) => c.method)).toEqual(['get']);
      expect(get).not.toHaveBeenCalled();
      expect(deps.personas).toBeUndefined();
    }
  });

  it('on web (no native bindings) it is the browser\'s WebAuthn as before', async () => {
    const { createRootDeps } = await layoutFor('prod');
    const get = vi.fn(async () => ({ toJSON: () => ({ id: 'browser' }) }));
    vi.stubGlobal('PublicKeyCredential', { parseRequestOptionsFromJSON: (o: unknown) => o });
    const deps = createRootDeps({ ...config, appEnv: 'prod' }, { credentials: { get, create: vi.fn() } as unknown as CredentialsContainer });
    expect(await deps.authenticator.get({ ...stagingOptions, rpId: 'zuzime.com' })).toEqual({ id: 'browser' });
  });

  it('development keeps the seeded personas even with native bindings', async () => {
    const { createRootDeps } = await layoutFor('development');
    const { passkey, calls } = fakePasskey();
    const deps = createRootDeps(config, { native: { ...fakeNativeStore(), passkey } });
    expect(deps.personas).toBeDefined();
    await expect(deps.authenticator.get(stagingOptions)).rejects.toMatchObject({ code: 'NO_PASSKEY' });
    expect(calls).toEqual([]);
  });

  it('the step-up signs with the native authenticator', async () => {
    const { createRootDeps } = await layoutFor('staging');
    const { passkey, calls, credential } = fakePasskey();
    const bodies: unknown[] = [];
    const fetch = (async (url: URL, init?: RequestInit) => {
      const path = new URL(url).pathname;
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
      bodies.push(body);
      const reply = path === '/v1/auth/step-up' ? (body?.['response'] ? { stepUpToken: 'su_1', expiresAt: '2026-11-01T09:05:00Z' } : { options: stagingOptions }) : { id: 'l1', amount: { minor: '5000', currency: 'USD' }, state: 'settled' };
      return new Response(JSON.stringify(reply), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof globalThis.fetch;
    const deps = createRootDeps({ apiUrl: 'http://localhost:3000/v1', appEnv: 'staging' }, { fetch, native: { ...fakeNativeStore(), passkey } });
    await deps.api.fund.createLoad({ memberPartyId: 'p1', amount: { minor: '5000', currency: 'USD' }, method: 'card', purseCurrency: 'USD' }, 'attempt-1');
    expect(calls).toEqual([{ method: 'get', arg: stagingOptions }]);
    expect(bodies).toContainEqual({ response: credential });
  });
});

describe('money calls carry a fresh passkey step-up (T-0524)', () => {
  it('asks /auth/step-up for a challenge, signs it with this build\'s authenticator, and sends the token with the load', async () => {
    const { createRootDeps } = await layoutFor('preview');
    const calls: { path: string; body: unknown; stepUp: string | null }[] = [];
    const fetch = (async (url: URL, init?: RequestInit) => {
      const path = new URL(url).pathname;
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
      calls.push({ path, body, stepUp: new Headers(init?.headers).get('x-step-up') });
      const reply = path === '/v1/auth/step-up' ? (body?.['response'] ? { stepUpToken: 'su_1', expiresAt: '2026-11-01T09:05:00Z' } : { options: { challenge: 'c1' } }) : { id: 'l1', amount: { minor: '5000', currency: 'USD' }, state: 'settled' };
      return new Response(JSON.stringify(reply), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof globalThis.fetch;
    const get = vi.fn(async () => ({ toJSON: () => ({ signed: 'c1' }) }));
    vi.stubGlobal('PublicKeyCredential', { parseRequestOptionsFromJSON: (o: unknown) => o, parseCreationOptionsFromJSON: (o: unknown) => o });
    const deps = createRootDeps({ apiUrl: 'http://localhost:3000/v1', appEnv: 'preview' }, { fetch, credentials: { get, create: vi.fn() } as unknown as CredentialsContainer });
    await deps.api.fund.createLoad({ memberPartyId: 'p1', amount: { minor: '5000', currency: 'USD' }, method: 'card', purseCurrency: 'USD' }, 'attempt-1');
    expect(calls.map((c) => c.path)).toEqual(['/v1/auth/step-up', '/v1/auth/step-up', '/v1/loads']);
    expect(calls[1]!.body).toEqual({ response: { signed: 'c1' } });
    expect(calls[2]!.stepUp).toBe('su_1');
    expect(get).toHaveBeenCalledOnce();
  });
});

describe('the built app adds a passkey (T-1747, REQ-AUTH-006)', () => {
  const MEMBER = '01890000-0000-7000-8000-00000000000a';
  const accessToken = `h.${btoa(JSON.stringify({ sub: MEMBER }))}.s`;

  it('one attempt asks for one step-up, and both requests carry it with the access token; a second asks again; sign-up and recovery send none', async () => {
    const { createRootDeps } = await layoutFor('preview');
    const sent: { path: string; auth: string | null; stepUp: string | null }[] = [];
    let taps = 0;
    const fetch = (async (url: URL, init?: RequestInit) => {
      const path = new URL(url).pathname;
      const headers = new Headers(init?.headers);
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      sent.push({ path, auth: headers.get('authorization'), stepUp: headers.get('x-step-up') });
      const stepUp = path === '/v1/auth/step-up';
      const reply = body['response'] ? (stepUp ? { stepUpToken: `su_${++taps}` } : { credentialId: 'x' }) : { options: { challenge: 'c1' } };
      return new Response(JSON.stringify(reply), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof globalThis.fetch;
    const get = vi.fn(async () => ({ toJSON: () => ({ signed: 'c1' }) }));
    vi.stubGlobal('PublicKeyCredential', { parseRequestOptionsFromJSON: (o: unknown) => o });
    const deps = createRootDeps({ apiUrl: 'http://localhost:3000/v1', appEnv: 'preview' }, { fetch, credentials: { get, create: vi.fn() } as unknown as CredentialsContainer });
    deps.session.signIn({ accessToken, refreshToken: 'r', accessExpiresAt: '2099-01-01T00:00:00Z' });
    const auth = `Bearer ${accessToken}`;
    for (const stepUp of ['su_1', 'su_2']) {
      sent.length = 0;
      const { store } = await deps.api.passkeysAndDevices.startPasskey(MEMBER);
      await store({ id: 'r' });
      expect(sent).toEqual([
        ...[0, 1].map(() => ({ path: '/v1/auth/step-up', auth, stepUp: null })),
        ...[0, 1].map(() => ({ path: '/v1/auth/passkeys/register', auth, stepUp })),
      ]);
    }
    expect(get).toHaveBeenCalledTimes(2);
    deps.session.signOut();
    deps.session.setOtpSession('otps_1');
    sent.length = 0;
    for (const purpose of ['register', 'recovery'] as const) await deps.api.auth.registerPasskey({ purpose });
    expect(sent).toEqual([0, 1].map(() => ({ path: '/v1/auth/passkeys/register', auth: 'Bearer otps_1', stepUp: null })));
  });

  it('a platform says whether it can make a passkey: the phone from its module, the browser from what it has', async () => {
    const { chooseAuthenticator } = await layoutFor('preview');
    const phone = (supported: boolean) => ({ ...fakeNativeStore(), passkey: { ...fakePasskey().passkey, isSupported: () => supported } }) as Parameters<typeof chooseAuthenticator>[2];
    expect([true, false].map((on) => chooseAuthenticator(() => undefined, undefined, phone(on), 'preview').supported?.())).toEqual([true, false]);
    const credentials = { get: vi.fn(), create: vi.fn() } as unknown as CredentialsContainer;
    expect(chooseAuthenticator(() => undefined, credentials).supported?.()).toBe(false);
    vi.stubGlobal('PublicKeyCredential', {});
    expect(chooseAuthenticator(() => undefined, credentials).supported?.()).toBe(true);
  });

  it('a browser that already has this passkey says so when one is being made, and only then', async () => {
    const { chooseAuthenticator } = await layoutFor('preview');
    vi.stubGlobal('PublicKeyCredential', { parseCreationOptionsFromJSON: (o: unknown) => o, parseRequestOptionsFromJSON: (o: unknown) => o });
    const refuse = () => Promise.reject(new DOMException('', 'InvalidStateError'));
    const browser = chooseAuthenticator(() => undefined, { create: refuse, get: refuse } as unknown as CredentialsContainer);
    await expect(browser.create({})).rejects.toMatchObject({ code: 'PASSKEY_EXISTS' });
    await expect(browser.get({})).rejects.toMatchObject({ name: 'InvalidStateError' });
  });
});

describe('build config', () => {
  it('refuses plain http unless the host is localhost, and names the key, never the value', async () => {
    const { parseMobileConfig } = await import('../src/config.ts');
    expect(parseMobileConfig({ EXPO_PUBLIC_API_URL: 'http://localhost:3000/', EXPO_PUBLIC_APP_ENV: 'development' })).toEqual({ apiUrl: 'http://localhost:3000', appEnv: 'development' });
    expect(parseMobileConfig({ EXPO_PUBLIC_API_URL: 'https://api.zuzime.com', EXPO_PUBLIC_APP_ENV: 'prod', EXPO_PUBLIC_SUPPORT_EMAIL: 'support@zuzime.com' }).apiUrl).toBe('https://api.zuzime.com');
    expect(() => parseMobileConfig({ EXPO_PUBLIC_API_URL: 'http://api.secret-host.example', EXPO_PUBLIC_APP_ENV: 'prod' })).toThrow(/EXPO_PUBLIC_API_URL: must be https/);
    expect(() => parseMobileConfig({ EXPO_PUBLIC_API_URL: 'http://api.secret-host.example', EXPO_PUBLIC_APP_ENV: 'prod' })).not.toThrow(/secret-host/);
    expect(() => parseMobileConfig({ EXPO_PUBLIC_APP_ENV: 'nope' })).toThrow(/Missing configuration: EXPO_PUBLIC_API_URL[\s\S]*EXPO_PUBLIC_APP_ENV: must be one of/);
  });

  it('keeps one install id across launches, and still has one when storage throws', async () => {
    const { installId } = await import('../src/session.ts');
    const kept = new Map<string, string>();
    const store = { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v) };
    let n = 0;
    const id = installId(store, () => `id-${++n}`);
    expect(installId(store, () => `id-${++n}`)).toBe(id);
    const broken = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } };
    expect(installId(broken, () => 'fresh')).toBe('fresh');
    expect(memorySession(id).deviceId()).toBe(id);
  });
});

describe('the tab bar (T-0673)', () => {
  const signedIn = (deps: { session: { signIn(t: { accessToken: string; refreshToken: string; accessExpiresAt: string }): void } }) => deps.session.signIn({ accessToken: 'at', refreshToken: 'rt', accessExpiresAt: '2026-11-01T09:10:00Z' });

  it('five tabs in order over the existing routes; the active one follows the route', async () => {
    const { TABS, activeTab } = await import('../src/navigation.ts');
    expect(TABS.map((t) => [t.key, t.href])).toEqual([
      ['home', '/(tabs)/home'],
      ['card', '/card'],
      ['club', '/club'],
      ['pay', '/pay'],
      ['help', '/help'],
    ]);
    expect([activeTab(['(tabs)', 'home']), activeTab(['card', 'lost']), activeTab(['club', 'esim']), activeTab(['pay', 'recipient']), activeTab(['help'])]).toEqual(['home', 'card', 'club', 'pay', 'help']);
    expect([activeTab(['fund', 'add-money']), activeTab(['(auth)', 'sign-in']), activeTab([]), activeTab(['wallet', 'transaction'])]).toEqual([undefined, undefined, undefined, undefined]);
  });

  it('shows for a signed-in member on a tab screen, never signed out or on a screen outside the tabs', async () => {
    const { RootLayoutView, createRootDeps } = await layoutFor('preview');
    const deps = withTabReads(withStoredAppearance(createRootDeps(config)), { card: 'ok', p2p: 'ok', features: { 'esim.airalo': true } }).deps;
    const { rerender } = render(<RootLayoutView deps={deps} router={memoryRouter('/pay')} segments={['pay']} />);
    expect(screen.queryByTestId('tab-bar')).toBeNull();
    signedIn(deps);
    rerender(<RootLayoutView deps={deps} router={memoryRouter('/pay')} segments={['pay']} />);
    await act(async () => undefined);
    expect(screen.getByTestId('tab-bar')).toBeTruthy();
    expect(screen.getAllByRole('tab').map((e) => [e.textContent, e.getAttribute('aria-selected')])).toEqual([
      ['Home', 'false'],
      ['Card', 'false'],
      ['Club', 'false'],
      ['Pay', 'true'],
      ['Help', 'false'],
    ]);
    rerender(<RootLayoutView deps={deps} router={memoryRouter('/fund/add-money')} segments={['fund', 'add-money']} />);
    expect(screen.queryByTestId('tab-bar')).toBeNull();
  });

  it('selecting a tab replaces the route with that tab\'s root, and the screen is still rendered above the bar', async () => {
    const { RootLayoutView, createRootDeps } = await layoutFor('preview');
    const deps = withTabReads(withStoredAppearance(createRootDeps(config)), { card: 'ok' }).deps;
    signedIn(deps);
    const router = memoryRouter('/(tabs)/home');
    render(
      <RootLayoutView deps={deps} router={router} segments={['(tabs)', 'home']}>
        <span data-testid="screen">screen</span>
      </RootLayoutView>,
    );
    await act(async () => undefined);
    expect(screen.getByTestId('screen')).toBeTruthy();
    fireEvent.click(screen.getAllByRole('tab')[1]!);
    expect(router.current()).toBe('/card');
    fireEvent.click(screen.getAllByRole('tab')[0]!);
    expect(router.current()).toBe('/(tabs)/home');
  });

  describe('only what is on (T-1266)', () => {
    const tabsOf = () => screen.getAllByRole('tab').map((e) => e.textContent?.replace(/^\S(?=[A-Z])/, ''));
    async function open(reads: TabReads, at = ['(tabs)', 'home']) {
      const { RootLayoutView, createRootDeps } = await layoutFor('preview');
      const { deps, calls } = withTabReads(withStoredAppearance(createRootDeps(config)), reads);
      signedIn(deps);
      const router = memoryRouter(`/${at.join('/')}`);
      const view = render(<RootLayoutView deps={deps} router={router} segments={at} />);
      await act(async () => undefined);
      return { RootLayoutView, deps, calls, router, view };
    }

    it('with everything off a signed-in member has exactly Home and Help', async () => {
      await open({});
      expect(tabsOf()).toEqual(['Home', 'Help']);
    });

    it('turning card on adds Card; the request-link probe alone, or the invite probe alone, adds Pay; an add-on flag adds Club', async () => {
      await open({ card: 'ok' });
      expect(tabsOf()).toEqual(['Home', 'Card', 'Help']);
      cleanup();
      await open({ requestLinks: true });
      expect(tabsOf()).toEqual(['Home', 'Pay', 'Help']);
      cleanup();
      await open({ invites: true });
      expect(tabsOf()).toEqual(['Home', 'Pay', 'Help']);
      cleanup();
      await open({ features: { 'concierge.partner': true } });
      expect(tabsOf()).toEqual(['Home', 'Club', 'Help']);
    });

    it('failed reads fail closed: Home and Help only', async () => {
      await open({ fail: true, card: 'ok', p2p: 'ok' });
      expect(tabsOf()).toEqual(['Home', 'Help']);
    });

    it('a deep link to a hidden tab is sent Home; a visible one is left alone', async () => {
      const hidden = await open({}, ['card', 'lost']);
      expect(hidden.router.current()).toBe('/(tabs)/home');
      cleanup();
      const shown = await open({ card: 'ok' }, ['card', 'lost']);
      expect(shown.router.current()).toBe('/card/lost');
    });

    it('is not sent Home before the reads are in', async () => {
      const { RootLayoutView, createRootDeps } = await layoutFor('preview');
      const { deps } = withTabReads(withStoredAppearance(createRootDeps(config)), { card: 'ok' });
      let release: () => void = () => undefined;
      const status = { capabilities: { card: 'ok', fx: 'off', p2p: 'off', payouts: 'off', wallet: 'off' }, features: { 'growth.referral': false } } as const;
      deps.api = { ...deps.api, status: { get: () => new Promise((res) => (release = () => res(status))) } } as typeof deps.api;
      signedIn(deps);
      const router = memoryRouter('/card');
      render(<RootLayoutView deps={deps} router={router} segments={['card']} />);
      await act(async () => undefined);
      expect(router.current()).toBe('/card');
      await act(async () => release());
      expect(router.current()).toBe('/card');
    });

    it('reads once per signed-in launch, not per tab press or re-render, and again on a new sign-in', async () => {
      const { RootLayoutView, deps, calls, router, view } = await open({ card: 'ok', requestLinks: true });
      const total = () => [calls.status, calls.caps, calls.links, calls.invites].map((c) => c.mock.calls.length);
      expect(total()).toEqual([1, 1, 1, 1]);
      fireEvent.click(screen.getAllByRole('tab')[1]!);
      view.rerender(<RootLayoutView deps={deps} router={router} segments={['card']} />);
      await act(async () => undefined);
      expect(total()).toEqual([1, 1, 1, 1]);
      (deps as unknown as { session: { signOut(): void } }).session.signOut();
      view.rerender(<RootLayoutView deps={deps} router={router} segments={['(auth)', 'sign-in']} />);
      signedIn(deps);
      view.rerender(<RootLayoutView deps={deps} router={router} segments={['(tabs)', 'home']} />);
      await act(async () => undefined);
      expect(total()).toEqual([2, 2, 2, 2]);
    });
  });

  it('in Hebrew the labels are Hebrew and the row direction is right to left', async () => {
    const { RootLayoutView, createRootDeps } = await layoutFor('preview');
    const deps = withTabReads(withStoredAppearance({ ...createRootDeps(config, { language: 'he-IL' }) })).deps;
    signedIn(deps);
    render(<RootLayoutView deps={deps} router={memoryRouter('/help')} segments={['help']} />);
    await act(async () => undefined);
    expect(getComputedStyle(screen.getByTestId('tab-bar')).direction).toBe('rtl');
    expect(screen.getAllByRole('tab').map((e) => e.textContent).join('|')).toMatch(/בית.*עזרה/);
  });
});


describe('the member\'s appearance reaches every screen (T-1021, TST-UX-003)', () => {
  const signIn = (deps: { session: { signIn(t: { accessToken: string; refreshToken: string; accessExpiresAt: string }): void } }) => deps.session.signIn({ accessToken: 'at', refreshToken: 'rt', accessExpiresAt: '2026-11-01T09:10:00Z' });
  type Layout = Awaited<ReturnType<typeof layoutFor>>;
  type Deps = ReturnType<Layout['createRootDeps']>;
  const stored = (deps: Deps, get: () => Promise<{ receiveCurrency: 'as_sent'; theme: 'system' | 'light' | 'dark' }>) => {
    deps.api = { ...deps.api, preferences: { get, set: async () => get() } };
  };
  const answers = (theme: 'system' | 'light' | 'dark') => async () => ({ receiveCurrency: 'as_sent' as const, theme });
  beforeEach(() => void (phone.scheme = 'light'));
  const systemScheme = (scheme: 'light' | 'dark') => void (phone.scheme = scheme);
  const probes = async () => {
    const { useThemeMode } = await import('../src/theme.ts');
    const { useTheme } = await import('../src/theme.ts');
    return function Probe() {
      const bg = useTheme().color.bg.canvas;
      return <span data-testid="probe" data-bg={bg}>{useThemeMode()}</span>;
    };
  };
  const mode = () => screen.getByTestId('probe').textContent;

  it('the stored value beats the system one: dark over a light system, light over a dark one, system follows the phone', async () => {
    const { RootLayoutView, createRootDeps } = await layoutFor('preview');
    const Probe = await probes();
    for (const [theme, phone, expected] of [['dark', 'light', 'dark'], ['light', 'dark', 'light'], ['system', 'dark', 'dark'], ['system', 'light', 'light']] as const) {
      systemScheme(phone);
      const deps = createRootDeps(config);
      stored(deps, answers(theme));
      signIn(deps);
      render(<RootLayoutView deps={deps} router={memoryRouter('/')} segments={['(tabs)', 'home']}><Probe /></RootLayoutView>);
      await act(async () => undefined);
      expect([theme, phone, mode()]).toEqual([theme, phone, expected]);
      cleanup();
    }
  });

  it('a resolving get shows no frame in the wrong mode: held and system-themed until it answers, then the stored mode at once', async () => {
    const { RootLayoutView, createRootDeps } = await layoutFor('preview');
    const Probe = await probes();
    systemScheme('light');
    const deps = createRootDeps(config);
    let answer!: (p: { receiveCurrency: 'as_sent'; theme: 'dark' }) => void;
    stored(deps, () => new Promise((r) => (answer = r as typeof answer)));
    signIn(deps);
    render(<RootLayoutView deps={deps} router={memoryRouter('/')} segments={['(tabs)', 'home']}><Probe /></RootLayoutView>);
    expect(screen.getByTestId('appearance-held')).toBeTruthy();
    // The screen stays mounted under the frame, in the system mode, hidden from screen readers and inert.
    expect(mode()).toBe('light');
    const hidden = screen.getByTestId('probe').closest('[aria-hidden="true"]') as HTMLElement;
    expect(hidden).toBeTruthy();
    expect(getComputedStyle(hidden).opacity).toBe('0');
    expect(getComputedStyle(hidden).pointerEvents).toBe('none');
    await act(async () => answer({ receiveCurrency: 'as_sent', theme: 'dark' }));
    expect(screen.queryByTestId('appearance-held')).toBeNull();
    expect(screen.getByTestId('probe').closest('[aria-hidden="true"]')).toBeNull();
    expect(mode()).toBe('dark');
    expect(deps.appearance.store.get().theme).toBe('dark');
  });

  it('the held frame is the loading skeleton on the SYSTEM canvas, even for a member who stored the other mode', async () => {
    const { RootLayoutView, createRootDeps } = await layoutFor('preview');
    const { theme } = await import('@zuz/tokens');
    systemScheme('dark');
    const deps = createRootDeps(config);
    deps.appearance.store.patch({ theme: 'light' }); // a stale value must not paint
    stored(deps, () => new Promise(() => undefined));
    signIn(deps);
    render(<RootLayoutView deps={deps} router={memoryRouter('/')} segments={['(tabs)', 'home']} />);
    const held = screen.getByTestId('appearance-held');
    expect(getComputedStyle(held).backgroundColor.replace(/\s/g, '')).toBe(hex(theme.dark.color.bg.canvas));
    expect(screen.getByTestId('skeleton')).toBeTruthy();
  });

  it('a get that never resolves: the app renders after 1.5 s in the system mode and stays there', async () => {
    vi.useFakeTimers();
    try {
      const { RootLayoutView, createRootDeps, APPEARANCE_HOLD_MS } = await layoutFor('preview');
      const Probe = await probes();
      systemScheme('dark');
      const deps = createRootDeps(config);
      stored(deps, () => new Promise(() => undefined));
      signIn(deps);
      render(<RootLayoutView deps={deps} router={memoryRouter('/')} segments={['(tabs)', 'home']}><Probe /></RootLayoutView>);
      expect(APPEARANCE_HOLD_MS).toBe(1500);
      await act(async () => void vi.advanceTimersByTime(1499));
      expect(screen.getByTestId('appearance-held')).toBeTruthy();
      await act(async () => void vi.advanceTimersByTime(1));
      expect(screen.queryByTestId('appearance-held')).toBeNull();
      expect(mode()).toBe('dark'); // the system's
      await act(async () => void vi.advanceTimersByTime(60_000));
      expect(mode()).toBe('dark');
      expect(deps.appearance.store.get().theme).toBe('system');
    } finally {
      vi.useRealTimers();
    }
  });

  it('the screen under the held frame is not unmounted and remounted: the router\'s Slot keeps its place', async () => {
    const { RootLayoutView, createRootDeps } = await layoutFor('preview');
    systemScheme('light');
    const deps = createRootDeps(config);
    let answer!: (p: { receiveCurrency: 'as_sent'; theme: 'dark' }) => void;
    stored(deps, () => new Promise((r) => (answer = r as typeof answer)));
    signIn(deps);
    const lifecycle: string[] = [];
    const Slotlike = () => {
      useEffect(() => {
        lifecycle.push('mount');
        return () => void lifecycle.push('unmount');
      }, []);
      return null;
    };
    render(<RootLayoutView deps={deps} router={memoryRouter('/')} segments={['(tabs)', 'home']}><Slotlike /></RootLayoutView>);
    await act(async () => answer({ receiveCurrency: 'as_sent', theme: 'dark' }));
    expect(lifecycle).toEqual(['mount']);
  });

  it('a read that throws at once, a double with no preferences, and an answer with no theme all render in the system mode', async () => {
    const { RootLayoutView, createRootDeps } = await layoutFor('preview');
    const Probe = await probes();
    systemScheme('dark');
    const cases: Record<string, (deps: Deps) => void> = {
      'throws at once': (deps) => stored(deps, () => { throw new Error('stub'); }),
      'no preferences': (deps) => void (deps.api = { ...deps.api, preferences: undefined as never }),
      'no theme': (deps) => stored(deps, (async () => ({ receiveCurrency: 'as_sent' })) as never),
      'nothing at all': (deps) => stored(deps, (async () => undefined) as never),
      'not a theme': (deps) => stored(deps, (async () => ({ receiveCurrency: 'as_sent', theme: 'sepia' })) as never),
    };
    for (const [name, arrange] of Object.entries(cases)) {
      const deps = createRootDeps(config);
      arrange(deps);
      signIn(deps);
      render(<RootLayoutView deps={deps} router={memoryRouter('/')} segments={['(tabs)', 'home']}><Probe /></RootLayoutView>);
      await act(async () => undefined);
      expect([name, screen.queryByTestId('appearance-held')]).toEqual([name, null]);
      expect([name, mode()]).toEqual([name, 'dark']);
      expect([name, deps.appearance.store.get().theme]).toEqual([name, 'system']);
      cleanup();
    }
  });

  it('a late read does not overwrite a choice the member already made and saved', async () => {
    vi.useFakeTimers();
    try {
      const { RootLayoutView, createRootDeps } = await layoutFor('preview');
      const { createAppearanceModel } = await import('./settings/appearance.model.ts');
      const Probe = await probes();
      systemScheme('light');
      const deps = createRootDeps(config);
      let answer!: (p: { receiveCurrency: 'as_sent'; theme: 'light' }) => void;
      stored(deps, () => new Promise((r) => (answer = r as typeof answer)));
      signIn(deps);
      render(<RootLayoutView deps={deps} router={memoryRouter('/')} segments={['(tabs)', 'home']}><Probe /></RootLayoutView>);
      await act(async () => void vi.advanceTimersByTime(1500));
      const model = createAppearanceModel({ preferences: { get: async () => ({ receiveCurrency: 'as_sent', theme: 'system' }), set: async (p) => ({ receiveCurrency: 'as_sent', theme: 'system', ...p }) }, shared: deps.appearance });
      await act(async () => model.choose('dark'));
      expect(mode()).toBe('dark');
      await act(async () => answer({ receiveCurrency: 'as_sent', theme: 'light' })); // the stale read, from before the choice
      expect(mode()).toBe('dark');
      expect(deps.appearance.store.get().theme).toBe('dark');
    } finally {
      vi.useRealTimers();
    }
  });

  it('a save that answers, or is refused, after sign-out leaves the shared store at system for the next member', async () => {
    for (const outcome of ['answers', 'refused'] as const) {
      const { RootLayoutView, createRootDeps } = await layoutFor('preview');
      const { createAppearanceModel } = await import('./settings/appearance.model.ts');
      const Probe = await probes();
      systemScheme('light');
      const deps = createRootDeps(config);
      stored(deps, answers('light'));
      signIn(deps);
      const router = memoryRouter('/');
      const view = (segments: string[]) => <RootLayoutView deps={deps} router={router} segments={segments}><Probe /></RootLayoutView>;
      const { rerender } = render(view(['(tabs)', 'home']));
      await act(async () => undefined);
      let settle!: () => void;
      const model = createAppearanceModel({
        preferences: {
          get: async () => ({ receiveCurrency: 'as_sent', theme: 'light' }),
          set: (p) => new Promise((resolve, reject) => (settle = () => (outcome === 'answers' ? resolve({ receiveCurrency: 'as_sent', theme: p.theme ?? 'system' }) : reject(new Error('refused'))))),
        },
        shared: deps.appearance,
      });
      await act(async () => model.load());
      let saving!: Promise<void>;
      act(() => void (saving = model.choose('dark')));
      expect(mode()).toBe('dark');
      deps.session.signOut();
      rerender(view(['(auth)', 'sign-in']));
      expect(mode()).toBe('light');
      await act(async () => {
        settle();
        await saving;
      });
      expect([outcome, deps.appearance.store.get().theme]).toEqual([outcome, 'system']);
      expect([outcome, mode()]).toEqual([outcome, 'light']);
      // The next member starts from system.
      stored(deps, answers('system'));
      signIn(deps);
      rerender(view(['(tabs)', 'home']));
      expect(mode()).toBe('light');
      await act(async () => undefined);
      expect([outcome, deps.appearance.store.get().theme]).toEqual([outcome, 'system']);
      cleanup();
    }
  });

  it('the sign-in screen never paints a frame in the previous member\'s mode on sign-out', async () => {
    const { RootLayoutView, createRootDeps } = await layoutFor('preview');
    const { useThemeMode } = await import('../src/theme.ts');
    systemScheme('light');
    const deps = createRootDeps(config);
    stored(deps, answers('dark'));
    signIn(deps);
    const router = memoryRouter('/');
    const frames: string[] = [];
    const Probe = () => {
      frames.push(useThemeMode());
      return null;
    };
    const view = (segments: string[]) => <RootLayoutView deps={deps} router={router} segments={segments}><Probe /></RootLayoutView>;
    const { rerender } = render(view(['(tabs)', 'home']));
    await act(async () => undefined);
    expect(frames[frames.length - 1]).toBe('dark');
    frames.length = 0;
    deps.session.signOut();
    rerender(view(['(auth)', 'sign-in']));
    expect(frames.length).toBeGreaterThan(0);
    expect(frames).not.toContain('dark');
  });

  it('no timer is left behind after sign-out or unmount', async () => {
    // Imported before the clock is faked: an earlier test's request can answer during the import, and its callbacks would be counted here.
    const { RootLayoutView, createRootDeps } = await layoutFor('preview');
    vi.useFakeTimers();
    try {
      systemScheme('light');
      const deps = createRootDeps(config);
      stored(deps, () => new Promise(() => undefined));
      const router = memoryRouter('/');
      const view = (segments: string[]) => <RootLayoutView deps={deps} router={router} segments={segments} />;
      const { rerender, unmount } = render(view(['(auth)', 'sign-in']));
      expect(vi.getTimerCount()).toBe(0);
      signIn(deps);
      rerender(view(['(tabs)', 'home']));
      expect(vi.getTimerCount()).toBe(1);
      deps.session.signOut();
      rerender(view(['(auth)', 'sign-in']));
      expect(vi.getTimerCount()).toBe(0);
      signIn(deps);
      rerender(view(['(tabs)', 'home']));
      expect(vi.getTimerCount()).toBe(1);
      unmount();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a get that fails renders at once in the system mode', async () => {
    const { RootLayoutView, createRootDeps } = await layoutFor('preview');
    const Probe = await probes();
    systemScheme('dark');
    const deps = createRootDeps(config);
    stored(deps, () => Promise.reject(new Error('down')));
    signIn(deps);
    render(<RootLayoutView deps={deps} router={memoryRouter('/')} segments={['(tabs)', 'home']}><Probe /></RootLayoutView>);
    await act(async () => undefined);
    expect(screen.queryByTestId('appearance-held')).toBeNull();
    expect(mode()).toBe('dark');
  });

  it('a get that resolves after the cap switches once to the stored mode, with no flicker back', async () => {
    vi.useFakeTimers();
    try {
      const { RootLayoutView, createRootDeps } = await layoutFor('preview');
      const { useThemeMode } = await import('../src/theme.ts');
      systemScheme('light');
      const deps = createRootDeps(config);
      let answer!: (p: { receiveCurrency: 'as_sent'; theme: 'dark' }) => void;
      stored(deps, () => new Promise((r) => (answer = r as typeof answer)));
      signIn(deps);
      const modes: string[] = [];
      const Probe = () => {
        const m = useThemeMode();
        if (modes[modes.length - 1] !== m) modes.push(m);
        return <span data-testid="probe">{m}</span>;
      };
      render(<RootLayoutView deps={deps} router={memoryRouter('/')} segments={['(tabs)', 'home']}><Probe /></RootLayoutView>);
      await act(async () => void vi.advanceTimersByTime(1500));
      expect(mode()).toBe('light');
      await act(async () => answer({ receiveCurrency: 'as_sent', theme: 'dark' }));
      expect(mode()).toBe('dark');
      await act(async () => void vi.advanceTimersByTime(10_000));
      expect(modes).toEqual(['light', 'dark']);
      expect(deps.appearance.store.get().theme).toBe('dark');
    } finally {
      vi.useRealTimers();
    }
  });

  it('is read once per sign-in, and signing out resets it so the next member never sees the last one\'s mode', async () => {
    const { RootLayoutView, createRootDeps } = await layoutFor('preview');
    const Probe = await probes();
    systemScheme('light');
    const deps = createRootDeps(config);
    const get = vi.fn(answers('dark'));
    stored(deps, get);
    const router = memoryRouter('/');
    const view = (segments: string[]) => <RootLayoutView deps={deps} router={router} segments={segments}><Probe /></RootLayoutView>;
    const { rerender } = render(view(['(auth)', 'sign-in']));
    expect(get).not.toHaveBeenCalled(); // signed out: no account, no preference
    expect(mode()).toBe('light');
    signIn(deps);
    rerender(view(['(tabs)', 'home']));
    await act(async () => undefined);
    rerender(view(['(tabs)', 'home']));
    expect(get).toHaveBeenCalledTimes(1);
    expect(mode()).toBe('dark');
    deps.session.signOut();
    rerender(view(['(auth)', 'sign-in']));
    expect(deps.appearance.store.get().theme).toBe('system');
    expect(mode()).toBe('light');
    // The next member signs in: held again, then their own stored mode.
    stored(deps, answers('light'));
    systemScheme('dark');
    signIn(deps);
    rerender(view(['(tabs)', 'home']));
    expect(screen.getByTestId('appearance-held')).toBeTruthy();
    await act(async () => undefined);
    expect(mode()).toBe('light');
  });

  it('a late answer for a member who has signed out is dropped', async () => {
    const { RootLayoutView, createRootDeps } = await layoutFor('preview');
    const deps = createRootDeps(config);
    let answer!: (p: { receiveCurrency: 'as_sent'; theme: 'dark' }) => void;
    stored(deps, () => new Promise((r) => (answer = r as typeof answer)));
    signIn(deps);
    const router = memoryRouter('/');
    const { rerender } = render(<RootLayoutView deps={deps} router={router} segments={['(tabs)', 'home']} />);
    deps.session.signOut();
    rerender(<RootLayoutView deps={deps} router={router} segments={['(auth)', 'sign-in']} />);
    await act(async () => answer({ receiveCurrency: 'as_sent', theme: 'dark' }));
    expect(deps.appearance.store.get().theme).toBe('system');
  });

  it('signed-out screens follow the system, and the override reaches the chrome above the screen too (the tab bar, the persona bar)', async () => {
    const { RootLayoutView, createRootDeps } = await layoutFor('development');
    systemScheme('dark');
    const signedOut = createRootDeps(config);
    signedOut.appearance.store.patch({ theme: 'light' }); // not reachable signed out in practice: even so the member is reset
    const Probe = await probes();
    const { unmount } = render(<RootLayoutView deps={signedOut} router={memoryRouter('/')} segments={['(auth)', 'sign-in']}><Probe /></RootLayoutView>);
    await act(async () => undefined);
    expect(mode()).toBe('dark');
    unmount();

    const deps = createRootDeps(config);
    stored(deps, answers('light'));
    signIn(deps);
    render(<RootLayoutView deps={deps} router={memoryRouter('/')} segments={['(tabs)', 'home']}><Probe /></RootLayoutView>);
    await act(async () => undefined);
    expect(mode()).toBe('light');
    const { theme } = await import('@zuz/tokens');
    expect(getComputedStyle(screen.getByTestId('tab-bar')).backgroundColor.replace(/\s/g, '')).toBe(hex(theme.light.color.bg.surface));
  });

  it('Settings has an Appearance row, and it opens /settings/appearance', async () => {
    const { SettingsView } = await import('./settings/index.tsx');
    const { createSettingsModel } = await import('./settings/settings.model.ts');
    const { RouterProvider } = await import('../src/navigation.ts');
    const { LocaleProvider } = await import('../src/i18n.ts');
    const router = memoryRouter('/settings');
    const none = async () => Promise.reject(new Error('not read'));
    const model = createSettingsModel({ preferences: { get: none }, displayName: { get: none }, recipientProfile: { get: none }, qualification: { mine: none }, referral: { mine: none }, signInMethods: { list: none }, capabilities: none });
    const { createSharedAppearance, SharedAppearanceProvider } = await import('./settings/appearance.model.ts');
    render(<SharedAppearanceProvider value={createSharedAppearance()}><LocaleProvider value="en"><RouterProvider value={router}><SettingsView model={model} /></RouterProvider></LocaleProvider></SharedAppearanceProvider>);
    await act(async () => undefined);
    expect(screen.getByTestId('home-appearance').textContent).toMatch(/^Appearance/);
    fireEvent.click(screen.getByTestId('home-appearance'));
    expect(router.current()).toBe('/settings/appearance');
  });

  it('the Appearance screen reads its model over the shared store and renders the three options with the current one selected', async () => {
    const { AppearanceView } = await import('./settings/appearance.tsx');
    const { createAppearanceModel, createSharedAppearance } = await import('./settings/appearance.model.ts');
    const { LocaleProvider } = await import('../src/i18n.ts');
    const shared = createSharedAppearance();
    const model = createAppearanceModel({ preferences: { get: async () => ({ receiveCurrency: 'as_sent', theme: 'dark' }), set: async (p) => ({ receiveCurrency: 'as_sent', theme: 'dark', ...p }) }, shared });
    render(<LocaleProvider value="en"><AppearanceView model={model} /></LocaleProvider>);
    await act(async () => undefined);
    expect(['system', 'light', 'dark'].map((v) => screen.getByTestId(`appearance-${v}`).textContent)).toEqual(['SystemFollow the light or dark setting of your phone.', 'Light', 'Dark']);
    const selected = () => ['system', 'light', 'dark'].map((v) => screen.getByTestId(`appearance-${v}`).getAttribute('aria-pressed'));
    expect(selected()).toEqual(['false', 'false', 'true']);
    await act(async () => void fireEvent.click(screen.getByTestId('appearance-light')));
    expect(selected()).toEqual(['false', 'true', 'false']);
    expect(shared.store.get().theme).toBe('light');
    expect(screen.getByTestId('appearance-notice')).toBeTruthy();
  });
});

/** `rgb(r, g, b)` as the DOM reports it, from a `#RRGGBB` token. */
function hex(h: string): string {
  const n = parseInt(h.slice(1, 7), 16);
  return `rgb(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255})`;
}

describe('the first-time choice is a signed-in place that never outranks consent (T-1113)', () => {
  it('a signed-in member stays on it, a signed-out one goes to sign-in, an owed consent comes first, and it is not a redirect target', async () => {
    const { guard } = await layoutFor('preview');
    expect(guard(true, ['intent'])).toBeUndefined();
    expect(guard(false, ['intent'])).toBe('/(auth)/sign-in');
    expect(guard(true, ['intent'], undefined, true)).toBe(`/(auth)/consent?returnTo=${encodeURIComponent('/intent')}`);
    // The sign-in, consent and profile order is unchanged: signing in still lands on Home, which then decides about the choice.
    expect(guard(true, ['(auth)', 'sign-in'])).toBe('/(tabs)/home');
    expect(guard(true, ['(auth)', 'profile'])).toBeUndefined();
    expect(guard(true, ['(tabs)', 'home'])).toBeUndefined();
  });
});

// T-1136: a request link that opens the app. It is held in memory (never in a route or query), claimed only when the member is signed in,
// owes no consent, is past the (auth) screens and has T1 approved; one attempt, one plain result.
describe('a request link opens the app (T-1136)', () => {
  const BASE = 'https://app.example.test';
  const TOKEN = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ';
  const URL_ = `${BASE}/r#${TOKEN}`;
  const problem = (code: string, status: number) => Object.assign(new Error(code), { code, status });
  const HOME = ['(tabs)', 'home'];

  async function setup(opts: { kyc?: { v: string }; claim?: () => Promise<unknown>; url?: string | undefined } = {}) {
    const { RootLayoutView, createRootDeps } = await layoutFor('preview');
    const deps = withStoredAppearance(createRootDeps(config));
    const claimed: string[] = [];
    const kycState = opts.kyc ?? { v: 'approved' };
    deps.api = {
      ...deps.api,
      kyc: { status: async () => ({ status: kycState.v }) as never, start: async () => Promise.reject(new Error('no')) },
      requestLinks: { create: async () => Promise.reject(new Error('no')), list: async () => ({ items: [] }), cancel: async () => Promise.reject(new Error('no')), claim: async (token: string) => (claimed.push(token), (opts.claim ? opts.claim() : { id: 'req-1' }) as never) },
    };
    let listener: ((url: string) => void) | undefined;
    deps.linkBase = BASE;
    deps.urls = { initial: async () => ('url' in opts ? opts.url : URL_), subscribe: (l) => ((listener = l), () => void (listener = undefined)) };
    const router = memoryRouter('/');
    const view = (segments: string[]) => <RootLayoutView deps={deps} router={router} segments={segments} />;
    return { deps, router, claimed, view, kycState, emit: (u: string) => listener?.(u) };
  }
  const flush = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));

  it('signed out, it waits through sign-in and is claimed once the member lands signed in; the token never reaches a route', async () => {
    const s = await setup();
    const { rerender } = render(s.view([]));
    await flush();
    expect(s.router.current()).toBe('/(auth)/sign-in');
    rerender(s.view(['(auth)', 'sign-in']));
    await flush();
    expect(s.claimed).toEqual([]);
    s.deps.session.signIn({ accessToken: 'at', refreshToken: 'rt', accessExpiresAt: '2026-11-01T09:10:00Z' });
    rerender(s.view(['(auth)', 'sign-in']));
    await flush();
    expect(s.claimed).toEqual([]); // still on an (auth) screen
    rerender(s.view(HOME));
    await flush();
    expect(s.claimed).toEqual([TOKEN]);
    expect(s.router.current()).toBe('/pay/inbox');
    expect(screen.getByTestId('link-notice').textContent).toContain(COPY_EN['pay.link.claimed']);
    expect(s.router.current()).not.toContain(TOKEN.slice(0, 10));
    fireEvent.click(screen.getByText(COPY_EN['pay.link.dismiss']));
    expect(screen.queryByTestId('link-notice')).toBeNull();
  });

  it('signed out, opening the emergency screen keeps it held (T-2137)', async () => {
    const s = await setup();
    const { rerender } = render(s.view(['(auth)', 'sign-in']));
    await flush();
    rerender(s.view(['help', 'emergency']));
    await flush();
    rerender(s.view(['(auth)', 'sign-in']));
    s.deps.session.signIn({ accessToken: 'at', refreshToken: 'rt', accessExpiresAt: '2026-11-01T09:10:00Z' });
    rerender(s.view(HOME));
    await flush();
    expect(s.claimed).toEqual([TOKEN]);
  });

  it('an owed consent and the sign-up screens come first; T1 not yet approved waits and claims later', async () => {
    const s = await setup({ kyc: { v: 'pending' } });
    s.deps.session.signIn({ accessToken: 'at', refreshToken: 'rt', accessExpiresAt: '2026-11-01T09:10:00Z' });
    s.deps.consent.set({ pending: true });
    const { rerender } = render(s.view(['(auth)', 'consent']));
    await flush();
    rerender(s.view(['pay', 'index']));
    await flush();
    expect(s.claimed).toEqual([]); // consent still owed: nothing is claimed anywhere
    s.deps.consent.set({ pending: false });
    rerender(s.view(['(auth)', 'profile']));
    await flush();
    expect(s.claimed).toEqual([]);
    rerender(s.view(HOME));
    await flush();
    expect(s.claimed).toEqual([]); // no T1 yet: waits with a plain message
    expect(screen.getByTestId('link-notice').textContent).toContain(COPY_EN['pay.link.waitingVerify']);
    s.kycState.v = 'approved';
    rerender(s.view(['(tabs)', 'wallet']));
    await flush();
    expect(s.claimed).toEqual([TOKEN]);
    expect(s.router.current()).toBe('/pay/inbox');
  });

  it('a dead link of any kind reads as the one plain message and sends nowhere; opening it again is a new attempt', async () => {
    const s = await setup({ claim: () => Promise.reject(problem('NOT_FOUND', 404)) });
    s.deps.session.signIn({ accessToken: 'at', refreshToken: 'rt', accessExpiresAt: '2026-11-01T09:10:00Z' });
    const { rerender } = render(s.view(HOME));
    await flush();
    expect(screen.getByTestId('link-notice').textContent).toContain(COPY_EN['pay.link.gone']);
    expect(s.router.current()).toBe('/');
    rerender(s.view(['(tabs)', 'wallet']));
    await flush();
    expect(s.claimed).toEqual([TOKEN]); // dropped after one attempt
    act(() => void s.emit(URL_));
    rerender(s.view(['(tabs)', 'card']));
    await flush();
    expect(s.claimed).toEqual([TOKEN, TOKEN]);
  });

  const jwt = (sub: string) => `h.${btoa(JSON.stringify({ sub }))}.s`;
  const signIn = (s: { deps: { session: { signIn(t: { accessToken: string; refreshToken: string; accessExpiresAt: string }): void } } }, sub: string) =>
    s.deps.session.signIn({ accessToken: jwt(sub), refreshToken: 'rt', accessExpiresAt: '2026-11-01T09:10:00Z' });

  it('a link held for A never reaches B: sign-out clears it and its waiting notice, and B signing in claims nothing', async () => {
    const s = await setup({ kyc: { v: 'pending' } });
    signIn(s, 'member-a');
    const { rerender } = render(s.view(HOME));
    await flush();
    expect(screen.getByTestId('link-notice').textContent).toContain(COPY_EN['pay.link.waitingVerify']);
    s.deps.session.signOut();
    rerender(s.view(['(auth)', 'sign-in']));
    await flush();
    expect(screen.queryByTestId('link-notice')).toBeNull();
    s.kycState.v = 'approved';
    signIn(s, 'member-b');
    rerender(s.view(['(auth)', 'sign-in']));
    await flush();
    rerender(s.view(HOME));
    await flush();
    expect(s.claimed).toEqual([]);
    expect(screen.queryByTestId('link-notice')).toBeNull();
  });

  it('a link tapped while signed out survives the sign-in of that flow and is claimed once', async () => {
    const s = await setup();
    const { rerender } = render(s.view(['(auth)', 'sign-in']));
    await flush();
    signIn(s, 'member-a');
    rerender(s.view(['(auth)', 'sign-in']));
    await flush();
    rerender(s.view(HOME));
    await flush();
    rerender(s.view(['(tabs)', 'wallet']));
    await flush();
    expect(s.claimed).toEqual([TOKEN]);
  });

  it('a link that arrives while another claim is running is not lost', async () => {
    const OTHER = 'ZYXWVUTSRQPONMLKJIHGFEDCBAzyxwvutsrqponmlkj';
    let release: (() => void) | undefined;
    const gate = new Promise<void>((r) => (release = r));
    const s = await setup({ claim: () => gate.then(() => ({ id: 'req-1' })) });
    signIn(s, 'member-a');
    render(s.view(HOME));
    await flush();
    expect(s.claimed).toEqual([TOKEN]);
    act(() => void s.emit(`${BASE}/r#${OTHER}`));
    await flush();
    release?.();
    await flush();
    await flush();
    expect(s.claimed).toEqual([TOKEN, OTHER]);
  });

  it('removes the fragment from the address bar after the attempt, whatever the answer', async () => {
    const s = await setup({ claim: () => Promise.reject(problem('NOT_FOUND', 404)) });
    let scrubbed = 0;
    s.deps.scrubUrl = () => void scrubbed++;
    signIn(s, 'member-a');
    render(s.view(HOME));
    await flush();
    expect(s.claimed).toEqual([TOKEN]);
    expect(scrubbed).toBe(1);
  });

  it('an unreadable verification status shows the generic error, not "finish verifying"', async () => {
    const s = await setup();
    s.deps.api = { ...s.deps.api, kyc: { status: async () => Promise.reject(new TypeError('offline')), start: async () => Promise.reject(new Error('no')) } };
    signIn(s, 'member-a');
    render(s.view(HOME));
    await flush();
    expect(screen.getByTestId('link-notice').textContent).toContain(COPY_EN['common.error.generic']);
    expect(screen.getByTestId('link-notice').textContent).not.toContain(COPY_EN['pay.link.waitingVerify']);
  });

  it('ignores a URL that is not a request link, and a build with no link base takes no link at all', async () => {
    const s = await setup({ url: `${BASE}/r?t=${TOKEN}` });
    s.deps.session.signIn({ accessToken: 'at', refreshToken: 'rt', accessExpiresAt: '2026-11-01T09:10:00Z' });
    render(s.view(HOME));
    await flush();
    act(() => void s.emit('zuz://pay?to=x'));
    await flush();
    expect(s.claimed).toEqual([]);
    expect(screen.queryByTestId('link-notice')).toBeNull();
    const none = await setup();
    none.deps.linkBase = undefined;
    none.deps.session.signIn({ accessToken: 'at', refreshToken: 'rt', accessExpiresAt: '2026-11-01T09:10:00Z' });
    cleanup();
    render(none.view(HOME));
    await flush();
    expect(none.claimed).toEqual([]);
  });
});

// The app itself: the screens reach the action through the layout, and the phone's own session, push and refresh are behind it.
describe('sign out clears the phone and ends the server session (T-1743, REQ-AUTH-007)', () => {
  const START = Date.parse('2026-12-08T09:00:00.000Z');
  const PARTY = 'party-ana';
  const pair = (n: number, expiresInMs = 600_000) => ({ accessToken: `h.${btoa(JSON.stringify({ sub: PARTY, n }))}.s`, refreshToken: `REFRESH-SECRET-${n}`, accessExpiresAt: new Date(START + expiresInMs).toISOString() });
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': status >= 400 ? 'application/problem+json' : 'application/json' } });
  const settle = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 0))));

  /** A phone holding `stored`, the calls it makes, and how sign-out and refresh are answered. */
  function phone(stored: object = pair(1)) {
    const items = new Map<string, string>([['zuz.installId', 'install-7'], ['zuz.session', JSON.stringify(stored)]]);
    const secureStore: SecureKeyStore = { WHEN_UNLOCKED_THIS_DEVICE_ONLY: 6, getItem: (k) => items.get(k) ?? null, setItem: (k, v) => void items.set(k, v), deleteItemAsync: async (k) => void items.delete(k) };
    const seen: { call: string; authorization: string | null }[] = [];
    const answers = { signOut: async () => new Response(null, { status: 204 }), refresh: async () => json(pair(2)) };
    const fetch = (async (url: URL, init?: RequestInit) => {
      const path = new URL(url).pathname.replace(/^\/v1/, '');
      if (/^\/auth\/|push-token$/.test(path)) seen.push({ call: `${init?.method} ${path}`, authorization: new Headers(init?.headers).get('authorization') });
      if (path === '/auth/sign-out') return answers.signOut();
      if (path === '/auth/token/refresh') return answers.refresh();
      return path === '/me/push-token' ? new Response(null, { status: 204 }) : json({ type: 'about:blank', title: 'x', status: 503, code: 'PROVIDER_UNAVAILABLE' }, 503);
    }) as typeof globalThis.fetch;
    const native = { secureStore, passkey: fakePasskey().passkey, device: nativeDevice, push: fakePush().push } satisfies NativeBindings;
    return { items, seen, answers, platform: { native, fetch, now: () => new Date(START) } };
  }
  const api = { apiUrl: 'http://localhost:3000/v1', appEnv: 'preview' as const };

  it('one call with the refresh token held before, after the push registration and with no separate removal; the consent gate is released and the layout is told', async () => {
    const { createRootDeps } = await layoutFor('preview');
    const p = phone();
    const deps = createRootDeps(api, p.platform);
    await deps.restore;
    await settle();
    deps.consent.set({ pending: true });
    const told = vi.fn(() => expect(deps.session.current()).toBeUndefined());
    deps.watchSignOut?.(told);
    deps.signOut();
    expect(told).toHaveBeenCalledTimes(1);
    expect(deps.session.accessToken()).toBeUndefined();
    expect(deps.consent.get().pending).toBe(false);
    await settle();
    expect(p.seen).toEqual([
      { call: 'POST /me/push-token', authorization: `Bearer ${pair(1).accessToken}` },
      { call: 'POST /auth/sign-out', authorization: 'Bearer REFRESH-SECRET-1' },
    ]);
  });

  it('on the web, with no secure store and no push, it ends the server session too', async () => {
    const { createRootDeps } = await layoutFor('preview');
    const p = phone();
    const deps = createRootDeps(api, { fetch: p.platform.fetch });
    deps.session.signIn(pair(1));
    deps.signOut();
    expect(deps.session.accessToken()).toBeUndefined();
    await settle();
    expect(p.seen).toEqual([{ call: 'POST /auth/sign-out', authorization: 'Bearer REFRESH-SECRET-1' }]);
  });

  it('offline, a restart does not restore the session', async () => {
    const { createRootDeps } = await layoutFor('preview');
    const p = phone();
    p.answers.signOut = () => Promise.reject(new TypeError('Network request failed'));
    const deps = createRootDeps(api, p.platform);
    await deps.restore;
    deps.signOut();
    await settle();
    expect([...p.items.keys()]).toEqual(['zuz.installId']);
    const again = createRootDeps(api, p.platform);
    await again.restore;
    expect(again.session.current()).toBeUndefined();
    expect(again.session.stored()).toBeUndefined();
  });

  it('a refresh answer that arrives late does not sign the member back in', async () => {
    const { createRootDeps } = await layoutFor('preview');
    const p = phone(pair(1, 90_000));
    let clock = START;
    let answer!: (r: Response) => void;
    p.answers.refresh = () => new Promise<Response>((resolve) => void (answer = resolve));
    const deps = createRootDeps(api, { ...p.platform, now: () => new Date(clock) });
    await deps.restore;
    await settle();
    clock += 60_000; // inside the skew of expiry: the next call refreshes first
    void deps.api.preferences.get().catch(() => undefined);
    await vi.waitFor(() => expect(p.seen.at(-1)!.call).toBe('POST /auth/token/refresh'));
    deps.signOut();
    await settle();
    answer(json(pair(2)));
    await settle();
    expect(deps.session.current()).toBeUndefined();
    expect(p.items.has('zuz.session')).toBe(false);
    expect(p.seen.at(-1)).toEqual({ call: 'POST /auth/sign-out', authorization: 'Bearer REFRESH-SECRET-1' });
  });

  describe('the member signs in again while the call is out', () => {
    async function back(platform: (p: ReturnType<typeof phone>) => object, refresh?: () => Promise<Response>) {
      const { createRootDeps } = await layoutFor('preview');
      const p = phone();
      let answer!: (r: Response) => void;
      p.answers.signOut = () => new Promise<Response>((resolve) => void (answer = resolve));
      if (refresh) p.answers.refresh = refresh;
      const deps = createRootDeps(api, platform(p));
      await deps.restore;
      if (!deps.session.current()) deps.session.signIn(pair(1));
      await settle();
      deps.signOut();
      await settle();
      deps.session.signIn(pair(5));
      await settle();
      const told = vi.fn();
      deps.watchSignOut?.(told);
      answer(new Response(null, { status: 204 }));
      await settle();
      return { p, deps, told, refreshes: p.seen.filter((c) => c.call === 'POST /auth/token/refresh').map((c) => c.authorization) };
    }

    it('a session the server ended leads to sign-in at once', async () => {
      const r = await back((p) => p.platform, async () => json({ type: 'about:blank', title: 'x', status: 401, code: 'UNAUTHENTICATED' }, 401));
      expect(r.refreshes).toEqual(['Bearer REFRESH-SECRET-5']);
      expect(r.deps.session.current()).toBeUndefined();
      expect(r.told).toHaveBeenCalledTimes(1);
      expect(r.p.items.has('zuz.session')).toBe(false);
    });

    it('one that still lives keeps the member in', async () => {
      const r = await back((p) => p.platform);
      expect(r.refreshes).toEqual(['Bearer REFRESH-SECRET-5']);
      expect(r.deps.session.current()).toMatchObject({ refreshToken: 'REFRESH-SECRET-2' });
      expect(r.told).not.toHaveBeenCalled();
    });

    it('the web has no refresh, so nothing is asked', async () => {
      const r = await back((p) => ({ fetch: p.platform.fetch }));
      expect(r.refreshes).toEqual([]);
      expect(r.deps.session.current()).toEqual(pair(5));
    });
  });

  describe('through the layout', () => {
    afterEach(() => {
      nav.native = undefined;
      nav.router = {};
      nav.useApi = undefined;
    });

    it('the action re-renders the layout, the guard sends the member to sign-in and what the session held is dropped', async () => {
      const { default: RootLayout } = await layoutFor('preview');
      const { useSignOut } = await import('../src/sign-out.ts');
      const { unansweredAsks } = await import('../src/unanswered-asks.ts');
      const p = phone({ ...pair(1), accessExpiresAt: new Date(Date.now() + 600_000).toISOString() });
      nav.native = p.platform.native;
      const replace = vi.fn();
      nav.router = { replace, push: vi.fn(), back: vi.fn() };
      let signOut!: () => void;
      nav.useApi = () => void (signOut = useSignOut());
      vi.stubEnv('EXPO_PUBLIC_API_URL', 'https://api.staging.zuzime.com/v1');
      vi.stubEnv('EXPO_PUBLIC_SUPPORT_EMAIL', 'support@zuzime.com');
      vi.stubGlobal('fetch', p.platform.fetch);
      const cleared = vi.spyOn(unansweredAsks, 'clear');
      render(<RootLayout />);
      await settle();
      expect(replace).toHaveBeenLastCalledWith('/(tabs)/home');
      expect(cleared).not.toHaveBeenCalled();
      act(() => signOut());
      expect(replace).toHaveBeenLastCalledWith('/(auth)/sign-in');
      expect(cleared).toHaveBeenCalledTimes(1);
      await settle();
      expect(p.seen.at(-1)).toEqual({ call: 'POST /auth/sign-out', authorization: 'Bearer REFRESH-SECRET-1' });
    });

    it('from Settings: the phone is cleared, the server is told once and only sign-in is left', async () => {
      const { RootLayoutView, createRootDeps } = await layoutFor('preview');
      const { default: SettingsScreen } = await import('./settings/index.tsx');
      const p = phone();
      const deps = withStoredAppearance(createRootDeps(api, p.platform));
      await deps.restore;
      await settle();
      const router = memoryRouter('/(tabs)/home');
      router.push('/settings');
      const at = (segments: string[], children?: ReactNode) => (
        <RootLayoutView deps={deps} router={router} segments={segments}>
          {children}
        </RootLayoutView>
      );
      const { rerender } = render(at(['settings'], <SettingsScreen />));
      await settle();
      fireEvent.click(screen.getByTestId('home-sign-out'));
      expect(deps.session.current()).toBeDefined();
      fireEvent.click(screen.getByTestId('home-sign-out-confirm'));
      expect(deps.session.current()).toBeUndefined();
      rerender(at(['(auth)', 'sign-in']));
      await settle();
      expect(p.items.has('zuz.session')).toBe(false);
      expect(router.history).toEqual(['/(auth)/sign-in']);
      expect(p.seen.map((c) => c.call)).toEqual(['POST /me/push-token', 'POST /auth/sign-out']);
      expect(p.seen.at(-1)!.authorization).toBe('Bearer REFRESH-SECRET-1');
    });

    it('the consent screen\'s button takes the same path', async () => {
      const { RootLayoutView, createRootDeps } = await layoutFor('preview');
      const { default: ConsentScreen } = await import('./(auth)/consent.tsx');
      const p = phone();
      const deps = withStoredAppearance(createRootDeps(api, p.platform));
      await deps.restore;
      await settle();
      deps.consent.set({ pending: true });
      const router = memoryRouter('/(auth)/consent');
      render(
        <RootLayoutView deps={deps} router={router} segments={['(auth)', 'consent']}>
          <ConsentScreen />
        </RootLayoutView>,
      );
      await settle();
      fireEvent.click(screen.getByTestId('consent-sign-out'));
      expect(deps.session.current()).toBeUndefined();
      expect(deps.consent.get().pending).toBe(false);
      expect(router.current()).toBe('/(auth)/sign-in');
      await settle();
      expect(p.seen.map((c) => c.call)).toEqual(['POST /me/push-token', 'POST /auth/sign-out']);
      expect(p.seen.at(-1)!.authorization).toBe('Bearer REFRESH-SECRET-1');
    });
  });
});

describe('the push token follows the session on a phone (T-1255)', () => {
  const START = Date.parse('2026-12-08T09:00:00.000Z');
  const pair = (n: number, expiresInMs = 600_000) => ({ accessToken: `ACCESS-SECRET-${n}`, refreshToken: `REFRESH-SECRET-${n}`, accessExpiresAt: new Date(START + expiresInMs).toISOString() });
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  const PUSH = 'ExponentPushToken[PUSH-SECRET-1]';

  function registrar() {
    const calls: { method: 'register' | 'remove'; arg: string }[] = [];
    const pushRegistrar: PushRegistrar = { register: async (t) => void calls.push({ method: 'register', arg: t }), remove: async (a) => void calls.push({ method: 'remove', arg: a }) };
    return { pushRegistrar, calls };
  }
  function phone(push: PushSource, initial: Record<string, string> = {}) {
    const items = new Map(Object.entries(initial));
    const secureStore: SecureKeyStore = { WHEN_UNLOCKED_THIS_DEVICE_ONLY: 6, getItem: (k) => items.get(k) ?? null, setItem: (k, v) => void items.set(k, v), deleteItemAsync: async (k) => void items.delete(k) };
    return { items, native: { secureStore, passkey: fakePasskey().passkey, device: nativeDevice, push } satisfies NativeBindings, now: () => new Date(START) };
  }

  it('registers after sign-in and after a restored session, and removes on sign-out with the access token held before it', async () => {
    const { createRootDeps } = await layoutFor('preview');
    const r = registrar();
    const p = phone(fakePush().push);
    const deps = createRootDeps(config, { native: p.native, now: p.now, pushRegistrar: r.pushRegistrar });
    deps.session.signIn(pair(1));
    await settle();
    expect(r.calls).toEqual([{ method: 'register', arg: PUSH }]);
    deps.session.signOut();
    expect(deps.session.accessToken()).toBeUndefined();
    await settle();
    expect(r.calls.at(-1)).toEqual({ method: 'remove', arg: 'ACCESS-SECRET-1' });

    const r2 = registrar();
    const restored = phone(fakePush().push, { 'zuz.session': JSON.stringify(pair(1)) });
    const launch = createRootDeps(config, { native: restored.native, now: restored.now, pushRegistrar: r2.pushRegistrar });
    await launch.restore;
    await settle();
    expect(launch.session.accessToken()).toBe('ACCESS-SECRET-1');
    expect(r2.calls).toEqual([{ method: 'register', arg: PUSH }]);
  });

  it('a token change while signed in registers again; signed out it does nothing', async () => {
    const { createRootDeps } = await layoutFor('preview');
    const r = registrar();
    const source = fakePush();
    const deps = createRootDeps(config, { native: phone(source.push).native, pushRegistrar: r.pushRegistrar });
    source.changed();
    await settle();
    expect(r.calls).toEqual([]);
    deps.session.signIn(pair(1));
    await settle();
    source.changed();
    await settle();
    expect(r.calls.map((c) => c.method)).toEqual(['register', 'register']);
  });

  it('web (no native bindings) has no push: nothing is registered or removed', async () => {
    const { createRootDeps } = await layoutFor('preview');
    const r = registrar();
    const deps = createRootDeps(config, { pushRegistrar: r.pushRegistrar });
    deps.session.signIn(pair(1));
    await settle();
    deps.session.signOut();
    await settle();
    expect(r.calls).toEqual([]);
  });

  // T-1258: with no registrar passed, the app's own is bound to the push-token operations through the SDK, over a recording fetch.
  describe('bound to the API (T-1258)', () => {
    function wire(answer: () => Response | Promise<Response> = () => new Response(null, { status: 204 })) {
      const seen: { method: string; path: string; authorization: string | null; body: unknown }[] = [];
      const fetch = (async (url: URL, init?: RequestInit) => {
        const u = new URL(url);
        if (u.pathname.endsWith('/me/push-token')) seen.push({ method: init?.method ?? 'GET', path: u.pathname, authorization: new Headers(init?.headers).get('authorization'), body: init?.body ? JSON.parse(String(init.body)) : undefined });
        return answer();
      }) as typeof globalThis.fetch;
      return { seen, fetch };
    }

    it('sign in: one POST with the access token; sign out: the member is out at once, then one DELETE with the token held before', async () => {
      const { createRootDeps } = await layoutFor('preview');
      const w = wire();
      const deps = createRootDeps(config, { native: phone(fakePush().push).native, now: () => new Date(START), fetch: w.fetch });
      deps.session.signIn(pair(1));
      await settle();
      expect(w.seen).toEqual([{ method: 'POST', path: '/me/push-token', authorization: 'Bearer ACCESS-SECRET-1', body: { pushToken: PUSH } }]);
      deps.session.signOut();
      expect(deps.session.accessToken()).toBeUndefined();
      await settle();
      expect(w.seen).toHaveLength(2);
      expect(w.seen[1]).toEqual({ method: 'DELETE', path: '/me/push-token', authorization: 'Bearer ACCESS-SECRET-1', body: undefined });
    });

    it('a 401 or a network error on the delete does not sign the member back in or surface an error', async () => {
      const { createRootDeps } = await layoutFor('preview');
      const unhandled = vi.fn();
      process.on('unhandledRejection', unhandled);
      for (const fail of [() => new Response(JSON.stringify({ type: 'about:blank', title: 'x', status: 401, code: 'UNAUTHENTICATED' }), { status: 401, headers: { 'content-type': 'application/problem+json' } }), () => Promise.reject(new TypeError('offline'))]) {
        let failing = false;
        const w = wire(() => (failing ? fail() : new Response(null, { status: 204 })));
        const deps = createRootDeps(config, { native: phone(fakePush().push).native, now: () => new Date(START), fetch: w.fetch });
        deps.session.signIn(pair(1));
        await settle();
        failing = true;
        deps.session.signOut();
        await settle();
        expect(w.seen.map((c) => c.method)).toEqual(['POST', 'DELETE']);
        expect(deps.session.accessToken()).toBeUndefined();
      }
      process.off('unhandledRejection', unhandled);
      expect(unhandled).not.toHaveBeenCalled();
    });

    it('the T-1255 unbound entry is gone: nothing in the push path rejects with "Not available in this build yet"', async () => {
      const { createRootDeps } = await layoutFor('preview');
      const w = wire();
      const deps = createRootDeps(config, { native: phone(fakePush().push).native, now: () => new Date(START), fetch: w.fetch });
      deps.session.signIn(pair(1));
      await settle();
      await expect(deps.api.push.register(PUSH)).resolves.toBeUndefined();
    });
  });

  it('sign-in reaches Home even when push never answers or the registrar fails (push is not on the critical path)', async () => {
    const { RootLayoutView, createRootDeps } = await layoutFor('preview');
    for (const [push, pushRegistrar] of [
      [fakePush(() => new Promise<string>(() => undefined)).push, registrar().pushRegistrar],
      [fakePush(() => Promise.reject(new Error('nope'))).push, registrar().pushRegistrar],
      [fakePush().push, { register: () => Promise.reject(new Error('offline')), remove: () => Promise.reject(new Error('offline')) } satisfies PushRegistrar],
    ] as const) {
      const deps = withStoredAppearance(createRootDeps(config, { native: phone(push).native, pushRegistrar }));
      const router = memoryRouter('/');
      const { rerender, unmount } = render(<RootLayoutView deps={deps} router={router} segments={['(auth)', 'sign-in']} />);
      deps.session.signIn(pair(1));
      rerender(<RootLayoutView deps={deps} router={router} segments={['(auth)', 'sign-in']} />);
      expect(router.current()).toBe('/(tabs)/home');
      await settle();
      deps.session.signOut();
      rerender(<RootLayoutView deps={deps} router={router} segments={['(tabs)', 'home']} />);
      expect(router.current()).toBe('/(auth)/sign-in');
      unmount();
    }
  });
});

// T-1943 (TST-UX-001): no screen is left without a way out. Every route under app/ is named here with its way, so a new screen
// fails until someone decides it: `tab` is the first screen of a tab (the tab bar), `back` is the header's button, and `own` is a
// screen with no header back and no tab bar, on purpose, which the member leaves by the buttons it draws itself.
type WayOut = 'tab' | 'back' | 'own';
const WAYS: Record<string, WayOut> = {
  '(tabs)/home': 'tab', 'card/index': 'tab', 'club/index': 'tab', 'pay/index': 'tab', 'help/index': 'tab',
  '(auth)/kyc': 'back',
  'card/activate': 'back', 'card/controls': 'back', 'card/lost': 'back', 'card/physical': 'back',
  'club/esim': 'back', 'club/esim/install': 'back', 'club/esim/mine': 'back', 'club/esim/usage': 'back', 'club/orders': 'back',
  'connect/[id]': 'back', 'convert/index': 'back', 'fund/add-money': 'back', 'fund/auto-reload': 'back',
  'funder/billing': 'back', 'funder/controls': 'back', 'funder/family': 'back', 'funder/invite': 'back', 'funder/link-invite': 'back', 'funder/member': 'back', 'funder/plans': 'back',
  'help/case': 'back', 'help/cases': 'back', 'help/emergency': 'back',
  'pay/amount': 'back', 'pay/confirm': 'back', 'pay/inbox': 'back', 'pay/invites': 'back', 'pay/qr': 'back', 'pay/recipient': 'back', 'pay/request': 'back', 'pay/request-link': 'back', 'pay/split': 'back', 'pay/who': 'back',
  'payout/[id]': 'back', 'payout/index': 'back', 'payout/new': 'back',
  'per-diem/fee-authorization': 'back', 'per-diem/index': 'back',
  'settings/appearance': 'back', 'settings/assistants/index': 'back', 'settings/assistants/proposal': 'back', 'settings/close': 'back', 'settings/currency': 'back',
  'settings/funding-details': 'back', 'settings/funding-links': 'back', 'settings/index': 'back', 'settings/legal': 'back', 'settings/name': 'back', 'settings/notifications': 'back', 'settings/passkeys': 'back', 'settings/profile': 'back', 'settings/qualification': 'back', 'settings/referral': 'back', 'settings/sign-in-methods': 'back',
  'wallet/index': 'back', 'wallet/transaction': 'back',
  // Signing in, what is owed before the app, links from outside and the first-time choice: the card keeps these without a header back.
  '(auth)/sign-in': 'own', '(auth)/consent': 'own', '(auth)/profile': 'own', '(auth)/invite': 'own', '(auth)/join': 'own', '(auth)/link': 'own', intent: 'own',
  // Draws nothing: the guard sends the member on.
  index: 'own',
};

const APP = dirname(fileURLToPath(import.meta.url));
const walk = (dir: string): string[] => readdirSync(join(APP, dir), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name).replace(/\\/g, '/')]));
const ROUTES = walk('.')
  .filter((f) => f.endsWith('.tsx') && !f.endsWith('.test.tsx') && !/(^|\/)[_+]/.test(f) && /export default/.test(readFileSync(join(APP, f), 'utf8')))
  .map((f) => f.slice(0, -'.tsx'.length));
/** What expo-router's `useSegments` answers for a route file. */
const segmentsOf = (route: string) => route.split('/').filter((x) => x !== 'index');
const parentOf = (route: string) => TABS.find((x) => x.root === route.split('/')[0])?.href ?? '/(tabs)/home';

const session = { accessToken: 'at', refreshToken: 'rt', accessExpiresAt: '2026-11-01T09:10:00Z' };

/** An API where every call of a screen is loading, fails or is refused; the layout's own reads answer. */
type Reads = 'loading' | 'error' | 'refused';
async function apiFor(state: Reads) {
  const { ApiError } = await import('@zuz/sdk');
  const problem = (status: number, code: string) => new ApiError(status, { type: 'about:blank', title: code, status, code } as never);
  const answer = () =>
    state === 'loading' ? new Promise(() => undefined) : state === 'error' ? Promise.reject(problem(500, 'INTERNAL')) : Promise.reject(problem(422, 'LIMIT_EXCEEDED'));
  const group = (): unknown => new Proxy(answer, { get: (_t, k) => (k === 'then' ? undefined : group()) });
  const fixed: Record<string, unknown> = {
    status: { get: async () => ({ capabilities: { card: 'ok', fx: 'ok', p2p: 'ok', payouts: 'ok', wallet: 'ok' }, features: {} }) },
    preferences: { get: async () => ({ receiveCurrency: 'as_sent', theme: 'system' }) },
  };
  return new Proxy({}, { get: (_t, k: string) => (k === 'then' ? undefined : (fixed[k] ?? group())) });
}

async function mountRoute(route: string, state: Reads, opts: { signedIn?: boolean; params?: Record<string, string> } = {}) {
  const { RootLayoutView, createRootDeps } = await layoutFor('preview');
  const deps = createRootDeps(config);
  deps.api = (await apiFor(state)) as typeof deps.api;
  if (opts.signedIn !== false) deps.session.signIn(session);
  const segments = segmentsOf(route);
  const Page = ((await import(/* @vite-ignore */ join(APP, `${route}.tsx`))) as { default: ComponentType }).default;
  const router = memoryRouter(`/${segments.join('/')}`);
  const view = render(
    <RootLayoutView deps={deps} router={router} segments={segments} params={opts.params ?? {}}>
      <Page />
    </RootLayoutView>,
  );
  await act(async () => undefined);
  await act(async () => undefined);
  return { router, view, deps };
}

describe('every screen has a way out (T-1943)', () => {
  it('the table names every route, and only routes', () => {
    expect(Object.keys(WAYS).sort()).toEqual([...ROUTES].sort());
  });

  describe.each(['loading', 'error', 'refused'] as const)('with its reads %s', (state) => {
    it.each(Object.entries(WAYS).filter(([, way]) => way === 'back'))('%s has the header back, which leads to its tab or Home with nothing behind', async (route) => {
      const { router } = await mountRoute(route, state);
      const back = screen.getByTestId('screen-back');
      expect(back.getAttribute('aria-label')).toBe(COPY_EN['common.back']);
      expect(back.getAttribute('aria-disabled')).not.toBe('true');
      expect(screen.queryByTestId('tab-bar')).toBeNull();
      // Some screens went on by themselves once their reads answered.
      const before = router.current();
      fireEvent.click(back);
      // A confirm sheet with nothing to send has said it leads Home (T-1957).
      expect(router.history, before).toEqual([route === 'pay/confirm' ? '/(tabs)/home' : parentOf(route)]);
    });

    it.each(Object.entries(WAYS).filter(([, way]) => way === 'tab'))('%s has the tab bar and no header back', async (route) => {
      await mountRoute(route, state);
      expect(screen.getByTestId('tab-bar')).toBeTruthy();
      expect(screen.queryByTestId('screen-back')).toBeNull();
    });

    it.each(Object.entries(WAYS).filter(([, way]) => way === 'own'))('%s has neither', async (route) => {
      await mountRoute(route, state, { signedIn: route !== '(auth)/sign-in' });
      expect(screen.queryByTestId('tab-bar')).toBeNull();
      expect(screen.queryByTestId('screen-back')).toBeNull();
    });
  });

  // The header is drawn by `Screen`, so a view that returns it in every branch has its way out in every state, the ready ones too.
  it('every branch of every screen view returns a Screen', () => {
    const others: string[] = [];
    for (const route of ROUTES.filter((r) => r !== 'index')) {
      const source = ts.createSourceFile(route, readFileSync(join(APP, `${route}.tsx`), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
      let views = 0;
      const returned = (e: ts.Expression | undefined): void => {
        if (!e) return void others.push(`${route}: nothing`);
        if (ts.isParenthesizedExpression(e)) return returned(e.expression);
        if (ts.isConditionalExpression(e)) return (returned(e.whenTrue), returned(e.whenFalse));
        const tag = ts.isJsxElement(e) ? e.openingElement.tagName.getText() : ts.isJsxSelfClosingElement(e) ? e.tagName.getText() : undefined;
        // `WithdrawOnly` is the fee authorization's other view; it returns a Screen whenever its mode is chosen.
        if (tag !== 'Screen' && tag !== 'WithdrawOnly' && !tag?.endsWith('View')) others.push(`${route}: ${e.getText().slice(0, 60)}`);
      };
      const returns = (node: ts.Node): void => {
        if (ts.isReturnStatement(node)) return returned(node.expression);
        if (!ts.isFunctionLike(node)) ts.forEachChild(node, returns);
      };
      for (const s of source.statements) {
        if (ts.isFunctionDeclaration(s) && s.body && /(View|Screen)$/.test(s.name?.text ?? '') && s.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) {
          views += 1;
          ts.forEachChild(s.body, returns);
        }
      }
      expect(views, route).toBeGreaterThan(0);
    }
    expect(others).toEqual([]);
  });

  it('the screens without a header back keep their own buttons', async () => {
    await mountRoute('intent', 'loading');
    expect(screen.getByTestId('intent-skip')).toBeTruthy();
    cleanup();
    await mountRoute('(auth)/consent', 'error');
    expect(screen.getByTestId('consent-sign-out')).toBeTruthy();
    cleanup();
    await mountRoute('(auth)/sign-in', 'loading', { signedIn: false });
    expect(screen.getByTestId('signin-passkey')).toBeTruthy();
  });

  // T-1949: these three keep no header back, so each draws its own way out while it loads and after a failed read.
  it.each(['invite', 'join', 'link'])('(auth)/%s offers "Not now" while loading and after an error, and it leads Home', async (name) => {
    for (const state of ['loading', 'error'] as const) {
      const { router } = await mountRoute(`(auth)/${name}`, state, { params: { token: 'tok-1234567890abcdef' } });
      fireEvent.click(screen.getByTestId(`${name}-leave`));
      expect(router.history, state).toEqual(['/(tabs)/home']);
      cleanup();
    }
  });

  it('signed out, the identity check has no header back', async () => {
    await mountRoute('(auth)/kyc', 'error', { signedIn: false });
    expect(screen.queryByTestId('screen-back')).toBeNull();
  });
});

/** A screen stack over the memory router: the top address decides what is drawn, as expo-router's Slot does. */
async function stack(history: string[], build: () => Promise<Record<string, ComponentType>>) {
  const { RootLayoutView, createRootDeps } = await layoutFor('preview');
  const { createStore, useStore } = await import('../src/model.ts');
  const screens = await build();
  const deps = withTabReads(withStoredAppearance(createRootDeps(config)), { card: 'ok', p2p: 'ok', features: { 'esim.airalo': true } }).deps;
  deps.session.signIn(session);
  const router = memoryRouter(history[0]);
  for (const h of history.slice(1)) router.push(h);
  const moved = createStore(0);
  const step =
    <A extends unknown[]>(go: (...a: A) => void) =>
    (...a: A) => {
      go(...a);
      moved.set((n) => n + 1);
    };
  const live = { ...router, push: step(router.push), replace: step(router.replace), back: step(router.back), finish: step(router.finish) };
  const segments = () => router.current().split('?')[0]!.split('/').filter(Boolean);
  function App() {
    useStore(moved);
    const Page = screens[router.current().split('?')[0]!];
    return (
      <RootLayoutView deps={deps} router={live} segments={segments()}>
        {Page ? <Page /> : null}
      </RootLayoutView>
    );
  }
  render(<App />);
  await act(async () => undefined);
  return { router };
}

/** A model that holds one state and ignores what it is asked to do. */
async function still(state: object, extra: object = {}) {
  const { createStore } = await import('../src/model.ts');
  const own: Record<string, unknown> = { store: createStore(state), lateWords: () => [], ...extra };
  return new Proxy(own, { get: (t, k: string) => (k in t ? t[k] : k === 'then' ? undefined : () => undefined) }) as never;
}

/** T-1959: what the request and split screens also read of the pay model. */
const asked = async () => ({ asks: (await import('../src/model.ts')).createStore({}), landed: () => false, unanswered: () => false });

const money = (minor: bigint, currency: 'ILS' | 'USD' = 'ILS') => ({ minor, currency });
const wire = (minor: string, currency = 'ILS') => ({ minor, currency });
const sheet = (over: object) => ({
  amountText: '50', currency: 'ILS', recipient: 'r', note: '', busy: false, needsStepUp: false,
  who: { enabled: false, collected: false, name: '', organizations: { status: 'idle', items: [] } },
  context: { enabled: false, israelConnection: '' }, ...over,
});

describe('a finished flow has one way out: Done and the header back are the same (T-1943)', () => {
  const HOME = '/(tabs)/home';
  const FLOWS: [name: string, history: string[], done: string | undefined, to: string, page: () => Promise<ComponentType>][] = [
    ['send, answered', [HOME, '/pay', '/pay/amount', '/pay/confirm'], 'flow-done', HOME, async () => {
      const { ConfirmView } = await import('./pay/confirm.tsx');
      const model = await still(sheet({ result: { id: 't', state: 'settled', amount: wire('5000'), received: wire('5000') } }), { loadContext: async () => undefined });
      return () => <ConfirmView model={model} />;
    }],
    ['send, held', [HOME, '/pay/confirm'], 'flow-done', HOME, async () => {
      const { ConfirmView } = await import('./pay/confirm.tsx');
      const model = await still(sheet({ result: { id: 't', state: 'pending_hold', amount: wire('5000') } }), { loadContext: async () => undefined });
      return () => <ConfirmView model={model} />;
    }],
    ['send, nothing to send', [HOME, '/pay/confirm'], 'flow-done', HOME, async () => {
      const { ConfirmView } = await import('./pay/confirm.tsx');
      const model = await still(sheet({ amountText: '' }), { loadContext: async () => undefined });
      return () => <ConfirmView model={model} />;
    }],
    ['request, sent', [HOME, '/pay', '/pay/request'], 'flow-done', HOME, async () => {
      const { RequestView } = await import('./pay/request.tsx');
      const model = await still({ recipient: 'r', amountText: '50', note: '', busy: false, sent: true }, await asked());
      return () => <RequestView model={model} />;
    }],
    ['split, made', [HOME, '/pay', '/pay/split'], 'flow-done', HOME, async () => {
      const { SplitView } = await import('./pay/split.tsx');
      const model = await still({ currency: 'ILS', busy: false, split: { totalText: '', participants: [], created: [] } }, await asked());
      return () => <SplitView model={model} />;
    }],
    ['add money, receipt', [HOME, '/fund/add-money'], 'flow-done', HOME, async () => {
      const { AddMoneyView } = await import('./fund/add-money.tsx');
      const model = await still({ mode: 'ready', currency: 'USD', purse: 'USD', amountText: '', members: [], busy: false, method: 'card', methods: ['card'], receipt: { paid: money(100n, 'USD'), credited: money(100n, 'USD'), state: 'settled' } });
      return () => <AddMoneyView model={model} />;
    }],
    ['convert, done', [HOME, '/convert'], 'flow-done', HOME, async () => {
      const { ConvertView } = await import('./convert/index.tsx');
      const model = await still({ mode: 'ready', from: 'USD', amountText: '', accounts: [], busy: false, result: {} });
      return () => <ConvertView model={model} />;
    }],
    ['card activated', [HOME, '/card', '/card/activate'], 'flow-done', '/card', async () => {
      const { ActivateCardView } = await import('./card/activate.tsx');
      const model = await still({ mode: 'ready', cards: [], busy: false, last4: '', notice: 'card.activate.done' }, { selected: () => undefined });
      return () => <ActivateCardView model={model} />;
    }],
    ['card reported', [HOME, '/card', '/card/lost'], 'flow-done', '/card', async () => {
      const { LostCardView } = await import('./card/lost.tsx');
      const model = await still({ mode: 'ready', busy: false, notice: 'card.lost.done' }, { selected: () => undefined });
      return () => <LostCardView model={model} />;
    }],
    ['physical card ordered', [HOME, '/card', '/card/physical'], 'physical-back', '/card', async () => {
      const { PhysicalCardView } = await import('./card/physical.tsx');
      const model = await still({ mode: 'ready', busy: false, notice: 'card.physical.ordered', cards: [], address: { country: 'IL' }, physicalOn: true });
      return () => <PhysicalCardView model={model} />;
    }],
    ['account closed', [HOME, '/settings/close'], 'flow-done', HOME, async () => {
      const { CloseView } = await import('./settings/close.tsx');
      const model = await still({ closure: { state: 'closed', balances: [], refunds: [] } });
      return () => <CloseView model={model} />;
    }],
    ['eSIM being prepared', [HOME, '/club', '/club/esim/install'], 'flow-done', '/club', async () => {
      const { EsimInstallView } = await import('./club/esim/install.tsx');
      const model = await still({ copied: false });
      return () => <EsimInstallView model={model} />;
    }],
    ['eSIM ready to install', [HOME, '/club', '/club/esim/install'], undefined, '/club', async () => {
      const { EsimInstallView } = await import('./club/esim/install.tsx');
      const model = await still({ copied: false, install: { lpa: 'LPA:1$a$b', oneTap: false, steps: 'install.lpa.label' } });
      return () => <EsimInstallView model={model} />;
    }],
    ['funder invite, sent', [HOME, '/funder/family', '/funder/invite'], 'flow-done', '/funder/family', async () => {
      const { FunderInviteView } = await import('./funder/invite.tsx');
      const model = await still({ mode: 'ready', busy: false, notice: 'funder.invite.sent', problems: [], sent: [], form: { memberName: '', kind: 'phone', contact: '' } });
      return () => <FunderInviteView model={model} />;
    }],
    ['identity check', [HOME, '/(auth)/kyc'], 'kyc-leave', HOME, async () => {
      const { KycView } = await import('./(auth)/kyc.tsx');
      const model = await still({ mode: 'error', busy: false, reasons: [] });
      return () => <KycView model={model} />;
    }],
    ['pay-out just asked for', [HOME, '/payout', '/payout/p1?from=new'], 'flow-done', HOME, async () => {
      const { ParamsProvider } = await import('../src/navigation.ts');
      const { default: Detail } = await import('./payout/[id].tsx');
      return () => (
        <ParamsProvider value={{ id: 'p1', from: 'new' }}>
          <Detail />
        </ParamsProvider>
      );
    }],
  ];

  it.each(FLOWS)('%s', async (_name, history, done, to, page) => {
    const at = history[history.length - 1]!.split('?')[0]!;
    for (const way of done ? [done, 'screen-back'] : ['screen-back']) {
      const { router } = await stack(history, async () => ({ [at]: await page() }));
      expect(screen.queryByTestId('tab-bar')).toBeNull();
      await act(async () => void fireEvent.click(screen.getByTestId(way)));
      // Nothing of the flow is behind.
      expect(router.history, way).toEqual([to]);
      cleanup();
    }
  });

  it('a send on its way turns the header back off', async () => {
    const { router } = await stack(['/pay', '/pay/amount', '/pay/confirm'], async () => {
      const { ConfirmView } = await import('./pay/confirm.tsx');
      const model = await still(sheet({ busy: true }), { loadContext: async () => undefined });
      return { '/pay/confirm': () => <ConfirmView model={model} /> };
    });
    const back = screen.getByTestId('screen-back');
    expect(back.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(back);
    expect(router.history).toEqual(['/pay', '/pay/amount', '/pay/confirm']);
  });

  it('leaving the confirm sheet with the header back goes one step back and closes the sheet, as the phone\'s back does', async () => {
    const closeConfirm = vi.fn();
    const { router } = await stack(['/pay', '/pay/amount', '/pay/confirm'], async () => {
      const { ConfirmView } = await import('./pay/confirm.tsx');
      const model = await still(sheet({}), { loadContext: async () => undefined, closeConfirm });
      return { '/pay/confirm': () => <ConfirmView model={model} /> };
    });
    expect(closeConfirm).not.toHaveBeenCalled();
    await act(async () => void fireEvent.click(screen.getByTestId('screen-back')));
    expect(router.history).toEqual(['/pay', '/pay/amount']);
    expect(closeConfirm).toHaveBeenCalledTimes(1);
  });
});

// T-1943: back waits while a write is out, and only then. Every writing screen with a back button is mounted as it stands when ready
// (and empty, where it has such a state), then in each of its writes, then in each read behind a button that also waits.
type Patch = Record<string, unknown>;
interface Held {
  view: () => Promise<ComponentType<{ model: never }>>;
  ready: Patch;
  empty?: Patch;
  extra?: () => Promise<object> | object;
  writes: Record<string, Patch>;
  reads?: Record<string, Patch>;
  props?: Record<string, unknown>;
}
const card = { id: 'c', type: 'virtual', status: 'active', last4: '0003', controls: { atm: true, online: true, agentPurchases: { mode: 'off' }, blockedMccs: [] }, lockedByFunder: [], tokens: [] };
const cardModel = { selected: () => card };
const inviteForm = { memberName: '', kind: 'phone', contact: '+972' };
const view = <T,>(load: () => Promise<T>, name: keyof T) => async () => (await load())[name] as ComponentType<{ model: never }>;
const payForm = { currency: 'ILS', amountText: '50', recipient: 'r', note: '', busy: false };

/** A pay model with nothing to say, for a screen that draws its notice beside its own model. */
const idle = {};
const quietPay = { store: { get: () => idle, subscribe: () => () => undefined }, diemOpen: () => () => undefined, leave: () => undefined };

const HELD: [route: string, at: string, screen: Held][] = [
  ['pay/confirm', '/pay/confirm', { view: view(() => import('./pay/confirm.tsx'), 'ConfirmView'), ready: sheet({}), extra: () => ({ loadContext: async () => undefined }), writes: { 'a send': { busy: true } } }],
  ['pay/recipient', '/pay/recipient', { view: view(() => import('./pay/recipient.tsx'), 'RecipientView'), ready: { ...payForm, canInvite: true }, writes: { 'an invite': { busy: true } } }],
  ['pay/request', '/pay/request', { view: view(() => import('./pay/request.tsx'), 'RequestView'), ready: payForm, extra: asked, writes: { 'a request': { busy: true } } }],
  ['pay/split', '/pay/split', { view: view(() => import('./pay/split.tsx'), 'SplitView'), ready: { ...payForm, split: { totalText: '10', participants: ['p'] } }, extra: asked, writes: { 'a split': { busy: true } } }],
  ['pay/inbox', '/pay/inbox', { view: view(() => import('./pay/inbox.tsx'), 'InboxView'), ready: { mode: 'ready', busy: false, requests: [{ id: 'q', status: 'open', payerPartyId: 'm', requesterPartyId: 'o', amount: wire('100'), expiresAt: '2026-11-02T00:00:00Z' }] }, empty: { requests: [] }, props: { me: 'm' }, writes: { 'paying, declining or cancelling a request': { busy: true } } }],
  ['pay/invites', '/pay/invites', { view: view(() => import('./pay/invites.tsx'), 'InvitesView'), ready: { mode: 'ready', items: [], off: false, busy: false }, props: { pay: quietPay }, writes: { 'a claim on its way': { busy: true } } }],
  ['pay/request-link', '/pay/request-link', { view: view(() => import('./pay/request-link.tsx'), 'RequestLinkView'), ready: { loaded: true, off: false, links: [], currency: 'ILS', amountText: '1', note: '', busy: false }, writes: { 'making or cancelling a link': { busy: true } } }],
  ['fund/add-money', '/fund/add-money', {
    view: view(() => import('./fund/add-money.tsx'), 'AddMoneyView'),
    ready: { mode: 'ready', currency: 'USD', purse: 'USD', amountText: '1', members: [], busy: false, sending: false, method: 'card', methods: ['card'] },
    writes: { 'a load on its way': { busy: true, sending: true } },
    reads: { 'a quote': { busy: true }, 'a pending payment being checked': { busy: true, pending: { url: 'https://pay.example' } }, 'a held payment being checked': { busy: true, held: { amount: money(100n, 'USD'), restored: true } } },
  }],
  ['fund/auto-reload', '/fund/auto-reload', { view: view(() => import('./fund/auto-reload.tsx'), 'AutoReloadView'), ready: { mode: 'ready', purse: 'USD', accounts: [], thresholdText: '', targetText: '', method: 'card', savedMethods: [], enabled: false, busy: false }, writes: { 'saving the rule': { busy: true } } }],
  ['convert/index', '/convert', { view: view(() => import('./convert/index.tsx'), 'ConvertView'), ready: { mode: 'ready', from: 'USD', amountText: '1', accounts: [], busy: false }, writes: { 'a conversion': { busy: true, converting: true } }, reads: { 'a quote': { busy: true } } }],
  ['payout/new', '/payout/new', { view: view(() => import('./payout/new.tsx'), 'NewPayoutView'), ready: { mode: 'ready', form: { holderName: '', iban: '', amountText: '', reference: '' }, errors: {}, busy: false, review: { holderName: 'n', iban: 'i', reference: 'r', amount: money(100n) } }, extra: () => ({ warnings: () => [] }), writes: { 'a payout': { busy: true } } }],
  ['card/activate', '/card/activate', { view: view(() => import('./card/activate.tsx'), 'ActivateCardView'), ready: { mode: 'ready', cards: [{ ...card, type: 'physical', status: 'inactive' }], last4: '0003', busy: false }, extra: () => cardModel, writes: { 'an activation': { busy: true } } }],
  ['card/controls', '/card/controls', { view: view(() => import('./card/controls.tsx'), 'CardControlsView'), ready: { mode: 'ready', cards: [card], busy: false }, extra: () => cardModel, writes: { 'a control': { busy: true } } }],
  ['card/lost', '/card/lost', { view: view(() => import('./card/lost.tsx'), 'LostCardView'), ready: { mode: 'ready', cards: [card], busy: false }, extra: () => cardModel, writes: { 'a report or a freeze': { busy: true } } }],
  ['card/physical', '/card/physical', {
    view: view(() => import('./card/physical.tsx'), 'PhysicalCardView'),
    ready: { mode: 'ready', physicalOn: true, cards: [], busy: false, address: { name: '', line1: '', line2: '', city: '', region: '', postalCode: '', country: 'IL' } },
    writes: { 'an order': { busy: true, orderKey: 'k' } },
    reads: { 'the cards read again': { busy: true, error: 'card.physical.unread' } },
  }],
  ['club/esim', '/club/esim', { view: view(() => import('./club/esim.tsx'), 'EsimPlansView'), ready: { status: 'ready', plans: [], busy: false, checkout: { plan: { sku: 's', title: 'p', price: money(100n, 'USD') }, total: money(100n, 'USD'), creditApplied: false } }, writes: { 'a purchase': { busy: true } } }],
  ['funder/billing', '/funder/billing', { view: view(() => import('./funder/billing.tsx'), 'BillingView'), ready: { mode: 'ready', rows: [], busy: false }, empty: { mode: 'empty' }, writes: { 'a cancellation': { busy: true } } }],
  ['funder/controls', '/funder/controls', { view: view(() => import('./funder/controls.tsx'), 'FunderControlsView'), ready: { mode: 'ready', card, busy: false }, writes: { 'a control': { busy: true } } }],
  ['funder/family', '/funder/family', { view: view(() => import('./funder/family.tsx'), 'FamilyView'), ready: { mode: 'ready', shown: 'USD', members: [], invited: [{ inviteId: 'i', name: 'n' }], busy: false }, empty: { mode: 'empty' }, writes: { 'a resend': { busy: true } } }],
  ['funder/invite', '/funder/invite', { view: view(() => import('./funder/invite.tsx'), 'FunderInviteView'), ready: { mode: 'ready', form: inviteForm, sent: [], busy: false, problems: [] }, writes: { 'an invite sent, resent or cancelled': { busy: true } } }],
  ['funder/link-invite', '/funder/link-invite', { view: view(() => import('./funder/link-invite.tsx'), 'LinkInviteView'), ready: { mode: 'ready', form: inviteForm, open: [], busy: false, problems: [], needsVerify: false }, writes: { 'an invite sent or cancelled': { busy: true } } }],
  ['funder/plans', '/funder/plans', { view: view(() => import('./funder/plans.tsx'), 'FunderPlansView'), ready: { mode: 'ready', market: 'US', plans: [], verified: true, cardSaved: false, busy: false, savingCard: false }, writes: { 'saving a card': { busy: true, savingCard: true } }, reads: { 'another market being read': { busy: true } } }],
  ['help/case', '/help/case', { view: view(() => import('./help/case.tsx'), 'CaseView'), ready: { status: 'ready', thread: { kind: 'help', state: 'open', messages: [] }, writable: true, text: 'a', sending: false }, extra: () => ({ canReply: () => true }), writes: { 'a reply': { sending: true } } }],
  ['help/cases', '/help/cases', { view: view(() => import('./help/cases.tsx'), 'CasesView'), ready: { status: 'ready', items: [], writable: true, form: true, kind: 'help', text: 'a', sending: false, loadingMore: false }, empty: { form: false }, writes: { 'a new request': { sending: true } }, reads: { 'load more': { form: false, nextCursor: 'n', loadingMore: true } } }],
  ['per-diem/index', '/per-diem', {
    view: view(() => import('./per-diem/index.tsx'), 'PerDiemView'),
    ready: { mode: 'ready', month: '2026-11', canNext: false, truncated: false, card: 'active', rows: [], busy: false, needsStepUp: false, funderBusy: false, funderNeedsStepUp: false, account: { balance: money(0n), available: money(0n) }, totals: { in: money(0n), out: money(0n) } },
    writes: { 'freezing the card': { busy: true }, 'naming or removing the funder': { funderBusy: true } },
  }],
  ['per-diem/fee-authorization', '/per-diem/fee-authorization', { view: view(() => import('./per-diem/fee-authorization.tsx'), 'FeeAuthorizationView'), ready: { mode: 'ready', shown: 'en', agreed: false, busy: false, placeholder: false, canAuthorize: false, confirmingRevoke: false, changed: false }, writes: { 'a grant or a revocation': { busy: true } } }],
  ['settings/appearance', '/settings/appearance', { view: view(() => import('./settings/appearance.tsx'), 'AppearanceView'), ready: { status: 'ready', theme: 'system', saving: false }, writes: { 'saving the choice': { saving: true } } }],
  ['settings/currency', '/settings/currency', { view: view(() => import('./settings/currency.tsx'), 'CurrencyView'), ready: { status: 'ready', receiveCurrency: 'as_sent', saving: false }, writes: { 'saving the choice': { saving: true } } }],
  ['settings/name', '/settings/name', { view: view(() => import('./settings/name.tsx'), 'NameView'), ready: { status: 'ready', firstName: 'A', lastName: 'B', saving: false, problems: [] }, writes: { 'saving the name': { saving: true } } }],
  ['settings/notifications', '/settings/notifications', { view: view(() => import('./settings/notifications.tsx'), 'NotificationsView'), ready: { status: 'ready', busy: [], prefs: { effectiveLanguage: 'en', quietHours: null, optOut: [] } }, writes: { 'saving a choice': { busy: ['quiet'] } } }],
  ['settings/qualification', '/settings/qualification', { view: view(() => import('./settings/qualification.tsx'), 'QualificationView'), ready: { phase: 'ready', standing: { status: null }, busy: false, needsProfile: false, failed: false }, writes: { 'asking for a review': { busy: true } } }],
  ['settings/referral', '/settings/referral', { view: view(() => import('./settings/referral.tsx'), 'ReferralView'), ready: { status: 'ready', code: null, signUps: 0, verified: 0, firstTransfer: 0, confirming: false, busy: false }, writes: { 'making or replacing a code': { busy: true } } }],
  ['settings/profile', '/settings/profile', { view: view(() => import('./(auth)/profile.tsx'), 'ProfileView'), ready: { mode: 'ready', program: '', israelConnection: '', busy: false, canSkip: false }, extra: () => ({ canContinue: () => true }), props: { context: 'settings' }, writes: { 'saving the profile': { busy: true } } }],
  ['settings/close', '/settings/close', { view: view(() => import('./settings/close.tsx'), 'CloseView'), ready: { mode: 'ready', busy: false, needsStepUp: false, closure: { state: 'open', balances: [], refunds: [] } }, writes: { 'closing the account': { busy: true } } }],
  ['settings/funding-details', '/settings/funding-details', { view: view(() => import('./settings/funding-details.tsx'), 'FundingDetailsView'), ready: { status: 'ready', firstName: 'A', lastName: 'B', email: 'a@b.test', day: '', month: '', year: '', saving: false, problems: [] }, writes: { 'saving the details': { saving: true } } }],
  ['settings/funding-links', '/settings/funding-links', { view: view(() => import('./settings/funding-links.tsx'), 'FundingLinksView'), ready: { mode: 'ready', funders: [], funded: [] }, writes: { 'ending a link': { busy: 'l' } } }],
  ['settings/sign-in-methods', '/settings/sign-in-methods', { view: view(() => import('./settings/sign-in-methods.tsx'), 'SignInMethodsView'), ready: { mode: 'ready', methods: [], busy: false, hasBrowser: true }, writes: { 'adding or removing a method': { busy: true } }, reads: { 'the provider\'s page open, which leaving ends': { adding: 'google', methods: [{ provider: 'google', linked: false }] } } }],
  ['settings/passkeys', '/settings/passkeys', { view: view(() => import('./settings/passkeys.tsx'), 'PasskeysView'), ready: { passkeys: { mode: 'ready', items: [] }, devices: { mode: 'ready', items: [] }, canAdd: true, adding: false, busy: false, reading: false }, writes: { 'removing a passkey or signing a device out': { busy: true }, 'adding a passkey': { adding: true } }, reads: { 'the lists read again': { reading: true } } }],
  ['settings/assistants/index', '/settings/assistants', { view: view(() => import('./settings/assistants/index.tsx'), 'AssistantsView'), ready: { status: 'ready', grants: [], activity: {} }, writes: { 'revoking a grant': { grants: [{ id: 'g', clientName: 'c', clientId: 'x', scopes: [], createdAt: '2026-11-01T00:00:00Z', revoking: true }] } } }],
  ['settings/assistants/proposal', '/settings/assistants/proposal', { view: view(() => import('./settings/assistants/proposal.tsx'), 'ProposalView'), ready: { mode: 'ready', items: [], busy: false, needsStepUp: false }, extra: () => ({ load: async () => undefined }), writes: { 'approving or declining': { busy: true } } }],
  ['connect/[id]', '/connect/x', { view: view(() => import('./connect/[id].tsx'), 'ConnectView'), ready: { mode: 'ready', busy: false, needsStepUp: false, kept: [], request: { client: { name: 'n' }, scopes: [] } }, writes: { 'connecting or declining': { busy: true } } }],
];

async function mountHeld(at: string, held: Held, patch: Patch) {
  let model: never;
  const out = await stack(['/(tabs)/home', at], async () => {
    const View = await held.view();
    model = await still({ ...held.ready, ...patch }, (await held.extra?.()) ?? {});
    return { [at]: () => <View model={model} {...held.props} /> };
  });
  return out.router;
}
const off = () => screen.getByTestId('screen-back').getAttribute('aria-disabled') === 'true';

describe('back waits while a write is out, and only then (T-1943)', () => {
  it.each(HELD)('%s: on when ready, off during each write, on during each read', async (_route, at, held) => {
    for (const [name, patch] of [['ready', {}], ...(held.empty ? [['empty', held.empty] as const] : []), ...Object.entries(held.reads ?? {})] as const) {
      await mountHeld(at, held, patch);
      expect(off(), name).toBe(false);
      cleanup();
    }
    for (const [name, patch] of Object.entries(held.writes)) {
      const router = await mountHeld(at, held, patch);
      expect(off(), name).toBe(true);
      fireEvent.click(screen.getByTestId('screen-back'));
      expect(router.history, name).toEqual(['/(tabs)/home', at]);
      cleanup();
    }
  });

  /** The real screen over an API that answers these reads and leaves the rest out. */
  async function mountData(route: string, groups: Record<string, unknown>, params: Record<string, string> = {}) {
    const { RootLayoutView, createRootDeps } = await layoutFor('preview');
    const deps = withTabReads(withStoredAppearance(createRootDeps(config)), { card: 'ok', p2p: 'ok', features: {} }).deps;
    deps.api = { ...deps.api, ...groups } as typeof deps.api;
    deps.session.signIn(session);
    const Page = ((await import(/* @vite-ignore */ join(APP, `${route}.tsx`))) as { default: ComponentType }).default;
    const segments = segmentsOf(route);
    render(
      <RootLayoutView deps={deps} router={memoryRouter(`/${segments.join('/')}`)} segments={segments} params={params}>
        <Page />
      </RootLayoutView>,
    );
    await act(async () => undefined);
  }
  const payout = { id: 'p', amount: wire('100'), state: 'scheduled', cancellable: true, createdAt: '2026-11-01T00:00:00Z', payee: { name: 'n', ibanLast4: '0000' }, reference: 'r' };
  const never = () => new Promise(() => undefined);

  it('payout/[id]: a cancel on its way holds back', async () => {
    await mountData('payout/[id]', { payouts: { get: async () => payout, cancel: never } }, { id: 'p' });
    expect(off()).toBe(false);
    await act(async () => void fireEvent.click(screen.getByTestId('payout-cancel')));
    expect(off()).toBe(false);
    await act(async () => void fireEvent.click(screen.getByTestId('payout-cancel-yes')));
    expect(off()).toBe(true);
  });

  it('wallet/transaction: taking back a payment on hold holds back until it is answered, and the rows read again do not', async () => {
    const row = { id: 'row', kind: 'p2p', direction: 'out', amount: wire('100'), at: '2026-11-01T00:00:00Z', state: 'pending', transferId: 't', holdReleasesAt: '2999-01-01T00:00:00Z' };
    let answer!: (v: unknown) => void;
    let reading = false;
    const wallet = {
      listAccounts: () => (reading ? never() : Promise.resolve({ items: [{ id: 'a', currency: 'ILS', settled: wire('100'), holds: wire('100'), available: wire('0') }] })),
      listTransactions: () => (reading ? never() : Promise.resolve({ items: [row] })),
    };
    const none = new Proxy({}, { get: () => () => Promise.reject(new Error('off')) });
    const others = Object.fromEntries(['kyc', 'cards', 'status', 'proposals', 'displayName', 'recipientProfile', 'referral', 'qualification', 'perDiem', 'signInMethods'].map((k) => [k, none]));
    await mountData('wallet/transaction', { ...others, wallet, pay: { cancelTransfer: () => new Promise((r) => (answer = r)) } }, { id: 'row', account: 'a' });
    await act(async () => void (await new Promise((r) => setTimeout(r, 0))));
    expect(off()).toBe(false);
    await act(async () => void fireEvent.click(screen.getByTestId('tx-cancel')));
    expect(off()).toBe(false);
    await act(async () => void fireEvent.click(screen.getByTestId('tx-cancel-yes')));
    expect(off()).toBe(true);
    reading = true;
    await act(async () => answer({ id: 't', state: 'cancelled' }));
    expect(off()).toBe(false);
  });

  it('payout/index and wallet: load more holds nothing, and an empty list has its way out', async () => {
    let calls = 0;
    await mountData('payout/index', { payouts: { list: () => (calls++ ? never() : Promise.resolve({ items: [payout], nextCursor: 'n' })) } });
    await act(async () => void fireEvent.click(screen.getByTestId('payout-more')));
    expect([calls, off()]).toEqual([2, false]);
    cleanup();
    await mountData('payout/index', { payouts: { list: async () => ({ items: [] }) } });
    expect(off()).toBe(false);
    cleanup();
    await stack(['/(tabs)/home', '/wallet'], async () => {
      const { WalletView } = await import('./wallet/index.tsx');
      const model = await still({ mode: 'ready', accounts: [], transactions: {}, cursors: { a: 'n' }, busy: true, query: '', filter: 'all' }, { load: async () => undefined, groups: () => [] });
      return { '/wallet': () => <WalletView model={model} accountId="a" /> };
    });
    expect(off()).toBe(false);
  });
});

describe('the back button and the phone (T-1943)', () => {
  afterEach(() => Object.assign(safe, { top: 0, bottom: 0 }));

  it('the app asks expo-router whether anything is behind', async () => {
    const { bindRouter } = await layoutFor('preview');
    for (const behind of [true, false]) expect(bindRouter({ canGoBack: () => behind } as never).canGoBack()).toBe(behind);
  });

  it('the tab bar is on a tab\'s first screen only', async () => {
    const { RootLayoutView, createRootDeps } = await layoutFor('preview');
    const deps = withTabReads(withStoredAppearance(createRootDeps(config)), { card: 'ok', p2p: 'ok', features: { 'esim.airalo': true } }).deps;
    deps.session.signIn(session);
    for (const [segments, shown] of [[['(tabs)', 'home'], true], [['card'], true], [['club'], true], [['pay'], true], [['help'], true], [['card', 'controls'], false], [['pay', 'amount'], false], [['help', 'cases'], false]] as const) {
      render(<RootLayoutView deps={deps} router={memoryRouter('/')} segments={segments} />);
      await act(async () => undefined);
      expect(screen.queryByTestId('tab-bar') !== null, segments.join('/')).toBe(shown);
      cleanup();
    }
  });

  it('the screen above the tab bar is told so: the home bar is padded once, by the bar', async () => {
    Object.assign(safe, { top: 47, bottom: 34 });
    await mountRoute('help/index', 'loading');
    expect(getComputedStyle(screen.getByTestId('tab-bar')).paddingBottom).toBe('34px');
    expect(Array.from(document.body.querySelectorAll('div')).filter((el) => parseFloat(getComputedStyle(el).paddingBottom) >= 34)).toEqual([screen.getByTestId('tab-bar')]);
  });

  it('under a notice the keyboard is measured from the screen\'s own top', async () => {
    const { RootLayoutView, createRootDeps } = await layoutFor('preview');
    const { Screen } = await import('../src/components/Screen.tsx');
    const deps = withStoredAppearance(createRootDeps(config));
    deps.session.signIn(session);
    let receive: (url: string) => void = () => undefined;
    deps.linkBase = 'https://links.example';
    deps.urls = { initial: async () => undefined, subscribe: (l) => ((receive = l), () => undefined) };
    deps.scrubUrl = () => undefined;
    deps.api = { ...deps.api, kyc: { ...deps.api.kyc, status: async () => ({ tier: 'T1', status: 'pending' }) } } as typeof deps.api;
    render(
      <RootLayoutView deps={deps} router={memoryRouter('/')} segments={['help', 'cases']}>
        <Screen title="t">x</Screen>
      </RootLayoutView>,
    );
    await act(async () => undefined);
    const layout = (height: number) => {
      const top = screen.getByTestId('screen-top') as HTMLElement & { __reactLayoutHandler: (e: unknown) => void };
      act(() => top.__reactLayoutHandler({ nativeEvent: { layout: { x: 0, y: 0, width: 390, height } } }));
    };
    layout(0);
    expect(keyboard.offset).toBe(0);
    await act(async () => receive(`https://links.example/r#${'a'.repeat(43)}`));
    layout(61);
    expect(keyboard.offset).toBe(61);
    await act(async () => void fireEvent.click(screen.getByText(COPY_EN['pay.link.dismiss'])));
    expect(keyboard.offset).toBe(0);
  });

  it('the link notice and the held frame sit under the top inset, and the screen under a notice does not add it again', async () => {
    Object.assign(safe, { top: 47, bottom: 34 });
    const tops = () => Array.from(document.body.querySelectorAll('div')).map((el) => parseFloat(getComputedStyle(el).paddingTop) || 0).filter((v) => v >= 47);
    const { RootLayoutView, createRootDeps } = await layoutFor('preview');
    const { Screen } = await import('../src/components/Screen.tsx');
    const deps = withStoredAppearance(createRootDeps(config));
    let answer: (v: unknown) => void = () => undefined;
    deps.api = { ...deps.api, preferences: { ...deps.api.preferences, get: () => new Promise((r) => (answer = r as (v: unknown) => void)) } } as typeof deps.api;
    let receive: (url: string) => void = () => undefined;
    deps.linkBase = 'https://links.example';
    deps.urls = { initial: async () => undefined, subscribe: (l) => ((receive = l), () => undefined) };
    deps.scrubUrl = () => undefined;
    // An identity check that is not approved: the tapped link waits, and says so.
    deps.api = { ...deps.api, kyc: { ...deps.api.kyc, status: async () => ({ tier: 'T1', status: 'pending' }) } } as typeof deps.api;
    deps.session.signIn(session);
    const view = () => (
      <RootLayoutView deps={deps} router={memoryRouter('/')} segments={['help', 'cases']}>
        <Screen title="t">x</Screen>
      </RootLayoutView>
    );
    render(view());
    await act(async () => undefined);
    expect(getComputedStyle(screen.getByTestId('appearance-held')).paddingTop).toBe('47px');
    await act(async () => answer({ theme: 'system' }));
    // With no notice the screen takes the top itself (its 20 and the 47).
    expect(tops()).toEqual([67]);
    await act(async () => receive(`https://links.example/r#${'a'.repeat(43)}`));
    expect(screen.getByTestId('link-notice')).toBeTruthy();
    expect(tops()).toEqual([47]);
  });
});

describe('a link that was declined stays declined (T-1949)', () => {
  const TOKEN = 'tok-1234567890abcdef';
  const pair = (n: number) => ({ accessToken: `at${n}`, refreshToken: `rt${n}`, accessExpiresAt: '2026-11-01T09:10:00Z' });

  async function onLink(name: string, signedIn: boolean) {
    const { RootLayoutView, createRootDeps } = await layoutFor('preview');
    const deps = createRootDeps(config);
    deps.api = (await apiFor('loading')) as typeof deps.api;
    if (signedIn) deps.session.signIn(pair(1));
    const Page = ((await import(/* @vite-ignore */ join(APP, `(auth)/${name}.tsx`))) as { default: ComponentType }).default;
    const router = memoryRouter(`/(auth)/${name}`);
    const at = (segments: string[], params: Record<string, string> = {}) => (
      <RootLayoutView deps={deps} router={router} segments={segments} params={params}>
        {segments[1] === name ? <Page /> : null}
      </RootLayoutView>
    );
    const view = render(at(['(auth)', name], { token: TOKEN }));
    const go = async (segments: string[], params?: Record<string, string>) => act(async () => view.rerender(at(segments, params)));
    /** Signs the next person in from the sign-in screen and answers where they are sent. */
    const nextSignIn = async (consentOwed: boolean) => {
      await go(['(auth)', 'sign-in']);
      if (consentOwed) act(() => deps.consent.set({ pending: true }));
      // The first redirect after sign-in: this test's segments stay on the sign-in screen, so later ones are not the app's.
      const replace = vi.spyOn(router, 'replace');
      deps.session.signIn(pair(2));
      await go(['(auth)', 'sign-in']);
      const [first] = replace.mock.calls[0] ?? [];
      replace.mockRestore();
      return first;
    };
    return { deps, router, go, nextSignIn, link: `/(auth)/${name}?token=${TOKEN}` };
  }
  const after = (consentOwed: boolean, to: string) => (consentOwed ? `/(auth)/consent?returnTo=${encodeURIComponent(to)}` : to);

  describe.each(['invite', 'join', 'link'])('(auth)/%s', (name) => {
    it.each([false, true])('"Not now" signed out: the next sign-in does not open it (consent owed: %s)', async (consentOwed) => {
      const t = await onLink(name, false);
      await act(async () => void fireEvent.click(screen.getByTestId(`${name}-leave`)));
      // The same screen may be drawn again before the address changes: it does not take the link back.
      await t.go(['(auth)', name], { token: TOKEN });
      await t.go(['(tabs)', 'home']);
      expect(await t.nextSignIn(consentOwed)).toBe(after(consentOwed, consentOwed ? '/' : '/(tabs)/home'));
    });

    it.each([false, true])('not declined, it still comes back after sign-in (consent owed: %s)', async (consentOwed) => {
      const t = await onLink(name, false);
      // T-1975: the consent screen is not given the link in its address; the held link is what brings the member back.
      expect(await t.nextSignIn(consentOwed)).toBe(after(consentOwed, consentOwed ? '/' : t.link));
    });

    it('declined and then opened again, it is held again', async () => {
      const t = await onLink(name, false);
      await act(async () => void fireEvent.click(screen.getByTestId(`${name}-leave`)));
      await t.go(['(auth)', 'sign-in']);
      await t.go(['(auth)', name], { token: TOKEN });
      expect(await t.nextSignIn(false)).toBe(t.link);
    });

    it('a session that ends on the link screen leaves nothing for the next person', async () => {
      const t = await onLink(name, true);
      t.deps.session.signOut();
      await t.go(['(auth)', name], { token: TOKEN });
      await t.go(['(auth)', name], { token: TOKEN });
      expect(await t.nextSignIn(false)).toBe('/(tabs)/home');
    });

    it('a sign-out from the consent screen drops the link held from before', async () => {
      const t = await onLink(name, false);
      await t.go(['(auth)', 'sign-in']);
      act(() => t.deps.consent.set({ pending: true }));
      t.deps.session.signIn(pair(1));
      await t.go(['(auth)', 'consent']);
      t.deps.session.signOut();
      act(() => t.deps.consent.set({ pending: false }));
      await t.go(['(auth)', 'consent']);
      expect(await t.nextSignIn(false)).toBe('/(tabs)/home');
    });
  });
});

// T-1754: the consent a pay step is refused for is given on the consent screen, and the member is back on that step as it was.
describe('TST-PAY-001 a consent owed on a pay step, and back (T-1754, REQ-AUTH-003)', () => {
  const ME = '11111111-1111-7111-8111-111111111111';
  const BOB = '22222222-2222-7222-8222-222222222222';
  const START = `/pay/confirm?to=${BOB}&amount=50&currency=ILS&note=${encodeURIComponent('lunch & tea 100%')}`;
  const signIn = { accessToken: `h.${btoa(JSON.stringify({ sub: ME }))}.s`, refreshToken: 'rt', accessExpiresAt: '2026-11-01T09:10:00Z' };
  const paramsOf = (address: string) => Object.fromEntries(new URLSearchParams(address.split('?')[1] ?? ''));
  const flush = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));

  it('from /pay/confirm through consent and back to the same address, where the member presses again', async () => {
    const { RootLayoutView, createRootDeps } = await layoutFor('preview');
    const { spentFlows } = await import('../src/spent-flows.ts');
    const { uuidv7 } = await import('@zuz/domain');
    const { createStore, useStore } = await import('../src/model.ts');
    const { ApiError } = await import('@zuz/sdk');
    const { default: Confirm } = await import('./pay/confirm.tsx');
    const { default: Consent } = await import('./(auth)/consent.tsx');
    const deps = withTabReads(withStoredAppearance(createRootDeps(config)), { card: 'ok', p2p: 'ok' }).deps;
    deps.session.signIn(signIn);
    let accepted = false;
    const sent: unknown[] = [];
    const doc = { docKey: 'terms', version: 2, title: { en: 'Terms', he: 'תנאים' }, body: { en: 'The text', he: 'הטקסט' } };
    const balance = { minor: '100000', currency: 'ILS' };
    deps.api = {
      ...deps.api,
      club: { getCapabilities: async () => ({ entitlements: {}, features: {} }) },
      // T-1960: what is read before a send; nothing earlier on it.
      perDiem: { ...deps.api.perDiem, list: async () => ({ items: [], alsoSentFrom: [] }) },
      legal: { documents: async () => ({ items: [doc] }), mine: async () => ({ accepted: [], pending: accepted ? [] : [{ ...doc, reason: 'material_change' }] }), record: async () => void (accepted = true) },
      pay: {
        listAccounts: async () => ({ items: [{ id: 'a', currency: 'ILS', settled: balance, holds: { minor: '0', currency: 'ILS' }, available: balance }] }),
        listRequests: async () => ({ items: [] }),
        listSends: async () => ({ items: [] }),
        resolveRecipient: async () => ({ partyId: BOB, displayName: 'Bob E.', canReceive: true }),
        preview: async (i: { amount: unknown }) => ({ amount: i.amount, received: i.amount }),
        send: async (i: { amount: unknown }) => {
          if (!accepted) throw new ApiError(403, { type: 'about:blank', title: 'CONSENT_REQUIRED', status: 403, code: 'CONSENT_REQUIRED' } as never);
          sent.push(i);
          return { id: 't', state: 'settled', amount: i.amount };
        },
      },
    } as never;
    // As the app writes the address of the step: with the id of its pass through the flow (T-1957).
    const flow = uuidv7();
    spentFlows.issue(ME, flow);
    const start = `${START}&flow=${flow}`;
    const router = memoryRouter(start);
    const moved = createStore(0);
    const step = (go: (to: string) => void) => (to: string) => {
      go(to);
      moved.set((n) => n + 1);
    };
    const live = { ...router, push: step(router.push), replace: step(router.replace), finish: step(router.finish) };
    const read = new Map<string, Record<string, string>>();
    function App() {
      useStore(moved);
      const at = router.current();
      const path = at.split('?')[0]!;
      if (!read.has(at)) read.set(at, paramsOf(at));
      return (
        <RootLayoutView deps={deps} router={live} segments={path.split('/').filter(Boolean)} params={read.get(at)!}>
          {path === '/pay/confirm' ? <Confirm /> : path === '/(auth)/consent' ? <Consent /> : null}
        </RootLayoutView>
      );
    }
    render(<App />);
    await flush();
    fireEvent.click(screen.getByTestId('confirm-send'));
    await flush();
    expect(router.current().startsWith('/(auth)/consent?returnTo=')).toBe(true);
    expect(sent).toEqual([]);
    fireEvent.click(screen.getByTestId('consent-accept-terms'));
    fireEvent.click(screen.getByTestId('consent-continue'));
    await flush();
    const back = router.current();
    expect([back.split('?')[0], paramsOf(back)]).toEqual(['/pay/confirm', paramsOf(start)]);
    // Back on the step: the sheet is as it was, and nothing was sent by itself.
    expect(screen.getByTestId('confirm-amount').textContent).toContain('50');
    expect(sent).toEqual([]);
    fireEvent.click(screen.getByTestId('confirm-send'));
    await flush();
    expect(sent).toEqual([{ toPartyId: BOB, amount: { minor: '5000', currency: 'ILS' }, note: 'lunch & tea 100%' }]);
  });

  it('a request link made or opened in the app with a consent owed goes to the consent screen', async () => {
    vi.stubEnv('EXPO_PUBLIC_LEGAL_BASE_URL', 'https://app.example.test');
    const { ApiError } = await import('@zuz/sdk');
    const owed = () => Promise.reject(new ApiError(403, { type: 'about:blank', title: 'CONSENT_REQUIRED', status: 403, code: 'CONSENT_REQUIRED' } as never));
    for (const way of ['made', 'opened'] as const) {
      const { RootLayoutView, createRootDeps } = await layoutFor('preview');
      const { default: RequestLink } = await import('./pay/request-link.tsx');
      const deps = withTabReads(withStoredAppearance(createRootDeps(config)), { card: 'ok', p2p: 'ok' }).deps;
      deps.session.signIn(signIn);
      deps.api = { ...deps.api, kyc: { status: async () => ({ status: 'approved' }) as never }, requestLinks: { list: async () => ({ items: [] }), create: owed, claim: owed } } as never;
      deps.linkBase = 'https://app.example.test';
      deps.urls = { initial: async () => (way === 'opened' ? `https://app.example.test/r#${'a'.repeat(43)}` : undefined), subscribe: () => () => undefined };
      const at = way === 'made' ? ['pay', 'request-link'] : ['(tabs)', 'home'];
      const router = memoryRouter(`/${at.join('/')}`);
      render(
        <RootLayoutView deps={deps} router={router} segments={at}>
          {way === 'made' ? <RequestLink /> : null}
        </RootLayoutView>,
      );
      await flush();
      if (way === 'made') {
        fireEvent.change(screen.getByTestId('request-link-amount'), { target: { value: '5' } });
        fireEvent.click(screen.getByTestId('request-link-create'));
        await flush();
      }
      expect([way, router.current()]).toEqual([way, `/(auth)/consent?returnTo=${encodeURIComponent(way === 'made' ? '/pay/request-link' : '/(tabs)/home')}`]);
      cleanup();
    }
  });

  it('where the route follows a moment later, the guard goes to the same way back', async () => {
    const { RootLayoutView, createRootDeps } = await layoutFor('preview');
    const { ApiError } = await import('@zuz/sdk');
    const { createRefusals } = await import('../src/refusals.ts');
    const deps = withTabReads(withStoredAppearance(createRootDeps(config)), { card: 'ok', p2p: 'ok' }).deps;
    deps.session.signIn(signIn);
    const router = memoryRouter(START);
    // The segments stay those of the pay step while the gate is already held.
    render(<RootLayoutView deps={deps} router={router} segments={['pay', 'confirm']} />);
    await flush();
    await act(async () => void createRefusals({ gate: deps.consent, router, locale: 'en' }).handle(new ApiError(403, { type: 'about:blank', title: 'x', status: 403, code: 'CONSENT_REQUIRED' } as never), START));
    await flush();
    expect(router.current()).toBe(`/(auth)/consent?returnTo=${encodeURIComponent(START)}`);
  });

  it('the way back of one member is not kept for the next', async () => {
    const { RootLayoutView, createRootDeps } = await layoutFor('preview');
    const deps = withStoredAppearance(createRootDeps(config));
    deps.session.signIn(signIn);
    deps.consent.set({ pending: true, returnTo: START });
    const router = memoryRouter('/(auth)/consent');
    const view = <RootLayoutView deps={deps} router={router} segments={['(auth)', 'consent']} />;
    const { rerender } = render(view);
    await flush();
    deps.session.signOut();
    rerender(<RootLayoutView deps={deps} router={router} segments={['(auth)', 'consent']} />);
    await flush();
    expect(deps.consent.get().returnTo).toBeUndefined();
  });
});

describe('a tapped notice opens its screen (T-1855)', () => {
  const START = Date.parse('2026-12-08T09:00:00.000Z');
  const HOME = '/(tabs)/home';
  const HOME_SEGMENTS = ['(tabs)', 'home'];
  const jwt = (sub: string) => `h.${btoa(JSON.stringify({ sub }))}.s`;
  const pair = (sub: string, expiresInMs = 600_000) => ({ accessToken: jwt(sub), refreshToken: `rt-${sub}`, accessExpiresAt: new Date(START + expiresInMs).toISOString() });
  let now = START;
  beforeEach(() => {
    now = START;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
  });
  afterEach(() => vi.restoreAllMocks());

  /** A phone over the native push seam: `tap` is a tap on a notice, `arrive` a notice that reaches the open app. */
  async function phone(o: { launch?: unknown; stored?: ReturnType<typeof pair>; reads?: TabReads; fetch?: typeof fetch } = {}) {
    const { RootLayoutView, createRootDeps } = await layoutFor('preview');
    const { nativePush } = await import('../src/native-push.ts');
    const response = (id: string, data: unknown) => ({ notification: { request: { identifier: id, content: { data } } } });
    let last: unknown = o.launch === undefined ? null : response('launch', o.launch);
    const taps = new Set<(r: unknown) => void>();
    const arrivals = new Set<(n: unknown) => void>();
    const notifications = {
      getPermissionsAsync: async () => ({ status: 'denied' }),
      addPushTokenListener: () => ({ remove: () => undefined }),
      getLastNotificationResponse: () => last,
      clearLastNotificationResponse: () => void (last = null),
      addNotificationResponseReceivedListener: (l: (r: unknown) => void) => (taps.add(l), { remove: () => void taps.delete(l) }),
      addNotificationReceivedListener: (l: (n: unknown) => void) => (arrivals.add(l), { remove: () => void arrivals.delete(l) }),
    };
    const items = new Map(o.stored ? [['zuz.session', JSON.stringify(o.stored)]] : []);
    const secureStore: SecureKeyStore = { WHEN_UNLOCKED_THIS_DEVICE_ONLY: 6, getItem: (k) => items.get(k) ?? null, setItem: (k, v) => void items.set(k, v), deleteItemAsync: async (k) => void items.delete(k) };
    const push = nativePush({ notifications: notifications as never, constants: { expoConfig: null, easConfig: null } }, 'android');
    const native: NativeBindings = { secureStore, passkey: fakePasskey().passkey, device: nativeDevice, push };
    const offline = (async () => Promise.reject(new TypeError('offline'))) as typeof fetch;
    const { deps } = withTabReads(withStoredAppearance(createRootDeps(config, { native, now: () => new Date(START), fetch: o.fetch ?? offline })), o.reads ?? { features: { 'esim.airalo': true } });
    const router = memoryRouter('/');
    let n = 0;
    const view = (segments: readonly string[], restoring = false, ready = true) => <RootLayoutView deps={deps} router={router} segments={segments} restoring={restoring} ready={ready} />;
    const settle = () => act(async () => new Promise<void>((resolve) => setTimeout(resolve, 0)));
    let mounted: ReturnType<typeof render> | undefined;
    return {
      deps,
      router,
      /** Renders on these segments, as after a navigation or a change of the session. */
      async show(segments: readonly string[], restoring = false, ready = true) {
        if (mounted) mounted.rerender(view(segments, restoring, ready));
        else mounted = render(view(segments, restoring, ready));
        await settle();
      },
      async tap(data: unknown) {
        await act(async () => taps.forEach((l) => l(response(`tap-${(n += 1)}`, data))));
      },
      async arrive(data: unknown) {
        await act(async () => arrivals.forEach((l) => l(response(`arrival-${(n += 1)}`, data).notification)));
      },
      arrivals,
    };
  }

  it('a tap while signed in opens the screen', async () => {
    const p = await phone();
    p.deps.session.signIn(pair('a'));
    await p.show(HOME_SEGMENTS);
    await p.tap({ template: 'money.payout_failed' });
    expect(p.router.history).toEqual(['/', '/wallet']);
    await p.tap({ template: 'billing.paused', url: '/settings/close' });
    expect(p.router.current()).toBe('/funder/billing');
    // Home over Home is not stacked.
    await p.show(['funder', 'billing']);
    await p.tap({ template: 'something.else' });
    expect(p.router.current()).toBe(HOME);
    const before = p.router.history.length;
    await p.show(HOME_SEGMENTS);
    await p.tap({ template: 'something.else' });
    expect(p.router.history).toHaveLength(before);
  });

  it('a cold start tap opens it after the session is restored', async () => {
    const p = await phone({ launch: { template: 'security.passkey_added' }, stored: pair('a') });
    await p.deps.restore;
    await p.show([], true);
    expect(p.router.history).toEqual(['/']);
    // Restored, but the navigator is still on the launch route: the sign-in redirect goes first.
    await p.show([]);
    expect(p.router.history).toEqual([HOME]);
    await p.show(HOME_SEGMENTS);
    expect(p.router.history).toEqual([HOME, '/settings/passkeys']);
  });

  it('a cold start tap whose session needs a refresh waits for the refreshed session', async () => {
    let answer: (r: Response) => void = () => undefined;
    const p = await phone({ launch: { template: 'money.payout_failed' }, stored: pair('a', -1), fetch: (() => new Promise<Response>((resolve) => (answer = resolve))) as typeof fetch });
    await p.show([], true);
    expect(p.router.current()).toBe('/');
    answer(new Response(JSON.stringify(pair('a')), { status: 200, headers: { 'content-type': 'application/json' } }));
    await p.deps.restore;
    await p.show(HOME_SEGMENTS);
    expect(p.router.current()).toBe('/wallet');
  });

  it('a tap while signed out opens it after sign-in, and is dropped after 10 minutes or for another member', async () => {
    for (const [label, waited, member, opened] of [
      ['after sign-in', 9 * 60_000, 'a', true],
      ['too late', 10 * 60_000 + 1, 'a', false],
      ['another member', 0, 'b', false],
    ] as const) {
      const p = await phone();
      p.deps.session.signIn(pair('a'));
      await p.show(HOME_SEGMENTS);
      p.deps.session.signOut();
      await p.show(['(auth)', 'sign-in']);
      await p.tap({ template: 'money.payout_failed' });
      expect(p.router.history, label).not.toContain('/wallet');
      now += waited;
      p.deps.session.signIn(pair(member));
      await p.show(['(auth)', 'sign-in']);
      await p.show(HOME_SEGMENTS);
      expect(p.router.history.includes('/wallet'), label).toBe(opened);
      cleanup();
    }
  });

  it('a tap with nobody signed in before opens for whoever signs in', async () => {
    const p = await phone({ launch: { template: 'money.payout_failed' } });
    await p.show(['(auth)', 'sign-in']);
    p.deps.session.signIn(pair('b'));
    await p.show(['(auth)', 'sign-in']);
    await p.show(HOME_SEGMENTS);
    expect(p.router.current()).toBe('/wallet');
  });

  it('a stored session that needs a sign-in keeps the tap for its own member', async () => {
    const refused = (async () => new Response(JSON.stringify({ type: 'about:blank', title: 'x', status: 401, code: 'UNAUTHENTICATED' }), { status: 401, headers: { 'content-type': 'application/problem+json' } })) as typeof fetch;
    for (const [member, opened] of [['a', true], ['b', false]] as const) {
      // Network failure first, so the stored pair stays and nobody is signed in when the tap is read.
      for (const fetch of [undefined, refused]) {
        const p = await phone({ launch: { template: 'money.payout_failed' }, stored: pair('a', -1), ...(fetch ? { fetch } : {}) });
        await p.show([], true);
        await p.deps.restore;
        await p.show(['(auth)', 'sign-in']);
        expect(p.router.history).not.toContain('/wallet');
        p.deps.session.signIn(pair(member));
        await p.show(['(auth)', 'sign-in']);
        await p.show(HOME_SEGMENTS);
        expect(p.router.history.includes('/wallet'), `${member} ${fetch ? 'refused' : 'offline'}`).toBe(opened);
        cleanup();
      }
    }
  });

  it('a tap waits while a consent is owed, and on a sign-up screen', async () => {
    const p = await phone();
    p.deps.session.signIn(pair('a'));
    p.deps.consent.set({ pending: true });
    await p.show(['(auth)', 'consent']);
    await p.tap({ template: 'money.payout_failed' });
    await p.show(HOME_SEGMENTS);
    expect(p.router.history).not.toContain('/wallet');
    p.deps.consent.set({ pending: false });
    await p.show(['(auth)', 'profile']);
    expect(p.router.history).not.toContain('/wallet');
    await p.show(HOME_SEGMENTS);
    expect(p.router.current()).toBe('/wallet');
    // Opened once: coming back to Home does not open it again.
    p.router.back();
    const after = [...p.router.history];
    await p.show(['wallet']);
    await p.show(HOME_SEGMENTS);
    expect(p.router.history).toEqual(after);
  });

  it('a tap waits until the navigator is mounted and the launch is uncovered', async () => {
    const p = await phone();
    p.deps.session.signIn(pair('a'));
    await p.show(HOME_SEGMENTS, false, false);
    await p.tap({ template: 'money.payout_failed' });
    await p.show(HOME_SEGMENTS, true);
    expect(p.router.history).not.toContain('/wallet');
    await p.show(HOME_SEGMENTS);
    expect(p.router.current()).toBe('/wallet');
  });

  it('a tap waiting on a consent is dropped after a sign-out and another member\'s sign-in', async () => {
    const p = await phone();
    p.deps.session.signIn(pair('a'));
    p.deps.consent.set({ pending: true });
    await p.show(['(auth)', 'consent']);
    await p.tap({ template: 'money.payout_failed' });
    p.deps.session.signOut();
    await p.show(['(auth)', 'sign-in']);
    p.deps.consent.set({ pending: false });
    p.deps.session.signIn(pair('b'));
    await p.show(HOME_SEGMENTS);
    expect(p.router.history).not.toContain('/wallet');
  });

  it('a hidden tab leads Home', async () => {
    const p = await phone({ reads: {} });
    p.deps.session.signIn(pair('a'));
    await p.show(HOME_SEGMENTS);
    await p.tap({ template: 'esim.low_data' });
    expect(p.router.current()).toBe('/club/esim/mine');
    await p.show(['club', 'esim', 'mine']);
    expect(p.router.current()).toBe(HOME);
  });

  it('a notice arriving in the open app does not navigate', async () => {
    const p = await phone();
    p.deps.session.signIn(pair('a'));
    await p.show(HOME_SEGMENTS);
    await p.arrive({ template: 'money.payout_failed' });
    expect(p.router.history).toEqual(['/']);
    expect(p.arrivals.size).toBe(0);
  });
});

describe('the built app gives every request a time limit and its own member (T-2201, TST-PAY-005, TST-AUTH-007)', () => {
  const tokens = { accessToken: 'at', refreshToken: 'rt', accessExpiresAt: '2099-01-01T00:00:00Z' };
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  afterEach(() => void vi.useRealTimers());

  it.each(['the client the screens share', 'a client pinned to one token'])('%s waits 30 seconds for an answer', async (which) => {
    const { createRootDeps } = await layoutFor('preview');
    const sent: string[] = [];
    const fetch = ((url: URL) => (sent.push(new URL(url).pathname), new Promise<Response>(() => undefined))) as typeof globalThis.fetch;
    const deps = createRootDeps(config, { fetch });
    deps.session.signIn(tokens);
    vi.useFakeTimers();
    let outcome: unknown = 'waiting';
    const call = which === 'the client the screens share' ? deps.api.preferences.get() : deps.api.session.signOut('rt', new AbortController().signal);
    void Promise.resolve(call).then(() => (outcome = 'answered'), (e: unknown) => (outcome = e));
    await vi.advanceTimersByTimeAsync(29_999);
    expect([sent.length, outcome]).toEqual([1, 'waiting']);
    await vi.advanceTimersByTimeAsync(1);
    expect(outcome).toMatchObject({ name: 'TimeoutError' });
  });

  it('the passkey sheet can stay open longer than the limit, and the request then goes out', async () => {
    const { createRootDeps } = await layoutFor('preview');
    const sent: [string, string | null][] = [];
    const fetch = (async (url: URL, init?: RequestInit) => {
      const path = new URL(url).pathname;
      sent.push([path, new Headers(init?.headers).get('x-step-up')]);
      if (path !== '/auth/step-up') return new Response(null, { status: 204 });
      return json(String(init?.body).includes('response') ? { stepUpToken: 'su_1' } : { options: { challenge: 'c1', rpId: 'staging.zuzime.com' } });
    }) as typeof globalThis.fetch;
    const { passkey, credential } = fakePasskey();
    const sheet: NativeBindings['passkey'] = { ...passkey, get: () => new Promise((r) => void setTimeout(() => r(credential as never), 120_000)) };
    const deps = createRootDeps(config, { native: { ...fakeNativeStore(), passkey: sheet }, fetch });
    deps.session.signIn(tokens);
    vi.useFakeTimers();
    let outcome: unknown = 'waiting';
    void deps.api.passkeysAndDevices.removeDevice('d1').then(() => (outcome = 'done'), (e: unknown) => (outcome = e));
    await vi.advanceTimersByTimeAsync(120_000);
    expect(outcome).toBe('done');
    expect(sent).toEqual([
      ['/auth/step-up', null],
      ['/auth/step-up', null],
      ['/me/devices/d1', 'su_1'],
    ]);
  });

  it("a member's request waiting on a refresh does not take the one-time-code token of a later sign-in", async () => {
    const { createRootDeps } = await layoutFor('preview');
    let release: () => void = () => undefined;
    const slow = new Promise<void>((r) => (release = r));
    const sent: [string, string | null][] = [];
    const fetch = (async (url: URL, init?: RequestInit) => {
      const path = new URL(url).pathname;
      sent.push([path, new Headers(init?.headers).get('authorization')]);
      if (path.endsWith('/refresh')) await slow;
      return json(path.endsWith('/refresh') ? { accessToken: 'at2', refreshToken: 'rt2', accessExpiresAt: '2099-01-01T00:00:00Z' } : {});
    }) as typeof globalThis.fetch;
    const deps = createRootDeps(config, { native: { ...fakeNativeStore(), passkey: fakePasskey().passkey }, fetch });
    deps.session.signIn({ ...tokens, accessExpiresAt: '2020-01-01T00:00:00Z' });
    const call = deps.api.preferences.get();
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    deps.session.signOut();
    deps.session.setOtpSession('otp-next-person');
    release();
    await call;
    expect(sent).toEqual([
      ['/auth/token/refresh', 'Bearer rt'],
      ['/me/preferences', null],
    ]);
    // A request made with no member signed in carries it as before.
    await deps.api.preferences.get();
    expect(sent.at(-1)).toEqual(['/me/preferences', 'Bearer otp-next-person']);
  });
});
