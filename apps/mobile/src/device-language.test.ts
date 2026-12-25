// @vitest-environment jsdom
// TST-APP-1931: the phone's language from React Native's own modules, and the app's language from it.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createRootDeps } from '../app/_layout.tsx';
import { parseMobileConfig } from './config.ts';
import { appLocale, deviceLanguage, type LanguageModules } from './device-language.ts';
import type { NativeBindings } from './native-bindings.ts';

const phone = vi.hoisted(() => ({ os: 'android', version: undefined as string | number | undefined, locale: undefined as string | undefined, languages: undefined as string[] | undefined }));
vi.mock('react-native', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  Platform: { get OS() { return phone.os; }, get Version() { return phone.version; }, select: (by: Record<string, unknown>) => by['default'] },
  I18nManager: { getConstants: () => ({ isRTL: false, localeIdentifier: phone.locale }) },
  Settings: { get: (key: string) => (key === 'AppleLanguages' ? phone.languages : undefined) },
}));
vi.mock('expo-router', () => ({}));
vi.mock('expo-camera', () => ({ Camera: {}, CameraView: () => null }));
vi.mock('expo-clipboard', () => ({}));
vi.mock('expo-constants', () => ({ default: {} }));
vi.mock('expo-crypto', () => ({}));
vi.mock('expo-device', () => ({ modelName: 'phone', osVersion: '1', deviceType: 1, DeviceType: { PHONE: 1 } }));
vi.mock('expo-notifications', () => ({}));
vi.mock('expo-secure-store', () => ({}));
vi.mock('expo-web-browser', () => ({}));
vi.mock('react-native-passkey', () => ({ Passkey: {} }));
vi.mock('../modules/contact-picker/index.ts', () => ({ default: {} }));
vi.mock('./components/ScannerSheet.tsx', () => ({ ScannerSheet: () => null }));

const modules = (locale: unknown, languages?: unknown): LanguageModules => ({
  I18nManager: { getConstants: () => ({ localeIdentifier: locale as string }) },
  Settings: { get: () => languages },
});

describe('appLocale (TST-APP-1931)', () => {
  it.each(['he', 'iw', 'he_IL', 'iw_IL', 'he-IL', 'iw-IL', 'HE-il', 'he_IL_#u-nu-latn', 'he-Hebr-IL'])('reads %s as Hebrew', (tag) => {
    expect(appLocale(tag)).toBe('he');
  });

  it.each(['en', 'en_US', 'en-IL', 'ar_IL', 'fr-FR', 'heb', 'haw_US', 'en_HE', '', undefined])('reads %s as English', (tag) => {
    expect(appLocale(tag)).toBe('en');
  });
});

describe('deviceLanguage (TST-APP-1931)', () => {
  it('on Android is the locale React Native reports', () => {
    expect(deviceLanguage('android', modules('iw_IL', ['en-US']))).toBe('iw_IL');
  });

  it('on iOS is the first of the preferred languages, which holds the language picked for this app', () => {
    expect(deviceLanguage('ios', modules(undefined, ['he-IL', 'en-US']))).toBe('he-IL');
    expect(deviceLanguage('ios', modules(undefined, ['en-IL', 'he-IL']))).toBe('en-IL');
  });

  it('is absent, never a throw, when the module has no answer', () => {
    for (const answer of [undefined, null, 7, '', {}, []]) {
      expect(deviceLanguage('android', modules(answer))).toBeUndefined();
      expect(deviceLanguage('ios', modules(undefined, answer))).toBeUndefined();
    }
    expect(deviceLanguage('ios', modules(undefined, [7]))).toBeUndefined();
    const broken: LanguageModules = { I18nManager: { getConstants: () => { throw new Error('no module'); } }, Settings: { get: () => { throw new Error('no module'); } } };
    expect(deviceLanguage('android', broken)).toBeUndefined();
    expect(deviceLanguage('ios', broken)).toBeUndefined();
  });
});

describe('the phone build (TST-APP-1931)', () => {
  const config = parseMobileConfig({ EXPO_PUBLIC_API_URL: 'http://localhost:3000', EXPO_PUBLIC_APP_ENV: 'development' });

  it.each([
    ['android', 'iw_IL', undefined, 'he'],
    ['android', 'he_IL', undefined, 'he'],
    ['android', 'en_US', ['he-IL'], 'en'],
    ['ios', undefined, ['he-IL', 'en-IL'], 'he'],
    ['ios', 'he_IL', ['en-US'], 'en'],
  ] as const)('on %s with locale %s and languages %s speaks %s', async (os, locale, languages, expected) => {
    Object.assign(phone, { os, locale, languages: languages ? [...languages] : undefined });
    const { nativeBindings } = await import('./native-bindings.native.ts');
    const native = nativeBindings()!;
    expect(appLocale(native.language)).toBe(expected);
  });

  it('gives a device of info, clipboard, camera and contacts, and nothing else (T-2200)', async () => {
    const { nativeBindings } = await import('./native-bindings.native.ts');
    expect(Object.keys(nativeBindings()!.device).sort()).toEqual(['camera', 'clipboard', 'contacts', 'info']);
  });

  it('has the sign-in browser only on a phone that can take the https return (T-1919, T-2129)', async () => {
    const { nativeBindings } = await import('./native-bindings.native.ts');
    Object.assign(phone, { os: 'ios', version: '17.3' });
    expect(nativeBindings()).not.toHaveProperty('browserSignIn');
    Object.assign(phone, { os: 'ios', version: '17.4' });
    expect(nativeBindings()?.browserSignIn?.run).toBeTypeOf('function');
    Object.assign(phone, { os: 'android', version: 36 });
    expect(nativeBindings()?.browserSignIn?.run).toBeTypeOf('function');
  });

  /** A phone's bindings as far as `createRootDeps` reads them at start. */
  const bindings = (language?: string): NativeBindings =>
    ({
      ...(language ? { language } : {}),
      secureStore: { getItem: () => null, setItem: () => undefined, deleteItem: () => undefined, getItemAsync: async () => null, setItemAsync: async () => undefined, deleteItemAsync: async () => undefined },
      passkey: {},
      device: {},
      push: { onTokenChange: () => undefined },
    }) as unknown as NativeBindings;

  it('takes its language from the phone, and a browser keeps its own', () => {
    expect(createRootDeps(config, { native: bindings('iw_IL') }).locale).toBe('he');
    expect(createRootDeps(config, { native: bindings('en_US'), language: 'he-IL' }).locale).toBe('en');
    expect(createRootDeps(config, { language: 'iw' }).locale).toBe('he');
    expect(createRootDeps(config, { language: 'he-IL' }).locale).toBe('he');
    expect(createRootDeps(config, {}).locale).toBe('en');
  });
});

describe('React Native has both routes (TST-APP-1931)', () => {
  const root = dirname(createRequire(import.meta.url).resolve('react-native/package.json'));
  const source = (path: string) => readFileSync(join(root, path), 'utf8');

  it('Android: the I18nManager module exports localeIdentifier', () => {
    expect(source('ReactAndroid/src/main/java/com/facebook/react/modules/i18nmanager/I18nManagerModule.kt')).toContain('"localeIdentifier" to');
    expect(source('Libraries/ReactNative/I18nManager.js')).toContain('localeIdentifier');
  });

  it('iOS: Settings reads the user defaults through the SettingsManager TurboModule', () => {
    const native = source('Libraries/Settings/RCTSettingsManager.mm');
    expect(native).toContain('NativeSettingsManagerSpecJSI');
    expect(native).toContain('dictionaryRepresentation');
    expect(source('Libraries/Settings/Settings.js')).toContain("Platform.OS === 'ios'");
    expect(source('scripts/react_native_pods.rb')).toContain("pod 'React-RCTSettings'");
    expect(source('index.js')).toContain('get Settings()');
  });
});
