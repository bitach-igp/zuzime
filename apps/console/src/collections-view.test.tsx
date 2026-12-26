// @vitest-environment jsdom
// T-2224 at the screen. TST-INS-006: the bill form when the call to the console's own server fails says it is not confirmed and works again,
// and is closed while it is sent and once the members are billed. TST-INS-023: the collections page and the page of a US batch say how many
// of the owed fees they list when that is fewer than are owed. The buttons drive the real server action over a stubbed `fetch`.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ landing: '', locale: 'en', push: vi.fn() }));
vi.mock('next/headers', () => ({
  headers: async () => ({ get: (n: string) => (n === 'x-zuz-console-landing' ? state.landing : n === 'x-zuz-console-access' ? 'access-tok' : n === 'accept-language' ? state.locale : null) }),
  cookies: async () => ({ get: () => undefined }),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: state.push }),
  redirect: (to: string) => {
    throw new Error(`redirect ${to}`);
  },
}));

import { BillMembers } from '../app/collections/Bill.tsx';
import CollectionsPage from '../app/collections/page.tsx';
import UsCollectPage from '../app/collections/us/[batchId]/page.tsx';
import { WRITE_TIMEOUT_MS } from './api.ts';
import { COPY, t, type Locale } from './i18n.ts';
import { encodeLanding } from './session.ts';

const BATCH = '0190a0a0-0000-7000-8000-0000000000b1';
const OTHER_BATCH = '0190a0a0-0000-7000-8000-0000000000b2';
const usd = (minor: string) => ({ minor, currency: 'USD' as const });
const fee = (feeItemId: string) => ({ feeItemId, memberName: `Member ${feeItemId}`, description: 'Tuition', amount: usd('50000'), dueAt: '2026-11-30', batchId: BATCH });
/** Two fees listed; `count` owed over all, and the total over every one of them. */
const listed = (count: number) => ({ month: '2026-11', items: [], total: [], owed: [fee('f1'), fee('f2')], owedCount: count, owedTotal: [usd(String(50_000 * count))] });

/** What a `fetch` answers for a bill: a reply, no connection, or nothing until the caller gives up. */
type Reply = { status: number; body: unknown } | 'down' | 'silent';
let reply: Reply = 'down';
let collections = listed(2);
let keys: (string | null)[] = [];

beforeEach(() => {
  reply = 'down';
  collections = listed(2);
  keys = [];
  state.locale = 'en';
  state.push.mockReset();
  state.landing = encodeLanding({ kind: 'dashboard', institution: { id: 'i1', name: 'Yeshiva', market: 'US' }, role: 'finance', paymentReference: 'ZUZ-7M4QX2HD' });
  vi.stubEnv('CONSOLE_ENVIRONMENT', 'local');
  vi.stubEnv('CONSOLE_API_URL', 'http://api.example/v1');
  vi.stubGlobal('fetch', (url: unknown, init?: RequestInit) => {
    const json = (status: number, body: unknown) => Promise.resolve(new Response(JSON.stringify(body), { status }));
    if (init?.method === 'GET') {
      if (String(url).includes('/me/capabilities')) return json(200, { features: { 'institutions.usBanking': true }, entitlements: {}, membership: null });
      return json(200, collections);
    }
    keys.push(new Headers(init?.headers).get('idempotency-key'));
    if (reply === 'down') return Promise.reject(new TypeError('fetch failed'));
    if (reply === 'silent') return new Promise<Response>((_done, fail) => init?.signal?.addEventListener('abort', () => fail(init.signal!.reason as Error)));
    return json(reply.status, reply.body);
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const element = (id: string) => screen.getByTestId(id) as HTMLInputElement;
const click = (id: string) =>
  act(async () => {
    fireEvent.click(screen.getByTestId(id));
  });
const fields = () => ['bill-description', 'bill-amountText', 'bill-dueDate'].map((id) => element(id).disabled);
const made: Reply = { status: 201, body: { id: BATCH, dueDate: '2026-12-01' } };

describe.each(['en', 'he'] as const)('the bill form (%s, T-2224, REQ-INS-006, TST-INS-006)', (locale) => {
  const fill = () => {
    render(<BillMembers market="US" today="2026-11-10" locale={locale} />);
    fireEvent.change(screen.getByTestId('bill-description'), { target: { value: 'Tuition' } });
    fireEvent.change(screen.getByTestId('bill-amountText'), { target: { value: '120' } });
    fireEvent.change(screen.getByTestId('bill-dueDate'), { target: { value: '2026-12-01' } });
  };

  it('when the action fails it says the bill is not confirmed, frees the form, and the next press is the same request', async () => {
    fill();
    await click('bill-submit');
    const said = screen.getByTestId('bill-unknown');
    expect(said.textContent).toBe(COPY[locale]['collections.bill.unknown']);
    expect(said.getAttribute('role')).toBe('alert');
    expect(screen.queryByTestId('bill-error')).toBeNull();
    expect(element('bill-submit').disabled).toBe(false);
    expect(fields()).toEqual([false, false, false]);
    reply = made;
    await click('bill-submit');
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBe(keys[0]);
    expect(state.push.mock.calls).toEqual([['/collections?month=2026-12']]);
  });

  it('once the members are billed, a second press while the month opens sends nothing', async () => {
    reply = made;
    fill();
    await click('bill-submit');
    await click('bill-submit');
    expect(keys).toHaveLength(1);
    expect(element('bill-submit').disabled).toBe(true);
    expect(fields()).toEqual([true, true, true]);
  });

  it('the form is closed while it is sent, and open again with no answer', async () => {
    vi.useFakeTimers();
    reply = 'silent';
    fill();
    expect(fields()).toEqual([false, false, false]);
    await click('bill-submit');
    expect(element('bill-submit').disabled).toBe(true);
    expect(fields()).toEqual([true, true, true]);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(WRITE_TIMEOUT_MS);
    });
    expect(element('bill-submit').disabled).toBe(false);
    expect(fields()).toEqual([false, false, false]);
    expect(screen.getByTestId('bill-unknown').textContent).toBe(COPY[locale]['collections.bill.unknown']);
  });

  it('a refused bill shows its own words and frees the form', async () => {
    reply = { status: 403, body: { type: 'about:blank', title: 'FORBIDDEN', status: 403, code: 'FORBIDDEN' } };
    fill();
    await click('bill-submit');
    expect(screen.getByTestId('bill-error').textContent).toBe(COPY[locale]['error.forbidden']);
    expect(element('bill-submit').disabled).toBe(false);
    expect(fields()).toEqual([false, false, false]);
  });
});

describe.each(['en', 'he'] as const)('a partial list of owed fees (%s, T-2224, REQ-INS-023, TST-INS-023)', (locale: Locale) => {
  const parse = (html: string) => new DOMParser().parseFromString(html, 'text/html');
  const byId = (doc: Document, id: string) => doc.querySelector(`[data-testid="${id}"]`);
  const month = async () => parse(renderToStaticMarkup(await CollectionsPage({ searchParams: Promise.resolve({ month: '2026-11' }) })));
  const batch = async (batchId: string) => parse(renderToStaticMarkup(await UsCollectPage({ params: Promise.resolve({ batchId }) })));
  const said = () => t('collections.partial', locale, { shown: 2, count: 5 });
  beforeEach(() => {
    state.locale = locale;
  });

  it('a full list says nothing about its length, on either page', async () => {
    expect(byId(await month(), 'collections-partial')).toBeNull();
    const doc = await batch(BATCH);
    expect(byId(doc, 'collections-partial')).toBeNull();
    expect(doc.querySelectorAll('fieldset')).toHaveLength(2);
    expect((await batch(OTHER_BATCH)).body.textContent).toContain(COPY[locale]['usCollect.none']);
  });

  it('the collections page says how many of how many are shown, above the amounts by student; the owed total covers every fee', async () => {
    collections = listed(5);
    const doc = await month();
    const note = byId(doc, 'collections-partial')!;
    expect(note.textContent).toBe(said());
    expect(note.textContent).toMatch(/2.*5/);
    expect(note.compareDocumentPosition(byId(doc, 'collections-students')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(byId(doc, 'collections-owed-total')!.textContent).toContain('2,500.00');
  });

  it('the page of a batch says it above its rows', async () => {
    collections = listed(5);
    const doc = await batch(BATCH);
    const note = byId(doc, 'collections-partial')!;
    expect(note.textContent).toBe(said());
    expect(note.compareDocumentPosition(doc.querySelector('fieldset')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('a batch with none of its fees listed is not said to have none due', async () => {
    collections = listed(5);
    const doc = await batch(OTHER_BATCH);
    expect(byId(doc, 'collections-partial')!.textContent).toBe(said());
    expect(doc.body.textContent).not.toContain(COPY[locale]['usCollect.none']);
    expect(doc.querySelector('fieldset')).toBeNull();
  });
});
