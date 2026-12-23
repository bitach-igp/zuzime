// TST-NOT-001 (T-1849, REQ-NOT-001): the words of every SMS and push notice, in English and Hebrew, held to the senders in the source.
// A sender with no copy, copy with no sender, a placeholder its sender does not always give, and a text over its channel's length fail here.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { OTP_TTL_MS, smsSegments } from '@zuz/adapters';
import { money } from '@zuz/domain';
import { describe, expect, it } from 'vitest';
import { RECOVERY_HOLD_MS } from '../auth/recovery.ts';
import { noticeAmount } from './amount.ts';
import { loadNoticeCopy, parseNoticeCopy, placeholders, REVIEW_MARK, textsOf, type NoticeCopy, type NoticeText } from './copy.ts';
import { ELSEWHERE, ROOT, sends, sendsOf, SENDER_SOURCES, sourceFiles, type Send } from './copy-scan.ts';

const copy = loadNoticeCopy();
const texts = textsOf(copy);
const { sent, unread } = sends();
const COPIED = ['sms', 'push'] as const;
const copied = (all: readonly Send[]) => all.filter((s) => (COPIED as readonly string[]).includes(s.channel));
const at = (t: Pick<Send, 'template' | 'channel'>) => `${t.template} ${t.channel}`;
const unique = (all: string[]) => [...new Set(all)].sort();

/** What a sender names and the file lacks. */
const missing = (all: readonly Send[], file: NoticeCopy) => {
  const held = new Set(textsOf(file).map((t) => `${at(t)} ${t.locale} ${t.part}`));
  return unique(copied(all).flatMap((s) => (['en', 'he'] as const).flatMap((locale) => (s.channel === 'push' ? ['title', 'body'] : ['body']).map((part) => `${at(s)} ${locale} ${part}`))).filter((k) => !held.has(k)));
};

/** The templates whose data holds a link. */
const LINKED = ['funder.invite', 'funder.link_invite', 'institution.invite', 'institution.invite_reminder', 'institution.staff_invite'];

/** The longest link the source can build: 24 random bytes in base64url after the longest address that ends in `?token=`. */
const longestLink = () => {
  const bases = sourceFiles(SENDER_SOURCES).flatMap((f) => [...readFileSync(join(ROOT, f), 'utf8').matchAll(/'(https:\/\/[^'\s]+\?token=)'/g)].map((m) => m[1]!));
  return bases.sort((a, b) => b.length - a.length)[0]! + 'w'.repeat(32);
};
/** The longest value of each data key a text shows. A key that is not here has no length to check, so a text may not show it. */
const LONGEST: Record<string, (locale: 'en' | 'he') => string[]> = {
  // The largest amount a row can hold, in each currency: a shekel sign or an isolate makes the whole SMS UCS-2.
  amount: (locale) => (['USD', 'ILS'] as const).map((currency) => noticeAmount(money(2n ** 63n - 1n, currency), locale)),
  code: () => ['000000'],
  days: () => ['3'],
  inviteUrl: () => [longestLink()],
  leftPct: () => ['19'],
};
const filled = (t: NoticeText): string[] =>
  placeholders(t.text).reduce<string[]>((all, key) => {
    const longest = LONGEST[key];
    if (!longest) throw new Error(`${at(t)} shows {{${key}}}, which has no longest value`);
    return all.flatMap((text) => longest(t.locale).map((value) => text.replaceAll(`{{${key}}}`, value)));
  }, [t.text]);
/** Each text that is over its limit. */
const tooLong = (all: readonly NoticeText[]): string[] =>
  all.flatMap((t) => {
    const over = filled(t).some((text) => (t.channel === 'sms' ? smsSegments(text).segments > 2 : [...text].length > (t.part === 'title' ? 50 : 178)));
    return over ? [`${at(t)} ${t.locale} ${t.part}`] : [];
  });

const LINK = /https?:|www\.|\b[\w-]+\.(com|org|net|io|me|app|link|example|co\.il)\b/i;

describe('TST-NOT-001 the words of the SMS and push notices', () => {
  it('the scan reads the template, the channel and the data of every sender', () => {
    expect(unread).toEqual([]);
    const seen = unique(sent.map((s) => s.file));
    for (const f of ['packages/adapters/src/auth-otp/sms-otp.ts', 'apps/api/src/auth/auth-events.ts', 'apps/api/src/wallet/load-notices.ts', 'apps/worker/src/billing/dunning.ts', 'apps/worker/src/esim/usage.ts']) expect(seen).toContain(f);
    // Each call of a shared sender has its own data.
    const keysOf = (template: string) => unique(sent.filter((s) => s.template === template).flatMap((s) => s.keys));
    expect(keysOf('esim.low_data')).toEqual(['iccidLast4', 'leftPct']);
    expect(keysOf('esim.expiring')).toEqual(['days', 'iccidLast4']);
    expect(keysOf('money.payout_failed')).toEqual(['amount', 'reason', 'transferId']);
    expect(sent.find((s) => s.template === 'money.payout_failed')!.sometimes).toEqual(['reason']);
  });

  it('the values the scan is told are the ones the source gives', () => {
    const source = (f: string) => readFileSync(join(ROOT, f), 'utf8');
    for (const key of Object.keys(ELSEWHERE)) expect(source(key.split(' ')[0]!), key).toContain(key.split(' ')[1]);
    expect(Object.keys(ELSEWHERE)).toHaveLength(2);
    // Where the worker looks up the funder: the one place that makes a recipient with a channel.
    expect([...source('apps/worker/src/jobs.ts').matchAll(/\{ channel: ([^,]+), to\b/g)].map((m) => m[1])).toEqual(["'push'"]);
    expect(source('apps/api/src/wallet/per-diem-notices.ts')).toContain("  template: 'wallet.perdiem.debit' | 'wallet.perdiem.credit';");
  });

  it('every template a sender names, on every channel it is sent on, has copy in both languages', () => {
    expect(missing(sent, copy)).toEqual([]);
  });

  it('a new sender without copy fails', () => {
    const planted = sendsOf('x.ts', "const NEW = 'a.new';\nclass S { run(to) { return this.d.notify.send({ channel: to.phone ? 'sms' : 'push', to, template: NEW, locale, data: { id }, category: 'money' }, key); } }");
    expect(planted.unread).toEqual([]);
    expect(missing(planted.sent, copy)).toEqual(['a.new push en body', 'a.new push en title', 'a.new push he body', 'a.new push he title', 'a.new sms en body', 'a.new sms he body']);
  });

  it('a sender whose template or channel the scan cannot read fails', () => {
    const send = (template: string, channel: string) => `export function tell(template, channel) { return notify.send({ channel: ${channel}, to, template: ${template}, locale, data: { id } }, key); }`;
    for (const [source, what] of [[send('template', "'sms'"), 'template'], [send("'a.b'", 'channel'), 'channel'], ["notify.send({ ...message(), to }, key);", 'template']] as const) {
      const planted = sendsOf('x.ts', source);
      expect(planted.sent, source).toEqual([]);
      expect(planted.unread.join(), source).toContain(what);
    }
  });

  it('a sender that names a value twice fails, as the later one would win', () => {
    const planted = sendsOf('x.ts', "const more = { channel: 'push' };\nnotify.send({ channel: 'sms', to, template: 'a.b', locale, data: { id }, ...more }, key);");
    expect(planted.unread).toEqual(['x.ts:2 a message that names its channel twice']);
  });

  it('the file has no template that no sender names', () => {
    const named = new Set(copied(sent).map(at));
    expect(unique(texts.map(at)).filter((k) => !named.has(k))).toEqual([]);
  });

  it('every placeholder is a data key of its sender', () => {
    // Of every call that sends the template on the channel, and a key that is always there: a missing one renders as nothing.
    for (const t of texts) {
      const senders = sent.filter((s) => s.template === t.template && s.channel === t.channel);
      for (const key of placeholders(t.text)) for (const s of senders) expect(s.keys.includes(key) && !s.sometimes.includes(key), `${at(t)} ${t.locale} shows {{${key}}}, ${s.file}:${s.line}`).toBe(true);
      expect(t.text.replace(/\{\{\w+\}\}/g, ''), at(t)).not.toMatch(/[{}]/);
    }
  });

  it('the placeholders are the same in both languages', () => {
    for (const t of texts) {
      const other = texts.find((o) => o.template === t.template && o.channel === t.channel && o.part === t.part && o.locale !== t.locale)!;
      expect(placeholders(other.text).sort(), at(t)).toEqual(placeholders(t.text).sort());
    }
  });

  it('a text missing in one language, an empty one and an unknown key are refused', () => {
    const file = (value: unknown) => () => parseNoticeCopy(JSON.stringify({ review: 'x', templates: { 'a.b': value } }));
    const t = { en: 'a', he: 'b' };
    expect(file({ sms: t, push: { title: t, body: t } })).not.toThrow();
    for (const bad of [{}, { sms: { en: 'a' } }, { sms: { en: 'a', he: '' } }, { sms: { en: '', he: 'b' } }, { sms: { ...t, fr: 'c' } }, { sms: t, whatsapp: t }, { push: { title: t } }, { push: { title: t, body: t, subtitle: t } }]) expect(file(bad), JSON.stringify(bad)).toThrow();
  });

  it('no text is empty and no Hebrew text is the English one', () => {
    for (const t of texts) {
      const words = t.text.replace(/\{\{\w+\}\}/g, '');
      // The first letter decides the direction of the whole message, so a Hebrew text starts with a Hebrew one.
      expect(/\p{L}/u.exec(words)?.[0] ?? '', `${at(t)} ${t.locale}: ${t.text}`).toMatch(t.locale === 'he' ? /[א-ת]/ : /[A-Z]/);
      expect(t.text, at(t)).toBe(t.text.trim());
      if (t.locale === 'en') expect(words, at(t)).not.toMatch(/[\u0590-\u05ff]/);
    }
  });

  it('every length limit holds', () => {
    expect(tooLong(texts)).toEqual([]);
    // The words of an English SMS stay in the GSM alphabet, so only a value can make it UCS-2.
    for (const t of texts) if (t.channel === 'sms' && t.locale === 'en') expect(smsSegments(t.text.replace(/\{\{\w+\}\}/g, '')).encoding, at(t)).toBe('GSM-7');
    // The limit is judged on the filled text: 200 letters fit two GSM segments, and a shekel amount beside them does not.
    const sms = (text: string): NoticeText => ({ template: 'a.b', channel: 'sms', part: 'body', locale: 'en', text });
    expect(tooLong([sms('a'.repeat(200))])).toEqual([]);
    expect(tooLong([sms(`${'a'.repeat(200)}{{amount}}`)])).toHaveLength(1);
    expect(tooLong([sms('€'.repeat(154))])).toHaveLength(1);
    expect(tooLong([{ ...sms('a'.repeat(51)), channel: 'push', part: 'title' }, { ...sms('a'.repeat(179)), channel: 'push' }])).toHaveLength(2);
  });

  it('the review mark is there', () => {
    expect(copy.review).toBe(REVIEW_MARK);
    expect(REVIEW_MARK).toMatch(/^DRAFT, unreviewed \(T-1849\)/);
  });

  it('no text holds a link, except the listed templates', () => {
    expect(unique(copied(sent).filter((s) => s.keys.some((k) => /url|link/i.test(k))).map((s) => s.template))).toEqual(LINKED);
    for (const t of texts) {
      expect(t.text, at(t)).not.toMatch(LINK);
      expect(placeholders(t.text).includes('inviteUrl'), at(t)).toBe(LINKED.includes(t.template));
      // Last, so nothing after it can be read as part of the address.
      if (LINKED.includes(t.template)) expect(t.text.endsWith(': {{inviteUrl}}'), at(t)).toBe(true);
    }
  });

  it('a security text says what to do if it was not the member', () => {
    const security = unique(copied(sent).filter((s) => s.category === 'security').map((s) => s.template));
    expect(security).toEqual(['auth.otp', 'card.perdiem.frozen', 'card.perdiem.unfrozen', 'security.account_recovered', 'security.new_device_sign_in', 'security.passkey_added', 'security.sign_in_method_added', 'security.sign_in_method_removed']);
    for (const t of texts) if (security.includes(t.template) && t.part === 'body') expect(t.text, at(t)).toMatch(t.locale === 'en' ? /\b(If this was not you, |Not you\? |Did not ask for it\? )\w/ : /(אם זה לא הייתם אתם, |לא ביקשתם\? )[א-ת]/);
  });

  it('a time a text states is the one the code keeps', () => {
    const body = (template: string) => texts.filter((t) => t.template === template && t.part === 'body').map((t) => t.text);
    for (const text of body('auth.otp')) expect(text.replace('{{code}}', '')).toMatch(new RegExp(`\\b${OTP_TTL_MS / 60_000}\\b`));
    for (const text of body('security.account_recovered')) expect(text).toMatch(new RegExp(`\\b${RECOVERY_HOLD_MS / 3_600_000}\\b`));
    // No other text states a number of its own.
    for (const t of texts) if (!['auth.otp', 'security.account_recovered'].includes(t.template)) expect(t.text, at(t)).not.toMatch(/\d/);
  });

  it('the house rules hold: the spelling of Zuz, no phone number, no vendor, no request to reply', () => {
    for (const t of texts) {
      expect((t.text.match(/zuz/gi) ?? []).filter((w) => t.locale === 'he' || w !== 'Zuz'), at(t)).toEqual([]);
      expect(t.text, at(t)).not.toMatch(/\+?\d[\d -]{4,}/);
      expect(t.text, at(t)).not.toMatch(/crowded|stripe|airalo|twilio|expo\b|partner|שותף|\breply\b|השיבו/i);
    }
  });
});
