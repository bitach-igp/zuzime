// The words of every SMS and push notice, in English and Hebrew (T-1849, REQ-NOT-001): `config/notify-copy.json`, typed and loaded for tests and
// tools. The file is a draft for review, and nothing in the running service reads it: a process takes its templates from its own bindings.
//
// `{{key}}` is a data key of the sender, the syntax the SMS and push adapters fill in (EUM, Twilio, Expo). They fill it with the value as it is,
// and with nothing when the key is not passed. The shapes are the ones the bindings take, one channel at a time: EUM_SMS_TEMPLATES and
// TWILIO_TEMPLATES are `{ template: { en, he } }`, the `sms` part, and EXPO_TEMPLATES is `{ template: { title: { en, he }, body: { en, he } } }`,
// the `push` part. A binding holds one channel, so the channel names of this file and `review` are in none of them.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { NoticeLanguage } from '@zuz/ports';

/** The state of the words. It covers both languages and goes when they are approved. */
export const REVIEW_MARK = 'DRAFT, unreviewed (T-1849): joins the open Hebrew copy review.';

type InBoth = Record<NoticeLanguage, string>;

export interface TemplateCopy {
  sms?: InBoth;
  push?: { title: InBoth; body: InBoth };
}

export interface NoticeCopy {
  review: string;
  templates: Record<string, TemplateCopy>;
}

/** One text of the file; an SMS is a body alone. */
export interface NoticeText {
  template: string;
  channel: 'sms' | 'push';
  part: 'title' | 'body';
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

/** The file's content, checked for shape: every text in both languages, and no key a reader would not see. */
export function parseNoticeCopy(json: string): NoticeCopy {
  const file = only(JSON.parse(json), ['review', 'templates'], 'the copy file');
  if (typeof file['review'] !== 'string') throw new Error('the copy file has no review state');
  if (!isPlain(file['templates'])) throw new Error('templates is not an object');
  const templates: Record<string, TemplateCopy> = {};
  for (const [name, value] of Object.entries(file['templates'])) {
    const { sms, push } = only(value, ['sms', 'push'], name);
    if (sms === undefined && push === undefined) throw new Error(`${name} has no channel`);
    const parts = push === undefined ? undefined : only(push, ['title', 'body'], `${name} push`);
    templates[name] = {
      ...(sms === undefined ? {} : { sms: inBoth(sms, `${name} sms`) }),
      ...(parts ? { push: { title: inBoth(parts['title'], `${name} push title`), body: inBoth(parts['body'], `${name} push body`) } } : {}),
    };
  }
  return { review: file['review'], templates };
}

export const loadNoticeCopy = (): NoticeCopy => parseNoticeCopy(readFileSync(fileURLToPath(new URL('../../../../config/notify-copy.json', import.meta.url)), 'utf8'));

/** Every text of the file, one by one. */
export function textsOf(copy: NoticeCopy): NoticeText[] {
  return Object.entries(copy.templates).flatMap(([template, { sms, push }]) => {
    const both = (channel: NoticeText['channel'], part: NoticeText['part'], t: InBoth): NoticeText[] => (['en', 'he'] as const).map((locale) => ({ template, channel, part, locale, text: t[locale] }));
    return [...(push ? [...both('push', 'title', push.title), ...both('push', 'body', push.body)] : []), ...(sms ? both('sms', 'body', sms) : [])];
  });
}

/** The data keys a text shows. */
export const placeholders = (text: string): string[] => [...text.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]!);
