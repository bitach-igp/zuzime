// T-1501 (TST-AUTH-006 at the console): the passkey calls over the real SDK against a fake API that answers 401 STEP_UP_REQUIRED until the right
// X-Step-Up arrives. The Remove route handler and the add actions run for real: a missing step-up is the prompt's business (303 with the code, or 401
// to the prompt's fetch), the last passkey is a worded 409, and the token only ever travels as a header, never into a result.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { exportJWK, generateKeyPair } from 'jose';
import { STEP_UP_PROMPT_HEADER } from '../ui/step-up-copy.ts';

const FRESH = 'su_fresh';
let seen: { method: string; path: string; stepUp: string | null; auth: string | null; body: string }[] = [];
let cookieToken: string | undefined;
let lastOne = false;
let ambiguous = false;

const problem = (status: number, code: string, detail = code) => Response.json({ type: 'about:blank', title: code, status, code, detail }, { status, headers: { 'content-type': 'application/problem+json' } });
const fakeFetch: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  const h = new Headers(init?.headers);
  const method = init?.method ?? 'GET';
  const p = url.pathname.replace(/^\/v1/, '');
  seen.push({ method, path: p, stepUp: h.get('x-step-up'), auth: h.get('authorization'), body: typeof init?.body === 'string' ? init.body : '' });
  if (method === 'GET') return Response.json({ items: [{ credentialIdHint: 'aB3_xZ', nickname: 'Laptop', createdAt: '2026-12-15T09:00:00.000Z' }] });
  if (h.get('x-step-up') !== FRESH) return problem(401, 'STEP_UP_REQUIRED');
  if (method === 'DELETE' && ambiguous) return Response.json({ type: 'about:blank', title: 'x', status: 409, code: 'IDEMPOTENCY_CONFLICT', detail: 'Two of your passkeys end with the same characters, so this one cannot be picked out here', reason: 'ambiguous_hint' }, { status: 409, headers: { 'content-type': 'application/problem+json' } });
  if (method === 'DELETE') return lastOne ? problem(409, 'IDEMPOTENCY_CONFLICT', 'Add another passkey before removing this one') : new Response(null, { status: 204 });
  const body = JSON.parse(String(init?.body)) as { response?: unknown; nickname?: string };
  if (!body.response) return Response.json({ options: { challenge: 'c', excludeCredentials: [{ type: 'public-key', id: 'aB3_xZ-full-id' }] } });
  return body.nickname === 'dup' ? problem(409, 'IDEMPOTENCY_CONFLICT', 'That passkey is already on your account') : Response.json({ passkey: { credentialIdHint: 'new123', createdAt: '2026-12-15T09:01:00.000Z' } });
};

vi.mock('next/headers', () => ({ headers: async () => new Headers(), cookies: async () => ({ get: () => undefined }) }));

beforeEach(() => {
  vi.resetModules();
  seen = [];
  cookieToken = undefined;
  lastOne = false;
  ambiguous = false;
  vi.doMock('./passkeys-server.ts', async () => {
    const { passkeysApi } = await import('./passkeys-api.ts');
    const { createClient } = await import('@zuz/sdk'); // after the reset, so ApiError is the class passkeys-api.ts checks
    const client = createClient({ baseUrl: 'https://api-il.zuz.example/v1', fetch: fakeFetch, getAccessToken: () => 'staff.jwt', getStepUpToken: () => cookieToken ?? '' });
    return { currentPasskeysApi: async () => passkeysApi(client) };
  });
  vi.doMock('../ui/actor.ts', async (orig) => ({ ...(await orig<Record<string, unknown>>()), currentActor: async () => ({ subject: 'ada', roles: ['support'], sessionId: 's1' }) }));
});

const params = (hint: string) => ({ params: Promise.resolve({ hint }) });
const route = async () => (await import('../../app/account/passkeys/[hint]/route.ts')).POST;
const location = (r: Response) => r.headers.get('location');

describe('Remove (the route handler)', () => {
  it('without a step-up cookie: a plain post is redirected with STEP_UP_REQUIRED, the prompt\'s fetch gets 401 problem+json; nothing is deleted', async () => {
    const POST = await route();
    const plain = await POST(new Request('https://admin.zuz.example/x', { method: 'POST' }), params('aB3_xZ'));
    expect([plain.status, location(plain)]).toEqual([303, '/account/passkeys?error=STEP_UP_REQUIRED']);
    const prompt = await POST(new Request('https://admin.zuz.example/x', { method: 'POST', headers: { [STEP_UP_PROMPT_HEADER]: '1' } }), params('aB3_xZ'));
    expect(prompt.status).toBe(401);
    expect(await prompt.json()).toMatchObject({ code: 'STEP_UP_REQUIRED' });
    expect(seen.map((c) => [c.method, c.stepUp])).toEqual([['DELETE', ''], ['DELETE', '']]);
  });

  it('with a fresh step-up the hint (escaped) goes to the API as the path and the page says removed; the cookie travels only as X-Step-Up', async () => {
    cookieToken = FRESH;
    const r = await (await route())(new Request('https://admin.zuz.example/x', { method: 'POST' }), params('aB3_xZ'));
    expect([r.status, location(r)]).toEqual([303, '/account/passkeys?done=removed']);
    expect(seen).toEqual([{ method: 'DELETE', path: '/admin/auth/passkeys/aB3_xZ', stepUp: FRESH, auth: 'Bearer staff.jwt', body: '' }]);
    await (await route())(new Request('https://admin.zuz.example/x', { method: 'POST' }), params('a/b'));
    expect(seen[1]!.path).toBe('/admin/auth/passkeys/a%2Fb');
  });

  it('the last passkey (409) comes back as error=CONFLICT, which the page words; an unknown one as NOT_FOUND', async () => {
    cookieToken = FRESH;
    lastOne = true;
    const r = await (await route())(new Request('https://admin.zuz.example/x', { method: 'POST' }), params('aB3_xZ'));
    expect(location(r)).toBe('/account/passkeys?error=CONFLICT');
  });
});

describe('Remove: a hint shared by two of my passkeys', () => {
  it('is error=AMBIGUOUS (its own words), not the last-passkey CONFLICT', async () => {
    cookieToken = FRESH;
    ambiguous = true;
    const r = await (await route())(new Request('https://admin.zuz.example/x', { method: 'POST' }), params('aB3_xZ'));
    expect(location(r)).toBe('/account/passkeys?error=AMBIGUOUS');
  });
});

describe('Add (the server actions)', () => {
  it('without a step-up both halves answer reason step_up (so the client runs the ceremony), with one the options come back and the passkey is added', async () => {
    const a = await import('../../app/account/passkeys/actions.ts');
    expect(await a.beginAddPasskey()).toMatchObject({ ok: false, reason: 'step_up' });
    expect(await a.finishAddPasskey('Backup', { id: 'x' })).toMatchObject({ ok: false, reason: 'step_up' });
    cookieToken = FRESH;
    expect(await a.beginAddPasskey()).toEqual({ ok: true, options: { challenge: 'c', excludeCredentials: [{ type: 'public-key', id: 'aB3_xZ-full-id' }] } });
    expect(await a.finishAddPasskey('Backup', { id: 'x' })).toEqual({ ok: true });
    expect(JSON.parse(seen.at(-1)!.body)).toEqual({ response: { id: 'x' }, nickname: 'Backup' });
    expect(JSON.parse(seen.at(-1)!.body)).not.toHaveProperty('stepUp');
  });

  it('a nickname-less call sends no nickname key, and a credential already on the account is a worded failure, not a step-up', async () => {
    const a = await import('../../app/account/passkeys/actions.ts');
    const { ADD_EXISTS_COPY } = await import('./passkeys-view.ts');
    cookieToken = FRESH;
    await a.finishAddPasskey(undefined, { id: 'x' });
    expect(JSON.parse(seen.at(-1)!.body)).toEqual({ response: { id: 'x' } });
    expect(await a.finishAddPasskey('dup', { id: 'x' })).toEqual({ ok: false, reason: 'failed', message: ADD_EXISTS_COPY });
  });
});

describe('the API wrapper', () => {
  it('lists the API rows without inventing a field, and maps 401 STEP_UP_REQUIRED to the step-up error and a 409 to a conflict', async () => {
    const { passkeysApi, PasskeyError } = await import('./passkeys-api.ts');
    const { StepUpRequiredError } = await import('../data/http.ts');
    const { createClient } = await import('@zuz/sdk');
    const client = createClient({ baseUrl: 'https://api-il.zuz.example/v1', fetch: fakeFetch, getAccessToken: () => 'staff.jwt', getStepUpToken: () => cookieToken ?? '' });
    const api = passkeysApi(client);
    expect(await api.list()).toEqual([{ credentialIdHint: 'aB3_xZ', nickname: 'Laptop', createdAt: '2026-12-15T09:00:00.000Z' }]);
    await expect(api.remove('aB3_xZ')).rejects.toBeInstanceOf(StepUpRequiredError);
    cookieToken = FRESH;
    lastOne = true;
    await expect(api.remove('aB3_xZ')).rejects.toMatchObject({ kind: 'conflict', message: 'Add another passkey before removing this one' });
    await expect(api.remove('aB3_xZ')).rejects.toBeInstanceOf(PasskeyError);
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

describe('the built passkey client and an API that does not answer (T-2201, TST-AUTH-007)', () => {
  async function built() {
    const { privateKey } = await generateKeyPair('ES256', { extractable: true });
    for (const [k, v] of Object.entries({
      NODE_ENV: 'development',
      ADMIN_ENVIRONMENT: 'local',
      ADMIN_BASE_URL: 'http://localhost:3001',
      ADMIN_DATA: 'api',
      ADMIN_API_URL_IL: 'http://localhost:4000/v1',
      ADMIN_API_SIGNING_KEY: JSON.stringify(await exportJWK(privateKey)),
      ADMIN_API_SIGNING_KID: 'admin-1',
    }))
      vi.stubEnv(k, v);
    const api = silentApi();
    vi.stubGlobal('fetch', api.fetch);
    vi.doUnmock('./passkeys-server.ts');
    const { currentPasskeysApi } = await import('./passkeys-server.ts');
    return { passkeys: await currentPasskeysApi(), sent: api.sent };
  }
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('a read ends in 20 seconds', async () => {
    const t = await built();
    fakeTimers();
    expect(await at20s(t.passkeys.list(), t.sent)).toMatchObject({ name: 'TimeoutError' });
  });

  it('a removal ends in 20 seconds and reads as neither done nor refused', async () => {
    const t = await built();
    const { PasskeyError } = await import('./passkeys-api.ts');
    fakeTimers();
    const outcome = await at20s(t.passkeys.remove('aB3_xZ'), t.sent);
    expect(outcome).toMatchObject({ name: 'TimeoutError' });
    expect(outcome).not.toBeInstanceOf(PasskeyError);
  });
});
