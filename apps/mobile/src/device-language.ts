// A phone's language (T-1931). React Native has no `navigator.language`; its own modules answer instead, one per platform:
// Android's I18nManager gives the app's locale, and on iOS `Settings` reads the user's preferred languages, the first of which is
// the one picked for this app where one was picked. Both answers already hold the member's own choice in the phone's settings.
// No dependency and no native module of the app's own.
import type { Locale } from './i18n.ts';

/** The two pieces of React Native this reads, injected so tests use fakes. */
export interface LanguageModules {
  I18nManager: { getConstants(): { localeIdentifier?: string | null | undefined } };
  Settings: { get(key: string): unknown };
}

/** The phone's language tag as the platform writes it, or undefined. It never throws: a launch does not depend on it. */
export function deviceLanguage(os: 'ios' | 'android', modules: LanguageModules): string | undefined {
  try {
    const languages = os === 'ios' ? modules.Settings.get('AppleLanguages') : undefined;
    const tag = os === 'ios' ? (Array.isArray(languages) ? (languages[0] as unknown) : undefined) : modules.I18nManager.getConstants().localeIdentifier;
    return typeof tag === 'string' && tag.length > 0 ? tag : undefined;
  } catch {
    return undefined;
  }
}

/** The app's language for a tag: `he_IL`, `he-IL` and the older code `iw` are Hebrew; everything else is English. */
export function appLocale(tag: string | undefined): Locale {
  const language = tag?.split(/[-_#]/)[0]?.toLowerCase();
  return language === 'he' || language === 'iw' ? 'he' : 'en';
}
