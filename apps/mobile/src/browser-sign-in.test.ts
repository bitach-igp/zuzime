// TST-AUTH-004 (REQ-AUTH-004, T-1919): the system sign-in browser behind the `BrowserSignIn` seam. Both native modules are fakes; nothing
// here loads expo-web-browser or expo-crypto.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBrowserSignIn, phoneBrowserSignIn, type BrowserModule, type CryptoModule } from './browser-sign-in.ts';
import { APP_LINK_PATHS, LINK_HOST, SOCIAL_RETURN_ADDRESS } from './deep-links.ts';
import { nativeBindings } from './native-bindings.ts';

const CODE = 'CODE-abcdefghijklmnopqrstuvwxyz_0123456789A';
const OTHER = 'OTHER-bcdefghijklmnopqrstuvwxyz_0123456789A';
const PAGE = 'https://provider.example/authorize?state=s';
const RETURN = 'https://zuzime.com/auth/social';
/** RFC 7636, appendix B: the 32 octets, their verifier and its S256 challenge. */
const OCTETS = [116, 24, 223, 180, 151, 153, 224, 37, 79, 250, 96, 125, 216, 173, 187, 186, 22, 212, 37, 77, 105, 214, 191, 240, 91, 88, 5, 88, 83, 132, 141, 121];
const VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
const CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';

type Opened = { url: string; redirect: string | null | undefined; options: unknown; answer: (r: { type: string; url?: string }) => void; fail: (e: Error) => void };

function fakes(over: { bytes?: () => Promise<Uint8Array>; dismiss?: () => void } = {}) {
  const opened: Opened[] = [];
  let made = 0;
  const dismissed = vi.fn(over.dismiss ?? (() => undefined));
  const browser = {
    openAuthSessionAsync: (url: string, redirect?: string | null, options?: unknown) => new Promise((answer, fail) => void opened.push({ url, redirect, options, answer: answer as Opened['answer'], fail })),
    dismissAuthSession: dismissed,
  } as unknown as BrowserModule;
  // The first flow gets the vector's octets, each later one its own.
  const bytes = vi.fn(over.bytes ?? (async () => Uint8Array.from(OCTETS, (b) => (b + made) % 256)));
  const crypto = {
    getRandomBytesAsync: (n: number) => bytes().then((b) => ((made += 1), expect(n).toBe(32), b)),
    digestStringAsync: async (algorithm: string, data: string, options: { encoding: string }) => {
      expect([algorithm, options.encoding]).toEqual(['SHA-256', 'base64']);
      return createHash('sha256').update(data).digest('base64');
    },
    CryptoDigestAlgorithm: { SHA256: 'SHA-256' },
    CryptoEncoding: { BASE64: 'base64' },
  } as unknown as CryptoModule;
  return { opened, dismissed, browser, crypto, signIn: createBrowserSignIn(browser, crypto) };
}

const tick = () => new Promise((r) => setTimeout(r, 0));
const begin = async () => PAGE;

/** One flow that ends with what the browser answers. */
async function endingWith(answer: { type: string; url?: string }) {
  const f = fakes();
  const run = f.signIn.run(begin);
  await tick();
  f.opened[0]!.answer(answer);
  return run;
}
const returning = (url: string) => endingWith({ type: 'success', url });

afterEach(() => vi.restoreAllMocks());

describe('the browser flow (T-1919, TST-AUTH-004)', () => {
  it('sends the S256 challenge of its verifier, and gives the code out with that verifier', async () => {
    const f = fakes();
    const challenges: string[] = [];
    const run = f.signIn.run(async (challenge) => (challenges.push(challenge), PAGE));
    await tick();
    expect(challenges).toEqual([CHALLENGE]);
    expect(f.opened.map(({ url, redirect, options }) => ({ url, redirect, options }))).toStrictEqual([{ url: PAGE, redirect: RETURN, options: { preferUniversalLinks: true } }]);
    f.opened[0]!.answer({ type: 'success', url: `${RETURN}?code=${CODE}` });
    expect(await run).toEqual({ status: 'code', code: CODE, verifier: VERIFIER });
    expect(f.opened).toHaveLength(1);
  });

  it('makes a new verifier for every flow', async () => {
    const f = fakes();
    const verifiers: string[] = [];
    for (const i of [0, 1]) {
      const run = f.signIn.run(begin);
      await tick();
      f.opened[i]!.answer({ type: 'success', url: `${RETURN}?code=${CODE}` });
      const back = await run;
      if (back.status === 'code') verifiers.push(back.verifier);
    }
    expect(verifiers).toHaveLength(2);
    expect(verifiers[0]).not.toBe(verifiers[1]);
    for (const v of verifiers) expect(v).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('a browser that is closed or dismissed is cancelled', async () => {
    expect(await endingWith({ type: 'cancel' })).toEqual({ status: 'cancelled' });
    expect(await endingWith({ type: 'dismiss' })).toEqual({ status: 'cancelled' });
  });

  it('a return that does not reach the app ends as cancelled with no verifier, and the next try is a new flow (T-2129)', async () => {
    const f = fakes();
    const challenges: string[] = [];
    const start = async (challenge: string) => (challenges.push(challenge), PAGE);
    const first = f.signIn.run(start);
    await tick();
    f.opened[0]!.answer({ type: 'dismiss' });
    expect(await first).toStrictEqual({ status: 'cancelled' });
    const second = f.signIn.run(start);
    await tick();
    f.opened[1]!.answer({ type: 'success', url: `${RETURN}?code=${CODE}` });
    const back = await second;
    expect(back).toMatchObject({ status: 'code', code: CODE });
    expect(back).not.toMatchObject({ verifier: VERIFIER });
    expect(challenges).toHaveLength(2);
    expect(challenges[1]).not.toBe(challenges[0]);
  });

  it('reads the three outcomes the server sends, and any other as refused', async () => {
    expect(await returning(`${RETURN}?error=cancelled`)).toEqual({ status: 'cancelled' });
    expect(await returning(`${RETURN}?error=unavailable`)).toEqual({ status: 'unavailable' });
    expect(await returning(`${RETURN}?error=refused`)).toEqual({ status: 'refused' });
    expect(await returning(`${RETURN}?error=toString`)).toEqual({ status: 'refused' });
    expect(await returning(`${RETURN}?error=`)).toEqual({ status: 'refused' });
  });

  it.each([
    ['the app scheme', `zuz://auth/social?code=${CODE}`],
    ['the app scheme and this host', `zuz://zuzime.com/auth/social?code=${CODE}`],
    ['plain http', `http://zuzime.com/auth/social?code=${CODE}`],
    ['a longer scheme', `xhttps://zuzime.com/auth/social?code=${CODE}`],
    ['another host', `https://evil.example/auth/social?code=${CODE}`],
    ['a longer host', `https://zuzime.com.evil.example/auth/social?code=${CODE}`],
    ['a subdomain', `https://www.zuzime.com/auth/social?code=${CODE}`],
    ['another path', `https://zuzime.com/auth/other?code=${CODE}`],
    ['a longer path', `https://zuzime.com/auth/socialx?code=${CODE}`],
    ['a path below it', `https://zuzime.com/auth/social/x?code=${CODE}`],
    ['a slash at the end', `https://zuzime.com/auth/social/?code=${CODE}`],
    ['a port', `https://zuzime.com:8443/auth/social?code=${CODE}`],
    ['the default port written out', `https://zuzime.com:443/auth/social?code=${CODE}`],
    ['a user', `https://user@zuzime.com/auth/social?code=${CODE}`],
    ['two codes', `${RETURN}?code=${CODE}&code=${OTHER}`],
    ['the same code twice', `${RETURN}?code=${CODE}&code=${CODE}`],
    ['a code and an error', `${RETURN}?code=${CODE}&error=cancelled`],
    ['an error and a code', `${RETURN}?error=cancelled&code=${CODE}`],
    ['two errors', `${RETURN}?error=cancelled&error=cancelled`],
    ['no code', `${RETURN}?state=x`],
    ['no query', RETURN],
    ['an empty code', `${RETURN}?code=`],
    ['a short code', `${RETURN}?code=${CODE.slice(1)}`],
    ['a long code', `${RETURN}?code=${CODE}A`],
    ['a code of other characters', `${RETURN}?code=${CODE.slice(1)}.`],
    ['a code and a line end', `${RETURN}?code=${CODE}%0A`],
    ['a code in the fragment', `${RETURN}#code=${CODE}`],
    ['a code behind the fragment', `${RETURN}?x=1#&code=${CODE}`],
  ])('refuses a return address with %s', async (_, url) => {
    expect(CODE).toHaveLength(43);
    expect(OTHER).toHaveLength(43);
    expect(await returning(url)).toEqual({ status: 'refused' });
  });

  it('a success with no address is refused, and an answer of another kind is unavailable', async () => {
    expect(await endingWith({ type: 'success' })).toEqual({ status: 'refused' });
    expect(await endingWith({ type: 'locked' })).toEqual({ status: 'unavailable' });
    expect(await endingWith({ type: 'opened' })).toEqual({ status: 'unavailable' });
  });

  it('a browser that does not open, and random bytes that do not come, are unavailable', async () => {
    const f = fakes();
    const run = f.signIn.run(begin);
    await tick();
    f.opened[0]!.fail(new Error('no browser'));
    expect(await run).toEqual({ status: 'unavailable' });

    for (const bytes of [async () => Promise.reject(new Error('none')), async () => new Uint8Array(8)]) {
      const none = fakes({ bytes });
      const start = vi.fn(begin);
      expect(await none.signIn.run(start)).toEqual({ status: 'unavailable' });
      expect(start).not.toHaveBeenCalled();
    }
  });

  it('opens an https page and nothing else', async () => {
    for (const url of ['http://provider.example/a', 'javascript:alert(1)', 'zuz://auth/social', '']) {
      const f = fakes();
      expect(await f.signIn.run(async () => url), url).toEqual({ status: 'unavailable' });
      expect(f.opened, url).toHaveLength(0);
    }
  });

  it("a start that fails keeps its own error for the caller, opens no browser and leaves the next flow free", async () => {
    const f = fakes();
    const refusal = new Error('RATE_LIMITED');
    await expect(f.signIn.run(() => Promise.reject(refusal))).rejects.toBe(refusal);
    expect(f.opened).toHaveLength(0);
    const run = f.signIn.run(begin);
    await tick();
    f.opened[0]!.answer({ type: 'cancel' });
    expect(await run).toEqual({ status: 'cancelled' });
    expect(f.dismissed).not.toHaveBeenCalled();
  });

  it('a second start ends the first: its browser closes, and its late return is dropped', async () => {
    const f = fakes();
    const first = f.signIn.run(begin);
    await tick();
    const second = f.signIn.run(begin);
    expect(await first).toEqual({ status: 'cancelled' });
    expect(f.dismissed).toHaveBeenCalledTimes(1);
    await tick();
    f.opened[0]!.answer({ type: 'success', url: `${RETURN}?code=${OTHER}` });
    await tick();
    f.opened[1]!.answer({ type: 'success', url: `${RETURN}?code=${CODE}` });
    const back = await second;
    expect(back).toMatchObject({ status: 'code', code: CODE });
    expect(back).not.toMatchObject({ verifier: VERIFIER });
  });

  it('a first flow that was still asking for its page opens no browser after the second began', async () => {
    const f = fakes();
    let page!: (url: string) => void;
    const first = f.signIn.run(() => new Promise((r) => (page = r)));
    await tick();
    const second = f.signIn.run(async () => 'https://provider.example/second');
    expect(await first).toEqual({ status: 'cancelled' });
    page(PAGE);
    await tick();
    expect(f.opened.map((o) => o.url)).toEqual(['https://provider.example/second']);
    f.opened[0]!.answer({ type: 'cancel' });
    await second;
  });

  it('end() cancels the open flow, also where the platform cannot close the browser, and does nothing when none is open', async () => {
    const f = fakes({ dismiss: () => { throw new Error('not on this platform'); } });
    f.signIn.end();
    expect(f.dismissed).not.toHaveBeenCalled();
    const run = f.signIn.run(begin);
    await tick();
    f.signIn.end();
    expect(await run).toEqual({ status: 'cancelled' });
    f.signIn.end();
    expect(f.dismissed).toHaveBeenCalledTimes(1);
  });

  it('writes nothing to the console, whatever happens', async () => {
    const target = console as unknown as Record<string, (...a: unknown[]) => void>;
    const spies = Object.keys(target).filter((k) => typeof target[k] === 'function').map((k) => vi.spyOn(target, k).mockImplementation(() => undefined));
    await returning(`${RETURN}?code=${CODE}`);
    await returning(`${RETURN}?code=${CODE}&error=refused`);
    await returning(`https://zuzime.com/auth/other?code=${CODE}`);
    await endingWith({ type: 'cancel' });
    const f = fakes();
    const run = f.signIn.run(begin);
    await tick();
    f.opened[0]!.fail(new Error(`failed ${CODE}`));
    await run;
    expect(spies.length).toBeGreaterThan(5);
    for (const s of spies) expect(s).not.toHaveBeenCalled();
  });
});

describe('which phones have the browser sign-in (T-2129, TST-AUTH-004)', () => {
  const on = (OS: string, Version: string | number) => {
    const f = fakes();
    return { opened: f.opened, signIn: phoneBrowserSignIn({ OS, Version }, f.browser, f.crypto) };
  };

  it.each([
    ['ios', '17.4'],
    ['ios', '17.4.1'],
    ['ios', '17.10'],
    ['ios', '18'],
    ['ios', '26.0'],
    ['android', 24],
    ['android', 36],
  ] as const)('%s %s has it', async (os, version) => {
    const phone = on(os, version);
    const run = phone.signIn!.run(begin);
    await tick();
    phone.opened[0]!.answer({ type: 'success', url: `${RETURN}?code=${CODE}` });
    expect(await run).toMatchObject({ status: 'code', code: CODE });
  });

  it.each([
    ['ios', '17.3'],
    ['ios', '17.3.9'],
    ['ios', '17.0'],
    ['ios', '17'],
    ['ios', '16.7.2'],
    ['ios', '9.9'],
    ['ios', ''],
    ['ios', 'unknown'],
    ['web', ''],
    ['macos', '14.4'],
    ['windows', 19041],
  ] as const)('%s %s has none', (os, version) => {
    expect(on(os, version).signIn).toBeUndefined();
  });
});

describe('the browser modules stay behind the native seam (T-1919)', () => {
  const root = path.resolve(import.meta.dirname, '..');
  const json = <T,>(rel: string): T => JSON.parse(readFileSync(path.join(root, rel), 'utf8')) as T;
  const files = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : /\.[jt]sx?$/.test(e.name) && !/\.test\./.test(e.name) ? [path.join(dir, e.name)] : []));

  it('one file loads them, and it is the one the web bundle does not take', () => {
    const loads = /^\s*(?:import|export)\s+(?!type\b)[^;]*?from\s+['"]expo-(?:web-browser|crypto)['"]|(?:import|require)\(\s*['"]expo-(?:web-browser|crypto)['"]|^\s*import\s+['"]expo-(?:web-browser|crypto)['"]/m;
    const all = [...files(path.join(root, 'src')), ...files(path.join(root, 'app')), path.join(root, 'entry.ts')];
    expect(all.length).toBeGreaterThan(100);
    expect(all.filter((f) => loads.test(readFileSync(f, 'utf8'))).map((f) => path.relative(root, f))).toEqual([path.join('src', 'native-bindings.native.ts')]);
    expect(nativeBindings()).toBeUndefined();
  });

  it('the native build makes it only through the choice of phones (T-2129)', () => {
    const native = readFileSync(path.join(root, 'src', 'native-bindings.native.ts'), 'utf8');
    expect(native).toContain('phoneBrowserSignIn(Platform, webBrowser, crypto)');
    expect(native).not.toContain('createBrowserSignIn');
  });

  it('both are pinned exactly, inside the range of the SDK in use', () => {
    const deps = json<{ dependencies: Record<string, string> }>('package.json').dependencies;
    const range = json<Record<string, string>>('node_modules/expo/bundledNativeModules.json');
    for (const [name, pin] of [['expo-web-browser', '58.1.0'], ['expo-crypto', '58.0.9']] as const) {
      expect(deps[name]).toBe(pin);
      const [, minor, least] = /^~58\.(\d+)\.(\d+)$/.exec(range[name] ?? '') ?? [];
      expect(pin.split('.').slice(0, 2).join('.'), name).toBe(`58.${minor}`);
      expect(Number(pin.split('.')[2]), name).toBeGreaterThanOrEqual(Number(least));
    }
  });

  it('the return address is the one the API sends the browser to', () => {
    expect(SOCIAL_RETURN_ADDRESS).toBe(RETURN);
    expect(readFileSync(path.join(root, '../api/src/auth/social-flow.ts'), 'utf8')).toContain(`SOCIAL_APP_ADDRESS = '${RETURN}'`);
    expect(APP_LINK_PATHS.filter((e) => e.kind === 'exact').map((e) => `https://${LINK_HOST}${e.path}`)).toContain(RETURN);
    expect(json<{ expo: { ios: { associatedDomains: string[] } } }>('app.json').expo.ios.associatedDomains).toContain(`webcredentials:${LINK_HOST}`);
  });
});
