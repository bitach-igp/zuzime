// TST-INS-031 (T-2080): the join page's script, run in node:vm against a stub page made from the page's own markup, so a marker that the
// script and the page do not share fails here. The answers are the API's (`apps/api/src/institutions/join`).
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { toE164 } from '../../mobile/src/phone.ts';
import JoinPage from '../app/welcome/page.tsx';
import { JOIN_COPY, JOIN_NOTICE_VERSION } from './join-copy.ts';

const script = readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../public/welcome.js'), 'utf8');
const API = 'https://api.example.test/v1';
const TOKEN = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ'; // 43 characters
const SESSION = 'page-session-1';
const DETAILS = { firstName: 'Dana', lastName: 'Exampleson', email: 'dana@example.com', dateOfBirth: '2005-03-04', category: 'seminary_student' };
const en = JOIN_COPY.en;

let markup = '';
beforeAll(() => {
  vi.stubEnv('WEB_ENV', 'local');
  vi.stubEnv('LEGAL_API_URL', API);
  // The header of app/layout.tsx has the two language links.
  markup = `<nav><a href="?lang=en" hrefLang="en">English</a><a href="?lang=he" hrefLang="he">Hebrew</a></nav>${renderToStaticMarkup(createElement(JoinPage))}`;
});
afterAll(() => vi.unstubAllEnvs());

type Event = { preventDefault: () => void };
/** The little of an element that the script uses. Setting markup is refused. */
class El {
  readonly attrs = new Map<string, string>();
  readonly children: (El | string)[] = [];
  readonly on = new Map<string, (e: Event) => void>();
  value = '';
  checked = false;
  disabled = false;
  readonly tag: string;
  readonly page: { focused?: El };
  constructor(tag: string, page: { focused?: El }) {
    this.tag = tag;
    this.page = page;
  }
  getAttribute = (k: string) => this.attrs.get(k) ?? null;
  setAttribute = (k: string, v: string) => void this.attrs.set(k, v);
  removeAttribute = (k: string) => void this.attrs.delete(k);
  addEventListener = (name: string, fn: (e: Event) => void) => void this.on.set(name, fn);
  focus = () => void (this.page.focused = this);
  get hidden() {
    return this.attrs.has('hidden');
  }
  set hidden(v: boolean) {
    if (v) this.attrs.set('hidden', '');
    else this.attrs.delete('hidden');
  }
  get textContent(): string {
    return this.children.map((c) => (typeof c === 'string' ? c : c.textContent)).join('');
  }
  set textContent(v: string) {
    this.children.splice(0, Infinity, v);
  }
  set innerHTML(_: string) {
    throw new Error('markup');
  }
  all(): El[] {
    return this.children.flatMap((c) => (typeof c === 'string' ? [] : [c, ...c.all()]));
  }
  /** Lists of descendant selectors, each part a tag, attributes or both. */
  querySelectorAll = (list: string): El[] => {
    const fits = (el: El, part: string) => {
      const tag = /^[a-z0-9]+/.exec(part)?.[0];
      return (!tag || el.tag === tag) && [...part.matchAll(/\[([a-z-]+)(?:="([^"]*)")?\]/g)].every(([, k, v]) => el.attrs.has(k!) && (v === undefined || el.attrs.get(k!) === v));
    };
    const find = (from: El, parts: string[]): El[] => (parts.length === 0 ? [from] : from.all().filter((el) => fits(el, parts[0]!)).flatMap((el) => find(el, parts.slice(1))));
    const hit = new Set(list.split(', ').flatMap((s) => find(this, s.split(' '))));
    return this.all().filter((el) => hit.has(el));
  };
}
function parse(html: string, page: { focused?: El }): El {
  const root = new El('body', page);
  const stack = [root];
  const plain = (s: string) => s.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  for (const [, close, tag, attrs, text] of html.matchAll(/<(\/?)([a-z0-9]+)((?:\s[^<>]*?)?)\/?>|([^<]+)/gi)) {
    const top = stack.at(-1)!;
    if (text !== undefined) top.children.push(plain(text));
    else if (close) stack.pop();
    else {
      const el = new El(tag!, page);
      for (const [, k, v] of attrs!.matchAll(/([a-z-]+)(?:="([^"]*)")?/gi)) el.attrs.set(k!.toLowerCase(), plain(v ?? ''));
      el.value = el.attrs.get('value') ?? '';
      top.children.push(el);
      if (!['input', 'img', 'br', 'link'].includes(tag!)) stack.push(el);
    }
  }
  return root;
}

type Answer = { status: number; body?: unknown } | 'offline' | Promise<{ status: number; body?: unknown }>;
type Init = { method: string; headers: Record<string, string>; body: string; credentials: string; referrerPolicy: string; redirect: string };
const OPEN = { status: 200, body: { institutionName: 'Example Seminary', expiresAt: '2027-01-04T09:00:00.000Z' } };
const SENT = (otpId = 'otp-1') => ({ status: 201, body: { otpId, expiresAt: '2026-12-28T09:10:00.000Z', attemptsAllowed: 5 } });
const VERIFIED = { status: 200, body: { verified: true, attemptsLeft: 5, session: SESSION } };
const WRONG = (attemptsLeft: number) => ({ status: 200, body: { verified: false, attemptsLeft } });
const problem = (status: number, code: string, extra: object = {}) => ({ status, body: { type: 'about:blank', title: code, status, code, ...extra } });
const DEAD = problem(404, 'NOT_FOUND');
const RATE = problem(429, 'RATE_LIMITED');

const settle = async () => {
  for (let i = 0; i < 3; i += 1) await new Promise((r) => setTimeout(r, 0));
};

async function visit(answers: Answer[], o: { hash?: string; lang?: string; browser?: string } = {}) {
  const page: { focused?: El } = {};
  const body = parse(markup, page);
  const html = new El('html', page);
  if (o.lang) html.setAttribute('data-lang', o.lang);
  const calls: { url: string; init: Init }[] = [];
  const timers = new Set<() => void>();
  const onWindow = new Map<string, () => void>();
  const location = { pathname: '/welcome', search: o.lang ? `?lang=${o.lang}` : '', hash: o.hash ?? `#${TOKEN}`, reload: vi.fn() };
  const replaced: string[] = [];
  const forbidden = vi.fn();
  const trap = (name: string) => new Proxy({}, { get: () => forbidden(name), set: () => (forbidden(name), true) });
  const document = {
    documentElement: html,
    getElementById: (id: string) => body.all().find((el) => el.attrs.get('id') === id) ?? null,
    querySelectorAll: body.querySelectorAll,
    get cookie() {
      return forbidden('cookie read') as unknown as string;
    },
    set cookie(_: string) {
      forbidden('cookie');
    },
  };
  const fetch = async (url: string, init: Init & { signal: AbortSignal }) => {
    calls.push({ url, init });
    const next = answers.shift();
    if (!next) throw new Error(`no answer planned for ${url}`);
    const a = await Promise.race([Promise.resolve(next), new Promise<'offline'>((r) => init.signal.addEventListener('abort', () => r('offline')))]);
    if (a === 'offline') throw new TypeError('Failed to fetch');
    return { status: a.status, ok: a.status < 300, json: async () => (a.body === undefined ? Promise.reject(new SyntaxError('empty')) : a.body) };
  };
  runInNewContext(script, {
    window: { location, addEventListener: (name: string, fn: () => void) => onWindow.set(name, fn) },
    document,
    navigator: { language: o.browser ?? 'en-US' },
    history: { replaceState: (_s: unknown, _t: string, url: string) => (replaced.push(url), (location.hash = '')) },
    fetch,
    AbortController,
    setTimeout: (fn: () => void) => (timers.add(fn), fn),
    clearTimeout: (fn: () => void) => timers.delete(fn),
    console: trap('console'),
    localStorage: trap('localStorage'),
    sessionStorage: trap('sessionStorage'),
    indexedDB: trap('indexedDB'),
  });
  await settle();

  const lang = () => html.attrs.get('data-lang') as 'en' | 'he';
  const one = (selector: string, l = lang()) => {
    const [el, ...rest] = body.querySelectorAll(`[data-l="${l}"] ${selector}`);
    expect([Boolean(el), rest.length], selector).toEqual([true, 0]);
    return el!;
  };
  const step = (l = lang()) => {
    const shown = body.querySelectorAll(`[data-l="${l}"] [data-join]`).filter((b) => !b.hidden);
    return shown.map((b) => b.attrs.get('data-join')).join();
  };
  const fire = (el: El, name: string) => {
    const preventDefault = vi.fn();
    if (!(el.tag === 'button' && el.disabled)) el.on.get(name)?.({ preventDefault });
    return preventDefault;
  };
  /** What the browser does on a tap of the shown step's button, or on Enter. */
  const submit = () => fire(one(`[data-join="${step()}"] form`), 'submit');
  const act = async (name: string) => (fire(one(`[data-join-act="${name}"]`), 'click'), settle());
  const type = (name: string, value: string) => {
    if (name === 'category') body.querySelectorAll(`[data-l="${lang()}"] input[type="radio"]`).forEach((r) => (r.checked = r.value === value));
    else one(`[data-join-field="${name}"]`).value = value;
  };
  const read = (name: string, l = lang()) => (name === 'category' ? (body.querySelectorAll(`[data-l="${l}"] input[type="radio"]`).find((r) => r.checked)?.value ?? '') : one(`[data-join-field="${name}"]`, l).value);
  const send = async (values: Record<string, string> = {}) => {
    for (const [k, v] of Object.entries(values)) type(k, v);
    const prevented = submit();
    await settle();
    return prevented;
  };
  return {
    page, body, html, calls, timers, onWindow, location, replaced, forbidden, lang, one, step, submit, act, type, read, send,
    status: (l = lang()) => one('[data-join-status]', l).textContent,
    error: (name: string) => one(`[data-join-error="${name}"]`).textContent,
    typed: (l = lang()) => Object.fromEntries(Object.keys(DETAILS).map((k) => [k, read(k, l)])),
    gone: () => body.querySelectorAll(`[data-l="${lang()}"] [data-join-gone]`).filter((p) => !p.hidden).map((p) => p.textContent),
    language: async (l: string) => {
      const prevented = fire(body.querySelectorAll(`nav a[hreflang="${l}"]`)[0]!, 'click');
      await settle();
      return prevented;
    },
    bodies: () => calls.map((c) => JSON.parse(c.init.body) as Record<string, unknown>),
  };
}
type Page = Awaited<ReturnType<typeof visit>>;

const toCode = async (p: Page) => (await p.send({ phone: '050-123-4567' }), expect(p.step()).toBe('code'));
const toDetails = async (p: Page) => (await toCode(p), await p.send({ code: '123456' }), expect(p.step()).toBe('details'));
const toPartner = async (p: Page) => (await toDetails(p), await p.send(DETAILS), expect(p.step()).toBe('partner'));
const atPartner = async (...then: Answer[]) => {
  const p = await visit([OPEN, SENT(), VERIFIED, ...then]);
  await toPartner(p);
  return p;
};
const EMPTY = Object.fromEntries(Object.keys(DETAILS).map((k) => [k, '']));
const RECEIVED = { status: 200, body: { status: 'received' } };

describe('welcome.js: the flow (TST-INS-031)', () => {
  it('opens the link, confirms the phone, takes the details, shows the partner step and submits', async () => {
    const p = await visit([OPEN, SENT(), VERIFIED, RECEIVED]);
    expect(p.step()).toBe('phone');
    expect(p.one('[data-join-noscript]').hidden).toBe(true);
    expect(p.one('[data-join-institution]').textContent).toBe('Example Seminary');
    expect(await p.send({ phone: '050-123-4567' })).toHaveBeenCalled(); // the browser's own submit never runs
    expect(p.one('[data-join-phone]').textContent).toBe('+972501234567');
    expect(p.page.focused?.textContent).toBe(en.codeTitle);
    await p.send({ code: '123456' });
    await p.send({ ...DETAILS, firstName: ' \u200fDana ' });
    expect(p.step()).toBe('partner');
    expect(p.calls).toHaveLength(3); // the details go nowhere before the partner step's button
    await p.send();
    expect(p.step()).toBe('done');
    expect(p.calls.map((c) => c.url)).toEqual(['/join/open', '/join/code', '/join/code/verify', '/join/submit'].map((u) => API + u));
    expect(p.bodies()).toEqual([
      { token: TOKEN },
      { token: TOKEN, phone: '+972501234567', locale: 'en' },
      { token: TOKEN, otpId: 'otp-1', code: '123456' },
      { token: TOKEN, session: SESSION, ...DETAILS, noticeVersion: JOIN_NOTICE_VERSION },
    ]);
    expect(p.typed()).toEqual(EMPTY);
    expect(p.read('phone')).toBe('');
  });

  it('sends simple requests only: a text/plain POST with no other header, no credentials, no referrer and no redirect', async () => {
    const p = await atPartner(RECEIVED);
    await p.send();
    expect(p.calls).toHaveLength(4);
    for (const { init } of p.calls) {
      expect(init.headers).toEqual({ 'content-type': 'text/plain' });
      expect(init).toMatchObject({ method: 'POST', credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error' });
    }
    expect(p.timers.size).toBe(0);
  });

  it('says that the link is being opened until it is', async () => {
    let answer = (_: { status: number; body?: unknown }) => {};
    const p = await visit([new Promise((r) => (answer = r))]);
    const lines = () => ['noscript', 'opening'].map((l) => p.one(`[data-join-${l}]`).hidden);
    expect([p.step(), lines()]).toEqual(['', [true, false]]);
    answer(OPEN);
    await settle();
    expect([p.step(), lines()]).toEqual(['phone', [true, true]]);
  });

  it("takes the notice's version from the notice's block", async () => {
    const p = await atPartner(RECEIVED);
    p.one('[data-notice]').setAttribute('data-notice', 'another-version');
    await p.send();
    expect(p.bodies()[3]).toHaveProperty('noticeVersion', 'another-version');
  });

  it('sends once for a double tap, with every button off while the call runs', async () => {
    let answer = (_: { status: number; body?: unknown }) => {};
    const p = await atPartner(new Promise((r) => (answer = r)));
    p.submit();
    p.submit();
    await settle();
    expect(p.calls).toHaveLength(4);
    expect(p.body.querySelectorAll('button').every((b) => b.disabled)).toBe(true);
    answer(RECEIVED);
    await settle();
    expect(p.step()).toBe('done');
    expect(p.body.querySelectorAll('button').some((b) => b.disabled)).toBe(false);
  });
});

describe('welcome.js: the token and what is typed (TST-INS-031)', () => {
  it('takes the token out of the address bar before anything is asked, and leaves it nowhere in the page', async () => {
    const p = await visit([OPEN, SENT()], { lang: 'he' });
    await toCode(p);
    expect(p.replaced).toEqual(['/welcome?lang=he']);
    const held = [p.html, ...p.body.all()].flatMap((el) => [...el.attrs.values(), el.value, el.textContent]);
    expect(held.some((v) => v.includes(TOKEN))).toBe(false);
    for (const c of p.calls) expect(c.url).not.toContain(TOKEN);
  });

  it('writes nothing to storage, cookies or the console, and never sets markup', async () => {
    const p = await atPartner('offline', DEAD);
    await p.send();
    await p.send();
    expect(p.forbidden).not.toHaveBeenCalled();
    for (const word of ['cookie', 'localStorage', 'sessionStorage', 'indexedDB', 'innerHTML', 'outerHTML', 'insertAdjacent', 'document.write', 'eval(', 'XMLHttpRequest', 'sendBeacon', 'pushState', 'console']) expect(script).not.toContain(word);
  });

  it('asks for the link again when there is no token (a reload), or one of another shape, and calls nothing', async () => {
    for (const hash of ['', '#', '#short', `#${TOKEN}x`, `#${TOKEN.slice(1)}!`]) {
      const p = await visit([], { hash });
      expect([p.step(), p.gone(), p.calls.length, p.location.hash.length > 1], hash).toEqual(['gone', [en.goneReopen], 0, false]);
    }
  });

  it('loads a link that is pasted over the open page', async () => {
    const p = await visit([], { hash: '' });
    p.location.hash = '#content';
    p.onWindow.get('hashchange')!();
    expect(p.location.reload).not.toHaveBeenCalled();
    p.location.hash = `#${TOKEN}`;
    p.onWindow.get('hashchange')!();
    expect(p.location.reload).toHaveBeenCalledOnce();
  });

  it('keeps hostile text from the API as text', async () => {
    const hostile = '<img src=x onerror=alert(1)>';
    const p = await visit([{ status: 200, body: { institutionName: hostile } }]);
    expect(p.one('[data-join-institution]').children).toEqual([hostile]);
  });
});

describe('welcome.js: the language (TST-INS-031)', () => {
  it("shows the address's language, else the browser's, and one only", async () => {
    for (const [o, want] of [[{ lang: 'he' }, 'he'], [{ lang: 'en', browser: 'he-IL' }, 'en'], [{ browser: 'he-IL' }, 'he'], [{ browser: 'fr' }, 'en']] as const) {
      const p = await visit([OPEN], o);
      expect([p.lang(), p.html.attrs.get('lang'), p.html.attrs.get('dir')]).toEqual([want, want, want === 'he' ? 'rtl' : 'ltr']);
    }
  });

  it('changes in place, with the token, the step and what was typed, and is sent as the locale of the next code', async () => {
    const p = await visit([OPEN, SENT(), SENT('otp-2'), VERIFIED, RECEIVED]);
    await toCode(p);
    expect(await p.language('he')).toHaveBeenCalled(); // the link does not load the page
    expect(p.replaced).toEqual(['/welcome', '/welcome?lang=he']);
    expect(p.step()).toBe('code');
    await p.act('resend');
    expect(p.bodies()[2]).toMatchObject({ token: TOKEN, locale: 'he' });
    await p.send({ code: '123456' });
    for (const [k, v] of Object.entries(DETAILS)) p.type(k, v);
    await p.language('en');
    expect(p.typed('en')).toEqual(DETAILS);
    await p.send();
    await p.send();
    expect(p.bodies()[4]).toMatchObject({ token: TOKEN, ...DETAILS });
    expect(p.step()).toBe('done');
  });
});

describe('welcome.js: the phone and the code (TST-INS-031)', () => {
  it("reads a number as the app does, and asks for the full one where that is a guess", async () => {
    const samples = ['0501234567', '050-123 4567', '+972 50-123-4567', '00972501234567', '(212) 555-0123', '1 212 555 0123', '\u200e+1 212-555-0123', '+44 20 7946 0958', '501234567', '02-1234567', '+9720501234567', '+972 (0)50 123 4567', '+1 212 555 012', '011972501234567', '12345', 'abc', ''];
    for (const raw of samples) {
      const p = await visit([OPEN, SENT()]);
      await p.send({ phone: raw });
      const want = toE164(raw);
      expect(p.bodies()[1]?.phone, raw).toBe(want);
      expect([p.step(), p.error('phone')], raw).toEqual(want ? ['code', ''] : ['phone', en.phoneError]);
    }
  });

  it('marks a refused number and moves to it; one that cannot get a code has its own line', async () => {
    const p = await visit([OPEN, problem(422, 'VALIDATION_FAILED'), problem(422, 'VALIDATION_FAILED', { field: 'phone', reason: 'phone_unsupported' }), SENT()]);
    await p.send({ phone: '0501234567' });
    const input = p.one('[data-join-field="phone"]');
    expect([p.error('phone'), input.attrs.get('aria-invalid'), p.page.focused === input]).toEqual([en.phoneError, 'true', true]);
    await p.send();
    expect([p.error('phone'), p.status(), input.attrs.has('aria-invalid')]).toEqual(['', en.unsupported, false]);
    await p.send();
    expect([p.step(), p.status()]).toEqual(['code', '']);
  });

  it('a wrong code can be corrected, an incomplete one is not sent, and a spent or old one asks for a new code', async () => {
    const p = await visit([OPEN, SENT(), WRONG(4), WRONG(0), problem(401, 'UNAUTHENTICATED'), RATE, SENT('otp-2'), VERIFIED]);
    await toCode(p);
    await p.send({ code: '12345' });
    expect([p.error('code'), p.calls.length]).toEqual([en.codeError, 2]);
    await p.send({ code: '000000' });
    expect([p.error('code'), p.status()]).toEqual([en.codeError, '']);
    for (const line of [en.spent, en.spent, en.busyVerify]) {
      await p.send();
      expect([p.error('code'), p.status(), p.read('code')]).toEqual(['', line, '000000']);
    }
    await p.act('resend');
    expect([p.one('[data-join-sent]').textContent, p.read('code'), p.status()]).toEqual([en.codeResent, '', '']);
    await p.send({ code: '123456' });
    expect(p.bodies().at(-1)).toMatchObject({ otpId: 'otp-2' });
    expect(p.step()).toBe('details');
  });

  it('a new code that is refused leaves the one that was sent in use, and promises no minute', async () => {
    const p = await visit([OPEN, SENT(), RATE, VERIFIED]);
    await toCode(p);
    await p.act('resend');
    expect([p.step(), p.status()]).toEqual(['code', en.busyCode]);
    expect(en.busyCode).not.toMatch(/a minute/);
    await p.send({ code: '123456' });
    expect(p.bodies().at(-1)).toMatchObject({ otpId: 'otp-1' });
  });

  it('the number can be changed, and the earlier one is still in the field', async () => {
    const p = await visit([OPEN, SENT(), SENT('otp-2')]);
    await toCode(p);
    await p.act('change');
    expect([p.step(), p.read('phone')]).toEqual(['phone', '+972501234567']);
    await p.send({ phone: '+12125550123' });
    expect([p.step(), p.one('[data-join-phone]').textContent]).toEqual(['code', '+12125550123']);
  });
});

describe('welcome.js: the details (TST-INS-031)', () => {
  it('marks each missing or misshapen field, moves to the first, and sends nothing', async () => {
    const p = await visit([OPEN, SENT(), VERIFIED]);
    await toDetails(p);
    await p.send({ firstName: '  ', email: 'dana@example' });
    expect(Object.keys(DETAILS).map(p.error)).toEqual([en.firstNameError, en.lastNameError, en.emailError, en.dateOfBirthError, en.categoryError]);
    expect(p.page.focused).toBe(p.one('[data-join-field="firstName"]'));
    // Today's date is what an iPhone leaves when its picker is opened and closed.
    for (const dateOfBirth of [new Date().toISOString().slice(0, 10), '04/03/2005', '1899-12-31', '']) {
      await p.send({ ...DETAILS, dateOfBirth });
      expect([p.step(), p.error('dateOfBirth'), p.error('email')], dateOfBirth).toEqual(['details', en.dateOfBirthError, '']);
    }
    await p.send({ ...DETAILS, category: '' });
    expect(p.page.focused?.attrs.get('type')).toBe('radio');
    expect(p.calls).toHaveLength(3);
  });

  it('goes back to a field that the API refuses, with the details kept', async () => {
    const p = await atPartner(problem(422, 'VALIDATION_FAILED', { field: 'email' }));
    await p.send();
    expect([p.step(), p.error('email'), p.typed()]).toEqual(['details', en.emailError, DETAILS]);
  });

  // `adult_required` is what an API from before T-2291 answers: the site and the API are deployed apart.
  it.each(['under_minimum_age', 'adult_required'])('%s: the refusal line shows, the details are cleared in both languages, and a new code is needed', async (reason) => {
    const p = await atPartner(problem(422, 'VALIDATION_FAILED', { field: 'dateOfBirth', reason }));
    await p.language('he');
    await p.send();
    expect([p.step(), p.status('en'), p.status('he')]).toEqual(['phone', en.minimumAge, JOIN_COPY.he.minimumAge]);
    expect([p.typed('en'), p.typed('he')]).toEqual([EMPTY, EMPTY]);
  });

  it('an ended page session goes back to the phone, keeps the details, and the next session sends them', async () => {
    const p = await atPartner(problem(401, 'UNAUTHENTICATED'), SENT(), { status: 200, body: { verified: true, attemptsLeft: 5, session: 'page-session-2' } }, RECEIVED);
    await p.send();
    expect([p.step(), p.status(), p.typed()]).toEqual(['phone', en.ended, DETAILS]);
    await p.send();
    await p.send({ code: '654321' });
    await p.send();
    await p.send();
    expect(p.bodies().at(-1)).toMatchObject({ ...DETAILS, session: 'page-session-2' });
    expect(p.step()).toBe('done');
  });
});

describe('welcome.js: a dead link, a limit and no answer (TST-INS-031)', () => {
  it('a 404 of any call shows that the link is not valid, and forgets what was typed', async () => {
    const steps: [Answer[], (p: Page) => Promise<unknown>][] = [
      [[DEAD], async () => {}],
      [[problem(404, 'FEATURE_OFF')], async () => {}],
      [[OPEN, DEAD], (p) => p.send({ phone: '0501234567' })],
      [[OPEN, SENT(), DEAD], async (p) => (await toCode(p), p.send({ code: '123456' }))],
      [[OPEN, SENT(), VERIFIED, DEAD], async (p) => (await toPartner(p), p.send())],
    ];
    for (const [answers, go] of steps) {
      const p = await visit(answers);
      await go(p);
      expect([p.step(), p.gone(), p.typed(), p.read('phone')]).toEqual(['gone', [en.goneBody], EMPTY, '']);
    }
  });

  it('a link that did not open is opened by the phone button, before a code is asked for', async () => {
    for (const [first, line] of [['offline', en.offline], [RATE, en.busy], [problem(503, 'PROVIDER_UNAVAILABLE'), en.server], [{ status: 502 }, en.server], [{ status: 200 }, en.offline]] as [Answer, string][]) {
      const p = await visit([first, 'offline', OPEN, SENT()]);
      expect([p.step(), p.status()]).toEqual(['phone', line]);
      await p.send({ phone: '0501234567' });
      expect([p.step(), p.status(), p.read('phone')]).toEqual(['phone', en.offline, '+972501234567']);
      await p.send();
      expect(p.calls.map((c) => c.url.slice(API.length))).toEqual(['/join/open', '/join/open', '/join/open', '/join/code']);
      expect([p.step(), p.one('[data-join-institution]').textContent]).toEqual(['code', 'Example Seminary']);
    }
  });

  it('a call that never answers ends as no answer', async () => {
    const p = await visit([OPEN, new Promise(() => {})]);
    await p.send({ phone: '0501234567' });
    [...p.timers].forEach((fn) => fn());
    await settle();
    expect([p.step(), p.status()]).toEqual(['phone', en.offline]);
    expect(p.body.querySelectorAll('button').some((b) => b.disabled)).toBe(false);
  });

  it('a submission limited by the API keeps everything, and a 404 after it is an ordinary dead link', async () => {
    const p = await atPartner(RATE, DEAD);
    await p.send();
    expect([p.step(), p.status(), p.typed()]).toEqual(['partner', en.busy, DETAILS]);
    await p.send();
    expect(p.gone()).toEqual([en.goneBody]);
  });

  it('a submission with no clear answer is sent again as it was, and a 404 then says that the details may be in', async () => {
    for (const [lost, line] of [['offline', en.offline], [{ status: 200 }, en.offline], [problem(500, 'INTERNAL'), en.server], [problem(503, 'PROVIDER_UNAVAILABLE'), en.server]] as [Answer, string][]) {
      const p = await atPartner(lost, RATE, DEAD);
      await p.send();
      expect([p.step(), p.status()]).toEqual(['partner', line]);
      p.type('firstName', 'Changed');
      await p.send();
      await p.send();
      expect(new Set(p.calls.slice(3).map((c) => c.init.body)).size).toBe(1);
      expect([p.step(), p.gone()]).toEqual(['gone', [en.goneUnsure]]);
    }
  });

  it('a lost submission that did not arrive is received the second time', async () => {
    const p = await atPartner('offline', RECEIVED);
    await p.send();
    await p.send();
    expect(p.step()).toBe('done');
  });

  it('an answer that shows the link still open settles a lost submission: the next 404 is an ordinary dead link', async () => {
    const p = await atPartner('offline', problem(422, 'VALIDATION_FAILED', { field: 'lastName' }), DEAD);
    await p.send();
    await p.send();
    expect(p.step()).toBe('details');
    await p.send({ lastName: 'Corrected' });
    await p.send();
    expect(p.bodies().at(-1)).toHaveProperty('lastName', 'Corrected');
    expect(p.gone()).toEqual([en.goneBody]);
  });
});
