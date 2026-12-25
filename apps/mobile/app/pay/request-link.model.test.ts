// Request link view model (T-1109): making a link opens the share sheet with the link and the amount (never the note); a dismissed
// sheet leaves a link that can be shared again; the link carries the token after `#`; the app's deep link accepts only
// `<base>/r#<token>` and claims it, sending the member to the inbox; a dead link reads as one plain message; limits and the flag
// read as copy.
import { describe, expect, it } from 'vitest';
import { ApiError, type ApiProblem } from '@zuz/sdk';
import type { PaymentRequest } from '../../src/api.ts';
import { createConsentGate } from '../../src/consent.ts';
import { COPY } from '../../src/i18n.ts';
import { memoryRouter } from '../../src/navigation.ts';
import { createLinkEntry, createRequestLinkModel, parseRequestLinkUrl, requestLinkUrl, type RequestLinkApi, type RequestLinkItem } from './request-link.model.ts';

const BASE = 'https://app.example.test';
const TOKEN = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ';
const problem = (code: string, status: number) => Object.assign(new Error(code), { code, status });
const item = (over: Partial<RequestLinkItem> = {}): RequestLinkItem => ({ id: 'link-1', status: 'open', amount: { minor: '25000', currency: 'ILS' }, expiresAt: '2026-11-24T09:00:00Z', ...over });
const paymentRequest = { id: 'req-1', status: 'open' } as unknown as PaymentRequest;

function fake(opts: { createFails?: unknown; claimFails?: unknown; cancelFails?: unknown; shareFails?: boolean } = {}) {
  const created: { amount: unknown; note?: string }[] = [];
  const claimed: string[] = [];
  const cancelled: string[] = [];
  const shared: string[] = [];
  const links: RequestLinkItem[] = [];
  const api: RequestLinkApi = {
    async create(input) {
      if (opts.createFails) throw opts.createFails;
      created.push(input);
      const made = { ...item(), amount: input.amount, token: TOKEN };
      links.push(item({ amount: input.amount }));
      return made;
    },
    async list() {
      return { items: links };
    },
    async cancel(id) {
      if (opts.cancelFails) throw opts.cancelFails;
      cancelled.push(id);
      return item({ id, status: 'cancelled' });
    },
    async claim(token) {
      if (opts.claimFails) throw opts.claimFails;
      claimed.push(token);
      return paymentRequest;
    },
  };
  const router = memoryRouter('/pay/request-link');
  const gate = createConsentGate();
  const model = createRequestLinkModel({
    links: api,
    router,
    gate,
    linkBase: BASE,
    share: async (m) => {
      shared.push(m);
      if (opts.shareFails) throw new Error('dismissed');
      return { action: 'sharedAction' };
    },
  });
  return { model, created, claimed, cancelled, shared, router, gate };
}

describe('the share link', () => {
  it('puts the token after # so no server or log receives it, and parses only that shape back', () => {
    expect(requestLinkUrl(`${BASE}/`, TOKEN)).toBe(`${BASE}/r#${TOKEN}`);
    expect(parseRequestLinkUrl(`${BASE}/r#${TOKEN}`, BASE)).toBe(TOKEN);
    expect(parseRequestLinkUrl(`${BASE}/r/#${TOKEN}`, BASE)).toBe(TOKEN);
    for (const bad of [`${BASE}/r?t=${TOKEN}`, `${BASE}/r/${TOKEN}`, `${BASE}/r?x=1#${TOKEN}`, `${BASE}/legal/terms#${TOKEN}`, `https://evil.example.test/r#${TOKEN}`, `http://app.example.test/r#${TOKEN}`, `${BASE}/r#short`, `${BASE}/r#${TOKEN}x`, `${BASE}/r`, 'not a url', '']) {
      expect(parseRequestLinkUrl(bad, BASE), bad).toBeUndefined();
    }
    expect(parseRequestLinkUrl('https://app.example.test/v1/r#' + TOKEN, 'https://app.example.test/v1')).toBe(TOKEN);
  });
});

describe('making and sharing a link', () => {
  it('makes the link and opens the share sheet with the amount and the link, never the note', async () => {
    const f = fake();
    f.model.setAmount('250');
    f.model.setNote('rent <b>share</b>');
    await f.model.create();
    expect(f.created).toEqual([{ amount: { minor: '25000', currency: 'ILS' }, note: 'rent <b>share</b>' }]);
    expect(f.shared).toEqual([`Please pay me ₪250.00. Open this link: ${BASE}/r#${TOKEN}`]);
    expect(f.shared[0]).not.toContain('rent');
    const s = f.model.store.get();
    expect(s).toMatchObject({ busy: false, amountText: '', note: '', notice: { key: 'pay.link.created' }, link: { id: 'link-1', url: `${BASE}/r#${TOKEN}` } });
    expect(s.links).toHaveLength(1);
  });

  it('keeps the link when the sheet is dismissed, and shares the same link again without making a second', async () => {
    const f = fake({ shareFails: true });
    f.model.setAmount('10');
    await f.model.create();
    expect(f.model.store.get().error).toBeUndefined();
    await f.model.shareAgain();
    expect(f.created).toHaveLength(1);
    expect(f.shared).toHaveLength(2);
    expect(f.shared[1]).toBe(f.shared[0]);
  });

  it('refuses a bad amount before asking the server, trims the note to 140, and reads limits and the flag as copy', async () => {
    const f = fake();
    f.model.setAmount('abc');
    await f.model.create();
    expect(f.model.store.get().error).toEqual({ key: 'pay.amount.invalid' });
    f.model.setAmount('0');
    await f.model.create();
    expect(f.model.store.get().error).toEqual({ key: 'pay.amount.zero' });
    expect(f.created).toEqual([]);
    f.model.setNote('x'.repeat(200));
    expect(f.model.store.get().note).toHaveLength(140);
    for (const [fail, key] of [
      [problem('RATE_LIMITED', 429), 'pay.link.tooMany'],
      [problem('FEATURE_OFF', 404), 'pay.link.unavailable'],
      [problem('PROVIDER_UNAVAILABLE', 503), 'common.error.generic'],
    ] as const) {
      const g = fake({ createFails: fail });
      g.model.setAmount('5');
      await g.model.create();
      expect(g.model.store.get().error).toEqual({ key });
      expect(g.shared).toEqual([]);
    }
  });

  it('turns every control off on FEATURE_OFF, from the list as well as from a create, and only then', async () => {
    const f = fake({ createFails: problem('FEATURE_OFF', 404) });
    expect(f.model.store.get().off).toBe(false);
    f.model.setAmount('5');
    await f.model.create();
    expect(f.model.store.get().off).toBe(true);
    const g = fake({ createFails: problem('RATE_LIMITED', 429) });
    g.model.setAmount('5');
    await g.model.create();
    expect(g.model.store.get().off).toBe(false);
  });

  it('lists the links made and cancels one by id', async () => {
    const f = fake();
    f.model.setAmount('5');
    await f.model.create();
    await f.model.load();
    expect(f.model.store.get().links.map((l) => l.id)).toEqual(['link-1']);
    await f.model.cancel('link-1');
    expect(f.cancelled).toEqual(['link-1']);
  });

  it('cancels a link, clears the one just made, and says so when it is already used or expired', async () => {
    const f = fake();
    f.model.setAmount('5');
    await f.model.create();
    await f.model.cancel('link-1');
    expect(f.cancelled).toEqual(['link-1']);
    expect(f.model.store.get()).toMatchObject({ link: undefined, notice: { key: 'pay.link.cancelled' } });
    const g = fake({ cancelFails: problem('IDEMPOTENCY_CONFLICT', 409) });
    await g.model.cancel('link-1');
    expect(g.model.store.get().error).toEqual({ key: 'pay.link.gone' });
  });
});

describe('opening a request link in the app (the deep link)', () => {
  it('claims the token and goes to the inbox, where the ordinary request now is', async () => {
    const f = fake();
    expect(await f.model.claimFromUrl(`${BASE}/r#${TOKEN}`)).toBe(true);
    expect(f.claimed).toEqual([TOKEN]);
    expect(f.router.current()).toBe('/pay/inbox');
    expect(f.model.store.get().notice).toEqual({ key: 'pay.link.claimed' });
  });

  it('ignores any other URL without calling the API', async () => {
    const f = fake();
    for (const url of [`${BASE}/legal/terms`, `${BASE}/r?t=${TOKEN}`, 'zuz://pay?to=x', '']) expect(await f.model.claimFromUrl(url)).toBe(false);
    expect(f.claimed).toEqual([]);
    expect(f.router.current()).toBe('/pay/request-link');
  });

  it('reads every dead link as one message, and a member who has not verified as the way to finish', async () => {
    const dead = fake({ claimFails: problem('NOT_FOUND', 404) });
    await dead.model.claimFromUrl(`${BASE}/r#${TOKEN}`);
    expect(dead.model.store.get().error).toEqual({ key: 'pay.link.gone' });
    expect(dead.router.current()).toBe('/pay/request-link');
    const unverified = fake({ claimFails: problem('FORBIDDEN', 403) });
    await unverified.model.claimFromUrl(`${BASE}/r#${TOKEN}`);
    expect(unverified.model.store.get().error).toEqual({ key: 'pay.link.needsVerify' });
    const off = fake({ claimFails: problem('FEATURE_OFF', 404) });
    await off.model.claimFromUrl(`${BASE}/r#${TOKEN}`);
    expect(off.model.store.get().error).toEqual({ key: 'pay.link.unavailable' });
  });
});

// T-1136: the app's deep-link entry. The URL is held in memory; a claim is tried only once T1 is approved; one attempt drops it.
describe('the deep-link entry', () => {
  const kyc = (status: string | Error) => ({ status: async () => (status instanceof Error ? Promise.reject(status) : ({ status } as never)) });
  function entryFor(opts: { claimFails?: unknown; status?: string | Error } = {}) {
    const f = fake(opts.claimFails ? { claimFails: opts.claimFails } : {});
    const entry = createLinkEntry({ model: f.model, kyc: kyc(opts.status ?? 'approved'), base: BASE });
    return { ...f, entry };
  }

  it('takes only <base>/r#<token>, keeps nothing else, and claims after T1 is approved, then goes to the inbox', async () => {
    const e = entryFor();
    for (const url of [`${BASE}/r?t=${TOKEN}`, `${BASE}/legal/terms`, 'zuz://pay', `https://evil.example.test/r#${TOKEN}`]) expect(e.entry.receive(url)).toBe(false);
    expect(e.entry.held()).toBe(false);
    await e.entry.settle('acct-a');
    expect(e.claimed).toEqual([]);
    expect(e.entry.receive(`${BASE}/r#${TOKEN}`)).toBe(true);
    expect(e.entry.held()).toBe(true);
    await e.entry.settle('acct-a');
    expect(e.claimed).toEqual([TOKEN]);
    expect(e.router.current()).toBe('/pay/inbox');
    expect(e.entry.held()).toBe(false);
    expect(e.entry.store.get()).toEqual({ waiting: false, message: { key: 'pay.link.claimed' } });
    await e.entry.settle('acct-a'); // once: nothing left to claim
    expect(e.claimed).toEqual([TOKEN]);
  });

  it('without T1 (not approved, pending, or the status unreadable) it waits and keeps the link, and claims once T1 is approved', async () => {
    for (const status of ['none', 'pending', 'review', 'rejected']) {
      const e = entryFor({ status });
      e.entry.receive(`${BASE}/r#${TOKEN}`);
      await e.entry.settle('acct-a');
      expect(e.claimed, String(status)).toEqual([]);
      expect(e.entry.held()).toBe(true);
      expect(e.entry.store.get()).toEqual({ waiting: true });
    }
    let status = 'pending';
    const f = fake();
    const entry = createLinkEntry({ model: f.model, kyc: { status: async () => ({ status }) as never }, base: BASE });
    entry.receive(`${BASE}/r#${TOKEN}`);
    await entry.settle('acct-a');
    expect(f.claimed).toEqual([]);
    status = 'approved';
    await entry.settle('acct-a');
    expect(f.claimed).toEqual([TOKEN]);
    expect(entry.store.get().waiting).toBe(false);
  });

  it('expired, used, cancelled, unknown, own link and an inactive requester are all the one 404: one plain message, no detail, and the link is dropped', async () => {
    const e = entryFor({ claimFails: problem('NOT_FOUND', 404) });
    e.entry.receive(`${BASE}/r#${TOKEN}`);
    await e.entry.settle('acct-a');
    expect(e.entry.store.get()).toEqual({ waiting: false, message: { key: 'pay.link.gone' } });
    expect(e.entry.held()).toBe(false);
    expect(e.router.current()).toBe('/pay/request-link');
    expect(COPY.en['pay.link.gone']).toBe('This link is no longer valid.');
  });

  it('a refusal for T1 from the server, the flag being off and any failure drop the link with a plain message; a retry is opening it again', async () => {
    for (const [fail, key] of [
      [problem('FORBIDDEN', 403), 'pay.link.needsVerify'],
      [problem('FEATURE_OFF', 404), 'pay.link.unavailable'],
      [new TypeError('offline'), 'common.error.generic'],
    ] as const) {
      const e = entryFor({ claimFails: fail });
      e.entry.receive(`${BASE}/r#${TOKEN}`);
      await e.entry.settle('acct-a');
      expect(e.entry.store.get().message).toEqual({ key });
      expect(e.entry.held()).toBe(false);
      await e.entry.settle('acct-a');
      expect(e.claimed).toEqual([]);
    }
  });

  it('one settle at a time: two calls together make one claim; dismissing gives the link up', async () => {
    const e = entryFor();
    e.entry.receive(`${BASE}/r#${TOKEN}`);
    await Promise.all([e.entry.settle('acct-a'), e.entry.settle('acct-a')]);
    expect(e.claimed).toEqual([TOKEN]);
    const d = entryFor({ status: 'pending' });
    d.entry.receive(`${BASE}/r#${TOKEN}`);
    await d.entry.settle('acct-a');
    d.entry.dismiss();
    expect(d.entry.held()).toBe(false);
    expect(d.entry.store.get()).toEqual({ waiting: false });
  });

  it('never puts the token or the URL in the state it shows or in an error', async () => {
    const e = entryFor({ claimFails: problem('NOT_FOUND', 404) });
    e.entry.receive(`${BASE}/r#${TOKEN}`);
    await e.entry.settle('acct-a');
    expect(JSON.stringify([e.entry.store.get(), e.model.store.get()])).not.toContain(TOKEN.slice(0, 12));
  });
});

describe('the deep-link entry, review round 1', () => {
  const approved = { status: async () => ({ status: 'approved' }) as never };

  it('never lets one account claim a link held for another, and clears everything on dismiss (sign-out)', async () => {
    const f = fake();
    const entry = createLinkEntry({ model: f.model, kyc: { status: async () => ({ status: 'pending' }) as never }, base: BASE });
    entry.receive(`${BASE}/r#${TOKEN}`, 'acct-a'); // taken while A was signed in
    await entry.settle('acct-a');
    expect(entry.store.get().waiting).toBe(true);
    await entry.settle('acct-b'); // B signs in without a sign-out being seen: the entry still refuses
    expect(entry.held()).toBe(false);
    expect(entry.store.get()).toEqual({ waiting: false });
    expect(f.claimed).toEqual([]);
    entry.receive(`${BASE}/r#${TOKEN}`, 'acct-a');
    await entry.settle('acct-a');
    entry.dismiss();
    expect(entry.held()).toBe(false);
    expect(entry.store.get()).toEqual({ waiting: false });
  });

  it('a link taken while signed out belongs to whoever signs in next, and is claimed once', async () => {
    const f = fake();
    const entry = createLinkEntry({ model: f.model, kyc: approved, base: BASE });
    entry.receive(`${BASE}/r#${TOKEN}`, undefined);
    await entry.settle('acct-a');
    expect(f.claimed).toEqual([TOKEN]);
  });

  it('a link that arrives while a claim is running is tried right after it', async () => {
    const f = fake();
    const OTHER = 'ZYXWVUTSRQPONMLKJIHGFEDCBAzyxwvutsrqponmlkj';
    let release: (() => void) | undefined;
    const gate = new Promise<void>((r) => (release = r));
    const model = { store: f.model.store, claimFromUrl: async (u: string) => (await gate, f.model.claimFromUrl(u)) };
    const entry = createLinkEntry({ model, kyc: approved, base: BASE });
    entry.receive(`${BASE}/r#${TOKEN}`, 'acct-a');
    const first = entry.settle('acct-a');
    await new Promise((r) => setTimeout(r, 0)); // the first claim is now waiting on the gate
    entry.receive(`${BASE}/r#${OTHER}`, 'acct-a');
    await entry.settle('acct-a'); // returns at once: a claim is running
    expect(f.claimed).toEqual([]);
    release?.();
    await first;
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    expect(f.claimed).toEqual([TOKEN, OTHER]);
  });

  it('a status that cannot be read shows the generic error and keeps the link; only a status that says not approved shows "finish verifying"', async () => {
    const f = fake();
    let answer: 'fail' | 'pending' | 'approved' = 'fail';
    const kyc = { status: async () => (answer === 'fail' ? Promise.reject(new TypeError('offline')) : ({ status: answer }) as never) };
    const entry = createLinkEntry({ model: f.model, kyc, base: BASE });
    entry.receive(`${BASE}/r#${TOKEN}`, 'acct-a');
    await entry.settle('acct-a');
    expect(entry.store.get()).toEqual({ waiting: false, message: { key: 'common.error.generic' } });
    expect(entry.held()).toBe(true);
    answer = 'pending';
    await entry.settle('acct-a');
    expect(entry.store.get()).toEqual({ waiting: true });
    answer = 'approved';
    await entry.settle('acct-a');
    expect(f.claimed).toEqual([TOKEN]);
  });

  it('removes the fragment after a claim attempt, whatever the answer, and when the link is given up; not while it only waits', async () => {
    for (const claimFails of [undefined, problem('NOT_FOUND', 404)]) {
      const f = fake(claimFails ? { claimFails } : {});
      let scrubbed = 0;
      const entry = createLinkEntry({ model: f.model, kyc: approved, base: BASE, scrub: () => void scrubbed++ });
      entry.receive(`${BASE}/r#${TOKEN}`, 'acct-a');
      expect(scrubbed).toBe(0);
      await entry.settle('acct-a');
      expect(scrubbed).toBe(1);
    }
    let scrubbed = 0;
    const f = fake();
    const waiting = createLinkEntry({ model: f.model, kyc: { status: async () => ({ status: 'pending' }) as never }, base: BASE, scrub: () => void scrubbed++ });
    waiting.receive(`${BASE}/r#${TOKEN}`, 'acct-a');
    await waiting.settle('acct-a');
    expect(scrubbed).toBe(0);
    waiting.dismiss();
    expect(scrubbed).toBe(1);
  });
});

describe('a scrub that throws (T-1136)', () => {
  const boom = () => {
    throw new Error('SecurityError');
  };
  it('dismiss still drops the link, and settle still resolves with its result', async () => {
    const f = fake();
    const waiting = createLinkEntry({ model: f.model, kyc: { status: async () => ({ status: 'pending' }) as never }, base: BASE, scrub: boom });
    waiting.receive(`${BASE}/r#${TOKEN}`, 'acct-a');
    await waiting.settle('acct-a');
    expect(() => waiting.dismiss()).not.toThrow();
    expect(waiting.held()).toBe(false);
    expect(waiting.store.get()).toEqual({ waiting: false });
    const g = fake();
    const entry = createLinkEntry({ model: g.model, kyc: { status: async () => ({ status: 'approved' }) as never }, base: BASE, scrub: boom });
    entry.receive(`${BASE}/r#${TOKEN}`, 'acct-a');
    await expect(entry.settle('acct-a')).resolves.toBeUndefined();
    expect(g.claimed).toEqual([TOKEN]);
    expect(entry.store.get().message).toEqual({ key: 'pay.link.claimed' });
  });
});

describe('copy', () => {
  it('has English and Hebrew for every link message, with the same placeholders, and no product name', () => {
    const keys = Object.keys(COPY.en).filter((k) => k.startsWith('pay.link.')) as (keyof typeof COPY.en)[];
    expect(keys.length).toBeGreaterThanOrEqual(18);
    for (const k of keys) {
      expect(COPY.he[k], k).toBeTruthy();
      expect(COPY.en[k], k).not.toMatch(/zuz|זוז/i);
      expect(COPY.he[k], k).not.toMatch(/zuz|זוז/i);
    }
    expect(COPY.en['pay.link.shareMessage']).toContain('{url}');
    expect(COPY.he['pay.link.shareMessage']).toContain('{url}');
  });
});

describe('T-1394 TST-PAY-004 the model knows when the first read has answered', () => {
  const build = (list: RequestLinkApi['list']) => {
    const api: RequestLinkApi = { create: async () => Promise.reject(problem('NOT_FOUND', 404)), list, cancel: async () => item(), claim: async () => paymentRequest };
    return createRequestLinkModel({ links: api, router: memoryRouter('/'), linkBase: BASE, share: async () => undefined });
  };

  it('starts with loaded false; load sets it on success, on FEATURE_OFF (off) and on any other failure (generic error)', async () => {
    const ok = build(async () => ({ items: [item()] }));
    expect(ok.store.get().loaded).toBe(false);
    await ok.load();
    expect(ok.store.get()).toMatchObject({ loaded: true, off: false });

    const off = build(() => Promise.reject(problem('FEATURE_OFF', 404)));
    expect(off.store.get().loaded).toBe(false);
    await off.load();
    expect(off.store.get()).toMatchObject({ loaded: true, off: true, error: { key: 'pay.link.unavailable' } });

    const down = build(() => Promise.reject(problem('PROVIDER_UNAVAILABLE', 503)));
    await down.load();
    expect(down.store.get()).toMatchObject({ loaded: true, off: false, error: { key: 'common.error.generic' } });
  });
});

describe('TST-PAY-001 the typed amount (T-1892)', () => {
  it.each(['1,50', '1 50', '12,5'])('%j shows the invalid words and makes no link', async (text) => {
    const f = fake();
    f.model.setAmount(text);
    await f.model.create();
    expect(f.model.store.get().error).toEqual({ key: 'pay.amount.invalid' });
    expect([f.created, f.shared]).toEqual([[], []]);
  });

  it('grouped and decimal amounts read as written', async () => {
    const f = fake();
    for (const text of ['1,500', '1500.5']) {
      f.model.setAmount(text);
      await f.model.create();
    }
    expect(f.created.map((c) => c.amount)).toEqual([{ minor: '150000', currency: 'ILS' }, { minor: '150050', currency: 'ILS' }]);
  });
});

// T-1754: both refusals come before the server touches the link, so a claim keeps it for the next try.
describe('TST-PAY-004 gated refusals on request links (T-1754, REQ-AUTH-003)', () => {
  const UNTIL = '2026-11-25T09:00:00Z';
  const gated = (code: 'CONSENT_REQUIRED' | 'RECOVERY_HOLD') => new ApiError(403, { type: 'about:blank', title: code, status: 403, code, ...(code === 'RECOVERY_HOLD' ? { restrictedUntil: UNTIL } : {}) } as ApiProblem);
  const holdWords = { key: 'common.recoveryHold', vars: { until: new Date(UNTIL).toLocaleString('en-US', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) } };
  const consentAt = (back: string) => `/(auth)/consent?returnTo=${encodeURIComponent(back)}`;
  const approved = { status: async () => ({ status: 'approved' }) as never };
  const URL_ = `${BASE}/r#${TOKEN}`;

  it('making a link with a consent owed goes to the consent screen and back, the amount kept and nothing shared', async () => {
    const opts: Parameters<typeof fake>[0] = { createFails: gated('CONSENT_REQUIRED') };
    const f = fake(opts);
    f.model.setAmount('5');
    await f.model.create();
    expect(f.model.store.get()).toMatchObject({ busy: false, error: undefined, amountText: '5', off: false });
    expect([f.created, f.shared]).toEqual([[], []]);
    expect(f.router.current()).toBe(consentAt('/pay/request-link'));
    expect(f.gate.get()).toEqual({ pending: true, returnTo: '/pay/request-link' });
  });

  it('making a link under a recovery hold shows its sentence', async () => {
    const f = fake({ createFails: gated('RECOVERY_HOLD') });
    f.model.setAmount('5');
    await f.model.create();
    expect(f.model.store.get()).toMatchObject({ busy: false, error: holdWords, amountText: '5' });
    expect([f.shared, f.router.current(), f.gate.get().pending]).toEqual([[], '/pay/request-link', false]);
  });

  it('a refusal of making a link that comes after the screen was left opens no other screen', async () => {
    for (const code of ['CONSENT_REQUIRED', 'RECOVERY_HOLD'] as const) {
      const f = fake({ createFails: gated(code) });
      f.model.setAmount('5');
      const out = f.model.create();
      f.model.leave();
      await out;
      expect([f.router.current(), f.gate.get()], code).toEqual(['/pay/request-link', { pending: false }]);
    }
  });

  it('a press after an earlier visit was left goes to the consent screen as before', async () => {
    const f = fake({ createFails: gated('CONSENT_REQUIRED') });
    f.model.leave();
    f.model.setAmount('5');
    await f.model.create();
    expect(f.router.current()).toBe(consentAt('/pay/request-link'));
  });

  it('a claim with a consent owed keeps the link, and claims it once after the consent', async () => {
    const opts: Parameters<typeof fake>[0] = { claimFails: gated('CONSENT_REQUIRED') };
    const f = fake(opts);
    let scrubbed = 0;
    const entry = createLinkEntry({ model: f.model, kyc: approved, base: BASE, scrub: () => void scrubbed++ });
    entry.receive(URL_, 'acct-a');
    await entry.settle('acct-a');
    expect(entry.held()).toBe(true);
    expect(entry.store.get()).toEqual({ waiting: false });
    expect(f.model.store.get()).toMatchObject({ busy: false, error: undefined });
    expect(f.router.current()).toBe(consentAt('/(tabs)/home'));
    expect(scrubbed).toBe(1);
    opts.claimFails = undefined;
    f.gate.set({ pending: false });
    await entry.settle('acct-a');
    expect(f.claimed).toEqual([TOKEN]);
    expect(entry.held()).toBe(false);
    expect(entry.store.get()).toEqual({ waiting: false, message: { key: 'pay.link.claimed' } });
    await entry.settle('acct-a');
    expect(f.claimed).toEqual([TOKEN]);
  });

  it('a claim under a recovery hold keeps the link and shows the sentence', async () => {
    const opts: Parameters<typeof fake>[0] = { claimFails: gated('RECOVERY_HOLD') };
    const f = fake(opts);
    let tries = 0;
    const entry = createLinkEntry({ model: { store: f.model.store, claimFromUrl: (u) => (tries++, f.model.claimFromUrl(u)) }, kyc: approved, base: BASE });
    entry.receive(URL_, 'acct-a');
    // A second call while the claim is out tries the kept link no sooner.
    await Promise.all([entry.settle('acct-a'), entry.settle('acct-a')]);
    await new Promise((r) => setTimeout(r, 0));
    expect(tries).toBe(1);
    expect([entry.held(), entry.store.get(), f.router.current()]).toEqual([true, { waiting: false, message: holdWords }, '/pay/request-link']);
    opts.claimFails = undefined;
    await entry.settle('acct-a');
    expect(f.claimed).toEqual([TOKEN]);
  });

  it('sign-out still drops a kept link, also one whose claim is still out', async () => {
    for (const code of ['CONSENT_REQUIRED', 'RECOVERY_HOLD'] as const) {
      const opts: Parameters<typeof fake>[0] = { claimFails: gated(code) };
      const f = fake(opts);
      const entry = createLinkEntry({ model: f.model, kyc: approved, base: BASE });
      entry.receive(URL_, 'acct-a');
      await entry.settle('acct-a');
      entry.dismiss();
      expect([entry.held(), entry.store.get()]).toEqual([false, { waiting: false }]);
      const out = createLinkEntry({ model: { store: f.model.store, claimFromUrl: async (u) => (out.dismiss(), f.model.claimFromUrl(u)) }, kyc: approved, base: BASE });
      out.receive(URL_, 'acct-a');
      await out.settle('acct-a');
      expect([out.held(), out.store.get()], code).toEqual([false, { waiting: false }]);
    }
  });

  it('a newer link that arrives while a claim is refused is the one kept', async () => {
    const OTHER = 'ZYXWVUTSRQPONMLKJIHGFEDCBAzyxwvutsrqponmlkj';
    const opts: Parameters<typeof fake>[0] = { claimFails: gated('CONSENT_REQUIRED') };
    const f = fake(opts);
    let first = true;
    const entry = createLinkEntry({
      model: {
        store: f.model.store,
        claimFromUrl: async (u) => {
          if (first) {
            first = false;
            entry.receive(`${BASE}/r#${OTHER}`, 'acct-a');
          }
          return f.model.claimFromUrl(u);
        },
      },
      kyc: approved,
      base: BASE,
    });
    entry.receive(URL_, 'acct-a');
    await entry.settle('acct-a');
    opts.claimFails = undefined;
    await entry.settle('acct-a');
    await entry.settle('acct-a');
    expect(f.claimed).toEqual([OTHER]);
  });
});
