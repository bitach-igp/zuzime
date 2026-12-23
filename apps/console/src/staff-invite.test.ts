// T-1802 (REQ-INS-020): a staff invite link opens, survives sign-in and is accepted with one button. The token leaves the address
// on the first answer, lives in a strict httpOnly cookie, and goes nowhere but the API; only the button accepts.
// T-1896: the page names the institution, the role and the invite's end before the button stands, and what is accepted is what was shown.
// @vitest-environment jsdom
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

import { Accept } from '../app/staff-invite/Accept.tsx';
import { acceptStaffInvite as acceptShown, endStaffInvite, forgetStaffInvite, viewStaffInvite } from '../app/staff-invite/actions.ts';
import StaffInvitePage from '../app/staff-invite/page.tsx';
import proxy from '../proxy.ts';
import { COPY, type Locale } from './i18n.ts';
import { encodeLanding } from './session.ts';
import { ACCEPT_TIMEOUT_MS, canAccept, isInviteToken, messageKeyOf, openInvite, pressAccept, VIEW_TIMEOUT_MS, type View } from './staff-invite.ts';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = 'Zm9vYmFy_0123456789-ABCDEFabcdefgh';
const ORIGIN = 'http://console.example';
const institution = { id: '0190a0a0-0000-7000-8000-0000000000f1', name: 'Yeshivat Zuz (demo)', market: 'IL' };
const mine = { institution, role: 'staff', paymentReference: 'ZUZ-7M4QX2HD' };

interface Seen { method: string; url: string; headers: Record<string, string>; cache?: RequestCache }
const seen: Seen[] = [];
/** What each API path answers: a status with a body, or 'down' for no answer at all. */
let answers: Record<string, { status: number; body?: unknown } | 'down'> = {};
const fakeFetch = (async (input: unknown, init?: RequestInit) => {
  const url = String(input);
  seen.push({ method: String(init?.method), url, headers: { ...(init?.headers as Record<string, string>) }, ...(init?.cache ? { cache: init.cache } : {}) });
  const a = answers[new URL(url).pathname] ?? { status: 401, body: { code: 'UNAUTHENTICATED' } };
  if (a === 'down') throw new TypeError(`fetch failed ${url}`);
  return new Response(typeof a.body === 'string' ? a.body : JSON.stringify(a.body ?? {}), { status: a.status });
}) as typeof fetch;

const ME = '/v1/me/institution';
const VIEW = `/v1/staff-invites/${TOKEN}`;
const ACCEPT = `${VIEW}/accept`;
const preview: Schemas['StaffInvitePreview'] = { institutionName: 'Yeshivat Ohr (demo)', role: 'finance', expiresAt: '2026-12-30T09:00:00Z' };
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
const problem = (status: number, code: string, detail?: string, reason?: string) => ({ status, body: { type: 'about:blank', title: code, status, code, ...(detail ? { detail } : {}), ...(reason ? { reason } : {}) } });
/** The API's answers that refuse an invite, for the view and for the accept alike, and what the console makes of each. */
const refusals = [
  ['404', problem(404, 'NOT_FOUND', 'Invite not found'), 'gone'],
  ['409 expired', problem(409, 'IDEMPOTENCY_CONFLICT', 'Words the console does not read', 'expired'), 'expired'],
  ['409 accepted', problem(409, 'IDEMPOTENCY_CONFLICT', 'Words the console does not read', 'accepted'), 'used'],
  ['409 other institution', problem(409, 'IDEMPOTENCY_CONFLICT', 'Words the console does not read', 'other_institution'), 'elsewhere'],
  ['409 with no reason', problem(409, 'IDEMPOTENCY_CONFLICT', 'This member was removed'), 'refused'],
  ['409 with a reason this console does not know', problem(409, 'IDEMPOTENCY_CONFLICT', 'Other', 'constructor'), 'refused'],
  ['422', problem(422, 'VALIDATION_FAILED'), 'refused'],
] as const;
/** The same answers to the view, but for the 404: an unknown token ends the kept invite only when an accept is told so. */
const viewRefusals = refusals.filter(([, , kind]) => kind !== 'gone') as Exclude<(typeof refusals)[number], { 2: 'gone' }>[];
/** What the view handed the page to send back with the press, for the invite kept now. */
async function shownNow(): Promise<string> {
  const before = answers;
  answers = { ...answers, [VIEW]: { status: 200, body: preview } };
  const v = await viewStaffInvite();
  answers = before;
  seen.length = 0;
  if (v.kind !== 'open') throw new Error(`not shown: ${v.kind}`);
  return v.shown;
}
/** A press on the invite as it was shown. */
const acceptStaffInvite = async () => acceptShown(await shownNow());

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

  it('the refusals are told apart by the reasons the contract names', () => {
    const contract = fs.readFileSync(path.join(APP, '../../contracts/openapi.yaml'), 'utf8');
    expect(contract).toContain('reason: { type: string, enum: [expired, accepted, other_institution] }');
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

  it('signed out, or with no invite kept, neither the view nor the button calls anything', async () => {
    signedIn();
    const shown = await shownNow();
    state.headers.set('x-zuz-console-landing', encodeLanding({ kind: 'signed_out' }));
    state.headers.delete('x-zuz-console-access');
    expect(await viewStaffInvite()).toEqual({ kind: 'signed_out' });
    expect(await acceptShown(shown)).toEqual({ kind: 'signed_out' });
    for (const value of [undefined, '', 'a.b']) {
      signedIn();
      if (value === undefined) state.jar.delete('zuz_console_invite');
      else state.jar.set('zuz_console_invite', value);
      expect(await viewStaffInvite()).toEqual({ kind: 'none' });
      expect(await acceptShown(shown)).toEqual({ kind: 'none' });
    }
    expect(seen).toEqual([]);
    expect(state.sets).toEqual([]);
  });

  it('accepts only the invite that was shown: when another one is kept by then, nothing is called and nothing is cleared', async () => {
    signedIn();
    const shown = await shownNow();
    state.jar.set('zuz_console_invite', 'another-invites-token');
    answers = { [ACCEPT]: { status: 200, body: staffChange }, '/v1/staff-invites/another-invites-token/accept': { status: 200, body: staffChange } };
    expect(await acceptShown(shown)).toEqual({ kind: 'changed' });
    // A press that names no shown invite, or anything else, is the same.
    for (const other of [undefined, null, '', TOKEN, 'another-invites-token', {}, [shown]]) expect(await acceptShown(other as never), JSON.stringify(other)).toEqual({ kind: 'changed' });
    expect(seen).toEqual([]);
    expect(state.sets).toEqual([]);
    // Back on the shown one, the press goes through.
    state.jar.set('zuz_console_invite', TOKEN);
    expect(await acceptShown(shown)).toEqual({ kind: 'joined', role: 'plain' });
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

  it('stands only once the invite is shown, and again only while it is still open', () => {
    const open: View = { kind: 'open', institutionName: 'A', role: 'staff', expiresAt: preview.expiresAt, shown: 'x' };
    expect(canAccept(open, undefined)).toBe(true);
    for (const kind of ['unknown', 'not_now'] as const) expect(canAccept(open, { kind })).toBe(true);
    for (const kind of ['gone', 'expired', 'used', 'elsewhere', 'refused', 'changed', 'signed_out', 'none'] as const) expect(canAccept(open, { kind }), kind).toBe(false);
    expect(canAccept(open, { kind: 'joined', role: 'waiting' })).toBe(false);
    for (const outcome of [undefined, { kind: 'unknown' }] as const) {
      expect(canAccept(undefined, outcome)).toBe(false);
      for (const kind of ['expired', 'used', 'elsewhere', 'refused'] as const) expect(canAccept({ kind, shown: 'x' }, outcome), kind).toBe(false);
      for (const kind of ['not_found', 'signed_out', 'none', 'unavailable'] as const) expect(canAccept({ kind }, outcome), kind).toBe(false);
    }
  });
});

describe('the view (T-1896)', () => {
  it('asks once, as the person, uncached and with a time limit, and answers what is shown but never the token', async () => {
    signedIn();
    answers = { [VIEW]: { status: 200, body: { ...preview, extra: 'not for the page' } } };
    const limit = vi.spyOn(AbortSignal, 'timeout');
    const v = await viewStaffInvite();
    expect(limit.mock.calls).toEqual([[VIEW_TIMEOUT_MS]]);
    limit.mockRestore();
    expect(VIEW_TIMEOUT_MS).toBeLessThanOrEqual(ACCEPT_TIMEOUT_MS);
    expect(v).toEqual({ kind: 'open', ...preview, shown: expect.stringMatching(/^[\w-]{22}$/) });
    expect(seen).toMatchObject([{ method: 'GET', url: `https://api.example${VIEW}`, cache: 'no-store' }]);
    expect(seen[0]!.headers['authorization']).toBe('Bearer person-token');
    expect(state.sets).toEqual([]);
    // Neither the token nor the digest the API keeps of it.
    const said = JSON.stringify(v);
    const kept = createHash('sha256').update(TOKEN).digest();
    for (const never of [TOKEN, TOKEN.slice(0, 12), 'person-token', kept.toString('base64url').slice(0, 12), kept.toString('hex').slice(0, 12)]) expect(said).not.toContain(never);
  });

  it.each(viewRefusals)('%s: the view names the invite it asked about, and the page ends that one; the session stays', async (_name, answer, kind) => {
    signedIn('staff');
    const shown = await shownNow();
    answers = { [VIEW]: answer };
    const v = await viewStaffInvite();
    expect(v).toEqual({ kind, shown });
    expect(state.sets).toEqual([]);
    expect(await openInvite(async () => v, endStaffInvite)).toEqual(v);
    expect(cleared()).toEqual(['zuz_console_invite']);
    expect(state.sets).toHaveLength(1);
  });

  it('a refusal that comes after another link was opened leaves the newer invite kept', async () => {
    signedIn();
    answers = { [VIEW]: refusals[1][1] };
    const slow = async () => {
      const v = await viewStaffInvite();
      state.jar.set('zuz_console_invite', 'another-invites-token');
      return v;
    };
    expect(await openInvite(slow, endStaffInvite)).toMatchObject({ kind: 'expired' });
    // A value that names no invite ends none either.
    for (const other of [undefined, null, '', 'another-invites-token', {}]) await endStaffInvite(other as never);
    state.jar.delete('zuz_console_invite');
    await endStaffInvite('x');
    expect(state.sets).toEqual([]);
  });

  it('404: not found, and the invite is kept', async () => {
    signedIn();
    answers = { [VIEW]: refusals[0][1] };
    const v = await openInvite(viewStaffInvite, endStaffInvite);
    expect(v).toEqual({ kind: 'not_found' });
    expect(messageKeyOf(v as { kind: 'not_found' })).toBe('invite.gone');
    expect(state.sets).toEqual([]);
  });

  it('no answer, a passing refusal, or an answer that names no institution, role or end: unavailable, everything is kept and nothing is logged', async () => {
    const logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    const bodies = [{}, null, [], { ...preview, institutionName: ' ' }, { ...preview, institutionName: 7 }, { ...preview, role: 'owner' }, { ...preview, role: 'constructor' }, { ...preview, expiresAt: 'soon' }, { ...preview, expiresAt: undefined }];
    for (const answer of ['down', problem(500, 'INTERNAL'), problem(503, 'PROVIDER_UNAVAILABLE'), problem(429, 'RATE_LIMITED'), problem(403, 'FORBIDDEN'), { status: 200, body: '<html>' }, ...bodies.map((body) => ({ status: 200, body: JSON.stringify(body) }))] as const) {
      signedIn();
      answers = { [VIEW]: answer };
      expect(await viewStaffInvite(), JSON.stringify(answer)).toEqual({ kind: 'unavailable' });
      expect(state.sets).toEqual([]);
    }
    for (const spy of logs) {
      expect(spy).not.toHaveBeenCalled();
      spy.mockRestore();
    }
  });

  it('an answer that does not come within the limit is unavailable', async () => {
    signedIn();
    const over = new AbortController();
    const limit = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(over.signal);
    vi.stubGlobal('fetch', (_: unknown, init?: RequestInit) => new Promise((_ok, fail) => init!.signal!.addEventListener('abort', () => fail(new Error('timed out')))));
    const asked = viewStaffInvite();
    setTimeout(() => over.abort(), 5);
    expect(await asked).toEqual({ kind: 'unavailable' });
    limit.mockRestore();
    expect(state.sets).toEqual([]);
  });

  it('a session the API refuses keeps the invite; an action that never answers is unavailable', async () => {
    signedIn();
    answers = { [VIEW]: problem(401, 'UNAUTHENTICATED') };
    expect(await viewStaffInvite()).toEqual({ kind: 'signed_out' });
    expect(state.sets).toEqual([]);
    const end = vi.fn(async () => Promise.reject(new Error('no answer')));
    expect(await openInvite(async () => Promise.reject(new Error(`no answer ${TOKEN}`)), end)).toEqual({ kind: 'unavailable' });
    expect(end).not.toHaveBeenCalled();
    // The refusal is still said when ending the invite had no answer.
    expect(await openInvite(async () => ({ kind: 'used', shown: 'x' }), end)).toEqual({ kind: 'used', shown: 'x' });
    expect(end.mock.calls).toEqual([['x']]);
  });
});

describe('the invite page', () => {
  afterEach(cleanup);
  const html = async () => renderToStaticMarkup(await StaffInvitePage());
  /** The page in a browser, up to the answer of its first question. */
  const open = async (locale: Locale = 'en') => {
    if (locale === 'he') state.headers.set('accept-language', 'he-IL');
    const page = await StaffInvitePage();
    await act(async () => {
      render(page);
    });
  };
  const press = (id: string) => act(async () => {
    fireEvent.click(screen.getByTestId(id));
  });
  const there = (id: string) => screen.queryByTestId(id) !== null;
  const message = () => screen.getByTestId('invite-message').textContent;
  const calls = () => seen.map((s) => `${s.method} ${new URL(s.url).pathname}`);

  it('rendering asks the API nothing, writes no cookie, has no accept button yet and holds neither token (T-1802)', async () => {
    signedIn();
    const out = await html();
    expect(out).toContain(COPY.en['invite.loading']);
    expect(out).not.toContain('data-testid="invite-accept"');
    expect(out).toContain('data-testid="invite-forget"');
    expect(out).not.toContain(TOKEN);
    expect(out).not.toContain('person-token');
    expect(seen).toEqual([]);
    expect(state.sets).toEqual([]);
  });

  it.each(['en', 'he'] as const)('opened, it shows the institution, the role in words and the end above the button, and accepts nothing (%s)', async (locale) => {
    for (const [role, words] of [['staff', 'team.role.staff'], ['finance', 'team.role.finance'], ['admin', 'team.role.admin']] as const) {
      signedIn();
      seen.length = 0;
      answers = { [VIEW]: { status: 200, body: { ...preview, role } } };
      await open(locale);
      expect(calls()).toEqual([`GET ${VIEW}`]);
      const text = document.body.textContent!;
      const until = new Date(preview.expiresAt).toLocaleString(locale === 'he' ? 'he-IL' : 'en-US', { timeZone: 'Asia/Jerusalem', dateStyle: 'medium', timeStyle: 'short' });
      const order = ['Yeshivat Ohr (demo)', COPY[locale]['invite.role'].replace('{role}', COPY[locale][words]), until, COPY[locale]['invite.intro'], COPY[locale]['invite.accept']].map((x) => text.indexOf(x));
      expect(order).not.toContain(-1);
      expect(order).toEqual([...order].sort((a, b) => a - b));
      expect(document.body.innerHTML).not.toContain(TOKEN);
      expect(state.sets).toEqual([]);
      cleanup();
    }
  });

  it('before the answer there is no button to accept with', async () => {
    signedIn();
    vi.stubGlobal('fetch', () => new Promise(() => {}));
    await open();
    expect(there('invite-accept')).toBe(false);
    expect(there('invite-forget')).toBe(true);
    expect(document.body.textContent).toContain(COPY.en['invite.loading']);
  });

  it.each([
    ['markup', '<img src=x onerror=alert(1)><b>Ohr</b>'],
    ['right-to-left text', 'ישיבת אור (Ohr) 7'],
    ['a direction mark that is never closed', '\u202eOhr'],
  ])('a name with %s is text, isolated, on a line of its own', async (_what, institutionName) => {
    signedIn();
    answers = { [VIEW]: { status: 200, body: { ...preview, institutionName } } };
    await open();
    const name = screen.getByTestId('invite-institution');
    expect(name.tagName).toBe('BDI');
    expect(name.textContent).toBe(institutionName);
    expect(name.children).toHaveLength(0);
    expect(name.closest('p')!.textContent).toBe(institutionName);
    expect(document.querySelector('img')).toBeNull();
  });

  it.each(viewRefusals)('%s: the page says so in its own words, with no button and nothing to try again', async (_name, answer, kind) => {
    for (const locale of ['en', 'he'] as const) {
      signedIn();
      answers = { [VIEW]: answer };
      await open(locale);
      expect(message()).toBe(COPY[locale][messageKeyOf({ kind })]);
      expect(['invite-accept', 'invite-forget', 'invite-again', 'invite-institution'].map(there)).toEqual([false, false, false, false]);
      expect(there('invite-home')).toBe(true);
      cleanup();
    }
  });

  it.each([['no answer', 'down', 'invite.unavailable'], ['404', refusals[0][1], 'invite.gone']] as const)('%s: it says so, keeps the invite and tries again on request', async (_name, answer, key) => {
    signedIn();
    answers = { [VIEW]: answer };
    await open();
    expect(message()).toBe(COPY.en[key]);
    expect(['invite-accept', 'invite-again', 'invite-forget', 'invite-home'].map(there)).toEqual([false, true, true, false]);
    expect(state.sets).toEqual([]);
    answers = { [VIEW]: { status: 200, body: preview } };
    await press('invite-again');
    expect(there('invite-message')).toBe(false);
    expect(screen.getByTestId('invite-institution').textContent).toBe(preview.institutionName);
    expect(there('invite-accept')).toBe(true);
  });

  it('an invite that stays not found can be set aside, and then the console opens', async () => {
    answers = { [ME]: { status: 200, body: mine }, [VIEW]: refusals[0][1] };
    const home = (invite: Record<string, string>) => proxy(request('/', { zuz_console_access: 'at', ...invite }));
    expect(location(await home({ zuz_console_invite: TOKEN }))).toBe(`${ORIGIN}/staff-invite`);
    signedIn('staff');
    await open();
    await press('invite-again');
    expect(message()).toBe(COPY.en['invite.gone']);
    expect(there('invite-forget')).toBe(true);
    await expect(forgetStaffInvite()).rejects.toThrow(/^redirect:\/$/);
    expect(cleared()).toEqual(['zuz_console_invite']);
    expect(passedOn(await home({ zuz_console_invite: state.jar.get('zuz_console_invite')! }))).toBe(true);
  });

  it('one status region holds what is said, from the first question to the last answer, and no button', async () => {
    signedIn();
    let answer!: (r: Response) => void;
    vi.stubGlobal('fetch', () => new Promise<Response>((ok) => (answer = ok)));
    await open();
    const region = screen.getByRole('status');
    expect(region.textContent).toBe(COPY.en['invite.loading']);
    await act(async () => answer(new Response(JSON.stringify(preview))));
    expect(screen.getByRole('status')).toBe(region);
    for (const said of [preview.institutionName, 'Role: Finance', 'Valid until']) expect(region.textContent).toContain(said);
    expect(region.querySelector('button, a')).toBeNull();
    vi.stubGlobal('fetch', fakeFetch);
    answers = { [ACCEPT]: refusals[1][1] };
    await press('invite-accept');
    expect(screen.getByRole('status')).toBe(region);
    expect(region.textContent).toBe(COPY.en['invite.expired']);
  });

  it('after "Try again", and after a press on the accept button, the focus is on that region', async () => {
    signedIn();
    answers = { [VIEW]: 'down' };
    await open();
    // Opening the page moves nothing.
    expect(document.activeElement).toBe(document.body);
    answers = { [VIEW]: { status: 200, body: preview }, [ACCEPT]: 'down' };
    for (const id of ['invite-again', 'invite-accept']) {
      screen.getByTestId(id).focus();
      await press(id);
      expect(document.activeElement, id).toBe(screen.getByRole('status'));
    }
    expect(screen.getByRole('status').tabIndex).toBe(-1);
  });

  it('a session that ended leads to sign-in and keeps the invite', async () => {
    signedIn();
    answers = { [VIEW]: problem(401, 'UNAUTHENTICATED') };
    await open();
    expect(message()).toBe(COPY.en['invite.signed_out']);
    expect(['invite-accept', 'invite-sign-in'].map(there)).toEqual([false, true]);
    expect(state.sets).toEqual([]);
  });

  it('a press accepts the shown invite; an unknown outcome leaves it shown, to press again', async () => {
    signedIn();
    answers = { [VIEW]: { status: 200, body: preview }, [ACCEPT]: 'down' };
    await open();
    await press('invite-accept');
    expect(message()).toBe(COPY.en['invite.unknown']);
    expect(['invite-institution', 'invite-accept'].map(there)).toEqual([true, true]);
    expect(state.sets).toEqual([]);
    answers = { ...answers, [ACCEPT]: { status: 200, body: withGrant('awaiting_second_approval') } };
    await press('invite-accept');
    expect(message()).toBe(COPY.en['invite.joined.pending']);
    expect(['invite-institution', 'invite-accept', 'invite-sign-in'].map(there)).toEqual([false, false, true]);
    expect(calls()).toEqual([`GET ${VIEW}`, `POST ${ACCEPT}`, `POST ${ACCEPT}`]);
  });

  it('when another link was opened since, the press accepts neither invite and the page shows the one kept now', async () => {
    signedIn();
    answers = { [VIEW]: { status: 200, body: preview }, '/v1/staff-invites/another-invites-token': { status: 200, body: { ...preview, institutionName: 'Another School', role: 'staff' } } };
    await open();
    state.jar.set('zuz_console_invite', 'another-invites-token');
    await press('invite-accept');
    expect(message()).toBe(COPY.en['invite.changed']);
    expect(['invite-institution', 'invite-accept', 'invite-again', 'invite-forget'].map(there)).toEqual([false, false, true, true]);
    await press('invite-again');
    expect(screen.getByTestId('invite-institution').textContent).toBe('Another School');
    expect(calls()).toEqual([`GET ${VIEW}`, 'GET /v1/staff-invites/another-invites-token']);
    expect(state.sets).toEqual([]);
  });

  it('staff of an institution are told which one they are signed in to (T-1802)', async () => {
    signedIn('staff');
    answers = { [VIEW]: { status: 200, body: preview } };
    await open();
    expect(document.body.textContent).toContain('You are signed in as staff of Yeshivat Zuz (demo)');
  });

  it('with no invite kept there is no button and no question, only how to get back to it (T-1802)', async () => {
    signedIn();
    state.jar.delete('zuz_console_invite');
    await open();
    expect(there('invite-accept')).toBe(false);
    expect(document.body.textContent).toContain(COPY.en['invite.none']);
    expect(seen).toEqual([]);
  });

  it('the answer stays on screen after the ended cookie renders the page again', async () => {
    signedIn();
    answers = { [VIEW]: refusals[1][1] };
    let page!: ReturnType<typeof render>;
    await act(async () => {
      page = render(createElement(Accept, { locale: 'en', waiting: true }));
    });
    await act(async () => {
      page.rerender(createElement(Accept, { locale: 'en', waiting: false }));
    });
    expect(message()).toBe(COPY.en['invite.expired']);
    expect(seen).toHaveLength(1);
  });
});
