// @vitest-environment jsdom
// T-1975: an invite, a funder's invite or a funding link opened by a signed-out person is where they land after sign-in
// or sign-up, after every step they owe, once. The real screens run inside RootLayoutView; the harness draws whatever
// the router says is on top, as the app's navigator does.
import type { ComponentType } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { memoryRouter } from '../src/navigation.ts';
import type { NativeBindings } from '../src/native-bindings.ts';
import type { SecureKeyStore } from '../src/secure-session.ts';

vi.mock('../src/native-bindings', () => ({ nativeBindings: () => undefined }));
vi.mock('../src/insets', () => ({ useInsets: () => ({ top: 0, bottom: 0 }) }));
vi.mock('expo-router', () => ({ Slot: () => null, useRouter: () => ({}), useSegments: () => [], useGlobalSearchParams: () => ({}), useRootNavigationState: () => ({ key: 'root' }) }));

const TOKEN = 'tok-1234567890abcdef';
const LINKS = ['invite', 'join', 'link'] as const;
type Link = (typeof LINKS)[number];
const linkOf = (name: Link) => `/(auth)/${name}?token=${TOKEN}`;
/** What the signed-out screen offers to start signing in with. */
const START: Record<Link, string> = { invite: 'invite-accept', join: 'join-signin', link: 'link-signin' };
const config = { apiUrl: 'http://localhost:3000', appEnv: 'preview' as const };

const jwt = (sub: string) => `h.${btoa(JSON.stringify({ sub }))}.s`;
const pair = (sub: string) => ({ accessToken: jwt(sub), refreshToken: 'rt', accessExpiresAt: '2026-11-01T09:10:00Z' });

afterEach(cleanup);

async function layout() {
  vi.resetModules();
  vi.stubEnv('EXPO_PUBLIC_APP_ENV', 'preview');
  return import('./_layout.tsx');
}

beforeAll(async () => {
  await import('./_layout.tsx');
  await Promise.all([...LINKS, 'sign-in', 'consent', 'profile'].map((n) => import(/* @vite-ignore */ `./(auth)/${n}.tsx`)));
}, 120_000);

interface Owes {
  consent?: boolean;
  profile?: boolean;
  /** Accepting finds the session expired: the refresh is refused and the request fails. */
  onAccept?: () => void;
}

/** The server as these flows read it. Anything not named never answers. */
function fakeApi(owes: Owes, member: () => string) {
  const owed = { consent: owes.consent === true, profile: owes.profile === true };
  const never = () => new Promise(() => undefined);
  const group = (): unknown => new Proxy(never, { get: (_t, k) => (k === 'then' ? undefined : group()) });
  const doc = { docKey: 'terms', version: 1, title: { en: 'Terms', he: 'Terms' }, body: { en: 'Body', he: 'Body' }, reason: 'first' };
  const accept = async () => {
    if (!owes.onAccept) return never();
    owes.onAccept();
    throw new Error('401');
  };
  const price = { currency: 'USD', minor: '100' };
  const ceremony = async (input: { response?: unknown }) => (input.response ? { tokens: pair(member()) } : { options: {} });
  const fixed: Record<string, unknown> = {
    status: { get: async () => ({ capabilities: { card: 'ok', fx: 'ok', p2p: 'ok', payouts: 'ok', wallet: 'ok' }, features: {} }) },
    preferences: { get: async () => ({ receiveCurrency: 'as_sent', theme: 'system' }) },
    invites: { preview: async () => ({ status: 'open', institutionName: 'Aleph', displayName: 'Dana' }), accept },
    funder: { joinPreview: async () => ({ status: 'open', funderName: 'Rina', planName: 'Plan', price, cadence: 'monthly' }), joinAccept: accept },
    fundingLinks: { preview: async () => ({ status: 'open', kind: 'from_funder', funderName: 'Rina' }), accept },
    club: { getCapabilities: async () => ({ entitlements: {}, features: { 'billing.stripe': true } }) },
    auth: {
      authenticatePasskey: ceremony,
      startOtp: async () => ({ otpId: 'otp-1', expiresAt: '2099-01-01T00:00:00Z', attemptsAllowed: 3 }),
      verifyOtp: async () => ({ verified: true, otpSessionToken: 'otp-session', attemptsLeft: 3 }),
      registerPasskey: ceremony,
    },
    social: { providers: async () => ({ providers: [] }) },
    legal: {
      documents: async () => ({ items: [doc] }),
      mine: async () => ({ accepted: [], pending: owed.consent ? [doc] : [] }),
      record: async () => {
        owed.consent = false;
        return { accepted: [] };
      },
    },
    recipientProfile: {
      get: async () => ({ category: owed.profile ? null : 'other', program: null, israelConnection: null }),
      set: async () => {
        owed.profile = false;
        return { category: 'other', program: null, israelConnection: null };
      },
    },
  };
  return new Proxy({}, { get: (_t, k: string) => (k === 'then' ? undefined : (fixed[k] ?? group())) });
}

const parse = (path: string) => {
  const [route = '', query = ''] = path.split('?');
  return { segments: route.split('/').filter(Boolean), params: Object.fromEntries(new URLSearchParams(query)) };
};

async function open(name: Link, owes: Owes = {}, opts: { signedInAs?: string; platform?: object } = {}) {
  const { RootLayoutView, createRootDeps } = await layout();
  const deps = createRootDeps(config, opts.platform ?? {});
  let member = opts.signedInAs ?? 'member-a';
  deps.api = fakeApi(owes, () => member) as typeof deps.api;
  deps.authenticator = { create: async () => ({}), get: async () => ({}) } as unknown as typeof deps.authenticator;
  if (opts.signedInAs) deps.session.signIn(pair(opts.signedInAs));
  const pages = new Map<string, ComponentType>();
  for (const n of [...LINKS, 'sign-in', 'consent', 'profile']) {
    pages.set(n, ((await import(/* @vite-ignore */ `./(auth)/${n}.tsx`)) as { default: ComponentType }).default);
  }
  const router = memoryRouter(linkOf(name));
  const visited: string[] = [router.current()];
  const parsed = new Map<string, ReturnType<typeof parse>>();
  const at = () => {
    const path = router.current();
    if (!parsed.has(path)) parsed.set(path, parse(path));
    const { segments, params } = parsed.get(path)!;
    const Page = segments[0] === '(auth)' ? pages.get(segments[1]!) : undefined;
    return (
      <RootLayoutView deps={deps} router={router} segments={segments} params={params}>
        {Page ? <Page key={path} /> : null}
      </RootLayoutView>
    );
  };
  for (const method of ['push', 'replace'] as const) {
    const real = router[method];
    router[method] = (to) => {
      real(to);
      visited.push(to);
    };
  }
  const view = render(at());
  /** Draws until the address stops moving. */
  const settle = async () => {
    for (let i = 0; i < 20; i++) {
      const before = router.current();
      await act(async () => {
        view.rerender(at());
        await new Promise((r) => setTimeout(r, 0));
      });
      if (router.current() === before && i > 1) return;
    }
    throw new Error(`the address never settled: ${visited.join(' > ')}`);
  };
  const press = async (testID: string) => {
    await act(async () => void fireEvent.click(screen.getByTestId(testID)));
    await settle();
  };
  const type = async (testID: string, value: string) => {
    await act(async () => void fireEvent.change(screen.getByTestId(testID), { target: { value } }));
    await settle();
  };
  const go = async (to: string) => {
    router.replace(to);
    await settle();
  };
  await settle();
  return {
    deps,
    router,
    visited,
    settle,
    press,
    go,
    becomes: (sub: string) => void (member = sub),
    signIn: async () => press('signin-passkey'),
    signUp: async () => {
      await press('signin-to-signup');
      await type('signin-phone', '+972500000000');
      await press('signin-send-code');
      await type('otp', '123456');
      await press('verify-submit');
      await press('enrol-create');
    },
    /** Does whatever step is on top until none is. */
    clearSteps: async () => {
      if (router.current().startsWith('/(auth)/consent')) {
        await press('consent-accept-terms');
        await press('consent-continue');
      }
      if (router.current().startsWith('/(auth)/profile')) {
        await press('profile-category-other');
        await press('profile-save');
      }
    },
  };
}

const HOME = '/(tabs)/home';
const stepsOf = (visited: readonly string[]) => visited.map((p) => p.split('?')[0]).filter((p) => p === '/(auth)/consent' || p === '/(auth)/profile');

describe.each(LINKS)('a signed-out person opens (auth)/%s', (name) => {
  const owed = [
    { consent: false, profile: false },
    { consent: true, profile: false },
    { consent: false, profile: true },
    { consent: true, profile: true },
  ];
  describe.each(['signIn', 'signUp'] as const)('%s', (how) => {
    it.each(owed)('lands on it after the steps owed (consent $consent, profile $profile), once', async (owes) => {
      const t = await open(name, owes);
      await t.press(START[name]);
      expect(t.router.current()).toBe('/(auth)/sign-in');
      const from = t.visited.length;
      await t[how]();
      await t.clearSteps();
      expect(t.router.current()).toBe(t.visited[0]);
      const after = t.visited.slice(from);
      // After a consent the profile screen is passed through even when nothing is asked: it sends the member straight on.
      expect(stepsOf(after)).toEqual([...(owes.consent ? ['/(auth)/consent'] : []), ...(owes.consent || owes.profile ? ['/(auth)/profile'] : [])]);
      // Reached once, last, and the token is in no other address.
      expect(after.filter((p) => p.includes(TOKEN))).toEqual([linkOf(name)]);
      // Once: the next visit to the start of the app is Home.
      await t.go('/');
      expect(t.router.current()).toBe(HOME);
    });
  });

  it('declined with "Not now", it does not come back after sign-in', async () => {
    const t = await open(name, { consent: true, profile: true });
    await t.press(`${name}-leave`);
    expect(t.router.current()).toBe('/(auth)/sign-in');
    await t.signIn();
    await t.clearSteps();
    expect(t.router.current()).toBe(HOME);
  });

  it('a later sign-in on the same opening does not get it again', async () => {
    const t = await open(name);
    await t.press(START[name]);
    await t.signIn();
    expect(t.router.current()).toBe(linkOf(name));
    t.deps.session.signOut();
    await t.go('/(auth)/sign-in');
    await t.signIn();
    expect(t.router.current()).toBe(HOME);
  });

  it('brought back by the consent screen, it is not opened a second time', async () => {
    // A sign-in that no screen is finishing (a restored session): the layout itself sends the member to consent, with the link to return to.
    const t = await open(name, { consent: true });
    await t.go('/(auth)/sign-in');
    await act(async () => t.deps.consent.set({ pending: true }));
    t.deps.session.signIn(pair('member-a'));
    await t.settle();
    await t.press('consent-accept-terms');
    await t.press('consent-continue');
    expect(t.router.current()).toBe(linkOf(name));
    await t.go('/');
    expect(t.router.current()).toBe(HOME);
  });

  it('a session found expired by Accept: the same member signs in from that screen and lands on it again', async () => {
    let expire = () => undefined as void;
    const t = await open(name, { onAccept: () => expire() }, { signedInAs: 'member-a' });
    expire = () => {
      t.deps.sessionExpired = () => true;
      t.deps.session.signOut();
    };
    await t.press(`${name}-accept`);
    // The invite screen asks on the next tap; the other two swap to their sign-in state.
    await t.press(name === 'invite' ? 'invite-accept' : START[name]);
    expect(t.router.current()).toBe('/(auth)/sign-in');
    await t.signIn();
    expect(t.router.current()).toBe(linkOf(name));
  });

  describe('a session that ends on the link screen', () => {
    /** The session ends by a refused refresh, or by the member's own doing, and the next person signs in from there. */
    async function ended(by: 'expiry' | 'signOut', next: string, owes: Owes = {}) {
      const t = await open(name, owes, { signedInAs: 'member-a' });
      if (by === 'expiry') t.deps.sessionExpired = () => true;
      t.deps.session.signOut();
      await t.settle();
      expect(t.router.current()).toBe(linkOf(name));
      t.becomes(next);
      await t.go('/(auth)/sign-in');
      await t.signIn();
      await t.clearSteps();
      return t.router.current();
    }

    it('expired: the same member signing in there keeps it, after the steps owed', async () => {
      expect(await ended('expiry', 'member-a', { consent: true, profile: true })).toBe(linkOf(name));
    });
    it('expired: another member does not get it', async () => {
      expect(await ended('expiry', 'member-b')).toBe(HOME);
    });
    it('signed out: another member does not get it', async () => {
      expect(await ended('signOut', 'member-b')).toBe(HOME);
    });
    it('signed out: nor does the same member', async () => {
      expect(await ended('signOut', 'member-a')).toBe(HOME);
    });
  });
});

describe('which sessions count as expired', () => {
  const START_AT = Date.parse('2026-12-08T09:00:00.000Z');
  function phone(stored: object) {
    const items = new Map([['zuz.session', JSON.stringify(stored)]]);
    const secureStore: SecureKeyStore = { WHEN_UNLOCKED_THIS_DEVICE_ONLY: 6, getItem: (k) => items.get(k) ?? null, setItem: (k, v) => void items.set(k, v), deleteItemAsync: async (k) => void items.delete(k) };
    const native = { secureStore, passkey: {}, device: { info: {} }, push: { token: async () => undefined, onTokenChange: () => () => undefined } } as unknown as NativeBindings;
    const refused = (async () => new Response(JSON.stringify({ type: 'about:blank', title: 'UNAUTHENTICATED', status: 401, code: 'UNAUTHENTICATED' }), { status: 401 })) as typeof globalThis.fetch;
    return { native, fetch: refused, now: () => new Date(START_AT) };
  }
  const stale = { ...pair('member-a'), accessExpiresAt: new Date(START_AT - 1000).toISOString() };

  it('a refused refresh is one; a sign-in or sign-out after it is not', async () => {
    const { createRootDeps } = await layout();
    const deps = createRootDeps(config, phone(stale));
    expect(deps.sessionExpired?.()).toBe(false);
    await deps.restore;
    expect(deps.session.accessToken()).toBeUndefined();
    expect(deps.sessionExpired?.()).toBe(true);
    deps.session.signIn(pair('member-a'));
    expect(deps.sessionExpired?.()).toBe(false);
    deps.session.signOut();
    expect(deps.sessionExpired?.()).toBe(false);
  });
});
