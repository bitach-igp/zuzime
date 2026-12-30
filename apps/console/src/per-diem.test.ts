// TST-INS-029 (T-1806): the per-diem card's decisions and its server action.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ landing: '', access: 'access-tok' as string | null }));

vi.mock('next/headers', () => ({
  headers: async () => ({ get: (n: string) => (n === 'x-zuz-console-landing' ? state.landing : n === 'x-zuz-console-access' ? state.access : null) }),
  cookies: async () => ({ get: () => ({ value: 'step-tok' }) }),
}));

import { openPerDiem } from '../app/roster/[memberId]/actions.ts';
import { COPY } from './i18n.ts';
import { accountAfter, buttonOf, cardPill, lineOf, pressFor, settled, showCard, stateLine } from './per-diem.ts';
import { encodeLanding } from './session.ts';

interface Seen { url: string; method: string; headers: Record<string, string>; body: unknown }
const seen: Seen[] = [];
let reply: { status: number; text: string } = { status: 200, text: '{}' };
let lost = false;
const fakeFetch = (async (url: unknown, init?: RequestInit) => {
  seen.push({ url: String(url), method: String(init?.method), headers: Object.fromEntries(new Headers(init?.headers).entries()), body: init?.body });
  if (lost) throw new TypeError('network down');
  return new Response(reply.text, { status: reply.status });
}) as typeof fetch;

const landingFor = (role: 'admin' | 'finance' | 'staff') => encodeLanding({ kind: 'dashboard', institution: { id: 'i1', name: 'Yeshiva', market: 'IL' }, role, paymentReference: 'ZUZ-7M4QX2HD' });
const answer = (status: number, body: object) => {
  reply = { status, text: JSON.stringify(body) };
  return openPerDiem('m1', 'key-abcdef-1');
};
const problem = (status: number, body: object) => answer(status, { type: 'about:blank', title: 't', status, ...body });
const done = (status: 'open' | 'owner_rejected', created: boolean) => answer(200, { enrolmentId: 'm1', status, created });

beforeEach(() => {
  seen.length = 0;
  lost = false;
  state.landing = landingFor('admin');
  state.access = 'access-tok';
  process.env['CONSOLE_ENVIRONMENT'] = 'local';
  process.env['CONSOLE_API_URL'] = 'http://api.example/v1';
  vi.stubGlobal('fetch', fakeFetch);
});

describe('showCard (T-1806)', () => {
  it.each([['finance', true], ['admin', true], ['staff', false]] as const)('%s: shown with the flag on only for finance and admins', (role, shown) => {
    expect(showCard(role, { 'wallet.perDiem': true }, 'active')).toBe(shown);
    expect(showCard(role, { 'wallet.perDiem': false }, 'active')).toBe(false);
    expect(showCard(role, {}, 'active')).toBe(false);
  });
  it.each([['verified', true], ['active', true], ['invited', false], ['declined', false], ['removed', false]] as const)('a student who is %s: %s', (status, shown) => {
    expect(showCard('admin', { 'wallet.perDiem': true }, status)).toBe(shown);
  });
});

describe('openPerDiem (T-1806)', () => {
  it.each(['finance', 'admin'] as const)('%s: one POST with the key, the bearer, the step-up and no body', async (role) => {
    state.landing = landingFor(role);
    expect(await done('open', true)).toEqual({ ok: true, value: { kind: 'opened' } });
    expect(seen).toHaveLength(1);
    const s = seen[0]!;
    expect(s.method).toBe('POST');
    expect(s.url).toBe('http://api.example/v1/institutions/i1/members/m1/per-diem');
    expect(s.headers['idempotency-key']).toBe('key-abcdef-1');
    expect(s.headers['authorization']).toBe('Bearer access-tok');
    expect(s.headers['x-step-up']).toBe('step-tok');
    expect(s.body ?? undefined).toBeUndefined();
  });

  it('created false reads as already open', async () => {
    expect(await done('open', false)).toEqual({ ok: true, value: { kind: 'already' } });
  });

  it.each([true, false])('owner_rejected (created %s) reads as refused by the bank', async (created) => {
    expect(await done('owner_rejected', created)).toEqual({ ok: true, value: { kind: 'rejected' } });
  });

  it('422 markers read as details or eligibility, and a 422 with neither as try again', async () => {
    expect(await problem(422, { code: 'VALIDATION_FAILED', detailsRequired: true })).toEqual({ ok: true, value: { kind: 'details' } });
    expect(await problem(422, { code: 'VALIDATION_FAILED', eligibilityRequired: true })).toEqual({ ok: true, value: { kind: 'eligibility' } });
    expect(await problem(422, { code: 'VALIDATION_FAILED' })).toEqual({ ok: true, value: { kind: 'retry' } });
  });

  it('each refusal of the open reads as its own answer (T-2290); a reason or a field it does not know reads as the general one', async () => {
    const refusal = async (body: object) => ((await problem(422, { code: 'VALIDATION_FAILED', ...body })) as { value: { kind: string } }).value.kind;
    expect(await refusal({ detailsRequired: true, field: 'dateOfBirth' })).toBe('birthDate');
    expect(await refusal({ eligibilityRequired: true, reason: 'under_minimum_age' })).toBe('underAge');
    expect(await refusal({ eligibilityRequired: true, reason: 'guardian_consent_required' })).toBe('consent');
    expect(await refusal({ detailsRequired: true, field: 'other' })).toBe('details');
    expect(await refusal({ eligibilityRequired: true, reason: 'other' })).toBe('eligibility');
  });

  it('403 reads as no longer available; 404 and FEATURE_OFF hide the card', async () => {
    expect(await problem(403, { code: 'FORBIDDEN' })).toEqual({ ok: true, value: { kind: 'gone' } });
    expect(await problem(404, { code: 'NOT_FOUND' })).toEqual({ ok: true, value: { kind: 'hidden' } });
    expect(await problem(404, { code: 'FEATURE_OFF' })).toEqual({ ok: true, value: { kind: 'hidden' } });
  });

  it('a 401 step-up, a 409 and a 429 read as try again', async () => {
    for (const [status, code] of [[401, 'STEP_UP_REQUIRED'], [409, 'IDEMPOTENCY_CONFLICT'], [429, 'RATE_LIMITED']] as const) {
      expect(await problem(status, { code })).toEqual({ ok: true, value: { kind: 'retry' } });
    }
  });

  it('a 5xx, with or without a problem body, is an unknown outcome', async () => {
    for (const [status, text] of [[500, ''], [502, '<html></html>'], [503, ''], [504, 'timeout']] as const) {
      reply = { status, text };
      expect(await openPerDiem('m1', 'key-abcdef-1')).toEqual({ ok: true, value: { kind: 'unknown' } });
    }
    expect(await problem(503, { code: 'PROVIDER_UNAVAILABLE' })).toEqual({ ok: true, value: { kind: 'unknown' } });
  });

  it('a thrown fetch is not turned into an answer', async () => {
    lost = true;
    await expect(openPerDiem('m1', 'key-abcdef-1')).rejects.toThrow('network down');
  });

  it('staff and signed out send nothing', async () => {
    state.landing = landingFor('staff');
    expect(await openPerDiem('m1', 'key-abcdef-1')).toEqual({ ok: false, code: 'FORBIDDEN' });
    state.landing = '';
    expect(await openPerDiem('m1', 'key-abcdef-1')).toEqual({ ok: false, code: 'UNAUTHENTICATED' });
    expect(seen).toHaveLength(0);
  });
});

describe('the line and the key (T-1806)', () => {
  it.each(['en', 'he'] as const)('each answer is its own line in %s; a hidden card has none', (locale) => {
    const kinds = ['opened', 'already', 'rejected', 'details', 'birthDate', 'eligibility', 'underAge', 'consent', 'gone', 'retry', 'unknown'] as const;
    for (const kind of kinds) expect(lineOf({ kind }, locale)?.text).toBe(COPY[locale][`perDiem.${kind}`]);
    expect(new Set(kinds.map((kind) => lineOf({ kind }, locale)?.text)).size).toBe(kinds.length);
    expect(lineOf({ kind: 'hidden' }, locale)).toBeUndefined();
  });

  it('the key is kept across a retry and new for the next press', () => {
    let n = 0;
    const newKey = () => `key-${++n}`;
    const first = pressFor(undefined, 'm1', newKey);
    expect(pressFor(first, 'm1', newKey)).toBe(first);
    expect(pressFor(first, 'm2', newKey).key).toBe('key-2');
    expect(pressFor(undefined, 'm1', newKey).key).toBe('key-3');
    expect((['unknown', 'retry'] as const).map((kind) => settled({ kind }))).toEqual([false, false]);
    expect((['opened', 'already', 'rejected', 'details', 'birthDate', 'eligibility', 'underAge', 'consent', 'gone', 'hidden'] as const).map((kind) => settled({ kind }))).not.toContain(false);
  });
});

// TST-INS-019 (T-2306): what the roster's state of the account means on the card and in the roster's card column.
describe('the state of the account (T-2306)', () => {
  it.each([['none', 'open'], ['opening', 'check'], ['open', undefined], ['refused', undefined]] as const)('%s: the button is %s', (account, button) => {
    expect(buttonOf(account)).toBe(button);
  });

  it.each(['en', 'he'] as const)('each state but none has its own words in %s, and each button', (locale) => {
    expect(stateLine('none', locale)).toBeUndefined();
    expect(stateLine('opening', locale)).toBe(COPY[locale]['perDiem.state.opening']);
    expect(stateLine('open', locale)).toBe(COPY[locale]['perDiem.opened']);
    expect(stateLine('refused', locale)).toBe(COPY[locale]['perDiem.rejected']);
    expect(COPY[locale]['perDiem.check']).not.toBe(COPY[locale]['perDiem.open']);
  });

  it('an answer moves the state only when it says so; an unknown outcome reads as opening', () => {
    for (const from of ['none', 'opening'] as const) {
      expect(accountAfter(from, undefined)).toBe(from);
      expect(accountAfter(from, { kind: 'opened' })).toBe('open');
      expect(accountAfter(from, { kind: 'already' })).toBe('open');
      expect(accountAfter(from, { kind: 'rejected' })).toBe('refused');
      expect(accountAfter(from, { kind: 'unknown' })).toBe('opening');
      for (const kind of ['details', 'birthDate', 'eligibility', 'underAge', 'consent', 'gone', 'retry', 'signed_out'] as const) expect(accountAfter(from, { kind })).toBe(from);
    }
  });

  it('the card column follows the per-diem where the row has one, and the wallet card where it has none', () => {
    const row = { id: 'm1', name: 'Noa', status: 'active', card: 'frozen', balances: [] } as const;
    expect(cardPill(row)).toEqual({ key: 'roster.card.frozen', tone: 'bad' });
    expect(cardPill({ ...row, perDiem: { account: 'open', card: 'issued' } })).toEqual({ key: 'roster.card.issued', tone: 'ok' });
    expect(cardPill({ ...row, perDiem: { account: 'open', card: 'none' } })).toEqual({ key: 'roster.card.none', tone: 'neutral' });
  });

  it('the words of the card say beneficiary, never student, in both languages', () => {
    for (const [key, text] of Object.entries(COPY.en)) if (key.startsWith('perDiem.')) expect(text).not.toMatch(/student/i);
    for (const [key, text] of Object.entries(COPY.he)) if (key.startsWith('perDiem.')) expect(text).not.toMatch(/תלמיד|סטודנט/);
    expect(COPY.en['perDiem.already']).toContain('beneficiary');
    expect(COPY.he['perDiem.already']).toContain('מוטב');
  });
});
