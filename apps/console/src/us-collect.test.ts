// @vitest-environment jsdom
// TST-INS-023 (T-1813): "Collect in the US" in the console. Which batches offer it; which rows are sent; one key a press, kept while the answer
// is not known; what each answer reads as; and that a funder's contact goes to the API's body and nowhere else. The form is driven with the real
// server action over a stubbed `fetch`; the two pages are rendered as the server renders them.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ landing: '', access: 'access-tok' as string | null }));
vi.mock('next/headers', () => ({
  headers: async () => ({ get: (n: string) => (n === 'x-zuz-console-landing' ? state.landing : n === 'x-zuz-console-access' ? state.access : null) }),
  cookies: async () => ({ get: () => undefined }),
}));
vi.mock('next/navigation', () => ({
  redirect: (to: string) => {
    throw new Error(`redirect ${to}`);
  },
}));
vi.mock('next/link', () => ({ default: (p: Record<string, unknown>) => createElement('a', p) }));

import { ApiError } from '@zuz/sdk';
import * as actions from '../app/collections/actions.ts';
import CollectionsPage from '../app/collections/page.tsx';
import { Collect } from '../app/collections/us/[batchId]/Collect.tsx';
import UsCollectPage from '../app/collections/us/[batchId]/page.tsx';
import nextConfig from '../next.config.ts';
import { COPY } from './i18n.ts';
import { encodeLanding } from './session.ts';
import { answerOfError, checkFunders, COLLECT_TIMEOUT_MS, httpsUrl, MAX_FUNDERS, noteOf, offered, READ_TIMEOUT_MS, submitCollect, usBatches, type Answer, type CollectDeps, type OwedFee, type Row } from './us-collect.ts';
import type { Kept } from './webhooks.ts';

const BATCH = '01a1c4af-8680-7140-a314-956e1b2243ee';
const FEES = ['01a1c4af-8680-7feb-8781-e28184b6d06b', '01a1c4af-8680-7ea4-8e93-744cd303b2de', '01a1c4af-8680-73ec-9478-2b992b84e70e'] as const;
const [A, B, C] = FEES;
const owed = (feeItemId: string, over: Partial<OwedFee> = {}): OwedFee => ({ feeItemId, memberName: 'Noa <i>', description: 'Tuition <b>', amount: { minor: '25000', currency: 'USD' }, dueAt: '2026-12-01', batchId: BATCH, ...over });
const contact = { name: 'Dana Funder', email: 'dana@funder.example', mobile: '+1 (415) 555-0100' };
const sent = { name: 'Dana Funder', email: 'dana@funder.example', mobile: '+14155550100' };
const blank = { name: '', email: '', mobile: '' };
const row = (feeItemId: string, over: Partial<Row> = {}): Row => ({ feeItemId, ...contact, ...over });
const problem = (status: number, code: string, extra: Record<string, unknown> = {}) => new ApiError(status, { type: 't', title: 't', status, code, detail: 'a detail with dana@funder.example', ...extra } as never);

describe('which batches offer it (TST-INS-023, T-1813)', () => {
  it('a batch with USD fees due, once, with its count and its exact total; an ILS batch and a fee outside a batch are not listed', () => {
    const big = { minor: '9007199254740993', currency: 'USD' as const };
    const list = [owed(A), owed(B, { amount: big }), owed(C, { batchId: 'ils', amount: { minor: '1', currency: 'ILS' } }), { ...owed('single'), batchId: undefined } as unknown as OwedFee, owed('d', { batchId: 'other', description: 'Trip' })];
    expect(usBatches(list)).toEqual([
      { batchId: BATCH, description: 'Tuition <b>', dueAt: '2026-12-01', count: 2, totalMinor: 9007199254765993n },
      { batchId: 'other', description: 'Trip', dueAt: '2026-12-01', count: 1, totalMinor: 25000n },
    ]);
  });

  it('finance and admins, while the flag is true; a flag that cannot be read offers nothing, and other staff ask nothing', async () => {
    const reads = (features: Record<string, boolean>) => vi.fn(async (_: AbortSignal) => ({ features }));
    for (const role of ['finance', 'admin'] as const) {
      expect(await offered(role, reads({ 'institutions.usBanking': true }))).toBe(true);
      expect(await offered(role, reads({ 'institutions.usBanking': false }))).toBe(false);
      expect(await offered(role, reads({ 'institutions.money': true }))).toBe(false);
      expect(await offered(role, async () => Promise.reject(new Error('down')))).toBe(false);
    }
    const asked = reads({ 'institutions.usBanking': true });
    expect(await offered('staff', asked)).toBe(false);
    expect(asked).not.toHaveBeenCalled();
  });
});

describe('the rows (TST-INS-023, T-1813)', () => {
  it('a blank row is not sent, a complete one is, as the API reads it', () => {
    expect(checkFunders([row(A, { name: ' Dana Funder ' }), { feeItemId: B, ...blank }, { feeItemId: C, name: ' ', email: '', mobile: ' ' }])).toEqual({ ok: true, funders: [{ feeItemId: A, ...sent }] });
  });

  it('a half-filled row and a contact the API would refuse are named problems, each at its row', () => {
    const at = (over: Partial<Row>) => {
      const r = checkFunders([row(A), row(B, over)]);
      return r.ok ? 'ok' : r.rows;
    };
    for (const over of [{ name: '' }, { email: ' ' }, { mobile: '' }, { name: '', email: '' }]) expect(at(over), JSON.stringify(over)).toEqual({ [B]: 'half' });
    expect(at({ name: 'x'.repeat(101) })).toEqual({ [B]: 'name' });
    expect(at({ name: 'x'.repeat(100) })).toBe('ok');
    for (const email of ['dana', 'dana@', '@funder.example', 'da na@funder.example', `${'x'.repeat(65)}@funder.example`]) expect(at({ email }), email).toEqual({ [B]: 'email' });
    for (const mobile of ['123456', '1'.repeat(16), '+1415abc0100', '++14155550100', '1.415.555.0100']) expect(at({ mobile }), mobile).toEqual({ [B]: 'mobile' });
  });

  it('no filled row and 201 of them are problems; 200 are sent', () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => row(`fee-${i}`));
    expect(checkFunders([{ feeItemId: A, ...blank }])).toEqual({ ok: false, rows: {}, list: 'none', count: 0 });
    expect(MAX_FUNDERS).toBe(200);
    expect(checkFunders([...many(200), { feeItemId: A, ...blank }])).toMatchObject({ ok: true });
    expect(checkFunders(many(201))).toEqual({ ok: false, rows: {}, list: 'too_many', count: 201 });
  });
});

describe('one key a press (TST-INS-023, T-1813)', () => {
  const pages: Answer = { kind: 'done', pages: [{ feeItemId: A, status: 'collecting', paymentUrl: 'https://pay.example/a' }] };
  const setup = (...answers: (Answer | Error)[]) => {
    const keys: string[] = [];
    let n = 0;
    const deps: CollectDeps = {
      collect: async (_batch, _funders, key) => {
        keys.push(key);
        const a = answers.shift()!;
        if (a instanceof Error) throw a;
        return a;
      },
      newKey: () => `key-${++n}`,
    };
    const kept: Kept = new Map();
    return { keys, press: (rows: Row[] = [row(A)]) => submitCollect(deps, BATCH, rows, kept) };
  };

  it('is kept while the answer is not known, whatever answers in between, and a press after the pages is a new one', async () => {
    const s = setup({ kind: 'unknown' }, new Error('timed out'), { kind: 'refused', why: 'try_again' }, pages, pages);
    expect(await s.press()).toEqual({ kind: 'unknown' });
    expect(await s.press()).toEqual({ kind: 'unknown' });
    expect(await s.press()).toEqual({ kind: 'refused', why: 'try_again' });
    expect(await s.press()).toEqual(pages);
    expect(await s.press()).toEqual(pages);
    expect(s.keys).toEqual(['key-1', 'key-1', 'key-1', 'key-1', 'key-2']);
  });

  it('a refusal settles its press; other contents are another request, and going back finds the unanswered one', async () => {
    const s = setup({ kind: 'refused', why: 'not_due', feeItemId: A }, { kind: 'unknown' }, { kind: 'unknown' }, pages);
    await s.press();
    await s.press();
    await s.press([row(A), row(B)]);
    await s.press([row(A, { mobile: '+14155550100' })]); // the same contact, typed without its punctuation
    expect(s.keys).toEqual(['key-1', 'key-2', 'key-3', 'key-2']);
  });

  it('a problem in the form calls nothing', async () => {
    const s = setup();
    expect(await s.press([row(A, { email: '' })])).toEqual({ kind: 'invalid', rows: { [A]: 'half' }, count: 1 });
    expect(s.keys).toEqual([]);
  });
});

describe('what an answer reads as (TST-INS-023, T-1813)', () => {
  it.each([
    ['KYB does not allow it', problem(404, 'FEATURE_OFF', { kyb: 'needs_more_info', capability: 'us_banking' }), { kind: 'refused', why: 'kyb' }],
    ['the flag is off', problem(404, 'FEATURE_OFF'), { kind: 'refused', why: 'off' }],
    ['the batch is not found', problem(404, 'NOT_FOUND'), { kind: 'refused', why: 'off' }],
    ['a fee is no longer due', problem(409, 'IDEMPOTENCY_CONFLICT', { feeItemId: B }), { kind: 'refused', why: 'not_due', feeItemId: B }],
    ['the fee has a page with another contact', problem(409, 'IDEMPOTENCY_CONFLICT', { feeItemId: B, reason: 'other_contact' }), { kind: 'refused', why: 'other_contact', feeItemId: B }],
    ['a contact is refused', problem(422, 'VALIDATION_FAILED', { feeItemId: B }), { kind: 'refused', why: 'contact', feeItemId: B }],
    ['the request is refused', problem(422, 'VALIDATION_FAILED'), { kind: 'refused', why: 'invalid' }],
    ['another role', problem(403, 'FORBIDDEN'), { kind: 'refused', why: 'forbidden' }],
    ['the session ended', problem(401, 'UNAUTHENTICATED'), { kind: 'refused', why: 'signed_out' }],
    ['too many requests', problem(429, 'RATE_LIMITED'), { kind: 'refused', why: 'try_again' }],
    // The bank's answer could not be read: a conflict that names no fee.
    ['a conflict that names no fee', problem(409, 'IDEMPOTENCY_CONFLICT'), { kind: 'unknown' }],
    ['the provider is not available', problem(503, 'PROVIDER_UNAVAILABLE'), { kind: 'unknown' }],
    // One fee's page is not ready, and whether the others' are made.
    ['one fee has no page yet', problem(503, 'PROVIDER_UNAVAILABLE', { feeItemId: B, linked: 0 }), { kind: 'unknown', waiting: { feeItemId: B, others: false } }],
    ['one fee has no page yet, others do', problem(503, 'PROVIDER_UNAVAILABLE', { feeItemId: B, linked: 2 }), { kind: 'unknown', waiting: { feeItemId: B, others: true } }],
    // The SDK gives a gateway's page the code VALIDATION_FAILED: the status decides.
    ['a gateway answered', problem(502, 'VALIDATION_FAILED'), { kind: 'unknown' }],
    ['a request timeout', problem(408, 'VALIDATION_FAILED'), { kind: 'unknown' }],
    ['a front door refused', problem(403, 'VALIDATION_FAILED'), { kind: 'refused', why: 'try_again' }],
    ['no answer', new TypeError('fetch failed'), { kind: 'unknown' }],
  ])('%s', (_name, e, answer) => {
    expect(answerOfError(e)).toEqual(answer);
  });

  it('a refused fee is named by its member and description; a fee the page does not list is not made up', () => {
    const rows = [owed(A), owed(B, { memberName: 'Ari', description: 'Trip' })];
    expect(noteOf({ kind: 'refused', why: 'not_due', feeItemId: B }, rows)).toEqual({ key: 'usCollect.refused.not_due', vars: { member: 'Ari', description: 'Trip' } });
    expect(noteOf({ kind: 'refused', why: 'other_contact', feeItemId: B }, rows)).toEqual({ key: 'usCollect.refused.other_contact', vars: { member: 'Ari', description: 'Trip' } });
    expect(noteOf({ kind: 'refused', why: 'contact', feeItemId: B }, rows)).toEqual({ key: 'usCollect.refused.contact', vars: { member: 'Ari', description: 'Trip' } });
    expect(noteOf({ kind: 'refused', why: 'not_due', feeItemId: C }, rows)).toEqual({ key: 'usCollect.refused.invalid', vars: {} });
    expect(noteOf({ kind: 'unknown' }, rows)).toEqual({ key: 'usCollect.unknown', vars: {} });
    expect(noteOf({ kind: 'unknown', waiting: { feeItemId: B, others: false } }, rows)).toEqual({ key: 'usCollect.waiting', vars: { member: 'Ari', description: 'Trip' } });
    expect(noteOf({ kind: 'unknown', waiting: { feeItemId: B, others: true } }, rows)).toEqual({ key: 'usCollect.waiting.others', vars: { member: 'Ari', description: 'Trip' } });
    expect(noteOf({ kind: 'unknown', waiting: { feeItemId: C, others: true } }, rows)).toEqual({ key: 'usCollect.unknown', vars: {} });
  });

  it('no sentence about pages that may be out promises less than the five minutes a request keeps its fee', () => {
    for (const key of ['usCollect.unknown', 'usCollect.waiting', 'usCollect.waiting.others'] as const) {
      expect(COPY.en[key]).toContain('five minutes');
      expect(COPY.he[key]).toContain('חמש דקות');
    }
  });

  it('a payment page is a link only when it is https', () => {
    expect(httpsUrl('https://pay.example/a?x=1')).toBe('https://pay.example/a?x=1');
    for (const bad of ['http://pay.example/a', 'javascript:alert(1)', 'data:text/html,x', '//pay.example/a', '/a', '', undefined, 7, 'https://user:pw@pay.example/a', ' java\nscript:alert(1)']) expect(httpsUrl(bad), String(bad)).toBeUndefined();
  });
});

// ---- the pages and the form ---------------------------------------------------------------------------------------

interface Seen { url: string; method: string; headers: Record<string, string>; body: string | undefined; signal: AbortSignal | undefined }
type Reply = { status: number; body: unknown } | 'down';
const seen: Seen[] = [];
let replies: Record<string, Reply[]> = {};
const API = 'http://api.example/v1';
const COLLECT = `/institutions/i1/fee-batches/${BATCH}/us-collection`;
const pathOf = (url: string) => url.slice(API.length).split('?')[0]!;
const fakeFetch = (async (url: unknown, init?: RequestInit) => {
  seen.push({ url: String(url), method: String(init?.method), headers: Object.fromEntries(new Headers(init?.headers).entries()), body: init?.body as string | undefined, signal: init?.signal ?? undefined });
  const list = replies[pathOf(String(url))] ?? [];
  const r = list.length > 1 ? list.shift()! : list[0];
  if (!r) throw new Error(`no reply for ${String(url)}`);
  if (r === 'down') throw new TypeError('fetch failed');
  return new Response(typeof r.body === 'string' ? r.body : JSON.stringify(r.body), { status: r.status });
}) as typeof fetch;
const landingFor = (role: 'admin' | 'finance' | 'staff') => encodeLanding({ kind: 'dashboard', institution: { id: 'i1', name: 'Yeshiva', market: 'IL' }, role, paymentReference: 'ZUZ-7M4QX2HD' });
const calls = (path: string) => seen.filter((s) => pathOf(s.url) === path);
const month = (list: OwedFee[]) => {
  const totals = new Map<string, bigint>();
  for (const o of list) totals.set(o.amount.currency, (totals.get(o.amount.currency) ?? 0n) + BigInt(o.amount.minor));
  return { month: '2026-11', items: [], total: [], owed: list, owedTotal: [...totals].map(([currency, minor]) => ({ minor: minor.toString(), currency })) };
};
const flag = (on: boolean): Reply => ({ status: 200, body: { features: { 'institutions.usBanking': on }, entitlements: {}, membership: null } });
const logs: ReturnType<typeof vi.spyOn>[] = [];

beforeEach(() => {
  seen.length = 0;
  state.landing = landingFor('finance');
  state.access = 'access-tok';
  process.env['CONSOLE_ENVIRONMENT'] = 'local';
  process.env['CONSOLE_API_URL'] = API;
  replies = { '/institutions/i1/collections': [{ status: 200, body: month([owed(A), owed(B, { memberName: 'Ari', usCollection: true }), owed(C, { batchId: 'ils', amount: { minor: '900', currency: 'ILS' } })]) }], '/me/capabilities': [flag(true)] };
  vi.stubGlobal('fetch', fakeFetch);
  for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const) logs.push(vi.spyOn(console, m).mockImplementation(() => {}));
});
afterEach(() => {
  cleanup();
  for (const spy of logs.splice(0)) {
    // Nothing of a contact is logged, by any test here.
    expect(JSON.stringify(spy.mock.calls)).not.toMatch(/funder\.example|4155550100|Dana/);
    spy.mockRestore();
  }
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('the pages (TST-INS-023, T-1813)', () => {
  const collections = async () => renderToStaticMarkup(await CollectionsPage({ searchParams: Promise.resolve({ month: '2026-11' }) }));
  const batchPage = async (batchId = BATCH) => renderToStaticMarkup(await UsCollectPage({ params: Promise.resolve({ batchId }) }));

  it('the collections page links each USD batch for finance and admins while the flag is on, and nothing otherwise', async () => {
    for (const role of ['finance', 'admin'] as const) {
      state.landing = landingFor(role);
      const html = await collections();
      expect(html).toContain(`href="/collections/us/${BATCH}"`);
      expect(html).not.toContain('/collections/us/ils');
      expect(html).toContain('$500.00');
      expect(html).toContain('Tuition &lt;b&gt;');
    }
    expect(calls('/me/capabilities').every((c) => c.signal instanceof AbortSignal)).toBe(true);
    state.landing = landingFor('staff');
    expect(await collections()).not.toContain('/collections/us/');
    state.landing = landingFor('finance');
    for (const r of [flag(false), 'down', { status: 500, body: {} }] as Reply[]) {
      replies['/me/capabilities'] = [r];
      const html = await collections();
      expect(html).not.toContain('/collections/us/');
      expect(html).toContain('collections-owed');
    }
  });

  it('a month with no USD batch does not ask for the flag', async () => {
    replies['/institutions/i1/collections'] = [{ status: 200, body: month([owed(C, { amount: { minor: '900', currency: 'ILS' } })]) }];
    await collections();
    expect(calls('/me/capabilities')).toEqual([]);
  });

  it('the batch page lists its own USD fees as text, with an empty contact each; one with a page says so', async () => {
    const html = await batchPage();
    const doc = new DOMParser().parseFromString(html, 'text/html');
    expect([...doc.querySelectorAll('fieldset')].map((f) => f.getAttribute('data-testid'))).toEqual([`us-row-${A}`, `us-row-${B}`]);
    expect(html).toContain('Noa &lt;i&gt;');
    expect([...doc.querySelectorAll('input')].map((i) => [i.getAttribute('value'), i.getAttribute('autocomplete'), i.getAttribute('name')])).toEqual(Array.from({ length: 6 }, () => ['', 'off', null]));
    expect(doc.querySelector(`[data-testid="us-made-${A}"]`)).toBeNull();
    expect(doc.querySelector(`[data-testid="us-made-${B}"]`)?.textContent).toBe(COPY.en['usCollect.made']);
    // A batch the page does not know, and one billed in shekels.
    for (const other of ['another', 'ils']) expect(await batchPage(other), other).toContain(COPY.en['usCollect.none']);
  });

  it('other staff are sent back; with the flag off or unread the page only says so', async () => {
    state.landing = landingFor('staff');
    await expect(batchPage()).rejects.toThrow('redirect /collections');
    state.landing = landingFor('admin');
    for (const r of [flag(false), 'down'] as Reply[]) {
      replies['/me/capabilities'] = [r];
      const html = await batchPage();
      expect(html).toContain(COPY.en['usCollect.off']);
      expect(html).not.toContain('fieldset');
    }
    expect(calls('/institutions/i1/collections')).toEqual([]);
  });

  it('totals that do not add up show no amount to collect', async () => {
    replies['/institutions/i1/collections'] = [{ status: 200, body: { ...month([owed(A)]), owedTotal: [{ minor: '1', currency: 'USD' }] } }];
    const html = await batchPage();
    expect(html).toContain(COPY.en['collections.mismatch']);
    expect(html).not.toContain('fieldset');
  });
});

describe('the form (TST-INS-023, T-1813)', () => {
  const rows = [owed(A), owed(B, { memberName: 'Ari' })];
  const show = () => render(createElement(Collect, { locale: 'en', batchId: BATCH, rows }));
  const input = (field: string, id: string) => screen.getByTestId(`us-${field}-${id}`) as HTMLInputElement;
  const fill = (id: string, c = contact) => {
    for (const field of ['name', 'email', 'mobile'] as const) fireEvent.change(input(field, id), { target: { value: c[field] } });
  };
  const press = async () => {
    await act(async () => {
      fireEvent.click(screen.getByTestId('us-submit'));
    });
  };
  const note = () => screen.getByTestId('us-note').textContent;
  const made = (paymentUrl = 'https://pay.example/a', status = 'collecting'): Reply => ({ status: 201, body: { batchId: BATCH, items: [{ feeItemId: A, status, paymentUrl }] } });
  const failed = (status: number, code: string, extra: Record<string, unknown> = {}): Reply => ({ status, body: { type: 't', title: 't', status, code, detail: `about ${contact.email}`, ...extra } });

  it('a timeout or a 502 does not read as a failure, the next press is the same request, and then the page is a link to copy', async () => {
    replies[COLLECT] = ['down', { status: 502, body: '<html>Bad gateway</html>' }, made()];
    const writeText = vi.fn(async (_: string) => {});
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    show();
    fill(A);
    await press();
    expect(note()).toBe(COPY.en['usCollect.unknown']);
    await press();
    expect(note()).toBe(COPY.en['usCollect.unknown']);
    await press();
    const c = calls(COLLECT);
    expect(c).toHaveLength(3);
    expect(new Set(c.map((x) => x.headers['idempotency-key'])).size).toBe(1);
    expect(c.map((x) => JSON.parse(x.body!))).toEqual(Array.from({ length: 3 }, () => ({ funders: [{ feeItemId: A, ...sent }] })));
    const link = screen.getByTestId(`us-page-${A}`);
    expect([link.getAttribute('href'), link.getAttribute('target'), link.getAttribute('rel')]).toEqual(['https://pay.example/a', '_blank', 'noopener noreferrer']);
    await act(async () => {
      fireEvent.click(screen.getByTestId(`us-copy-${A}`));
    });
    expect(writeText.mock.calls).toEqual([['https://pay.example/a']]);
    // The same fee and contact again: a new press, the same page.
    await press();
    expect(calls(COLLECT)[3]!.headers['idempotency-key']).not.toBe(c[0]!.headers['idempotency-key']);
    expect(screen.getByTestId(`us-page-${A}`).getAttribute('href')).toBe('https://pay.example/a');
  });

  it('a page that is not https is not a link, and a paid fee says so', async () => {
    replies[COLLECT] = [made('javascript:alert(1)', 'paid')];
    show();
    fill(A);
    await press();
    expect(document.querySelectorAll('a')).toHaveLength(0);
    expect(document.body.innerHTML).not.toContain('javascript:');
    expect(screen.getByTestId(`us-page-bad-${A}`).textContent).toBe(COPY.en['usCollect.page.bad']);
    expect(document.body.textContent).toContain(COPY.en['usCollect.page.paid']);
  });

  it('an answer without pages is not known', async () => {
    for (const body of ['<html>', '{}', 'null', '{"items":[null]}']) {
      replies[COLLECT] = [{ status: 201, body }];
      show();
      fill(A);
      await press();
      expect(note(), body).toBe(COPY.en['usCollect.unknown']);
      cleanup();
    }
  });

  it('a refused fee is named; an account the bank has not approved is told from another refusal by reading the account', async () => {
    replies[COLLECT] = [failed(409, 'IDEMPOTENCY_CONFLICT', { feeItemId: B }), failed(422, 'VALIDATION_FAILED'), failed(422, 'VALIDATION_FAILED'), failed(422, 'VALIDATION_FAILED')];
    replies['/institutions/i1/us-banking'] = [{ status: 200, body: { status: 'pending', moneyOpen: false } }, { status: 200, body: { status: 'approved', moneyOpen: true } }, 'down'];
    show();
    fill(A);
    fill(B);
    await press();
    expect(note()).toBe("Ari's fee (Tuition <b>) is no longer due. Clear that row and press again.");
    expect(calls('/institutions/i1/us-banking')).toEqual([]);
    await press();
    expect(note()).toBe(COPY.en['usCollect.refused.not_approved']);
    await press();
    expect(note()).toBe(COPY.en['usCollect.refused.invalid']);
    await press();
    expect(note()).toBe(COPY.en['usCollect.refused.invalid']);
  });

  it('a fee whose page has another contact is named, every row keeps what was typed, and the press without that row goes through', async () => {
    replies[COLLECT] = [failed(409, 'IDEMPOTENCY_CONFLICT', { feeItemId: B, reason: 'other_contact' }), made()];
    show();
    fill(A);
    fill(B);
    await press();
    expect(note()).toBe("A payment page was already made for Ari's fee (Tuition <b>) with other details. Use the same details or leave that row blank, then press again.");
    for (const id of [A, B]) for (const f of ['name', 'email', 'mobile'] as const) expect(input(f, id).value).toBe(contact[f]);
    fill(B, blank);
    await press();
    expect(calls(COLLECT).map((c) => (JSON.parse(c.body!) as { funders: { feeItemId: string }[] }).funders.map((f) => f.feeItemId))).toEqual([[A, B], [A]]);
    expect(screen.getByTestId(`us-page-${A}`)).toBeTruthy();
    expect(note()).toBe(COPY.en['usCollect.done']);
  });

  it('a fee whose page is not ready is named; the same press again is the same request, and pages made for the others are shown with it', async () => {
    replies[COLLECT] = [failed(503, 'PROVIDER_UNAVAILABLE', { feeItemId: B, linked: 1 }), made()];
    show();
    fill(A);
    fill(B, { ...contact, email: 'ari@funder.example' });
    await press();
    expect(note()).toBe("The payment page for Ari's fee (Tuition <b>) is not ready yet. Pages for the other fees were made: they are shown when you press “Make the payment pages” again. Wait five minutes and press it with the same details, or leave that row blank to see the others now. If it is still not ready, contact Zuz support.");
    await press();
    const c = calls(COLLECT);
    expect(c[1]!.headers['idempotency-key']).toBe(c[0]!.headers['idempotency-key']);
    expect(c[1]!.body).toBe(c[0]!.body);
  });

  it('the development server does not print the arguments of a server action, which hold the contacts', () => {
    expect(nextConfig.logging).toMatchObject({ serverFunctions: false });
  });

  it('a half-filled row is named at the row and nothing is called', async () => {
    show();
    fill(A);
    fireEvent.change(input('name', B), { target: { value: 'Only a name' } });
    await press();
    expect(screen.getByTestId(`us-problem-${B}`).textContent).toBe(COPY.en['usCollect.problem.half']);
    expect(screen.queryByTestId(`us-problem-${A}`)).toBeNull();
    expect(seen).toEqual([]);
  });

  it('both calls have a time limit that ends before the load balancer does', async () => {
    const limit = vi.spyOn(AbortSignal, 'timeout');
    replies[COLLECT] = [failed(422, 'VALIDATION_FAILED')];
    replies['/institutions/i1/us-banking'] = ['down'];
    await actions.collectInUs(BATCH, [{ feeItemId: A, ...sent }], 'key-00000001');
    expect(limit.mock.calls).toEqual([[COLLECT_TIMEOUT_MS], [READ_TIMEOUT_MS]]);
    expect(seen.every((s) => s.signal instanceof AbortSignal)).toBe(true);
    expect(COLLECT_TIMEOUT_MS + READ_TIMEOUT_MS).toBeLessThan(60_000);
  });

  it('a contact is in the one request body and in the fields, and in no answer, URL, header or storage; leaving the page empties it', async () => {
    const stored = vi.spyOn(Storage.prototype, 'setItem');
    const SECRET = /funder\.example|4155550100|Dana/;
    for (const r of [made(), failed(422, 'VALIDATION_FAILED', { feeItemId: A }), failed(503, 'PROVIDER_UNAVAILABLE'), 'down'] as Reply[]) {
      replies[COLLECT] = [r];
      expect(JSON.stringify(await actions.collectInUs(BATCH, [{ feeItemId: A, ...sent }], 'key-00000001'))).not.toMatch(SECRET);
    }
    replies[COLLECT] = [made()];
    show();
    fill(A);
    await press();
    for (const s of seen) expect(JSON.stringify([s.url, s.headers])).not.toMatch(SECRET);
    expect(stored).not.toHaveBeenCalled();
    expect(document.cookie).toBe('');
    expect(window.location.href).not.toMatch(SECRET);
    expect(document.body.textContent).not.toMatch(SECRET);
    expect(input('email', A).value).toBe(contact.email);
    act(() => {
      window.dispatchEvent(new Event('pagehide'));
    });
    for (const f of ['name', 'email', 'mobile']) expect(input(f, A).value).toBe('');
    expect(screen.queryByTestId(`us-page-${A}`)).toBeNull();
  });

  it('a session that ended reads as that', async () => {
    state.access = null;
    show();
    fill(A);
    await press();
    expect(note()).toBe(COPY.en['usCollect.refused.signed_out']);
    expect(seen).toEqual([]);
  });
});
