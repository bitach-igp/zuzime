// TST-INS-031 (T-2081): the console adds one beneficiary: who sees the page, what each answer of the API reads as, one key for one press,
// the replay with no link, and the five staff calls of `api.ts`.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ landing: '', access: 'access-tok' as string | null }));

vi.mock('next/headers', () => ({
  headers: async () => ({ get: (n: string) => (n === 'x-zuz-console-landing' ? state.landing : n === 'x-zuz-console-access' ? state.access : null) }),
  cookies: async () => ({ get: () => undefined }),
}));

import { addBeneficiary } from '../app/roster/join/actions.ts';
import { institutionApi, type Result } from './api.ts';
import { COPY } from './i18n.ts';
import { FLAG, lineOf, NAME_MAX, offered, submitName, type Added, type Answer } from './join.ts';
import { UNCONFIRMED, type Kept } from './keyed.ts';
import { encodeLanding } from './session.ts';

const URL_ = 'https://app.example/join#t=test-token';
const EXPIRES = '2027-01-04T09:00:00.000Z';
const made: Added = { url: URL_, expiresAt: EXPIRES };

interface Seen { url: string; method: string; headers: Record<string, string>; body: unknown }
const seen: Seen[] = [];
let reply: { status: number; body: unknown } | 'no answer';
const fakeFetch = (async (url: unknown, init?: RequestInit) => {
  seen.push({ url: String(url), method: String(init?.method), headers: Object.fromEntries(new Headers(init?.headers).entries()), body: init?.body ? JSON.parse(String(init.body)) : undefined });
  if (reply === 'no answer') throw new TypeError('network down');
  return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { 'content-type': 'application/json' } });
}) as typeof fetch;
const landingFor = (role: 'admin' | 'finance' | 'staff') => encodeLanding({ kind: 'dashboard', institution: { id: 'i1', name: 'Yeshiva', market: 'IL' }, role, paymentReference: 'ref' });
const linkBody = { id: 'r1', memberId: 'm1', status: 'open', expiresAt: EXPIRES };

beforeEach(() => {
  seen.length = 0;
  reply = { status: 201, body: { ...linkBody, url: URL_ } };
  state.landing = landingFor('finance');
  state.access = 'access-tok';
  process.env['CONSOLE_ENVIRONMENT'] = 'local';
  process.env['CONSOLE_API_URL'] = 'http://api.example/v1';
  vi.stubGlobal('fetch', fakeFetch);
});

describe('who sees the page (T-2081)', () => {
  const caps = (on: unknown) => vi.fn(async () => ({ features: { [FLAG]: on } as Record<string, boolean> }));

  it('finance and admins, while phase1.joinPage is on', async () => {
    expect(FLAG).toBe('phase1.joinPage');
    for (const role of ['finance', 'admin'] as const) {
      expect(await offered(role, caps(true))).toBe(true);
      expect(await offered(role, caps(false))).toBe(false);
      expect(await offered(role, async () => ({ features: {} }))).toBe(false);
    }
  });

  it('nobody else, and the capabilities are not read for them', async () => {
    const read = caps(true);
    expect(await offered('staff', read)).toBe(false);
    expect(read).not.toHaveBeenCalled();
  });

  it('nobody while the capabilities cannot be read', async () => {
    expect(await offered('admin', async () => Promise.reject(new Error('down')))).toBe(false);
  });
});

describe('the server action (T-2081)', () => {
  const refuse = (status: number, code: string) => {
    reply = { status, body: { type: 'about:blank', title: 't', status, code } };
    return addBeneficiary('Dana', 'key-abcdef-1');
  };

  it.each(['finance', 'admin'] as const)('%s: one POST with the name and the key; the answer is the link and its end', async (role) => {
    state.landing = landingFor(role);
    expect(await addBeneficiary('Dana', 'key-abcdef-1')).toEqual({ ok: true, value: made });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ method: 'POST', url: 'http://api.example/v1/institutions/i1/join-requests', body: { name: 'Dana' } });
    expect(seen[0]!.headers['idempotency-key']).toBe('key-abcdef-1');
    expect(seen[0]!.headers['authorization']).toBe('Bearer access-tok');
  });

  it('a replay has no link', async () => {
    reply = { status: 201, body: linkBody };
    expect(await addBeneficiary('Dana', 'key-abcdef-1')).toEqual({ ok: true, value: { expiresAt: EXPIRES } });
  });

  it('a refusal comes back as its code, and an outcome that is open as unconfirmed', async () => {
    expect(await refuse(404, 'FEATURE_OFF')).toEqual({ ok: false, code: 'FEATURE_OFF' });
    expect(await refuse(422, 'VALIDATION_FAILED')).toEqual({ ok: false, code: 'VALIDATION_FAILED' });
    expect(await refuse(429, 'RATE_LIMITED')).toEqual({ ok: false, code: 'RATE_LIMITED' });
    expect(await refuse(409, 'IDEMPOTENCY_CONFLICT')).toEqual({ ok: false, code: UNCONFIRMED });
    expect(await refuse(503, 'PROVIDER_UNAVAILABLE')).toEqual({ ok: false, code: UNCONFIRMED });
  });

  it('role staff and a signed-out person are refused without a request', async () => {
    state.landing = landingFor('staff');
    expect(await addBeneficiary('Dana', 'key-abcdef-1')).toEqual({ ok: false, code: 'FORBIDDEN' });
    state.landing = '';
    expect(await addBeneficiary('Dana', 'key-abcdef-1')).toEqual({ ok: false, code: 'UNAUTHENTICATED' });
    expect(seen).toHaveLength(0);
  });
});

function form() {
  const kept: Kept = new Map();
  const calls: [string, string][] = [];
  let n = 0;
  return {
    calls,
    press: (name: string, step: Result<Added> | 'no answer') =>
      submitName(kept, name, () => `key-${++n}`, async (sent, key) => {
        calls.push([sent, key]);
        if (step === 'no answer') throw new Error('network down');
        return step;
      }),
  };
}
const ok = (value: Added): Result<Added> => ({ ok: true, value });
const no = (code: string): Result<Added> => ({ ok: false, code });

describe('one press, one key (T-2081)', () => {
  it('sends the name trimmed, and the next person has a new key, the same name included', async () => {
    const f = form();
    expect(await f.press('  Dana ', ok(made))).toEqual({ kind: 'link', name: 'Dana', url: URL_, expiresAt: EXPIRES });
    await f.press('Dana', ok(made));
    expect(f.calls).toEqual([['Dana', 'key-1'], ['Dana', 'key-2']]);
  });

  it('after no answer the same name goes with the same key; its replay says the person was added', async () => {
    const f = form();
    expect(await f.press('Dana', 'no answer')).toEqual({ kind: 'unknown' });
    expect(await f.press('Dana ', no(UNCONFIRMED))).toEqual({ kind: 'unknown' });
    expect(await f.press('Noa', ok(made))).toMatchObject({ kind: 'link', name: 'Noa' });
    expect(await f.press('Dana', ok({ expiresAt: EXPIRES }))).toEqual({ kind: 'added', name: 'Dana' });
    expect(f.calls.map((c) => c[1])).toEqual(['key-1', 'key-1', 'key-2', 'key-1']);
  });

  it('a refusal after no answer does not settle the press', async () => {
    const f = form();
    await f.press('Dana', 'no answer');
    expect(await f.press('Dana', no('UNAUTHENTICATED'))).toEqual({ kind: 'unknown' });
    await f.press('Dana', ok(made));
    expect(f.calls.map((c) => c[1])).toEqual(['key-1', 'key-1', 'key-1']);
  });

  it('a refused press is over: the next one has a new key', async () => {
    const f = form();
    expect(await f.press('Dana', no('RATE_LIMITED'))).toEqual({ kind: 'limited' });
    await f.press('Dana', ok(made));
    expect(f.calls.map((c) => c[1])).toEqual(['key-1', 'key-2']);
  });

  it('a name that is blank or too long is not sent', async () => {
    const f = form();
    expect(await f.press('  ', ok(made))).toEqual({ kind: 'invalid' });
    expect(await f.press('א'.repeat(NAME_MAX + 1), ok(made))).toEqual({ kind: 'invalid' });
    expect(f.calls).toEqual([]);
    // Characters are counted as the API counts them, not as UTF-16 units.
    expect(await f.press('\u{1F600}'.repeat(NAME_MAX), ok(made))).toMatchObject({ kind: 'link' });
  });
});

describe('the answer for each code (T-2081)', () => {
  it.each([
    ['VALIDATION_FAILED', 'invalid', 'join.invalid'],
    ['RATE_LIMITED', 'limited', 'join.limited'],
    ['UNAUTHENTICATED', 'signed_out', 'error.signedOut'],
    ['FORBIDDEN', 'gone', 'join.gone'],
    ['NOT_FOUND', 'gone', 'join.gone'],
    ['FEATURE_OFF', 'gone', 'join.gone'],
    ['403', 'gone', 'join.gone'],
    ['404', 'gone', 'join.gone'],
    ['429', 'limited', 'join.limited'],
    [UNCONFIRMED, 'unknown', 'join.unknown'],
    ['SOMETHING_NEW', 'retry', 'join.retry'],
  ] as const)('%s reads as %s, an error line in both languages', async (code, kind, key) => {
    const a = await form().press('Dana', no(code));
    expect(a).toEqual({ kind });
    for (const locale of ['en', 'he'] as const) expect(lineOf(a as Exclude<Answer, { kind: 'link' }>, locale)).toEqual({ text: COPY[locale][key], error: true });
  });

  it('the replay line names the person and is no error', () => {
    for (const locale of ['en', 'he'] as const) {
      const line = lineOf({ kind: 'added', name: 'Dana' }, locale);
      expect(line).toEqual({ text: COPY[locale]['join.added'].replace('{name}', 'Dana'), error: false });
      expect(line.text).toContain('Dana');
    }
  });
});

describe('the staff calls of this set in api.ts (T-2081)', () => {
  it('sends each of the five to its operation, with a key where one is taken', async () => {
    reply = { status: 200, body: {} };
    const api = institutionApi('http://api.example/v1', 'tok', 'step-tok', { fetch: fakeFetch });
    await api.joinRequests('i1', { status: 'submitted', cursor: 'c1' });
    await api.createJoinRequest('i1', 'Dana', 'key-create');
    await api.renewJoinLink('i1', 'r1', 'key-renew');
    await api.refuseJoinRequest('i1', 'r1', 'duplicate', 'key-refuse');
    await api.approveJoinRequest('i1', 'r1', 'key-approve');
    const base = 'http://api.example/v1/institutions/i1/join-requests';
    expect(seen.map((s) => [s.method, s.url, s.headers['idempotency-key'], s.headers['x-step-up'], s.body])).toEqual([
      ['GET', `${base}?status=submitted&cursor=c1`, undefined, undefined, undefined],
      ['POST', base, 'key-create', undefined, { name: 'Dana' }],
      ['POST', `${base}/r1/link`, 'key-renew', undefined, undefined],
      ['POST', `${base}/r1/refuse`, 'key-refuse', undefined, { reason: 'duplicate' }],
      ['POST', `${base}/r1/approve`, 'key-approve', 'step-tok', undefined],
    ]);
  });
});
