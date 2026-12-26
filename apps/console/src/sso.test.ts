// TST-AUTH-008 (T-1814): staff sign in through their institution's IdP. The console relays the API's browser binding at both ends
// (the start and the callback), keeps the verifier in the starting tab, and writes the token pair only for the tab that holds it.
// T-1815: an active staff member links their own account to their institution identity from the team page, over the same path.
// @vitest-environment jsdom
import { createHash } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createElement, StrictMode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const jar = vi.hoisted(() => ({ values: new Map<string, string>(), writes: [] as [string, string, Record<string, unknown>][] }));
/** What the proxy put on the request, and the answer of the passkey ceremony. */
const page = vi.hoisted(() => ({ headers: {} as Record<string, string>, stepUp: async (): Promise<boolean> => true }));

vi.mock('next/headers', () => ({
  headers: async () => new Headers(page.headers),
  cookies: async () => ({
    get: (name: string) => (jar.values.has(name) ? { name, value: jar.values.get(name)! } : undefined),
    set: (name: string, value: string, options: Record<string, unknown>) => {
      jar.writes.push([name, value, options]);
      jar.values.set(name, value);
    },
  }),
}));
vi.mock('next/navigation', () => ({ redirect: vi.fn(), useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('../app/step-up-flow.ts', () => ({ passkeyStepUp: () => page.stepUp() }));

import { Return } from '../app/sso/return/Return.tsx';
import { exchangeSso, startSso, startSsoLink } from '../app/sso/actions.ts';
import SignInPage from '../app/sign-in/page.tsx';
import { SignIn } from '../app/sign-in/SignIn.tsx';
import { LinkSso } from '../app/team/LinkSso.tsx';
import TeamPage from '../app/team/page.tsx';
import { t, type CopyKey } from './i18n.ts';
import { ACCESS_COOKIE, ACCESS_HEADER, DEVICE_COOKIE, encodeLanding, LANDING_HEADER, REFRESH_COOKIE, STEP_UP_COOKIE } from './session.ts';
import { beginLink, beginSso, challengeOf, finishReturn, makeVerifier, relayCallback, SSO_VERIFIER_KEY, type SsoResult } from './sso.ts';

// The page waits below allow 10 s for an answer on a loaded runner: the case itself must outlast them.
vi.setConfig({ testTimeout: 30_000 });

const INSTITUTION = '0192f3a0-0000-7000-8000-000000000001';
const STATE = 'S'.repeat(43);
const CODE = 'C'.repeat(43);
const CHALLENGE = 'h'.repeat(43);
/** The API's name for a state's binding cookie (apps/api institutions/staff-sso.ts). */
const nameOf = (state: string) => `__Host-sso-${createHash('sha256').update(state).digest('hex').slice(0, 24)}`;
const bindingOf = (state: string, value = 'b'.repeat(43), maxAge = 600) => `${nameOf(state)}=${value}; Max-Age=${maxAge}; Path=/; Secure; HttpOnly; SameSite=Lax`;
const clearOf = (state: string) => bindingOf(state, '', 0);
const IDP = 'https://idp.example/sso/authorize?state=x';
const PAIR = { accessToken: 'access-1', refreshToken: 'refresh-1', accessExpiresAt: '2099-01-01T00:00:00.000Z' };
const THREE = { 'cache-control': 'no-store', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer' };

/** The API as the server actions reach it: one scripted answer, every call recorded. */
const calls: { url: string; method: string; body: unknown }[] = [];
let reply: { status: number; body: unknown; setCookie?: string[] } | 'down' = 'down';
const fakeApi = (async (url: unknown, init?: RequestInit) => {
  calls.push({ url: String(url), method: String(init?.method), body: init?.body ? JSON.parse(String(init.body)) : undefined });
  if (reply === 'down') throw new TypeError('fetch failed');
  const headers = new Headers({ 'content-type': 'application/json' });
  for (const c of reply.setCookie ?? []) headers.append('set-cookie', c);
  return new Response(JSON.stringify(reply.body), { status: reply.status, headers });
}) as typeof fetch;
const problem = (status: number, code: string) => ({ status, body: { type: 'about:blank', title: 't', status, code } });

const realFetch = globalThis.fetch;
beforeEach(() => {
  calls.length = 0;
  jar.values.clear();
  jar.writes.length = 0;
  reply = 'down';
  window.sessionStorage.clear();
  page.headers = {};
  page.stepUp = async () => true;
  vi.stubEnv('CONSOLE_ENVIRONMENT', 'local');
  vi.stubEnv('CONSOLE_API_URL', 'http://localhost:3000/v1');
  vi.stubGlobal('fetch', fakeApi);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('verifier', () => {
  it('is 32 random bytes as 43 base64url characters, a new one each time', () => {
    const all = Array.from({ length: 20 }, makeVerifier);
    for (const v of all) expect(v).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(new Set(all).size).toBe(all.length);
  });

  it('its challenge is the base64url SHA-256 (RFC 7636 appendix B)', async () => {
    expect(await challengeOf('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
  });
});

describe('start', () => {
  const started = (url = IDP, setCookie = [bindingOf(STATE)]) => ({ status: 200, body: { url, state: STATE, expiresAt: '2099-01-01T00:00:00.000Z' }, setCookie });

  it('the tab keeps the verifier under one key and sends only its SHA-256', async () => {
    const sent: unknown[] = [];
    const go = vi.fn();
    const failure = await beginSso(INSTITUTION, async (id, challenge) => (sent.push(id, challenge), { ok: true, url: IDP }), window.sessionStorage, go);
    expect(failure).toBeUndefined();
    const verifier = window.sessionStorage.getItem(SSO_VERIFIER_KEY)!;
    expect(window.sessionStorage.length).toBe(1);
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(sent).toEqual([INSTITUTION, createHash('sha256').update(verifier).digest('base64url')]);
    expect(go.mock.calls).toEqual([[IDP]]);
  });

  it.each([
    ['a refusal', async (): Promise<SsoResult<{ url: string }>> => ({ ok: false, error: 'off' }), 'off'],
    ['a call that does not arrive', async (): Promise<SsoResult<{ url: string }>> => Promise.reject(new TypeError('offline')), 'unavailable'],
  ])('%s leaves no verifier and goes nowhere', async (_name, start, error) => {
    const go = vi.fn();
    expect(await beginSso(INSTITUTION, start, window.sessionStorage, go)).toBe(error);
    expect(window.sessionStorage.length).toBe(0);
    expect(go).not.toHaveBeenCalled();
  });

  it("calls startStaffSso with the console's device id and sets exactly one cookie, with the API's attributes", async () => {
    jar.values.set(DEVICE_COOKIE, 'console-device-1');
    reply = started();
    expect(await startSso(INSTITUTION, CHALLENGE)).toEqual({ ok: true, url: IDP });
    expect(calls).toEqual([{ url: `http://localhost:3000/v1/institutions/${INSTITUTION}/sso/start`, method: 'POST', body: { deviceId: 'console-device-1', challenge: CHALLENGE } }]);
    expect(jar.writes).toEqual([[nameOf(STATE), 'b'.repeat(43), { maxAge: 600, path: '/', secure: true, httpOnly: true, sameSite: 'lax' }]]);
  });

  it('mints the device id when this console has none', async () => {
    reply = started();
    await startSso(INSTITUTION, CHALLENGE);
    const device = jar.values.get(DEVICE_COOKIE)!;
    expect(device).toMatch(/^console-/);
    expect(calls[0]!.body).toEqual({ deviceId: device, challenge: CHALLENGE });
  });

  it.each([
    ['staging', 'http://idp.example/authorize'],
    ['staging', 'javascript:alert(1)'],
    ['production', 'http://localhost/authorize'],
    ['local', 'javascript:alert(1)'],
    ['local', 'data:text/html,x'],
    ['local', 'not an address'],
  ])('on %s the IdP address %s is refused and no binding is set', async (environment, url) => {
    vi.resetModules();
    vi.stubEnv('CONSOLE_ENVIRONMENT', environment);
    vi.stubEnv('CONSOLE_API_URL', 'https://api.example.com/v1');
    jar.values.set(DEVICE_COOKIE, 'console-device-1');
    reply = started(url);
    const fresh = await import('../app/sso/actions.ts');
    expect(await fresh.startSso(INSTITUTION, CHALLENGE)).toEqual({ ok: false, error: 'refused' });
    expect(jar.writes).toEqual([]);
  });

  it('a local console follows an http IdP address', async () => {
    jar.values.set(DEVICE_COOKIE, 'console-device-1');
    reply = started('http://localhost:4000/authorize');
    expect(await startSso(INSTITUTION, CHALLENGE)).toEqual({ ok: true, url: 'http://localhost:4000/authorize' });
  });

  it.each([
    ['no cookie', []],
    ['two cookies', [bindingOf(STATE), 'other=1; Path=/']],
    ['a session cookie name', [`${ACCESS_COOKIE}=x; Max-Age=600; Path=/; Secure; HttpOnly; SameSite=Lax`]],
    ['the binding of another state', [bindingOf('T'.repeat(43))]],
    ['a Domain attribute', [`${bindingOf(STATE)}; Domain=example.com`]],
    ['no HttpOnly', [`${nameOf(STATE)}=b; Max-Age=600; Path=/; Secure; SameSite=Lax`]],
  ])('an answer with %s sets nothing and is refused', async (_name, setCookie) => {
    jar.values.set(DEVICE_COOKIE, 'console-device-1');
    reply = started(IDP, setCookie);
    expect(await startSso(INSTITUTION, CHALLENGE)).toEqual({ ok: false, error: 'refused' });
    expect(jar.writes).toEqual([]);
  });

  it.each([
    ['not-a-uuid', CHALLENGE],
    [`${INSTITUTION}/../x`, CHALLENGE],
    [INSTITUTION, 'short'],
  ])('institution %s with challenge %s makes no call', async (institution, challenge) => {
    expect(await startSso(institution, challenge)).toEqual({ ok: false, error: 'refused' });
    expect(calls).toEqual([]);
  });

  it('FEATURE_OFF reads as off, an outage as unavailable, any other answer as refused', async () => {
    jar.values.set(DEVICE_COOKIE, 'console-device-1');
    reply = problem(404, 'FEATURE_OFF');
    expect(await startSso(INSTITUTION, CHALLENGE)).toEqual({ ok: false, error: 'off' });
    reply = problem(503, 'PROVIDER_UNAVAILABLE');
    expect(await startSso(INSTITUTION, CHALLENGE)).toEqual({ ok: false, error: 'unavailable' });
    reply = 'down';
    expect(await startSso(INSTITUTION, CHALLENGE)).toEqual({ ok: false, error: 'unavailable' });
    reply = problem(422, 'VALIDATION_FAILED');
    expect(await startSso(INSTITUTION, CHALLENGE)).toEqual({ ok: false, error: 'refused' });
    expect(jar.writes).toEqual([]);
  });

  it('the sign-in page offers the institution button only for a uuid institution', async () => {
    const page = async (query?: Record<string, string | string[]>) => renderToStaticMarkup(await SignInPage(query ? { searchParams: Promise.resolve(query) } : {}));
    const today = await page();
    expect(today).not.toContain('sign-in-sso');
    for (const institution of ['', 'abc', `${INSTITUTION}x`, [INSTITUTION, INSTITUTION]]) expect(await page({ institution })).toBe(today);
    const offered = await page({ institution: INSTITUTION });
    expect(offered).toContain('data-testid="sign-in-sso"');
    expect(offered).toContain(t('signin.sso', 'en'));
    expect(offered).toContain('data-testid="sign-in-passkey"');
  });
});

describe('callback relay', () => {
  let server: http.Server;
  let apiUrl: string;
  const seen: { url: string; cookie: string | undefined }[] = [];
  /** The `x-forwarded-for` of each of those calls, as the console sent it. */
  const addresses: (string | string[] | undefined)[] = [];
  let answer: { status: number; headers: Record<string, string | string[]>; body?: string } = { status: 302, headers: {} };
  const HOST = 'console.example.com';
  const RETURN = `https://${HOST}/sso/return`;
  const REFUSED = '/sso/return#error=refused';

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      seen.push({ url: req.url ?? '', cookie: req.headers.cookie });
      addresses.push(req.headers['x-forwarded-for']);
      res.writeHead(answer.status, answer.headers);
      res.end(answer.body);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    apiUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });
  beforeEach(() => {
    seen.length = 0;
    addresses.length = 0;
    vi.stubGlobal('fetch', realFetch);
    answer = { status: 302, headers: { location: `${RETURN}#code=${CODE}`, 'set-cookie': clearOf(STATE) } };
  });

  const COOKIES = [`${ACCESS_COOKIE}=secret-access`, `${REFRESH_COOKIE}=secret-refresh`, `${DEVICE_COOKIE}=console-device-1`, `${nameOf('T'.repeat(43))}=other-flow`, `${nameOf(STATE)}=bound`].join('; ');
  const browser = (query: string, cookie = COOKIES, host = HOST, forwardedFor?: string) =>
    new Request(`http://internal:3200/v1/sso/callback${query}`, { headers: { host, ...(cookie ? { cookie } : {}), ...(forwardedFor === undefined ? {} : { 'x-forwarded-for': forwardedFor }) } });
  const relay = (request: Request, environment = 'staging', url = apiUrl) => relayCallback(request, { apiUrl: url, environment });
  const shape = (res: Response) => ({
    status: res.status,
    location: res.headers.get('location'),
    cookies: res.headers.getSetCookie(),
    ...Object.fromEntries(Object.keys(THREE).map((k) => [k, res.headers.get(k)])),
  });
  const refused = { status: 302, location: REFUSED, cookies: [clearOf(STATE)], ...THREE };

  it('forwards code, state, error and that one binding cookie, and nothing else', async () => {
    await relay(browser(`?code=idp-code&state=${STATE}&error=access_denied&error_description=text&extra=1`));
    expect(seen).toEqual([{ url: `/v1/sso/callback?code=idp-code&state=${STATE}&error=access_denied`, cookie: `${nameOf(STATE)}=bound` }]);
  });

  it('sends no cookie when the browser holds no binding for the state', async () => {
    await relay(browser(`?code=c&state=${'U'.repeat(43)}`));
    await relay(browser('?code=c'));
    expect(seen.map((s) => s.cookie)).toEqual([undefined, undefined]);
  });

  /** The callback as the console's load balancer hands it over, answered by the route on this API. */
  const arrive = async (forwardedFor: string | undefined) => {
    vi.resetModules();
    vi.stubEnv('CONSOLE_API_URL', apiUrl);
    const route = await import('../app/v1/sso/callback/route.ts');
    return route.GET(browser(`?code=c&state=${STATE}`, COOKIES, HOST, forwardedFor));
  };

  it.each([
    ['198.51.100.7', '198.51.100.7'],
    ['6.6.6.6, 198.51.100.7', '198.51.100.7'],
    ['2001:db8::1', '2001:db8::1'],
  ])("of x-forwarded-for %s the API gets %s alone, beside the binding cookie (T-2253, TST-AUTH-008)", async (header, sent) => {
    await arrive(header);
    expect(addresses).toEqual([sent]);
    expect(seen.map((s) => s.cookie)).toEqual([`${nameOf(STATE)}=bound`]);
  });

  it.each([undefined, '', 'not an address', '198.51.100.7, unknown', '198.51.100.7,'])('with x-forwarded-for %j the API gets no address (T-2253)', async (header) => {
    await arrive(header);
    expect(addresses).toEqual([undefined]);
    expect(seen.map((s) => s.cookie)).toEqual([`${nameOf(STATE)}=bound`]);
  });

  it("status 429 is too many tries: its own result, the cookie cleared and no part of the API's body (T-2253, TST-AUTH-008)", async () => {
    answer = { status: 429, headers: { 'content-type': 'application/problem+json', 'retry-after': '120' }, body: JSON.stringify({ title: 'limited', status: 429, code: 'RATE_LIMITED' }) };
    const res = await relay(browser(`?code=c&state=${STATE}`));
    expect(shape(res)).toEqual({ ...refused, location: '/sso/return#error=tooMany' });
    expect([...res.headers.keys()].sort()).toEqual(['cache-control', 'location', 'referrer-policy', 'set-cookie', 'x-frame-options']);
    expect(await res.text()).toBe('');
  });

  it("returns the API's 302 to the console's own return page, with its cookie clear and the three headers", async () => {
    const res = await relay(browser(`?code=c&state=${STATE}`));
    expect(shape(res)).toEqual({ status: 302, location: `${RETURN}#code=${CODE}`, cookies: [clearOf(STATE)], ...THREE });
  });

  it('is what GET /v1/sso/callback answers, on the configured API', async () => {
    vi.resetModules();
    vi.stubEnv('CONSOLE_API_URL', apiUrl);
    answer.headers['location'] = `http://localhost:3200/sso/return#error=unavailable`;
    const fresh = await import('../app/v1/sso/callback/route.ts');
    const res = await fresh.GET(browser(`?code=c&state=${STATE}`, COOKIES, 'localhost:3200'));
    expect(shape(res)).toEqual({ status: 302, location: 'http://localhost:3200/sso/return#error=unavailable', cookies: [clearOf(STATE)], ...THREE });
    expect(seen).toHaveLength(1);
  });

  it.each([
    ['another origin', `https://other.example/sso/return#code=${CODE}`],
    ['another port', `https://${HOST}:8443/sso/return#code=${CODE}`],
    ['a longer host', `https://${HOST}.other.example/sso/return#code=${CODE}`],
    ['another path', `https://${HOST}/sso/return/x#code=${CODE}`],
    ['the sign-in path', `https://${HOST}/sign-in`],
    ['a query', `${RETURN}?next=x#code=${CODE}`],
    ['userinfo', `https://someone@${HOST}/sso/return#code=${CODE}`],
    ['plain http outside a local console', `http://${HOST}/sso/return#code=${CODE}`],
    ['a relative address', `//other.example/sso/return`],
  ])('a location with %s gives the refused result', async (_name, location) => {
    answer.headers['location'] = location;
    expect(shape(await relay(browser(`?code=c&state=${STATE}`)))).toEqual(refused);
  });

  it.each([200, 303, 401, 404])('status %s gives the refused result', async (status) => {
    answer.status = status;
    expect(shape(await relay(browser(`?code=c&state=${STATE}`)))).toEqual(refused);
  });

  it('a 302 with no location gives the refused result', async () => {
    answer = { status: 302, headers: {} };
    expect(shape(await relay(browser(`?code=c&state=${STATE}`)))).toEqual(refused);
  });

  /** The API's answer did not come: the same address, cookie clear and headers as a refusal, saying something else. */
  const unanswered = { ...refused, location: '/sso/return#error=unanswered' };

  it.each([500, 502, 503, 504])('status %s is no answer (T-2210, TST-AUTH-008)', async (status) => {
    answer.status = status;
    expect(shape(await relay(browser(`?code=c&state=${STATE}`)))).toEqual(unanswered);
  });

  it('an API that cannot be reached is no answer (T-2210)', async () => {
    expect(shape(await relay(browser(`?code=c&state=${STATE}`), 'staging', 'http://127.0.0.1:1/v1'))).toEqual(unanswered);
  });

  it('an API that does not answer in 10 seconds is no answer (T-2210)', async () => {
    const soon = AbortSignal.timeout.bind(AbortSignal);
    const limit = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => soon(50));
    vi.stubGlobal('fetch', ((_url: unknown, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason as Error)))) as typeof fetch);
    expect(shape(await relay(browser(`?code=c&state=${STATE}`)))).toEqual(unanswered);
    expect(limit).toHaveBeenCalledWith(10_000);
  });

  it('passes on no cookie but the clear of this binding', async () => {
    answer.headers['set-cookie'] = [`${ACCESS_COOKIE}=other; Path=/`, bindingOf(STATE), clearOf('T'.repeat(43))];
    const res = await relay(browser(`?code=c&state=${STATE}`));
    expect(res.headers.get('location')).toBe(`${RETURN}#code=${CODE}`);
    expect(res.headers.getSetCookie()).toEqual([]);
  });

  it('logs no code, state or cookie', async () => {
    const lines: string[] = [];
    for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, level).mockImplementation((...a) => void lines.push(a.join(' ')));
    vi.spyOn(process.stdout, 'write').mockImplementation((c) => (lines.push(String(c)), true));
    await relay(browser(`?code=idp-code&state=${STATE}`));
    await relay(browser(`?code=idp-code&state=${STATE}`), 'staging', 'http://127.0.0.1:1/v1');
    expect(lines.join('')).not.toMatch(new RegExp(`idp-code|${STATE}|bound|${CODE}`));
  });
});

describe('return', () => {
  const VERIFIER = 'v'.repeat(43);
  const hold = () => window.sessionStorage.setItem(SSO_VERIFIER_KEY, VERIFIER);
  const held = () => window.sessionStorage.getItem(SSO_VERIFIER_KEY);
  const run = (hash: string) => finishReturn({ hash, storage: window.sessionStorage, exchange: exchangeSso });
  const signedIn = { status: 200, body: { tokens: PAIR, institutionId: INSTITUTION } };

  it('a code with a verifier exchanges once and writes the pair as httpOnly cookies', async () => {
    hold();
    reply = signedIn;
    expect(await run(`#code=${CODE}`)).toBe('signed_in');
    expect(calls).toEqual([{ url: 'http://localhost:3000/v1/sso/exchange', method: 'POST', body: { code: CODE, verifier: VERIFIER } }]);
    expect(jar.writes.map(([n, v, o]) => [n, v, o['httpOnly'], o['sameSite']])).toEqual([
      [ACCESS_COOKIE, 'access-1', true, 'strict'],
      [REFRESH_COOKIE, 'refresh-1', true, 'strict'],
    ]);
    expect(held()).toBeNull();
  });

  it('a code with no verifier makes no call', async () => {
    reply = signedIn;
    expect(await run(`#code=${CODE}`)).toBe('start_again');
    expect(calls).toEqual([]);
    expect(jar.writes).toEqual([]);
  });

  it.each([
    ['refusal', problem(401, 'UNAUTHENTICATED'), 'refused'],
    ['limit', problem(429, 'RATE_LIMITED'), 'tooMany'],
    ['FEATURE_OFF', problem(404, 'FEATURE_OFF'), 'off'],
    ['outage', problem(503, 'PROVIDER_UNAVAILABLE'), 'unavailable'],
    ['no answer', 'down' as const, 'unavailable'],
  ])('after a %s the verifier is gone and no cookie is written', async (_name, answered, outcome) => {
    hold();
    reply = answered;
    expect(await run(`#code=${CODE}`)).toBe(outcome);
    expect(held()).toBeNull();
    expect(jar.writes).toEqual([]);
    expect(calls).toHaveLength(1);
  });

  it('a call to the action that does not arrive reads as unavailable, and the verifier is gone', async () => {
    hold();
    expect(await finishReturn({ hash: `#code=${CODE}`, storage: window.sessionStorage, exchange: async () => Promise.reject(new TypeError('offline')) })).toBe('unavailable');
    expect(held()).toBeNull();
  });

  it.each([
    ['#error=refused', 'refused'],
    ['#error=unavailable', 'unavailable'],
    ['#error=unanswered', 'unavailable'],
    ['#error=tooMany', 'tooMany'],
    ['#error=anything-else', 'refused'],
  ])('%s reads as %s, makes no call and ends the verifier', async (hash, outcome) => {
    hold();
    expect(await run(hash)).toBe(outcome);
    expect(calls).toEqual([]);
    expect(held()).toBeNull();
  });

  it('a visit with no fragment makes no call and leaves a pending verifier', async () => {
    hold();
    expect(await run('')).toBe('start_again');
    expect(calls).toEqual([]);
    expect(held()).toBe(VERIFIER);
  });

  const open = async (hash: string) => {
    window.history.replaceState(null, '', `/sso/return${hash}`);
    render(createElement(StrictMode, null, createElement(Return, { locale: 'en' })));
    const atOnce = window.location.hash;
    // Wait for the page to finish, however long the answer takes.
    await waitFor(() => expect(screen.getByRole('status').textContent).not.toBe(t('sso.working', 'en')), { timeout: 10_000 });
    return atOnce;
  };

  it.each([
    [`#code=${CODE}`, problem(401, 'UNAUTHENTICATED'), 'sso.refused', 1],
    [`#code=${CODE}`, problem(503, 'PROVIDER_UNAVAILABLE'), 'sso.unavailable', 1],
    [`#code=${CODE}`, problem(404, 'FEATURE_OFF'), 'sso.off', 1],
    ['#error=refused', 'down' as const, 'sso.refused', 0],
    ['#error=unanswered', 'down' as const, 'sso.unavailable', 0],
  ])('the page removes %s from the address at once, says one line and offers sign-in', async (hash, answered, key, made) => {
    hold();
    reply = answered;
    expect(await open(hash)).toBe('');
    expect(window.location.hash).toBe('');
    expect(window.location.pathname).toBe('/sso/return');
    expect(screen.getByRole('status').textContent).toBe(t(key as 'sso.refused', 'en'));
    expect(screen.getByTestId('sso-sign-in').getAttribute('href')).toBe('/sign-in');
    expect(calls).toHaveLength(made);
  });

  it.each([
    ['en', false, 'Too many attempts. Try again in a few minutes.'],
    ['he', false, 'יותר מדי ניסיונות. נסו שוב בעוד כמה דקות.'],
    ['en', true, 'Too many attempts. Try again in a few minutes.'],
    ['he', true, 'יותר מדי ניסיונות. נסו שוב בעוד כמה דקות.'],
  ] as const)('a callback past the limit reads as too many tries (%s, a link: %s) and leaves no verifier (T-2253, TST-AUTH-008)', async (locale, link, words) => {
    if (link) await beginLink({ stepUp: async () => true, start: async () => ({ ok: true, url: IDP }), storage: window.sessionStorage, go: () => {} });
    else hold();
    window.history.replaceState(null, '', '/sso/return#error=tooMany');
    render(createElement(StrictMode, null, createElement(Return, { locale })));
    await waitFor(() => expect(screen.getByRole('status').textContent).not.toBe(t('sso.working', locale)), { timeout: 10_000 });
    expect(screen.getByRole('status').textContent).toBe(words);
    expect(screen.getByTestId(link ? 'sso-team' : 'sso-sign-in').getAttribute('href')).toBe(link ? '/team' : '/sign-in');
    expect(screen.queryByTestId(link ? 'sso-sign-in' : 'sso-team')).toBeNull();
    expect(window.sessionStorage.length).toBe(0);
    expect(calls).toEqual([]);
  });

  it('a tab with no verifier exchanges nothing and offers sign-in', async () => {
    reply = signedIn;
    expect(await open(`#code=${CODE}`)).toBe('');
    expect(screen.getByRole('status').textContent).toBe(t('sso.startAgain', 'en'));
    expect(screen.getByTestId('sso-sign-in').getAttribute('href')).toBe('/sign-in');
    expect(calls).toEqual([]);
  });

  it('the fragment stays off the address when the router writes its own copy back after the first removal', async () => {
    window.history.replaceState(null, '', `/sso/return#code=${CODE}`);
    render(createElement(Return, { locale: 'en' }));
    window.history.replaceState(null, '', `/sso/return#code=${CODE}`);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(window.location.hash).toBe('');
  });

  it('the action takes strings only', async () => {
    expect(await exchangeSso({} as never, VERIFIER)).toEqual({ ok: false, error: 'refused' });
    expect(await exchangeSso(CODE, undefined as never)).toEqual({ ok: false, error: 'refused' });
    expect(calls).toEqual([]);
  });
});

describe('link', () => {
  const ROLES = ['staff', 'finance', 'admin'] as const;
  const ME = '0192f3a0-0000-7000-8000-0000000000aa';
  const ACCESS = `h.${Buffer.from(JSON.stringify({ sub: ME })).toString('base64url')}.s`;
  const signedInAs = (role: (typeof ROLES)[number]) => {
    page.headers = { [LANDING_HEADER]: encodeLanding({ kind: 'dashboard', institution: { id: INSTITUTION, name: 'Institution' }, role } as never), [ACCESS_HEADER]: ACCESS };
    jar.values.set(STEP_UP_COOKIE, 'step-up-1');
  };
  const started = (url = IDP, setCookie = [bindingOf(STATE, 'b'.repeat(43), 300)]) => ({ status: 200, body: { url, state: STATE, expiresAt: '2099-01-01T00:00:00.000Z' }, setCookie });

  const teamPage = async (capabilities: () => Response) => {
    vi.stubGlobal('fetch', (async (url: unknown) => {
      if (String(url).endsWith('/me/capabilities')) return capabilities();
      return Response.json({ staff: [{ partyId: ME, role: 'admin', active: true }], invites: [], pendingGrants: [] });
    }) as typeof fetch);
    return renderToStaticMarkup(await TeamPage());
  };
  const flags = (on: unknown) => () => Response.json({ features: { 'auth.orgSso': on }, entitlements: {}, membership: null });

  it.each(ROLES)('the team page offers it to active staff (%s) while the flag is on, and says what follows', async (role) => {
    signedInAs(role);
    const html = await teamPage(flags(true));
    expect(html).toContain('data-testid="team-link-sso"');
    expect(html).toContain(t('sso.link.button', 'en'));
    expect(html).toContain(t('sso.link.note', 'en').replaceAll("'", '&#x27;'));
  });

  it.each([
    ['off', flags(false)],
    ['absent', () => Response.json({ features: {}, entitlements: {}, membership: null })],
    ['not a boolean', flags('true')],
    ['unreadable', () => Response.json({ type: 'about:blank', title: 't', status: 503, code: 'PROVIDER_UNAVAILABLE' }, { status: 503 })],
  ])('the team page offers nothing while the flag is %s', async (_name, capabilities) => {
    signedInAs('admin');
    const html = await teamPage(capabilities);
    expect(html).toContain('data-testid="team-table"');
    expect(html).not.toContain('team-link-sso');
    expect(html).not.toContain(t('sso.link.note', 'en').replaceAll("'", '&#x27;'));
  });

  it('the control names nobody: it has no field', () => {
    const html = renderToStaticMarkup(createElement(LinkSso, { locale: 'en' }));
    expect(html).not.toMatch(/<(input|select|textarea)/);
  });

  const press = async () => {
    render(createElement(LinkSso, { locale: 'en' }));
    fireEvent.click(screen.getByTestId('team-link-sso'));
    // Both kinds of case here end on the alert: wait for it, however long the answer takes.
    await waitFor(() => screen.getByRole('alert'), { timeout: 10_000 });
  };

  it('a cancelled passkey confirmation starts nothing and keeps no attempt', async () => {
    signedInAs('staff');
    reply = started();
    page.stepUp = async () => false;
    await press();
    expect(screen.getByRole('alert').textContent).toBe(t('sso.link.cancelled', 'en'));
    expect(calls).toEqual([]);
    expect(window.sessionStorage.length).toBe(0);
    expect((screen.getByTestId('team-link-sso') as HTMLButtonElement).disabled).toBe(false);
  });

  it('a confirmation that finds the sign-in ended starts nothing and says so (T-2210, TST-AUTH-008)', async () => {
    const started = vi.fn();
    const stepUp = async (signedOut: () => void) => (signedOut(), false);
    expect(await beginLink({ stepUp, start: started, storage: window.sessionStorage, go: () => {} })).toBe('signed_out');
    expect(started).not.toHaveBeenCalled();
    expect(window.sessionStorage.length).toBe(0);
  });

  it.each([
    [problem(409, 'IDEMPOTENCY_CONFLICT'), 'sso.link.already'],
    [problem(429, 'RATE_LIMITED'), 'sso.link.tooMany'],
    [problem(404, 'FEATURE_OFF'), 'sso.link.off'],
    [problem(404, 'NOT_FOUND'), 'sso.link.off'],
    [problem(503, 'PROVIDER_UNAVAILABLE'), 'sso.link.unavailable'],
    ['down' as const, 'sso.link.unavailable'],
    [problem(401, 'STEP_UP_REQUIRED'), 'sso.link.refused'],
    [problem(401, 'UNAUTHENTICATED'), 'error.signedOut'],
    [problem(422, 'VALIDATION_FAILED'), 'sso.link.refused'],
  ] as const)('an answer of %j reads as the line %s, and keeps no attempt', async (answered, key) => {
    signedInAs('staff');
    reply = answered;
    await press();
    expect(screen.getByRole('alert').textContent).toBe(t(key as CopyKey, 'en'));
    expect(calls).toHaveLength(1);
    expect(jar.writes).toEqual([]);
    expect(window.sessionStorage.length).toBe(0);
  });

  it('confirms the passkey first, then starts for the signed-in person with the bearer, the step-up and the challenge', async () => {
    signedInAs('finance');
    const order: string[] = [];
    let sent: Headers | undefined;
    vi.stubGlobal('fetch', (async (url: unknown, init?: RequestInit) => {
      order.push('start');
      sent = new Headers(init?.headers);
      reply = started();
      return fakeApi(url as string, init);
    }) as typeof fetch);
    const go = vi.fn();
    expect(await beginLink({ stepUp: async () => (order.push('step-up'), true), start: startSsoLink, storage: window.sessionStorage, go })).toBeUndefined();
    const verifier = window.sessionStorage.getItem(SSO_VERIFIER_KEY)!;
    expect(order).toEqual(['step-up', 'start']);
    expect(calls).toEqual([{ url: `http://localhost:3000/v1/institutions/${INSTITUTION}/sso/link/start`, method: 'POST', body: { challenge: createHash('sha256').update(verifier).digest('base64url') } }]);
    expect([sent?.get('authorization'), sent?.get('x-step-up')]).toEqual([`Bearer ${ACCESS}`, 'step-up-1']);
    expect(jar.writes).toEqual([[nameOf(STATE), 'b'.repeat(43), { maxAge: 300, path: '/', secure: true, httpOnly: true, sameSite: 'lax' }]]);
    expect(go.mock.calls).toEqual([[IDP]]);
  });

  it.each([
    ['an IdP address that is not https', started('javascript:alert(1)')],
    ['no binding cookie', started(IDP, [])],
  ])('an answer with %s sets nothing and is refused', async (_name, answered) => {
    signedInAs('staff');
    reply = answered;
    expect(await startSsoLink(CHALLENGE)).toEqual({ ok: false, error: 'refused' });
    expect(jar.writes).toEqual([]);
  });

  it('the action makes no call without a staff session or with a challenge that is not one', async () => {
    reply = started();
    expect(await startSsoLink(CHALLENGE)).toEqual({ ok: false, error: 'signed_out' });
    page.headers = { [LANDING_HEADER]: encodeLanding({ kind: 'no_access' }), [ACCESS_HEADER]: ACCESS };
    expect(await startSsoLink(CHALLENGE)).toEqual({ ok: false, error: 'refused' });
    signedInAs('staff');
    expect(await startSsoLink('short')).toEqual({ ok: false, error: 'refused' });
    expect(await startSsoLink({} as never)).toEqual({ ok: false, error: 'refused' });
    expect(calls).toEqual([]);
    expect(jar.writes).toEqual([]);
  });

  const begin = () => beginLink({ stepUp: async () => true, start: async () => ({ ok: true, url: IDP }), storage: window.sessionStorage, go: () => {} });
  const finish = (hash: string) => finishReturn({ hash, storage: window.sessionStorage, exchange: exchangeSso });
  const exchanged = { status: 200, body: { tokens: PAIR, institutionId: INSTITUTION } };

  it('the return of a link attempt replaces the pair and reads as linked; the attempt serves once', async () => {
    await begin();
    reply = exchanged;
    expect(await finish(`#code=${CODE}`)).toBe('linked');
    expect(jar.writes.map(([n, v]) => [n, v])).toEqual([
      [ACCESS_COOKIE, 'access-1'],
      [REFRESH_COOKIE, 'refresh-1'],
    ]);
    expect(window.sessionStorage.length).toBe(0);
    expect(await finish(`#code=${CODE}`)).toBe('start_again');
    expect(calls).toHaveLength(1);
  });

  it('a return with a verifier and no link attempt is a sign-in, also after a link attempt the tab left', async () => {
    reply = exchanged;
    window.sessionStorage.setItem(SSO_VERIFIER_KEY, 'v'.repeat(43));
    expect(await finish(`#code=${CODE}`)).toBe('signed_in');
    await begin();
    await beginSso(INSTITUTION, async () => ({ ok: true, url: IDP }), window.sessionStorage, () => {});
    expect(await finish(`#code=${CODE}`)).toBe('signed_in');
    expect(window.sessionStorage.length).toBe(0);
  });

  it.each([
    ['#error=refused', 'down' as const, 'link_refused'],
    ['#error=unavailable', 'down' as const, 'link_unavailable'],
    ['#error=unanswered', 'down' as const, 'link_unconfirmed'],
    ['#error=tooMany', 'down' as const, 'link_tooMany'],
    [`#code=${CODE}`, problem(401, 'UNAUTHENTICATED'), 'link_unconfirmed'],
    [`#code=${CODE}`, problem(429, 'RATE_LIMITED'), 'link_unconfirmed'],
    [`#code=${CODE}`, problem(404, 'FEATURE_OFF'), 'link_unconfirmed'],
    [`#code=${CODE}`, problem(503, 'PROVIDER_UNAVAILABLE'), 'link_unconfirmed'],
    [`#code=${CODE}`, 'down' as const, 'link_unconfirmed'],
  ])('a link attempt that returns %s reads as its own line', async (hash, answered, outcome) => {
    await begin();
    reply = answered;
    expect(await finish(hash)).toBe(outcome);
    expect(window.sessionStorage.length).toBe(0);
    expect(jar.writes).toEqual([]);
  });

  it('a link attempt whose exchange call does not arrive reads as not confirmed', async () => {
    await begin();
    expect(await finishReturn({ hash: `#code=${CODE}`, storage: window.sessionStorage, exchange: async () => Promise.reject(new TypeError('offline')) })).toBe('link_unconfirmed');
    expect(window.sessionStorage.length).toBe(0);
  });

  const open = async (hash: string) => {
    window.history.replaceState(null, '', `/sso/return${hash}`);
    render(createElement(StrictMode, null, createElement(Return, { locale: 'en' })));
    // Wait for the page to finish, however long the answer takes.
    await waitFor(() => expect(screen.getByRole('status').textContent).not.toBe(t('sso.working', 'en')), { timeout: 10_000 });
  };

  it('the return page says the account is linked and leads back to the team page', async () => {
    await begin();
    reply = exchanged;
    await open(`#code=${CODE}`);
    expect(screen.getByRole('status').textContent).toBe(t('sso.link.done', 'en'));
    expect(screen.getByText(t('sso.link.note', 'en'))).toBeTruthy();
    expect(screen.getByTestId('sso-team').getAttribute('href')).toBe('/team');
    expect(screen.queryByTestId('sso-sign-in')).toBeNull();
    expect(calls.map((c) => c.url)).toEqual(['http://localhost:3000/v1/sso/exchange']);
  });

  it.each([
    ['#error=refused', 'down' as const, 'sso.link.refused'],
    ['#error=unavailable', 'down' as const, 'sso.link.unavailable'],
    ['#error=unanswered', 'down' as const, 'sso.link.unconfirmed'],
    [`#code=${CODE}`, problem(401, 'UNAUTHENTICATED'), 'sso.link.unconfirmed'],
    [`#code=${CODE}`, 'down' as const, 'sso.link.unconfirmed'],
  ])('the return page of a link attempt with %s, answered %j, says %s and leads back to the team page', async (hash, answered, key) => {
    await begin();
    reply = answered;
    await open(hash);
    expect(screen.getByRole('status').textContent).toBe(t(key as CopyKey, 'en'));
    expect(screen.queryByText(t('sso.link.note', 'en'))).toBeNull();
    expect(screen.getByTestId('sso-team').getAttribute('href')).toBe('/team');
  });
});

/** A `fetch` that never answers; `sent` resolves when a request reaches it. */
function silentApi() {
  let reached: () => void = () => undefined;
  const sent = new Promise<void>((r) => (reached = r));
  const fetch = (() => (reached(), new Promise<Response>(() => undefined))) as typeof globalThis.fetch;
  return { fetch, sent };
}
/** What the call has come to once 20 seconds have passed since its request was sent, and not a millisecond before. */
async function at20s(call: Promise<unknown>, sent: Promise<void>): Promise<unknown> {
  let outcome: unknown = 'waiting';
  void call.then((v) => (outcome = { answered: v }), (e: unknown) => (outcome = e));
  await sent;
  await vi.advanceTimersByTimeAsync(19_999);
  expect(outcome).toBe('waiting');
  await vi.advanceTimersByTimeAsync(1);
  return outcome;
}
// Only the timers are faked: signing a token and reading a module take real turns of the event loop.
const fakeTimers = () => void vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

describe('the sign-in actions and an API that does not answer (T-2201, TST-AUTH-007)', () => {
  const signedInMember = () => {
    const access = `h.${Buffer.from(JSON.stringify({ sub: '0192f3a0-0000-7000-8000-0000000000aa' })).toString('base64url')}.s`;
    page.headers = { [LANDING_HEADER]: encodeLanding({ kind: 'dashboard', institution: { id: INSTITUTION, name: 'Institution' }, role: 'admin' } as never), [ACCESS_HEADER]: access };
  };
  afterEach(() => void vi.useRealTimers());

  it.each([
    ['the start', () => startSso(INSTITUTION, CHALLENGE)],
    ['the link start', () => (signedInMember(), startSsoLink(CHALLENGE))],
    ['the exchange', () => exchangeSso(CODE, 'v'.repeat(43))],
  ])('%s ends in 20 seconds as unavailable', async (_name, call) => {
    const api = silentApi();
    vi.stubGlobal('fetch', api.fetch);
    fakeTimers();
    expect(await at20s(call(), api.sent)).toEqual({ answered: { ok: false, error: 'unavailable' } });
    expect(jar.writes.filter(([name]) => name !== DEVICE_COOKIE)).toEqual([]);
  });
});

describe("the API's per-address limit (TST-AUTH-008, T-2154)", () => {
  /** Every call's `x-forwarded-for`, as the console sent it. */
  const forwarded = (): (string | null)[] => {
    const seen: (string | null)[] = [];
    vi.stubGlobal('fetch', (async (url: unknown, init?: RequestInit) => {
      seen.push(new Headers(init?.headers).get('x-forwarded-for'));
      return fakeApi(url as string, init);
    }) as typeof fetch);
    return seen;
  };
  const startAnswer = { status: 200, body: { url: IDP, state: STATE, expiresAt: '2099-01-01T00:00:00.000Z' }, setCookie: [bindingOf(STATE)] };
  const exchanged = { status: 200, body: { tokens: PAIR, institutionId: INSTITUTION } };

  it("the start and the exchange carry the browser's address as this server's proxy saw it", async () => {
    // The last entry is the one the console's own load balancer added.
    page.headers = { 'x-forwarded-for': '6.6.6.6, 198.51.100.7' };
    const seen = forwarded();
    reply = startAnswer;
    expect(await startSso(INSTITUTION, CHALLENGE)).toEqual({ ok: true, url: IDP });
    expect(jar.writes.map(([n]) => n)).toContain(nameOf(STATE));
    reply = exchanged;
    expect(await exchangeSso(CODE, 'v'.repeat(43))).toEqual({ ok: true });
    expect(seen).toEqual(['198.51.100.7', '198.51.100.7']);
  });

  it.each([[undefined], ['not an address']])('with the header %s neither call sends an address', async (header) => {
    page.headers = header === undefined ? {} : { 'x-forwarded-for': header };
    const seen = forwarded();
    reply = startAnswer;
    await startSso(INSTITUTION, CHALLENGE);
    reply = exchanged;
    await exchangeSso(CODE, 'v'.repeat(43));
    expect(seen).toEqual([null, null]);
  });

  const limited = { status: 429, body: { type: 'about:blank', title: 't', status: 429, code: 'RATE_LIMITED', retryAfterSeconds: 120 } };
  const WORDS = { en: 'Too many attempts. Try again in a few minutes.', he: 'יותר מדי ניסיונות. נסו שוב בעוד כמה דקות.' } as const;

  it.each(['en', 'he'] as const)('a start past the limit reads as too many tries (%s)', async (locale) => {
    reply = limited;
    render(createElement(SignIn, { demo: false, locale, institution: INSTITUTION }));
    fireEvent.click(screen.getByTestId('sign-in-sso'));
    await waitFor(() => screen.getByTestId('sign-in-sso-error'), { timeout: 10_000 });
    expect(screen.getByTestId('sign-in-sso-error').textContent).toBe(WORDS[locale]);
    expect(window.sessionStorage.length).toBe(0);
    expect(calls).toHaveLength(1);
  });

  it.each(['en', 'he'] as const)('an exchange past the limit reads as too many tries (%s)', async (locale) => {
    reply = limited;
    window.sessionStorage.setItem(SSO_VERIFIER_KEY, 'v'.repeat(43));
    window.history.replaceState(null, '', `/sso/return#code=${CODE}`);
    render(createElement(StrictMode, null, createElement(Return, { locale })));
    await waitFor(() => expect(screen.getByRole('status').textContent).not.toBe(t('sso.working', locale)), { timeout: 10_000 });
    expect(screen.getByRole('status').textContent).toBe(WORDS[locale]);
    expect(screen.getByTestId('sso-sign-in').getAttribute('href')).toBe('/sign-in');
  });
});
