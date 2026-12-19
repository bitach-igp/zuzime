// Build-time configuration and the release files it must agree with (T-0058). The first block drives `parseMobileConfig`; the rest
// reads app.json, eas.json and the web site's app-ids.ts as files, so a profile or an id that drifts fails here and not on a store.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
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

  it('each profile has its own update channel, so a JS update never crosses environments', () => {
    const channels = Object.values(eas.build).map((p) => p.channel);
    expect(channels.every((c) => typeof c === 'string' && c !== '')).toBe(true);
    expect(new Set(channels).size).toBe(4);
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

interface AppJson {
  expo: {
    name: string;
    scheme: string;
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
    ]);
    expect(filters[0]?.data).toEqual(
      APP_LINK_PATHS.map((e) => ({ scheme: 'https', host: LINK_HOST, ...(e.kind === 'exact' ? { path: e.path } : { pathPrefix: e.path }) })),
    );
    for (const d of filters[0]?.data ?? []) expect(d.pathPattern).toBeUndefined();
    expect([...(filters[0]?.category ?? [])].sort()).toEqual(['BROWSABLE', 'DEFAULT']);
  });

  it('declares the permission strings it needs and none for the camera, photos or Face ID, which no code uses (T-0059 adds Face ID only if it binds LocalAuthentication); Android has notifications and foreground location only (T-1254)', () => {
    const plist = app.ios?.infoPlist ?? {};
    for (const key of ['NSContactsUsageDescription', 'NSLocationWhenInUseUsageDescription']) expect(String(plist[key] ?? ''), key).not.toBe('');
    expect(Object.keys(plist).filter((k) => /FaceID|Camera|PhotoLibrary|Microphone|Tracking|Bluetooth|Always/.test(k))).toEqual([]);
    expect(app.android?.permissions).toEqual(['android.permission.POST_NOTIFICATIONS', 'android.permission.ACCESS_FINE_LOCATION', 'android.permission.ACCESS_COARSE_LOCATION']);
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

  it('ties the runtime version to the app version, so an OTA update can only carry JavaScript for the same native build', () => {
    expect(app.runtimeVersion).toEqual({ policy: 'appVersion' });
  });

  it('holds no secret', () => {
    const text = read('../app.json');
    expect(text).not.toMatch(/token|secret|password|api[_-]?key/i);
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
    const files = readdirSync(dir).filter((f) => f !== 'README.md');
    expect(files.sort()).toEqual([...referenced].sort());
    for (const f of files) expect(statSync(path.join(dir, f)).size, f).toBeLessThan(1_000_000);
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

  it('the decoder reads a file the way its header says', () => {
    const icon = decode(art.icon);
    expect([icon.width, icon.height, icon.channels]).toEqual([1024, 1024, 3]);
    const adaptive = decode(art.adaptive);
    expect([adaptive.width, adaptive.height, adaptive.channels]).toEqual([1024, 1024, 4]);
    expect(decode(art.splash).data.length).toBe(1600 * 1600 * 3);
  });

  it('the icon and the splash are pure white at the four corners and along a frame 100 pixels wide', () => {
    for (const rel of [art.icon, art.splash]) {
      const img = decode(rel);
      for (const [x, y] of [[0, 0], [img.width - 1, 0], [0, img.height - 1], [img.width - 1, img.height - 1]] as const) expect(at(img, x, y), `${rel} corner ${x},${y}`).toEqual([255, 255, 255]);
      let off = 0;
      for (let y = 0; y < img.height; y++) {
        for (let x = 0; x < img.width; x++) {
          if (x >= 100 && x < img.width - 100 && y >= 100 && y < img.height - 100) continue;
          const [r, g, b] = at(img, x, y);
          if (r !== 255 || g !== 255 || b !== 255) off++;
        }
      }
      expect(off, `${rel}: pixels in the frame that are not pure white`).toBe(0);
    }
  });

  it('the icon and the splash have no near-white fringe: a pixel that is almost white is exactly white (under 0.5 percent are not)', () => {
    for (const rel of [art.icon, art.splash]) {
      const img = decode(rel);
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
    const img = decode(art.adaptive);
    for (const [x, y] of [[0, 0], [img.width - 1, 0], [0, img.height - 1], [img.width - 1, img.height - 1]] as const) expect(at(img, x, y)[3], `corner ${x},${y}`).toBe(0);
    const safe = (img.width * 66) / 108 / 2;
    const centre = (img.width - 1) / 2;
    let far = 0;
    let visible = 0;
    for (let y = 0; y < img.height; y++) {
      for (let x = 0; x < img.width; x++) {
        if ((at(img, x, y)[3] ?? 0) === 0) continue;
        visible++;
        far = Math.max(far, Math.hypot(x - centre, y - centre));
      }
    }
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

describe('location is foreground, once, and nothing else (T-1254)', () => {
  const app = json<{ expo: { plugins?: unknown[]; ios?: { infoPlist?: Record<string, string> } } }>('../app.json').expo;
  const entry = (app.plugins ?? []).find((p): p is [string, Record<string, unknown>] => Array.isArray(p) && p[0] === 'expo-location');

  it('the expo-location plugin uses the existing when-in-use string, and switches off every background, always, motion and foreground-service default', () => {
    expect(entry?.[1]).toEqual({
      locationWhenInUsePermission: app.ios?.infoPlist?.['NSLocationWhenInUseUsageDescription'],
      locationAlwaysAndWhenInUsePermission: false,
      locationAlwaysPermission: false,
      motionUsagePermission: false,
      locationFullAccuracyPermission: false,
      isIosBackgroundLocationEnabled: false,
      isAndroidBackgroundLocationEnabled: false,
      isAndroidForegroundServiceEnabled: false,
    });
  });

  it('the three new native modules are pinned exactly, with no range', () => {
    const deps = json<{ dependencies: Record<string, string> }>('../package.json').dependencies;
    expect(deps['expo-device']).toBe('58.0.5');
    expect(deps['expo-location']).toBe('58.0.22');
    expect(deps['expo-clipboard']).toBe('58.0.4');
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
