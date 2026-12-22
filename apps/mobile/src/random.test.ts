// T-1930: Hermes has no Web Crypto, so a phone build brings its own source of random ids before anything else runs.
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isUuid, uuidv7 } from '@zuz/domain';
import { installRandom, randomFromUuid } from './random.ts';

const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');
const real = globalThis.crypto;
const v4 = () => real.randomUUID();
afterEach(() => vi.unstubAllGlobals());

describe('random ids on a phone (T-1930)', () => {
  it('an engine without `crypto` can make a uuidv7 and a random UUID once it is installed', () => {
    vi.stubGlobal('crypto', undefined);
    expect(() => uuidv7()).toThrow(TypeError);
    installRandom(globalThis, v4);
    const ids = Array.from({ length: 500 }, () => uuidv7());
    expect(new Set(ids).size).toBe(500);
    expect(ids.every(isUuid)).toBe(true);
    expect(globalThis.crypto.randomUUID()).toMatch(/^[0-9a-f-]{14}4/);
  });

  it('takes the 14 whole random bytes of each UUID, never the two that hold fixed bits, and fills any length and view', () => {
    let n = 0;
    const source = randomFromUuid(() => ['00010203-0405-4607-8809-0A0B0C0D0E0F', '10111213-1415-4617-9819-1a1b1c1d1e1f'][n++]!);
    const a = source.getRandomValues(new Uint8Array(20));
    expect([...a]).toEqual([0, 1, 2, 3, 4, 5, 7, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21]);
    expect(n).toBe(2);
    const whole = new Uint8Array(16);
    randomFromUuid(v4).getRandomValues(whole.subarray(4, 8));
    expect([...whole.subarray(0, 4), ...whole.subarray(8)]).toEqual(Array(12).fill(0));
    expect(randomFromUuid(v4).getRandomValues(new Uint8Array(0))).toHaveLength(0);
    expect(randomFromUuid(v4).getRandomValues(new Uint32Array(2))).toHaveLength(2);
    expect(() => randomFromUuid(v4).getRandomValues(new Uint8Array(65_537))).toThrow('65536');
  });

  it('every byte value turns up: nothing is fixed or cut', () => {
    const seen = new Set(randomFromUuid(v4).getRandomValues(new Uint8Array(20_000)));
    expect(seen.size).toBe(256);
  });

  it('refuses a platform answer that is not a version 4 UUID', () => {
    for (const bad of ['', 'nope', '00010203-0405-7607-8809-0a0b0c0d0e0f', '00010203-0405-4607-0809-0a0b0c0d0e0f']) {
      expect(() => randomFromUuid(() => bad).randomUUID()).toThrow('version 4');
      expect(() => randomFromUuid(() => bad).getRandomValues(new Uint8Array(1))).toThrow('version 4');
    }
  });

  it("leaves an engine's own functions alone and fills in only what is missing", () => {
    const own = { getRandomValues: () => 'own', randomUUID: () => 'own' };
    const full = { crypto: own };
    installRandom(full, v4);
    expect(full.crypto).toBe(own);
    expect([own.getRandomValues(), own.randomUUID()]).toEqual(['own', 'own']);
    const part: { crypto: Record<string, unknown> } = { crypto: { getRandomValues: own.getRandomValues } };
    installRandom(part, v4);
    expect(part.crypto['getRandomValues']).toBe(own.getRandomValues);
    expect((part.crypto['randomUUID'] as () => string)()).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('the entry runs the polyfills before the router, and only a phone installs anything', () => {
    expect(JSON.parse(read('../package.json')).main).toBe('entry.ts');
    expect([...read('../entry.ts').matchAll(/^import '(.+)';$/gm)].map((m) => m[1])).toEqual(['./src/polyfills', 'expo-router/entry']);
    expect(read('./polyfills.native.ts')).toContain('installRandom(globalThis, () => uuid.v4())');
    expect(read('./polyfills.ts')).not.toContain('import');
  });
});

describe('the list of screens (T-1930)', () => {
  const pattern = /^ {2}\/(.+)\/,$/m.exec(read('./router-context.js'))![1]!;
  const isScreen = (f: string) => new RegExp(pattern).test(f);

  it('has every screen and layout, and no model', () => {
    for (const f of ['./_layout.tsx', './index.tsx', './(tabs)/home.tsx', './payout/[id].tsx', './settings/assistants/index.tsx', './(auth)/sign-in.tsx']) expect(isScreen(f), f).toBe(true);
    for (const f of ['./intent.model.ts', './(tabs)/home.model.ts', './settings/assistants/grants.model.ts', './x.model.tsx', './thing+api.ts', './+html.tsx', './+middleware.ts']) expect(isScreen(f), f).toBe(false);
  });

  it("the bundler takes this list in place of the router's own", () => {
    expect(read('../metro.config.js')).toContain("name === 'expo-router/_ctx'");
  });
});
