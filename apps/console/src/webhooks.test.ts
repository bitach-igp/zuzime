// @vitest-environment jsdom
// TST-NOT-002 (T-1827, REQ-NOT-002): the institution console's webhook page. Every staff role reads, admins add, rotate and delete; a
// request keeps its Idempotency-Key until it is answered; an unconfirmed answer never reads as "nothing happened"; a signing secret is
// held by one mounted component, shown once; an address is text, never a link.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ landing: '', locale: 'en', refresh: vi.fn() }));
vi.mock('next/headers', () => ({
  headers: async () => ({ get: (n: string) => (n === 'x-zuz-console-landing' ? state.landing : n === 'x-zuz-console-access' ? 'access-tok' : n === 'accept-language' ? state.locale : null) }),
  cookies: async () => ({ get: () => undefined }),
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: state.refresh }), redirect: (to: string) => { throw new Error(`redirect ${to}`); } }));

import { createWebhook, deleteWebhook, rotateWebhook } from '../app/webhooks/actions.ts';
import WebhooksPage from '../app/webhooks/page.tsx';
import { Endpoints } from '../app/webhooks/Webhooks.tsx';
import { COPY, t } from './i18n.ts';
import { encodeLanding } from './session.ts';
import { attemptLines, checkEndpoint, isRepeat, keyFor, noteOf, submitCreate, submitDelete, submitRotate, type Delivery, type Endpoint, type Kept, type WebhookDeps } from './webhooks.ts';

type Reply = { status: number; body?: unknown; raw?: string } | 'timeout';
const seen: { url: string; method: string; headers: Headers; body: string }[] = [];
let reply: (url: string, method: string) => Reply;
const fakeFetch = (async (url: unknown, init?: RequestInit) => {
  seen.push({ url: String(url), method: String(init?.method), headers: new Headers(init?.headers), body: String(init?.body ?? '') });
  const r = reply(String(url), String(init?.method));
  if (r === 'timeout') throw new TypeError('fetch failed');
  return new Response(r.status === 204 ? null : (r.raw ?? JSON.stringify(r.body)), { status: r.status });
}) as typeof fetch;

const SECRET = 'whsec_dGVzdC1vbmx5LW5vdC1hLXJlYWwtc2VjcmV0';
const URL_ = 'https://hooks.example.com/zuz';
const endpoint: Endpoint = { endpointId: 'ep_1', url: URL_, eventTypes: ['collection.paid'], createdAt: '2026-12-01T09:00:00Z', rotatedAt: '2026-12-02T09:00:00Z' };
const created = { endpointId: 'ep_1', url: URL_, eventTypes: ['collection.paid'], secret: SECRET };
const landing = (role: 'staff' | 'finance' | 'admin') => encodeLanding({ kind: 'dashboard', institution: { id: 'i1', name: 'Yeshiva', market: 'IL' }, role, paymentReference: 'ZUZ-7M4QX2HD' });
const problem = (status: number, code: string, detail?: string): Reply => ({ status, body: { type: 'about:blank', title: code, status, code, ...(detail ? { detail } : {}) } });

beforeEach(() => {
  seen.length = 0;
  state.landing = landing('admin');
  state.locale = 'en';
  state.refresh.mockReset();
  reply = () => ({ status: 201, body: created });
  process.env['CONSOLE_ENVIRONMENT'] = 'local';
  process.env['CONSOLE_API_URL'] = 'http://api.example/v1';
  vi.stubGlobal('fetch', fakeFetch);
  let n = 0;
  vi.stubGlobal('crypto', { randomUUID: () => `key-000000${++n}` });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const patches = () => seen.filter((s) => s.method === 'PATCH');
const deps = (over: Partial<WebhookDeps> = {}): WebhookDeps => ({ create: createWebhook, rotate: rotateWebhook, remove: deleteWebhook, newKey: () => crypto.randomUUID(), ...over });
const draft = { url: URL_, eventTypes: ['collection.paid' as const] };

describe('the webhook model and actions (T-1827)', () => {
  it('refuses a blank or http address and no event type before any call; a valid one is trimmed', async () => {
    expect(checkEndpoint({ url: '  ', eventTypes: ['collection.paid'] })).toEqual({ ok: false, problems: ['blank'] });
    expect(checkEndpoint({ url: 'http://hooks.example.com', eventTypes: ['collection.paid'] })).toEqual({ ok: false, problems: ['https'] });
    expect(checkEndpoint({ url: URL_, eventTypes: [] })).toEqual({ ok: false, problems: ['types'] });
    expect(checkEndpoint({ url: ` ${URL_} `, eventTypes: ['collection.paid'] })).toEqual({ ok: true, body: draft });
    expect(await submitCreate(deps(), { url: '', eventTypes: [] }, new Map())).toEqual({ kind: 'invalid', problems: ['blank', 'types'] });
    expect(seen).toEqual([]);
  });

  it('a retried press uses the same Idempotency-Key until it is answered; another request has its own', async () => {
    const kept = new Map() as Kept;
    reply = () => 'timeout';
    expect((await submitCreate(deps(), draft, kept)).kind).toBe('unknown');
    reply = () => problem(401, 'UNAUTHENTICATED');
    await submitCreate(deps(), draft, kept);
    reply = () => ({ status: 201, body: created });
    expect(await submitCreate(deps(), draft, kept)).toEqual({ kind: 'done', value: { secret: SECRET, url: URL_ } });
    await submitCreate(deps(), draft, kept);
    expect(seen.map((s) => s.headers.get('idempotency-key'))).toEqual(['key-0000001', 'key-0000001', 'key-0000001', 'key-0000002']);
    expect(keyFor(new Map([['a', { key: 'k-a', unclear: false }]]), 'b', () => 'k-b')).toBe('k-b');
  });

  it('a key the API holds for something else is dropped: the next press is a new request', async () => {
    const kept = new Map() as Kept;
    reply = () => problem(409, 'IDEMPOTENCY_CONFLICT');
    await submitCreate(deps(), draft, kept);
    await submitCreate(deps(), draft, kept);
    expect(seen.map((s) => s.headers.get('idempotency-key'))).toEqual(['key-0000001', 'key-0000002']);
  });

  it('a changed form is a new request with its own key', async () => {
    const kept = new Map() as Kept;
    reply = () => 'timeout';
    await submitCreate(deps(), draft, kept);
    await submitCreate(deps(), { url: URL_, eventTypes: ['member.onboarded'] }, kept);
    await submitCreate(deps(), { url: `${URL_}/two`, eventTypes: ['collection.paid'] }, kept);
    expect(new Set(seen.map((s) => s.headers.get('idempotency-key'))).size).toBe(3);
  });

  it.each([
    ['a delete that succeeded', { status: 204 }, URL_, true],
    ['a delete with no answer', 'timeout', URL_, true],
    ['a delete answered 503', problem(503, 'PROVIDER_UNAVAILABLE'), URL_, true],
    ['a delete that was refused', problem(403, 'FORBIDDEN'), URL_, false],
    ['a delete of an endpoint that is gone already', problem(404, 'NOT_FOUND'), URL_, true],
    ['a delete of another address', { status: 204 }, 'https://other.example.com/zuz', false],
    ['a delete of the address as the API writes it', { status: 204 }, 'https://hooks.example.com/', true],
  ] as const)('%s: the kept add key is dropped only for the deleted address', async (_n, answered, listed, dropped) => {
    const kept: Kept = new Map();
    const typed = { url: listed === 'https://hooks.example.com/' ? 'https://HOOKS.example.com' : URL_, eventTypes: draft.eventTypes };
    reply = (_u, m) => (m === 'DELETE' ? (answered as Reply) : 'timeout');
    await submitCreate(deps(), typed, kept);
    await submitDelete(deps(), { endpointId: 'ep_1', url: listed }, kept);
    await submitCreate(deps(), typed, kept);
    const keys = seen.filter((s) => s.method === 'POST').map((s) => s.headers.get('idempotency-key'));
    expect(keys[0] === keys[1]).toBe(!dropped);
  });

  it('a delete leaves a kept rotate key', async () => {
    const kept: Kept = new Map();
    reply = (_u, m) => (m === 'DELETE' ? { status: 204 } : 'timeout');
    await submitRotate(deps(), 'ep_1', kept);
    await submitDelete(deps(), endpoint, kept);
    expect(isRepeat(kept, 'ep_1')).toBe(true);
  });

  it('only a press that follows an unconfirmed one is a repeat, and its answer says it is from an earlier request', async () => {
    const kept: Kept = new Map();
    reply = () => problem(401, 'UNAUTHENTICATED');
    await submitRotate(deps(), 'ep_1', kept);
    expect(isRepeat(kept, 'ep_1')).toBe(false);
    reply = () => ({ status: 200, body: created });
    expect(await submitRotate(deps(), 'ep_1', kept)).toEqual({ kind: 'done', value: { secret: SECRET, url: URL_ } });
    reply = () => 'timeout';
    await submitRotate(deps(), 'ep_1', kept);
    reply = () => problem(401, 'UNAUTHENTICATED');
    await submitRotate(deps(), 'ep_1', kept);
    expect(isRepeat(kept, 'ep_1')).toBe(true);
    reply = () => ({ status: 200, body: created });
    expect(await submitRotate(deps(), 'ep_1', kept)).toEqual({ kind: 'done', value: { secret: SECRET, url: URL_, earlier: true } });
    expect(isRepeat(kept, 'ep_1')).toBe(false);
  });

  it('a delivery to an endpoint no longer listed does not promise a retry', () => {
    const a = (endpointId: string, status: 'failed' | 'succeeded' | 'pending', nextRetryAt?: string) => ({ attemptId: endpointId, messageId: 'm', endpointId, attemptNumber: 1, status, at: '2026-12-01T09:00:00Z', ...(nextRetryAt ? { nextRetryAt } : {}) });
    const lines = attemptLines([a('gone', 'failed', '2026-12-01T09:05:00Z'), a('gone2', 'pending'), a('gone3', 'succeeded'), a('ep_1', 'failed', '2026-12-01T09:05:00Z')], [endpoint], Date.parse('2026-12-01T09:00:00Z'));
    expect(lines.map((l) => [l.key, l.retryAt])).toEqual([
      ['webhooks.attempt.removed', undefined],
      ['webhooks.attempt.unknown', undefined],
      ['webhooks.attempt.sent', undefined],
      ['webhooks.attempt.retrying', '2026-12-01T09:05:00Z'],
    ]);
  });

  it('an unconfirmed rotate keeps its key while another endpoint is rotated', async () => {
    const kept = new Map() as Kept;
    reply = (url) => (url.endsWith('ep_1') ? 'timeout' : { status: 200, body: created });
    await submitRotate(deps(), 'ep_1', kept);
    await submitRotate(deps(), 'ep_2', kept);
    await submitRotate(deps(), 'ep_1', kept);
    expect(patches().map((s) => [s.method, s.headers.get('idempotency-key'), s.body])).toEqual([
      ['PATCH', 'key-0000001', '{"rotateSecret":true}'],
      ['PATCH', 'key-0000002', '{"rotateSecret":true}'],
      ['PATCH', 'key-0000001', '{"rotateSecret":true}'],
    ]);
  });

  it.each([
    ['conflict', problem(409, 'IDEMPOTENCY_CONFLICT'), { kind: 'refused', code: 'IDEMPOTENCY_CONFLICT' }, 'webhooks.conflict'],
    ['invalid', problem(422, 'VALIDATION_FAILED', 'Endpoint must be a public host name'), { kind: 'refused', code: 'VALIDATION_FAILED', reason: 'Endpoint must be a public host name' }, 'webhooks.invalid'],
    ['forbidden', problem(403, 'FORBIDDEN', 'Only institution admins'), { kind: 'refused', code: 'FORBIDDEN' }, 'webhooks.forbidden'],
    ['off', problem(404, 'FEATURE_OFF'), { kind: 'refused', code: 'FEATURE_OFF' }, 'webhooks.off'],
    ['outage', problem(503, 'PROVIDER_UNAVAILABLE'), { kind: 'unknown' }, 'webhooks.unknown.create'],
    ['a gateway page', { status: 504, raw: '<html>timeout</html>' }, { kind: 'unknown' }, 'webhooks.unknown.create'],
    ['an unreadable success', { status: 201, raw: `{"secret":"${SECRET}` }, { kind: 'unknown' }, 'webhooks.unknown.create'],
    ['no answer', 'timeout', { kind: 'unknown' }, 'webhooks.unknown.create'],
  ] as const)('create: %s', async (_n, r, outcome, key) => {
    reply = () => r as Reply;
    const got = await createWebhook(draft, 'key-abcdef-1');
    expect(got).toEqual(outcome);
    expect(noteOf('create', got as Exclude<typeof got, { kind: 'done' }>).key).toBe(key);
  });

  it('a server action that does not answer reads as unconfirmed', async () => {
    const lost = async (): Promise<never> => {
      throw new Error('network');
    };
    const d = deps({ create: lost, rotate: lost, remove: lost });
    expect((await submitCreate(d, draft, new Map())).kind).toBe('unknown');
    expect((await submitRotate(d, 'ep_1', new Map())).kind).toBe('unknown');
    expect((await submitDelete(d, endpoint, new Map())).kind).toBe('unknown');
  });

  it('rotate answers the secret and how long the previous one verifies; delete answers without one', async () => {
    reply = (_u, m) => (m === 'DELETE' ? { status: 204 } : { status: 200, body: { ...created, previousSecretValidUntil: '2026-12-23T09:00:00Z' } });
    expect(await rotateWebhook('ep_1', 'key-abcdef-1')).toEqual({ kind: 'done', value: { secret: SECRET, url: URL_, previousUntil: '2026-12-23T09:00:00Z' } });
    expect(await deleteWebhook('ep_1')).toEqual({ kind: 'done', value: true });
    expect(seen.at(-1)!.url).toBe('http://api.example/v1/institutions/i1/webhook-endpoints/ep_1');
    reply = () => problem(404, 'NOT_FOUND');
    expect(noteOf('delete', (await deleteWebhook('ep_1')) as { kind: 'refused'; code: string }).key).toBe('webhooks.gone');
  });

  it('a delivery reads as sent, retrying with its time, or given up, endpoint by endpoint', () => {
    const at = '2026-12-01T09:00:00Z';
    const a = (endpointId: string, attemptNumber: number, status: 'failed' | 'succeeded' | 'exhausted' | 'pending', nextRetryAt?: string) => ({ attemptId: `${endpointId}-${attemptNumber}`, messageId: 'm', endpointId, attemptNumber, status, at, ...(nextRetryAt ? { nextRetryAt } : {}) });
    const attempts = [a('e1', 1, 'exhausted', at), a('e1', 2, 'succeeded'), a('e2', 1, 'failed', '2026-12-01T09:05:00Z'), a('e3', 7, 'exhausted'), a('e4', 1, 'pending')];
    expect(attemptLines(attempts, undefined, Date.parse(at)).map((l) => [l.attempt.attemptId, l.key, l.retryAt])).toEqual([
      ['e1-1', 'webhooks.attempt.failed', undefined],
      ['e1-2', 'webhooks.attempt.sent', undefined],
      ['e2-1', 'webhooks.attempt.retrying', '2026-12-01T09:05:00Z'],
      ['e3-7', 'webhooks.attempt.givenUp', undefined],
      ['e4-1', 'webhooks.attempt.pending', undefined],
    ]);
  });
});

describe('a pending attempt (T-1825)', () => {
  const at = '2026-12-01T09:00:00Z';
  const a = (attemptNumber: number, status: 'pending' | 'succeeded', endpointId = 'ep_1') => ({ attemptId: `${endpointId}-${attemptNumber}`, messageId: 'm', endpointId, attemptNumber, status, at });
  const keys = (attempts: ReturnType<typeof a>[], after: number) => attemptLines(attempts, undefined, Date.parse(at) + after).map((l) => l.key);

  it('waits for ten minutes, and past them its outcome is not known', () => {
    expect(keys([a(1, 'pending')], 10 * 60_000)).toEqual(['webhooks.attempt.pending']);
    expect(keys([a(1, 'pending')], 10 * 60_000 + 1)).toEqual(['webhooks.attempt.unknown']);
  });

  it('followed by another attempt to its endpoint, its outcome is not known, whatever its age', () => {
    expect(keys([a(1, 'pending'), a(2, 'succeeded')], 0)).toEqual(['webhooks.attempt.unknown', 'webhooks.attempt.sent']);
    expect(keys([a(1, 'pending'), a(2, 'succeeded', 'ep_2')], 0)).toEqual(['webhooks.attempt.pending', 'webhooks.attempt.sent']);
  });

  it('reads as outcome not known, with no word of failure', () => {
    expect(t('webhooks.attempt.unknown', 'en')).toBe('outcome not known');
  });

  it('the page measures the age against the present time', async () => {
    reply = (url) => ({ status: 200, body: { items: url.endsWith('deliveries') ? [{ ...delivery, attempts: [{ ...delivery.attempts[0]!, status: 'pending', nextRetryAt: undefined, responseStatus: undefined, at: new Date(Date.now() - 3_600_000).toISOString() }] }] : [endpoint] } });
    expect((await pageHtml()).text).toContain('outcome not known');
  });
});

const delivery: Delivery = { messageId: 'msg_1', eventType: 'collection.paid', sentAt: '2026-12-01T09:00:00Z', attempts: [{ attemptId: 'att_1', messageId: 'msg_1', endpointId: 'ep_1', attemptNumber: 1, status: 'failed', responseStatus: 500, at: '2026-12-01T09:00:00Z', nextRetryAt: '2026-12-01T09:05:00Z' }] };
const lists = (url: string): Reply => ({ status: 200, body: { items: url.endsWith('deliveries') ? [delivery] : [endpoint] } });
const pageHtml = async () => {
  const doc = new DOMParser().parseFromString(renderToStaticMarkup(await WebhooksPage()), 'text/html');
  const has = (id: string) => doc.querySelector(`[data-testid="${id}"]`) !== null;
  return { doc, has, text: doc.body.textContent ?? '' };
};

describe('the webhook page (T-1827)', () => {
  it.each(['staff', 'finance', 'admin'] as const)('%s reads the endpoints and deliveries; only an admin is offered add, rotate and delete', async (role) => {
    state.landing = landing(role);
    reply = lists;
    const p = await pageHtml();
    expect(p.text).toContain(URL_);
    expect(p.text).toContain('500');
    expect(p.text).toContain(COPY.en['webhooks.attempt.retrying'].split('{')[0]!);
    expect(p.has('webhook-add')).toBe(role === 'admin');
    expect(p.has('webhook-rotate-ep_1')).toBe(role === 'admin');
    expect(p.has('webhook-delete-ep_1')).toBe(role === 'admin');
    expect(p.doc.querySelectorAll('a')).toHaveLength(0);
    expect([...p.doc.querySelectorAll('bdi[dir="ltr"]')].map((e) => e.textContent)).toContain(URL_);
  });

  it.each(['en', 'he'] as const)('with the flag off the page says so and shows nothing else (%s)', async (locale) => {
    state.locale = locale;
    reply = () => problem(404, 'FEATURE_OFF');
    const p = await pageHtml();
    expect(p.text).toBe(COPY[locale]['webhooks.off']);
    expect(p.doc.querySelectorAll('button,input')).toHaveLength(0);
  });

  it('a list that cannot be read is said to be unavailable, not empty', async () => {
    reply = () => 'timeout';
    const p = await pageHtml();
    expect(p.has('webhooks-unavailable')).toBe(true);
    expect(p.has('deliveries-unavailable')).toBe(true);
    expect(p.text).not.toContain(COPY.en['webhooks.none']);
  });

  const click = async (id: string) => {
    await act(async () => {
      fireEvent.click(screen.getByTestId(id));
    });
  };
  const view = (items: Endpoint[] | undefined = [endpoint]) => createElement(Endpoints, { locale: 'en', admin: true, endpoints: items });
  const add = async () => {
    fireEvent.change(screen.getByTestId('webhook-url'), { target: { value: URL_ } });
    fireEvent.click(screen.getByTestId('webhook-type-collection.paid'));
    await click('webhook-add');
  };

  it('shows the secret once after adding, keeps it while the list cannot be read, and drops it when done or left', async () => {
    const stores = vi.spyOn(Storage.prototype, 'setItem');
    const logs = [vi.spyOn(console, 'log'), vi.spyOn(console, 'error'), vi.spyOn(console, 'warn')];
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const r = render(view());
    await add();
    expect(screen.getByTestId('webhook-secret').textContent).toBe(SECRET);
    expect(document.body.textContent).toContain(COPY.en['webhooks.secret.once']);
    expect(state.refresh).not.toHaveBeenCalled();
    expect((screen.getByTestId('webhook-add') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId('webhook-rotate-ep_1') as HTMLButtonElement).disabled).toBe(true);
    await click('webhook-copy');
    expect(writeText).toHaveBeenCalledWith(SECRET);
    r.rerender(view(undefined));
    expect(screen.getByTestId('webhook-secret').textContent).toBe(SECRET);
    await click('webhook-secret-done');
    expect(document.body.innerHTML).not.toContain(SECRET);
    expect(state.refresh).toHaveBeenCalledTimes(1);

    r.rerender(view());
    reply = () => ({ status: 200, body: { ...created, previousSecretValidUntil: '2026-12-23T09:00:00Z' } });
    await click('webhook-rotate-ep_1');
    await click('webhook-rotate-yes-ep_1');
    expect(screen.getByTestId('webhook-secret').textContent).toBe(SECRET);
    expect(screen.getByTestId('webhook-previous')).toBeTruthy();
    await act(async () => {
      window.dispatchEvent(new Event('pagehide'));
    });
    expect(document.body.innerHTML).not.toContain(SECRET);
    r.unmount();
    render(view());
    expect(document.body.innerHTML).not.toContain(SECRET);
    expect(stores).not.toHaveBeenCalled();
    expect(document.cookie + window.location.href).not.toContain(SECRET);
    for (const l of logs) expect(JSON.stringify(l.mock.calls)).not.toContain(SECRET);
    vi.restoreAllMocks();
  });

  it('a refused address shows the API\'s reason beside the field; a lost answer says it is not confirmed', async () => {
    render(view());
    reply = () => problem(422, 'VALIDATION_FAILED', 'Endpoint must be a public host name');
    await add();
    expect(screen.getByTestId('webhook-url-problem').textContent).toContain('Endpoint must be a public host name');
    reply = () => 'timeout';
    await click('webhook-add');
    expect(screen.getByTestId('webhook-add-note').textContent).toBe(COPY.en['webhooks.unknown.create']);
    expect(screen.queryByTestId('webhook-url-problem')).toBeNull();
    expect(state.refresh).toHaveBeenCalledTimes(1);
  });

  const rotate = async () => {
    await click('webhook-rotate-ep_1');
    await click('webhook-rotate-yes-ep_1');
  };
  const asked = () => screen.getByTestId('webhook-rotate-ask-ep_1').textContent;

  it('rotate calls nothing before it is confirmed; a first press states the 24 hours and its answer has no note', async () => {
    reply = () => ({ status: 200, body: created });
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-22T09:00:00Z'));
    render(view());
    await click('webhook-rotate-ep_1');
    const until = new Date('2026-12-23T09:00:00Z').toLocaleString('en-US', { timeZone: 'Asia/Jerusalem', dateStyle: 'medium', timeStyle: 'short' });
    expect(asked()).toBe(t('webhooks.rotate.confirm', 'en', { time: until }));
    expect(asked()).toContain('Dec 23, 2026');
    await click('webhook-rotate-no-ep_1');
    expect(screen.queryByTestId('webhook-rotate-ask-ep_1')).toBeNull();
    expect(seen).toEqual([]);
    await rotate();
    expect(seen.map((s) => s.method)).toEqual(['PATCH']);
    expect(screen.getByTestId('webhook-secret').textContent).toBe(SECRET);
    expect(screen.queryByTestId('webhook-earlier')).toBeNull();
    vi.restoreAllMocks();
  });

  it('two unconfirmed presses and then an answer: the secret is shown with the note, under one key', async () => {
    // As the API: a repeated request answers the first one's secret, and each call moves the last rotation shown in the list.
    let lost = 2;
    let calls = 0;
    reply = (_u, m) => {
      if (m === 'GET') return { status: 200, body: { items: [{ ...endpoint, rotatedAt: new Date(Date.parse('2026-12-22T09:00:00Z') + calls * 600_000).toISOString() }] } };
      calls += 1;
      return lost-- > 0 ? 'timeout' : { status: 200, body: { ...created, previousSecretValidUntil: '2026-12-23T09:00:00Z' } };
    };
    render(view());
    await rotate();
    await click('webhook-rotate-ep_1');
    expect(asked()).toBe(COPY.en['webhooks.rotate.again']);
    await click('webhook-rotate-yes-ep_1');
    await rotate();
    expect(screen.getByTestId('webhook-secret').textContent).toBe(SECRET);
    expect(screen.getByTestId('webhook-earlier').textContent).toBe(COPY.en['webhooks.secret.earlier']);
    expect(new Set(patches().map((s) => s.headers.get('idempotency-key'))).size).toBe(1);
    expect(patches()).toHaveLength(3);
    await click('webhook-secret-done');
    await click('webhook-rotate-ep_1');
    expect(asked()).toContain('24 hours');
  });

  it('a copy that fails says so', async () => {
    vi.stubGlobal('navigator', { clipboard: { writeText: vi.fn().mockRejectedValue(new Error('denied')) } });
    render(view());
    await add();
    await click('webhook-copy');
    expect(document.body.textContent).toContain(COPY.en['webhooks.secret.copyFailed']);
    expect(document.body.textContent).not.toContain(COPY.en['webhooks.secret.copied']);
  });

  it('unmounting alone drops the secret', async () => {
    const first = render(view());
    await add();
    expect(screen.getByTestId('webhook-secret')).toBeTruthy();
    first.unmount();
    render(view());
    expect(screen.queryByTestId('webhook-secret')).toBeNull();
    expect(document.body.innerHTML).not.toContain(SECRET);
  });

  it('the form and the row buttons are locked while a call is out', async () => {
    let answer!: (r: Response) => void;
    vi.stubGlobal('fetch', () => new Promise<Response>((r) => (answer = r)));
    render(view());
    await add();
    for (const id of ['webhook-url', 'webhook-add', 'webhook-rotate-ep_1', 'webhook-delete-ep_1']) expect((screen.getByTestId(id) as HTMLButtonElement).disabled, id).toBe(true);
    expect((screen.getByTestId('webhook-type-collection.paid').closest('fieldset') as HTMLFieldSetElement).disabled).toBe(true);
    await act(async () => {
      answer(new Response('{}', { status: 503 }));
    });
    expect((screen.getByTestId('webhook-add') as HTMLButtonElement).disabled).toBe(false);
  });

  it('delete calls nothing before it is confirmed', async () => {
    reply = () => ({ status: 204 });
    render(view());
    await click('webhook-delete-ep_1');
    await click('webhook-keep-ep_1');
    await click('webhook-delete-ep_1');
    expect(seen).toEqual([]);
    await click('webhook-confirm-ep_1');
    expect(seen.map((s) => s.method)).toEqual(['DELETE']);
    expect(state.refresh).toHaveBeenCalledTimes(1);
  });
});
