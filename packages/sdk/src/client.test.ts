import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { ERROR_CODES, fromWire, toWire, money } from '@zuz/domain';
import { ApiError, createClient, operationHeaders, type Schemas } from './client.ts';
import fs from 'node:fs';

interface Call {
  url: string;
  init: RequestInit;
}

function fakeFetch(handler: (c: Call) => { status: number; body?: unknown; problem?: boolean }) {
  const calls: Call[] = [];
  const f = (async (input: URL | RequestInfo, init?: RequestInit) => {
    const c = { url: String(input), init: init ?? {} };
    calls.push(c);
    const r = handler(c);
    const text = r.body === undefined ? '' : JSON.stringify(r.body);
    return new Response(r.status === 204 ? null : text, { status: r.status, headers: { 'content-type': r.problem ? 'application/problem+json' : 'application/json' } });
  }) as typeof fetch;
  return { fetch: f, calls };
}

const headersOf = (c: Call) => Object.fromEntries(Object.entries((c.init.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));

interface ParsedOp {
  idempotency: boolean;
  stepUp: boolean | 'when-asked';
  staffSession: boolean;
  line: number;
}

/** Reads the header declarations of every operation under `paths:` (stops at the top-level `components:`). */
function parseContract(): { ops: Map<string, ParsedOp>; componentsLine: number } {
  const yaml = fs.readFileSync(new URL('../../../contracts/openapi.yaml', import.meta.url), 'utf8');
  const ops = new Map<string, ParsedOp>();
  let path = '';
  let cur: ParsedOp | undefined;
  let componentsLine = -1;
  const lines = yaml.split('\n');
  for (const [i, line] of lines.entries()) {
    if (/^components:/.test(line)) {
      componentsLine = i;
      break;
    }
    const p = /^ {2}(\/[^:]+):\s*$/.exec(line);
    if (p) path = p[1]!;
    const m = /^ {4}(get|post|patch|delete):\s*$/.exec(line);
    if (m) {
      cur = { idempotency: false, stepUp: false, staffSession: false, line: i };
      ops.set(`${m[1]!} ${path}`, cur);
    }
    if (!cur) continue;
    if (line.includes('#/components/parameters/IdempotencyKey')) cur.idempotency = true;
    if (line.includes('#/components/parameters/StaffSessionSecret') || /\{ name: X-Staff-Session, in: header/.test(line)) cur.staffSession = true;
    if (line.includes('#/components/parameters/StepUp')) cur.stepUp = true;
    else if (/\{ name: X-Step-Up, in: header/.test(line)) cur.stepUp = 'when-asked';
  }
  return { ops, componentsLine };
}

describe('step-up when asked (TST-AUTH-006)', () => {
  const ID = '11111111-1111-4111-8111-111111111111';
  const setup = (opts: { withToken?: boolean; token?: () => Promise<string> | string } = {}) => {
    const { fetch, calls } = fakeFetch(() => ({ status: 200, body: {} }));
    let asked = 0;
    const getStepUpToken = opts.token ?? (() => 'su-secret-1');
    const api = createClient({
      baseUrl: 'https://api.zuz.example/v1',
      fetch,
      getAccessToken: () => 'tok',
      newIdempotencyKey: () => 'generated-key',
      ...(opts.withToken === false ? {} : { getStepUpToken: () => { asked++; return getStepUpToken(); } }),
    });
    return { api, calls, asked: () => asked };
  };

  it('per-diem status with stepUp: true asks once and sends x-step-up and an idempotency key', async () => {
    const { api, calls, asked } = setup();
    await api.post('/per-diem/{id}/card/status', { path: { id: ID }, body: { status: 'active' }, stepUp: true });
    expect(asked()).toBe(1);
    const h = headersOf(calls[0]!);
    expect(h['x-step-up']).toBe('su-secret-1');
    expect(h['idempotency-key']).toBe('generated-key');
  });

  it('per-diem status without stepUp asks nothing and sends no x-step-up', async () => {
    const { api, calls, asked } = setup();
    await api.post('/per-diem/{id}/card/status', { path: { id: ID }, body: { status: 'frozen' } });
    expect(asked()).toBe(0);
    const h = headersOf(calls[0]!);
    expect(h['x-step-up']).toBeUndefined();
    expect(h['idempotency-key']).toBe('generated-key');
  });

  it('card status behaves the same way', async () => {
    const { api, calls, asked } = setup();
    await api.post('/cards/{id}/status', { path: { id: ID }, body: { status: 'active' }, stepUp: true });
    await api.post('/cards/{id}/status', { path: { id: ID }, body: { status: 'frozen' } });
    expect(asked()).toBe(1);
    expect(headersOf(calls[0]!)['x-step-up']).toBe('su-secret-1');
    expect(headersOf(calls[0]!)['idempotency-key']).toBe('generated-key');
    expect(headersOf(calls[1]!)['x-step-up']).toBeUndefined();
    expect(headersOf(calls[1]!)['idempotency-key']).toBe('generated-key');
  });

  it('stepUp: true on an operation that always steps up asks once, not twice', async () => {
    const { api, calls, asked } = setup();
    await api.post('/me/closure', { stepUp: true } as never);
    expect(asked()).toBe(1);
    expect(headersOf(calls[0]!)['x-step-up']).toBe('su-secret-1');
  });

  it('stepUp: true where the contract has no header rejects before any fetch, naming the operation and not the token', async () => {
    const { api, calls, asked } = setup();
    const err = await api.get('/per-diem', { stepUp: true }).catch((e: unknown) => e as Error);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain('get /per-diem');
    expect((err as Error).message).not.toContain('su-secret-1');
    expect(calls).toHaveLength(0);
    expect(asked()).toBe(0);
  });

  it('replacing a closed virtual card always steps up and sends the key the caller kept (T-1777)', async () => {
    const { api, calls, asked } = setup();
    await api.post('/cards/virtual', { idempotencyKey: 'replace-key-1' });
    expect(operationHeaders['post /cards/virtual']).toEqual({ idempotency: true, stepUp: true });
    expect(asked()).toBe(1);
    expect(headersOf(calls[0]!)).toMatchObject({ 'x-step-up': 'su-secret-1', 'idempotency-key': 'replace-key-1' });
    expect(calls[0]!.init.body).toBeUndefined();
  });

  it('passkey registration sends x-step-up only when asked, and no idempotency key (T-1740)', async () => {
    const { api, calls, asked } = setup();
    await api.post('/auth/passkeys/register', { body: { deviceId: 'd-1', purpose: 'register' } });
    await api.post('/auth/passkeys/register', { body: { deviceId: 'd-1', purpose: 'register' }, stepUp: true });
    expect(asked()).toBe(1);
    expect(calls.map((c) => headersOf(c)['x-step-up'])).toEqual([undefined, 'su-secret-1']);
    expect(headersOf(calls[1]!)['idempotency-key']).toBeUndefined();
  });

  it('sign-out sends the bearer alone: no idempotency key, no step-up, no body; its 204 reads as undefined (T-1742)', async () => {
    const { fetch, calls } = fakeFetch(() => ({ status: 204 }));
    let asked = 0;
    const api = createClient({ baseUrl: 'https://api.zuz.example/v1', fetch, getAccessToken: () => 'rt_1', getStepUpToken: () => (asked++, 'su'), newIdempotencyKey: () => 'generated-key' });
    const out = await api.post('/auth/sign-out');
    expectTypeOf(out).toEqualTypeOf<void>();
    expect(out).toBeUndefined();
    expect(calls[0]!.url).toBe('https://api.zuz.example/v1/auth/sign-out');
    expect(headersOf(calls[0]!)).toEqual({ accept: 'application/json, application/problem+json', authorization: 'Bearer rt_1' });
    expect(calls[0]!.init.body).toBeUndefined();
    expect(asked).toBe(0);
    expect(operationHeaders).not.toHaveProperty('post /auth/sign-out');
  });

  it('removing a passkey always steps up, names it by its hint, and sends no idempotency key and no body (T-1744)', async () => {
    const { fetch, calls } = fakeFetch(() => ({ status: 204 }));
    const api = createClient({ baseUrl: 'https://api.zuz.example/v1', fetch, getAccessToken: () => 'tok', getStepUpToken: () => 'su-secret-1', newIdempotencyKey: () => 'generated-key' });
    await expect(api.delete('/me/passkeys/{credentialId}', { path: { credentialId: 'AbC-_9' } })).resolves.toBeUndefined();
    expect(calls[0]!.url).toBe('https://api.zuz.example/v1/me/passkeys/AbC-_9');
    expect(headersOf(calls[0]!)).toEqual({ accept: 'application/json, application/problem+json', authorization: 'Bearer tok', 'x-step-up': 'su-secret-1' });
    expect(calls[0]!.init.body).toBeUndefined();
    expect(operationHeaders['delete /me/passkeys/{credentialId}']).toEqual({ idempotency: false, stepUp: true });
    expect(operationHeaders).not.toHaveProperty('get /me/passkeys');
  });

  it('signing a device out always steps up, sends its id as one path segment, and no idempotency key and no body (T-1745)', async () => {
    const { fetch, calls } = fakeFetch(() => ({ status: 204 }));
    const api = createClient({ baseUrl: 'https://api.zuz.example/v1', fetch, getAccessToken: () => 'tok', getStepUpToken: () => 'su-secret-1', newIdempotencyKey: () => 'generated-key' });
    await expect(api.delete('/me/devices/{deviceId}', { path: { deviceId: 'a/b?c#d %2E' } })).resolves.toBeUndefined();
    expect(calls[0]!.url).toBe('https://api.zuz.example/v1/me/devices/a%2Fb%3Fc%23d%20%252E');
    expect(headersOf(calls[0]!)).toEqual({ accept: 'application/json, application/problem+json', authorization: 'Bearer tok', 'x-step-up': 'su-secret-1' });
    expect(calls[0]!.init.body).toBeUndefined();
    expect(operationHeaders['delete /me/devices/{deviceId}']).toEqual({ idempotency: false, stepUp: true });
    expect(operationHeaders).not.toHaveProperty('get /me/devices');
  });

  it('ending a staff IdP link always steps up and sends the reason with no idempotency key (T-1816)', async () => {
    const { fetch, calls } = fakeFetch(() => ({ status: 200, body: { unlinked: true, sessionsRevoked: 2 } }));
    const api = createClient({ baseUrl: 'https://api.zuz.example/v1', fetch, getAccessToken: () => 'tok', getStepUpToken: () => 'su-secret-1', newIdempotencyKey: () => 'generated-key' });
    const r = await api.post('/admin/institutions/{id}/staff/{partyId}/sso-unlink', { path: { id: ID, partyId: 'p-1' }, body: { reason: 'Not expected' } });
    expect([r.unlinked, r.sessionsRevoked]).toEqual([true, 2]);
    expect(calls[0]!.url).toBe(`https://api.zuz.example/v1/admin/institutions/${ID}/staff/p-1/sso-unlink`);
    expect(headersOf(calls[0]!)).toMatchObject({ 'x-step-up': 'su-secret-1' });
    expect(headersOf(calls[0]!)).not.toHaveProperty('idempotency-key');
    expect(operationHeaders['post /admin/institutions/{id}/staff/{partyId}/sso-unlink']).toEqual({ idempotency: false, stepUp: true });
  });

  it('blocking and unblocking an assistant client send the step-up and a key, with the client id in the body (T-1873)', async () => {
    const { fetch, calls } = fakeFetch(() => ({ status: 200, body: {} }));
    const api = createClient({ baseUrl: 'https://api.zuz.example/v1', fetch, getAccessToken: () => 'tok', getStepUpToken: () => 'su-secret-1', newIdempotencyKey: () => 'generated-key' });
    const body = { clientId: 'https://assistant.example/oauth/client.json', reason: 'Reported' };
    await api.post('/admin/assistant-clients/block', { body });
    await api.post('/admin/assistant-clients/unblock', { body, idempotencyKey: 'attempt-1' });
    expect(calls.map((c) => c.url)).toEqual(['https://api.zuz.example/v1/admin/assistant-clients/block', 'https://api.zuz.example/v1/admin/assistant-clients/unblock']);
    expect(calls.map((c) => headersOf(c)['x-step-up'])).toEqual(['su-secret-1', 'su-secret-1']);
    expect(calls.map((c) => headersOf(c)['idempotency-key'])).toEqual(['generated-key', 'attempt-1']);
    expect(calls.map((c) => JSON.parse(c.init.body as string))).toEqual([body, body]);
    for (const path of ['block', 'unblock']) expect(operationHeaders[`post /admin/assistant-clients/${path}`]).toEqual({ idempotency: true, stepUp: true });
    expect(operationHeaders).not.toHaveProperty('get /admin/assistant-clients');
  });

  it('signing a gate of a flag sends the step-up and a key, the caller\'s own when it gives one (T-2294)', async () => {
    const { fetch, calls } = fakeFetch(() => ({ status: 201, body: { gate: 'security', outcome: 'met', note: 'CI run 1', by: 'Ada', at: '2026-12-30T09:00:00.000Z' } }));
    const api = createClient({ baseUrl: 'https://api.zuz.example/v1', fetch, getAccessToken: () => 'tok', getStepUpToken: () => 'su-secret-1', newIdempotencyKey: () => 'generated-key' });
    const body = { gate: 'security', outcome: 'met', note: 'CI run 1' } as const;
    const r = await api.post('/admin/flags/{key}/gates', { path: { key: 'wallet.enabled' }, body });
    await api.post('/admin/flags/{key}/gates', { path: { key: 'wallet.enabled' }, body, idempotencyKey: 'attempt-1' });
    expect(r.by).toBe('Ada');
    expect(calls[0]!.url).toBe('https://api.zuz.example/v1/admin/flags/wallet.enabled/gates');
    expect(calls.map((c) => headersOf(c)['x-step-up'])).toEqual(['su-secret-1', 'su-secret-1']);
    expect(calls.map((c) => headersOf(c)['idempotency-key'])).toEqual(['generated-key', 'attempt-1']);
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual(body);
    expect(operationHeaders['post /admin/flags/{key}/gates']).toEqual({ idempotency: true, stepUp: true });
  });

  it('revoking one member\'s assistant grant sends the step-up and a key, with both ids in the path (T-1874)', async () => {
    const { fetch, calls } = fakeFetch(() => ({ status: 200, body: { id: 'g-1', revokedAt: '2026-12-24T09:00:00.000Z' } }));
    const api = createClient({ baseUrl: 'https://api.zuz.example/v1', fetch, getAccessToken: () => 'tok', getStepUpToken: () => 'su-secret-1', newIdempotencyKey: () => 'generated-key' });
    const r = await api.post('/admin/customers/{id}/agent-grants/{grantId}/revoke', { path: { id: ID, grantId: 'g-1' }, body: { reason: 'Reported' } });
    expect(r.revokedAt).toBe('2026-12-24T09:00:00.000Z');
    expect(calls[0]!.url).toBe(`https://api.zuz.example/v1/admin/customers/${ID}/agent-grants/g-1/revoke`);
    expect(headersOf(calls[0]!)).toMatchObject({ 'x-step-up': 'su-secret-1', 'idempotency-key': 'generated-key' });
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({ reason: 'Reported' });
    expect(operationHeaders['post /admin/customers/{id}/agent-grants/{grantId}/revoke']).toEqual({ idempotency: true, stepUp: true });
  });

  it('stepUp: true with no getStepUpToken on a when-asked operation rejects before any fetch', async () => {
    const { api, calls } = setup({ withToken: false });
    await expect(api.post('/cards/{id}/status', { path: { id: ID }, body: { status: 'active' }, stepUp: true })).rejects.toThrow(/step-up/);
    expect(calls).toHaveLength(0);
  });

  it('a refused passkey (getStepUpToken rejects) sends nothing', async () => {
    const { api, calls } = setup({ token: () => Promise.reject(new Error('passkey refused')) });
    await expect(api.post('/per-diem/{id}/card/status', { path: { id: ID }, body: { status: 'active' }, stepUp: true })).rejects.toThrow('passkey refused');
    expect(calls).toHaveLength(0);
  });
});

describe('a per-diem send and its close take the caller\'s own key (T-1735, REQ-PAY-005)', () => {
  const ID = '11111111-1111-4111-8111-111111111111';
  const body = { toPartyId: ID, amount: toWire(money(1n, 'USD')) };
  const setup = () => {
    const { fetch, calls } = fakeFetch(() => ({ status: 200, body: {} }));
    let asked = 0;
    let minted = 0;
    const api = createClient({ baseUrl: 'https://api.zuz.example/v1', fetch, getAccessToken: () => 'tok', getStepUpToken: () => (asked++, 'su'), newIdempotencyKey: () => (minted++, 'generated-key') });
    return { api, calls, asked: () => asked, minted: () => minted };
  };

  it.each([
    ['post /per-diem-sends/close', {}],
    ['post /per-diem-sends/close', { idempotencyKey: '' }],
    ['post /per-diem/{id}/sends', { path: { id: ID }, body }],
    ['post /per-diem/{id}/sends', { path: { id: ID }, body, idempotencyKey: '' }],
    // T-1965: the close of a conversion key settles the key it is given; a generated one would close a key nobody used.
    ['post /fx/conversions/close', {}],
    ['post /fx/conversions/close', { idempotencyKey: '' }],
  ])('%s with %o rejects before any fetch, passkey or key of its own', async (op, opts) => {
    const { api, calls, asked, minted } = setup();
    await expect(api.post(op.slice('post '.length) as '/per-diem-sends/close', opts as never)).rejects.toThrow(`${op} needs the caller's Idempotency-Key`);
    expect([calls.length, asked(), minted()]).toEqual([0, 0, 0]);
  });

  it('with the key given, both send exactly it', async () => {
    const { api, calls, minted } = setup();
    await api.post('/per-diem-sends/close', { idempotencyKey: 'member-key-1' });
    await api.post('/per-diem/{id}/sends', { path: { id: ID }, body, idempotencyKey: 'member-key-2' });
    expect(calls.map((c) => headersOf(c)['idempotency-key'])).toEqual(['member-key-1', 'member-key-2']);
    expect(minted()).toBe(0);
  });

  it('the close of a conversion key sends exactly the key given, with no step-up (T-1965)', async () => {
    const { api, calls, asked, minted } = setup();
    await api.post('/fx/conversions/close', { idempotencyKey: 'member-key-3' });
    expect(headersOf(calls[0]!)['idempotency-key']).toBe('member-key-3');
    expect(headersOf(calls[0]!)['x-step-up']).toBeUndefined();
    expect([asked(), minted()]).toEqual([0, 0]);
  });

  it('cancel still takes a generated key: nothing is stored under it', async () => {
    const { api, calls } = setup();
    await api.post('/per-diem/{id}/sends/{sendId}/cancel', { path: { id: ID, sendId: ID } });
    expect(headersOf(calls[0]!)['idempotency-key']).toBe('generated-key');
  });
});

describe('sdk client', () => {
  it('sends the bearer token, JSON body, path and query params', async () => {
    const { fetch, calls } = fakeFetch(() => ({ status: 200, body: { items: [], nextCursor: undefined } }));
    const api = createClient({ baseUrl: 'https://api.zuz.example/v1/', fetch, getAccessToken: () => 'tok' });
    const page = await api.get('/accounts/{id}/transactions', { path: { id: '11111111-1111-4111-8111-111111111111' }, query: { limit: 10 } });
    expect(page.items).toEqual([]);
    expect(calls[0]!.url).toBe('https://api.zuz.example/v1/accounts/11111111-1111-4111-8111-111111111111/transactions?limit=10');
    expect(headersOf(calls[0]!)['authorization']).toBe('Bearer tok');
  });

  it('adds Idempotency-Key and X-Step-Up exactly where the contract declares them', async () => {
    const { fetch, calls } = fakeFetch(() => ({ status: 201, body: { id: 'x', state: 'created', amount: toWire(money(5000n, 'ILS')) } }));
    const api = createClient({ baseUrl: 'https://api.zuz.example/v1', fetch, getAccessToken: () => 'tok', getStepUpToken: () => 'su', newIdempotencyKey: () => 'generated-key' });
    const t = await api.post('/transfers', { body: { toPartyId: '11111111-1111-4111-8111-111111111111', amount: toWire(money(5000n, 'ILS')) } });
    expect(fromWire(t.amount)).toEqual(money(5000n, 'ILS'));
    const h = headersOf(calls[0]!);
    expect(h['idempotency-key']).toBe('generated-key');
    expect(h['x-step-up']).toBe('su');
    expect(h['content-type']).toBe('application/json');
    await api.get('/me/capabilities');
    const h2 = headersOf(calls[1]!);
    expect(h2['idempotency-key']).toBeUndefined();
    expect(h2['x-step-up']).toBeUndefined();
  });

  it('a new allowance schedule carries X-Step-Up and the caller\'s Idempotency-Key (T-1886, REQ-AUTH-006)', async () => {
    const { fetch, calls } = fakeFetch(() => ({ status: 201, body: {} }));
    const api = createClient({ baseUrl: 'https://api.zuz.example/v1', fetch, getAccessToken: () => 'tok', getStepUpToken: () => 'su' });
    await api.post('/institutions/{id}/allowance-schedules', { path: { id: '11111111-1111-4111-8111-111111111111' }, body: { name: 'Weekly', amount: toWire(money(5000n, 'ILS')), cadence: 'weekly', cohort: { kind: 'all' } }, idempotencyKey: 'attempt-1' });
    expect(headersOf(calls[0]!)).toMatchObject({ 'x-step-up': 'su', 'idempotency-key': 'attempt-1' });
  });

  it('reuses the caller-supplied idempotency key on retry (REQ-PAY-005)', async () => {
    let n = 0;
    const { fetch, calls } = fakeFetch(() => (++n === 1 ? { status: 503, problem: true, body: { type: 'x', title: 'x', status: 503, code: 'PROVIDER_UNAVAILABLE' } } : { status: 201, body: { id: 'x', state: 'created', amount: toWire(money(1n, 'USD')) } }));
    const api = createClient({ baseUrl: 'https://api.zuz.example/v1', fetch, getAccessToken: () => 'tok', getStepUpToken: () => 'su' });
    const body = { toPartyId: '11111111-1111-4111-8111-111111111111', amount: toWire(money(1n, 'USD')) };
    await expect(api.post('/transfers', { body, idempotencyKey: 'client-key-1' })).rejects.toBeInstanceOf(ApiError);
    await api.post('/transfers', { body, idempotencyKey: 'client-key-1' });
    expect(calls.map((c) => headersOf(c)['idempotency-key'])).toEqual(['client-key-1', 'client-key-1']);
  });

  it('maps problem+json to ApiError with the closed code set', async () => {
    const { fetch } = fakeFetch(() => ({ status: 422, problem: true, body: { type: 'https://api.zuz.example/errors/limit-exceeded', title: 'Limit exceeded', status: 422, code: 'LIMIT_EXCEEDED', detail: 'Remaining ₪1,000', traceId: 't-1' } }));
    const api = createClient({ baseUrl: 'https://api.zuz.example/v1', fetch, getAccessToken: () => 'tok', getStepUpToken: () => 'su' });
    try {
      await api.post('/transfers', { body: { toPartyId: '11111111-1111-4111-8111-111111111111', amount: toWire(money(120_000n, 'ILS')) } });
      throw new Error('unreachable');
    } catch (e) {
      const err = e as ApiError;
      expect(err).toBeInstanceOf(ApiError);
      expect(err.code).toBe('LIMIT_EXCEEDED');
      expect(err.status).toBe(422);
      expect(err.problem.traceId).toBe('t-1');
      expect(err.message).toBe('Remaining ₪1,000');
    }
  });

  it('turns a non-problem failure (gateway HTML) into a typed error too', async () => {
    const f = (async () => new Response('<html>bad gateway</html>', { status: 503 })) as typeof fetch;
    const api = createClient({ baseUrl: 'https://api.zuz.example/v1', fetch: f });
    await expect(api.get('/me/capabilities')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE', status: 503 });
  });

  it('opening a help case and replying to it send an idempotency key and no step-up (T-1858)', async () => {
    const { fetch, calls } = fakeFetch(() => ({ status: 201, body: {} }));
    const api = createClient({ baseUrl: 'https://api.zuz.example/v1', fetch, getAccessToken: () => 'tok', getStepUpToken: () => 'su', newIdempotencyKey: () => 'generated-key' });
    await api.post('/help/cases', { body: { kind: 'help', message: 'hi' } });
    await api.post('/help/cases/{id}/messages', { path: { id: '11111111-1111-4111-8111-111111111111' }, body: { message: 'hi' } });
    for (const c of calls) {
      expect(headersOf(c)['idempotency-key']).toBe('generated-key');
      expect(headersOf(c)['x-step-up']).toBeUndefined();
    }
    expect(calls).toHaveLength(2);
  });

  it('refuses to call a money operation without a step-up provider', async () => {
    const { fetch } = fakeFetch(() => ({ status: 201 }));
    const api = createClient({ baseUrl: 'https://api.zuz.example/v1', fetch, getAccessToken: () => 'tok' });
    await expect(api.post('/loads', { body: { memberPartyId: '11111111-1111-4111-8111-111111111111', amount: toWire(money(1n, 'USD')), method: 'card' } })).rejects.toThrow(/step-up/);
  });

  it('204 responses resolve to undefined', async () => {
    const { fetch } = fakeFetch(() => ({ status: 204 }));
    const api = createClient({ baseUrl: 'https://api.zuz.example/v1', fetch, getAccessToken: () => 'tok' });
    await expect(api.delete('/agent-grants/{id}', { path: { id: '11111111-1111-4111-8111-111111111111' } })).resolves.toBeUndefined();
  });

  it('the header table matches the contract: every op with Idempotency-Key / X-Step-Up is listed, and nothing else', () => {
    const { ops } = parseContract();
    const expected = Object.fromEntries([...ops].filter(([, v]) => v.idempotency || v.stepUp || v.staffSession).map(([k, v]) => [k, { idempotency: v.idempotency, stepUp: v.stepUp, ...(v.staffSession ? { staffSession: true } : {}) }]));
    expect(operationHeaders).toEqual(expected);
  });

  it('the join page (T-2073, TST-INS-031): five staff operations take a key, the approval and the invite (T-2301) a step-up too, and no public one takes a header', () => {
    const join = Object.entries(operationHeaders).filter(([k]) => /\/join(\/|-requests)/.test(k));
    expect(Object.fromEntries(join)).toEqual({
      'post /institutions/{id}/join-requests': { idempotency: true, stepUp: false },
      'post /institutions/{id}/join-requests/{requestId}/link': { idempotency: true, stepUp: false },
      'post /institutions/{id}/join-requests/{requestId}/refuse': { idempotency: true, stepUp: false },
      'post /institutions/{id}/join-requests/{requestId}/approve': { idempotency: true, stepUp: true },
      'post /institutions/{id}/join-requests/{requestId}/invite': { idempotency: true, stepUp: true },
    });
    const open = [...parseContract().ops.keys()].filter((k) => k.includes(' /join/')).sort();
    expect(open).toEqual(['post /join/code', 'post /join/code/verify', 'post /join/open', 'post /join/submit']);
  });

  it('(c, T-1624) the rows with staffSession: true are exactly the operations that declare X-Staff-Session', () => {
    const { ops } = parseContract();
    const declared = [...ops].filter(([, v]) => v.staffSession).map(([k]) => k).sort();
    expect(declared).toEqual(['delete /admin/auth/session', 'get /admin/auth/session']);
    expect(Object.entries(operationHeaders).filter(([, v]) => v.staffSession).map(([k]) => k).sort()).toEqual(declared);
  });

  it('(c, T-1624) get /admin/auth/session sends x-staff-session and no x-step-up or idempotency-key; without staffSession it throws before any fetch; no other operation sends the header', async () => {
    const { fetch, calls } = fakeFetch(() => ({ status: 200, body: {} }));
    const api = createClient({ baseUrl: 'https://api.zuz.example/v1', fetch, getAccessToken: () => 'assertion', getStepUpToken: () => 'su', newIdempotencyKey: () => 'generated-key' });
    await api.get('/admin/auth/session', { staffSession: 'zss_secret' });
    const h = headersOf(calls[0]!);
    expect(h['x-staff-session']).toBe('zss_secret');
    expect(h['authorization']).toBe('Bearer assertion');
    expect(h['x-step-up']).toBeUndefined();
    expect(h['idempotency-key']).toBeUndefined();
    await api.delete('/admin/auth/session', { staffSession: 'zss_secret' });
    expect(headersOf(calls[1]!)['x-staff-session']).toBe('zss_secret');
    await expect(api.get('/admin/auth/session')).rejects.toThrow(/X-Staff-Session/);
    await expect(api.get('/admin/auth/session', { staffSession: '' })).rejects.toThrow(/X-Staff-Session/);
    await expect(api.delete('/admin/auth/session')).rejects.toThrow(/X-Staff-Session/);
    expect(calls).toHaveLength(2); // the refused calls never fetched
    await expect(api.get('/me/capabilities', { staffSession: 'zss_secret' })).rejects.toThrow(/does not take a staff session/);
    await api.get('/me/capabilities');
    expect(headersOf(calls[2]!)['x-staff-session']).toBeUndefined();
    expect(calls).toHaveLength(3);
  });

  it('exactly three operations take the step-up when asked', () => {
    const { ops, componentsLine } = parseContract();
    const ask = ['post /auth/passkeys/register', 'post /cards/{id}/status', 'post /per-diem/{id}/card/status'];
    expect([...ops].filter(([, v]) => v.stepUp === 'when-asked').map(([k]) => k).sort()).toEqual(ask);
    expect(Object.entries(operationHeaders).filter(([, v]) => v.stepUp === 'when-asked').map(([k]) => k).sort()).toEqual(ask);
    // the shared StepUp component (name: X-Step-Up under components:) marks nothing
    expect(ops.get('post /admin/alerts/{id}/decisions')?.stepUp).toBe(false);
    expect(operationHeaders['post /admin/alerts/{id}/decisions']?.stepUp).not.toBe('when-asked');
    // a parsed operation never comes from a line after `components:`
    expect(componentsLine).toBeGreaterThan(0);
    for (const [, v] of ops) expect(v.line).toBeLessThan(componentsLine);
  });

  it('(f, T-1624) the Problem.code enum in the contract equals ERROR_CODES minus the internal UNBALANCED, in order', () => {
    const yaml = fs.readFileSync(new URL('../../../contracts/openapi.yaml', import.meta.url), 'utf8');
    const m = /^ {4}Problem:\n[\s\S]*?\n {8}code:\n {10}type: string\n {10}enum: \[([^\]]+)\]/m.exec(yaml);
    expect(m, 'Problem.code enum not found').not.toBeNull();
    expect(m![1]!.split(',').map((c) => c.trim())).toEqual(Object.keys(ERROR_CODES).filter((c) => c !== 'UNBALANCED'));
  });

  it('regenerated types are in sync with the contract (run `pnpm --filter @zuz/sdk generate`)', () => {
    const generated = fs.readFileSync(new URL('./schema.generated.ts', import.meta.url), 'utf8');
    const yaml = fs.readFileSync(new URL('../../../contracts/openapi.yaml', import.meta.url), 'utf8');
    for (const op of yaml.matchAll(/operationId: (\w+)/g)) expect(generated, `missing ${op[1]}`).toContain(`${op[1]}:`);
  });
});

describe('problem extension members (T-1418, TST-INS-030)', () => {
  const BASE = 'https://api.zuz.example/v1';
  const ID = '11111111-1111-4111-8111-111111111111';
  const T = 'https://api.zuz.example/errors/x';
  const failWith = async (status: number, body: unknown): Promise<ApiError> => {
    const { fetch } = fakeFetch(() => ({ status, problem: true, body }));
    const api = createClient({ baseUrl: BASE, fetch, getAccessToken: () => 'tok', getStepUpToken: () => 'su' });
    try {
      await api.post('/transfers', { body: { toPartyId: ID, amount: toWire(money(100n, 'ILS')) } });
    } catch (e) {
      return e as ApiError;
    }
    throw new Error('unreachable');
  };
  const failRaw = async (status: number, text: string): Promise<ApiError> => {
    const f = (async () => new Response(text, { status, headers: { 'content-type': 'application/problem+json' } })) as typeof fetch;
    const api = createClient({ baseUrl: BASE, fetch: f });
    try {
      await api.get('/me/capabilities');
    } catch (e) {
      return e as ApiError;
    }
    throw new Error('unreachable');
  };

  it('S1 keeps reason and expiresAt on a 409', async () => {
    const err = await failWith(409, { type: T, title: 'Conflict', status: 409, code: 'IDEMPOTENCY_CONFLICT', reason: 'link_open', expiresAt: '2026-12-17T09:00:00.000Z' });
    expect(err.problem['reason']).toBe('link_open');
    expect(err.problem['expiresAt']).toBe('2026-12-17T09:00:00.000Z');
    expect(err.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(err.status).toBe(409);
  });

  it('S2 keeps reason, field, problems and nested members as sent', async () => {
    const extras = { reason: 'no_parent_email', field: 'lastName', problems: ['iban', 'holderName'], nested: { x: { y: [1] } } };
    const err = await failWith(422, { type: T, title: 'Invalid', status: 422, code: 'VALIDATION_FAILED', ...extras });
    expect(err.problem['reason']).toEqual(extras.reason);
    expect(err.problem['field']).toEqual(extras.field);
    expect(err.problem['problems']).toEqual(extras.problems);
    expect(err.problem['nested']).toEqual(extras.nested);
  });

  it('S3 a contract-declared extra keeps its generated type; the rest read as unknown', async () => {
    const balance = toWire(money(500n, 'ILS'));
    const err = await failWith(422, { type: T, title: 'Funds', status: 422, code: 'INSUFFICIENT_FUNDS', balance });
    expect(err.problem.balance).toEqual(balance);
    expectTypeOf(err.problem.balance).toEqualTypeOf<Schemas['Money'] | undefined>();
    expectTypeOf(err.problem['reason']).toEqualTypeOf<unknown>();
  });

  it('S4 the body cannot override the known members with the wrong type', async () => {
    const err = await failWith(403, { code: 'FORBIDDEN', status: 'x', type: 5, title: null, detail: 7, traceId: {} });
    expect(err.problem.status).toBe(403);
    expect(err.problem.status).toBe(err.status);
    expect(err.problem.type).toBe('about:blank');
    expect(err.problem.title).toBe('403');
    expect('detail' in err.problem).toBe(false);
    expect('traceId' in err.problem).toBe(false);
    expect(err.message).toBe('403');
  });

  it('S5 a __proto__ member in the body is not kept and pollutes nothing', async () => {
    const err = await failRaw(400, '{"type":"about:blank","title":"t","status":400,"code":"VALIDATION_FAILED","__proto__":{"polluted":true}}');
    expect(Object.getPrototypeOf(err.problem)).toBe(Object.prototype);
    expect(Object.hasOwn(err.problem, '__proto__')).toBe(false);
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
  });

  it.each(['null', '[1]', '"down"', '{"reason":"x"}'])('S6 a non-problem body %s becomes the fallback with no extras', async (text) => {
    const err = await failRaw(503, text);
    expect(err.code).toBe('PROVIDER_UNAVAILABLE');
    expect(err.problem.title).toBe('Unexpected response');
    expect(Object.hasOwn(err.problem, 'reason')).toBe(false);
  });

  it('S7 POST /transfers 409 reason start_new_send reaches the caller', async () => {
    const err = await failWith(409, { type: T, title: 'Conflict', status: 409, code: 'IDEMPOTENCY_CONFLICT', reason: 'start_new_send', transferId: ID });
    expect(err.status).toBe(409);
    expect(err.problem['reason']).toBe('start_new_send');
  });
});

describe('GET /status carries the public growth.referral answer (T-1716)', () => {
  it('reads /status with no bearer asked for, and types features as exactly one boolean', async () => {
    const body = { capabilities: { wallet: 'off', card: 'off', p2p: 'off', fx: 'off', payouts: 'off' }, features: { 'growth.referral': true } };
    const { fetch, calls } = fakeFetch(() => ({ status: 200, body }));
    const api = createClient({ baseUrl: 'https://api.zuz.example/v1', fetch, newIdempotencyKey: () => 'generated-key' });
    const status = await api.get('/status');
    expect(status.features['growth.referral']).toBe(true);
    expect(new Headers(calls[0]!.init.headers).get('authorization')).toBeNull();
    expectTypeOf(status.features).toEqualTypeOf<{ readonly 'growth.referral': boolean }>();
  });

  it('the generated schema lists `features` as required with the one key', () => {
    const generated = fs.readFileSync(new URL('./schema.generated.ts', import.meta.url), 'utf8');
    const block = /readonly ServiceStatus: \{([\s\S]*?)\n {8}\};/.exec(generated)?.[1] ?? '';
    expect(block).toMatch(/readonly features: \{\s+readonly "growth\.referral": boolean;\s+\};/);
  });
});

describe('a request has a time limit (TST-PAY-005, REQ-AUTH-007)', () => {
  const BASE = 'https://api.zuz.example/v1';
  const ID = '11111111-1111-4111-8111-111111111111';
  const never = <T,>() => new Promise<T>(() => undefined);
  const after = <T,>(ms: number, value: T) => new Promise<T>((r) => void setTimeout(() => r(value), ms));
  const ok = () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });

  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  /** How a call stands now: still waiting, answered, or failed with what. */
  function watch(call: Promise<unknown>) {
    const state: { done: boolean; error?: unknown; value?: unknown } = { done: false };
    void call.then(
      (value) => Object.assign(state, { done: true, value }),
      (error: unknown) => Object.assign(state, { done: true, error }),
    );
    return state;
  }

  /** A `fetch` that records each request's signal and answers as `answer` says; like the platform's, it rejects when the signal aborts. */
  function heeding(answer: () => Promise<Response> = never) {
    const signals: (AbortSignal | null | undefined)[] = [];
    const fetch = ((_url: URL, init?: RequestInit) => {
      signals.push(init?.signal);
      return new Promise<Response>((resolve, reject) => {
        const abort = () => reject(new DOMException('aborted', 'AbortError'));
        if (init?.signal?.aborted) return abort();
        init?.signal?.addEventListener('abort', abort);
        void answer().then(resolve, reject);
      });
    }) as typeof globalThis.fetch;
    return { fetch, signals };
  }

  const expectNoAnswer = (error: unknown) => {
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(ApiError);
    expect((error as Error).name).toBe('TimeoutError');
  };

  it('a fetch that never answers ends at the limit and not before, and its request is aborted', async () => {
    const signals: (AbortSignal | null | undefined)[] = [];
    const fetch = ((_url: URL, init?: RequestInit) => (signals.push(init?.signal), never<Response>())) as typeof globalThis.fetch;
    const state = watch(createClient({ baseUrl: BASE, fetch, timeoutMs: 10_000 }).get('/status'));
    await vi.advanceTimersByTimeAsync(9_999);
    expect(state.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(state.done).toBe(true);
    expectNoAnswer(state.error);
    expect(signals[0]?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([200, 409])('a body that never ends (HTTP %i) ends at the limit, and is no answer', async (status) => {
    const fetch = (async () => ({ status, ok: status === 200, text: () => never<string>() }) as unknown as Response) as typeof globalThis.fetch;
    const state = watch(createClient({ baseUrl: BASE, fetch, timeoutMs: 10_000 }).get('/status'));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(state.done).toBe(true);
    expectNoAnswer(state.error);
  });

  it('the limit counts from the send: a slow access token and a slow step-up do not count', async () => {
    const sent: number[] = [];
    const net = heeding(() => (sent.push(Date.now()), after(9_000, ok())));
    const client = createClient({ baseUrl: BASE, fetch: net.fetch, timeoutMs: 10_000, getAccessToken: () => after(60_000, 'tok'), getStepUpToken: () => after(120_000, 'su'), newIdempotencyKey: () => 'generated-key' });
    const state = watch(client.post('/cards/{id}/status', { path: { id: ID }, body: { status: 'active' }, stepUp: true }));
    await vi.advanceTimersByTimeAsync(180_000);
    expect(sent).toHaveLength(1);
    expect(state.done).toBe(false);
    await vi.advanceTimersByTimeAsync(9_000);
    expect(state).toEqual({ done: true, value: {} });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("the caller's signal alone ends the call, with and without a limit set", async () => {
    for (const limit of [{}, { timeoutMs: 10_000 }]) {
      const net = heeding();
      const caller = new AbortController();
      const state = watch(createClient({ baseUrl: BASE, fetch: net.fetch, ...limit }).get('/status', { signal: caller.signal }));
      await vi.advanceTimersByTimeAsync(3_000);
      expect(state.done).toBe(false);
      caller.abort();
      await vi.advanceTimersByTimeAsync(0);
      expect((state.error as Error).name).toBe('AbortError');
      expect(net.signals[0]?.aborted).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it('a signal already aborted when the call is made reaches the request aborted', async () => {
    const net = heeding();
    const caller = new AbortController();
    caller.abort();
    const state = watch(createClient({ baseUrl: BASE, fetch: net.fetch, timeoutMs: 10_000 }).get('/status', { signal: caller.signal }));
    await vi.advanceTimersByTimeAsync(0);
    expect((state.error as Error).name).toBe('AbortError');
    expect(vi.getTimerCount()).toBe(0);
  });

  it("with both, the limit ends the call when it comes first, and leaves the caller's signal alone", async () => {
    const net = heeding();
    const caller = new AbortController();
    const state = watch(createClient({ baseUrl: BASE, fetch: net.fetch, timeoutMs: 10_000 }).get('/status', { signal: caller.signal }));
    await vi.advanceTimersByTimeAsync(10_000);
    expectNoAnswer(state.error);
    expect(net.signals[0]?.aborted).toBe(true);
    expect(caller.signal.aborted).toBe(false);
  });

  it.each([
    ['an answer', () => Promise.resolve(ok())],
    ['a 204', () => Promise.resolve(new Response(null, { status: 204 }))],
    ['a problem', () => Promise.resolve(new Response('{"code":"FORBIDDEN"}', { status: 403 }))],
    ['a lost connection', () => Promise.reject(new TypeError('lost'))],
  ])('%s leaves no timer and no listener on the caller signal', async (_name, answer) => {
    const caller = new AbortController();
    const added = vi.spyOn(caller.signal, 'addEventListener');
    const removed = vi.spyOn(caller.signal, 'removeEventListener');
    const state = watch(createClient({ baseUrl: BASE, fetch: heeding(answer).fetch, timeoutMs: 10_000 }).get('/status', { signal: caller.signal }));
    await vi.advanceTimersByTimeAsync(0);
    expect(state.done).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(removed.mock.calls.map((c) => c[1])).toEqual(added.mock.calls.map((c) => c[1]));
  });

  it("without the option the call waits, and the request carries the caller's signal or none", async () => {
    const net = heeding();
    const client = createClient({ baseUrl: BASE, fetch: net.fetch });
    const caller = new AbortController();
    const bare = watch(client.get('/status'));
    const signalled = watch(client.get('/status', { signal: caller.signal }));
    await vi.advanceTimersByTimeAsync(24 * 3_600_000);
    expect([bare.done, signalled.done]).toEqual([false, false]);
    expect(net.signals).toEqual([undefined, caller.signal]);
    expect(vi.getTimerCount()).toBe(0);
  });
});
