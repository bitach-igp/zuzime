// T-0678: the Hebrew console copy mirrors the English one key for key and placeholder for placeholder, and no Hebrew string
// is English left untranslated (a proper noun or an acronym is listed here, each with its reason).
// T-1860: the sign-in and home pages, rendered for a Hebrew browser, are right to left and hold no English.
// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { COPY, localeFrom, t, type CopyKey } from './i18n.ts';

const page = vi.hoisted(() => ({ landing: {} as Record<string, unknown>, begin: vi.fn() }));

vi.mock('next/headers', () => ({ headers: async () => new Headers({ 'accept-language': 'he-IL,he;q=0.9' }) }));
vi.mock('./request.ts', () => ({ requestContext: async () => ({ landing: page.landing, access: undefined, locale: 'he' }) }));
vi.mock('./session.ts', () => ({ ACCESS_HEADER: 'a', LANDING_HEADER: 'x', decodeLanding: () => page.landing }));
vi.mock('./config.ts', () => ({ getConfig: () => ({ CONSOLE_API_URL: 'http://api', CONSOLE_ENVIRONMENT: 'local' }) }));
vi.mock('./passkey.ts', () => ({
  loadPersonas: async () => ({ PERSONAS: [{ key: 'p1', name: 'דנה', staff: true }] }),
  personaAssert: vi.fn(),
  rememberPersona: vi.fn(),
  webAuthnAssert: vi.fn(),
}));
vi.mock('../app/sign-in/actions.ts', () => ({ signOut: vi.fn(), beginSignIn: page.begin, finishSignIn: vi.fn() }));

import RootLayout, { generateMetadata } from '../app/layout.tsx';
import Home from '../app/page.tsx';
import SignInPage from '../app/sign-in/page.tsx';
import { SignIn } from '../app/sign-in/SignIn.tsx';

/** The whole document for one page; the environment name in the banner is configuration, not copy. */
async function documentOf(body: ReactNode) {
  const html = renderToStaticMarkup(await RootLayout({ children: body }));
  const doc = new DOMParser().parseFromString(html, 'text/html');
  for (const script of doc.querySelectorAll('script')) script.remove(); // React's own form script is not page text.
  const labels = [...doc.querySelectorAll('[aria-label],[title],[alt],[placeholder]')].flatMap((e) => ['aria-label', 'title', 'alt', 'placeholder'].map((a) => e.getAttribute(a) ?? ''));
  return { dir: doc.documentElement.getAttribute('dir'), words: `${doc.body.textContent} ${labels.join(' ')}`.replace('LOCAL', '') };
}
const ENGLISH = /[A-Za-z]{2,}/g;

const placeholders = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
/** Hebrew strings that are the same as the English, on purpose. */
const SAME_ON_PURPOSE: ReadonlyMap<CopyKey, string> = new Map<CopyKey, string>([
  ['collections.export.csv', 'a file format name'],
  ['apply.account.iban', 'an international account-number standard, written IBAN in Hebrew too'],
]);

describe('Hebrew console copy (T-0678)', () => {
  it('has every English key and no key English lacks', () => {
    expect(Object.keys(COPY.he).sort()).toEqual(Object.keys(COPY.en).sort());
  });

  it('keeps the same placeholders in every string and no string is empty', () => {
    for (const key of Object.keys(COPY.en) as CopyKey[]) {
      expect(placeholders(COPY.he[key]), key).toEqual(placeholders(COPY.en[key]));
      expect(COPY.he[key].trim(), key).not.toBe('');
    }
  });

  it('no Hebrew string is the English one, except the listed names', () => {
    const same = (Object.keys(COPY.en) as CopyKey[]).filter((k) => COPY.he[k] === COPY.en[k] && /[A-Za-z]{3,}/.test(COPY.en[k].replace(/\{\w+\}/g, '')));
    expect(same.sort()).toEqual([...SAME_ON_PURPOSE.keys()].sort());
  });

  it('a Hebrew sentence does not carry an English phrase of three or more words', () => {
    const offenders = (Object.keys(COPY.he) as CopyKey[]).filter((k) => /\b[A-Za-z]+ [A-Za-z]+ [A-Za-z]+\b/.test(COPY.he[k].replace(/\{\w+\}/g, '')));
    expect(offenders).toEqual([]);
  });
});

describe('the language a browser asks for (T-2211)', () => {
  it.each(['he', 'he-IL,he;q=0.9', 'iw', 'iw-IL', 'IW-il;q=0.8', ' iw,en;q=0.5'])('%s is Hebrew', (header) => {
    expect(localeFrom(header)).toBe('he');
  });

  it.each(['en-US,iw;q=0.5', 'hex', 'iwk', 'her-IL', 'iwx-IL', '', undefined])('%s is English', (header) => {
    expect(localeFrom(header)).toBe('en');
  });
});

describe('the sign-in and home pages in Hebrew (T-1860)', () => {
  afterEach(cleanup);

  it('the sign-in page shows no English and is right to left', async () => {
    page.landing = { kind: 'signed-out' };
    const { dir, words } = await documentOf(await SignInPage());
    expect(dir).toBe('rtl');
    expect(words.match(ENGLISH)).toBeNull();
    expect(words).toContain(t('signin.title', 'he'));
    expect(words).toContain(t('signin.passkey', 'he'));
  });

  it.each(['rejected', 'unavailable', 'cancelled'] as const)('the sign-in button says %s in Hebrew, beside the local demo line', async (error) => {
    page.begin.mockResolvedValue({ ok: false, error });
    render(createElement(SignIn, { demo: true, locale: 'he' }));
    await screen.findByTestId('persona-p1');
    await act(async () => {
      fireEvent.click(screen.getByTestId('sign-in-passkey'));
    });
    expect(screen.getByTestId('sign-in-error').textContent).toBe(t(`signin.error.${error}`, 'he'));
    expect(document.body.textContent).toContain(t('signin.demo', 'he'));
    expect(document.body.textContent?.match(ENGLISH)).toBeNull();
  });

  it('the home page with no institution shows no English and is right to left', async () => {
    page.landing = { kind: 'no-access' };
    const { dir, words } = await documentOf(await Home());
    expect(dir).toBe('rtl');
    expect(words.match(ENGLISH)).toBeNull();
    expect(words).toContain(t('home.noAccess.title', 'he'));
    expect(words).toContain(t('home.signOut', 'he'));
  });

  it.each([
    ['staff', 'team.role.staff'],
    ['finance', 'team.role.finance'],
    ['admin', 'home.role.admin'],
  ] as const)('the home page of %s shows its role and no English, right to left', async (role, key) => {
    // The institution's name, its market code and the payment reference are data.
    page.landing = { kind: 'dashboard', institution: { id: 'i1', name: 'ישיבה', market: 'IL' }, role, paymentReference: '7421' };
    const { dir, words } = await documentOf(await Home());
    expect(dir).toBe('rtl');
    expect(words.replace('IL', '').match(ENGLISH)).toBeNull();
    for (const k of [key, 'home.role', 'home.market', 'home.paymentReference', 'home.paymentReference.hint', 'home.signOut'] as const) expect(words).toContain(t(k, 'he'));
  });

  it('the payment reference is written left to right in the Hebrew page', async () => {
    page.landing = { kind: 'dashboard', institution: { id: 'i1', name: 'ישיבה', market: 'IL' }, role: 'finance', paymentReference: 'ZUZ-7M4QX2HD' };
    const doc = new DOMParser().parseFromString(renderToStaticMarkup(await Home()), 'text/html');
    const reference = doc.querySelector('[data-testid="payment-reference"]');
    expect(reference?.textContent).toBe('ZUZ-7M4QX2HD');
    expect(reference?.getAttribute('dir')).toBe('ltr');
  });

  it('the page title is in the browser language', async () => {
    expect(await generateMetadata()).toEqual({ title: t('app.title', 'he') });
  });
});
