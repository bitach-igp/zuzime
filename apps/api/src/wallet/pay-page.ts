// The payment page on our own address (T-2083, REQ-WAL-002). A hosted load's `action.url` is `{issuer}/v1/pay/{token}` when the vendor's page has an
// embeddable form on a host from configuration (`LoadAction.embedUrl`); that page frames the vendor's. Card and bank details are typed in
// the vendor's frame and never reach this page.
//
// - The browser that opens it has no session, so the address carries a signed token: the load's id, an expiry and a MAC. Nothing else in the
//   request is read. The framed address is the vendor's answer for that load at the moment of the view, never one from the request, and it is never stored.
// - The page only reads. A payment is settled by the webhook and the sweep, as before; a message from the frame runs in the payer's browser and
//   can be forged, so all it does is show a line of text and, where PAYMENT_RETURN_ORIGIN is set (T-2096), move to our own fixed `/payment/done`.
// - The token is a bearer of one thing: seeing a load's amount and paying it. It works until the vendor's page ends, 24 hours where that page has no
//   expiry (T-2383); it is never logged by this API, and sent to nobody (`no-referrer`). What it opens is decided at each view.
// - One API process asks the vendor, in one clock minute, at most 10 times for one load, 20 times for one payer's loads together and 120 times in all.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { DomainError, format, isUuidShape, type Money } from '@zuz/domain';
import { isHttpsUrl } from '@zuz/ports';
import type { FeatureFlags } from '../billing/capabilities.ts';
import { route, type Handler, type HttpResponse } from '../http.ts';
import { ACH_FLAG } from './load-workflow.ts';

/** How long an address works where the vendor's page has no expiry. The app asks for the load again for a new one. */
export const TOKEN_TTL_MS = 24 * 60 * 60_000;
/** Pages one API process asks the vendor for in one clock minute; a token that does not verify uses none. */
export const PAGES_PER_MINUTE = 120;
/** Of those, the most for one load, so reloading one page does not use up the others' share. */
export const PAGES_PER_LOAD = 10;
/** Of those, the most for one payer's loads together. */
export const PAGES_PER_PAYER = 20;
const CONTEXT = 'wallet.pay_page';
const TOKEN = /^([0-9a-f-]{36})\.([0-9a-z]{1,11})\.([A-Za-z0-9_-]{43})$/;

/** What the page shows of a load that can be paid now. */
export interface Payable {
  /** The vendor's embeddable page, checked by the adapter against the configured hosts. */
  embedUrl: string;
  amount: Money;
}

/** The two pages of our web site a hosted payment ends on (T-2096). */
export interface PaymentReturn {
  done: string;
  notCompleted: string;
}
/** Constants of the configured origin: nothing of a load, a member or a request is in them. */
export const paymentReturn = (origin: string): PaymentReturn => ({ done: `${origin}/payment/done`, notCompleted: `${origin}/payment/not-completed` });

/** Makes and reads the page's addresses. `index` is the process's keyed hash (`PiiCipher.index`), separated by its context. */
export class PayPageLinks {
  private readonly base: string;
  private readonly index: (value: string, context: string) => Buffer;
  constructor(d: { issuer: string; index: (value: string, context: string) => Buffer }) {
    this.base = new URL('/v1/pay/', d.issuer).href;
    this.index = d.index;
  }

  private mac(id: string, exp: string): string {
    return this.index(`${id}.${exp}`, CONTEXT).toString('base64url');
  }

  /** The address for a load, working until `expiresAt`, the vendor page's end, or for TOKEN_TTL_MS where it has none; undefined where this API is not served on https. */
  urlFor(loadId: string, expiresAt: string | undefined, now: Date): string | undefined {
    if (!isHttpsUrl(this.base)) return undefined;
    const end = expiresAt === undefined ? now.getTime() + TOKEN_TTL_MS : Date.parse(expiresAt);
    const exp = Math.floor(end / 1000).toString(36);
    return `${this.base}${loadId}.${exp}.${this.mac(loadId, exp)}`;
  }

  /** The load id a token names, or undefined for one that was not made here or has ended. */
  read(token: string, now: Date): string | undefined {
    const [, id, exp, mac] = TOKEN.exec(token) ?? [];
    if (id === undefined || exp === undefined || mac === undefined || !isUuidShape(id)) return undefined;
    if (!timingSafeEqual(Buffer.from(mac), Buffer.from(this.mac(id, exp)))) return undefined;
    return parseInt(exp, 36) * 1000 > now.getTime() ? id : undefined;
  }
}

type Line = readonly [en: string, he: string];
const COPY = {
  title: ['Add money', 'הוספת כסף'],
  statement: [
    "Your bank statement may show our banking partner's name along with your organization's.",
    'בדף החשבון שלך בבנק עשוי להופיע שמו של השותף הבנקאי שלנו לצד שם הארגון שלך.',
  ],
  after: ['After you pay, go back to the app to check the payment.', 'אחרי התשלום, יש לחזור לאפליקציה כדי לבדוק את התשלום.'],
  done: ['Go back to the app: it shows the payment once it is confirmed.', 'אפשר לחזור לאפליקציה: התשלום יופיע בה אחרי שיאושר.'],
  closed: ['This payment page is not open. Go back to the app and check the payment there.', 'דף התשלום הזה אינו פתוח. יש לחזור לאפליקציה ולבדוק שם את התשלום.'],
  unavailable: ['The payment page cannot be shown right now. Try again in a few minutes.', 'אי אפשר להציג את דף התשלום כרגע. כדאי לנסות שוב בעוד כמה דקות.'],
} as const satisfies Record<string, Line>;

const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const lines = ([en, he]: Line): string => `<p lang="en">${en}</p><p lang="he" dir="rtl">${he}</p>`;

/** The styles need no value from outside; the nonce is new for each answer. */
const STYLE = 'body{margin:0 auto;max-width:640px;padding:16px;font:16px/1.5 system-ui,sans-serif;color:#1b1b1b;background:#fff}h1{font-size:20px;margin:0}p{margin:8px 0}.amount{font-size:28px;font-weight:600}iframe{width:100%;height:760px;border:0}';

function html(status: number, body: string, frame?: { origin: string; moves: boolean }): HttpResponse<string> {
  const nonce = randomBytes(16).toString('base64');
  const script = frame ? `<script nonce="${nonce}">${frame.moves ? LISTENER_MOVING : LISTENER}</script>` : '';
  return {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': `default-src 'none'; script-src ${frame ? `'nonce-${nonce}'` : "'none'"}; style-src 'nonce-${nonce}'; frame-src ${frame?.origin ?? "'none'"}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      'x-frame-options': 'DENY',
      'referrer-policy': 'no-referrer',
      'x-robots-tag': 'noindex',
    },
    body: `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${COPY.title[0]}</title><style nonce="${nonce}">${STYLE}</style></head><body><main><h1>${COPY.title[0]} · <span lang="he" dir="rtl">${COPY.title[1]}</span></h1>${body}</main>${script}</body></html>`,
  };
}

/**
 * The listener: a message counts only from the frame's own window and the vendor's exact origin, and only shows the `done` line; with a return
 * address on the page (T-2096) it then moves there, once. That address is read from our own markup, never from the message. The vendor
 * documents the message's name; where the name sits in the data is assumed (the data itself, or its `type`), and any other shape is ignored.
 * The script is a constant: the origin is read from the frame's `data-origin`, and with none there no message counts.
 */
const listener = (act: string): string =>
  "var f=document.getElementById('pay'),d=document.getElementById('done'),o=f.getAttribute('data-origin');window.addEventListener('message',function(e){if(!o||e.origin!==o||e.source!==f.contentWindow)return;var m=e.data;if((m&&typeof m==='object'?m.type:m)==='CrowdedPaymentSuccess')" + act + ';});';
const LISTENER = listener('d.hidden=false');
const LISTENER_MOVING = listener("d.hidden&&(d.hidden=false,location.replace(d.getAttribute('data-return')))");

function payPage(p: Payable, returnTo: string | undefined): HttpResponse<string> {
  const origin = new URL(p.embedUrl).origin;
  // The frame's permissions are the ones the vendor documents: it cannot move this page to another address.
  const frame = `<iframe id="pay" title="${COPY.title[0]}" data-origin="${esc(origin)}" src="${esc(p.embedUrl)}" sandbox="allow-popups allow-popups-to-escape-sandbox allow-scripts allow-forms allow-same-origin" allow="payment" referrerpolicy="no-referrer"></iframe>`;
  return html(200, `<p class="amount" dir="ltr">${esc(format(p.amount, 'en-US'))}</p>${lines(COPY.statement)}<div id="done"${returnTo === undefined ? '' : ` data-return="${esc(returnTo)}"`} hidden>${lines(COPY.done)}</div>${frame}${lines(COPY.after)}`, { origin, moves: returnTo !== undefined });
}

export function payPageHandlers(d: { links: PayPageLinks; flags: FeatureFlags; loads: { payerOf(loadId: string): Promise<string | undefined>; payable(loadId: string, now: Date): Promise<Payable | undefined> }; /** `PaymentReturn.done`, from configuration (T-2096). Unset, the page stays where it is. */ returnTo?: string }): Record<string, Handler> {
  // One minute's views, by load and by payer. Either is noted only when a view is spent, so there are never more than PAGES_PER_MINUTE of each.
  let bucket = { minute: -1, used: 0, byLoad: new Map<string, number>(), byPayer: new Map<string, number>() };
  const full = (id: string) => (bucket.byLoad.get(id) ?? 0) >= PAGES_PER_LOAD || bucket.used >= PAGES_PER_MINUTE;
  const busy = () => html(429, lines(COPY.unavailable));
  const closed = () => html(404, lines(COPY.closed));
  return {
    // Public: the token is the permission. Every answer is a page, since a person reads it.
    viewPaymentPage: route(async (req) => {
      const id = d.links.read(req.params['token'] ?? '', req.now);
      if (id === undefined || !(await d.flags.isOn(ACH_FLAG))) return closed();
      const minute = Math.floor(req.now.getTime() / 60_000);
      if (bucket.minute !== minute) bucket = { minute, used: 0, byLoad: new Map(), byPayer: new Map() };
      if (full(id)) return busy();
      const payer = await d.loads.payerOf(id);
      if (payer === undefined) return closed();
      // Checked again, in one step with the spend: other views run while the record is read.
      const ofPayer = bucket.byPayer.get(payer) ?? 0;
      if (full(id) || ofPayer >= PAGES_PER_PAYER) return busy();
      bucket.used += 1;
      bucket.byLoad.set(id, (bucket.byLoad.get(id) ?? 0) + 1);
      bucket.byPayer.set(payer, ofPayer + 1);
      try {
        const payable = await d.loads.payable(id, req.now);
        return payable ? payPage(payable, d.returnTo) : closed();
      } catch (e) {
        if (!(e instanceof DomainError)) throw e;
        return e.code === 'PROVIDER_UNAVAILABLE' ? html(503, lines(COPY.unavailable)) : closed();
      }
    }),
  };
}
