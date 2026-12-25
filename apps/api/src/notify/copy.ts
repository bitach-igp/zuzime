// The words of every SMS, push notice and email, in English and Hebrew (T-1849, T-1850, REQ-NOT-001): `config/notify-copy.json`, typed and loaded for tests,
// tools and the boot check. The file is a draft for review. A process takes its words from its own bindings; at boot it reads this file only for the
// template names a bound provider's map must hold (T-2174, `templatesFor`).
//
// `{{key}}` is a data key of the sender, the syntax the SMS and push adapters fill in (EUM, Twilio, Expo). They fill it with the value as it is,
// and with nothing when the key is not passed. The shapes are the ones the bindings take, one channel at a time: EUM_SMS_TEMPLATES and
// TWILIO_TEMPLATES are `{ template: { en, he } }`, the `sms` part, and EXPO_TEMPLATES is `{ template: { title: { en, he }, body: { en, he } } }`,
// the `push` part. SES_TEMPLATES is `{ template: { en: { subject, html }, he: { subject, html } } }`, the `email` part. A binding holds one channel, so
// the channel names of this file, `review` and `staffMails` are in none of them. `tools/notify-copy.mjs` prints the map of a binding.
//
// An email's `html` is a fragment. The SES adapter puts it in a document and escapes each value for HTML, so a value may stand in text or as the
// whole of a quoted `href`, and nowhere else; an `href` takes only `inviteUrl`, which the service builds. `<bdi>`, `dir="auto"` and `dir="ltr"` keep a
// name, a member's own words and an id in their own direction. `staffMails` names the `zuz_staff.*` mails, whose words are in
// docs/setup/notify-aws.md ("Zuz staff mails").
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { NoticeLanguage } from '@zuz/ports';

/** The state of the words. It covers both languages and goes when they are approved. */
export const REVIEW_MARK = 'DRAFT, unreviewed (T-1849): joins the open Hebrew copy review.';

type InBoth = Record<NoticeLanguage, string>;

export interface MailCopy {
  subject: string;
  html: string;
}

export interface TemplateCopy {
  email?: Record<NoticeLanguage, MailCopy>;
  sms?: InBoth;
  push?: { title: InBoth; body: InBoth };
}

export interface NoticeCopy {
  review: string;
  staffMails: string[];
  templates: Record<string, TemplateCopy>;
}

/** One text of the file; an SMS is a body alone, an email a subject and an HTML body. */
export interface NoticeText {
  template: string;
  channel: 'sms' | 'push' | 'email';
  part: 'title' | 'body' | 'subject' | 'html';
  locale: NoticeLanguage;
  text: string;
}

const isPlain = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** `v` as an object with these keys and no other, or a throw that names the place. */
function only(v: unknown, keys: readonly string[], where: string): Record<string, unknown> {
  if (!isPlain(v)) throw new Error(`${where} is not an object`);
  const stray = Object.keys(v).find((k) => !keys.includes(k));
  if (stray !== undefined) throw new Error(`${where} has an unknown key: ${stray}`);
  return v;
}

function inBoth(v: unknown, where: string): InBoth {
  const { en, he } = only(v, ['en', 'he'], where);
  if (typeof en !== 'string' || en === '' || typeof he !== 'string' || he === '') throw new Error(`${where} needs a text in en and in he`);
  return { en, he };
}

function mailInBoth(v: unknown, where: string): Record<NoticeLanguage, MailCopy> {
  const both = only(v, ['en', 'he'], where);
  const mail = (locale: NoticeLanguage): MailCopy => {
    const { subject, html } = only(both[locale], ['subject', 'html'], `${where} ${locale}`);
    if (typeof subject !== 'string' || subject === '' || typeof html !== 'string' || html === '') throw new Error(`${where} ${locale} needs a subject and an html`);
    return { subject, html };
  };
  return { en: mail('en'), he: mail('he') };
}

/** The file's content, checked for shape: every text in both languages, and no key a reader would not see. */
export function parseNoticeCopy(json: string): NoticeCopy {
  const file = only(JSON.parse(json), ['review', 'staffMails', 'templates'], 'the copy file');
  if (typeof file['review'] !== 'string') throw new Error('the copy file has no review state');
  const staffMails = file['staffMails'];
  if (!Array.isArray(staffMails) || !staffMails.every((n) => typeof n === 'string')) throw new Error('staffMails is not a list of template names');
  if (!isPlain(file['templates'])) throw new Error('templates is not an object');
  const templates: Record<string, TemplateCopy> = {};
  for (const [name, value] of Object.entries(file['templates'])) {
    if (staffMails.includes(name)) throw new Error(`${name} is a staff mail, whose words are in docs/setup/notify-aws.md`);
    const { email, sms, push } = only(value, ['email', 'sms', 'push'], name);
    if (email === undefined && sms === undefined && push === undefined) throw new Error(`${name} has no channel`);
    const parts = push === undefined ? undefined : only(push, ['title', 'body'], `${name} push`);
    templates[name] = {
      ...(email === undefined ? {} : { email: mailInBoth(email, `${name} email`) }),
      ...(sms === undefined ? {} : { sms: inBoth(sms, `${name} sms`) }),
      ...(parts ? { push: { title: inBoth(parts['title'], `${name} push title`), body: inBoth(parts['body'], `${name} push body`) } } : {}),
    };
  }
  return { review: file['review'], staffMails, templates };
}

export const loadNoticeCopy = (): NoticeCopy => parseNoticeCopy(readFileSync(fileURLToPath(new URL('../../../../config/notify-copy.json', import.meta.url)), 'utf8'));

/** The templates the file has words for on one channel: what a process bound to a real provider of that channel can be asked to send. */
export const templatesFor = (copy: NoticeCopy, channel: NoticeText['channel']): string[] => Object.entries(copy.templates).flatMap(([name, parts]) => (parts[channel] ? [name] : []));

/** Every text of the file, one by one. */
export function textsOf(copy: NoticeCopy): NoticeText[] {
  return Object.entries(copy.templates).flatMap(([template, { email, sms, push }]) => {
    const both = (channel: NoticeText['channel'], part: NoticeText['part'], t: InBoth): NoticeText[] => (['en', 'he'] as const).map((locale) => ({ template, channel, part, locale, text: t[locale] }));
    const mail = (part: 'subject' | 'html') => (email ? both('email', part, { en: email.en[part], he: email.he[part] }) : []);
    return [...mail('subject'), ...mail('html'), ...(push ? [...both('push', 'title', push.title), ...both('push', 'body', push.body)] : []), ...(sms ? both('sms', 'body', sms) : [])];
  });
}

/** The data keys a text shows. */
export const placeholders = (text: string): string[] => [...text.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]!);
