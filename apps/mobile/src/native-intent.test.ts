// TST-APP-1931: the app's link hook, read the way expo-router reads it. The installed expo-router's own linking code
// (`getLinkingConfig`, `link/linking`) is loaded and driven with the module of `app/+native-intent.tsx`; only its three native
// dependencies (`expo`, `expo-linking`, `react-native`) are stand-ins. A rename of the property in an upgrade turns this red.
import { readFileSync } from 'node:fs';
import Module, { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import * as nativeIntent from '../app/+native-intent.tsx';

const require = createRequire(import.meta.url);
const routerDir = dirname(require.resolve('expo-router/package.json'));
const TOKEN = 'tok_AbC123-secret';

let os: 'android' | 'ios' = 'android';
let launchUrl: string | null = null;
let listeners: ((event: { url: string }) => void)[] = [];
const platform = { get OS() { return os; } };
const stubs: Record<string, unknown> = {
  expo: { Platform: platform },
  'expo-linking': {
    getLinkingURL: () => launchUrl,
    createURL: () => 'zuz:///',
    addEventListener: (_: string, listener: (event: { url: string }) => void) => {
      listeners.push(listener);
      return { remove: () => undefined };
    },
  },
  'react-native': { Platform: platform, Linking: { getInitialURL: async () => launchUrl } },
};

type Config = { getInitialURL(): string | null | Promise<string | null>; subscribe(listener: (url: string) => void): () => void };
type GetLinkingConfig = (routes: unknown, context: unknown, options: unknown) => Config;

const internals = Module as unknown as { _load: (name: string, ...rest: unknown[]) => unknown };
const load = internals._load;
let getLinkingConfig: GetLinkingConfig;

beforeAll(() => {
  internals._load = function (this: unknown, name: string, ...rest: unknown[]) {
    return name in stubs ? stubs[name] : load.call(this, name, ...rest);
  };
  getLinkingConfig = (require(join(routerDir, 'build', 'getLinkingConfig.js')) as { getLinkingConfig: GetLinkingConfig }).getLinkingConfig;
});
afterAll(() => void (internals._load = load));
afterEach(() => {
  vi.unstubAllGlobals();
  listeners = [];
});

/** The router's linking config over the app's real hook, as `app/` presents it. */
function routerLinking(): Config {
  // The router reads the launch URL only where there is a `window`, as there is on a phone.
  vi.stubGlobal('window', {});
  const context = Object.assign(() => nativeIntent, { keys: () => ['./+native-intent.tsx'] });
  const root = { type: 'layout', route: '', contextKey: './_layout.tsx', children: [], dynamic: null, loadRoute: () => ({}) };
  return getLinkingConfig(root, context, { skipGenerated: true });
}

/** What the router is told to open for a URL that launched the app. */
async function atLaunch(url: string | null): Promise<string | null> {
  launchUrl = url;
  return routerLinking().getInitialURL();
}

/** What the router is told to open for a URL that arrives while the app runs. */
async function later(url: string): Promise<string | undefined> {
  const seen: string[] = [];
  const off = routerLinking().subscribe((path) => seen.push(path));
  listeners.at(-1)!({ url });
  await new Promise((resolve) => setTimeout(resolve, 0));
  off();
  return seen[0];
}

const CASES: readonly (readonly [string, string])[] = [
  [`zuz://invite?token=${TOKEN}`, `/invite?token=${TOKEN}`],
  [`https://zuzime.com/invite?token=${TOKEN}`, `/invite?token=${TOKEN}`],
  [`zuz://join?token=${TOKEN}`, `/join?token=${TOKEN}`],
  [`https://zuzime.com/join?token=${TOKEN}`, `/join?token=${TOKEN}`],
  [`zuz://link?token=${TOKEN}`, `/link?token=${TOKEN}`],
  [`https://zuzime.com/link?token=${TOKEN}`, `/link?token=${TOKEN}`],
  ['zuz://connect/abc-123', '/connect/abc-123'],
  ['https://zuzime.com/connect/abc-123', '/connect/abc-123'],
  // A request link carries its token in the fragment: the router is told home, whatever the form.
  [`https://zuzime.com/r#${TOKEN}`, '/'],
  [`https://zuzime.com/r/#${TOKEN}`, '/'],
  [`zuz://r#${TOKEN}`, '/'],
  // Everything else is home.
  [`zuz://wallet/send?to=someone&token=${TOKEN}`, '/'],
  [`zuz://pay?token=${TOKEN}`, '/'],
  ['zuz://settings/close', '/'],
  [`https://zuzime.com/wallet?token=${TOKEN}`, '/'],
  [`https://evil.example/invite?token=${TOKEN}`, '/'],
  [`http://zuzime.com/invite?token=${TOKEN}`, '/'],
  // The development client's own link: the launcher acts on it in native code, and the app that opens is told home.
  ['zuz://expo-development-client/?url=http%3A%2F%2F192.168.1.20%3A8081', '/'],
];

describe.each(['android', 'ios'] as const)('expo-router on %s opens what the app allows (TST-APP-1931)', (name) => {
  it.each(CASES)('at launch %s', async (url, path) => {
    os = name;
    expect(await atLaunch(url)).toBe(path);
  });

  it.each(CASES)('later %s', async (url, path) => {
    os = name;
    expect(await later(url)).toBe(path);
  });

  it.each(['zuz://auth/social', 'https://zuzime.com/auth/social'])(
    'opens nothing for the return address %s of a browser sign-in, and starts at home when it launched the app (T-1919, T-2128)',
    async (address) => {
      os = name;
      for (const tail of ['', `?code=${TOKEN}`, '?error=cancelled', `?code=${TOKEN}#x`, `#code=${TOKEN}`]) {
        expect(await later(address + tail), tail).toBeUndefined();
        expect(await atLaunch(address + tail), tail).toBe('/');
      }
    },
  );

  it.each(['https://zuzime.com/auth/social/', 'https://zuzime.com/auth/social/x', 'https://evil.example/auth/social'])('is home for %s (T-2128)', async (address) => {
    os = name;
    expect(await later(`${address}?code=${TOKEN}`)).toBe('/');
    expect(await atLaunch(`${address}?code=${TOKEN}`)).toBe('/');
  });

  it('is home when nothing but the icon launched the app', async () => {
    os = name;
    expect(await atLaunch(null)).toBe('/');
  });
});

describe('the hook (TST-APP-1931)', () => {
  it('is the named export whose name the installed expo-router reads', () => {
    for (const file of ['getLinkingConfig.js', join('link', 'linking.js')]) {
      const source = readFileSync(join(routerDir, 'build', file), 'utf8');
      const names = [...new Set([...source.matchAll(/nativeLinking(?:\?)?\.(redirect\w+)/g)].map((m) => m[1]!))];
      expect(names, file).toEqual(['redirectSystemPath']);
      expect(typeof (nativeIntent as Record<string, unknown>)[names[0]!], file).toBe('function');
    }
  });

  it('has no default export: the router reads none', () => {
    expect('default' in nativeIntent).toBe(false);
  });
});
