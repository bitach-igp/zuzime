// T-1191 (REQ-CRD-011, TST-CRD-011): the web copy shows the Zuz brand and never names the banking provider.
// The provider's name is allowed in code, logs and docs/ only; the allowlist below is a path list, so a new use is a visible edit.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { COPY, offersIn } from './copy.ts';
import { JOIN_COPY } from './join-copy.ts';

const PROVIDER = /crowded/i;
const ALLOWED_PATHS: readonly string[] = [];

/** The join page says that the person does NOT add money. These two sentences, word for word, are the one exception to the list (T-2313). */
const NO_ADD_MONEY = ['An organization funds the account, so you do not add money.', 'ארגון מממן את החשבון, ולכן אין צורך להוסיף כסף.'];
const scanned = (text: string): string => NO_ADD_MONEY.reduce((t, line) => t.replaceAll(line, ''), text);

describe('web branding guard (T-1191)', () => {
  it('no English or Hebrew web string names the provider, and the brand is Zuz in both', () => {
    for (const lang of ['en', 'he'] as const) {
      expect(COPY[lang].brand).toBe('Zuz');
      const hits = Object.entries(COPY[lang])
        .filter(([, v]) => PROVIDER.test(v))
        .map(([k]) => `${lang}:${k}`);
      expect(hits).toEqual([]);
    }
  });

  it('the scan catches the name in any case', () => {
    for (const bad of ['Crowded', 'CROWDED', 'crowded']) expect(PROVIDER.test(bad)).toBe(true);
  });

  it('no page-building source outside the path allowlist mentions the provider', () => {
    const dir = import.meta.dirname;
    const files = readdirSync(dir).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !ALLOWED_PATHS.includes(f));
    expect(files.length).toBeGreaterThan(3);
    expect(files.filter((f) => PROVIDER.test(readFileSync(join(dir, f), 'utf8')))).toEqual([]);
  });
});

describe('the site offers only what phase 1 does (T-2313)', () => {
  /** The words of `/r` and of the two `/payment` pages: a link can still reach those pages, so they keep them. */
  const KEPT = /^(?:req|payDone|payNotCompleted)[A-Z]/;

  it.each(['en', 'he'] as const)('no %s string outside the request and payment pages offers a thing that is off', (lang) => {
    const strings = [
      ...Object.entries(COPY[lang]).filter(([k]) => !KEPT.test(k)),
      ...Object.entries(JOIN_COPY[lang]).filter(([, v]) => typeof v === 'string'),
    ];
    expect(strings.length).toBeGreaterThan(50);
    expect(strings.flatMap(([k, v]) => offersIn(scanned(String(v))).map((offer) => `${k}: ${offer}`))).toEqual([]);
  });

  it.each([
    ['send money', 'Send money to a friend.', 'אפשר לשלוח כסף לחבר.'],
    ['send money', 'Sending your money is easy.', 'העברת כסף בקלות.'],
    ['add money', 'Add money from a bank.', 'הוספת כסף מהבנק.'],
    ['add money', 'Top up your account.', 'טעינת החשבון.'],
    ['convert currency', 'Convert at a fair rate.', 'המרה בשער הוגן.'],
    ['shekels', 'A dollar and shekel wallet.', 'ארנק בדולר ובשקל.'],
    ['money to Israel', 'Dollars that go to Israel.', 'דולרים שמגיעים לישראל.'],
    ['membership', 'A membership for students.', 'חברות לתלמידים.'],
    ['help line', 'Use the help line.', 'השתמשו בקו העזרה.'],
    ['help line', 'We answer at any hour.', 'עונים בכל שעה.'],
  ])('the list catches %s in both languages', (offer, en, he) => {
    expect(offersIn(en)).toContain(offer);
    expect(offersIn(he)).toContain(offer);
  });

  it('the exception is the two sentences alone: a promise added to the join line is caught', () => {
    for (const line of NO_ADD_MONEY) expect(offersIn(scanned(line))).toEqual([]);
    expect(offersIn(scanned(`${NO_ADD_MONEY[0]} You can send money to Israel.`))).toEqual(expect.arrayContaining(['send money', 'money to Israel']));
    expect(offersIn(scanned(`${NO_ADD_MONEY[1]} אפשר לשלוח כסף לישראל.`))).toEqual(expect.arrayContaining(['send money', 'money to Israel']));
  });

  it('the landing line says who the account is for, who funds it, that a virtual card comes with it, and that Zuz is the app', () => {
    for (const words of ['US dollar account', 'virtual card', 'the people a non-profit supports', 'funded by the non-profit', 'Zuz is the app']) expect(COPY.en.tagline).toContain(words);
    for (const words of ['חשבון בדולר אמריקאי', 'כרטיס וירטואלי', 'לאנשים שעמותה תומכת בהם', 'במימון העמותה', 'Zuz היא האפליקציה']) expect(COPY.he.tagline).toContain(words);
  });

  it('"virtual card" is said in the landing line only, with no date and no wallet brand', () => {
    for (const [lang, card] of [['en', /virtual card/i], ['he', /כרטיס וירטואלי/]] as const) {
      expect(Object.entries(COPY[lang]).filter(([, v]) => card.test(v)).map(([k]) => k)).toEqual(['tagline']);
      expect(COPY[lang].tagline).not.toMatch(/\d|soon|coming|בקרוב|apple|google|samsung/i);
    }
  });
});
