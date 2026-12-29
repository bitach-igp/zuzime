// TST-NOT-001 (T-1849, T-1850, REQ-NOT-001): the words of every SMS, push notice and email, in English and Hebrew, held to the senders in the source.
// A sender with no copy, copy with no sender, a placeholder its sender does not always give, and a text over its channel's length fail here.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { OTP_TTL_MS, SesNotifyAdapter, smsSegments, type SesSendInput } from '@zuz/adapters';
import { money } from '@zuz/domain';
import { describe, expect, it } from 'vitest';
import { STAFF_MAIL_TEMPLATES } from '../config.ts';
import { RECOVERY_HOLD_MS } from '../auth/recovery.ts';
import { webLinks } from '../web-links.ts';
import { noticeAmount } from './amount.ts';
import { loadNoticeCopy, parseNoticeCopy, placeholders, REVIEW_MARK, templatesFor, textsOf, type NoticeCopy, type NoticeText } from './copy.ts';
import { ELSEWHERE, ROOT, sends, sendsOf, type Send } from './copy-scan.ts';

const copy = loadNoticeCopy();
const texts = textsOf(copy);
const { sent, unread } = sends();
const PARTS: Record<string, readonly string[]> = { sms: ['body'], push: ['title', 'body'], email: ['subject', 'html'] };
/** The sends whose words are in the file: all but the staff mails, which keep theirs in docs/setup/notify-aws.md. */
const copied = (all: readonly Send[]) => all.filter((s) => PARTS[s.channel] && !s.template.startsWith('zuz_staff.'));
/** What a reader sees of a text: an HTML body without its tags. */
const shown = (t: NoticeText): string => (t.part === 'html' ? t.text.replace(/<[^>]*>/g, ' ').trim() : t.text);
const at = (t: Pick<Send, 'template' | 'channel'>) => `${t.template} ${t.channel}`;
const unique = (all: string[]) => [...new Set(all)].sort();

/** What a sender names and the file lacks. */
const missing = (all: readonly Send[], file: NoticeCopy) => {
  const held = new Set(textsOf(file).map((t) => `${at(t)} ${t.locale} ${t.part}`));
  return unique(copied(all).flatMap((s) => (['en', 'he'] as const).flatMap((locale) => PARTS[s.channel]!.map((part) => `${at(s)} ${locale} ${part}`))).filter((k) => !held.has(k)));
};

/** The templates whose data holds a link. */
const LINKED = ['funder.invite', 'funder.link_invite', 'funder.link_signup', 'institution.invite', 'institution.invite_reminder', 'institution.staff_invite'];

/** The longest link the builder makes on the hosts it has by default: the token is 24 random bytes in base64url. */
const longestLink = () => {
  const { studentInvite, funderJoin, funderLink, staffInvite } = webLinks({ production: false });
  return [studentInvite, funderJoin, funderLink, staffInvite].map((link) => link('w'.repeat(32))).sort((a, b) => b.length - a.length)[0]!;
};
/** The longest value of each data key a text shows. A key that is not here has no length to check, so a text may not show it. */
const LONGEST: Record<string, (locale: 'en' | 'he') => string[]> = {
  // The largest amount a row can hold, in each currency: a shekel sign or an isolate makes the whole SMS UCS-2.
  amount: (locale) => (['USD', 'ILS'] as const).map((currency) => noticeAmount(money(2n ** 63n - 1n, currency), locale)),
  // `case_` and 12 characters of a hash (the concierge email bridge).
  caseId: () => ['case_wwwwwwwwwwww'],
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
const LIMITS = { title: 50, body: 178, subject: 70 };
/** Each text that is over its limit. An HTML body has none of its own: the whole map has one, which tools/notify-copy.mjs keeps. */
const tooLong = (all: readonly NoticeText[]): string[] =>
  all.flatMap((t) => {
    const { channel, part } = t;
    const over = part !== 'html' && filled(t).some((text) => (channel === 'sms' ? smsSegments(text).segments > 2 : [...text].length > LIMITS[part]));
    return over ? [`${at(t)} ${t.locale} ${t.part}`] : [];
  });

const LINK = /https?:|www\.|\b[\w-]+\.(com|org|net|io|me|app|link|example|co\.il)\b/i;

describe('TST-NOT-001 the words of the SMS, push notices and emails', () => {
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
    expect(Object.keys(ELSEWHERE)).toHaveLength(1);
    expect(source('apps/api/src/wallet/per-diem-notices.ts')).toContain("  template: 'wallet.perdiem.debit' | 'wallet.perdiem.credit';");
  });

  it('every template a sender names, on every channel it is sent on, has copy in both languages', () => {
    expect(missing(sent, copy)).toEqual([]);
  });

  it('the names a channel has are read from the file, and each template a sender names is among them', () => {
    const t = { en: 'a', he: 'b' };
    const mail = { subject: 's', html: 'h' };
    const file = parseNoticeCopy(JSON.stringify({ review: 'x', staffMails: ['a.staff'], templates: { 'a.text': { sms: t }, 'a.both': { push: { title: t, body: t }, email: { en: mail, he: mail } } } }));
    expect([templatesFor(file, 'sms'), templatesFor(file, 'push'), templatesFor(file, 'email')]).toEqual([['a.text'], ['a.both'], ['a.both']]);
    for (const s of copied(sent)) expect(templatesFor(copy, s.channel as NoticeText['channel']), at(s)).toContain(s.template);
  });

  it('a new sender without copy fails', () => {
    const planted = sendsOf('x.ts', "const NEW = 'a.new';\nnotify.send({ channel: 'email', to, template: NEW, locale, data: { id } }, key);\nclass S { run(to) { return this.d.notify.send({ channel: to.phone ? 'sms' : 'push', to, template: NEW, locale, data: { id }, category: 'money' }, key); } }");
    expect(planted.unread).toEqual([]);
    expect(missing(planted.sent, copy)).toEqual(['a.new email en html', 'a.new email en subject', 'a.new email he html', 'a.new email he subject', 'a.new push en body', 'a.new push en title', 'a.new push he body', 'a.new push he title', 'a.new sms en body', 'a.new sms he body']);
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
    const file = (value: unknown) => () => parseNoticeCopy(JSON.stringify({ review: 'x', staffMails: ['a.c'], templates: { 'a.b': value } }));
    const t = { en: 'a', he: 'b' };
    const mail = { subject: 's', html: 'h' };
    expect(file({ sms: t, push: { title: t, body: t }, email: { en: mail, he: mail } })).not.toThrow();
    for (const bad of [{}, { sms: { en: 'a' } }, { sms: { en: 'a', he: '' } }, { sms: { en: '', he: 'b' } }, { sms: { ...t, fr: 'c' } }, { sms: t, whatsapp: t }, { email: t }, { email: { en: mail } }, { email: { en: mail, he: { subject: 's' } } }, { email: { en: mail, he: { subject: 's', html: '' } } }, { email: { en: mail, he: { subject: '', html: 'h' } } }, { email: { en: mail, he: { ...mail, cc: 'x' } } }, { push: { title: t } }, { push: { title: t, body: t, subtitle: t } }]) expect(file(bad), JSON.stringify(bad)).toThrow();
    for (const staffMails of [undefined, 'a.c', [1], ['a.b']]) expect(() => parseNoticeCopy(JSON.stringify({ review: 'x', staffMails, templates: { 'a.b': { sms: t } } })), JSON.stringify(staffMails)).toThrow();
  });

  it('no text is empty and no Hebrew text is the English one', () => {
    for (const t of texts) {
      const words = shown(t).replace(/\{\{\w+\}\}/g, '');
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
    expect(tooLong([{ ...sms('a'.repeat(51)), channel: 'push', part: 'title' }, { ...sms('a'.repeat(179)), channel: 'push' }, { ...sms('a'.repeat(71)), channel: 'email', part: 'subject' }])).toHaveLength(3);
  });

  it('the review mark is there', () => {
    expect(copy.review).toBe(REVIEW_MARK);
    expect(REVIEW_MARK).toMatch(/^DRAFT, unreviewed \(T-1849\)/);
  });

  it('no text holds a link, except the listed templates', () => {
    expect(unique(copied(sent).filter((s) => s.keys.some((k) => /url|link/i.test(k))).map((s) => s.template))).toEqual(LINKED);
    for (const t of texts) {
      expect(t.text, at(t)).not.toMatch(LINK);
      expect(placeholders(t.text).includes('inviteUrl'), `${at(t)} ${t.part}`).toBe(LINKED.includes(t.template) && t.part !== 'subject');
      // Last, so nothing after it can be read as part of the address.
      if (LINKED.includes(t.template) && t.channel === 'sms') expect(t.text.endsWith(': {{inviteUrl}}'), at(t)).toBe(true);
    }
  });

  it('a security text says what to do if it was not the member', () => {
    const security = unique(copied(sent).filter((s) => s.category === 'security').map((s) => s.template));
    expect(security).toEqual(['auth.otp', 'card.perdiem.frozen', 'card.perdiem.unfrozen', 'security.account_recovered', 'security.new_device_sign_in', 'security.passkey_added', 'security.passkey_removed', 'security.sign_in_method_added', 'security.sign_in_method_removed']);
    for (const t of texts) if (security.includes(t.template) && t.part === 'body') expect(t.text, at(t)).toMatch(t.locale === 'en' ? /\b(If this was not you, |Not you\? |Did not ask for it\? )\w/ : /(אם זה לא הייתם אתם, |לא ביקשתם\? )[א-ת]/);
  });

  it('a time a text states is the one the code keeps', () => {
    const body = (template: string) => texts.filter((t) => t.template === template && t.part === 'body').map((t) => t.text);
    for (const text of body('auth.otp')) expect(text.replace('{{code}}', '')).toMatch(new RegExp(`\\b${OTP_TTL_MS / 60_000}\\b`));
    for (const text of body('security.account_recovered')) expect(text).toMatch(new RegExp(`\\b${RECOVERY_HOLD_MS / 3_600_000}\\b`));
    // No other text states a number of its own.
    for (const t of texts) if (!['auth.otp', 'security.account_recovered'].includes(t.template)) expect(t.text, at(t)).not.toMatch(/\d/);
    // Nor one in words.
    for (const t of texts) if (t.channel === 'email') expect(shown(t), at(t)).not.toMatch(/\b(minutes?|hours?|days?|weeks?|months?)\b|דקות|שעות|ימים|שבוע|חודש/i);
  });

  it('the house rules hold: the spelling of Zuz, no phone number, no vendor, no request to reply', () => {
    for (const t of texts) {
      expect((t.text.match(/zuz/gi) ?? []).filter((w) => t.locale === 'he' || w !== 'Zuz'), at(t)).toEqual([]);
      expect(t.text, at(t)).not.toMatch(/\+?\d[\d -]{4,}/);
      expect(t.text, at(t)).not.toMatch(/crowded|stripe|airalo|twilio|expo\b|partner|שותף|\breply\b|השיבו/i);
    }
  });
});

// T-1850: the emails. The SES adapter escapes each value in an HTML body and wraps the body in a document with the locale's `lang` and `dir`.
describe('TST-NOT-001 the emails', () => {
  const mails = texts.filter((t) => t.channel === 'email');
  const bodies = mails.filter((t) => t.part === 'html');
  const tags = (html: string): string[] => html.match(/<[^>]*>/g) ?? [];
  const LINK_TAG = '<a href="{{inviteUrl}}">';
  /** Every tag a body may have, as written: no other attribute, so no style, handler, image or address. */
  const ALLOWED = ['<div dir="rtl">', '</div>', '<p>', '<p dir="auto">', '</p>', '<br>', '<bdi>', '</bdi>', '<span dir="ltr">', '</span>', LINK_TAG, '</a>'];
  /** What people write: names, and the text of a case. Each sits alone in an element that keeps its direction to itself. */
  const NAMES = ['memberName', 'institutionName'];
  const NOTES = ['summary', 'text'];
  const MADE = ['caseId', 'kind', 'memberRef', 'phone', 'institutionId', 'amount', 'transferId'];

  it('the staff mails are named in the file and have no copy in it', () => {
    expect(copy.staffMails).toEqual([...STAFF_MAIL_TEMPLATES].sort());
    expect(unique(sent.filter((s) => s.template.startsWith('zuz_staff.')).map((s) => s.template))).toEqual(copy.staffMails);
    expect(Object.keys(copy.templates).filter((name) => name.startsWith('zuz_staff.'))).toEqual([]);
  });

  it('Hebrew mail is right to left', () => {
    expect(bodies.length).toBeGreaterThan(0);
    for (const t of bodies) {
      expect(t.text.startsWith('<div dir="rtl">') && t.text.endsWith('</div>'), `${at(t)} ${t.locale}`).toBe(t.locale === 'he');
      expect(t.text.split('dir="rtl"').length - 1, at(t)).toBe(t.locale === 'he' ? 1 : 0);
    }
  });

  it('an HTML body has no script, style tag, remote image or tracking link', () => {
    for (const t of bodies) {
      expect(unique(tags(t.text)).filter((tag) => !ALLOWED.includes(tag)), at(t)).toEqual([]);
      // The words between the tags hold no markup and no entity.
      for (const words of t.text.split(/<[^>]*>/)) expect(words, at(t)).not.toMatch(/[<>&]/);
      // Each element is closed, in order.
      const open: string[] = [];
      for (const tag of tags(t.text)) {
        const name = /\w+/.exec(tag)![0];
        if (tag.startsWith('</')) expect(open.pop(), `${at(t)} ${tag}`).toBe(name);
        else if (name !== 'br') open.push(name);
      }
      expect(open, at(t)).toEqual([]);
    }
  });

  it('every link placeholder sits in a quoted href', () => {
    for (const t of bodies) {
      expect(t.text.split('{{inviteUrl}}').length, `${at(t)} ${t.locale}`).toBe(LINKED.includes(t.template) ? 2 : 1);
      expect(t.text.split(LINK_TAG).length, `${at(t)} ${t.locale}`).toBe(LINKED.includes(t.template) ? 2 : 1);
      // And no other value sits inside a tag.
      for (const tag of tags(t.text)) if (tag !== LINK_TAG) expect(tag, at(t)).not.toContain('{{');
    }
  });

  it('a link a sender gives is one the link builder makes', () => {
    const files = unique(sent.filter((s) => s.keys.includes('inviteUrl')).map((s) => s.file));
    expect(files).toHaveLength(5);
    for (const f of files) {
      const source = readFileSync(join(ROOT, f), 'utf8');
      const given = [...source.matchAll(/\binviteUrl\b(.{0,60})/g)].map((m) => m[1]!);
      expect(given.length, f).toBeGreaterThan(0);
      for (const value of given) expect(value, f).toMatch(/^: this\.(d\.)?webLinks\.(studentInvite|funderJoin|funderLink|staffInvite)\(token\) \}/);
      expect(source, f).toContain("const token = randomBytes(24).toString('base64url');");
    }
    // So it is an https address, with nothing in it that an attribute would have to escape.
    const links = webLinks({ memberApp: 'https://app.example.com', console: 'https://console.example.com', production: true });
    for (const link of [links.studentInvite, links.funderJoin, links.funderLink, links.staffInvite]) expect(link(`"'<>& `)).toMatch(/^https:\/\/[a-z.]+\/[a-z-]+\?token=[\w%']+$/);
  });

  it('a subject shows no data but the case id the service makes', () => {
    for (const t of mails) if (t.part === 'subject') expect(placeholders(t.text), `${at(t)} ${t.locale}`).toEqual(t.template.startsWith('concierge.') ? ['caseId'] : []);
  });

  it('a value keeps its own direction', () => {
    for (const t of mails) for (const key of placeholders(t.text)) {
      const where = `${at(t)} ${t.locale} ${t.part} {{${key}}}`;
      const around = (before: string, after: string) => expect(t.text.replaceAll(`${before}{{${key}}}${after}`, ''), where).not.toContain(`{{${key}}}`);
      if (t.part === 'subject') around(t.locale === 'he' ? '\u2066' : '', t.locale === 'he' ? '\u2069' : '');
      else if (NAMES.includes(key)) around('<bdi>', '</bdi>');
      else if (NOTES.includes(key)) around('<p dir="auto">', '</p>');
      else if (key !== 'inviteUrl') {
        expect(MADE, where).toContain(key);
        around('<span dir="ltr">', '</span>');
      }
    }
  });

  it('a value is shown as text: the mail has the tags of its copy and no other', async () => {
    const hostile = `"'><img src=x onerror=a()><script>a()</script></p><a href="https://evil.example">&lt;b&gt;{{memberName}}`;
    const sentMails: SesSendInput[] = [];
    const templates = Object.fromEntries(Object.entries(copy.templates).flatMap(([name, { email }]) => (email ? [[name, email]] : [])));
    const ses = new SesNotifyAdapter({ client: { sendEmail: async (m) => ({ messageId: `m${sentMails.push(m)}` }) }, from: 'club@zuz.example', templates });
    for (const t of bodies) {
      const data = Object.fromEntries(placeholders(t.text).map((key) => [key, hostile]));
      await ses.send({ channel: 'email', to: 'noa@example.com', template: t.template, locale: t.locale, data, category: 'service' }, `${t.template}:${t.locale}`);
      const html = sentMails.at(-1)!.Content.Simple.Body.Html.Data;
      const escaped = hostile.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
      const body = /^<!doctype html><html lang="(en|he)" dir="(ltr|rtl)"><head><meta charset="utf-8"><\/head><body>(.*)<\/body><\/html>$/s.exec(html)!;
      expect(body.slice(1, 3), at(t)).toEqual(t.locale === 'he' ? ['he', 'rtl'] : ['en', 'ltr']);
      expect(tags(body[3]!), at(t)).toEqual(tags(t.text).map((tag) => tag.replace('{{inviteUrl}}', escaped)));
      expect(body[3]!.split(escaped).length - 1, at(t)).toBe(placeholders(t.text).length);
    }
    expect(sentMails).toHaveLength(bodies.length);
  });
});
