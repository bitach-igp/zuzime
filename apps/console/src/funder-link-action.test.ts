// TST-INS-030 (T-1413): the `sendFunderLink` server action: the role gate before any call, the key passed through, a refusal returned as data.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ landing: '', access: 'access-tok' as string | null }));

vi.mock('next/headers', () => ({
  headers: async () => ({ get: (n: string) => (n === 'x-zuz-console-landing' ? state.landing : n === 'x-zuz-console-access' ? state.access : null) }),
  cookies: async () => ({ get: () => undefined }),
}));

import { cancelFunderLink, sendFunderLink } from '../app/roster/[memberId]/actions.ts';
import { encodeLanding } from './session.ts';

interface Seen { url: string; method: string; headers: Record<string, string>; body: unknown }
const seen: Seen[] = [];
let reply: { status: number; body: unknown } = { status: 201, body: {} };
const fakeFetch = (async (url: unknown, init?: RequestInit) => {
  seen.push({ url: String(url), method: String(init?.method), headers: Object.fromEntries(new Headers(init?.headers).entries()), body: init?.body });
  return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { 'content-type': 'application/json' } });
}) as typeof fetch;

const landingFor = (role: 'admin' | 'finance' | 'staff') => encodeLanding({ kind: 'dashboard', institution: { id: 'i1', name: 'Yeshiva', market: 'IL' }, role, paymentReference: 'ZUZ-7M4QX2HD' });
const URL_ = 'http://api.example/v1/institutions/i1/members/m1/funder-link';
const EXPIRES = '2026-12-17T09:00:00.000Z';

beforeEach(() => {
  seen.length = 0;
  reply = { status: 201, body: { expiresAt: EXPIRES } };
  state.landing = landingFor('admin');
  state.access = 'access-tok';
  process.env['CONSOLE_ENVIRONMENT'] = 'local';
  process.env['CONSOLE_API_URL'] = 'http://api.example/v1';
  vi.stubGlobal('fetch', fakeFetch);
});

describe('sendFunderLink (T-1376, TST-INS-030)', () => {
  it.each(['finance', 'admin'] as const)('(8) %s: one POST with the key, the bearer, no step-up and no body; 201 answers sent', async (role) => {
    state.landing = landingFor(role);
    const r = await sendFunderLink('m1', 'key-abcdef-1');
    expect(r).toEqual({ ok: true, value: { kind: 'sent', expiresAt: EXPIRES } });
    expect(seen).toHaveLength(1);
    const s = seen[0]!;
    expect(s.method).toBe('POST');
    expect(s.url).toBe(URL_);
    expect(s.headers['idempotency-key']).toBe('key-abcdef-1');
    expect(s.headers['authorization']).toBe('Bearer access-tok');
    expect(s.headers['x-step-up']).toBeUndefined();
    expect(s.body ?? undefined).toBeUndefined();
  });

  const refuse = async (status: number, body: object) => {
    reply = { status, body: { type: 'about:blank', title: 't', status, ...body } };
    return sendFunderLink('m1', 'key-abcdef-1');
  };

  it('(9) a 404 comes back as hidden and a 500 as error, as data, not thrown', async () => {
    expect(await refuse(404, { code: 'NOT_FOUND' })).toEqual({ ok: true, value: { kind: 'hidden' } });
    expect(await refuse(500, { code: 'INTERNAL' })).toEqual({ ok: true, value: { kind: 'error' } });
    expect(seen).toHaveLength(2);
  });

  it('(9) a 409 reason link_open with expiresAt comes back as link_open with that date', async () => {
    expect(await refuse(409, { code: 'IDEMPOTENCY_CONFLICT', reason: 'link_open', expiresAt: EXPIRES })).toEqual({ ok: true, value: { kind: 'link_open', expiresAt: EXPIRES } });
  });

  it('(9) a 422 reason no_parent_email comes back as no_parent_email', async () => {
    expect(await refuse(422, { code: 'VALIDATION_FAILED', reason: 'no_parent_email' })).toEqual({ ok: true, value: { kind: 'no_parent_email' } });
  });

  it('(10) role staff is FORBIDDEN and signed out is UNAUTHENTICATED, both without a request', async () => {
    state.landing = landingFor('staff');
    expect(await sendFunderLink('m1', 'key-abcdef-1')).toEqual({ ok: false, code: 'FORBIDDEN' });
    state.landing = '';
    expect(await sendFunderLink('m1', 'key-abcdef-1')).toEqual({ ok: false, code: 'UNAUTHENTICATED' });
    expect(seen).toHaveLength(0);
  });
});

describe('cancelFunderLink (T-1807, TST-INS-030)', () => {
  const refuse = async (status: number, body: object) => {
    reply = { status, body: { type: 'about:blank', title: 't', status, ...body } };
    return cancelFunderLink('m1');
  };

  it.each(['finance', 'admin'] as const)('%s: one POST to the cancel path of the roster row, no key, step-up or body', async (role) => {
    state.landing = landingFor(role);
    reply = { status: 200, body: { status: 'cancelled' } };
    expect(await cancelFunderLink('m1')).toEqual({ ok: true, value: { kind: 'cancelled' } });
    expect(seen).toHaveLength(1);
    const s = seen[0]!;
    expect(s.method).toBe('POST');
    expect(s.url).toBe(`${URL_}/cancel`);
    expect(s.headers['authorization']).toBe('Bearer access-tok');
    expect(s.headers['idempotency-key']).toBeUndefined();
    expect(s.headers['x-step-up']).toBeUndefined();
    expect(s.body ?? undefined).toBeUndefined();
  });

  it('a 409 reason no_open_link, a 404 and a 500 come back as data', async () => {
    expect(await refuse(409, { code: 'IDEMPOTENCY_CONFLICT', reason: 'no_open_link' })).toEqual({ ok: true, value: { kind: 'no_open_link' } });
    expect(await refuse(404, { code: 'FEATURE_OFF' })).toEqual({ ok: true, value: { kind: 'hidden' } });
    expect(await refuse(500, { code: 'INTERNAL' })).toEqual({ ok: true, value: { kind: 'error' } });
  });

  it('role staff is FORBIDDEN and signed out is UNAUTHENTICATED, both without a request', async () => {
    state.landing = landingFor('staff');
    expect(await cancelFunderLink('m1')).toEqual({ ok: false, code: 'FORBIDDEN' });
    state.landing = '';
    expect(await cancelFunderLink('m1')).toEqual({ ok: false, code: 'UNAUTHENTICATED' });
    expect(seen).toHaveLength(0);
  });
});
