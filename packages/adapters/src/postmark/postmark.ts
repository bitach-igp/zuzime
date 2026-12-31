// Postmark adapter (T-0802): NotifyPort for the `email` channel via Postmark templates (alias per
// template per locale). Error 406 (inactive recipient) → INVALID_RECIPIENT; 300 → VALIDATION_FAILED.
import { IdempotencyStore, NotifyError, type Delivery, type Notification, type NotifyPort } from '@zuz/ports';
import { SEND_TIMEOUT_MS, withinLimit } from '../time-limit.ts';

export interface PostmarkOptions {
  serverToken: string;
  from: string;
  /** Our template name → Postmark template alias per locale. */
  templates: Record<string, Record<'en' | 'he', string>>;
  messageStream?: string;
  fetch?: typeof fetch;
  baseUrl?: string;
  /** How long one request may take, its answer read (T-1995). Default `SEND_TIMEOUT_MS`. */
  timeoutMs?: number;
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
/** Error codes that refuse the server token, the sender or the account's permission to send: the mail was not taken (T-2387). */
const NOT_TAKEN = new Set([10, 412, 413, 1480]);

export class PostmarkNotifyAdapter implements NotifyPort {
  private readonly fetchImpl: typeof fetch;
  private readonly base: string;
  private readonly timeoutMs: number;
  private readonly idem = new IdempotencyStore<Delivery>();
  private readonly known = new Map<string, Delivery>();

  private readonly opts: PostmarkOptions;
  constructor(opts: PostmarkOptions) {
    this.opts = opts;
    this.fetchImpl = opts.fetch ?? globalThis.fetch;
    this.base = opts.baseUrl ?? 'https://api.postmarkapp.com';
    this.timeoutMs = opts.timeoutMs ?? SEND_TIMEOUT_MS;
  }

  async send(n: Notification, idempotencyKey: string): Promise<Delivery> {
    if (n.channel !== 'email') throw new NotifyError('UNSUPPORTED_CHANNEL', `Postmark cannot send ${n.channel}`);
    if (!EMAIL.test(n.to)) throw new NotifyError('VALIDATION_FAILED', 'Recipient must be an email address');
    const alias = this.opts.templates[n.template]?.[n.locale];
    if (!alias) throw new NotifyError('VALIDATION_FAILED', `Unknown template ${n.template}`);
    return this.idem.run(idempotencyKey, () => withinLimit(this.timeoutMs, async (signal): Promise<Delivery> => {
      let res: Response;
      try {
        res = await this.fetchImpl(`${this.base}/email/withTemplate`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json', 'x-postmark-server-token': this.opts.serverToken },
          body: JSON.stringify({ From: this.opts.from, To: n.to, TemplateAlias: alias, TemplateModel: n.data, MessageStream: this.opts.messageStream ?? (n.category === 'marketing' ? 'broadcast' : 'outbound'), Tag: n.category, Metadata: { idempotencyKey } }),
          signal,
        });
      } catch {
        throw new NotifyError('PROVIDER_UNAVAILABLE', 'Postmark unreachable');
      }
      // A 429 took no mail (T-2097); after a server error it may have gone.
      if (res.status === 429 || res.status >= 500) throw new NotifyError('PROVIDER_UNAVAILABLE', `Postmark returned ${res.status}`, res.status === 429 ? { notTaken: true } : {});
      // A 401 or a 403 refuses who we are or what we may do, so the status alone says it: the body is not read (T-2387).
      if (res.status === 401 || res.status === 403) throw new NotifyError('PROVIDER_UNAVAILABLE', `Postmark returned ${res.status}`, { notTaken: true });
      const body = (await res.json()) as { MessageID?: string; ErrorCode?: number; Message?: string };
      if (res.status === 422 || (body.ErrorCode ?? 0) !== 0) {
        const code = body.ErrorCode ?? 0;
        const messageId = `pm_err_${idempotencyKey}`;
        if (code === 406) {
          const d: Delivery = { messageId, channel: 'email', status: 'failed', failureCode: 'INVALID_RECIPIENT' };
          this.known.set(messageId, d);
          return d;
        }
        if (code === 300 || code === 1101) throw new NotifyError('VALIDATION_FAILED', `Postmark rejected the message (code ${code})`);
        throw new NotifyError('PROVIDER_UNAVAILABLE', `Postmark error ${code}`, NOT_TAKEN.has(code) ? { notTaken: true } : {});
      }
      const d: Delivery = { messageId: body.MessageID ?? `pm_${idempotencyKey}`, channel: 'email', status: 'sent' };
      this.known.set(d.messageId, d);
      return d;
    }, () => {
      throw new NotifyError('PROVIDER_UNAVAILABLE', 'Postmark timeout');
    }));
  }

  async getDelivery(messageId: string): Promise<Delivery> {
    const k = this.known.get(messageId);
    if (!k) throw new NotifyError('UNKNOWN_MESSAGE', 'Unknown message id');
    if (k.status === 'failed') return k;
    return withinLimit(this.timeoutMs, async (signal): Promise<Delivery> => {
      let res: Response;
      try {
        res = await this.fetchImpl(`${this.base}/messages/outbound/${encodeURIComponent(messageId)}/details`, { headers: { accept: 'application/json', 'x-postmark-server-token': this.opts.serverToken }, signal });
      } catch {
        return k;
      }
      if (!res.ok) return k;
      const body = (await res.json()) as { Status?: string; MessageEvents?: { Type: string }[] };
      const bounced = body.MessageEvents?.some((e) => e.Type === 'Bounced');
      const d: Delivery = bounced ? { messageId, channel: 'email', status: 'failed', failureCode: 'INVALID_RECIPIENT' } : k;
      this.known.set(messageId, d);
      return d;
    }, () => k);
  }
}
