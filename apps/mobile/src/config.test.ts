// Build-time configuration and the release files it must agree with (T-0058). The first block drives `parseMobileConfig`; the rest
// reads app.json, eas.json and the web site's app-ids.ts as files, so a profile or an id that drifts fails here and not on a store.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ConfigError } from '@zuz/domain';
import appConfig, { PREVIEW_WEBCREDENTIALS, STAGING_WEBCREDENTIALS } from '../app.config.ts';
import { APP_LINK_PATHS, LINK_HOST } from './deep-links.ts';
import { parseMobileConfig, PROD_API_URL, STAGING_API_URL } from './config.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (rel: string) => readFileSync(path.resolve(here, rel), 'utf8');
const json = <T>(rel: string) => JSON.parse(read(rel)) as T;
const EMAIL = 'support@zuzime.com';
/** T-1482: the preview profile's API is the standing preview API (infra/preview, standing = true), a host under staging. */
const PREVIEW_API_URL = 'https://preview.staging.zuzime.com';
const prod = (url?: string) => ({ EXPO_PUBLIC_API_URL: url, EXPO_PUBLIC_APP_ENV: 'prod', EXPO_PUBLIC_SUPPORT_EMAIL: EMAIL });
const messageOf = (f: () => unknown): string => {
  try {
    f();
  } catch (e) {
    expect(e).toBeInstanceOf(ConfigError);
    return (e as Error).message;
  }
  throw new Error('expected a ConfigError');
};

describe('parseMobileConfig per environment (T-0058)', () => {
  it('a production build takes only the production API, with or without /v1 and a trailing slash', () => {
    expect(parseMobileConfig(prod(PROD_API_URL))).toEqual({ apiUrl: 'https://api.zuzime.com', appEnv: 'prod', support: { email: EMAIL } });
    expect(parseMobileConfig(prod(`${PROD_API_URL}/v1/`)).apiUrl).toBe('https://api.zuzime.com/v1');
    expect(parseMobileConfig(prod('https://API.ZUZIME.COM')).apiUrl).toBe('https://api.zuzime.com');
  });

  it('rejects a production profile whose API URL is not the production one', () => {
    const bad = [STAGING_API_URL, 'https://api.other.example', 'https://api.zuzime.com.evil.example', 'https://evil.example/api.zuzime.com', 'https://api.zuzime.com:8443', 'https://user:pw@api.zuzime.com', 'http://api.zuzime.com', 'http://localhost:3000'];
    for (const url of bad) expect(() => parseMobileConfig(prod(url)), url).toThrow(ConfigError);
  });

  it('a production build with no API URL, no environment, or an empty one fails closed, naming the keys', () => {
    expect(messageOf(() => parseMobileConfig({ EXPO_PUBLIC_APP_ENV: 'prod', EXPO_PUBLIC_SUPPORT_EMAIL: EMAIL }))).toMatch(/Missing configuration: EXPO_PUBLIC_API_URL/);
    expect(messageOf(() => parseMobileConfig({ EXPO_PUBLIC_API_URL: PROD_API_URL, EXPO_PUBLIC_SUPPORT_EMAIL: EMAIL }))).toMatch(/Missing configuration: EXPO_PUBLIC_APP_ENV/);
    expect(messageOf(() => parseMobileConfig(prod('')))).toMatch(/Missing configuration: EXPO_PUBLIC_API_URL/);
    expect(() => parseMobileConfig({})).toThrow(ConfigError);
  });

  it('the production API is refused by any other environment, so a development or staging build can never talk to production', () => {
    for (const appEnv of ['development', 'test', 'preview', 'staging']) {
      expect(() => parseMobileConfig({ EXPO_PUBLIC_API_URL: PROD_API_URL, EXPO_PUBLIC_APP_ENV: appEnv }), appEnv).toThrow(/production API/);
    }
  });

  it('staging and preview builds take a host under zuzime.com that is not the production one', () => {
    for (const appEnv of ['staging', 'preview']) {
      expect(parseMobileConfig({ EXPO_PUBLIC_API_URL: STAGING_API_URL, EXPO_PUBLIC_APP_ENV: appEnv, EXPO_PUBLIC_SUPPORT_EMAIL: EMAIL }).apiUrl).toBe(STAGING_API_URL);
      for (const url of ['https://api.other.example', 'http://localhost:3000', 'https://evilzuzime.com', 'https://zuzime.com.evil.example']) {
        expect(() => parseMobileConfig({ EXPO_PUBLIC_API_URL: url, EXPO_PUBLIC_APP_ENV: appEnv }), `${appEnv} ${url}`).toThrow(ConfigError);
      }
    }
  });

  it('staging and preview need a host UNDER staging.zuzime.com; any other zuzime.com host (market APIs, app, apex, lookalikes) is refused in every non-prod environment', () => {
    const wrong = ['https://api-il.zuzime.com', 'https://api-us.zuzime.com', 'https://app.zuzime.com', 'https://zuzime.com', 'https://xn--pi-6kc.zuzime.com', 'https://\u0430pi.zuzime.com', 'https://evil-staging.zuzime.com'];
    for (const appEnv of ['development', 'test', 'preview', 'staging']) {
      for (const url of wrong) expect(() => parseMobileConfig({ EXPO_PUBLIC_API_URL: url, EXPO_PUBLIC_APP_ENV: appEnv }), `${appEnv} ${url}`).toThrow(ConfigError);
    }
    for (const appEnv of ['staging', 'preview']) for (const url of ['https://example.test', 'https://staging.zuzime.com.evil.example']) expect(() => parseMobileConfig({ EXPO_PUBLIC_API_URL: url, EXPO_PUBLIC_APP_ENV: appEnv }), `${appEnv} ${url}`).toThrow(ConfigError);
  });

  it('every environment refuses userinfo, a port, a query, a fragment, another path and a trailing-dot host, whatever the host', () => {
    const shapes = ['https://u:p@api.staging.zuzime.com', 'https://api.staging.zuzime.com:8443', 'https://api.staging.zuzime.com/x?y=1#z', 'https://api.staging.zuzime.com/?y=1', 'https://api.staging.zuzime.com/#z', 'https://api.staging.zuzime.com/other', 'https://api.staging.zuzime.com.', 'https://api.zuzime.com@evil.example', 'https://api.zuzime.com.', 'https://api.zuzime.com\\@evil.example', 'http://localhost:3000/x', 'http://u@localhost:3000'];
    for (const appEnv of ['development', 'preview', 'staging']) {
      for (const url of shapes) expect(() => parseMobileConfig({ EXPO_PUBLIC_API_URL: url, EXPO_PUBLIC_APP_ENV: appEnv }), `${appEnv} ${url}`).toThrow(ConfigError);
    }
    for (const url of ['https://api.zuzime.com/x?y=1#z', 'https://api.zuzime.com/?y=1', 'https://api.zuzime.com/#z', 'https://api.zuzime.com/other', 'https://api.zuzime.com\\@evil.example', 'https://api.zuzime.com.', 'https://evil.example@api.zuzime.com']) {
      expect(() => parseMobileConfig(prod(url)), `prod ${url}`).toThrow(ConfigError);
    }
  });

  it('a development build can never reach the production API, however the host is spelled', () => {
    for (const url of ['https://api.zuzime.com.', 'https://api.zuzime.com@evil.example', 'https://API.ZUZIME.COM', 'https://api%2Ezuzime.com', 'https://api.zuzime.com:443']) {
      expect(() => parseMobileConfig({ EXPO_PUBLIC_API_URL: url, EXPO_PUBLIC_APP_ENV: 'development' }), url).toThrow(ConfigError);
    }
    // A different registrable domain that merely starts with the prod host is not ours and is the development build's own business.
    expect(parseMobileConfig({ EXPO_PUBLIC_API_URL: 'https://api.zuzime.com.evil.example', EXPO_PUBLIC_APP_ENV: 'development' }).appEnv).toBe('development');
  });

  it('a development build keeps its loopback and https freedoms (T-0033)', () => {
    expect(parseMobileConfig({ EXPO_PUBLIC_API_URL: 'http://localhost:3000/', EXPO_PUBLIC_APP_ENV: 'development' })).toEqual({ apiUrl: 'http://localhost:3000', appEnv: 'development' });
    expect(parseMobileConfig({ EXPO_PUBLIC_API_URL: STAGING_API_URL, EXPO_PUBLIC_APP_ENV: 'development' }).appEnv).toBe('development');
    expect(() => parseMobileConfig({ EXPO_PUBLIC_API_URL: 'http://api.example.test', EXPO_PUBLIC_APP_ENV: 'development' })).toThrow(/must be https/);
  });

  it('an error names keys and never prints a value', () => {
    const msg = messageOf(() => parseMobileConfig(prod('https://secret-host.example/token-abc')));
    expect(msg).toContain('EXPO_PUBLIC_API_URL');
    expect(msg).not.toMatch(/secret-host|token-abc/);
  });
});

interface EasProfile {
  developmentClient?: boolean;
  distribution?: string;
  channel?: string;
  node?: string;
  extends?: string;
  android?: Record<string, unknown>;
  ios?: Record<string, unknown>;
  env?: Record<string, string>;
}
interface Eas {
  cli?: { version?: string; appVersionSource?: string };
  build: Record<string, EasProfile>;
}

describe('support contacts in the build config (T-1267)', () => {
  const build = (appEnv: string, extra: Record<string, string | undefined> = {}) => ({ EXPO_PUBLIC_API_URL: STAGING_API_URL, EXPO_PUBLIC_APP_ENV: appEnv, ...extra });
  const email = { EXPO_PUBLIC_SUPPORT_EMAIL: EMAIL };

  it('the support e-mail is required for every build but development, and must be an address; the error names the key, not the value', () => {
    for (const appEnv of ['preview', 'staging', 'test']) expect(messageOf(() => parseMobileConfig(build(appEnv))), appEnv).toMatch(/Missing configuration: EXPO_PUBLIC_SUPPORT_EMAIL/);
    expect(messageOf(() => parseMobileConfig({ EXPO_PUBLIC_API_URL: PROD_API_URL, EXPO_PUBLIC_APP_ENV: 'prod' }))).toMatch(/Missing configuration: EXPO_PUBLIC_SUPPORT_EMAIL/);
    expect(() => parseMobileConfig(build('preview', { EXPO_PUBLIC_SUPPORT_EMAIL: '' }))).toThrow(/EXPO_PUBLIC_SUPPORT_EMAIL/);
    for (const bad of ['not-an-address', 'a@b', 'two words@zuzime.com', '@zuzime.com']) {
      const msg = messageOf(() => parseMobileConfig(build('preview', { EXPO_PUBLIC_SUPPORT_EMAIL: bad })));
      expect(msg, bad).toContain('EXPO_PUBLIC_SUPPORT_EMAIL');
      expect(msg).not.toContain(bad);
    }
    expect(() => parseMobileConfig(build('development', { EXPO_PUBLIC_SUPPORT_EMAIL: 'not-an-address' }))).toThrow(/EXPO_PUBLIC_SUPPORT_EMAIL/);
  });

  it('a development build may leave every contact out, and then carries no support at all', () => {
    expect(parseMobileConfig(build('development'))).toEqual({ apiUrl: STAGING_API_URL, appEnv: 'development' });
    expect('support' in parseMobileConfig(build('development'))).toBe(false);
  });

  it('reads the optional phone, WhatsApp, emergency number and FAQ address, only when present', () => {
    expect(parseMobileConfig(build('preview', email)).support).toEqual({ email: EMAIL });
    expect(
      parseMobileConfig(build('preview', { ...email, EXPO_PUBLIC_SUPPORT_PHONE: '+97231234567', EXPO_PUBLIC_SUPPORT_WHATSAPP: '+972501234567', EXPO_PUBLIC_EMERGENCY_PHONE: '+97239999999', EXPO_PUBLIC_FAQ_URL: 'https://zuzime.com/help' })).support,
    ).toEqual({ email: EMAIL, helpLine: '+97231234567', whatsapp: '+972501234567', emergency: '+97239999999', faqUrl: 'https://zuzime.com/help' });
    // An empty value is an absent one.
    expect(parseMobileConfig(build('preview', { ...email, EXPO_PUBLIC_SUPPORT_PHONE: '', EXPO_PUBLIC_EMERGENCY_PHONE: '' })).support).toEqual({ email: EMAIL });
  });

  it('refuses a phone that is not E.164 and an FAQ address that is not https on zuzime.com, naming the key only', () => {
    for (const key of ['EXPO_PUBLIC_SUPPORT_PHONE', 'EXPO_PUBLIC_SUPPORT_WHATSAPP', 'EXPO_PUBLIC_EMERGENCY_PHONE']) {
      for (const bad of ['0501234567', '+0123456789', '972501234567', '+97250 123', '+972abc']) {
        const msg = messageOf(() => parseMobileConfig(build('preview', { ...email, [key]: bad })));
        expect(msg, `${key} ${bad}`).toContain(key);
        expect(msg).not.toContain(bad);
      }
    }
    for (const bad of ['http://zuzime.com/help', 'https://evil.example/help', 'https://zuzime.com.evil.example', 'https://evilzuzime.com', 'https://u:p@zuzime.com', 'not a url']) {
      expect(() => parseMobileConfig(build('preview', { ...email, EXPO_PUBLIC_FAQ_URL: bad })), bad).toThrow(/EXPO_PUBLIC_FAQ_URL/);
    }
    expect(parseMobileConfig(build('preview', { ...email, EXPO_PUBLIC_FAQ_URL: 'https://help.zuzime.com/faq' })).support?.faqUrl).toBe('https://help.zuzime.com/faq');
  });
});

describe('eas.json (T-0058)', () => {
  const eas = json<Eas>('../eas.json');
  const envOf = (name: string) => ({ EXPO_PUBLIC_API_URL: eas.build[name]?.env?.EXPO_PUBLIC_API_URL, EXPO_PUBLIC_APP_ENV: eas.build[name]?.env?.EXPO_PUBLIC_APP_ENV, EXPO_PUBLIC_SUPPORT_EMAIL: eas.build[name]?.env?.EXPO_PUBLIC_SUPPORT_EMAIL });

  it('has the profiles development, preview and production, plus review (the D4 review build)', () => {
    expect(Object.keys(eas.build).sort()).toEqual(['development', 'preview', 'production', 'review']);
  });

  it('every profile parses under the app config rules, with its own environment and API', () => {
    expect(parseMobileConfig(envOf('development'))).toEqual({ apiUrl: STAGING_API_URL, appEnv: 'development' });
    expect(parseMobileConfig(envOf('preview'))).toEqual({ apiUrl: PREVIEW_API_URL, appEnv: 'preview', support: { email: EMAIL } });
    expect(parseMobileConfig(envOf('review'))).toEqual({ apiUrl: STAGING_API_URL, appEnv: 'staging', support: { email: EMAIL } });
    expect(parseMobileConfig(envOf('production'))).toEqual({ apiUrl: PROD_API_URL, appEnv: 'prod', support: { email: EMAIL } });
  });

  it('the preview profile points at the standing preview API; development and review keep the staging API; production is unchanged (T-1482)', () => {
    expect(new URL(eas.build.preview?.env?.EXPO_PUBLIC_API_URL ?? '').host).toBe('preview.staging.zuzime.com');
    expect(eas.build.preview?.env?.EXPO_PUBLIC_API_URL).toBe(PREVIEW_API_URL);
    expect(eas.build.development?.env?.EXPO_PUBLIC_API_URL).toBe(STAGING_API_URL);
    expect(eas.build.review?.env?.EXPO_PUBLIC_API_URL).toBe(STAGING_API_URL);
    expect(eas.build.production?.env?.EXPO_PUBLIC_API_URL).toBe(PROD_API_URL);
    expect(eas.build.production?.env?.EXPO_PUBLIC_APP_ENV).toBe('prod');
  });

  it('the production profile is the only one that can point at production, and it is a store build', () => {
    for (const name of ['development', 'preview', 'review']) expect(eas.build[name]?.env?.EXPO_PUBLIC_API_URL, name).not.toContain('//api.zuzime.com');
    expect(eas.build.production?.distribution).toBe('store');
    expect(eas.build.production?.developmentClient).not.toBe(true);
  });

  it('development is an internal dev client; preview is internal; review is a store build against staging', () => {
    expect(eas.build.development?.developmentClient).toBe(true);
    expect(eas.build.development?.distribution).toBe('internal');
    expect(eas.build.preview?.distribution).toBe('internal');
    expect(eas.build.preview?.developmentClient).not.toBe(true);
    expect(eas.build.review?.distribution).toBe('store');
    expect(eas.build.review?.developmentClient).not.toBe(true);
  });

  it('holds no secret: only the EXPO_PUBLIC_ keys (the support e-mail on the three non-development profiles), no token, key, password or credentials path', () => {
    for (const [name, p] of Object.entries(eas.build)) expect(Object.keys(p.env ?? {}).sort(), name).toEqual(name === 'development' ? ['EXPO_PUBLIC_API_URL', 'EXPO_PUBLIC_APP_ENV'] : ['EXPO_PUBLIC_API_URL', 'EXPO_PUBLIC_APP_ENV', 'EXPO_PUBLIC_SUPPORT_EMAIL']);
    expect(read('../eas.json')).not.toMatch(/token|secret|password|passwd|api[_-]?key|credentialsSource|\.p8|\.p12|\.jks|keystore|serviceAccount|ascApp|appleId/i);
  });

  it('the preview, review and production profiles carry the support e-mail and no other contact (T-1267)', () => {
    for (const name of ['preview', 'review', 'production']) expect(eas.build[name]?.env?.EXPO_PUBLIC_SUPPORT_EMAIL, name).toBe('support@zuzime.com');
    for (const p of Object.values(eas.build)) for (const key of ['EXPO_PUBLIC_SUPPORT_PHONE', 'EXPO_PUBLIC_SUPPORT_WHATSAPP', 'EXPO_PUBLIC_EMERGENCY_PHONE', 'EXPO_PUBLIC_FAQ_URL']) expect(p.env?.[key]).toBeUndefined();
  });

  it('pins the EAS CLI range and takes the build number from the store side, not from a file edit', () => {
    expect(String(eas.cli?.version)).toMatch(/^>= \d+\.\d+\.\d+$/);
    expect(eas.cli?.appVersionSource).toBe('remote');
  });
});

describe('a development build works from a clean clone (T-1904)', () => {
  const eas = json<Eas>('../eas.json');
  const pkg = json<{ dependencies: Record<string, string>; devDependencies: Record<string, string> }>('../package.json');

  it('TST-APP-1904a: expo-dev-client is a runtime dependency on the SDK 58 line, so eas-cli has nothing to install', () => {
    expect(pkg.dependencies['expo-dev-client']).toMatch(/^~58\.0\.\d+$/);
    expect(pkg.devDependencies['expo-dev-client']).toBeUndefined();
  });

  // The dev launcher and dev menu are compiled into Debug builds only. A profile gets a Debug build from `developmentClient`, or by
  // naming a Debug gradle task or Xcode configuration, or by inheriting either; only `development` may.
  it('TST-APP-1904b: no profile but development asks for a Debug build, directly or by inheritance', () => {
    expect(eas.build.development?.developmentClient).toBe(true);
    for (const name of ['preview', 'review', 'production']) {
      const p = eas.build[name];
      expect(p?.developmentClient, name).toBeUndefined();
      expect(p?.extends, name).toBeUndefined();
      expect(JSON.stringify([p?.android ?? {}, p?.ios ?? {}]), name).not.toMatch(/debug|developmentClient/i);
    }
    // The Gradle property that would compile the launcher and menu into a release build.
    for (const file of ['../eas.json', '../app.json']) expect(read(file), file).not.toMatch(/configureInRelease/i);
  });

  // The config plugin would otherwise add the URL scheme `exp+zuz` to EVERY build, store builds included.
  it('TST-APP-1904c: the dev client plugin adds no URL scheme of its own', () => {
    const plugins = json<{ expo: { plugins: unknown[] } }>('../app.json').expo.plugins;
    expect(plugins).toContainEqual(['expo-dev-client', { addGeneratedScheme: false }]);
    expect(plugins).not.toContain('expo-dev-client');
  });
});

describe('the runbook says how to start a development build on a phone (T-1904)', () => {
  const doc = read('../../../docs/setup/mobile-release.md');

  // The profile's `env` reaches the native build, not the bundle that the developer's machine serves to it. `--scheme zuz` because
  // the CLI would otherwise build its link from `exp+zuz`, which the app does not register (TST-APP-1904c).
  it('TST-APP-1904g: both shells set the two variables and start Metro with the app scheme', () => {
    expect(doc).toContain('$env:EXPO_PUBLIC_API_URL = "https://api-il.staging.zuzime.com"');
    expect(doc).toContain('$env:EXPO_PUBLIC_APP_ENV = "development"');
    expect(doc).toContain('EXPO_PUBLIC_API_URL=https://api-il.staging.zuzime.com EXPO_PUBLIC_APP_ENV=development pnpm exec expo start --dev-client --scheme zuz');
    expect(doc.match(/pnpm exec expo start --dev-client --scheme zuz/g)).toHaveLength(2);
    expect(doc).not.toMatch(/C:\\Users/i);
    // The staging bundle signs with real passkeys on Android only: the iOS domain is signed in at build time (app.config.ts).
    expect(doc).toContain('To sign in on an **Android** phone with a real');
    expect(doc).toContain('An **iPhone** cannot do this with a `development` build');
  });
});

describe('no build can fetch an over-the-air update until a card turns it on (T-1904)', () => {
  const eas = json<Eas>('../eas.json');
  const pkg = json<{ dependencies: Record<string, string>; devDependencies: Record<string, string> }>('../package.json');

  it('TST-APP-1904d: expo-updates is not a dependency and app.json has no updates block', () => {
    expect({ ...pkg.dependencies, ...pkg.devDependencies }['expo-updates']).toBeUndefined();
    expect('updates' in json<{ expo: Record<string, unknown> }>('../app.json').expo).toBe(false);
  });

  // With a channel set and no expo-updates, an interactive `eas build` offers to install and configure it, defaulting to yes.
  it('TST-APP-1904e: no build profile names an update channel', () => {
    for (const [name, p] of Object.entries(eas.build)) expect(p.channel, name).toBeUndefined();
  });
});

describe('every build profile pins the Node version of the images (T-1904, T-1728)', () => {
  const eas = json<Eas>('../eas.json');
  const imageNode = /^FROM node:(\d+\.\d+\.\d+)-/m.exec(read('../../api/Dockerfile'))?.[1];

  it('TST-APP-1904f: each profile names the Dockerfile version, which is 22.13 or later on the 22 line', () => {
    expect(Object.keys(eas.build)).toHaveLength(4);
    for (const [name, p] of Object.entries(eas.build)) {
      const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(p.node ?? '');
      expect(m, `${name} has an exact node version`).not.toBeNull();
      expect(Number(m?.[1]), name).toBe(22);
      expect(Number(m?.[2]), name).toBeGreaterThanOrEqual(13);
      expect(p.node, name).toBe(imageNode);
    }
  });
});

interface AppJson {
  expo: {
    name: string;
    scheme: string;
    owner?: string;
    extra?: Record<string, unknown> & { eas?: Record<string, unknown> };
    runtimeVersion?: { policy: string };
    ios?: {
      bundleIdentifier?: string;
      associatedDomains?: string[];
      infoPlist?: Record<string, unknown>;
      privacyManifests?: {
        NSPrivacyTracking?: boolean;
        NSPrivacyCollectedDataTypes?: { NSPrivacyCollectedDataType: string; NSPrivacyCollectedDataTypeLinked: boolean; NSPrivacyCollectedDataTypeTracking: boolean; NSPrivacyCollectedDataTypePurposes: string[] }[];
        NSPrivacyAccessedAPITypes?: { NSPrivacyAccessedAPIType: string; NSPrivacyAccessedAPITypeReasons: string[] }[];
      };
    };
    android?: { package?: string; permissions?: string[]; intentFilters?: { autoVerify?: boolean; data?: { scheme: string; host: string; path?: string; pathPrefix?: string; pathPattern?: string }[]; category?: string[] }[] };
  };
}

/** Every non-test .ts and .tsx file under a directory, recursively. */
function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === 'node_modules' ? [] : sourceFiles(full);
    return /\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) ? [full] : [];
  });
}

describe('app.json and the web site agree (T-0058, owner decision 2026-12-03)', () => {
  const app = json<AppJson>('../app.json').expo;
  const ids = read('../../web/src/app-ids.ts');
  const webField = (name: string) => new RegExp(`${name}: '([^']*)'`).exec(ids)?.[1];

  it('names the product Zuz, with the zuz scheme and the com.zuzime.app ids on both stores', () => {
    expect(app.name).toBe('Zuz');
    expect(app.scheme).toBe('zuz');
    expect(app.ios?.bundleIdentifier).toBe('com.zuzime.app');
    expect(app.android?.package).toBe('com.zuzime.app');
  });

  it('the ids equal the ones the web site renders into apple-app-site-association and assetlinks.json', () => {
    expect(webField('iosBundleId')).toBe(app.ios?.bundleIdentifier);
    expect(webField('androidPackage')).toBe(app.android?.package);
  });

  it('associated domains are webcredentials (passkeys) and applinks on the launch domain, nothing else', () => {
    expect([...(app.ios?.associatedDomains ?? [])].sort()).toEqual(['applinks:zuzime.com', 'webcredentials:zuzime.com']);
  });

  it('the Android app link is verified, https only, on the launch domain, and only for the deep-link paths (T-1270)', () => {
    const filters = app.android?.intentFilters ?? [];
    expect(filters).toHaveLength(1);
    expect(filters[0]?.autoVerify).toBe(true);
    // A bare pathPrefix "/r" would also claim /rx and /register, so /r is an exact path and /r/ a prefix.
    expect(filters[0]?.data).toEqual([
      { scheme: 'https', host: 'zuzime.com', path: '/r' },
      { scheme: 'https', host: 'zuzime.com', pathPrefix: '/r/' },
      { scheme: 'https', host: 'zuzime.com', path: '/invite' },
      { scheme: 'https', host: 'zuzime.com', path: '/join' },
      { scheme: 'https', host: 'zuzime.com', path: '/link' },
      { scheme: 'https', host: 'zuzime.com', pathPrefix: '/connect/' },
      { scheme: 'https', host: 'zuzime.com', path: '/auth/social' },
    ]);
    expect(filters[0]?.data).toEqual(
      APP_LINK_PATHS.map((e) => ({ scheme: 'https', host: LINK_HOST, ...(e.kind === 'exact' ? { path: e.path } : { pathPrefix: e.path }) })),
    );
    for (const d of filters[0]?.data ?? []) expect(d.pathPattern).toBeUndefined();
    expect([...(filters[0]?.category ?? [])].sort()).toEqual(['BROWSABLE', 'DEFAULT']);
  });

  it('declares the permission strings it needs and none for the microphone, photos, location or Face ID, which no code uses (T-0059 adds Face ID only if it binds LocalAuthentication); Android has notifications and the camera (T-1922) only', () => {
    const plist = app.ios?.infoPlist ?? {};
    // The camera text is written by the expo-camera plugin, not here.
    expect(Object.keys(plist).filter((k) => /FaceID|Camera|PhotoLibrary|Microphone|Tracking|Bluetooth|Always|Location/.test(k))).toEqual([]);
    expect(app.android?.permissions).toEqual(['android.permission.POST_NOTIFICATIONS', 'android.permission.CAMERA']);
  });

  it('the privacy manifest declares no tracking, and every collected type is linked and for app functionality only', () => {
    const pm = app.ios?.privacyManifests;
    expect(pm?.NSPrivacyTracking).toBe(false);
    const types = pm?.NSPrivacyCollectedDataTypes ?? [];
    expect(types.length).toBeGreaterThan(0);
    for (const t of types) {
      expect(t.NSPrivacyCollectedDataTypeTracking, t.NSPrivacyCollectedDataType).toBe(false);
      expect(t.NSPrivacyCollectedDataTypeLinked, t.NSPrivacyCollectedDataType).toBe(true);
      expect(t.NSPrivacyCollectedDataTypePurposes, t.NSPrivacyCollectedDataType).toEqual(['NSPrivacyCollectedDataTypePurposeAppFunctionality']);
    }
    expect((pm?.NSPrivacyAccessedAPITypes ?? []).every((a) => a.NSPrivacyAccessedAPITypeReasons.length > 0)).toBe(true);
  });

  it('every type in the manifest appears in the data-use table of the runbook, the one source for the store labels', () => {
    const doc = read('../../../docs/setup/mobile-release.md');
    for (const t of app.ios?.privacyManifests?.NSPrivacyCollectedDataTypes ?? []) expect(doc, t.NSPrivacyCollectedDataType).toContain(t.NSPrivacyCollectedDataType);
  });

  it('declares no contacts usage string: no module in the app reads the address book (T-1698)', () => {
    expect(Object.keys(app.ios?.infoPlist ?? {}).filter((k) => /Contacts/i.test(k))).toEqual([]);
    expect(Object.keys(json<{ dependencies: Record<string, string> }>('../package.json').dependencies).filter((d) => /contacts/i.test(d))).toEqual([]);
    for (const file of sourceFiles(path.resolve(here, '..', 'app')).concat(sourceFiles(here))) {
      expect(readFileSync(file, 'utf8'), path.relative(here, file)).not.toMatch(/from\s*['"][^'"]*contacts[^'"]*['"]|import\s*\(\s*['"`][^'"`]*contacts|require\s*\(\s*['"`][^'"`]*contacts|import\s*['"][^'"]*contacts/i);
    }
  });

  it('ties the runtime version to the app version, so an OTA update can only carry JavaScript for the same native build', () => {
    expect(app.runtimeVersion).toEqual({ policy: 'appVersion' });
  });

  it('holds no secret', () => {
    const text = read('../app.json');
    expect(text).not.toMatch(/token|secret|password|api[_-]?key/i);
  });
});

describe('app.json records the EAS project (T-1720, mobile-release.md section 6)', () => {
  const expo = json<AppJson>('../app.json').expo;

  it('is owned by the zuzime Expo organization', () => {
    expect(expo.owner).toBe('zuzime');
  });

  it('extra.eas.projectId is a lowercase UUID, and eas has no other key', () => {
    expect(expo.extra?.eas?.['projectId']).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(Object.keys(expo.extra?.eas ?? {})).toEqual(['projectId']);
  });

  it('extra holds only eas: no router block or other key came in with `eas init`', () => {
    expect(Object.keys(expo.extra ?? {})).toEqual(['eas']);
  });
});

describe('the app icon and the splash screen are set and their files are the right size (T-1691)', () => {
  interface Art {
    icon?: string;
    splash?: { image?: string; resizeMode?: string; backgroundColor?: string };
    android?: { adaptiveIcon?: { foregroundImage?: string; backgroundColor?: string } };
  }
  const expo = json<{ expo: Art }>('../app.json').expo;
  // A PNG starts with its 8-byte signature, then the IHDR chunk: width and height as big-endian 32-bit numbers at bytes 16 and 20,
  // then the bit depth (24) and the colour type (25). Colour types 4 (grey and alpha) and 6 (RGBA) carry an alpha channel.
  const header = (rel: string) => {
    const file = path.resolve(here, '..', rel);
    expect(existsSync(file), rel).toBe(true);
    const bytes = readFileSync(file);
    expect(bytes.subarray(0, 8).toString('hex'), `${rel} is a PNG`).toBe('89504e470d0a1a0a');
    return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20), colorType: bytes.readUInt8(25), size: bytes.length };
  };

  it('sets icon, splash and the Android adaptive icon, each to a file under assets', () => {
    expect(expo.icon).toBe('./assets/icon.png');
    expect(expo.splash).toEqual({ image: './assets/splash.png', resizeMode: 'contain', backgroundColor: '#FFFFFF' });
    expect(expo.android?.adaptiveIcon).toEqual({ foregroundImage: './assets/adaptive-icon-foreground.png', backgroundColor: '#FFFFFF' });
  });

  it('the icon is 1024 by 1024 and has no alpha channel (the App Store refuses a transparent icon)', () => {
    const h = header(expo.icon ?? 'missing');
    expect([h.width, h.height]).toEqual([1024, 1024]);
    expect([4, 6]).not.toContain(h.colorType);
  });

  it('the adaptive icon foreground is 1024 by 1024', () => {
    const h = header(expo.android?.adaptiveIcon?.foregroundImage ?? 'missing');
    expect([h.width, h.height]).toEqual([1024, 1024]);
  });

  it('the splash image is 1600 by 1600', () => {
    const h = header(expo.splash?.image ?? 'missing');
    expect([h.width, h.height]).toEqual([1600, 1600]);
  });

  it('every file under assets is a referenced one, and each is under 1 MB', () => {
    const referenced = [expo.icon, expo.splash?.image, expo.android?.adaptiveIcon?.foregroundImage].map((r) => path.basename(r ?? ''));
    const dir = path.resolve(here, '../assets');
    // `icons/` is not app art: tools/mobile-icons.test.mjs holds its files to their list (T-1939). Nor is `hero/`, the balance
    // card's facets, which BalanceHero.test.tsx holds to their script (T-1944).
    const files = readdirSync(dir).filter((f) => f !== 'README.md' && f !== 'icons' && f !== 'hero');
    expect(files.sort()).toEqual([...referenced].sort());
    for (const f of files) expect(statSync(path.join(dir, f)).size, f).toBeLessThan(1_000_000);
  });

  it('assets/hero holds the four facets files and nothing else, small ones (T-1944)', () => {
    const dir = path.resolve(here, '../assets/hero');
    const files = readdirSync(dir).sort();
    expect(files).toEqual(['facets.png', 'facets.web.png', 'facets@2x.png', 'facets@3x.png']);
    expect(files.reduce((sum, f) => sum + statSync(path.join(dir, f)).size, 0)).toBeLessThan(50_000);
  });
});

describe('the app art is clean: a pure white background, no off-white halo, a transparent adaptive foreground inside the safe zone (T-1701)', () => {
  const expo = json<{ expo: { icon?: string; splash?: { image?: string }; android?: { adaptiveIcon?: { foregroundImage?: string } } } }>('../app.json').expo;
  interface Pixels {
    width: number;
    height: number;
    channels: number;
    data: Uint8Array;
  }
  // A minimal PNG reader (node:zlib only, no dependency): 8-bit, not interlaced, RGB or RGBA, all five scanline filters.
  const decode = (rel: string): Pixels => {
    const bytes = readFileSync(path.resolve(here, '..', rel));
    let width = 0;
    let height = 0;
    let channels = 0;
    const idat: Buffer[] = [];
    for (let at = 8; at < bytes.length; ) {
      const len = bytes.readUInt32BE(at);
      const type = bytes.subarray(at + 4, at + 8).toString('latin1');
      const body = bytes.subarray(at + 8, at + 8 + len);
      if (type === 'IHDR') {
        width = body.readUInt32BE(0);
        height = body.readUInt32BE(4);
        expect([body[8], body[10], body[11], body[12]], `${rel}: 8-bit, not interlaced`).toEqual([8, 0, 0, 0]);
        expect([2, 6], `${rel}: RGB or RGBA`).toContain(body[9]);
        channels = body[9] === 6 ? 4 : 3;
      } else if (type === 'IDAT') idat.push(body);
      at += 12 + len;
    }
    const raw = inflateSync(Buffer.concat(idat));
    const stride = width * channels;
    const data = new Uint8Array(stride * height);
    for (let y = 0; y < height; y++) {
      const filter = raw[y * (stride + 1)];
      for (let i = 0; i < stride; i++) {
        const x = raw[y * (stride + 1) + 1 + i] ?? 0;
        const left = i >= channels ? (data[y * stride + i - channels] ?? 0) : 0;
        const up = y > 0 ? (data[(y - 1) * stride + i] ?? 0) : 0;
        const upLeft = y > 0 && i >= channels ? (data[(y - 1) * stride + i - channels] ?? 0) : 0;
        const p = left + up - upLeft;
        const paeth = Math.abs(p - left) <= Math.abs(p - up) && Math.abs(p - left) <= Math.abs(p - upLeft) ? left : Math.abs(p - up) <= Math.abs(p - upLeft) ? up : upLeft;
        const predictor = [0, left, up, (left + up) >> 1, paeth][filter ?? 0] ?? 0;
        data[y * stride + i] = (x + predictor) & 255;
      }
    }
    return { width, height, channels, data };
  };
  const at = (img: Pixels, x: number, y: number) => Array.from(img.data.subarray((y * img.width + x) * img.channels, (y * img.width + x) * img.channels + img.channels));
  const art = { icon: expo.icon ?? 'missing', splash: expo.splash?.image ?? 'missing', adaptive: expo.android?.adaptiveIcon?.foregroundImage ?? 'missing' };
  // Each file is decoded once (the 1600 x 1600 splash is about 7.7 million bytes) and shared by the tests below; the hook has its own generous timeout
  // so the default 5 s of a test does not decide whether the art can be read.
  const decoded = {} as Record<'icon' | 'splash' | 'adaptive', Pixels>;
  beforeAll(() => {
    decoded.icon = decode(art.icon);
    decoded.splash = decode(art.splash);
    decoded.adaptive = decode(art.adaptive);
  }, 60_000);

  it('the decoder reads a file the way its header says', () => {
    const icon = decoded.icon;
    expect([icon.width, icon.height, icon.channels]).toEqual([1024, 1024, 3]);
    const adaptive = decoded.adaptive;
    expect([adaptive.width, adaptive.height, adaptive.channels]).toEqual([1024, 1024, 4]);
    expect(decoded.splash.data.length).toBe(1600 * 1600 * 3);
  });

  it('the icon and the splash are pure white at the four corners and along a frame 100 pixels wide', () => {
    for (const [rel, img] of [[art.icon, decoded.icon], [art.splash, decoded.splash]] as const) {
      for (const [x, y] of [[0, 0], [img.width - 1, 0], [0, img.height - 1], [img.width - 1, img.height - 1]] as const) expect(at(img, x, y), `${rel} corner ${x},${y}`).toEqual([255, 255, 255]);
      // The scan reads the typed array by index (no array per pixel): a row inside the frame is read whole, a row in the middle only at its two
      // 100-pixel edges. `data[i] !== 255` is also true for an index past the end, which counts as off.
      const { data, width, height, channels } = img;
      let off = 0;
      for (let y = 0; y < height; y++) {
        const rowWhole = y < 100 || y >= height - 100;
        for (let x = 0; x < width; x++) {
          if (!rowWhole && x >= 100 && x < width - 100) {
            x = width - 101;
            continue;
          }
          const i = (y * width + x) * channels;
          if (data[i] !== 255 || data[i + 1] !== 255 || data[i + 2] !== 255) off++;
        }
      }
      expect(off, `${rel}: pixels in the frame that are not pure white`).toBe(0);
    }
  });

  it('the icon and the splash have no near-white fringe: a pixel that is almost white is exactly white (under 0.5 percent are not)', () => {
    for (const [rel, img] of [[art.icon, decoded.icon], [art.splash, decoded.splash]] as const) {
      let fringe = 0;
      for (let i = 0; i < img.data.length; i += img.channels) {
        const r = img.data[i] ?? 0;
        const g = img.data[i + 1] ?? 0;
        const b = img.data[i + 2] ?? 0;
        const lo = Math.min(r, g, b);
        if (lo >= 236 && lo < 255 && Math.max(r, g, b) - lo <= 12) fringe++;
      }
      expect(fringe / (img.width * img.height), `${rel}: share of off-white pixels`).toBeLessThan(0.005);
    }
  });

  it('the adaptive foreground is transparent at the corners and every visible pixel lies inside the 66 dp safe circle of the 108 dp canvas', () => {
    const img = decoded.adaptive;
    for (const [x, y] of [[0, 0], [img.width - 1, 0], [0, img.height - 1], [img.width - 1, img.height - 1]] as const) expect(at(img, x, y)[3], `corner ${x},${y}`).toBe(0);
    const safe = (img.width * 66) / 108 / 2;
    const centre = (img.width - 1) / 2;
    // Index math over the typed array, no array per pixel. The farthest pixel is found by squared distance (exact: the centre is a multiple of 0.5)
    // and only that one pixel goes through Math.hypot, so `far` is the same number the per-pixel hypot gave.
    const { data, width, height, channels } = img;
    let farSq = 0;
    let farX = 0;
    let farY = 0;
    let visible = 0;
    for (let y = 0; y < height; y++) {
      const dy = y - centre;
      for (let x = 0; x < width; x++) {
        if ((data[(y * width + x) * channels + 3] ?? 0) === 0) continue;
        visible++;
        const dx = x - centre;
        const sq = dx * dx + dy * dy;
        if (sq > farSq) {
          farSq = sq;
          farX = x;
          farY = y;
        }
      }
    }
    const far = Math.hypot(farX - centre, farY - centre);
    expect(visible, 'the mark is there').toBeGreaterThan(50_000);
    expect(far, 'distance of the farthest visible pixel from the centre').toBeLessThanOrEqual(safe);
  });
});

describe('app.config.ts adds a passkey domain to a staging or preview build only (T-1214, T-1253)', () => {
  const base = json<{ expo: Record<string, unknown> & { ios?: { associatedDomains?: string[] } } }>('../app.json').expo;
  const evaluated = (appEnv: string | undefined) => {
    vi.stubEnv('EXPO_PUBLIC_APP_ENV', appEnv);
    return appConfig({ config: structuredClone(base) });
  };
  afterEach(() => vi.unstubAllEnvs());

  it('for EXPO_PUBLIC_APP_ENV=staging the associated domains are exactly the two launch-domain entries and the staging webcredentials one', () => {
    expect(evaluated('staging').ios?.associatedDomains).toEqual(['webcredentials:zuzime.com', 'applinks:zuzime.com', 'webcredentials:staging.zuzime.com']);
  });

  it('for EXPO_PUBLIC_APP_ENV=preview the associated domains are exactly the two launch-domain entries and webcredentials:app.zuzime.com, and no applinks for app.zuzime.com (T-1253)', () => {
    expect(PREVIEW_WEBCREDENTIALS).toBe('webcredentials:app.zuzime.com');
    expect(evaluated('preview').ios?.associatedDomains).toEqual(['webcredentials:zuzime.com', 'applinks:zuzime.com', 'webcredentials:app.zuzime.com']);
    expect(evaluated('preview').ios?.associatedDomains).not.toContain('applinks:app.zuzime.com');
    expect(evaluated('preview').ios?.associatedDomains).not.toContain(STAGING_WEBCREDENTIALS);
    expect(evaluated('staging').ios?.associatedDomains).not.toContain(PREVIEW_WEBCREDENTIALS);
  });

  it('for prod and development it is exactly the two launch-domain entries: the production binary never claims the staging or preview rpId', () => {
    for (const appEnv of ['prod', 'development']) {
      expect(evaluated(appEnv).ios?.associatedDomains, appEnv).toEqual(['webcredentials:zuzime.com', 'applinks:zuzime.com']);
    }
    for (const appEnv of ['', 'Staging', 'staging ', 'test', 'Preview', 'preview ', 'PREVIEW']) expect(evaluated(appEnv).ios?.associatedDomains, JSON.stringify(appEnv)).toEqual(['webcredentials:zuzime.com', 'applinks:zuzime.com']);
  });

  it('changes nothing else: the rest of app.json passes through, and app.json itself is not edited', () => {
    for (const appEnv of ['staging', 'preview', 'prod']) {
      const { ios, ...rest } = evaluated(appEnv);
      const { ios: baseIos, ...baseRest } = base;
      expect(rest, appEnv).toEqual(baseRest);
      expect({ ...ios, associatedDomains: undefined }, appEnv).toEqual({ ...baseIos, associatedDomains: undefined });
    }
    expect(base.ios?.associatedDomains).toEqual(['webcredentials:zuzime.com', 'applinks:zuzime.com']);
  });

  it('a build with no EXPO_PUBLIC_APP_ENV at all is treated as neither staging nor preview', () => {
    expect(evaluated(undefined).ios?.associatedDomains).toEqual(['webcredentials:zuzime.com', 'applinks:zuzime.com']);
  });

  it('is the host the API requires as the staging rpId, and the review profile (the only staging one) is what reaches it', () => {
    const rpId = /AUTH_RP_IDS = \{ staging: '([^']+)'/.exec(read('../../api/src/config.ts'))?.[1];
    expect(STAGING_WEBCREDENTIALS).toBe(`webcredentials:${rpId}`);
    const eas = json<Eas>('../eas.json');
    expect(Object.entries(eas.build).filter(([, p]) => p.env?.EXPO_PUBLIC_APP_ENV === 'staging').map(([name]) => name)).toEqual(['review']);
  });

  it('PREVIEW_WEBCREDENTIALS is the app.zuzime.com host, and only the preview profile in eas.json sets EXPO_PUBLIC_APP_ENV=preview (T-1253)', () => {
    expect(PREVIEW_WEBCREDENTIALS).toBe('webcredentials:app.zuzime.com');
    const eas = json<Eas>('../eas.json');
    expect(Object.entries(eas.build).filter(([, p]) => p.env?.EXPO_PUBLIC_APP_ENV === 'preview').map(([name]) => name)).toEqual(['preview']);
  });
});

describe('the app asks for no location (T-2200)', () => {
  const app = json<{ expo: { plugins?: unknown[]; ios?: { infoPlist?: Record<string, unknown>; privacyManifests?: { NSPrivacyCollectedDataTypes?: { NSPrivacyCollectedDataType: string }[] } }; android?: { permissions?: string[]; blockedPermissions?: string[] } } }>('../app.json').expo;
  const deps = json<{ dependencies: Record<string, string> }>('../package.json').dependencies;
  const location = (names: string[]) => names.filter((n) => /location/i.test(n));

  it('app.json has no location plugin, purpose string in either language, collected data type or permission', () => {
    expect(location((app.plugins ?? []).map((p) => String(Array.isArray(p) ? p[0] : p)))).toEqual([]);
    expect(location(Object.keys(app.ios?.infoPlist ?? {}))).toEqual([]);
    expect(location(Object.keys(json<{ ios: Record<string, string> }>('../locales/he.json').ios))).toEqual([]);
    expect(location((app.ios?.privacyManifests?.NSPrivacyCollectedDataTypes ?? []).map((t) => t.NSPrivacyCollectedDataType))).toEqual([]);
    expect(location(app.android?.permissions ?? [])).toEqual([]);
  });

  it('both Android location permissions are blocked, so a dependency cannot add them', () => {
    expect(location(app.android?.blockedPermissions ?? []).sort()).toEqual(['android.permission.ACCESS_COARSE_LOCATION', 'android.permission.ACCESS_FINE_LOCATION']);
  });

  it('no location package is a dependency, and the two device modules are pinned exactly', () => {
    expect(location(Object.keys(deps))).toEqual([]);
    expect(deps['expo-device']).toBe('58.0.5');
    expect(deps['expo-clipboard']).toBe('58.0.4');
  });

  it('section 7 of the release guide names no location data, permission or module, and ties the first build to both store forms', () => {
    const doc = read('../../../docs/setup/mobile-release.md');
    const section = doc.slice(doc.indexOf('## 7. Privacy'), doc.indexOf('## 8. '));
    expect(section).not.toMatch(/PreciseLocation|Precise location|expo-location|location when in use/i);
    // Lines joined: the guide is hard-wrapped.
    expect(section.replace(/\s+/g, ' ')).toMatch(/first build after T-2200[^.]*Apple privacy label[^.]*Google Data safety form[^.]*match/);
  });
});

describe('the camera is for reading a pay code, and nothing else (T-1922)', () => {
  const app = json<{ expo: { plugins?: unknown[]; locales?: Record<string, string>; ios?: { infoPlist?: Record<string, unknown>; privacyManifests?: { NSPrivacyCollectedDataTypes?: { NSPrivacyCollectedDataType: string }[] } }; android?: { permissions?: string[]; blockedPermissions?: string[] } } }>('../app.json').expo;
  const entry = (app.plugins ?? []).find((p): p is [string, Record<string, unknown>] => Array.isArray(p) && p[0] === 'expo-camera');
  const english = 'Zuz uses the camera only to scan a pay code. No photo is taken.';
  const he = () => json<{ ios: Record<string, string> }>('../locales/he.json');

  it('the plugin writes the camera text, with no microphone text and no recording permission', () => {
    expect(entry?.[1]).toEqual({ cameraPermission: english, microphonePermission: false, recordAudioAndroid: false });
    expect(app.android?.permissions).not.toContain('android.permission.RECORD_AUDIO');
    expect(app.android?.blockedPermissions).toContain('android.permission.RECORD_AUDIO');
  });

  it('the camera text is in Hebrew too, and iOS may mix the languages', () => {
    expect(app.locales).toEqual({ he: './locales/he.json' });
    expect(app.ios?.infoPlist?.['CFBundleAllowMixedLocalizations']).toBe(true);
    expect(Object.keys(he())).toEqual(['ios']);
    expect(Object.keys(he().ios)).toEqual(['NSCameraUsageDescription']);
    for (const text of Object.values(he().ios)) expect(text).toMatch(/[\u0590-\u05FF]/);
    expect(he().ios['NSCameraUsageDescription']).toContain('קוד תשלום');
    for (const text of [english, ...Object.values(he().ios)]) expect(text).not.toMatch(/microphone|photo library|מיקרופון/i);
  });

  it('the privacy manifest gains no type for the camera', () => {
    expect((app.ios?.privacyManifests?.NSPrivacyCollectedDataTypes ?? []).map((t) => t.NSPrivacyCollectedDataType)).toEqual(
      ['Name', 'PhoneNumber', 'DeviceID', 'UserID', 'OtherUserContent'].map((t) => `NSPrivacyCollectedDataType${t}`),
    );
  });

  it('the camera module is pinned exactly, inside the range of the SDK in use', () => {
    expect(json<{ dependencies: Record<string, string> }>('../package.json').dependencies['expo-camera']).toBe('58.0.14');
    expect(json<Record<string, string>>('../node_modules/expo/bundledNativeModules.json')['expo-camera']).toMatch(/^~58\.0\./);
  });

  it('section 7 has the scanned code and the barcode library, names the camera, and ties the build to the flag', () => {
    const doc = read('../../../docs/setup/mobile-release.md');
    const section = doc.slice(doc.indexOf('## 7. Privacy'), doc.indexOf('## 8. '));
    const row = (name: string) => section.split('\n').find((l) => l.startsWith(`| ${name}`)) ?? '';
    expect(row('A scanned pay code')).toMatch(/read on the phone/i);
    expect(row('A scanned pay code')).toMatch(/no image/i);
    expect(row('Usage data of the barcode library')).toContain('**verify**');
    expect(row('Usage data of the barcode library')).toMatch(/Android/);
    expect(section).toMatch(/`CAMERA`/);
    expect(section).toMatch(/camera permission goes to the stores only for the release that switches `p2p\.scanCode` on/);
  });
});

describe('the contact picker takes one number and no access to contacts (T-1923)', () => {
  const modules = path.resolve(here, '../modules');
  const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (e.name === 'build' ? [] : files(path.join(dir, e.name))) : [path.join(dir, e.name)]));
  const named = (pattern: RegExp) => files(modules).filter((f) => pattern.test(f));
  const relative = (list: string[]) => list.map((f) => path.relative(modules, f).split(path.sep).join('/')).sort();

  it('no contacts permission in app.json or in a manifest under modules/, which asks for no permission at all', () => {
    expect(read('../app.json')).not.toMatch(/_CONTACTS|NSContacts/);
    const manifests = named(/AndroidManifest\.xml$/);
    expect(relative(manifests)).toEqual(['contact-picker/android/src/main/AndroidManifest.xml']);
    for (const m of manifests) expect(readFileSync(m, 'utf8'), m).not.toMatch(/uses-permission|_CONTACTS/);
  });

  // Android 11 and later show an app the other apps it names here.
  it('the manifest names the pick of a phone number among the things the app looks for', () => {
    const manifest = read('../modules/contact-picker/android/src/main/AndroidManifest.xml');
    expect(manifest).toMatch(/<queries>\s*<intent>\s*<action android:name="android\.intent\.action\.PICK"\s*\/>\s*<data android:mimeType="vnd\.android\.cursor\.dir\/phone_v2"\s*\/>\s*<\/intent>\s*<\/queries>/);
  });

  it('no package with access to contacts is a dependency', () => {
    const pkg = json<{ dependencies: Record<string, string>; devDependencies: Record<string, string> }>('../package.json');
    expect(Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).filter((d) => /contact|address-?book/i.test(d))).toEqual([]);
  });

  it('the Swift and Kotlin sources never open the address book and write no log', () => {
    const native = named(/\.(swift|kt|java|m|mm)$/);
    expect(relative(native)).toEqual(['contact-picker/android/src/main/java/com/zuzime/contactpicker/ContactPickerModule.kt', 'contact-picker/ios/ContactPickerModule.swift']);
    for (const f of native) {
      const code = readFileSync(f, 'utf8');
      expect(code, f).not.toMatch(/CNContactStore|requestAccess|READ_CONTACTS|WRITE_CONTACTS|ContactsContract\s*\.\s*Contacts\b|Contacts\.CONTENT_URI/);
      expect(code, f).not.toMatch(/\b(print|println|debugPrint|dump|NSLog|os_log|printStackTrace)\s*\(|\bLogger\b|\bTimber\b|\bLog\.[a-z]+\s*\(|\b(appContext\.)?log\.[a-z]+\s*\(|android\.util\.Log/);
    }
  });

  // The code without its comment lines, so a line that is only written about does not count.
  const codeOf = (rel: string) => readFileSync(path.join(modules, 'contact-picker', rel), 'utf8').replace(/^\s*\/\/.*$/gm, '');
  const swift = () => codeOf('ios/ContactPickerModule.swift');
  const kotlin = () => codeOf('android/src/main/java/com/zuzime/contactpicker/ContactPickerModule.kt');

  it('on iOS a number is chosen, not a contact', () => {
    expect(swift()).toMatch(/picker\.predicateForSelectionOfContact = NSPredicate\(value: false\)/);
  });

  // The formatter may only read a contact that carries its keys.
  it('on iOS the name is formatted only when its keys were fetched, and the number is answered without one otherwise', () => {
    expect(swift()).toMatch(/areKeysAvailable\(\[CNContactFormatter\.descriptorForRequiredKeys\(for: \.fullName\)\]\)\s*\?\s*CNContactFormatter\.string\(from: \w+, style: \.fullName\) \?\? ""\s*:\s*""/);
    expect(swift().match(/CNContactFormatter\.string\(/g)).toHaveLength(1);
  });

  it('on Android exactly two columns are read, the name and the number', () => {
    expect(kotlin().match(/\.query\(.*/g)).toEqual(['.query(uri, arrayOf(Phone.DISPLAY_NAME, Phone.NUMBER), null, null, null)?.use { cursor ->']);
  });

  it('on Android only the result of the pick that waits is taken', () => {
    expect(kotlin()).toMatch(/if \(promise != null && payload\.requestCode == requestCode\) \{/);
  });

  it('on Android a row that cannot be read is a pick with nothing chosen; unavailable is kept for a picker that cannot open', () => {
    expect(kotlin()).toMatch(/catch \(e: Exception\) \{\s*promise\.resolve\(null\)\s*\}/);
    expect(kotlin().match(/promise\.reject\(UNAVAILABLE/g)).toHaveLength(3);
  });

  it('section 7 asks for no manifest change for the picker, and says a recipient number is typed or picked', () => {
    const doc = read('../../../docs/setup/mobile-release.md');
    const section = doc.slice(doc.indexOf('## 7. Privacy'), doc.indexOf('## 8. '));
    const row = (name: string) => section.split('\n').find((l) => l.startsWith(`| ${name}`)) ?? '';
    expect(section).not.toMatch(/contact picker, MUST NOT be turned on before the manifest change/);
    expect(section).toMatch(/`p2p\.contactPick` needs no manifest change[^.]*\. It MUST NOT be turned on before a native build with the picker/);
    expect(row('Phone number')).not.toMatch(/typed only/);
    expect(row('Phone number')).toMatch(/typed, or picked while `p2p\.contactPick` is on, only in the send and invite screens/);
    expect(row('A picked contact').split('|')[4]?.trim()).toBe('Contacts: not collected (**verify**)');
  });

  it('section 7 says the member picks one number, what leaves the phone and when, and keeps Contacts not collected', () => {
    const doc = read('../../../docs/setup/mobile-release.md');
    const line = doc.split('\n').find((l) => l.startsWith('| A picked contact')) ?? '';
    for (const said of [/chooses one number in the phone's own picker/, /no access to (the )?contacts/, /only when the member presses Continue, as a typed one does/, /lookup stores nothing/, /Contacts: not collected \(\*\*verify\*\*\)/, /`p2p\.contactPick`/]) expect(line, String(said)).toMatch(said);
    expect(json<{ key: string; defaultProd: boolean }[]>('../../../config/flags.json').find((f) => f.key === 'p2p.contactPick')?.defaultProd).toBe(false);
  });
});

describe('Android backup never carries a token or the install id (T-1250)', () => {
  // WHEN_UNLOCKED_THIS_DEVICE_ONLY covers iOS only. On Android the secure store's preferences sit in app storage, so Auto Backup would
  // restore them to another phone unless the build excludes them: the expo-secure-store plugin's backup rules do that.
  const expo = json<{ expo: { plugins?: unknown[]; android?: { allowBackup?: boolean } } }>('../app.json').expo;
  const entry = (expo.plugins ?? []).find((p): p is [string, Record<string, unknown>] => Array.isArray(p) && p[0] === 'expo-secure-store');

  it('app.json has the expo-secure-store plugin with configureAndroidBackup on, or turns allowBackup off', () => {
    const excluded = entry?.[1]['configureAndroidBackup'] === true || expo.android?.allowBackup === false;
    expect(excluded).toBe(true);
  });

  it('the plugin option is one the installed version offers', () => {
    expect(entry?.[1]).toEqual({ configureAndroidBackup: true, faceIDPermission: false });
    const declared = read('../node_modules/expo-secure-store/plugin/build/withSecureStore.d.ts');
    expect(declared).toContain('configureAndroidBackup?: boolean');
    expect(declared).toContain('faceIDPermission?: string | false');
  });

  it('declares no Face ID usage string: nothing here uses biometrics (mobile-release.md)', () => {
    expect(entry?.[1]['faceIDPermission']).toBe(false);
  });

  it('expo-secure-store is pinned exactly, with no range', () => {
    expect(json<{ dependencies: Record<string, string> }>('../package.json').dependencies['expo-secure-store']).toBe('58.0.3');
  });
});

describe('the privacy label table (mobile-release.md section 7) describes what the build collects (T-1698)', () => {
  interface Row {
    data: string;
    manifest: string;
    when: string;
    source: string;
    /** `phase1`: collected by the phase 1 build; `flag`: collected only while a named flag is on; `none`: not collected in phase 1. */
    status: 'phase1' | 'flag' | 'none';
  }
  const repoRoot = path.resolve(here, '../../..');
  const doc = read('../../../docs/setup/mobile-release.md');
  const section = doc.slice(doc.indexOf('## 7. Privacy'), doc.indexOf('## 8. '));
  const cells = (line: string) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
  const tableLines = section.split('\n').filter((l) => l.startsWith('|'));
  const header = cells(tableLines[0] ?? '');
  const col = (name: string) => header.indexOf(name);
  const rows: Row[] = tableLines.slice(2).map((l) => {
    const c = cells(l);
    const when = c[col('When')] ?? '';
    return {
      data: c[col('Data')] ?? '',
      manifest: c[col('Apple manifest type')] ?? '',
      when,
      source: c[col('Source in code')] ?? '',
      status: when.startsWith('Not collected in phase 1') ? 'none' : /^When `[^`]+` is on/.test(when) ? 'flag' : 'phase1',
    };
  });
  const row = (prefix: string) => rows.find((r) => r.data.startsWith(prefix));
  const flagKeys = new Set(json<{ key: string }[]>('../../../config/flags.json').map((f) => f.key));
  const manifestTypes = (app: AppJson['expo']) => (app.ios?.privacyManifests?.NSPrivacyCollectedDataTypes ?? []).map((t) => t.NSPrivacyCollectedDataType);
  const expo = json<AppJson>('../app.json').expo;
  const typesIn = (text: string) => [...text.matchAll(/`(NSPrivacyCollectedDataType\w+)`/g)].map((m) => m[1] ?? '');

  it('has the columns the forms and the tests read, and one row per kind of data', () => {
    expect(header).toEqual(['Data', 'Why collected', 'Apple manifest type', 'Apple label', 'Google Data safety type', 'Linked to the person', 'When', 'Source in code']);
    expect(rows.length).toBeGreaterThanOrEqual(10);
    for (const r of rows) {
      expect(r.data, 'a row with no data name').not.toBe('');
      expect(r.when, `${r.data}: no When cell`).not.toBe('');
    }
  });

  it('every row that collects data cites a source file, and each file exists', () => {
    const collecting = rows.filter((r) => r.status !== 'none');
    expect(collecting.length).toBeGreaterThanOrEqual(8);
    for (const r of collecting) {
      const files = [...r.source.matchAll(/`([^`]+)`/g)].map((m) => m[1] ?? '');
      expect(files.length, `${r.data} cites no source file`).toBeGreaterThan(0);
      for (const f of files) expect(existsSync(path.resolve(repoRoot, f)), `${r.data}: ${f}`).toBe(true);
    }
  });

  it('names what the app sends at sign-up and sign-in: user id and passkey, referral code, and the consent record with its locale', () => {
    expect(row('User ID')?.status).toBe('phase1');
    expect(row('User ID')?.manifest).toContain('NSPrivacyCollectedDataTypeUserID');
    expect(row('Referral code')?.status).toBe('phase1');
    expect(row('Referral code')?.manifest).toContain('NSPrivacyCollectedDataTypeOtherUserContent');
    const consent = row('Consent record');
    expect(consent?.status).toBe('phase1');
    expect(consent?.data).toMatch(/locale/i);
    expect(consent?.source).toContain('apps/api/src/legal/routes.ts');
  });

  it('the consent record says what it holds, and the API route stores no address with it', () => {
    const consent = row('Consent record');
    expect(consent?.data).toMatch(/device id/i);
    expect(consent?.data).not.toMatch(/\bIP\b/);
    // The route reads no address: no `ip` key, no shorthand `{ ip }` or `ip,`, and no call of `clientIp` (comments left out).
    const routes = read('../../../apps/api/src/legal/routes.ts').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    expect(routes).not.toMatch(/\bip\b|clientIp|payerIp/i);
  });

  it('the recipient profile row is conditional on phase1.recipientProfile, which is a flag in the registry and defaults off', () => {
    const r = row('Recipient profile');
    expect(r?.status).toBe('flag');
    expect(r?.when).toMatch(/^When `phase1\.recipientProfile` is on/);
    expect(r?.manifest).toContain('NSPrivacyCollectedDataTypeSensitiveInfo');
    expect(r?.source).toContain('apps/mobile/app/(auth)/profile.model.ts');
    const flag = json<{ key: string; defaultProd: boolean }[]>('../../../config/flags.json').find((f) => f.key === 'phase1.recipientProfile');
    expect(flag?.defaultProd).toBe(false);
  });

  it('every flag a row names exists in the flag registry', () => {
    for (const r of rows) {
      for (const m of r.when.matchAll(/`([a-z0-9]+\.[A-Za-z0-9.]+)`/g)) expect(flagKeys.has(m[1] ?? ''), `${r.data}: ${m[1]}`).toBe(true);
    }
  });

  it('the qualification review row is conditional on phase1.qualification, says what is sent and read, and cites the screen and its model (T-2205)', () => {
    const r = row('Qualification review');
    expect(r?.status).toBe('flag');
    expect(r?.when).toMatch(/^When `phase1\.qualification` is on/);
    expect(r?.data).toMatch(/sends no body/);
    expect(r?.data).toMatch(/status, reason category and date/);
    for (const f of ['apps/mobile/app/settings/qualification.tsx', 'apps/mobile/app/settings/qualification.model.ts', 'apps/mobile/src/api.ts']) expect(r?.source, f).toContain(f);
    expect(read('../src/api.ts')).toContain("request: () => client.post('/me/qualification/request'),");
  });

  it('the manifest has none of the types of the rows that wait for the qualification features (T-2205)', () => {
    for (const prefix of ['Recipient profile', 'Qualification review']) {
      const r = row(prefix);
      expect(r?.status, prefix).toBe('flag');
      const types = typesIn(r?.manifest ?? '');
      expect(types.length, `${prefix} names no type`).toBeGreaterThan(0);
      for (const t of types) expect(manifestTypes(expo), `${prefix}: ${t}`).not.toContain(t);
    }
  });

  it('nothing is declared for the upload of qualification evidence: the app has no screen or picker for it (T-2205)', () => {
    expect(section).toMatch(/Qualification evidence[^\n]*the app has no screen that uploads it[^\n]*nothing is declared for it/);
    const pkg = json<{ dependencies: Record<string, string> }>('../package.json');
    expect(Object.keys(pkg.dependencies).filter((d) => /document-picker|image-picker|media-library/i.test(d))).toEqual([]);
    for (const file of sourceFiles(path.resolve(here, '..', 'app')).concat(sourceFiles(here))) {
      expect(readFileSync(file, 'utf8'), path.relative(here, file)).not.toMatch(/qualification\/evidence|QualificationEvidence\b/);
    }
  });

  it('e-mail address and financial info are marked not collected in phase 1, and nothing in the app collects them there', () => {
    expect(row('E-mail')?.status).toBe('none');
    expect(row('Financial info')?.status).toBe('none');
    const declared = manifestTypes(expo);
    expect(declared).not.toContain('NSPrivacyCollectedDataTypeEmailAddress');
    expect(declared).not.toContain('NSPrivacyCollectedDataTypeOtherFinancialInfo');
    // The only e-mail field in the app is a funder's invitation of another person; no sign-up, profile or settings screen has one.
    const appDir = path.resolve(here, '..', 'app');
    for (const file of sourceFiles(appDir)) {
      const rel = path.relative(appDir, file).split(path.sep).join('/');
      if (/email-address|textContentType=.emailAddress.|autoComplete=.email./.test(readFileSync(file, 'utf8'))) expect(rel.startsWith('funder/'), rel).toBe(true);
    }
  });

  it('the manifest declares exactly the types the phase 1 rows name: a subset of the table, and no collected type missing from it', () => {
    const fromRows = new Set(rows.filter((r) => r.status === 'phase1').flatMap((r) => typesIn(r.manifest)));
    const declared = manifestTypes(expo);
    expect(new Set(declared).size).toBe(declared.length);
    expect([...declared].sort()).toEqual([...fromRows].sort());
    // A type named only by a row that is conditional or not collected stays out of the manifest.
    for (const r of rows.filter((x) => x.status !== 'phase1')) {
      for (const t of typesIn(r.manifest)) if (!fromRows.has(t)) expect(declared, `${r.data}: ${t}`).not.toContain(t);
    }
  });

  it('a picked contact is not collected: the table says so and nothing declares access to contacts', () => {
    expect(row('A picked contact')?.status).toBe('none');
    expect(Object.keys(expo.ios?.infoPlist ?? {})).not.toContain('NSContactsUsageDescription');
    expect(section).not.toMatch(/NSContactsUsageDescription|contacts \(one contact\)/);
  });

  it('says that a permission string or manifest change reaches members with a native build, not an over-the-air update', () => {
    expect(section).toMatch(/native build/i);
    expect(section).toMatch(/over-the-air/i);
  });

  it('the phone row names the funder invitation screens, which also take a number while their flags are on', () => {
    const r = row('Phone number');
    expect(r?.status).toBe('phase1');
    expect(r?.when).toMatch(/funder/i);
    expect(r?.when).toMatch(/`billing\.stripe`/);
    expect(r?.when).toMatch(/`wallet\.funderLink`/);
    expect(r?.source).toContain('apps/mobile/app/funder/invite.tsx');
    expect(r?.source).toContain('apps/mobile/app/funder/link-invite.tsx');
    for (const f of ['invite.tsx', 'link-invite.tsx']) expect(read(`../app/funder/${f}`), f).toMatch(/phone/i);
  });

  it('the device row names each thing the app sends or stores from the phone: install id, model, language and push token', () => {
    const r = row('Device and install id');
    expect(r?.status).toBe('phase1');
    for (const word of [/install id/i, /device model/i, /language/i, /push token/i]) expect(r?.data, String(word)).toMatch(word);
    for (const f of ['apps/mobile/app/(auth)/sign-in.tsx', 'apps/mobile/src/native-push.ts', 'apps/mobile/src/session.ts', 'apps/mobile/src/api.ts']) expect(r?.source, f).toContain(f);
    // The model is the passkey's device label, sent with the registration; the push token goes to the push route; the language rides with the code request.
    expect(read('../app/(auth)/sign-in.tsx')).toMatch(/info\.model/);
    expect(read('../src/api.ts')).toMatch(/registerPasskey:[\s\S]{0,200}deviceName/);
    expect(read('../src/api.ts')).toMatch(/startOtp: \(\{ phone, locale \}\)/);
  });

  it('the OS version and platform leave the phone only as the wallet provisioning label, while `card.pushProvisioning` is on', () => {
    const r = row('OS version and platform');
    expect(r?.status).toBe('flag');
    expect(r?.when).toMatch(/^When `card\.pushProvisioning` is on/);
    expect(r?.source).toContain('apps/mobile/app/card/index.tsx');
    expect(read('../app/card/index.tsx')).toMatch(/platform\}:\$\{device\.info\.osVersion/);
  });

  it('the raw network address the API stores or forwards has one row per place, each conditional on a money flag that defaults off and each citing the code that reads it', () => {
    const expected: { prefix: string; flag: string }[] = [
      { prefix: 'Network address, stored', flag: 'billing.monthlyFee' },
      { prefix: 'Network address, sent for a hosted load', flag: 'wallet.enabled' },
      { prefix: 'Network address, sent for a US bank application', flag: 'institutions.usBanking' },
    ];
    const registry = json<{ key: string; defaultProd: boolean }[]>('../../../config/flags.json');
    for (const { prefix, flag } of expected) {
      const r = row(prefix);
      expect(r?.status, prefix).toBe('flag');
      expect(r?.when, prefix).toMatch(new RegExp(`^When \`${flag.replace('.', '\\.')}\` is on`));
      expect(registry.find((f) => f.key === flag)?.defaultProd, flag).toBe(false);
      const files = [...(r?.source ?? '').matchAll(/`([^`]+)`/g)].map((m) => m[1] ?? '');
      expect(files.some((f) => /\bclientIp\b/.test(readFileSync(path.resolve(repoRoot, f), 'utf8'))), `${prefix}: no cited file reads the client address`).toBe(true);
      // A conditional row's type stays out of the manifest.
      expect(manifestTypes(expo).some((t) => (r?.manifest ?? '').includes(t)), prefix).toBe(false);
    }
    expect(row('Network address, stored')?.source).toContain('apps/api/src/billing/fee-authorization.ts');
    expect(section).toContain('apps/api/src/auth/rate-limit.ts');
  });

  it('a flag named in a not-collected row is not turned on before the manifest change, a native build and the store forms', () => {
    expect(section).toMatch(/MUST NOT be turned on before the manifest change, a native build and the updated store forms/);
    for (const prefix of ['E-mail', 'Financial info']) expect(row(prefix)?.status, prefix).toBe('none');
  });
});
