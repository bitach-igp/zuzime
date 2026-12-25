// Deep links and universal links (T-1256): pure functions, no native module. See deep-links.ts.
import { readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getReactNavigationConfig } from 'expo-router/build/getReactNavigationConfig.js';
import { getRoutes } from 'expo-router/build/getRoutes.js';
import { getStateFromPath } from 'expo-router/build/fork/getStateFromPath.js';
import { redirectSystemPath } from '../app/+native-intent.tsx';
import { APP_LINK_PATHS, LINK_HOST, systemPathFor } from './deep-links.ts';

const opts = { linkHost: 'zuzime.com' };
const TOKEN = 'tok_AbC123-secret';

function appFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? appFiles(p) : [p];
  });
}

/** expo-router's own route table, built from the real files under app/ (modules are stubs). */
function realRouteConfig() {
  const appDir = join(import.meta.dirname, '..', 'app');
  const keys = appFiles(appDir)
    .map((f) => './' + relative(appDir, f).split(sep).join('/'))
    .filter((k) => /\.(tsx|ts)$/.test(k) && !/\.test\.|\.model\.ts$/.test(k) && !k.startsWith('./+native-intent'));
  const ctx = Object.assign((_id: string) => ({ default: () => null }), { keys: () => keys, resolve: (id: string) => id, id: 'app' });
  const tree = getRoutes(ctx as never, { ignoreEntryPoints: true, skipGenerated: true } as never);
  return getReactNavigationConfig(tree, false);
}

/** The leaf route expo-router resolves a path to, and its params. */
function resolve(path: string): { file: string | undefined; params: Record<string, unknown> } {
  const state = getStateFromPath(path, realRouteConfig() as never);
  type Node = { routes?: Leaf[] };
  type Leaf = { name: string; params?: Record<string, unknown>; state?: Node };
  let node: Node | undefined = state as Node | undefined;
  let leaf: Leaf | undefined;
  const names: string[] = [];
  while (node?.routes?.length) {
    leaf = node.routes[node.routes.length - 1];
    if (!leaf) break;
    names.push(leaf.name);
    node = leaf.state;
  }
  // The names down the navigator tree are the route file's path under app/ (without the extension).
  return { file: names.length ? names.join('/') : undefined, params: leaf?.params ?? {} };
}

describe('systemPathFor: the allowlist (a)', () => {
  it('maps invite and join links, scheme or https, to /invite and /join with the token', () => {
    expect(systemPathFor(`zuz://invite?token=${TOKEN}`, opts)).toBe(`/invite?token=${TOKEN}`);
    expect(systemPathFor(`https://zuzime.com/invite?token=${TOKEN}`, opts)).toBe(`/invite?token=${TOKEN}`);
    expect(systemPathFor(`zuz://join?token=${TOKEN}`, opts)).toBe(`/join?token=${TOKEN}`);
    expect(systemPathFor(`https://zuzime.com/join?token=${TOKEN}`, opts)).toBe(`/join?token=${TOKEN}`);
  });

  it('maps a funding link to /link with the token, which resolves to app/(auth)/link (T-1373); near misses go home', () => {
    expect(systemPathFor(`https://zuzime.com/link?token=${TOKEN}`, opts)).toBe(`/link?token=${TOKEN}`);
    expect(systemPathFor(`zuz://link?token=${TOKEN}`, opts)).toBe(`/link?token=${TOKEN}`);
    const link = resolve(systemPathFor(`https://zuzime.com/link?token=${TOKEN}`, opts));
    expect(link.file).toBe('(auth)/link');
    expect(link.params['token']).toBe(TOKEN);
    for (const p of ['/linkx', '/link/x']) expect(systemPathFor(`https://zuzime.com${p}`, opts), p).toBe('/');
  });

  it('never carries a route group, and drops every other parameter and the fragment', () => {
    const p = systemPathFor(`https://zuzime.com/invite?x=1&token=${TOKEN}&redirect=%2Fwallet#frag`, opts);
    expect(p).toBe(`/invite?token=${TOKEN}`);
    expect(p).not.toContain('(auth)');
  });

  it('re-encodes the token so it cannot add a parameter or a path', () => {
    expect(systemPathFor('zuz://invite?token=a%26b%2F..%23c', opts)).toBe('/invite?token=a%26b%2F..%23c');
  });

  it('resolves /invite and /join to the files under app/(auth)/ through expo-router path matching', () => {
    const invite = resolve(systemPathFor(`zuz://invite?token=${TOKEN}`, opts));
    expect(invite.file).toBe('(auth)/invite');
    expect(invite.params['token']).toBe(TOKEN);
    const join = resolve(systemPathFor(`https://zuzime.com/join?token=${TOKEN}`, opts));
    expect(join.file).toBe('(auth)/join');
    expect(join.params['token']).toBe(TOKEN);
  });

  it('goes to /connect/<id> with the id percent-encoded', () => {
    expect(systemPathFor('zuz://connect/abc-123', opts)).toBe('/connect/abc-123');
    expect(systemPathFor('zuz://connect/a%2Fb%3Fc', opts)).toBe('/connect/a%2Fb%3Fc');
    expect(systemPathFor('https://zuzime.com/connect/a%20b', opts)).toBe('/connect/a%20b');
    expect(resolve('/connect/abc-123').file).toBe('connect/[id]');
  });

  it.each([
    'zuz://wallet/send?to=someone',
    'zuz://settings',
    'zuz://',
    'zuz:///invite?token=x',
    'zuz://connect',
    'zuz://connect/',
    'zuz://connect/a/b',
    'zuz://invite/extra?token=x',
    'https://zuzime.com/wallet/send',
    'https://zuzime.com/',
    'https://evil.example/invite?token=x',
    'https://zuzime.com.evil.example/invite?token=x',
    'https://staging.zuzime.com/invite?token=x',
    'http://zuzime.com/invite?token=x',
    'https://user@zuzime.com/invite?token=x',
    'https://user:pw@zuzime.com/invite?token=x',
    'https://zuzime.com:8443/invite?token=x',
    'zuz://user@invite?token=x',
    'zuz://invite:80?token=x',
    'javascript:alert(1)',
    'file:///invite?token=x',
  ])('sends %s to home', (url) => {
    expect(systemPathFor(url, opts)).toBe('/');
  });
});

describe('the return address of a browser sign-in (T-1919, TST-AUTH-004)', () => {
  const CODE = 'a'.repeat(43);
  // The five forms of the https address on the link host (T-2128): neither, a code, an error, a fragment.
  const forms = (a: string) => [a, `${a}?code=${CODE}`, `${a}?error=cancelled`, `${a}?code=${CODE}#x`, `${a}#code=${CODE}`];
  const RETURNS = forms('https://zuzime.com/auth/social');

  it('the link rule answers nothing for it, so an open app stays where it is', () => {
    for (const url of RETURNS) {
      expect(systemPathFor(url, opts), url).toBe('');
      expect(redirectSystemPath({ path: url, initial: false }), url).toBe('');
    }
  });

  it('an app launched by it starts as from its icon, with no code in the route', () => {
    for (const url of RETURNS) expect(redirectSystemPath({ path: url, initial: true }), url).toBe('/');
  });

  it('an address beside it is an unknown link like any other, and goes home', () => {
    for (const url of ['zuz://auth', 'zuz://auth/', 'zuz://auth/social/', 'zuz://auth/social/x', 'zuz://auth/socialx', 'zuz://social/auth', 'zuz://user@auth/social', 'zuz://auth:80/social', 'https://auth/social', `zuz://auth/social?code=${'a'.repeat(2100)}`]) {
      expect(systemPathFor(url, opts), url).toBe('/');
      expect(redirectSystemPath({ path: url, initial: false }), url).toBe('/');
    }
  });

  it('the same path on the app scheme is not the return address: it is an unknown link, and goes home (T-2129)', () => {
    for (const url of forms('zuz://auth/social')) {
      expect(systemPathFor(url, opts), url).toBe('/');
      expect(redirectSystemPath({ path: url, initial: false }), url).toBe('/');
      expect(redirectSystemPath({ path: url, initial: true }), url).toBe('/');
    }
  });

  it('an https address beside the claimed one, or on another host, goes home (T-2128)', () => {
    const beside = ['https://zuzime.com/auth', 'https://zuzime.com/auth/', 'https://zuzime.com/auth/social/', 'https://zuzime.com/auth/social/x', 'https://zuzime.com/auth/socialx', 'https://zuzime.com/Auth/social'];
    const elsewhere = ['https://evil.example/auth/social', 'https://zuzime.com.evil.example/auth/social', 'https://staging.zuzime.com/auth/social', 'http://zuzime.com/auth/social', 'https://user@zuzime.com/auth/social', 'https://zuzime.com:8443/auth/social'];
    for (const url of [...beside, ...elsewhere].flatMap((a) => [a, `${a}?code=${CODE}`]).concat(`https://zuzime.com/auth/social?code=${'a'.repeat(2100)}`)) {
      expect(systemPathFor(url, opts), url).toBe('/');
      expect(redirectSystemPath({ path: url, initial: false }), url).toBe('/');
    }
  });
});

describe('systemPathFor: request links (b)', () => {
  it('keeps the token out of the route and the query string', () => {
    for (const url of [`https://zuzime.com/r#${TOKEN}`, `https://zuzime.com/r/#${TOKEN}`, `https://zuzime.com/r?t=${TOKEN}#${TOKEN}`]) {
      const p = systemPathFor(url, opts);
      expect(p).toBe('/');
      expect(p).not.toContain(TOKEN);
    }
  });

  it('is only an https link: zuz://r#... is not a request link and also goes home', () => {
    expect(systemPathFor(`zuz://r#${TOKEN}`, opts)).toBe('/');
  });
});

describe('link host per build (c)', () => {
  it('is zuzime.com', () => {
    expect(LINK_HOST).toBe('zuzime.com');
  });

  it('answers the same for initial true and false', () => {
    const url = `https://zuzime.com/invite?token=${TOKEN}`;
    expect(redirectSystemPath({ path: url, initial: true })).toBe(`/invite?token=${TOKEN}`);
    expect(redirectSystemPath({ path: url, initial: false })).toBe(`/invite?token=${TOKEN}`);
    expect(redirectSystemPath({ path: `https://zuzime.com/r#${TOKEN}`, initial: true })).toBe('/');
    expect(redirectSystemPath({ path: 'https://staging.zuzime.com/invite?token=x', initial: false })).toBe('/');
  });
});

describe('malformed input (d)', () => {
  it('goes home without throwing', () => {
    for (const url of ['', 'not a url', 'https://', '://x', 'zuz://%', 'https://zuzime.com/connect/%E0%A4%A']) {
      expect(() => systemPathFor(url, opts)).not.toThrow();
      expect(systemPathFor(url, opts)).toBe('/');
    }
  });

  it('goes home for a URL over 2 KB, even an otherwise valid one', () => {
    const long = `zuz://invite?token=${'a'.repeat(2100)}`;
    expect(systemPathFor(long, opts)).toBe('/');
    expect(redirectSystemPath({ path: long, initial: true })).toBe('/');
  });

  it('survives a non-string path', () => {
    expect(redirectSystemPath({ path: undefined as never, initial: true })).toBe('/');
  });
});

describe('console (e)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('is never called, by any method, with any URL, path or token', () => {
    const target = console as unknown as Record<string, (...a: unknown[]) => void>;
    const methods = Object.keys(target).filter((k) => typeof target[k] === 'function');
    const spies = methods.map((m) => vi.spyOn(target, m).mockImplementation(() => undefined));
    const urls = [
      `zuz://invite?token=${TOKEN}`, `https://zuzime.com/join?token=${TOKEN}`, 'zuz://connect/abc', `https://zuzime.com/r#${TOKEN}`,
      `zuz://r#${TOKEN}`, 'zuz://wallet/send?to=x', 'https://evil.example/x', '', 'not a url', `zuz://invite?token=${'a'.repeat(2100)}`,
      'https://user:pw@zuzime.com/invite?token=x', 'https://zuzime.com/connect/%E0%A4%A', `zuz://auth/social?code=${TOKEN}`,
      `https://zuzime.com/auth/social?code=${TOKEN}`,
    ];
    for (const u of urls) {
      systemPathFor(u, opts);
      redirectSystemPath({ path: u, initial: true });
      redirectSystemPath({ path: u, initial: false });
    }
    expect(methods.length).toBeGreaterThan(5);
    for (const s of spies) expect(s).not.toHaveBeenCalled();
  });
});

describe('APP_LINK_PATHS (T-1270)', () => {
  it('is the frozen list of exactly the https paths the app claims', () => {
    expect(APP_LINK_PATHS).toEqual([
      { kind: 'exact', path: '/r' },
      { kind: 'prefix', path: '/r/' },
      { kind: 'exact', path: '/invite' },
      { kind: 'exact', path: '/join' },
      { kind: 'exact', path: '/link' },
      { kind: 'prefix', path: '/connect/' },
      { kind: 'exact', path: '/auth/social' },
    ]);
    expect(Object.isFrozen(APP_LINK_PATHS)).toBe(true);
    for (const entry of APP_LINK_PATHS) expect(Object.isFrozen(entry)).toBe(true);
  });

  it('systemPathFor answers each entry as the card says', () => {
    const at = (p: string) => systemPathFor(`https://zuzime.com${p}`, opts);
    expect(at('/r')).toBe('/');
    expect(at('/r/x')).toBe('/');
    expect(at('/invite?token=t')).toBe('/invite?token=t');
    expect(at('/join?token=t')).toBe('/join?token=t');
    expect(at('/link?token=t')).toBe('/link?token=t');
    expect(at('/connect/x')).toBe('/connect/x');
    expect(at('/auth/social')).toBe('');
  });

  it('sends near misses to home', () => {
    for (const p of ['/rx', '/register', '/invitefoo', '/invite/x', '/joinx', '/linkx', '/link/x', '/connect']) {
      expect(systemPathFor(`https://zuzime.com${p}`, opts), p).toBe('/');
    }
  });
});
