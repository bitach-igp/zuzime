// T-0120: the SDK binding sends this install's device id with both steps of every passkey ceremony, and
// the enrolment's purpose, so the server can key the challenge, the device row and later refreshes by it.
import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import { createClient } from '@zuz/sdk';
import { money } from '@zuz/domain';
import { definiteRefusal, errorIs, problemMoney, problemOf, SEND_CALL_TIMEOUT_MS, SendNotStarted, sdkApi, surfaceOn } from './api.ts';
import { COPY, t as copy, type CopyKey } from './i18n.ts';
import { PasskeyCancelled } from './passkeys.ts';
import { memorySession } from './session.ts';

const unused = () => Promise.reject(new Error('not used'));

function bound() {
  const bodies: { path: string; body: Record<string, unknown> }[] = [];
  const fetch = (async (url: URL, init?: RequestInit) => {
    bodies.push({ path: new URL(url).pathname, body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> });
    return new Response(JSON.stringify({ options: { challenge: 'c' } }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof globalThis.fetch;
  const client = createClient({ baseUrl: 'http://localhost:3000/v1', fetch });
  const api = sdkApi(client, memorySession('install-7f3a'), { esim: { usage: unused }, concierge: { start: unused } } as unknown as Parameters<typeof sdkApi>[2]);
  return { api, bodies };
}

describe('passkey binding (T-0120)', () => {
  it('sends the install id and the purpose on both registration steps', async () => {
    const { api, bodies } = bound();
    await api.auth.registerPasskey({ purpose: 'recovery', deviceName: 'Pixel' });
    await api.auth.registerPasskey({ purpose: 'recovery', response: { id: 'r' } });
    expect(bodies.map((b) => b.body)).toEqual([
      { deviceId: 'install-7f3a', purpose: 'recovery', deviceName: 'Pixel' },
      { deviceId: 'install-7f3a', purpose: 'recovery', response: { id: 'r' } },
    ]);
  });

  it('adds a referral code only when one is given (T-1110)', async () => {
    const { api, bodies } = bound();
    await api.auth.registerPasskey({ purpose: 'register', response: { id: 'r' }, referralCode: 'ABCD2345' });
    await api.auth.registerPasskey({ purpose: 'register', response: { id: 'r' } });
    await api.auth.registerPasskey({ purpose: 'register', response: { id: 'r' }, referralCode: '' });
    expect(bodies.map((b) => b.body['referralCode'])).toEqual(['ABCD2345', undefined, undefined]);
  });

  it('sends the install id on both sign-in steps', async () => {
    const { api, bodies } = bound();
    await api.auth.authenticatePasskey({});
    await api.auth.authenticatePasskey({ response: { id: 'a' } });
    expect(bodies).toEqual([
      { path: '/v1/auth/passkeys/authenticate', body: { deviceId: 'install-7f3a' } },
      { path: '/v1/auth/passkeys/authenticate', body: { deviceId: 'install-7f3a', response: { id: 'a' } } },
    ]);
  });
});

describe('browser sign-in binding (T-1919, TST-AUTH-004)', () => {
  it('reads the providers, and sends the install id with the start and with the exchange', async () => {
    const seen: { method: string; path: string; body: unknown; headers: Headers }[] = [];
    const fetch = (async (url: URL, init?: RequestInit) => {
      seen.push({ method: init?.method ?? 'GET', path: new URL(url).pathname + new URL(url).search, body: init?.body ? JSON.parse(String(init.body)) : undefined, headers: new Headers(init?.headers) });
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof globalThis.fetch;
    const api = sdkApi(createClient({ baseUrl: 'http://localhost:3000/v1', fetch }), memorySession('install-7f3a'), { esim: { usage: unused } } as unknown as Parameters<typeof sdkApi>[2]);
    await api.social.providers();
    await api.social.start({ provider: 'apple', challenge: 'C' });
    await api.social.exchange({ code: 'K', verifier: 'V' });
    expect(seen.map(({ method, path, body }) => ({ method, path, body }))).toEqual([
      { method: 'GET', path: '/v1/auth/social/providers', body: undefined },
      { method: 'POST', path: '/v1/auth/social/start', body: { provider: 'apple', deviceId: 'install-7f3a', challenge: 'C' } },
      { method: 'POST', path: '/v1/auth/social/exchange', body: { code: 'K', verifier: 'V', deviceId: 'install-7f3a' } },
    ]);
    for (const { headers } of seen) for (const h of ['x-step-up', 'idempotency-key']) expect(headers.has(h), h).toBe(false);
  });
});

describe('sign-in methods binding (T-1920, TST-AUTH-013)', () => {
  it('the four calls use the contract paths, with the step-up token on the start and the removal only', async () => {
    const seen: { method: string; path: string; body: unknown; headers: Headers }[] = [];
    const fetch = (async (url: URL, init?: RequestInit) => {
      seen.push({ method: init?.method ?? 'GET', path: new URL(url).pathname + new URL(url).search, body: init?.body ? JSON.parse(String(init.body)) : undefined, headers: new Headers(init?.headers) });
      return init?.method === 'DELETE' ? new Response(null, { status: 204 }) : new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof globalThis.fetch;
    const client = createClient({ baseUrl: 'http://localhost:3000/v1', fetch, getAccessToken: () => 'access', getStepUpToken: () => 'step-up' });
    const api = sdkApi(client, memorySession('install-7f3a'), { esim: { usage: unused } } as unknown as Parameters<typeof sdkApi>[2]);
    await api.signInMethods.list();
    await api.signInMethods.start({ provider: 'google', challenge: 'C' });
    await api.signInMethods.complete({ code: 'K', verifier: 'V' });
    expect(await api.signInMethods.remove('apple')).toBeUndefined();
    expect(seen.map(({ method, path, body }) => ({ method, path, body }))).toEqual([
      { method: 'GET', path: '/v1/me/sign-in-methods', body: undefined },
      { method: 'POST', path: '/v1/me/social-links', body: { provider: 'google', challenge: 'C' } },
      { method: 'POST', path: '/v1/me/social-links/complete', body: { code: 'K', verifier: 'V' } },
      { method: 'DELETE', path: '/v1/me/social-links/apple', body: undefined },
    ]);
    expect(seen.map(({ headers }) => headers.get('x-step-up'))).toEqual([null, 'step-up', null, 'step-up']);
    for (const { headers } of seen) expect([headers.get('authorization'), headers.has('idempotency-key')]).toEqual(['Bearer access', false]);
  });
});

describe('passkeys and devices binding (T-1746, REQ-AUTH-006, REQ-AUTH-007)', () => {
  it('the four calls use the contract paths, and only the two removals ask for a step-up', async () => {
    const seen: { op: string; body: unknown; headers: Headers }[] = [];
    let stepUps = 0;
    const fetch = (async (url: URL, init?: RequestInit) => {
      seen.push({ op: `${init?.method} ${new URL(url).pathname}${new URL(url).search}`, body: init?.body, headers: new Headers(init?.headers) });
      return init?.method === 'DELETE' ? new Response(null, { status: 204 }) : new Response('{"items":[]}', { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof globalThis.fetch;
    const client = createClient({ baseUrl: 'http://localhost:3000/v1', fetch, getAccessToken: () => 'access', getStepUpToken: () => `step-up-${(stepUps += 1)}` });
    const api = sdkApi(client, memorySession('install-7f3a'), { esim: { usage: unused } } as unknown as Parameters<typeof sdkApi>[2]).passkeysAndDevices;
    expect(await api.passkeys()).toEqual({ items: [] });
    expect(await api.devices()).toEqual({ items: [] });
    expect(stepUps).toBe(0);
    expect(await api.removePasskey('-_a1b2')).toBeUndefined();
    // The list gives a device named by dots as `%2E%2E`; it goes back as given, encoded as one path segment.
    expect(await api.removeDevice('%2E%2E')).toBeUndefined();
    expect(await api.removeDevice('a/b?c')).toBeUndefined();
    expect(seen.map(({ op }) => op)).toEqual(['GET /v1/me/passkeys', 'GET /v1/me/devices', 'DELETE /v1/me/passkeys/-_a1b2', 'DELETE /v1/me/devices/%252E%252E', 'DELETE /v1/me/devices/a%2Fb%3Fc']);
    expect(seen.map(({ headers }) => headers.get('x-step-up'))).toEqual([null, null, 'step-up-1', 'step-up-2', 'step-up-3']);
    for (const { headers, body } of seen) expect([headers.get('authorization'), headers.has('idempotency-key'), body]).toEqual(['Bearer access', false, undefined]);
  });
});

describe('adding a passkey binding (T-1747, REQ-AUTH-006)', () => {
  const token = (member: string, n = 1) => `h.${btoa(JSON.stringify({ sub: member, n }))}.s`;
  const pair = (accessToken: string) => ({ accessToken, refreshToken: 'r', accessExpiresAt: '2030-01-01T00:00:00Z' });
  function setup(renew?: (s: ReturnType<typeof memorySession>) => void) {
    const seen: { path: string; body: unknown; auth: string | null; stepUp: string | null }[] = [];
    let taps = 0;
    const fetch = (async (url: URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      seen.push({ path: new URL(url).pathname, body, auth: headers.get('authorization'), stepUp: headers.get('x-step-up') });
      return new Response(JSON.stringify(body['response'] ? { credentialId: 'x', tokens: pair('new') } : { options: { challenge: 'c' } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof globalThis.fetch;
    const make = (getAccessToken: () => string | undefined, stepUpToken?: string) => createClient({ baseUrl: 'http://localhost:3000/v1', fetch, getAccessToken, ...(stepUpToken ? { getStepUpToken: () => stepUpToken } : {}) });
    const session = memorySession('install-7f3a');
    session.signIn(pair(token('m1')));
    const api = sdkApi(make(() => session.accessToken() ?? session.otpSession()), session, { clientFor: (t: string, su?: string) => make(() => t, su), stepUp: async () => `tap-${(taps += 1)}`, ...(renew ? { renew: async () => renew(session) } : {}) } as unknown as Parameters<typeof sdkApi>[2]);
    return { api, session, seen, taps: () => taps };
  }

  it('one attempt is one step-up on both requests, with the member\'s own token; the next attempt takes another', async () => {
    const { api, session, seen } = setup();
    for (const tap of ['tap-1', 'tap-2']) {
      seen.length = 0;
      const { options, store } = await api.passkeysAndDevices.startPasskey('m1', 'Pixel 8');
      expect(options).toEqual({ challenge: 'c' });
      expect(await store({ id: 'r' })).toBeUndefined();
      const body = { deviceId: 'install-7f3a', purpose: 'register', deviceName: 'Pixel 8' };
      expect(seen).toEqual([body, { ...body, response: { id: 'r' } }].map((b) => ({ path: '/v1/auth/passkeys/register', body: b, auth: `Bearer ${token('m1')}`, stepUp: tap })));
    }
    expect(session.current()).toEqual(pair(token('m1')));
  });

  it('another member, or no one, sends nothing: before the confirmation, after it and after the sheet', async () => {
    const { api, session, seen, taps } = setup();
    await expect(api.passkeysAndDevices.startPasskey('m2')).rejects.toThrow('Not signed in as this member');
    expect([seen, taps()]).toEqual([[], 0]);
    const { store } = await api.passkeysAndDevices.startPasskey('m1');
    seen.length = 0;
    session.signIn(pair(token('m2')));
    await expect(store({ id: 'r' })).rejects.toThrow('Not signed in as this member');
    session.signOut();
    // The verification of a phone number is not a sign-in: it never adds a passkey to an account.
    session.setOtpSession('otps_1');
    await expect(store({ id: 'r' })).rejects.toThrow('Not signed in as this member');
    expect(seen).toEqual([]);
  });

  it('an expiring token is renewed before each request, under the one step-up', async () => {
    let n = 1;
    const { api, seen } = setup((session) => session.signIn(pair(token('m1', (n += 1)))));
    await (await api.passkeysAndDevices.startPasskey('m1')).store({ id: 'r' });
    expect(seen.map(({ auth, stepUp }) => [auth, stepUp])).toEqual([2, 3].map((k) => [`Bearer ${token('m1', k)}`, 'tap-1']));
  });

  it('sign-up and recovery send no step-up', async () => {
    const { api, session, seen } = setup();
    session.signOut();
    session.setOtpSession('otps_1');
    for (const purpose of ['register', 'recovery'] as const) await api.auth.registerPasskey({ purpose, response: { id: 'r' } });
    expect(seen.map(({ auth, stepUp }) => [auth, stepUp])).toEqual([['Bearer otps_1', null], ['Bearer otps_1', null]]);
  });
});

// T-1136: request links and recipient invites over the SDK. Paths, methods and bodies are exact; the claim token travels in the BODY and
// never in a URL; FEATURE_OFF and the one dead-link 404 stay two different codes the screens read.
describe('request links and recipient invites binding (T-1136)', () => {
  const TOKEN = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ';
  type Seen = { method: string; url: string; search: string; body: unknown; headers: Record<string, string> };
  function wire(answer: { status: number; body: unknown } = { status: 200, body: {} }) {
    const seen: Seen[] = [];
    const fetch = (async (url: URL, init?: RequestInit) => {
      const u = new URL(url);
      seen.push({ method: init?.method ?? 'GET', url: u.pathname, search: u.search, body: init?.body ? JSON.parse(String(init.body)) : undefined, headers: Object.fromEntries(new Headers(init?.headers).entries()) });
      return new Response(JSON.stringify(answer.body), { status: answer.status, headers: { 'content-type': answer.status >= 400 ? 'application/problem+json' : 'application/json' } });
    }) as typeof globalThis.fetch;
    const client = createClient({ baseUrl: 'http://localhost:3000/v1', fetch });
    return { api: sdkApi(client, memorySession('install-7f3a'), { esim: { usage: unused }, concierge: { start: unused } } as unknown as Parameters<typeof sdkApi>[2]), seen };
  }
  const problem = (status: number, code: string) => ({ status, body: { type: 'about:blank', title: code, status, code } });

  it('binds the five request-link and three invite operations with these methods, paths and bodies', async () => {
    const { api, seen } = wire();
    const amount = { minor: '25000', currency: 'ILS' } as const;
    await api.requestLinks.create({ amount, note: 'lunch' });
    await api.requestLinks.create({ amount });
    await api.requestLinks.list();
    await api.requestLinks.cancel('0190b1c2-0000-7000-8000-000000000001');
    await api.requestLinks.claim(TOKEN);
    await api.recipientInvites.create({ phone: '+972501234567' });
    await api.recipientInvites.create({ phone: '+972501234567', amountHint: amount, category: 'soldier' });
    await api.recipientInvites.list();
    await api.recipientInvites.claim('0190b1c2-0000-7000-8000-000000000002');
    expect(seen.map((s) => [s.method, s.url, s.body])).toEqual([
      ['POST', '/v1/p2p/request-links', { amount, note: 'lunch' }],
      ['POST', '/v1/p2p/request-links', { amount }],
      ['GET', '/v1/p2p/request-links', undefined],
      ['POST', '/v1/p2p/request-links/0190b1c2-0000-7000-8000-000000000001/cancel', undefined],
      ['POST', '/v1/p2p/request-links/claim', { token: TOKEN }],
      ['POST', '/v1/p2p/recipient-invites', { phone: '+972501234567' }],
      ['POST', '/v1/p2p/recipient-invites', { phone: '+972501234567', amountHint: amount, category: 'soldier' }],
      ['GET', '/v1/p2p/recipient-invites', undefined],
      ['POST', '/v1/p2p/recipient-invites/0190b1c2-0000-7000-8000-000000000002/claim', undefined],
    ]);
    // None of them moves money, so none sends an idempotency key or a step-up.
    for (const s of seen) expect(Object.keys(s.headers).filter((h) => /idempotency|step-up/i.test(h))).toEqual([]);
  });

  it('binds the referral code operations (T-1137) with these methods and paths, no body, no idempotency key or step-up', async () => {
    const mine = { code: 'KM7Q2XDA', signUps: 0, verified: 0, firstTransfer: 0 };
    const { api, seen } = wire({ status: 200, body: mine });
    expect(await api.referral.mine()).toEqual(mine);
    await api.referral.create();
    await api.referral.rotate();
    expect(seen.map((s) => [s.method, s.url, s.body])).toEqual([
      ['GET', '/v1/me/referral', undefined],
      ['POST', '/v1/me/referral/code', undefined],
      ['POST', '/v1/me/referral/rotate', undefined],
    ]);
    for (const s of seen) expect(Object.keys(s.headers).filter((h) => /idempotency|step-up/i.test(h))).toEqual([]);
  });

  it('binds the two qualification operations (T-1756) with these methods and paths, and asking sends no body, idempotency key or step-up', async () => {
    const standing = { status: 'pending', reasonCategory: null, updatedAt: '2026-12-20T10:00:00Z' } as const;
    const { api, seen } = wire({ status: 200, body: standing });
    expect(await api.qualification.mine()).toEqual(standing);
    expect(await api.qualification.request()).toEqual(standing);
    expect(seen.map((s) => [s.method, s.url, s.body])).toEqual([
      ['GET', '/v1/me/qualification', undefined],
      ['POST', '/v1/me/qualification/request', undefined],
    ]);
    for (const s of seen) expect(Object.keys(s.headers).filter((h) => /idempotency|step-up/i.test(h))).toEqual([]);
  });

  it('surfaceOn over the referral read is true only while the flag is on', async () => {
    expect(await surfaceOn(() => wire().api.referral.mine())).toBe(true);
    expect(await surfaceOn(() => wire(problem(404, 'FEATURE_OFF')).api.referral.mine())).toBe(false);
  });

  it('keeps the claim token out of every URL', async () => {
    const { api, seen } = wire();
    await api.requestLinks.claim(TOKEN);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).not.toContain(TOKEN);
    expect(seen[0]!.search).toBe('');
    expect(seen[0]!.body).toEqual({ token: TOKEN });
  });

  it('reads FEATURE_OFF and a dead link as two different codes, and carries no token or phone in the error', async () => {
    const off = wire(problem(404, 'FEATURE_OFF'));
    const dead = wire(problem(404, 'NOT_FOUND'));
    const offError = await off.api.requestLinks.claim(TOKEN).catch((e: unknown) => e);
    const deadError = await dead.api.requestLinks.claim(TOKEN).catch((e: unknown) => e);
    expect(errorIs(offError, { code: 'FEATURE_OFF' })).toBe(true);
    expect(errorIs(offError, { code: 'NOT_FOUND' })).toBe(false);
    expect(errorIs(deadError, { code: 'NOT_FOUND' })).toBe(true);
    expect(errorIs(deadError, { code: 'FEATURE_OFF' })).toBe(false);
    const phoneError = await off.api.recipientInvites.create({ phone: '+972501234567' }).catch((e: unknown) => e);
    for (const e of [offError, deadError, phoneError]) {
      expect(JSON.stringify({ message: (e as Error).message, problem: (e as { problem: unknown }).problem })).not.toMatch(/abcdefghij|972501234567/);
    }
  });

  it('surfaceOn is true only while the read answers: FEATURE_OFF, any other problem and a network failure are all false', async () => {
    expect(await surfaceOn(() => wire().api.requestLinks.list())).toBe(true);
    expect(await surfaceOn(() => wire(problem(404, 'FEATURE_OFF')).api.requestLinks.list())).toBe(false);
    expect(await surfaceOn(() => wire(problem(403, 'RECOVERY_HOLD')).api.recipientInvites.list())).toBe(false);
    expect(await surfaceOn(() => Promise.reject(new TypeError('offline')))).toBe(false);
  });
});

// T-1258: the PushRegistrar bound to POST / DELETE /me/push-token. The delete carries the access token captured before sign-out, never
// the client's current one (the session is already cleared by then); no token reaches an error message.
describe('push registration binding (T-1258)', () => {
  const PUSH = 'ExponentPushToken[PUSH-SECRET-1]';
  function pushWire(answer: { status: number; body?: unknown } = { status: 204 }) {
    const seen: { method: string; path: string; authorization: string | null; body: unknown }[] = [];
    const fetch = (async (url: URL, init?: RequestInit) => {
      seen.push({ method: init?.method ?? 'GET', path: new URL(url).pathname, authorization: new Headers(init?.headers).get('authorization'), body: init?.body ? JSON.parse(String(init.body)) : undefined });
      return answer.status === 204
        ? new Response(null, { status: 204 })
        : new Response(JSON.stringify(answer.body ?? {}), { status: answer.status, headers: { 'content-type': 'application/problem+json' } });
    }) as typeof globalThis.fetch;
    const baseUrl = 'http://localhost:3000/v1';
    const client = createClient({ baseUrl, fetch, getAccessToken: () => 'CURRENT-ACCESS' });
    const clientFor = (accessToken: string) => createClient({ baseUrl, fetch, getAccessToken: () => accessToken });
    const api = sdkApi(client, memorySession('install-7f3a'), { esim: { usage: unused }, concierge: { start: unused }, clientFor } as unknown as Parameters<typeof sdkApi>[2]);
    return { api, seen };
  }

  it('register sends POST /me/push-token { pushToken } with the client current access token', async () => {
    const { api, seen } = pushWire();
    await api.push.register(PUSH);
    expect(seen).toEqual([{ method: 'POST', path: '/v1/me/push-token', authorization: 'Bearer CURRENT-ACCESS', body: { pushToken: PUSH } }]);
  });

  it('remove sends DELETE /me/push-token with the access token it is given, not the current one, and no body', async () => {
    const { api, seen } = pushWire();
    await api.push.remove('OLD-ACCESS');
    expect(seen).toEqual([{ method: 'DELETE', path: '/v1/me/push-token', authorization: 'Bearer OLD-ACCESS', body: undefined }]);
  });

  it('a failed call rejects without the push token or an access token in the error', async () => {
    const { api } = pushWire({ status: 401, body: { type: 'about:blank', title: 'x', status: 401, code: 'UNAUTHENTICATED' } });
    const errors = [await api.push.register(PUSH).catch((e: unknown) => e), await api.push.remove('OLD-ACCESS').catch((e: unknown) => e)];
    for (const e of errors) {
      expect(e).toBeInstanceOf(Error);
      expect(JSON.stringify({ message: (e as Error).message, problem: (e as { problem: unknown }).problem })).not.toMatch(/PUSH-SECRET|OLD-ACCESS|CURRENT-ACCESS/);
    }
  });
});

// T-1355: the four per-diem operations over the SDK. Only the unfreeze takes the passkey step-up.
describe('per-diem binding (T-1355)', () => {
  type Seen = { method: string; url: string; search: string; body: unknown; headers: Record<string, string> };
  function wire(answer: { status: number; body: unknown } = { status: 200, body: {} }) {
    const seen: Seen[] = [];
    let stepUps = 0;
    const fetch = (async (url: URL, init?: RequestInit) => {
      const u = new URL(url);
      seen.push({ method: init?.method ?? 'GET', url: u.pathname, search: u.search, body: init?.body ? JSON.parse(String(init.body)) : undefined, headers: Object.fromEntries(new Headers(init?.headers).entries()) });
      return new Response(JSON.stringify(answer.body), { status: answer.status, headers: { 'content-type': answer.status >= 400 ? 'application/problem+json' : 'application/json' } });
    }) as typeof globalThis.fetch;
    const client = createClient({ baseUrl: 'http://localhost:3000/v1', fetch, getStepUpToken: () => { stepUps += 1; return 'STEP-UP'; } });
    return { api: sdkApi(client, memorySession('install-7f3a'), { esim: { usage: unused }, concierge: { start: unused } } as unknown as Parameters<typeof sdkApi>[2]), seen, stepUps: () => stepUps };
  }
  const problem = (status: number, code: string) => ({ status, body: { type: 'about:blank', title: code, status, code } });
  const noHeaders = (s: Seen) => Object.keys(s.headers).filter((h) => /idempotency|step-up/i.test(h));

  it('reads call GET with no body, no idempotency key and no step-up', async () => {
    const { api, seen, stepUps } = wire();
    await api.perDiem.list();
    await api.perDiem.card('e1');
    await api.perDiem.report('e1', '2026-12');
    expect(seen.map((s) => [s.method, s.url, s.search, s.body])).toEqual([
      ['GET', '/v1/per-diem', '', undefined],
      ['GET', '/v1/per-diem/e1/card', '', undefined],
      ['GET', '/v1/per-diem/e1/report', '?month=2026-12', undefined],
    ]);
    for (const s of seen) expect(noHeaders(s)).toEqual([]);
    expect(stepUps()).toBe(0);
  });

  it('a grant\'s activity is GET /agent-grants/{id}/activity, the cursor in the query, with no key and no step-up (T-1878)', async () => {
    const { api, seen, stepUps } = wire({ status: 200, body: { items: [] } });
    await api.grants.activity('g1');
    await api.grants.activity('g1', 'c+1');
    expect(seen.map((s) => [s.method, s.url, s.search, s.body])).toEqual([
      ['GET', '/v1/agent-grants/g1/activity', '', undefined],
      ['GET', '/v1/agent-grants/g1/activity', '?cursor=c%2B1', undefined],
    ]);
    for (const s of seen) expect(noHeaders(s)).toEqual([]);
    expect(stepUps()).toBe(0);
  });

  it('funded() and funded(cursor) call GET /funded-per-diems with no key and no step-up (T-1360)', async () => {
    const { api, seen, stepUps } = wire();
    await api.perDiem.funded();
    await api.perDiem.funded('c1');
    expect(seen.map((s) => [s.method, s.url, s.search, s.body])).toEqual([
      ['GET', '/v1/funded-per-diems', '', undefined],
      ['GET', '/v1/funded-per-diems', '?cursor=c1', undefined],
    ]);
    for (const s of seen) expect(noHeaders(s)).toEqual([]);
    expect(stepUps()).toBe(0);
  });

  it('freezing sends the key and no step-up', async () => {
    const { api, seen, stepUps } = wire();
    await api.perDiem.setCardStatus('e1', 'frozen', 'k-12345678');
    expect(seen).toHaveLength(1);
    expect([seen[0]!.method, seen[0]!.url, seen[0]!.body]).toEqual(['POST', '/v1/per-diem/e1/card/status', { status: 'frozen' }]);
    expect(seen[0]!.headers['idempotency-key']).toBe('k-12345678');
    expect(seen[0]!.headers['x-step-up']).toBeUndefined();
    expect(stepUps()).toBe(0);
  });

  it('unfreezing takes one step-up and sends it', async () => {
    const { api, seen, stepUps } = wire();
    await api.perDiem.setCardStatus('e1', 'active', 'k-87654321');
    expect(seen).toHaveLength(1);
    expect([seen[0]!.method, seen[0]!.url, seen[0]!.body]).toEqual(['POST', '/v1/per-diem/e1/card/status', { status: 'active' }]);
    expect(seen[0]!.headers['idempotency-key']).toBe('k-87654321');
    expect(seen[0]!.headers['x-step-up']).toBe('STEP-UP');
    expect(stepUps()).toBe(1);
  });

  // T-1363 (TST-WAL-014, TST-WAL-015): the funder choice. The POST takes a key and one step-up; the GET and the DELETE take neither.
  it('funder calls use GET, POST and DELETE on /per-diem/e1/funder; only the POST has a key and a step-up', async () => {
    const view = { candidates: [], current: undefined };
    const { api, seen, stepUps } = wire({ status: 200, body: view });
    await api.perDiem.funder('e1');
    expect(stepUps()).toBe(0);
    await api.perDiem.setFunder('e1', 'f1', 'k-12345678');
    expect(stepUps()).toBe(1);
    const removed = await api.perDiem.removeFunder('e1');
    expect(removed).toEqual(view);
    expect(stepUps()).toBe(1);
    expect(seen.map((x) => [x.method, x.url, x.body])).toEqual([
      ['GET', '/v1/per-diem/e1/funder', undefined],
      ['POST', '/v1/per-diem/e1/funder', { funderId: 'f1' }],
      ['DELETE', '/v1/per-diem/e1/funder', undefined],
    ]);
    expect(noHeaders(seen[0]!)).toEqual([]);
    expect(seen[1]!.headers['idempotency-key']).toBe('k-12345678');
    expect(seen[1]!.headers['x-step-up']).toBe('STEP-UP');
    expect(noHeaders(seen[2]!)).toEqual([]);
  });

  it('FEATURE_OFF and PROVIDER_UNAVAILABLE stay readable by code', async () => {
    const off = wire(problem(404, 'FEATURE_OFF'));
    const e = await off.api.perDiem.list().catch((x: unknown) => x);
    expect(errorIs(e, { code: 'FEATURE_OFF' })).toBe(true);
    expect(await surfaceOn(off.api.perDiem.list)).toBe(false);
    const down = wire(problem(503, 'PROVIDER_UNAVAILABLE'));
    const e2 = await down.api.perDiem.report('e1', '2026-12').catch((x: unknown) => x);
    expect(errorIs(e2, { code: 'PROVIDER_UNAVAILABLE' })).toBe(true);
  });

  it('every per-diem copy key exists in both locales and none renders as its own key', () => {
    const keys = Object.keys(COPY.en).filter((k) => k.startsWith('perDiem.')) as CopyKey[];
    expect(keys).toHaveLength(44);
    for (const locale of ['en', 'he'] as const) {
      for (const k of keys) {
        const out = copy(k, locale, { institution: 'Inst', name: 'Dan K.' });
        expect(out).not.toBe(k);
        expect(out.trim()).not.toBe('');
        expect(COPY[locale][k]).toBeDefined();
      }
    }
  });
});

// TST-CRD-004: every card status change except a freeze takes the passkey step-up.
describe('card status step-up (T-1771)', () => {
  function wire() {
    const seen: { url: string; body: unknown; headers: Headers }[] = [];
    let stepUps = 0;
    const fetch = (async (url: URL, init?: RequestInit) => {
      seen.push({ url: new URL(url).pathname, body: init?.body === undefined ? undefined : JSON.parse(String(init.body)), headers: new Headers(init?.headers) });
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof globalThis.fetch;
    const client = createClient({ baseUrl: 'http://localhost:3000/v1', fetch, getStepUpToken: () => { stepUps += 1; return 'STEP-UP'; } });
    return { api: sdkApi(client, memorySession('install-7f3a'), { esim: { usage: unused }, concierge: { start: unused } } as unknown as Parameters<typeof sdkApi>[2]), seen, stepUps: () => stepUps };
  }

  it('frozen sends no step-up', async () => {
    const { api, seen, stepUps } = wire();
    await api.cards.setStatus('c1', 'frozen', 'k-12345678');
    expect([seen[0]!.url, seen[0]!.body, seen[0]!.headers.get('idempotency-key')]).toEqual(['/v1/cards/c1/status', { status: 'frozen' }, 'k-12345678']);
    expect(seen[0]!.headers.get('x-step-up')).toBeNull();
    expect(stepUps()).toBe(0);
  });

  it.each([
    ['active', undefined],
    ['closed', 'stolen'],
  ] as const)('%s sends one step-up with the key and reason unchanged', async (status, reason) => {
    const { api, seen, stepUps } = wire();
    await api.cards.setStatus('c1', status, 'k-87654321', reason);
    expect([seen[0]!.url, seen[0]!.body, seen[0]!.headers.get('idempotency-key')]).toEqual(['/v1/cards/c1/status', { status, ...(reason ? { reason } : {}) }, 'k-87654321']);
    expect(seen[0]!.headers.get('x-step-up')).toBe('STEP-UP');
    expect(stepUps()).toBe(1);
  });

  // TST-CRD-005
  it('the funder’s card read is a plain GET of the controls, with no key and no step-up (T-1973)', async () => {
    const { api, seen, stepUps } = wire();
    await api.cards.funderControls('c1');
    expect([seen[0]!.url, seen[0]!.body, seen[0]!.headers.get('idempotency-key'), seen[0]!.headers.get('x-step-up')]).toEqual(['/v1/cards/c1/controls', undefined, null, null]);
    expect(stepUps()).toBe(0);
  });

  // TST-CRD-001
  it('a new virtual card sends the key and one step-up, and no body (T-1778)', async () => {
    const { api, seen, stepUps } = wire();
    await api.cards.replaceVirtual('k-24682468');
    expect([seen[0]!.url, seen[0]!.body, seen[0]!.headers.get('idempotency-key')]).toEqual(['/v1/cards/virtual', undefined, 'k-24682468']);
    expect(seen[0]!.headers.get('x-step-up')).toBe('STEP-UP');
    expect(stepUps()).toBe(1);
  });
});

// T-1372 (TST-WAL-015): the seven funding-link operations over the SDK. Only invite and accept carry a key; none takes a step-up.
describe('funding-link binding (T-1372)', () => {
  type Seen = { method: string; url: string; search: string; body: unknown; headers: Record<string, string> };
  const TOKEN = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ';
  function wire(answer: { status: number; body: unknown } = { status: 200, body: {} }) {
    const seen: Seen[] = [];
    let stepUps = 0;
    const fetch = (async (url: URL, init?: RequestInit) => {
      const u = new URL(url);
      seen.push({ method: init?.method ?? 'GET', url: u.pathname, search: u.search, body: init?.body ? JSON.parse(String(init.body)) : undefined, headers: Object.fromEntries(new Headers(init?.headers).entries()) });
      return answer.status === 204 ? new Response(null, { status: 204 }) : new Response(JSON.stringify(answer.body), { status: answer.status, headers: { 'content-type': answer.status >= 400 ? 'application/problem+json' : 'application/json' } });
    }) as typeof globalThis.fetch;
    const client = createClient({ baseUrl: 'http://localhost:3000/v1', fetch, getStepUpToken: () => { stepUps += 1; return 'STEP-UP'; } });
    return { api: sdkApi(client, memorySession('install-7f3a'), { esim: { usage: unused }, concierge: { start: unused } } as unknown as Parameters<typeof sdkApi>[2]), seen, stepUps: () => stepUps };
  }
  const problem = (status: number, code: string) => ({ status, body: { type: 'about:blank', title: code, status, code } });
  const hdr = (s: Seen, name: RegExp) => Object.keys(s.headers).filter((h) => name.test(h));

  it('each call uses the right method, /v1 path and body', async () => {
    const { api, seen } = wire();
    await api.fundingLinks.invite({ memberName: 'Dan', phone: '+972501234567' }, 'k-12345678');
    await api.fundingLinks.invite({ memberName: 'Dan', email: 'dan@mail.test' }, 'k-12345679');
    await api.fundingLinks.invites();
    await api.fundingLinks.cancel('i1');
    await api.fundingLinks.preview(TOKEN);
    await api.fundingLinks.accept(TOKEN, 'k-87654321');
    await api.fundingLinks.links();
    await api.fundingLinks.end('l1');
    expect(seen.map((s) => [s.method, s.url, s.search, s.body])).toEqual([
      ['POST', '/v1/funding-link-invites', '', { memberName: 'Dan', phone: '+972501234567' }],
      ['POST', '/v1/funding-link-invites', '', { memberName: 'Dan', email: 'dan@mail.test' }],
      ['GET', '/v1/funding-link-invites', '', undefined],
      ['POST', '/v1/funding-link-invites/i1/cancel', '', undefined],
      ['GET', `/v1/funding-link-invites/${TOKEN}`, '', undefined],
      ['POST', `/v1/funding-link-invites/${TOKEN}/accept`, '', undefined],
      ['GET', '/v1/funding-links', '', undefined],
      ['DELETE', '/v1/funding-links/l1', '', undefined],
    ]);
  });

  it('invite and accept carry an idempotency key and no step-up; the rest carry neither', async () => {
    const { api, seen, stepUps } = wire();
    await api.fundingLinks.invite({ memberName: 'Dan', email: 'dan@mail.test' }, 'k-12345678');
    await api.fundingLinks.accept(TOKEN, 'k-87654321');
    await api.fundingLinks.invites();
    await api.fundingLinks.cancel('i1');
    await api.fundingLinks.preview(TOKEN);
    await api.fundingLinks.links();
    expect(seen[0]!.headers['idempotency-key']).toBe('k-12345678');
    expect(seen[1]!.headers['idempotency-key']).toBe('k-87654321');
    for (const s of seen.slice(0, 2)) expect(hdr(s, /step-up/i)).toEqual([]);
    for (const s of seen.slice(2)) expect(hdr(s, /idempotency|step-up/i)).toEqual([]);
    expect(stepUps()).toBe(0);
  });

  it('end is DELETE /v1/funding-links/l1 with no key and no step-up, and resolves on 204', async () => {
    const { api, seen, stepUps } = wire({ status: 204, body: null });
    await expect(api.fundingLinks.end('l1')).resolves.toBeUndefined();
    expect([seen[0]!.method, seen[0]!.url, seen[0]!.body]).toEqual(['DELETE', '/v1/funding-links/l1', undefined]);
    expect(hdr(seen[0]!, /idempotency|step-up/i)).toEqual([]);
    expect(stepUps()).toBe(0);
  });

  it.each([
    [404, 'FEATURE_OFF'],
    [409, 'IDEMPOTENCY_CONFLICT'],
    [403, 'FORBIDDEN'],
    [429, 'RATE_LIMITED'],
  ] as const)('a %s answer keeps its problem code %s', async (status, code) => {
    const { api } = wire(problem(status, code));
    const e = await api.fundingLinks.invite({ memberName: 'Dan', phone: '+972501234567' }, 'k-12345678').catch((x: unknown) => x);
    expect(errorIs(e, { code })).toBe(true);
    expect(errorIs(e, { code: 'NOT_FOUND' })).toBe(false);
    const e2 = await api.fundingLinks.accept(TOKEN, 'k-87654321').catch((x: unknown) => x);
    expect(errorIs(e2, { code })).toBe(true);
  });

  it('every link, fundingLinks and linkInvite copy key exists in both locales, fills its values and is never its own key', () => {
    const keys = Object.keys(COPY.en).filter((k) => /^(link|fundingLinks|linkInvite)\./.test(k)) as CopyKey[];
    expect(keys).toHaveLength(38);
    for (const locale of ['en', 'he'] as const) {
      for (const k of keys) {
        const out = copy(k, locale, { funder: 'Dan K.', member: 'Noa B.', institution: 'Inst', name: 'Dan K.', date: '2026-12-10', contact: '•••• 0101' });
        expect(out).not.toBe(k);
        expect(out.trim()).not.toBe('');
        expect(out).not.toMatch(/\{\w+\}/);
        expect(COPY[locale][k]).toBeDefined();
      }
    }
  });

  it('no link copy says soon, names a provider or implies money moves', () => {
    for (const locale of ['en', 'he'] as const) {
      for (const [k, v] of Object.entries(COPY[locale])) {
        if (!/^(link|fundingLinks|linkInvite)\./.test(k)) continue;
        expect(v, `${locale}:${k}`).not.toMatch(/soon|בקרוב|crowded|stripe|pay\b|charge/i);
      }
    }
  });
});

// T-1419: one reader for a refusal's extras.
describe('problemOf (T-1419)', () => {
  it('reads the extension members of a real refusal through the mobile binding', async () => {
    const seen: Record<string, string>[] = [];
    const fetch = (async (_url: URL, init?: RequestInit) => {
      seen.push(Object.fromEntries(new Headers(init?.headers).entries()));
      return new Response(JSON.stringify({ type: 'about:blank', title: 'IDEMPOTENCY_CONFLICT', status: 409, code: 'IDEMPOTENCY_CONFLICT', reason: 'start_new_send' }), { status: 409, headers: { 'content-type': 'application/problem+json' } });
    }) as typeof globalThis.fetch;
    const client = createClient({ baseUrl: 'http://localhost:3000/v1', fetch, getStepUpToken: () => 'STEP-UP' });
    const api = sdkApi(client, memorySession('install-7f3a'), { esim: { usage: unused }, concierge: { start: unused } } as unknown as Parameters<typeof sdkApi>[2]);
    const err = await api.pay.send({ toPartyId: '22222222-2222-7222-8222-222222222222', amount: { minor: '5000', currency: 'ILS' } } as never, 'idem-key-t1419-0001').then(() => undefined, (e: unknown) => e);
    expect(seen).toHaveLength(1);
    expect(seen[0]!['idempotency-key']).toBe('idem-key-t1419-0001');
    expect(seen[0]!['x-step-up']).toBe('STEP-UP');
    expect(problemOf(err)?.['reason']).toBe('start_new_send');
    expect(problemOf(err)?.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('is undefined for anything that is not an ApiError', () => {
    for (const e of [undefined, null, 'x', new Error('x'), Object.assign(new Error('x'), { reason: 'start_new_send' }), { problem: { reason: 'start_new_send' } }]) {
      expect(problemOf(e)).toBeUndefined();
    }
  });

  it('source pin: the readers carry no cast and use problemOf', () => {
    const read = (p: string) => fs.readFileSync(new URL(p, import.meta.url), 'utf8');
    const cast = /problem\?: \{|as \{ (reason|field)|\)\.(reason|field)\b/;
    expect(cast.test('(e as { problem?: { reason?: unknown } }).problem?.reason')).toBe(true);
    const models = ['../app/pay/pay.model.ts', '../app/per-diem/per-diem.model.ts', '../app/(auth)/profile.model.ts', '../app/settings/name.model.ts'];
    for (const f of [...models, './api.ts']) expect(cast.test(read(f)), f).toBe(false);
    for (const f of models) expect(read(f), f).toContain('problemOf(');
  });
});

// T-1423: the amount a refusal carries, as Money.
async function sdkRefusal(status: number, body: Record<string, unknown>): Promise<unknown> {
  const fetch = (async () => new Response(JSON.stringify({ type: 'about:blank', title: String(body['code']), status, detail: 'd', traceId: 't', ...body }), { status, headers: { 'content-type': 'application/problem+json' } })) as unknown as typeof globalThis.fetch;
  const client = createClient({ baseUrl: 'http://localhost:3000/v1', fetch, getAccessToken: () => 'tok', getStepUpToken: () => 'su', newIdempotencyKey: () => 'key-12345678' });
  return client.post('/transfers', { body: { toPartyId: '22222222-2222-7222-8222-222222222222', amount: { minor: '5000', currency: 'ILS' } } as never, idempotencyKey: 'key-12345678' }).then(() => undefined, (e: unknown) => e);
}

describe('problemMoney (T-1423)', () => {
  it('M1: reads the amount and currency of a real refusal as bigint Money', async () => {
    const funds = await sdkRefusal(422, { code: 'INSUFFICIENT_FUNDS', available: '900', currency: 'ILS' });
    expect(problemMoney(funds, 'available')).toEqual(money(900n, 'ILS'));
    const limit = await sdkRefusal(422, { code: 'LIMIT_EXCEEDED', remaining: '100000', currency: 'USD', limitedBy: 'risk' });
    expect(problemMoney(limit, 'remaining')).toEqual(money(100000n, 'USD'));
    expect(typeof problemMoney(limit, 'remaining')?.minor).toBe('bigint');
    expect(problemMoney(limit, 'available')).toBeUndefined();
  });

  it('M2: undefined for a missing or malformed amount or currency, and never throws', async () => {
    const bodies: Record<string, unknown>[] = [
      {},
      { remaining: '2500', key: 'p2p.monthly' },
      { remaining: 2500, currency: 'ILS' },
      { remaining: '', currency: 'ILS' },
      { remaining: '12.5', currency: 'ILS' },
      { remaining: '-5', currency: 'ILS' },
      { remaining: '1e3', currency: 'ILS' },
      { remaining: 'abc', currency: 'ILS' },
      { remaining: '100', currency: 'EUR' },
    ];
    for (const b of bodies) {
      const e = await sdkRefusal(422, { code: 'LIMIT_EXCEEDED', ...b });
      expect(problemMoney(e, 'remaining'), JSON.stringify(b)).toBeUndefined();
    }
    const plain = Object.assign(new Error('x'), { code: 'LIMIT_EXCEEDED', remaining: '100', currency: 'ILS' });
    expect(problemMoney(plain, 'remaining')).toBeUndefined();
    expect(problemMoney(undefined, 'available')).toBeUndefined();
  });
});

describe('payment request cancel binding (T-1750)', () => {
  it('posts to the cancel path of that request with the caller\'s idempotency key', async () => {
    const seen: unknown[] = [];
    const fetch = (async (url: URL, init?: RequestInit) => {
      seen.push([init?.method, new URL(url).pathname, new Headers(init?.headers).get('idempotency-key')]);
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof globalThis.fetch;
    const client = createClient({ baseUrl: 'http://localhost:3000/v1', fetch });
    const api = sdkApi(client, memorySession('install-7f3a'), { esim: {}, concierge: {} } as unknown as Parameters<typeof sdkApi>[2]);
    await api.pay.cancelRequest('r1', 'cancel-request-r1');
    expect(seen).toEqual([['POST', '/v1/requests/r1/cancel', 'cancel-request-r1']]);
  });
});

// TST-PO-001: a payout is sent under the caller's key and with a passkey step-up.
describe('payout binding (T-1775)', () => {
  it('posts /v1/payouts with the key and one step-up', async () => {
    const seen: { url: string; method: string | undefined; body: unknown; headers: Headers }[] = [];
    let stepUps = 0;
    const fetch = (async (url: URL, init?: RequestInit) => {
      seen.push({ url: new URL(url).pathname, method: init?.method, body: JSON.parse(String(init?.body)), headers: new Headers(init?.headers) });
      return new Response('{}', { status: 201, headers: { 'content-type': 'application/json' } });
    }) as typeof globalThis.fetch;
    const client = createClient({ baseUrl: 'http://localhost:3000/v1', fetch, getStepUpToken: () => { stepUps += 1; return 'STEP-UP'; } });
    const api = sdkApi(client, memorySession('install-7f3a'), { esim: { usage: unused }, concierge: { start: unused } } as unknown as Parameters<typeof sdkApi>[2]);
    const body = { payee: { iban: 'IL620108000000099999999', name: 'Dana Levi' }, amount: { minor: '125050', currency: 'ILS' as const }, reference: 'Rent' };
    await api.payouts.create(body, 'k-12345678');
    expect([seen[0]!.method, seen[0]!.url, seen[0]!.body]).toEqual(['POST', '/v1/payouts', body]);
    expect([seen[0]!.headers.get('idempotency-key'), seen[0]!.headers.get('x-step-up'), stepUps]).toEqual(['k-12345678', 'STEP-UP', 1]);
  });
});

describe('member payout binding (T-1776)', () => {
  it('reads with GET, no key and no step-up; cancel posts with its key and no step-up', async () => {
    const seen: { method: string; path: string; key: string | null; stepUp: string | null; body: unknown }[] = [];
    const fetch = (async (url: URL, init?: RequestInit) => {
      const u = new URL(url);
      const headers = new Headers(init?.headers);
      seen.push({ method: init?.method ?? 'GET', path: u.pathname + u.search, key: headers.get('idempotency-key'), stepUp: [...headers.keys()].find((h) => h.includes('step-up')) ?? null, body: init?.body });
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof globalThis.fetch;
    const api = sdkApi(createClient({ baseUrl: 'http://localhost:3000/v1', fetch }), memorySession('install-7f3a'), { esim: { usage: unused }, concierge: { start: unused } } as unknown as Parameters<typeof sdkApi>[2]);
    await api.payouts.list();
    await api.payouts.list('c 1');
    await api.payouts.get('p1');
    await api.payouts.cancel('p1', 'key-00000001');
    const read = { method: 'GET', key: null, stepUp: null, body: undefined };
    expect(seen).toEqual([
      { ...read, path: '/v1/payouts' },
      { ...read, path: '/v1/payouts?cursor=c+1' },
      { ...read, path: '/v1/payouts/p1' },
      { method: 'POST', path: '/v1/payouts/p1/cancel', key: 'key-00000001', stepUp: null, body: undefined },
    ]);
  });
});

// T-1962 (REQ-FX-001): settling the key of a conversion that got no answer, as the per-diem close is made.
describe('the conversion close binding (T-1962)', () => {
  const ME = 'member-a';
  const token = (sub: string) => `h.${btoa(JSON.stringify({ sub }))}.s`;
  const pair = (accessToken: string) => ({ accessToken, refreshToken: 'rt', accessExpiresAt: '2099-01-01T00:00:00Z' });
  const money = { minor: '100', currency: 'USD' };
  const CONVERSION = { conversionId: 'c1', quoteId: 'q1', from: money, total: { minor: '370', currency: 'ILS' }, status: 'settled' };
  const json = (status: number, body: unknown) => () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  function wire(respond: () => Response | Promise<Response> = json(200, { closed: true }), signedIn: string | null = ME) {
    const calls: { path: string; headers: Record<string, string>; body: unknown; signal: AbortSignal | null | undefined }[] = [];
    const fetch = (async (url: URL, init: RequestInit) => {
      calls.push({ path: url.pathname, headers: init.headers as Record<string, string>, body: init.body, signal: init.signal });
      return respond();
    }) as unknown as typeof globalThis.fetch;
    const make = (getAccessToken: () => string) => createClient({ baseUrl: 'http://localhost:3000/v1', fetch, getAccessToken, newIdempotencyKey: () => 'minted-key-1' });
    const session = memorySession('device-7');
    if (signedIn !== null) session.signIn(pair(token(signedIn)));
    const api = sdkApi(make(() => session.accessToken() ?? ''), session, { clientFor: (t) => make(() => t) });
    return { api, calls, session };
  }

  it('posts once under exactly the key given and the member\'s own token, with no body and no step-up', async () => {
    const w = wire();
    expect(await w.api.fx.closeKey('stored-key-1', ME)).toEqual({ closed: true });
    expect(w.calls).toEqual([{ path: '/v1/fx/conversions/close', headers: expect.objectContaining({ 'idempotency-key': 'stored-key-1', authorization: `Bearer ${token(ME)}` }) as never, body: undefined, signal: expect.anything() as never }]);
    expect(w.calls[0]!.headers['x-step-up']).toBeUndefined();
  });

  it('under another member, or signed out, nothing is sent', async () => {
    for (const who of ['member-b', null]) {
      const w = wire(json(200, { closed: true }), who);
      await expect(w.api.fx.closeKey('stored-key-1', ME)).rejects.toThrow('Not signed in as this member');
      expect(w.calls).toEqual([]);
    }
  });

  it('an answer after the session changed is not trusted', async () => {
    const w = wire(() => {
      w.session.signIn(pair(token('member-b')));
      return new Response('{"closed":true}', { status: 200 });
    });
    await expect(w.api.fx.closeKey('stored-key-1', ME)).rejects.toThrow('Not signed in as this member');
  });

  it.each([{ closed: true }, { closed: false }, { closed: false, conversion: CONVERSION }])('takes the contract\'s shape %o', async (body) => {
    expect(await wire(json(200, body)).api.fx.closeKey('stored-key-1', ME)).toEqual(body);
  });

  it.each([
    ['nothing', ''],
    ['null', 'null'],
    ['no verdict', {}],
    ['a word for true', { closed: 'true' }],
    ['closed with a conversion', { closed: true, conversion: CONVERSION }],
    ['a conversion with no id', { closed: false, conversion: { ...CONVERSION, conversionId: '' } }],
    ['a conversion with no total', { closed: false, conversion: { ...CONVERSION, total: undefined } }],
    ['a total that is not an amount', { closed: false, conversion: { ...CONVERSION, total: { minor: 'x', currency: 'ILS' } } }],
    ['a null conversion', { closed: false, conversion: null }],
  ])('%s is no answer', async (_n, body) => {
    await expect(wire(json(200, body)).api.fx.closeKey('stored-key-1', ME)).rejects.toThrow('could not be read');
  });

  it('a call over the time limit is aborted and thrown', async () => {
    vi.useFakeTimers();
    try {
      const w = wire(() => new Promise<Response>(() => undefined));
      const closing = w.api.fx.closeKey('stored-key-1', ME).then(() => 'answered', (e: Error) => e.message);
      await vi.advanceTimersByTimeAsync(SEND_CALL_TIMEOUT_MS);
      expect(await closing).toBe('The call took too long');
      expect(w.calls[0]!.signal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('T-1966 the caller\'s conversions', () => {
  const item = { id: 't-1', createdAt: '2026-11-01T09:00:00.000Z', from: { minor: '10000', currency: 'USD' }, state: 'processing', setAside: true };
  const wire = (body: unknown) => {
    const seen: string[] = [];
    const fetch = (async (url: URL, init?: RequestInit) => {
      seen.push(`${init?.method ?? 'GET'} ${new URL(url).pathname}`);
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof globalThis.fetch;
    const api = sdkApi(createClient({ baseUrl: 'http://localhost:3000/v1', fetch }), memorySession('install-7f3a'), { esim: { usage: unused }, concierge: { start: unused } } as unknown as Parameters<typeof sdkApi>[2]);
    return { api, seen };
  };

  it('a read over the time limit is aborted and thrown', async () => {
    vi.useFakeTimers();
    try {
      let signal: AbortSignal | null | undefined;
      const fetch = ((_: URL, init?: RequestInit) => ((signal = init?.signal), new Promise<Response>(() => undefined))) as typeof globalThis.fetch;
      const api = sdkApi(createClient({ baseUrl: 'http://localhost:3000/v1', fetch }), memorySession('install-7f3a'), { esim: { usage: unused }, concierge: { start: unused } } as unknown as Parameters<typeof sdkApi>[2]);
      const reading = api.fx.conversions().then(() => 'answered', (e: Error) => e.message);
      await vi.advanceTimersByTimeAsync(SEND_CALL_TIMEOUT_MS);
      expect(await reading).toBe('The call took too long');
      expect(signal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reads GET /fx/conversions and hands over its items', async () => {
    const items = [item, { ...item, id: 't-2', state: 'converted', setAside: false, total: { minor: '37000', currency: 'ILS' } }, { ...item, id: 't-3', state: 'not_converted' }];
    const w = wire({ items });
    expect(await w.api.fx.conversions()).toEqual(items);
    expect(w.seen).toEqual(['GET /v1/fx/conversions']);
    expect(await wire({ items: [] }).api.fx.conversions()).toEqual([]);
  });

  it.each([
    ['no items', {}],
    ['items that are no list', { items: 'none' }],
    ['a null item', { items: [null] }],
    ['no id', { items: [{ ...item, id: '' }] }],
    ['no time', { items: [{ ...item, createdAt: 'soon' }] }],
    ['an unknown state', { items: [{ ...item, state: 'done' }] }],
    ['no word about what is set aside', { items: [{ ...item, setAside: undefined }] }],
    ['no amount paid', { items: [{ ...item, from: undefined }] }],
    ['an amount that is none', { items: [{ ...item, from: { minor: '1.5', currency: 'USD' } }] }],
    ['a total that is none', { items: [{ ...item, total: { minor: '1', currency: 'EUR' } }] }],
  ])('%s is no answer, not an empty list', async (_n, body) => {
    await expect(wire(body).api.fx.conversions()).rejects.toThrow('could not be read');
  });
});

// T-1900 (REQ-PAY-005): settling the key of a per-diem send that got no answer.
describe('closeSendKey binding (T-1900)', () => {
  const SEND = { id: 's1', state: 'pending', amount: { minor: '100', currency: 'USD' }, createdAt: '2026-12-23T10:00:00.000Z' };
  const ME = 'member-a';
  const token = (sub: string, n = 1) => `h.${btoa(JSON.stringify({ sub, n }))}.s`;
  const pair = (accessToken: string) => ({ accessToken, refreshToken: 'rt', accessExpiresAt: '2099-01-01T00:00:00Z' });
  function wire(respond: () => Response | Promise<Response> = () => new Response('{"closed":true}', { status: 200 }), options: { renew?: () => Promise<unknown>; signedIn?: string | null } = {}) {
    const calls: { method: string; path: string; search: string; headers: Record<string, string>; body: unknown; signal: AbortSignal | null | undefined }[] = [];
    let minted = 0;
    let stepUps = 0;
    const fetch = (async (url: URL, init: RequestInit) => {
      calls.push({ method: String(init.method), path: url.pathname, search: url.search, headers: init.headers as Record<string, string>, body: init.body, signal: init.signal });
      return respond();
    }) as unknown as typeof globalThis.fetch;
    const make = (getAccessToken: () => string) => createClient({ baseUrl: 'http://localhost:3000/v1', fetch, getAccessToken, getStepUpToken: () => `su-${++stepUps}`, newIdempotencyKey: () => `minted-key-${++minted}` });
    const session = memorySession('device-7');
    if (options.signedIn !== null) session.signIn(pair(token(options.signedIn ?? ME)));
    // The shared client reads whoever is signed in; `clientFor` sends the token it is given and no other.
    const api = sdkApi(make(() => session.accessToken() ?? ''), session, { clientFor: (t) => make(() => t), ...(options.renew ? { renew: options.renew } : {}) });
    return { api, calls, session, counts: () => [minted, stepUps] };
  }
  const json = (status: number, body: unknown) => () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const problem = (status: number, code: string, extra: object = {}) => json(status, { type: 'about:blank', title: code, status, code, ...extra });

  it('posts once with exactly the key passed, no body, no step-up and no key of its own', async () => {
    const w = wire();
    expect(await w.api.perDiem.closeSendKey('stored-key-1', ME)).toEqual({ closed: true });
    expect(w.calls).toEqual([{ method: 'POST', path: '/v1/per-diem-sends/close', search: '', headers: expect.objectContaining({ 'idempotency-key': 'stored-key-1', authorization: `Bearer ${token(ME)}` }) as never, body: undefined, signal: expect.anything() as never }]);
    expect(w.calls[0]!.headers['x-step-up']).toBeUndefined();
    expect(w.counts()).toEqual([0, 0]);
  });

  it('with no key nothing is sent', async () => {
    const w = wire();
    await expect(w.api.perDiem.closeSendKey('', ME)).rejects.toThrow("needs the caller's Idempotency-Key");
    expect([w.calls.length, ...w.counts()]).toEqual([0, 0, 0]);
  });

  it('answers the send that is under the key', async () => {
    const w = wire(json(200, { closed: false, send: SEND }));
    expect(await w.api.perDiem.closeSendKey('stored-key-1', ME)).toEqual({ closed: false, send: SEND });
  });

  it.each([
    [429, 'RATE_LIMITED', {}],
    [404, 'FEATURE_OFF', {}],
    [409, 'IDEMPOTENCY_CONFLICT', { reason: 'other_operation' }],
    [500, 'INTERNAL', {}],
    [503, 'PROVIDER_UNAVAILABLE', {}],
  ])('a %s %s is thrown as it came, after one call', async (status, code, extra) => {
    const w = wire(problem(status, code, extra));
    const e = await w.api.perDiem.closeSendKey('stored-key-1', ME).catch((x: unknown) => x);
    expect(problemOf(e)).toMatchObject({ status, code, ...extra });
    expect(w.calls).toHaveLength(1);
  });

  it('a lost connection or a timeout is thrown, after one call', async () => {
    for (const failure of [new TypeError('Network request failed'), Object.assign(new Error('timed out'), { name: 'AbortError' })]) {
      const w = wire(() => {
        throw failure;
      });
      await expect(w.api.perDiem.closeSendKey('stored-key-1', ME)).rejects.toBe(failure);
      expect(w.calls).toHaveLength(1);
    }
  });

  it.each([
    ['not JSON', json(200, '<html>gateway</html>')],
    ['an empty body', json(200, '')],
    ['no content', () => new Response(null, { status: 204 })],
    ['null', json(200, 'null')],
    ['an empty object', json(200, {})],
    ['a text for closed', json(200, { closed: 'true' })],
    ['not closed and no send', json(200, { closed: false })],
    ['not closed and a send with no state', json(200, { closed: false, send: { id: 's1' } })],
    ['not closed and a send with no id', json(200, { closed: false, send: { state: 'pending' } })],
    ['closed with a send', json(200, { closed: true, send: SEND })],
  ])('an answer that is %s is no answer: it throws, without the key', async (_name, respond) => {
    const w = wire(respond);
    const e = await w.api.perDiem.closeSendKey('stored-key-1', ME).then(() => undefined, (x: unknown) => x);
    expect(e).toBeInstanceOf(Error);
    expect(String(e)).not.toContain('stored-key-1');
    expect(w.calls).toHaveLength(1);
  });

  it.each([
    ['nobody is signed in', null],
    ['another member is signed in', 'member-b'],
  ])('sends nothing when %s', async (_name, signedIn) => {
    const w = wire(undefined, { signedIn });
    await expect(w.api.perDiem.closeSendKey('stored-key-1', ME)).rejects.toThrow('Not signed in as this member');
    expect(w.calls).toEqual([]);
  });

  it('never goes out with the token of a member who signed in while the token was being renewed', async () => {
    let done!: () => void;
    const w = wire(undefined, { renew: () => new Promise<void>((r) => (done = r)) });
    const closing = w.api.perDiem.closeSendKey('stored-key-1', ME);
    w.session.signOut();
    w.session.signIn(pair(token('member-b')));
    done();
    await expect(closing).rejects.toThrow('Not signed in as this member');
    expect(w.calls).toEqual([]);
  });

  it('renews first and sends the renewed token', async () => {
    const w = wire(undefined, { renew: async () => w.session.signIn(pair(token(ME, 2))) });
    await w.api.perDiem.closeSendKey('stored-key-1', ME);
    expect(w.calls[0]!.headers['authorization']).toBe(`Bearer ${token(ME, 2)}`);
  });

  it.each([
    ['closed', 200, { closed: true }],
    ['a refusal that would unlock', 409, { type: 'about:blank', title: 'x', status: 409, code: 'IDEMPOTENCY_CONFLICT', reason: 'other_operation' }],
  ])('an answer (%s) does not count after a sign-out, a change of member or a sign-in again while it was out', async (_name, status, body) => {
    for (const change of [(s: ReturnType<typeof memorySession>) => s.signOut(), (s: ReturnType<typeof memorySession>) => s.signIn(pair(token('member-b'))), (s: ReturnType<typeof memorySession>) => (s.signOut(), s.signIn(pair(token(ME))))]) {
      let answer!: (r: Response) => void;
      const w = wire(() => new Promise<Response>((r) => (answer = r)));
      const closing = w.api.perDiem.closeSendKey('stored-key-1', ME).then(() => 'answered', (e: unknown) => e);
      await vi.waitFor(() => expect(w.calls).toHaveLength(1));
      change(w.session);
      answer(json(status, body)());
      const e = await closing;
      expect(String(e)).toContain('Not signed in as this member');
      expect(problemOf(e)).toBeUndefined();
    }
  });

  describe('time limit', () => {
    afterEach(() => vi.useRealTimers());

    it.each([
      ['the server never answers', () => wire(() => new Promise<Response>(() => undefined)), 1],
      ['the body never arrives', () => wire(() => ({ ok: true, status: 200, text: () => new Promise<string>(() => undefined) }) as unknown as Response), 1],
      ['the token is never renewed', () => wire(undefined, { renew: () => new Promise<void>(() => undefined) }), 0],
    ])('throws when %s, and aborts the request', async (_name, make, sent) => {
      vi.useFakeTimers();
      const w = make();
      let outcome: unknown = 'waiting';
      void w.api.perDiem.closeSendKey('stored-key-1', ME).then(() => (outcome = 'answered'), (e: unknown) => (outcome = e));
      await vi.advanceTimersByTimeAsync(SEND_CALL_TIMEOUT_MS - 1);
      expect(outcome).toBe('waiting');
      await vi.advanceTimersByTimeAsync(1);
      expect(String(outcome)).toContain('took too long');
      expect(w.calls).toHaveLength(sent);
      expect(w.calls.every((c) => c.signal?.aborted)).toBe(true);
    });

    it('a token renewed after the limit sends nothing', async () => {
      vi.useFakeTimers();
      let done!: () => void;
      const w = wire(undefined, { renew: () => new Promise<void>((r) => (done = r)) });
      const closing = w.api.perDiem.closeSendKey('stored-key-1', ME).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(SEND_CALL_TIMEOUT_MS);
      await closing;
      done();
      await vi.advanceTimersByTimeAsync(0);
      expect(w.calls).toEqual([]);
    });

    it('leaves no timer behind once answered', async () => {
      vi.useFakeTimers();
      await wire().api.perDiem.closeSendKey('stored-key-1', ME);
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});

describe('per-diem send calls (T-1738, TST-PAY-005)', () => {
  const ME = 'member-a';
  const KEY = 'stored-key-1';
  const INPUT = { toPartyId: 'member-b', amount: { minor: '2500', currency: 'USD' as const }, note: 'lunch' };
  const SEND = { id: 's1', state: 'pending', amount: INPUT.amount, createdAt: '2026-12-23T10:00:00.000Z' };
  const token = (sub: string, n = 1) => `h.${btoa(JSON.stringify({ sub, n }))}.s`;
  const pair = (accessToken: string) => ({ accessToken, refreshToken: 'rt', accessExpiresAt: '2099-01-01T00:00:00Z' });
  type Session = ReturnType<typeof memorySession>;
  interface Options {
    renew?: (s: Session) => unknown;
    stepUp?: ((s: Session) => Promise<string>) | null;
    signedIn?: string | null;
  }

  function wire(respond: () => Response | Promise<Response> = () => json(201, SEND)(), options: Options = {}) {
    const calls: { method: string; path: string; headers: Record<string, string>; body: unknown; signal: AbortSignal | null | undefined }[] = [];
    const order: string[] = [];
    let minted = 0;
    const fetch = (async (url: URL, init: RequestInit) => {
      order.push('request');
      calls.push({ method: String(init.method), path: url.pathname, headers: init.headers as Record<string, string>, body: init.body === undefined ? undefined : JSON.parse(String(init.body)), signal: init.signal });
      return respond();
    }) as unknown as typeof globalThis.fetch;
    const make = (getAccessToken: () => string, stepUpToken?: string) =>
      createClient({ baseUrl: 'http://localhost:3000/v1', fetch, getAccessToken, newIdempotencyKey: () => `minted-key-${++minted}`, ...(stepUpToken ? { getStepUpToken: () => stepUpToken } : {}) });
    const session = memorySession('device-7');
    if (options.signedIn !== null) session.signIn(pair(token(options.signedIn ?? ME)));
    const stepUp = vi.fn(async () => {
      order.push('passkey');
      return options.stepUp ? options.stepUp(session) : 'su-1';
    });
    const api = sdkApi(make(() => session.accessToken() ?? ''), session, {
      clientFor: (t, su) => make(() => t, su),
      ...(options.stepUp === null ? {} : { stepUp }),
      renew: async () => {
        order.push('renew');
        await options.renew?.(session);
      },
    });
    const send = () => api.perDiem.send('e1', INPUT, KEY, ME);
    const failed = () => send().then(() => undefined, (e: unknown) => e);
    return { api, calls, order, session, stepUp, send, failed, minted: () => minted };
  }
  const json = (status: number, body: unknown) => () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const problem = (status: number, code: string, extra: object = {}) => json(status, { type: 'about:blank', title: 'No', status, code, ...extra });

  it('sends once: the passkey, then the renewal, then the request under the key passed, with that step-up and that member token', async () => {
    const w = wire();
    expect(await w.send()).toEqual(SEND);
    expect(w.order).toEqual(['passkey', 'renew', 'request']);
    expect(w.calls).toEqual([{ method: 'POST', path: '/v1/per-diem/e1/sends', headers: expect.objectContaining({ 'idempotency-key': KEY, 'x-step-up': 'su-1', authorization: `Bearer ${token(ME)}` }) as never, body: INPUT, signal: expect.anything() as never }]);
    expect(w.minted()).toBe(0);
  });

  it('the reads, the cancel and the recipient lookup use their paths; only the cancel carries a key', async () => {
    const w = wire(() => json(200, { items: [] })());
    await w.api.perDiem.sends('e1');
    await w.api.perDiem.getSend('e1', 's1');
    await w.api.perDiem.cancelSend('e1', 's1', 'cancel-key-1');
    await w.api.perDiem.resolveRecipient('e1', { phone: '+972501234567' });
    expect(w.calls.map((c) => [c.method, c.path, c.headers['idempotency-key'], c.headers['x-step-up'], c.body])).toEqual([
      ['GET', '/v1/per-diem/e1/sends', undefined, undefined, undefined],
      ['GET', '/v1/per-diem/e1/sends/s1', undefined, undefined, undefined],
      ['POST', '/v1/per-diem/e1/sends/s1/cancel', 'cancel-key-1', undefined, undefined],
      ['POST', '/v1/per-diem/e1/recipients/resolve', undefined, undefined, { phone: '+972501234567' }],
    ]);
    expect(w.stepUp).not.toHaveBeenCalled();
  });

  it('a token renewed during the passkey step, and after it, is the one sent, and the 201 counts', async () => {
    const w = wire(undefined, {
      stepUp: async (s) => {
        s.signIn(pair(token(ME, 2)));
        return 'su-2';
      },
      renew: (s) => s.signIn(pair(token(ME, 3))),
    });
    expect(await w.send()).toEqual(SEND);
    expect(w.calls[0]!.headers['authorization']).toBe(`Bearer ${token(ME, 3)}`);
  });

  it.each([
    ['nobody is signed in', null],
    ['another member is signed in', 'member-c'],
  ])('asks for no passkey and sends nothing when %s', async (_name, signedIn) => {
    const w = wire(undefined, { signedIn });
    expect(await w.failed()).toBeInstanceOf(SendNotStarted);
    expect([w.stepUp.mock.calls.length, w.calls.length]).toEqual([0, 0]);
  });

  const cancelled = new PasskeyCancelled();
  it.each<[string, Options]>([
    ['another member signed in during the passkey step', { stepUp: async (s) => (s.signIn(pair(token('member-c'))), 'su') }],
    ['the member signed out during the passkey step', { stepUp: async (s) => (s.signOut(), 'su') }],
    ['another member signed in during the renewal', { renew: (s) => s.signIn(pair(token('member-c'))) }],
    ['the passkey step is cancelled', { stepUp: () => Promise.reject(cancelled) }],
    ['the passkey step is refused', { stepUp: () => Promise.reject(Object.assign(new Error('401'), { status: 401 })) }],
    ['the renewal fails', { renew: () => Promise.reject(new Error('offline')) }],
    ['the build has no passkey step', { stepUp: null }],
  ])('nothing leaves the device when %s, and the error says so', async (_name, options) => {
    const w = wire(undefined, options);
    const e = await w.failed();
    expect(e).toBeInstanceOf(SendNotStarted);
    expect(definiteRefusal(e)).toBeUndefined();
    expect(w.calls).toEqual([]);
  });

  it('keeps why the passkey step failed', async () => {
    const w = wire(undefined, { stepUp: () => Promise.reject(cancelled) });
    expect(((await w.failed()) as SendNotStarted).reason).toBe(cancelled);
  });

  it.each([
    ['closed', 201, SEND],
    ['a refusal', 422, { type: 'about:blank', title: 'No', status: 422, code: 'INSUFFICIENT_FUNDS' }],
  ])('an answer (%s) does not count after a sign-out, a change of member or a new sign-in while it was out', async (_name, status, body) => {
    for (const change of [(s: Session) => s.signOut(), (s: Session) => s.signIn(pair(token('member-c'))), (s: Session) => (s.signOut(), s.signIn(pair(token(ME))))]) {
      let answer!: (r: Response) => void;
      const w = wire(() => new Promise<Response>((r) => (answer = r)));
      const sending = w.failed();
      await vi.waitFor(() => expect(w.calls).toHaveLength(1));
      change(w.session);
      answer(json(status, body)());
      const e = await sending;
      expect(String(e)).toContain('Not signed in as this member');
      expect(e).not.toBeInstanceOf(SendNotStarted);
      expect(definiteRefusal(e)).toBeUndefined();
    }
  });

  it.each([
    [401, 'STEP_UP_REQUIRED'],
    [404, 'FEATURE_OFF'],
    [409, 'IDEMPOTENCY_CONFLICT'],
    [422, 'INSUFFICIENT_FUNDS'],
    [429, 'RATE_LIMITED'],
  ])('a %s %s from the server is a definite refusal, after one call', async (status, code) => {
    const w = wire(problem(status, code, { reason: 'why' }));
    const e = await w.failed();
    expect(definiteRefusal(e)).toMatchObject({ status, code, reason: 'why' });
    expect(e).not.toBeInstanceOf(SendNotStarted);
    expect(w.calls).toHaveLength(1);
  });

  it.each([
    ['a 408', problem(408, 'VALIDATION_FAILED')],
    ['a 499', problem(499, 'VALIDATION_FAILED')],
    ['an HTML 400', json(400, '<html>bad request</html>')],
    ['an empty 403', json(403, '')],
    ['a problem body with no code', json(422, { type: 'about:blank', title: 'No', status: 422 })],
    ['a code that is not the server\'s', problem(429, 'ThrottlingException')],
    ['a 500', problem(500, 'INTERNAL')],
    ['a 503', problem(503, 'PROVIDER_UNAVAILABLE')],
    ['a 201 that is not JSON', json(201, '<html>ok</html>')],
    ['a 201 with no body', json(201, '')],
    ['a 201 that is null', json(201, 'null')],
    ['a 201 with no id', json(201, { state: 'pending' })],
    ['a 201 with no state', json(201, { id: 's1' })],
    ['a 201 with an empty id', json(201, { id: '', state: 'pending' })],
    [
      'a lost connection',
      () => {
        throw new TypeError('Network request failed');
      },
    ],
  ])('%s is no answer: it throws, not as a refusal and not as nothing sent', async (_name, respond) => {
    const w = wire(respond);
    const e = await w.failed();
    expect(e).toBeInstanceOf(Error);
    expect(e).not.toBeInstanceOf(SendNotStarted);
    expect(definiteRefusal(e)).toBeUndefined();
    expect(String(e)).not.toContain(KEY);
    expect(w.calls).toHaveLength(1);
  });

  describe('time limit', () => {
    afterEach(() => vi.useRealTimers());

    it.each([
      ['the server never answers', () => new Promise<Response>(() => undefined)],
      ['the body never arrives', () => ({ ok: true, status: 201, text: () => new Promise<string>(() => undefined) }) as unknown as Response],
    ])('is no answer when %s, and the request is aborted', async (_name, respond) => {
      vi.useFakeTimers();
      const w = wire(respond);
      let outcome: unknown = 'waiting';
      void w.failed().then((e) => (outcome = e));
      await vi.advanceTimersByTimeAsync(SEND_CALL_TIMEOUT_MS - 1);
      expect(outcome).toBe('waiting');
      await vi.advanceTimersByTimeAsync(1);
      expect(String(outcome)).toContain('took too long');
      expect(outcome).not.toBeInstanceOf(SendNotStarted);
      expect(w.calls[0]!.signal?.aborted).toBe(true);
    });

    it('does not count the passkey step, and leaves no timer behind', async () => {
      vi.useFakeTimers();
      const w = wire(() => new Promise<Response>((r) => setTimeout(() => r(json(201, SEND)()), SEND_CALL_TIMEOUT_MS - 1)), {
        stepUp: () => new Promise<string>((r) => setTimeout(() => r('su-slow'), 4 * SEND_CALL_TIMEOUT_MS)),
      });
      const sending = w.send();
      await vi.advanceTimersByTimeAsync(5 * SEND_CALL_TIMEOUT_MS);
      expect(await sending).toEqual(SEND);
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});

// T-1859 (REQ-MKT-001): the four help-case calls use the contract paths; the two writes send the caller's key.
describe('help case binding (T-1859)', () => {
  it('binds list, open, read and reply, writes with a key', async () => {
    const seen: { method: string; path: string; key: string | null; body: unknown }[] = [];
    const fetch = (async (url: URL, init?: RequestInit) => {
      const u = new URL(url);
      seen.push({ method: init?.method ?? 'GET', path: u.pathname + u.search, key: new Headers(init?.headers).get('idempotency-key'), body: init?.body ? JSON.parse(String(init.body)) : undefined });
      return new Response(JSON.stringify({ items: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof globalThis.fetch;
    const api = sdkApi(createClient({ baseUrl: 'http://localhost:3000/v1', fetch }), memorySession('install-7f3a'), { esim: { usage: unused } } as unknown as Parameters<typeof sdkApi>[2]);
    const id = '0190b1c2-0000-7000-8000-000000000001';
    await api.help.list();
    await api.help.list(id);
    await api.help.open({ kind: 'travel', message: 'hi' }, 'key-00000001');
    await api.help.get(id);
    await api.help.reply(id, 'again', 'key-00000002');
    expect(seen).toEqual([
      { method: 'GET', path: '/v1/help/cases', key: null, body: undefined },
      { method: 'GET', path: `/v1/help/cases?cursor=${id}`, key: null, body: undefined },
      { method: 'POST', path: '/v1/help/cases', key: 'key-00000001', body: { kind: 'travel', message: 'hi' } },
      { method: 'GET', path: `/v1/help/cases/${id}`, key: null, body: undefined },
      { method: 'POST', path: `/v1/help/cases/${id}/messages`, key: 'key-00000002', body: { message: 'again' } },
    ]);
    const signal = new AbortController().signal;
    const signals: unknown[] = [];
    const spy = createClient({ baseUrl: 'http://localhost:3000/v1', fetch: (async (_url: URL, init?: RequestInit) => (signals.push(init?.signal), new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }))) as typeof globalThis.fetch });
    const bound = sdkApi(spy, memorySession('install-7f3a'), { esim: { usage: unused } } as unknown as Parameters<typeof sdkApi>[2]);
    await bound.help.list(undefined, signal);
    await bound.help.open({ kind: 'help', message: 'hi' }, 'key-00000001', signal);
    await bound.help.get(id, signal);
    await bound.help.reply(id, 'hi', 'key-00000002', signal);
    await bound.club.getCapabilities(signal);
    expect(signals).toEqual(Array(5).fill(signal));
  });
});

describe('notification preferences binding (T-1844)', () => {
  it('uses the contract paths, and sends the patch as given', async () => {
    const seen: { method: string; path: string; body: unknown }[] = [];
    const fetch = (async (url: URL, init?: RequestInit) => {
      seen.push({ method: init?.method ?? 'GET', path: new URL(url).pathname, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof globalThis.fetch;
    const client = createClient({ baseUrl: 'http://localhost:3000/v1', fetch });
    const api = sdkApi(client, memorySession('install-7f3a'), { esim: { usage: unused }, concierge: { start: unused } } as unknown as Parameters<typeof sdkApi>[2]);
    await api.notificationPreferences.get();
    await api.notificationPreferences.set({ language: null });
    expect(seen).toEqual([
      { method: 'GET', path: '/v1/me/notification-preferences', body: undefined },
      { method: 'PATCH', path: '/v1/me/notification-preferences', body: { language: null } },
    ]);
  });
});

describe('notification preferences calls can be abandoned (T-1844)', () => {
  it('passes the signal to the request of both calls', async () => {
    const signals: (AbortSignal | null | undefined)[] = [];
    const fetch = (async (_url: URL, init?: RequestInit) => {
      signals.push(init?.signal);
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof globalThis.fetch;
    const client = createClient({ baseUrl: 'http://localhost:3000/v1', fetch });
    const api = sdkApi(client, memorySession('install-7f3a'), { esim: { usage: unused }, concierge: { start: unused } } as unknown as Parameters<typeof sdkApi>[2]);
    const abort = new AbortController();
    await api.notificationPreferences.get(abort.signal);
    await api.notificationPreferences.set({ language: 'he' }, abort.signal);
    abort.abort();
    expect(signals.map((s) => s?.aborted)).toEqual([true, true]);
  });
});

describe('sign-out binding (T-1743, REQ-AUTH-007)', () => {
  it('one POST with the given refresh token as the bearer: no body, no key, no step-up, and nothing asked of the signed-in session', async () => {
    const seen: { method: string | undefined; path: string; body: unknown; headers: Headers; signal: AbortSignal | null | undefined }[] = [];
    const fetch = (async (url: URL, init?: RequestInit) => {
      seen.push({ method: init?.method, path: new URL(url).pathname, body: init?.body, headers: new Headers(init?.headers), signal: init?.signal });
      return new Response(null, { status: 204 });
    }) as typeof globalThis.fetch;
    const renew = vi.fn(async () => 'ACCESS-OF-THE-NEXT-MEMBER');
    const client = createClient({ baseUrl: 'http://localhost:3000/v1', fetch, getAccessToken: renew });
    const clientFor = (token: string) => createClient({ baseUrl: 'http://localhost:3000/v1', fetch, getAccessToken: () => token });
    const api = sdkApi(client, memorySession('install-7f3a'), { esim: { usage: unused }, clientFor, renew } as unknown as Parameters<typeof sdkApi>[2]);
    const abort = new AbortController();
    await expect(api.session.signOut('REFRESH-1', abort.signal)).resolves.toBeUndefined();
    expect(seen.map(({ method, path, body }) => ({ method, path, body }))).toEqual([{ method: 'POST', path: '/v1/auth/sign-out', body: undefined }]);
    expect(seen[0]!.headers.get('authorization')).toBe('Bearer REFRESH-1');
    for (const h of ['x-step-up', 'idempotency-key']) expect(seen[0]!.headers.has(h), h).toBe(false);
    expect(renew).not.toHaveBeenCalled();
    abort.abort();
    expect(seen[0]!.signal?.aborted).toBe(true);
  });
});

describe('add-on order reads (T-1836, REQ-ESIM-001)', () => {
  const order = (id: string, state: string, over: object = {}) => ({ id, sku: 's', kind: 'esim', title: 'p', state, price: { minor: '2500', currency: 'USD' }, creditApplied: { minor: '0', currency: 'USD' }, createdAt: '2026-11-01T09:00:00Z', updatedAt: '2026-11-01T09:00:00Z', ...over });
  const usage = { usedMb: 100, totalMb: 1024, leftPct: 90, expiresAt: '2026-11-20T00:00:00Z', polledAt: '2026-11-10T08:00:00Z' };

  /** The API over pages of orders, in the order given, and the one-order read of each. */
  function orders(pages: ReturnType<typeof order>[][], details: Record<string, object> = {}) {
    const seen: string[] = [];
    const signals: (AbortSignal | null | undefined)[] = [];
    const fetch = (async (url: URL, init?: RequestInit) => {
      const u = new URL(url);
      seen.push(`${init?.method ?? 'GET'} ${u.pathname}${u.search}`);
      signals.push(init?.signal);
      const id = u.pathname.split('/')[3];
      const n = Number(u.searchParams.get('cursor') ?? 0);
      const body = id ? { ...pages.flat().find((o) => o.id === id), ...details[id] } : { items: pages[n] ?? [], ...(n + 1 < pages.length ? { nextCursor: String(n + 1) } : {}) };
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof globalThis.fetch;
    const api = sdkApi(createClient({ baseUrl: 'http://localhost:3000/v1', fetch }), memorySession('install-7f3a'), {} as unknown as Parameters<typeof sdkApi>[2]);
    return { api, seen, signals };
  }

  it('the two reads call the contract paths', async () => {
    const o = orders([[order('o1', 'fulfilling')]]);
    const signal = new AbortController().signal;
    await o.api.club.listAddonOrders();
    await o.api.club.listAddonOrders({ kind: 'esim', cursor: '1' }, signal);
    await o.api.club.getAddonOrder('o1');
    await o.api.club.getAddonOrder('a/b?c', signal);
    expect(o.seen).toEqual(['GET /v1/addon-orders', 'GET /v1/addon-orders?kind=esim&cursor=1', 'GET /v1/addon-orders/o1', 'GET /v1/addon-orders/a%2Fb%3Fc']);
    expect([o.signals[1], o.signals[3]]).toEqual([signal, signal]);
  });

  it('the usage of a number is read from the eSIM order that holds it, across pages', async () => {
    const o = orders([[order('o1', 'fulfilling'), order('o2', 'fulfilled')], [order('o3', 'fulfilled')]], {
      o2: { fulfilment: { iccid: '111' }, usage: { ...usage, usedMb: 1 } },
      o3: { fulfilment: { iccid: '899' }, usage },
    });
    await expect(o.api.esim.getUsage('899')).resolves.toEqual({ iccid: '899', usedMb: 100, totalMb: 1024, expiresAt: '2026-11-20T00:00:00Z' });
    expect(o.seen).toEqual(['GET /v1/addon-orders?kind=esim', 'GET /v1/addon-orders/o2', 'GET /v1/addon-orders?kind=esim&cursor=1', 'GET /v1/addon-orders/o3']);
  });

  it('a number with no usage read yet answers as unavailable, and one no order holds as not found', async () => {
    const o = orders([[order('o1', 'fulfilled')]], { o1: { fulfilment: { iccid: '899' } } });
    await expect(o.api.esim.getUsage('899')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE', status: 503 });
    await expect(o.api.esim.getUsage('900')).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });
  });
});

describe('funding details binding (T-1759, REQ-WAL-002)', () => {
  it('reads and saves on /me/funding-details with no step-up and no idempotency key', async () => {
    const seen: { method: string; path: string; body: unknown; headers: Headers }[] = [];
    const fetch = (async (url: URL, init?: RequestInit) => {
      seen.push({ method: init?.method ?? 'GET', path: new URL(url).pathname + new URL(url).search, body: init?.body ? JSON.parse(String(init.body)) : undefined, headers: new Headers(init?.headers) });
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof globalThis.fetch;
    const client = createClient({ baseUrl: 'http://localhost:3000/v1', fetch, getStepUpToken: () => 'su' });
    const api = sdkApi(client, memorySession('install-7f3a'), { esim: { usage: unused } } as unknown as Parameters<typeof sdkApi>[2]);
    const body = { firstName: 'Avi', lastName: 'Example', email: 'avi@example.test' };
    await api.fundingDetails.get();
    await api.fundingDetails.set(body);
    expect(seen.map(({ method, path, body }) => ({ method, path, body }))).toEqual([
      { method: 'GET', path: '/v1/me/funding-details', body: undefined },
      { method: 'PATCH', path: '/v1/me/funding-details', body },
    ]);
    for (const { headers } of seen) for (const h of ['x-step-up', 'idempotency-key']) expect(headers.has(h), h).toBe(false);
  });
});
