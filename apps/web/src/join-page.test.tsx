// TST-INS-031 (T-2079): the join page's markup, in both languages. It is static: the script that runs the steps is a later card, so
// these tests read what the page holds, not what it does.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import JoinPage, { metadata } from '../app/welcome/page.tsx';
import { JOIN_COPY, JOIN_NOTICE_VERSION, JOIN_NOTICE_VERSIONS } from './join-copy.ts';
import { auditHtml } from './static-audit.ts';

const LANGS = ['en', 'he'] as const;
type Lang = (typeof LANGS)[number];
const BLOCKS = ['phone', 'code', 'details', 'partner', 'done', 'gone'];
const FIELDS = ['firstName', 'lastName', 'email', 'dateOfBirth', 'category'];
const API = 'https://api.example.test/v1';
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const source = (file: string) => readFileSync(path.join(repo, file), 'utf8');

/** The ten categories as the API declares them. */
const API_CATEGORIES = [...(/RECIPIENT_CATEGORIES = \[([^\]]*)\]/.exec(source('apps/api/src/identity/recipient-profile.ts'))?.[1] ?? '').matchAll(/'([a-z_]+)'/g)].map((m) => m[1]!);
/** A key of the app's copy, English first and Hebrew second. */
const appCopy = (key: string): string[] => source('apps/mobile/src/i18n.ts').split('\n').flatMap((l) => (l.trim().startsWith(`'${key}': '`) ? [l.trim().slice(key.length + 5, -2)] : []));

let html = '';
beforeAll(() => {
  vi.stubEnv('WEB_ENV', 'local');
  vi.stubEnv('LEGAL_API_URL', API);
  vi.stubEnv('JOIN_NOTICE', undefined);
  html = renderToStaticMarkup(<JoinPage />);
});
afterAll(() => vi.unstubAllEnvs());

const section = (lang: Lang) => new RegExp(`<section lang="${lang}"[\\s\\S]*?</section>`).exec(html)?.[0] ?? '';
/** One step of one language: from its marker to the next step's (or the section's end). */
const block = (lang: Lang, name: string) => section(lang).split(/(?=<div data-join=")/).find((p) => p.startsWith(`<div data-join="${name}"`)) ?? '';
const attrsOf = (part: string, name: string) => [...part.matchAll(new RegExp(`\\s${name}="([^"]*)"`, 'g'))].map((m) => m[1]!);
const tags = (part: string, name: string) => [...part.matchAll(new RegExp(`<${name}\\b[^>]*>`, 'g'))].map((m) => m[0]);
const text = (part: string) => part.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();

describe('the join page copy (TST-INS-031)', () => {
  it('has every key in both languages, none empty, and the Hebrew is Hebrew', () => {
    expect(Object.keys(JOIN_COPY.he)).toEqual(Object.keys(JOIN_COPY.en));
    expect(Object.keys(JOIN_COPY.he.categories)).toEqual(Object.keys(JOIN_COPY.en.categories));
    for (const lang of LANGS) {
      const { categories, ...lines } = JOIN_COPY[lang];
      for (const [key, value] of Object.entries({ ...lines, ...categories })) {
        expect(value.trim(), `${lang}:${key}`).not.toBe('');
        expect(/[\u0590-\u05FF]/.test(value), `${lang}:${key}`).toBe(lang === 'he');
      }
    }
  });

  it('says that a person must be 14 or older, on the page in both languages, and no other line names an age (T-2291)', () => {
    expect(JOIN_COPY.en.minimumAge).toBe('You must be 14 or older to join.');
    expect(JOIN_COPY.he.minimumAge).toBe('ההצטרפות היא מגיל 14 ומעלה.');
    for (const lang of LANGS) {
      expect(attrsOf(section(lang), 'data-minimum-age')).toEqual([JOIN_COPY[lang].minimumAge]);
      const { minimumAge, categories, ...rest } = JOIN_COPY[lang];
      for (const line of [...Object.values(rest), ...Object.values(categories)]) expect(line).not.toMatch(/\b1[3-9]\b|years old|\badult|\bage\b|\bolder\b|גיל|מבוגר|קטין/i);
      expect(section(lang).replaceAll(minimumAge, '')).not.toMatch(/\b1[48]\b|adult/i);
    }
  });

  it('never names the banking partner', () => {
    expect(JSON.stringify(JOIN_COPY)).not.toMatch(/crowded/i);
    expect(html).not.toMatch(/crowded/i);
  });
});

describe('the join page (TST-INS-031)', () => {
  it('is one page in two languages, each with its own lang and dir, under the Zuz logo', () => {
    expect(section('en')).toContain('dir="ltr"');
    expect(section('he')).toContain('dir="rtl"');
    const images = tags(html, 'img');
    expect(images).toHaveLength(1);
    expect(images[0]).toContain('src="/welcome-logo.png"');
    expect(images[0]).toContain('alt="Zuz"');
    const ids = attrsOf(html, 'id');
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('is not indexed, sends no referrer, loads nothing from another site and takes the API address from the build', () => {
    expect(metadata.robots).toEqual({ index: false, follow: false });
    expect(metadata.referrer).toBe('no-referrer');
    expect(auditHtml(html, 'welcome')).toEqual([]);
    expect(attrsOf(html, 'data-api')).toEqual([API]);
  });

  it.each(LANGS)('%s: holds the six blocks in order, all hidden, and one line for a browser without JavaScript', (lang) => {
    expect(attrsOf(section(lang), 'data-join')).toEqual(BLOCKS);
    for (const name of BLOCKS) expect(tags(block(lang, name), 'div')[0], name).toMatch(/\shidden=""/);
    const before = section(lang).split('<div data-join=')[0]!;
    expect(text(before)).toBe(`${JOIN_COPY[lang].title} ${JOIN_COPY[lang].noScript}`);
    expect(tags(before, 'p').filter((p) => !p.includes('hidden'))).toHaveLength(1);
  });

  it.each(LANGS)('%s: the phone and the code each have one input of the right kind', (lang) => {
    const phone = tags(block(lang, 'phone'), 'input');
    expect(phone).toHaveLength(1);
    expect(phone[0]).toMatch(/type="tel"/);
    expect(phone[0]).toMatch(/autoComplete="tel"/i);
    const code = tags(block(lang, 'code'), 'input');
    expect(code).toHaveLength(1);
    expect(code[0]).toMatch(/inputMode="numeric"/i);
    expect(code[0]).toMatch(/autoComplete="one-time-code"/i);
    expect(code[0]).toMatch(/maxLength="6"/i);
  });

  it.each(LANGS)('%s: the details ask for exactly five things, each of the right kind, and link the privacy policy', (lang) => {
    const details = block(lang, 'details');
    expect(attrsOf(details, 'data-join-field')).toEqual(FIELDS);
    const typed = tags(details, 'input').filter((i) => !i.includes('type="radio"'));
    expect(typed.map((i) => [attrsOf(i, 'type')[0], attrsOf(i, 'autoComplete').concat(attrsOf(i, 'autocomplete'))[0]])).toEqual([
      ['text', 'given-name'],
      ['text', 'family-name'],
      ['email', 'email'],
      ['date', 'bday'],
    ]);
    expect(details).not.toMatch(/<(?:select|textarea)\b|type="(?:checkbox|hidden)"/);
    // a new tab: leaving the page would lose what was typed
    expect(tags(details, 'a')).toEqual([`<a href="/legal/privacy?lang=${lang}" target="_blank" rel="noopener noreferrer">`]);
  });

  it.each(LANGS)("%s: the category is one of the API's ten, in the API's order and the app's words, with none chosen", (lang) => {
    expect(API_CATEGORIES).toHaveLength(10);
    const details = block(lang, 'details');
    const radios = tags(details, 'input').filter((i) => i.includes('type="radio"'));
    expect(radios.map((i) => attrsOf(i, 'value')[0])).toEqual(API_CATEGORIES);
    expect(new Set(radios.map((i) => attrsOf(i, 'name')[0])).size).toBe(1);
    expect(radios.some((i) => /\schecked/.test(i))).toBe(false);
    for (const c of API_CATEGORIES) {
      const words = appCopy(`profile.category.${c}`);
      expect(words, c).toHaveLength(2);
      expect(JOIN_COPY[lang].categories[c as keyof typeof JOIN_COPY.en.categories]).toBe(words[LANGS.indexOf(lang)]);
      expect(details).toMatch(new RegExp(`value="${c}"/><span>${words[LANGS.indexOf(lang)]}</span></label>`));
    }
  });

  it.each(LANGS)('%s: every field has a label and an error place that a screen reader reads out and that the field points to', (lang) => {
    const part = section(lang);
    for (const field of ['phone', 'code', ...FIELDS]) {
      const [error, ...rest] = tags(part, 'p').filter((p) => p.includes(`data-join-error="${field}"`));
      expect(rest, field).toEqual([]);
      expect(error, field).toMatch(/role="alert"/);
      expect(attrsOf(error!, 'data-text')[0], field).toBeTruthy(); // the words the script puts there
      const target = tags(part, field === 'category' ? 'fieldset' : 'input').find((i) => i.includes(`data-join-field="${field}"`))!;
      expect(attrsOf(target, 'aria-describedby')[0]?.split(' '), field).toContain(attrsOf(error!, 'id')[0]);
      if (field === 'category') expect(part).toMatch(/<fieldset[^>]*><legend>[^<]+<\/legend>/);
      else expect(part, field).toMatch(new RegExp(`<label for="${attrsOf(target, 'id')[0]}">[^<]+</label>`));
    }
  });

  it.each(LANGS)('%s: the partner step says what comes next before the submit button, in the notice version the API records', (lang) => {
    const partner = block(lang, 'partner');
    expect(attrsOf(partner, 'data-notice')).toEqual([JOIN_NOTICE_VERSION]);
    const notice = partner.slice(partner.indexOf('data-notice='), partner.indexOf('</div>', partner.indexOf('data-notice=')));
    expect(notice).toContain(JOIN_COPY[lang].noticeEmail);
    expect(notice).toContain(JOIN_COPY[lang].noticeFunds);
    expect(partner.indexOf('data-notice=')).toBeLessThan(partner.indexOf('<button'));
    expect(text(partner)).toContain(JOIN_COPY[lang].partnerTerms);
    expect(attrsOf(html, 'data-notice')).toHaveLength(2);
  });

  it('the API takes exactly the versions a page can be built with', () => {
    expect(JOIN_NOTICE_VERSIONS).toEqual(['partner-email-v1', 'account-funding-v1']);
    expect(source('contracts/openapi.yaml')).toContain(`noticeVersion: { type: string, enum: [${JOIN_NOTICE_VERSIONS.join(', ')}]`);
  });

  it('partner-email-v1 is the page of an unset or empty JOIN_NOTICE; account-funding-v1 differs from it in the version and the email line alone', () => {
    const built = (notice: string) => {
      vi.stubEnv('JOIN_NOTICE', notice);
      try {
        return renderToStaticMarkup(<JoinPage />);
      } finally {
        vi.stubEnv('JOIN_NOTICE', undefined);
      }
    };
    const notices = (page: string) => [...page.matchAll(/<div class="notice"[\s\S]*?<\/div>/g)].map((m) => m[0]);
    const lines = (version: string, keys: readonly ('noticeEmail' | 'noticeFunds')[]) =>
      LANGS.map((lang) => `<div class="notice" data-notice="${version}">${keys.map((k) => `<p>${JOIN_COPY[lang][k]}</p>`).join('')}</div>`);
    for (const same of ['', 'partner-email-v1']) expect(built(same)).toBe(html);
    expect(notices(html)).toEqual(lines('partner-email-v1', ['noticeEmail', 'noticeFunds']));
    const funding = built('account-funding-v1');
    expect(notices(funding)).toEqual(lines('account-funding-v1', ['noticeFunds']));
    const rest = (page: string) => notices(page).reduce((p, n) => p.replace(n, ''), page);
    expect(rest(funding)).toBe(rest(html));
  });

  it('the notice says that an email from the banking partner follows an approval, and that the person adds no money', () => {
    expect(JOIN_COPY.en.noticeEmail).toMatch(/after .*approv.*email from our banking partner/i);
    expect(JOIN_COPY.en.noticeFunds).toMatch(/organization funds the account.*do not add money/i);
    expect(JOIN_COPY.he.noticeEmail).toMatch(/אישור.*מייל מהשותף הבנקאי שלנו/);
    expect(JOIN_COPY.he.noticeFunds).toMatch(/ארגון.*אין צורך להוסיף כסף/);
  });

  it.each(LANGS)('%s: the partner step has no checkbox, no field and no word of acceptance', (lang) => {
    const partner = block(lang, 'partner');
    expect(partner).not.toMatch(/<(?:input|select|textarea)\b|role="(?:checkbox|switch)"/);
    expect(text(partner)).not.toMatch(/\b(?:accept|agree|consent|acknowledg|by (?:continuing|sending|tapping))/i);
    expect(text(partner)).not.toMatch(/מסכי|הסכמ|מאשר|מקבל את|קראתי/);
  });

  it.each(LANGS)('%s: the last step says what comes next, and has no link while there is no store address (T-2303)', (lang) => {
    const done = block(lang, 'done');
    expect(text(done)).toBe(`${JOIN_COPY[lang].doneTitle} ${JOIN_COPY[lang].doneBody} ${JOIN_COPY[lang].doneNext}`);
    expect(done).not.toMatch(/<a\b|href=/);
  });

  it('the next step names the approval, the Zuz app and this phone number, in that order (T-2303)', () => {
    expect(JOIN_COPY.en.doneNext).toMatch(/approve.*Zuz app.*this phone number/i);
    expect(JOIN_COPY.he.doneNext).toMatch(/אישור.*אפליקציית Zuz.*מספר הטלפון הזה/);
  });

  it('sends nothing by itself: no form has an address, a field with a name of its own, or a submit the browser would carry out', () => {
    for (const form of tags(html, 'form')) {
      expect(form).toContain('method="dialog"');
      expect(form).not.toContain('action=');
    }
    for (const input of tags(html, 'input')) if (!input.includes('type="radio"')) expect(input).not.toMatch(/\sname=/);
  });
});

describe('the join page styles (TST-INS-031)', () => {
  it('take every colour and spacing from the tokens, and nothing is wider than a 320 pixel page', () => {
    const css = source('apps/web/app/styles.css').split('/* The join page')[1] ?? '';
    expect(css).not.toBe('');
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i);
    expect(css).not.toMatch(/(?:margin|padding|gap)[a-z-]*:[^;]*\d(?:px|rem|em)/);
    for (const [, px] of css.matchAll(/width:\s*(\d+)px/g)) expect(Number(px)).toBeLessThanOrEqual(272); // 320 less the two gutters
  });
});
