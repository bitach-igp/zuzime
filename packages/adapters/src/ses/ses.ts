// Amazon SES adapter (T-1150): NotifyPort for the `email` channel through SESv2 `SendEmail`.
// SES has no idempotency key, no message GET and no template rendering we use, so this adapter
// renders the template (`{{var}}`), dedupes by key and remembers what it sent, as the Twilio adapter
// does. `getDelivery` reads the delivery status store first when one is given (T-1427, events arrive
// through T-1426), then what `send` returned in this process; a store read that fails is
// PROVIDER_UNAVAILABLE, never a fallback. `send` never writes the store. Bound by T-1152. Error handling keys off the SDK error `name` only: a
// vendor message can carry the recipient, so it is never copied into ours. The key dedupe is
// per process and per instance, in memory only: a send SES accepted whose response was lost maps to
// PROVIDER_UNAVAILABLE and the key is dropped, so a retry, a second ECS task or a restart can send a
// duplicate email (SES v2 SendEmail has no idempotency key).
import { NotifyError, type Delivery, type Notification, type NotifyPort } from '@zuz/ports';
import type { SesClientLike, SesSendInput } from './client.ts';

export interface SesTemplate {
  /** Plain text; `{{var}}` placeholders; CR and LF are stripped after rendering. */
  subject: string;
  /**
   * An HTML fragment, wrapped in a full document with the locale's lang and dir. Variables are
   * HTML-escaped, which is not enough for a URL: a variable placed in an `href` or `src` must be a
   * validated URL, since the adapter does no scheme check.
   */
  html: string;
  text?: string;
}
/** Our template name to one template per locale. */
export type SesTemplates = Record<string, Record<'en' | 'he', SesTemplate>>;

/** What `getDelivery` reads: structural, so the adapter imports no store (T-1154 D9). The store maps the vendor message id itself (D2). */
export interface SesDeliveryStatusRead {
  latest(messageId: string): Promise<Delivery | undefined>;
}

export interface SesOptions {
  client: SesClientLike;
  /** Verified sender, e.g. `Zuz <club@example.org>`. */
  from: string;
  /** Optional: without it the send carries none and no event destination is attached (T-1154 needs it). */
  configurationSet?: string;
  templates: SesTemplates;
  /** T-1427: the delivery status store (T-1154 D9). `getDelivery` asks it first, then falls back to what `send` returned in this process. Without it, only the latter. */
  deliveryStatus?: SesDeliveryStatusRead;
}

/**
 * SES wants a non-ASCII display name as RFC 2047 encoded words (`=?UTF-8?B?...?=`), not raw UTF-8 (T-1170). An ASCII sender is
 * returned as it is. Each word holds at most 45 bytes (60 base64 characters, 72 with the frame, under the 75 limit), cut on a
 * code point so a character is never split. The address part is not touched; config has already refused separators in it.
 */
export function encodeFromAddress(from: string): string {
  const m = /^([^<]*?)\s*<([^<>]+)>$/.exec(from);
  if (!m || !/[^\x20-\x7e]/.test(m[1]!)) return from;
  const words: string[] = [];
  let chunk = '';
  for (const ch of m[1]!) {
    if (chunk && Buffer.byteLength(chunk + ch, 'utf8') > 45) {
      words.push(chunk);
      chunk = '';
    }
    chunk += ch;
  }
  if (chunk) words.push(chunk);
  return `${words.map((w) => `=?UTF-8?B?${Buffer.from(w, 'utf8').toString('base64')}?=`).join(' ')} <${m[2]}>`;
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const HTML_ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = (s: string): string => s.replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]!);

/** Own properties only: `{{constructor}}` must not render a function. A missing value renders empty. */
function render(template: string, data: Record<string, string>, escape: (s: string) => string): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_m, k: string) => (Object.hasOwn(data, k) ? escape(data[k]!) : ''));
}
const plain = (s: string): string => s;

/** SES errors that mean the message itself is wrong; every other failure is the provider's or ours to fix. */
const REJECTED_MESSAGE = new Set(['BadRequestException', 'MessageRejected']);
/**
 * Errors after which the mail was not taken. SES refuses the request for now (T-2097), or for who we are or what we may do: the
 * signature, the key, the token or the permission (T-2387). `CredentialsProviderError` is the SDK's own, met before a request is
 * made. After any other failure the mail may have gone.
 */
const NOT_TAKEN = new Set([
  'TooManyRequestsException', 'LimitExceededException', 'SendingPausedException', 'AccountSuspendedException', 'MailFromDomainNotVerifiedException',
  'AccessDeniedException', 'UnrecognizedClientException', 'InvalidClientTokenId', 'InvalidSignatureException', 'SignatureDoesNotMatch',
  'IncompleteSignature', 'MissingAuthenticationTokenException', 'ExpiredTokenException', 'ExpiredToken', 'CredentialsProviderError',
]);

const UTF8 = 'UTF-8';
const content = (Data: string) => ({ Data, Charset: UTF8 });

export class SesNotifyAdapter implements NotifyPort {
  private readonly opts: SesOptions;
  private readonly attempts = new Map<string, Promise<Delivery>>();
  private readonly known = new Map<string, Delivery>();

  constructor(opts: SesOptions) {
    this.opts = opts;
  }

  async send(n: Notification, idempotencyKey: string): Promise<Delivery> {
    if (n.channel !== 'email') throw new NotifyError('UNSUPPORTED_CHANNEL', `SES cannot send ${n.channel}`);
    if (!EMAIL.test(n.to)) throw new NotifyError('VALIDATION_FAILED', 'Recipient must be an email address');
    const perLocale = Object.hasOwn(this.opts.templates, n.template) ? this.opts.templates[n.template] : undefined;
    const tpl = perLocale && Object.hasOwn(perLocale, n.locale) ? perLocale[n.locale] : undefined;
    if (!tpl) throw new NotifyError('VALIDATION_FAILED', `Unknown template ${n.template}`);
    const prior = this.attempts.get(idempotencyKey);
    if (prior) return prior;
    // Kept for good on success (a replay returns it, concurrent or later); dropped on failure so a retry sends.
    const attempt = this.deliver(n, tpl);
    this.attempts.set(idempotencyKey, attempt);
    attempt.catch(() => this.attempts.delete(idempotencyKey));
    return attempt;
  }

  async getDelivery(messageId: string): Promise<Delivery> {
    const store = this.opts.deliveryStatus;
    if (store) {
      let row: Delivery | undefined;
      try {
        row = await store.latest(messageId);
      } catch {
        // The store's error text is never copied: it can carry the id or the driver's detail. A failed read is not read as "nothing recorded".
        throw new NotifyError('PROVIDER_UNAVAILABLE', 'SES delivery status is unavailable');
      }
      if (row && row.channel === 'email') return row;
    }
    const d = this.known.get(messageId);
    if (!d) throw new NotifyError('UNKNOWN_MESSAGE', 'Unknown message id');
    return d;
  }

  private async deliver(n: Notification, tpl: SesTemplate): Promise<Delivery> {
    const html = `<!doctype html><html lang="${n.locale}" dir="${n.locale === 'he' ? 'rtl' : 'ltr'}"><head><meta charset="utf-8"></head><body>${render(tpl.html, n.data, escapeHtml)}</body></html>`;
    const input: SesSendInput = {
      FromEmailAddress: encodeFromAddress(this.opts.from),
      Destination: { ToAddresses: [n.to] },
      Content: {
        Simple: {
          Subject: content(render(tpl.subject, n.data, plain).replace(/[\r\n]/g, '')),
          Body: { Html: content(html), ...(tpl.text === undefined ? {} : { Text: content(render(tpl.text, n.data, plain)) }) },
        },
      },
      EmailTags: [{ Name: 'category', Value: n.category }],
      ...(this.opts.configurationSet ? { ConfigurationSetName: this.opts.configurationSet } : {}),
    };
    let messageId: string;
    try {
      ({ messageId } = await this.opts.client.sendEmail(input));
    } catch (e) {
      const name = e instanceof Error && /^\w{1,64}$/.test(e.name) ? e.name : 'unknown';
      if (REJECTED_MESSAGE.has(name)) throw new NotifyError('VALIDATION_FAILED', `SES rejected the message (${name})`);
      throw new NotifyError('PROVIDER_UNAVAILABLE', `SES send failed (${name})`, NOT_TAKEN.has(name) ? { notTaken: true } : {});
    }
    const d: Delivery = { messageId, channel: 'email', status: 'sent' };
    this.known.set(messageId, d);
    return d;
  }
}
