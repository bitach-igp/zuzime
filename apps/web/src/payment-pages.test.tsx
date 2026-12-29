// The two pages at the end of a hosted payment (T-2095, TST-WAL-002). Anyone can open the addresses, so neither page may be taken as proof
// that money arrived, or that none did: both send the reader to the app.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import Done, { metadata as doneMeta } from '../app/payment/done/page.tsx';
import NotCompleted, { metadata as notCompletedMeta } from '../app/payment/not-completed/page.tsx';

const PAGES = [
  {
    name: 'done',
    Page: Done,
    metadata: doneMeta,
    en: 'Thank you You can go back to the Zuz app. It shows your payment once it is confirmed.',
    he: 'תודה אפשר לחזור לאפליקציית Zuz. התשלום יופיע בה אחרי שיאושר.',
  },
  {
    name: 'not-completed',
    Page: NotCompleted,
    metadata: notCompletedMeta,
    en: 'The payment was not completed Go back to the Zuz app and check the payment there before you try again.',
    he: 'התשלום לא הושלם חזרו לאפליקציית Zuz ובדקו שם את התשלום לפני ניסיון נוסף.',
  },
];

const textOf = (html: string, lang: 'en' | 'he') =>
  (new RegExp(`<section lang="${lang}" dir="${lang === 'he' ? 'rtl' : 'ltr'}"[\\s\\S]*?</section>`).exec(html)?.[0] ?? '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

describe.each(PAGES)('the /payment/$name page (T-2095, TST-WAL-002)', ({ name, Page, metadata, en, he }) => {
  const html = renderToStaticMarkup(<Page />);

  it('says its words, and only those, in both languages', () => {
    expect(textOf(html, 'en')).toBe(en);
    expect(textOf(html, 'he')).toBe(he);
  });

  it('is not indexed and sends no referrer', () => {
    expect(metadata.robots).toEqual({ index: false, follow: false });
    expect(metadata.referrer).toBe('no-referrer');
  });

  it('names no provider, shows no amount, and has no link, script or form', () => {
    const all = `${metadata.title} ${html}`;
    expect(all).not.toMatch(/crowded|stripe/i);
    expect(textOf(html, 'en') + textOf(html, 'he')).not.toMatch(/[\d$₪]/);
    expect(html).not.toMatch(/<(a|script|img|iframe|form|input|button)\b/i);
  });

  it('reads nothing from the address', () => {
    expect(Page).toHaveLength(0);
    const source = readFileSync(path.join(import.meta.dirname, '../app/payment', name, 'page.tsx'), 'utf8');
    expect(source).not.toMatch(/searchParams|useSearchParams|location|use client/);
  });
});

it('the done page never says that the money was received, in either language (T-2095)', () => {
  const html = renderToStaticMarkup(<Done />);
  // "Confirmed" stands only where the app is said to show the payment after that; no other word on the page may state a result.
  const en = `${doneMeta.title} ${textOf(html, 'en').replace('once it is confirmed', '')}`;
  const he = textOf(html, 'he').replace('אחרי שיאושר', '');
  expect(en).not.toMatch(/\b(confirmed|received|arrived|paid|success\w*|succeeded|complete\w*|added|credited|approved|went through|balance)\b/i);
  expect(he).not.toMatch(/אושר|התקבל|קיבלנו|הגיע|שולם|הצליח|בהצלחה|הושלם|נוסף|זוכה|בוצע|יתרה/);
});
