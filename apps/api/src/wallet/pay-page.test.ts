// TST-WAL-002 (T-2083): the payment page on our own address, apart from the app: its token, its headers, its text and the script that listens to
// the frame. The whole path through the app is in load-crowded.test.ts.
import { createHash } from 'node:crypto';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { DomainError, money } from '@zuz/domain';
import { StaticFlags } from '../billing/capabilities.ts';
import type { HttpRequest } from '../http.ts';
import { payPageHandlers, PayPageLinks, paymentReturn, PAGES_PER_LOAD, PAGES_PER_MINUTE, PAGES_PER_PAYER, type Payable } from './pay-page.ts';

const T = new Date('2026-12-28T09:00:00Z');
const ID = '01890000-0000-7000-8000-000000000001';
const EMBED = 'https://collect.vendor.example/collection/c1/embedded?collectintentuuid=i1&x="><script>alert(1)</script>&options=e30%3D';
const index = (value: string, context: string) => createHash('sha256').update(`${context}|${value}`).digest();

const links = (issuer = 'https://api.zuz.example') => new PayPageLinks({ issuer, index });
const on = new StaticFlags(undefined, { 'funding.ach': true });
const HOUR = 60 * 60_000;
const idOf = (n: number) => `01890000-0000-7000-8000-${String(n).padStart(12, '0')}`;
function page(payable: (id: string) => Promise<Payable | undefined> = async () => ({ embedUrl: EMBED, amount: money(12_345n, 'USD') }), flags = on, returnTo?: string, payerOf: (id: string) => Promise<string | undefined> = async (id) => id) {
  const l = links();
  const asked: string[] = [];
  const read: string[] = [];
  const handler = payPageHandlers({ links: l, flags, ...(returnTo === undefined ? {} : { returnTo }), loads: { payerOf: async (id) => (read.push(id), payerOf(id)), payable: async (id) => (asked.push(id), payable(id)) } })['viewPaymentPage']!;
  const open = (token: string, now = T) => handler({ params: { token }, now, traceId: 't', headers: {} } as unknown as HttpRequest);
  const token = l.urlFor(ID, undefined, T)!.split('/').at(-1)!;
  const tokenOf = (n: number) => l.urlFor(idOf(n), undefined, T)!.split('/').at(-1)!;
  return { open, token, tokenOf, asked, read };
}

describe('the address', () => {
  it('lives as long as the vendor page, sooner than an hour or later than a day, and 24 hours where the page has no expiry', () => {
    const l = links();
    const token = (expiresAt?: string) => l.urlFor(ID, expiresAt, T)!.split('/').at(-1)!;
    const at = (ms: number) => new Date(T.getTime() + ms);
    for (const [expiresAt, life] of [[at(60_000).toISOString(), 60_000], [at(72 * HOUR).toISOString(), 72 * HOUR], [undefined, 24 * HOUR]] as const) {
      expect(l.read(token(expiresAt), at(life - 1000))).toBe(ID);
      expect(l.read(token(expiresAt), at(life))).toBeUndefined();
    }
  });

  it('with its expiry changed is refused', () => {
    const l = links();
    const [id, exp, mac] = l.urlFor(ID, undefined, T)!.split('/').at(-1)!.split('.') as [string, string, string];
    expect(l.read(`${id}.${exp}.${mac}`, T)).toBe(ID);
    for (const other of [1, -1, 86_400]) expect(l.read(`${id}.${(parseInt(exp, 36) + other).toString(36)}.${mac}`, T)).toBeUndefined();
  });

  it('is offered only on https', () => {
    expect(links('http://localhost:3000').urlFor(ID, undefined, T)).toBeUndefined();
  });
});

describe('the page', () => {
  it('frames only the load\'s vendor origin, lets nobody frame it, and keeps its address to itself', async () => {
    const { open, token } = page();
    const r = await open(token);
    const csp = r.headers!['content-security-policy']!;
    const nonce = /'nonce-([^']+)'/.exec(csp)![1]!;
    expect(csp).toBe(`default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; frame-src https://collect.vendor.example; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`);
    expect(r.headers).toMatchObject({ 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer', 'x-robots-tag': 'noindex' });
    const html = r.body as string;
    expect(html.match(/<script/g)).toHaveLength(1);
    expect(html).toContain(`<script nonce="${nonce}">`);
    expect(html).toContain('sandbox="allow-popups allow-popups-to-escape-sandbox allow-scripts allow-forms allow-same-origin"');
    expect(html).toContain('allow="payment"');
    expect(html).toContain('$123.45');
    expect((await open(token)).headers!['content-security-policy']).not.toBe(csp);
  });

  it('says in English and Hebrew what the bank statement may show', async () => {
    const { open, token } = page();
    const html = (await open(token)).body as string;
    expect(html).toContain("Your bank statement may show our banking partner's name along with your organization's.");
    expect(html).toMatch(/<p lang="he" dir="rtl">[^<]*בדף החשבון[^<]*השותף הבנקאי[^<]*<\/p>/);
  });

  it('a load with nothing to pay, a refusal, an outage and a bad token each answer a page with no frame', async () => {
    const answer = async (f: () => Promise<Payable | undefined>) => {
      const p = page(f);
      return p.open(p.token);
    };
    const fail = (code: 'PROVIDER_UNAVAILABLE' | 'IDEMPOTENCY_CONFLICT' | 'VALIDATION_FAILED') => async (): Promise<Payable> => {
      throw new DomainError(code, 'secret detail');
    };
    for (const [f, status] of [[async () => undefined, 404], [fail('IDEMPOTENCY_CONFLICT'), 404], [fail('VALIDATION_FAILED'), 404], [fail('PROVIDER_UNAVAILABLE'), 503]] as const) {
      const r = await answer(f);
      expect(r.status).toBe(status);
      expect(r.headers!['content-type']).toBe('text/html; charset=utf-8');
      expect(r.headers!['content-security-policy']).toContain("frame-src 'none'");
      expect(r.body as string).not.toMatch(/<iframe|secret detail/);
      expect(r.body as string).toMatch(/lang="he"/);
    }
    const p = page();
    expect((await p.open('x')).status).toBe(404);
    expect(p.asked).toEqual([]);
    const off = page(undefined, new StaticFlags(undefined, {}));
    expect((await off.open(off.token)).status).toBe(404);
    expect(off.asked).toEqual([]);
  });

  it('asks the vendor a bounded number of times a minute, and a bad token uses none of them', async () => {
    const p = page();
    for (let i = 0; i < PAGES_PER_MINUTE + 5; i++) await p.open('bad');
    for (let i = 0; i < PAGES_PER_MINUTE; i++) expect((await p.open(p.tokenOf(i))).status).toBe(200);
    expect((await p.open(p.tokenOf(PAGES_PER_MINUTE))).status).toBe(429);
    expect(p.asked).toHaveLength(PAGES_PER_MINUTE);
    expect((await p.open(p.token, new Date(T.getTime() + 60_000))).status).toBe(200);
  });

  it('one load reloaded without end is stopped at its own limit, and another load still opens', async () => {
    const p = page();
    const statuses: number[] = [];
    for (let i = 0; i < PAGES_PER_MINUTE * 2; i++) statuses.push((await p.open(p.tokenOf(1))).status);
    expect(statuses.filter((x) => x === 200)).toHaveLength(PAGES_PER_LOAD);
    expect(statuses.lastIndexOf(200)).toBe(PAGES_PER_LOAD - 1);
    expect(p.asked).toHaveLength(PAGES_PER_LOAD);
    expect((await p.open(p.tokenOf(2))).status).toBe(200);
    expect((await p.open(p.tokenOf(1), new Date(T.getTime() + 60_000))).status).toBe(200);
  });
});

describe('one payer\'s share of the page views (T-2383, TST-WAL-002)', () => {
  const NEXT = new Date(T.getTime() + 60_000);
  /** Loads 1 to 3 are one payer's; every other load has a payer of its own. */
  const threeLoads = () => page(undefined, on, undefined, async (id) => ([idOf(1), idOf(2), idOf(3)].includes(id) ? 'payer-a' : id));

  it('stops the 21st view in a minute over three loads with no vendor read, while another payer\'s load opens, and starts again the next minute', async () => {
    expect(PAGES_PER_PAYER).toBe(20);
    const p = threeLoads();
    for (let i = 0; i < PAGES_PER_PAYER; i++) expect((await p.open(p.tokenOf(1 + (i % 3)))).status).toBe(200);
    // Load 3 has had 6 views, under its own limit.
    expect((await p.open(p.tokenOf(3))).status).toBe(429);
    expect(p.asked).toHaveLength(PAGES_PER_PAYER);
    expect((await p.open(p.tokenOf(4))).status).toBe(200);
    expect((await p.open(p.tokenOf(3), NEXT)).status).toBe(200);
  });

  it('a view refused for the payer uses nothing of the process\'s share', async () => {
    const p = threeLoads();
    for (let i = 0; i < PAGES_PER_PAYER; i++) await p.open(p.tokenOf(1 + (i % 3)));
    for (let i = 0; i < PAGES_PER_MINUTE; i++) expect((await p.open(p.tokenOf(3))).status).toBe(429);
    for (let i = 0; i < PAGES_PER_MINUTE - PAGES_PER_PAYER; i++) expect((await p.open(p.tokenOf(100 + i))).status).toBe(200);
    expect((await p.open(p.tokenOf(999))).status).toBe(429);
  });

  it('the payer is read for the token\'s own load, and not for a view that the load or the process limit refuses or a token that does not verify', async () => {
    const p = page();
    await p.open('bad');
    expect(p.read).toEqual([]);
    for (let i = 0; i < PAGES_PER_LOAD + 3; i++) await p.open(p.tokenOf(1));
    expect(p.read).toEqual(Array<string>(PAGES_PER_LOAD).fill(idOf(1)));
    for (let i = 0; i < PAGES_PER_MINUTE - PAGES_PER_LOAD; i++) await p.open(p.tokenOf(100 + i));
    expect((await p.open(p.tokenOf(999))).status).toBe(429);
    expect(p.read).toHaveLength(PAGES_PER_MINUTE);
  });

  it('a load that our records hold no payer for is closed, with no vendor read', async () => {
    const p = page(undefined, on, undefined, async () => undefined);
    expect((await p.open(p.token)).status).toBe(404);
    expect(p.asked).toEqual([]);
  });

  it('views made at the same time stay within each of the three limits', async () => {
    const opened = async (p: ReturnType<typeof page>, n: number, load: (i: number) => number) =>
      (await Promise.all(Array.from({ length: n }, (_, i) => p.open(p.tokenOf(load(i)))))).filter((r) => r.status === 200).length;
    expect(await opened(threeLoads(), 30, (i) => 1 + (i % 3))).toBe(PAGES_PER_PAYER);
    expect(await opened(page(), PAGES_PER_LOAD + 5, () => 1)).toBe(PAGES_PER_LOAD);
    expect(await opened(page(), PAGES_PER_MINUTE + 5, (i) => i)).toBe(PAGES_PER_MINUTE);
  });
});

describe('a message from the frame', () => {
  /** Runs the page's own script over a stand-in document and returns how to send it a message. */
  const listening = async (dataOrigin?: string | null) => {
    const { open, token } = page();
    const html = (await open(token)).body as string;
    const script = /<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(html)![1]!;
    const attribute = dataOrigin === undefined ? /<iframe[^>]* data-origin="([^"]*)"/.exec(html)![1]! : dataOrigin;
    const frame = { contentWindow: {}, getAttribute: (name: string) => (name === 'data-origin' ? attribute : null) };
    const done = { hidden: true };
    let listener: ((e: unknown) => void) | undefined;
    vm.runInNewContext(script, {
      document: { getElementById: (id: string) => (id === 'pay' ? frame : id === 'done' ? done : null) },
      window: { addEventListener: (type: string, f: (e: unknown) => void) => type === 'message' && (listener = f) },
    });
    return { script, frame, done, send: (e: object) => listener!(e) };
  };
  const origin = 'https://collect.vendor.example';
  const success = { type: 'CrowdedPaymentSuccess' };

  it('from the vendor\'s frame and origin only, shows where to look next and nothing else', async () => {
    const { frame, done, send } = await listening();
    send({ origin: 'https://evil.example', source: frame.contentWindow, data: success });
    send({ origin: `${origin}.evil.example`, source: frame.contentWindow, data: success });
    send({ origin: 'null', source: frame.contentWindow, data: success });
    send({ origin, source: {}, data: success });
    send({ origin, source: frame.contentWindow, data: { type: 'CrowdedPaymentFailure' } });
    send({ origin, source: frame.contentWindow, data: null });
    expect(done.hidden).toBe(true);
    send({ origin, source: frame.contentWindow, data: success });
    expect(done.hidden).toBe(false);
  });

  it('with no origin on the frame, no message counts; the script holds nothing of the load', async () => {
    for (const none of ['', null]) {
      const { frame, done, send, script } = await listening(none);
      for (const from of ['', null, 'null', undefined, origin]) send({ origin: from, source: frame.contentWindow, data: success });
      expect(done.hidden).toBe(true);
      expect(script).not.toContain('vendor.example');
    }
  });

  it('the text it shows does not say that the money arrived', async () => {
    const { open, token } = page();
    const html = (await open(token)).body as string;
    const done = /<div id="done" hidden>([\s\S]*?)<\/div>/.exec(html)![1]!;
    expect(done).toContain('Go back to the app');
    expect(done).not.toMatch(/received|succeeded|complete/i);
    expect(html).not.toMatch(/fetch\(|XMLHttpRequest|postMessage/);
  });
});

// T-2096: with a return address from configuration, the message the listener already accepts also moves this page there. The frame cannot: our pages refuse to be framed.
describe('the page moves to our own return page (T-2096, TST-WAL-002)', () => {
  const origin = 'https://collect.vendor.example';
  const DONE = 'https://app.example/payment/done';
  const success = { type: 'CrowdedPaymentSuccess' };
  const render = async (returnTo?: string) => {
    const p = page(undefined, on, returnTo);
    const r = await p.open(p.token);
    return { html: r.body as string, csp: r.headers!['content-security-policy']! };
  };
  const scriptOf = (html: string) => /<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(html)![1]!;
  const unesc = (v: string) => v.replace(/&#(\d+);/g, (_, n: string) => String.fromCharCode(Number(n)));
  /** Runs the page's own script; `moved` is every address it went to, with whether the `done` line showed by then. */
  const run = (html: string) => {
    const attrs = (id: string) => (name: string) => {
      const tag = new RegExp(`<[a-z]+ id="${id}"[^>]*>`).exec(html)![0];
      const v = new RegExp(` ${name}="([^"]*)"`).exec(tag)?.[1];
      return v === undefined ? null : unesc(v);
    };
    const frame = { contentWindow: {}, getAttribute: attrs('pay') };
    const done = { hidden: true, getAttribute: attrs('done') };
    const moved: { to: string; shown: boolean }[] = [];
    const location = { replace: (to: string) => void moved.push({ to, shown: !done.hidden }) };
    let listener: ((e: unknown) => void) | undefined;
    vm.runInNewContext(scriptOf(html), {
      document: { getElementById: (id: string) => (id === 'pay' ? frame : id === 'done' ? done : null) },
      location,
      window: { location, addEventListener: (type: string, f: (e: unknown) => void) => type === 'message' && (listener = f) },
    });
    return { frame, done, moved, send: (e: object) => listener!(e) };
  };

  it('both addresses are constants of the configured origin', () => {
    expect(paymentReturn('https://app.example')).toEqual({ done: DONE, notCompleted: 'https://app.example/payment/not-completed' });
  });

  it('the accepted message shows the line and then replaces the location once, with our address', async () => {
    const { frame, done, moved, send } = run((await render(DONE)).html);
    expect(moved).toEqual([]);
    send({ origin, source: frame.contentWindow, data: success });
    send({ origin, source: frame.contentWindow, data: 'CrowdedPaymentSuccess' });
    expect(done.hidden).toBe(false);
    expect(moved).toEqual([{ to: DONE, shown: true }]);
  });

  it('a message from elsewhere, of another shape or of a failure moves nothing, and an address in a message is never read', async () => {
    const { frame, done, moved, send } = run((await render(DONE)).html);
    const evil = 'https://evil.example/payment/done';
    send({ origin: 'https://evil.example', source: frame.contentWindow, data: success });
    send({ origin: `${origin}.evil.example`, source: frame.contentWindow, data: success });
    send({ origin, source: {}, data: success });
    for (const data of [null, undefined, 1, [], {}, 'CrowdedPaymentFailure', { type: 'CrowdedPaymentFailure', url: evil }, { url: evil }, evil, { type: evil }, { data: success }]) send({ origin, source: frame.contentWindow, data });
    expect(moved).toEqual([]);
    expect(done.hidden).toBe(true);
    send({ origin, source: frame.contentWindow, data: { ...success, url: evil, successUrl: evil, returnTo: evil, 'data-return': evil } });
    expect(moved).toEqual([{ to: DONE, shown: true }]);
  });

  it('the address is one escaped attribute, and the script holds none', async () => {
    const { html } = await render(`${DONE}?a="><script>alert(1)</script>&b='`);
    expect(html.match(/<script/g)).toHaveLength(1);
    expect(html).toContain('data-return="https://app.example/payment/done?a=&#34;&#62;&#60;script&#62;alert(1)&#60;/script&#62;&#38;b=&#39;"');
    expect(scriptOf(html)).not.toContain('app.example');
    expect(scriptOf((await render(DONE)).html)).toBe(scriptOf(html));
  });

  it('unset, the script and the markup are as before; set, the policy and the frame are unchanged', async () => {
    const plain = await render();
    const set = await render(DONE);
    const nonce = (v: string) => v.replace(/nonce(-|=")[^'"]+/g, 'nonce');
    expect(scriptOf(plain.html)).toBe("var f=document.getElementById('pay'),d=document.getElementById('done'),o=f.getAttribute('data-origin');window.addEventListener('message',function(e){if(!o||e.origin!==o||e.source!==f.contentWindow)return;var m=e.data;if((m&&typeof m==='object'?m.type:m)==='CrowdedPaymentSuccess')d.hidden=false;});");
    expect(plain.html).toContain('<div id="done" hidden><p');
    expect(plain.html).not.toMatch(/data-return|location/);
    expect(nonce(set.csp)).toBe(nonce(plain.csp));
    expect(nonce(set.html).replace(` data-return="${DONE}"`, '').replace(scriptOf(set.html), '')).toBe(nonce(plain.html).replace(scriptOf(plain.html), ''));
    const { frame, done, send, moved } = run(plain.html);
    send({ origin, source: frame.contentWindow, data: success });
    expect([done.hidden, moved]).toEqual([false, []]);
  });
});
