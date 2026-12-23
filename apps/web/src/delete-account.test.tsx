// The page the store listing links for closing an account (T-1697): how to close it in the app, and one neutral sentence. It says nothing
// about what happens to a member's data (that wording is a later, owner-reviewed card: the slot in copy.ts stays empty until then).
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import DeleteAccount from '../app/delete-account/page.tsx';
import { COPY, DELETE_ACCOUNT_DATA_SLOT } from './copy.ts';
import { SUPPORT_EMAIL } from './site-config.ts';

const mobile = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../mobile');
const html = renderToStaticMarkup(<DeleteAccount />);
const textOf = (lang: 'en' | 'he') => {
  const block = new RegExp(`<section lang="${lang}"[\\s\\S]*?</section>`).exec(html)?.[0] ?? '';
  return block.replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
};
/** Escape every regular-expression metacharacter, the backslash included, so a key is matched literally. */
const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** The value of a copy key in the app's i18n file, English first, Hebrew second (the file mirrors them). */
const appCopy = (key: string): { en: string; he: string } => {
  const found = [...readFileSync(path.join(mobile, 'src/i18n.ts'), 'utf8').matchAll(new RegExp(`^\\s*'${escapeRegExp(key)}': (?:'((?:[^'\\\\]|\\\\.)*)'|"((?:[^"\\\\]|\\\\.)*)"),`, 'gm'))].map((m) => m[1] ?? m[2] ?? '');
  expect(found, key).toHaveLength(2);
  return { en: found[0] as string, he: found[1] as string };
};

describe('the delete-account page', () => {
  it('is bilingual, each block with its own lang and dir', () => {
    expect(html).toContain('<section lang="en" dir="ltr"');
    expect(html).toContain('<section lang="he" dir="rtl"');
    expect(textOf('en')).toContain(COPY.en.deleteTitle);
    expect(textOf('he')).toContain(COPY.he.deleteTitle);
  });

  it('names the real path in the app: Settings on Home, with Close account at its end, then the Close account button, with the labels the app shows', () => {
    const row = appCopy('close.entry');
    const button = appCopy('close.close');
    const home = appCopy('tabs.home');
    const settings = appCopy('home.openSettings');
    for (const lang of ['en', 'he'] as const) {
      const text = textOf(lang);
      expect(text, lang).toContain(row[lang]);
      expect(text, lang).toContain(button[lang]);
      expect(text, lang).toContain(home[lang]);
      expect(text, lang).toContain(settings[lang]);
    }
    // the app really has that path: Home's button opens Settings, and the button at the end of Settings opens the close screen
    const app = (file: string) => readFileSync(path.join(mobile, 'app', file), 'utf8');
    expect(app('(tabs)/home.tsx')).toMatch(/<SettingsButton [^\n]*onPress=\{model\.goSettings\}/);
    expect(app('(tabs)/home.tsx')).toContain("t('home.openSettings', locale)");
    expect(app('(tabs)/home.model.ts')).toMatch(/goSettings\(\) \{\s*deps\.router\.push\(SETTINGS_HREF\)/);
    expect(app('(tabs)/home.model.ts')).toMatch(/const SETTINGS_HREF = '\/settings';/);
    expect(app('settings/index.tsx')).toMatch(/t\('close\.entry', locale\)[^\n]*onPress=\{\(\) => router\.push\(model\.closeHref\)\}/);
    expect(app('settings/settings.model.ts')).toMatch(/closeHref: '\/settings\/close'/);
  });

  it('says that closing ends access, and says it in one neutral sentence', () => {
    expect(textOf('en')).toContain(COPY.en.deleteEnds);
    expect(textOf('he')).toContain(COPY.he.deleteEnds);
    expect(COPY.en.deleteEnds).toMatch(/ends your access/i);
  });

  it('states nothing about what is erased, kept or stored, in either language, while the data slot is empty', () => {
    expect(DELETE_ACCOUNT_DATA_SLOT).toEqual({ en: '', he: '' });
    const en = textOf('en');
    expect(en).not.toMatch(/\b(eras\w*|delet\w*|remov\w*|retain\w*|kept|keep|stor\w*|data|information|records?|personal|privacy|days|months|years|permanent\w*)\b/i);
    const he = textOf('he');
    expect(he).not.toMatch(/(נמחק|מחיק|יימחק|נשמר|שמיר|מידע|נתונ|פרטים אישיים|פרטיות|לצמיתות|ימים|חודשים|שנים)/);
  });

  it('points to the contact the site already uses: the support page and the one address constant', () => {
    expect(html).toContain('href="/support"');
    expect(html).toContain(`href="mailto:${SUPPORT_EMAIL}"`);
  });

  it('carries no interactive code and loads nothing', () => {
    expect(html).not.toMatch(/<(script|img|iframe|form|input|button)\b/i);
    expect(html).not.toMatch(/\son[a-z]+=/i);
  });
});
