// Expo push adapter (T-0802): NotifyPort for the `push` channel over the Expo Push API.
// Templates are rendered here (title/body per locale); DeviceNotRegistered maps to
// INVALID_RECIPIENT so the caller drops the token. Receipts back `getDelivery`.
import { IdempotencyStore, NotifyError, type Delivery, type Notification, type NotifyPort } from '@zuz/ports';
import { SEND_TIMEOUT_MS, withinLimit } from '../time-limit.ts';

export interface PushTemplate {
  title: Record<'en' | 'he', string>;
  body: Record<'en' | 'he', string>;
}

export interface ExpoPushOptions {
  accessToken?: string;
  templates: Record<string, PushTemplate>;
  fetch?: typeof fetch;
  baseUrl?: string;
  /** How long one request may take, its answer read (T-1995). Default `SEND_TIMEOUT_MS`. */
  timeoutMs?: number;
}

export const EXPO_TOKEN = /^Expo(nent)?PushToken\[[\w-]+\]$/;

/**
 * T-1663: the shape of an Expo ticket id. Expo's docs show ticket ids as UUIDs. `getDelivery` asks Expo about an id it does not hold
 * only when the id has this shape; any other id is `UNKNOWN_MESSAGE` with no call. The check keeps the NotifyChannelRouter (which asks
 * sms, email, then push in turn) from calling Expo for Twilio, SES, simulator and `*_err_*` ids. EUM SMS and Postmark ids are UUID-shaped
 * too, so one of those costs one Expo lookup that answers no receipt (`UNKNOWN_MESSAGE`, so the router moves on). It is a heuristic: if
 * Expo's id format changes, a real ticket id would be refused as unknown (the sturdier fix is to persist ticket ids).
 */
export const EXPO_TICKET_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type ExpoReceipt = { status: 'ok' | 'error'; details?: { error?: string } };

export function render(template: string, locale: 'en' | 'he', data: Record<string, string>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_m, k: string) => data[k] ?? '');
}

const expoTimeout = (): never => {
  throw new NotifyError('PROVIDER_UNAVAILABLE', 'Expo push timeout');
};

export class ExpoPushNotifyAdapter implements NotifyPort {
  private readonly fetchImpl: typeof fetch;
  private readonly base: string;
  private readonly timeoutMs: number;
  private readonly idem = new IdempotencyStore<Delivery>();
  private readonly receipts = new Map<string, Delivery>();

  private readonly opts: ExpoPushOptions;
  constructor(opts: ExpoPushOptions) {
    this.opts = opts;
    this.fetchImpl = opts.fetch ?? globalThis.fetch;
    this.base = opts.baseUrl ?? 'https://exp.host/--/api/v2/push';
    this.timeoutMs = opts.timeoutMs ?? SEND_TIMEOUT_MS;
  }

  async send(n: Notification, idempotencyKey: string): Promise<Delivery> {
    if (n.channel !== 'push') throw new NotifyError('UNSUPPORTED_CHANNEL', `Expo push cannot send ${n.channel}`);
    if (!EXPO_TOKEN.test(n.to)) throw new NotifyError('VALIDATION_FAILED', 'Recipient must be an Expo push token');
    const t = this.opts.templates[n.template];
    if (!t) throw new NotifyError('VALIDATION_FAILED', `Unknown template ${n.template}`);
    return this.idem.run(idempotencyKey, () => withinLimit(this.timeoutMs, async (signal): Promise<Delivery> => {
      let res: Response;
      try {
        res = await this.fetchImpl(`${this.base}/send`, {
          method: 'POST',
          headers: this.headers(),
          body: JSON.stringify([{ to: n.to, title: render(t.title[n.locale], n.locale, n.data), body: render(t.body[n.locale], n.locale, n.data), priority: n.category === 'security' || n.category === 'emergency' ? 'high' : 'default', channelId: n.category, data: { template: n.template } }]),
          signal,
        });
      } catch {
        throw new NotifyError('PROVIDER_UNAVAILABLE', 'Expo push unreachable');
      }
      if (res.status === 429 || res.status >= 500) throw new NotifyError('PROVIDER_UNAVAILABLE', `Expo push returned ${res.status}`);
      const body = (await res.json()) as { data?: { status: 'ok' | 'error'; id?: string; message?: string; details?: { error?: string } }[]; errors?: { code: string }[] };
      const ticket = body.data?.[0];
      if (!ticket) throw new NotifyError('PROVIDER_UNAVAILABLE', 'Expo push returned no ticket');
      const messageId = ticket.id ?? `expo_err_${idempotencyKey}`;
      const d: Delivery =
        ticket.status === 'ok'
          ? { messageId, channel: 'push', status: 'queued' }
          : { messageId, channel: 'push', status: 'failed', failureCode: ticket.details?.error === 'DeviceNotRegistered' ? 'INVALID_RECIPIENT' : ticket.details?.error === 'MessageRateExceeded' ? 'RATE_LIMITED' : 'PROVIDER_UNAVAILABLE' };
      this.receipts.set(messageId, d);
      return d;
    }, expoTimeout));
  }

  async getDelivery(messageId: string): Promise<Delivery> {
    const known = this.receipts.get(messageId);
    if (!known) return this.readUnheld(messageId);
    if (known.status !== 'queued') return known;
    return withinLimit(this.timeoutMs, async (signal): Promise<Delivery> => {
      let res: Response;
      try {
        res = await this.fetchReceipts(messageId, signal);
      } catch {
        return known;
      }
      if (!res.ok) return known;
      const body = (await res.json()) as { data?: Record<string, ExpoReceipt> };
      const r = body.data?.[messageId];
      if (!r) return known;
      const d = fromReceipt(messageId, r);
      this.receipts.set(messageId, d);
      return d;
    }, () => known);
  }

  /**
   * T-1663: an id this instance does not hold (a restart, or another worker sent it). A UUID-shaped id is asked of Expo; the answer is
   * cached only when final. No receipt in a good answer is `UNKNOWN_MESSAGE` (not ready yet, or not an Expo ticket: an EUM or Postmark id
   * reaches here through the router), never cached and never `queued`, so the caller reads again next run and the router moves on. A
   * non-2xx, an unreadable body or a transport failure is `PROVIDER_UNAVAILABLE` (Expo is failing; retryable). No status is made up.
   */
  private async readUnheld(messageId: string): Promise<Delivery> {
    if (!EXPO_TICKET_ID.test(messageId)) throw new NotifyError('UNKNOWN_MESSAGE', 'Unknown message id');
    return withinLimit(this.timeoutMs, async (signal): Promise<Delivery> => {
      let res: Response;
      try {
        res = await this.fetchReceipts(messageId, signal);
      } catch {
        throw new NotifyError('PROVIDER_UNAVAILABLE', 'Expo push unreachable');
      }
      if (!res.ok) throw new NotifyError('PROVIDER_UNAVAILABLE', `Expo push returned ${res.status}`);
      let body: { data?: Record<string, ExpoReceipt> };
      try {
        body = (await res.json()) as typeof body;
      } catch {
        throw new NotifyError('PROVIDER_UNAVAILABLE', 'Expo push returned an unreadable receipt answer');
      }
      const r = body.data?.[messageId];
      if (!r) throw new NotifyError('UNKNOWN_MESSAGE', 'Expo push holds no receipt for this message id');
      const d = fromReceipt(messageId, r);
      this.receipts.set(messageId, d);
      return d;
    }, expoTimeout);
  }

  /** T-1670: the headers of every Expo request (send and getReceipts). The access token goes only here, and only when configured. */
  private headers(): Record<string, string> {
    return { 'content-type': 'application/json', accept: 'application/json', ...(this.opts.accessToken ? { authorization: `Bearer ${this.opts.accessToken}` } : {}) };
  }

  private fetchReceipts(messageId: string, signal: AbortSignal): Promise<Response> {
    return this.fetchImpl(`${this.base}/getReceipts`, { method: 'POST', headers: this.headers(), body: JSON.stringify({ ids: [messageId] }), signal });
  }
}

/** A receipt's final answer: ok is sent; DeviceNotRegistered is INVALID_RECIPIENT; any other error is PROVIDER_UNAVAILABLE. */
function fromReceipt(messageId: string, r: ExpoReceipt): Delivery {
  return r.status === 'ok' ? { messageId, channel: 'push', status: 'sent' } : { messageId, channel: 'push', status: 'failed', failureCode: r.details?.error === 'DeviceNotRegistered' ? 'INVALID_RECIPIENT' : 'PROVIDER_UNAVAILABLE' };
}
