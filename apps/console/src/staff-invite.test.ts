// T-1802 (REQ-INS-020): a staff invite link opens, survives sign-in and is accepted with one button. The token leaves the address
// on the first answer, lives in a strict httpOnly cookie, and goes nowhere but the API; only the button accepts.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Schemas } from '@zuz/sdk';

const state = vi.hoisted(() => {
  // The proxy reads its configuration when it is imported.
  process.env['CONSOLE_ENVIRONMENT'] = 'staging';
  process.env['CONSOLE_API_URL'] = 'https://api.example/v1';
  return {
    jar: new Map<string, string>(),
    sets: [] as { name: string; value: string; options: Record<string, unknown> }[],
    headers: new Map<string, string>(),
  };
});
vi.mock('next/headers', () => ({
  headers: async () => ({ get: (n: string) => state.headers.get(n) ?? null }),
  cookies: async () => ({
    get: (n: string) => (state.jar.has(n) ? { name: n, value: state.jar.get(n)! } : undefined),
    set: (name: string, value: string, options: Record<string, unknown>) => {
      state.sets.push({ name, value, options });
      state.jar.set(name, value);
    },
  }),
}));
vi.mock('next/navigation', () => ({
  redirect: (to: string) => {
    throw new Error(`redirect:${to}`);
  },
}));

import { acceptStaffInvite, forgetStaffInvite } from '../app/staff-invite/actions.ts';
import StaffInvitePage from '../app/staff-invite/page.tsx';
import proxy from '../proxy.ts';
import { COPY } from './i18n.ts';
import { encodeLanding } from './session.ts';
import { canAccept, isInviteToken, messageKeyOf, pressAccept } from './staff-invite.ts';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = 'Zm9vYmFy_0123456789-ABCDEFabcdefgh';
const ORIGIN = 'http://console.example';
const institution = { id: '0190a0a0-0000-7000-8000-0000000000f1', name: 'Yeshivat Zuz (demo)', market: 'IL' };
const mine = { institution, role: 'staff', paymentReference: 'ZUZ-7M4QX2HD' };

interface Seen { method: string; url: string; headers: Record<string, string> }
const seen: Seen[] = [];
/** What each API path answers: a status with a body, or 'down' for no answer at all. */
let answers: Record<string, { status: number; body?: unknown } | 'down'> = {};
const fakeFetch = (async (input: unknown, init?: RequestInit) => {
  const url = String(input);
  seen.push({ method: String(init?.method), url, headers: { ...(init?.headers as Record<string, string>) } });
  const a = answers[new URL(url).pathname] ?? { status: 401, body: { code: 'UNAUTHENTICATED' } };
  if (a === 'down') throw new TypeError(`fetch failed ${url}`);
  return new Response(typeof a.body === 'string' ? a.body : JSON.stringify(a.body ?? {}), { status: a.status });
}) as typeof fetch;

const ME = '/v1/me/institution';
const ACCEPT = `/v1/staff-invites/${TOKEN}/accept`;
const PARTY = '0190a0a0-0000-7000-8000-00000000beef';
const member = { partyId: PARTY, role: 'staff', active: true, since: '2026-12-22T00:00:00Z' } as const;
const staffChange: Schemas['StaffChange'] = { staff: member };
/** A finance invite's answer, with its grant in one status; an approved one has given the role. */
const withGrant = (status: Schemas['ApprovalRequest']['status'], expiresAt = '2099-01-01T00:00:00Z'): Schemas['StaffChange'] => ({
  staff: { ...member, role: status === 'approved' ? 'finance' : 'staff' },
  grant: {
    id: '0190a0a0-0000-7000-8000-00000000a001',
    kind: 'staff_grant',
    subject: `staff:${institution.id}:${PARTY}:finance:invite`,
    payload: { institutionId: institution.id, partyId: PARTY, role: 'finance' },
    requestedBy: '0190a0a0-0000-7000-8000-00000000ad01',
    status,
    approvals: status === 'approved' ? 2 : 1,
    expiresAt,
  },
});

beforeEach(() => {
  seen.length = 0;
  answers = {};
  state.jar = new Map();
  state.sets = [];
  state.headers = new Map();
  vi.stubGlobal('fetch', fakeFetch);
});

function request(url: string, cookies: Record<string, string> = {}, init: { method?: string; headers?: Record<string, string> } = {}) {
  const cookie = Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; ');
  return new NextRequest(`${ORIGIN}${url}`, { method: init.method ?? 'GET', headers: { ...init.headers, ...(cookie ? { cookie } : {}) } });
}
const setCookies = (res: Response) => res.headers.getSetCookie();
const inviteSet = (res: Response) => setCookies(res).find((c) => c.startsWith('zuz_console_invite='));
const location = (res: Response) => res.headers.get('location');
const passedOn = (res: Response) => res.headers.get('x-middleware-next') === '1';

describe('the invite link (T-1802)', () => {
  it('keeps a token of the API shape and drops any other value', () => {
    for (const ok of ['a', TOKEN, 'A-_9'.repeat(32)]) expect(isInviteToken(ok), ok).toBe(true);
    for (const bad of [undefined, '', 'a'.repeat(129), 'a b', 'a/b', 'a.b', 'a=', 'a+b', 'a%2F', '<b>', 'é', 'a\n']) expect(isInviteToken(bad), String(bad)).toBe(false);
  });

  it('the first answer writes the cookie with every attribute and continues to the path without the query, from a page of our own', async () => {
    const res = await proxy(request(`/staff-invite?token=${TOKEN}&next=https://elsewhere.example/`));
    expect(res.status).toBe(200);
    expect(location(res)).toBeNull();
    const cookie = inviteSet(res)!;
    expect(cookie.split('; ')[0]).toBe(`zuz_console_invite=${TOKEN}`);
    for (const attribute of [/; Path=\/(;|$)/, /; Max-Age=1800(;|$)/, /; HttpOnly(;|$)/i, /; Secure(;|$)/i, /; SameSite=strict(;|$)/i]) expect(cookie).toMatch(attribute);
    expect(setCookies(res)).toHaveLength(1);
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect(res.headers.get('content-type')).toMatch(/^text\/html/);
    const html = await res.text();
    expect(html).toContain('<meta http-equiv="refresh" content="0;url=/staff-invite">');
    expect(html).toContain('<a href="/staff-invite">');
    for (const never of [TOKEN, 'elsewhere.example', 'next=', '<script']) expect(html).not.toContain(never);
    // Nothing is asked of the API on the way in.
    expect(seen).toEqual([]);
  });

  it('the first answer loads nothing, is framed by nobody and keeps its declared type', async () => {
    const res = await proxy(request(`/staff-invite?token=${TOKEN}`));
    expect(res.headers.get('content-security-policy')).toBe("default-src 'none'; frame-ancestors 'none'");
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('the continuing page is right to left for a Hebrew browser', async () => {
    const res = await proxy(request(`/staff-invite?token=${TOKEN}`, {}, { headers: { 'accept-language': 'he-IL' } }));
    const html = await res.text();
    expect(html).toContain('<html lang="he" dir="rtl">');
    expect(html).toContain(COPY.he['invite.continue']);
  });

  it('a value of another shape is dropped, with any invite kept earlier', async () => {
    for (const q of ['token=', 'token=a%20b', `token=${'a'.repeat(129)}`]) {
      const res = await proxy(request(`/staff-invite?${q}`, { zuz_console_invite: TOKEN }));
      expect(inviteSet(res), q).toMatch(/^zuz_console_invite=;.*Max-Age=0/);
      expect(await res.text()).toContain('url=/staff-invite"');
    }
  });

  it('signed out, the invite page goes to /sign-in and the invite cookie stays', async () => {
    const res = await proxy(request('/staff-invite', { zuz_console_invite: TOKEN }));
    expect(res.status).toBe(303);
    expect(location(res)).toBe(`${ORIGIN}/sign-in`);
    expect(inviteSet(res)).toBeUndefined();
  });

  it('after sign-in the only destination is /staff-invite, for a person with or without an institution', async () => {
    for (const me of [{ status: 200, body: mine }, { status: 403, body: { code: 'FORBIDDEN' } }]) {
      answers = { [ME]: me };
      const res = await proxy(request('/?next=https://elsewhere.example/&returnTo=/team', { zuz_console_access: 'at', zuz_console_invite: TOKEN }));
      expect(res.status).toBe(303);
      expect(location(res)).toBe(`${ORIGIN}/staff-invite`);
    }
  });

  it('the redirect after sign-in carries a rotated pair', async () => {
    answers = { '/v1/auth/token/refresh': { status: 200, body: { accessToken: 'at2', refreshToken: 'rt2', accessExpiresAt: '2099-01-01T00:00:00Z' } }, [ME]: { status: 200, body: mine } };
    const res = await proxy(request('/', { zuz_console_refresh: 'rt', zuz_console_device: 'd', zuz_console_invite: TOKEN }));
    expect(location(res)).toBe(`${ORIGIN}/staff-invite`);
    expect(setCookies(res).some((c) => c.startsWith('zuz_console_access=at2;'))).toBe(true);
  });

  it('other pages are left alone, only the landing goes on to the invite', async () => {
    answers = { [ME]: { status: 200, body: mine } };
    for (const url of ['/staff-invite', '/team', '/apply', '/appearance']) {
      const res = await proxy(request(url, { zuz_console_access: 'at', zuz_console_invite: TOKEN }));
      expect(passedOn(res), url).toBe(true);
    }
    // A form post to the landing (sign out) is not turned away either.
    expect(passedOn(await proxy(request('/', { zuz_console_access: 'at', zuz_console_invite: TOKEN }, { method: 'POST' })))).toBe(true);
  });

  it('without the cookie, or with one of another shape, no route changes', async () => {
    answers = { [ME]: { status: 200, body: mine } };
    for (const jar of [{ zuz_console_access: 'at' }, { zuz_console_access: 'at', zuz_console_invite: 'a.b' }]) {
      for (const url of ['/', '/team', `/?token=${TOKEN}`]) {
        const res = await proxy(request(url, jar));
        expect(passedOn(res), url).toBe(true);
        expect(setCookies(res)).toEqual([]);
      }
    }
    expect(location(await proxy(request('/')))).toBe(`${ORIGIN}/sign-in`);
    expect(location(await proxy(request(`/team?token=${TOKEN}`)))).toBe(`${ORIGIN}/sign-in`);
  });

  it('a session that ended while the page was open lets the button post through, to answer in words', async () => {
    const action = { method: 'POST', headers: { 'next-action': 'abc', 'x-zuz-console-access': 'forged' } };
    const res = await proxy(request('/staff-invite', { zuz_console_access: 'dead', zuz_console_invite: TOKEN }, action));
    expect(passedOn(res)).toBe(true);
    expect(res.headers.get('x-middleware-request-x-zuz-console-access')).toBeNull();
    expect(decodeURIComponent(res.headers.get('x-middleware-request-x-zuz-console-landing')!)).toBe('{"kind":"signed_out"}');
    // Only that post: any other request to the page, or an action elsewhere, goes to sign-in as before.
    for (const [url, init] of [['/staff-invite', { method: 'POST' }], ['/team', action]] as const) expect(location(await proxy(request(url, {}, init)))).toBe(`${ORIGIN}/sign-in`);
  });
});

/** The request as the proxy hands it to a page or an action. */
function signedIn(landing: 'staff' | 'none' = 'none') {
  state.headers.set('x-zuz-console-landing', encodeLanding(landing === 'none' ? { kind: 'no_access' } : ({ kind: 'dashboard', ...mine } as never)));
  state.headers.set('x-zuz-console-access', 'person-token');
  state.jar = new Map([['zuz_console_invite', TOKEN], ['zuz_console_access', 'person-token'], ['zuz_console_refresh', 'rt']]);
}
const cleared = () => state.sets.filter((s) => s.value === '' && s.options['maxAge'] === 0).map((s) => s.name).sort();
const problem = (status: number, code: string, detail?: string) => ({ status, body: { type: 'about:blank', title: code, status, code, ...(detail ? { detail } : {}) } });

describe('accept (T-1802)', () => {
  const PAIR = ['zuz_console_access', 'zuz_console_refresh'];

  it('one call with the person\'s own bearer; joined clears the invite and the pair', async () => {
    signedIn();
    answers = { [ACCEPT]: { status: 200, body: staffChange } };
    expect(await acceptStaffInvite()).toEqual({ kind: 'joined', role: 'plain' });
    expect(seen.map((s) => [s.method, s.url, s.headers['authorization']])).toEqual([['POST', `https://api.example${ACCEPT}`, 'Bearer person-token']]);
    expect(cleared()).toEqual([...PAIR, 'zuz_console_invite'].sort());
  });

  const grants = [
    ['awaiting a second approval', withGrant('awaiting_second_approval'), 'waiting', 'second approver still has to confirm'],
    ['pending', withGrant('pending'), 'waiting', 'second approver still has to confirm'],
    ['approved', withGrant('approved'), 'confirmed', 'your role is confirmed'],
    ['approved, past its expiry date', withGrant('approved', '2000-01-01T00:00:00Z'), 'confirmed', 'your role is confirmed'],
    ['approved, and the role was changed since', { ...withGrant('approved'), staff: member }, 'ask', 'Ask your institution about your role'],
    ['rejected', withGrant('rejected'), 'ask', 'Ask your institution about your role'],
    ['expired', withGrant('expired'), 'ask', 'Ask your institution about your role'],
    ['waiting past its expiry date', withGrant('awaiting_second_approval', '2000-01-01T00:00:00Z'), 'ask', 'Ask your institution about your role'],
    ['of a status this console does not know', withGrant('withdrawn' as never), 'ask', 'Ask your institution about your role'],
  ] as const;
  for (const [name, body, role, words] of grants) {
    it(`joined with a grant ${name}: the words say where the role stands`, async () => {
      signedIn('staff');
      answers = { [ACCEPT]: { status: 200, body } };
      const o = await acceptStaffInvite();
      expect(o).toEqual({ kind: 'joined', role });
      expect(COPY.en[messageKeyOf(o)]).toContain(words);
      expect(cleared()).toEqual([...PAIR, 'zuz_console_invite'].sort());
    });
  }

  it('after a plain join the words name no institution: the answer names none', () => {
    for (const locale of ['en', 'he'] as const) expect(COPY[locale][messageKeyOf({ kind: 'joined', role: 'plain' })]).not.toMatch(/institution|מוסד|\{/);
  });

  const refusals = [
    ['404', problem(404, 'NOT_FOUND', 'Invite not found'), 'gone'],
    ['409 expired', problem(409, 'IDEMPOTENCY_CONFLICT', 'This invite has expired; ask for a new one'), 'expired'],
    ['409 taken', problem(409, 'IDEMPOTENCY_CONFLICT', 'This invite was already accepted'), 'used'],
    ['409 other institution', problem(409, 'IDEMPOTENCY_CONFLICT', 'Already staff of another institution'), 'elsewhere'],
    ['409 of another kind', problem(409, 'IDEMPOTENCY_CONFLICT', 'This member was removed'), 'refused'],
    ['422', problem(422, 'VALIDATION_FAILED'), 'refused'],
  ] as const;
  for (const [name, answer, kind] of refusals) {
    it(`${name}: one line of copy, the invite cookie goes and the session stays`, async () => {
      signedIn('staff');
      answers = { [ACCEPT]: answer };
      const o = await acceptStaffInvite();
      expect(o).toEqual({ kind });
      expect(COPY.en[messageKeyOf(o)]).toBeTruthy();
      expect(cleared()).toEqual(['zuz_console_invite']);
      expect(state.sets).toHaveLength(1);
    });
  }

  it('each refusal has its own words', () => {
    const lines = (['gone', 'expired', 'used', 'elsewhere', 'refused'] as const).map((kind) => COPY.en[messageKeyOf({ kind })]);
    expect(new Set(lines).size).toBe(lines.length);
  });

  it('the refusals are told apart by the words the API sends', () => {
    const api = fs.readFileSync(path.join(APP, '../api/src/institutions/team.ts'), 'utf8');
    for (const words of ['This invite has expired; ask for a new one', 'This invite was already accepted', 'Already staff of another institution']) expect(api).toContain(`'${words}'`);
  });

  it('an outage reads as unknown, keeps every cookie, says nothing of the token, and a repeat is safe', async () => {
    const logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    for (const answer of ['down', problem(500, 'INTERNAL'), problem(503, 'PROVIDER_UNAVAILABLE'), { status: 200, body: '<html>' }] as const) {
      signedIn();
      answers = { [ACCEPT]: answer };
      const o = await acceptStaffInvite();
      expect(o).toEqual({ kind: 'unknown' });
      expect(JSON.stringify(o)).not.toContain(TOKEN);
      expect(state.sets).toEqual([]);
    }
    for (const spy of logs) {
      expect(spy).not.toHaveBeenCalled();
      spy.mockRestore();
    }
    answers = { [ACCEPT]: { status: 200, body: staffChange } };
    expect(await acceptStaffInvite()).toEqual({ kind: 'joined', role: 'plain' });
  });

  it('a session the API refuses, or a passing refusal, keeps the invite and the session', async () => {
    for (const [answer, kind] of [[problem(401, 'UNAUTHENTICATED'), 'signed_out'], [problem(403, 'FORBIDDEN'), 'not_now'], [problem(429, 'RATE_LIMITED'), 'not_now']] as const) {
      signedIn();
      answers = { [ACCEPT]: answer };
      expect(await acceptStaffInvite()).toEqual({ kind });
      expect(state.sets).toEqual([]);
    }
  });

  it('signed out, or with no invite kept, the button calls nothing', async () => {
    signedIn();
    state.headers.set('x-zuz-console-landing', encodeLanding({ kind: 'signed_out' }));
    state.headers.delete('x-zuz-console-access');
    expect(await acceptStaffInvite()).toEqual({ kind: 'signed_out' });
    for (const value of [undefined, '', 'a.b']) {
      signedIn();
      if (value === undefined) state.jar.delete('zuz_console_invite');
      else state.jar.set('zuz_console_invite', value);
      expect(await acceptStaffInvite()).toEqual({ kind: 'none' });
    }
    expect(seen).toEqual([]);
    expect(state.sets).toEqual([]);
  });

  it('leaving without accepting ends the invite cookie only, calls nothing and goes home', async () => {
    signedIn();
    await expect(forgetStaffInvite()).rejects.toThrow(/^redirect:\/$/);
    expect(cleared()).toEqual(['zuz_console_invite']);
    expect(state.sets).toHaveLength(1);
    expect(seen).toEqual([]);
  });
});

describe('the button (T-1802)', () => {
  it('a plain join leaves for sign-in at once; where a grant stands is said first; a dropped action reads as unknown', async () => {
    expect(await pressAccept(async () => ({ kind: 'joined', role: 'plain' }))).toEqual({ go: '/sign-in' });
    for (const role of ['waiting', 'confirmed', 'ask'] as const) expect(await pressAccept(async () => ({ kind: 'joined', role }))).toEqual({ show: { kind: 'joined', role } });
    expect(await pressAccept(async () => ({ kind: 'used' }))).toEqual({ show: { kind: 'used' } });
    expect(await pressAccept(async () => Promise.reject(new Error(`no answer ${TOKEN}`)))).toEqual({ show: { kind: 'unknown' } });
  });

  it('can be pressed again only while the invite is still open', () => {
    expect(canAccept(undefined, true)).toBe(true);
    expect(canAccept(undefined, false)).toBe(false);
    for (const kind of ['unknown', 'not_now'] as const) expect(canAccept({ kind }, true)).toBe(true);
    for (const kind of ['gone', 'expired', 'used', 'elsewhere', 'refused', 'signed_out', 'none'] as const) expect(canAccept({ kind }, true), kind).toBe(false);
    expect(canAccept({ kind: 'joined', role: 'waiting' }, true)).toBe(false);
  });
});

describe('the invite page (T-1802)', () => {
  const html = async () => renderToStaticMarkup(await StaffInvitePage());

  it('rendering asks the API nothing, writes no cookie and holds neither token', async () => {
    signedIn();
    const out = await html();
    expect(out).toContain('data-testid="invite-accept"');
    expect(out).toContain('data-testid="invite-forget"');
    expect(out).not.toContain(TOKEN);
    expect(out).not.toContain('person-token');
    expect(seen).toEqual([]);
    expect(state.sets).toEqual([]);
  });

  it('before the button it says which link it accepts and when to press, in both languages', async () => {
    expect(COPY.en['invite.intro']).toContain('the last invite link you opened');
    expect(COPY.en['invite.intro']).toContain('only if you expected an invite from the institution named in your message');
    for (const locale of ['en', 'he'] as const) {
      signedIn();
      if (locale === 'he') state.headers.set('accept-language', 'he-IL');
      const out = await html();
      const said = out.indexOf(COPY[locale]['invite.intro']);
      expect(said).toBeGreaterThan(-1);
      expect(said).toBeLessThan(out.indexOf('data-testid="invite-accept"'));
    }
  });

  it('staff of an institution are told which one they are signed in to', async () => {
    signedIn('staff');
    expect(await html()).toContain('Yeshivat Zuz (demo)');
  });

  it('with no invite kept there is no button, only how to get back to it', async () => {
    signedIn();
    state.jar.delete('zuz_console_invite');
    const out = await html();
    expect(out).not.toContain('data-testid="invite-accept"');
    expect(out).toContain(COPY.en['invite.none']);
  });
});
