// T-1495 (TST-AUTH-006): the console's route handlers over a fake API that answers 401 STEP_UP_REQUIRED until the step-up cookie holds a fresh token.
// The real handlers and the real httpAdminData run; only the API, the identity header and the cookie are faked. Then a scan: a route handler that
// calls a data method which reaches a guarded operation must go through `withStepUpRoute` (negative control with a planted handler).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { exportJWK, generateKeyPair } from 'jose';
import ts from 'typescript';
import { staffSigner } from '../auth/staff-token.ts';
import { STEP_UP_PROMPT_HEADER, UNKNOWN_WORDS_HEADER } from './step-up-copy.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ADMIN = path.resolve(HERE, '../..');
const APP = path.join(ADMIN, 'app');
const YESHIVA = '01932e5a-0000-7000-8000-0000000000f1';
const FRESH = 'su_fresh';
const MEMBER = '01932e5a-0000-7000-8000-000000000001';
const ACTOR = { subject: 'zvi', roles: ['admin', 'finance', 'compliance'], sessionId: '01932e5a-0000-7000-8000-00000000a0a0' };

vi.mock('next/headers', () => ({ headers: async () => new Headers(), cookies: async () => ({ get: () => undefined }) }));

let cookie: string | undefined;
let seen: { method: string; path: string; stepUp: string | null; idem: string | null }[] = [];
let conflict = false;
let override: ((method: string) => Response | Promise<Response> | undefined) | undefined;
const kybRecord = { decision: { status: 'needs_more_info', reasons: [] }, people: [], checks: [], blocking: [] };

const problemOf = (status: number, code: string) => Response.json({ type: 'about:blank', title: code, status, code, detail: code }, { status, headers: { 'content-type': 'application/problem+json' } });
const dep = { id: '01932e5a-0000-7000-8000-00000000d001', institutionId: YESHIVA, amount: { minor: '10000', currency: 'ILS' }, rail: 'masav', bankReference: 'FT-1', valueDate: '2026-11-09', status: 'pending', approvals: 1, recordedByMe: true, createdAt: '2026-11-10T09:00:00Z' };
const payout = { id: '01932e5a-0000-7000-8000-00000000e001', institutionId: YESHIVA, holderName: 'Yeshivat Example', ibanMasked: '****9999', currency: 'ILS', status: 'pending', evidenceRef: 'e', recordedBy: 'carl', recordedAt: '2026-11-10T09:00:00Z' };
const proposal = { id: '01932e5a-0000-7000-8000-00000000cc01', kind: 'credit_limit', subject: 's', status: 'awaiting_second_approval', approvals: 1, requestedBy: 'carl', expiresAt: '2099-01-01T00:00:00Z', payload: { limitMinor: '100', currency: 'ILS', reason: 'r' } };
const riskProposal = { id: '01932e5a-0000-7000-8000-00000000ab01', partyId: MEMBER, from: 'new', to: 'standard', reason: 'r', proposedBy: 'carl', status: 'awaiting_second_approval', expiresAt: '2099-01-01T00:00:00Z' };
const riskLimit = { ILS: { minor: '1', currency: 'ILS' }, USD: { minor: '1', currency: 'USD' } };
const correction = { id: '01932e5a-0000-7000-8000-0000000f0001', journalId: '01932e5a-0000-7000-8000-0000000e0001', reason: 'r', status: 'awaiting_second_approval', approvals: 1, required: 2, requestedBy: 'carl', expiresAt: '2099-01-01T00:00:00Z' };
const fxId = '01932e5a-0000-7000-8000-00000000f501';
const flag = { key: 'billing.stripe', value: true, default: true, owner: 'E', gates: 'S', money: false, pendingFlip: { id: 'req-1', kind: 'flag_flip', subject: 's', status: 'awaiting_second_approval', approvals: 1, requestedBy: 'p', expiresAt: '2026-11-02T09:00:00Z', payload: { to: false } } };

const refundId = '01932e5a-0000-7000-8000-00000000cf01';
const refundProposal = { id: '01932e5a-0000-7000-8000-00000000ab02', refundId, outcome: 'not_paid', status: 'awaiting_second_approval', approvals: 1, required: 2, requestedBy: 'carl', expiresAt: '2099-01-01T00:00:00Z', refundState: 'submitted' };

const fakeFetch: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  const h = new Headers(init?.headers);
  const p = url.pathname.replace(/^\/v1/, '');
  const method = init?.method ?? 'GET';
  seen.push({ method, path: p, stepUp: h.get('x-step-up'), idem: h.get('idempotency-key') });
  const answered = override?.(method);
  if (answered) return answered;
  if (method === 'GET' && p === '/admin/flags') return Response.json({ items: [flag] });
  if (method === 'GET' && p.endsWith('/payout-accounts')) return Response.json({ items: [payout] });
  if (method === 'GET' && p.endsWith('/credit-limits')) return Response.json({ items: [], pending: [proposal] });
  if (method === 'GET' && p.endsWith('/risk-tier')) return Response.json({ tier: 'new', limits: { new: riskLimit, standard: riskLimit, trusted: riskLimit }, raiseBlockedBy: [], open: riskProposal });
  if (method === 'POST' && h.get('x-step-up') !== FRESH) return problemOf(401, 'STEP_UP_REQUIRED');
  if (conflict) return problemOf(409, 'IDEMPOTENCY_CONFLICT');
  if (p.startsWith('/admin/legal/documents')) return Response.json({ id: 'req-l1', docKey: 'terms', title: { en: 'T', he: 'ת' }, body: { en: 'B', he: 'ג' }, material: false, effectiveAt: '2099-03-01T08:00:00Z', status: 'awaiting_second_approval', approvals: 1, requestedBy: 'p', expiresAt: '2099-03-08T08:00:00Z' }, { status: 201 });
  if (p === `/admin/payout-accounts/${payout.id}/approve`) return Response.json({ ...payout, status: 'active', approvedBy: 'zvi', approvedAt: '2026-11-10T10:00:00Z' });
  if (p === `/admin/institutions/${YESHIVA}/credit-limits`) return Response.json({ request: proposal }, { status: 201 });
  if (p === `/admin/credit-limits/${proposal.id}/approve`) return Response.json({ request: { ...proposal, status: 'approved' }, limit: { currency: 'ILS', limit: { minor: '100', currency: 'ILS' } } });
  if (p === `/admin/institutions/${YESHIVA}/staff`) return Response.json({ grant: proposal }, { status: 201 });
  if (p === `/admin/institutions/${YESHIVA}/staff/${MEMBER}/remove`) return Response.json({ partyId: MEMBER, institutionId: YESHIVA, role: 'staff', active: false, createdAt: '2026-11-01T09:00:00Z' });
  if (p === `/admin/institutions/${YESHIVA}/staff/${MEMBER}/sso-unlink`) return Response.json({ unlinked: true, sessionsRevoked: 2 });
  if (p === `/admin/staff-grants/${proposal.id}/approve`) return Response.json({ grant: { ...proposal, status: 'approved' } });
  if (p === `/admin/customers/${MEMBER}/risk-tier`) return Response.json(riskProposal, { status: 201 });
  if (p.startsWith('/admin/risk-tiers/')) return Response.json({ ...riskProposal, status: p.endsWith('/approve') ? 'approved' : 'rejected' });
  if (p.startsWith(`/admin/closure-refunds/${refundId}/resolution`)) return Response.json({ ...refundProposal, ...(p.endsWith('/approve') ? { status: 'approved', refundState: 'failed' } : p.endsWith('/reject') ? { status: 'rejected' } : {}) }, { status: p.endsWith('/resolution') ? 201 : 200 });
  if (p.startsWith('/admin/ledger-corrections')) return Response.json(p.endsWith('/reject') ? { ...correction, status: 'rejected' } : correction, { status: p === '/admin/ledger-corrections' ? 201 : 200 });
  if (p.startsWith('/admin/webhook-deliveries/')) return Response.json({ attemptId: 'att_2', messageId: 'msg_1', endpointId: 'ep_1', attemptNumber: 2, status: 'succeeded', responseStatus: 200, at: '2026-12-20T09:00:00Z' });
  if (p.startsWith('/admin/fx/rates')) return Response.json({ id: fxId, pair: 'USD/ILS', version: 2, mid: '3.710000', source: 'manual', status: p.endsWith('/approve') ? 'active' : p.endsWith('/reject') ? 'rejected' : 'proposed', proposedBy: 'p', createdAt: '2026-11-10T09:00:00Z' }, { status: p === '/admin/fx/rates' ? 201 : 200 });
  if (p.endsWith('/deposits')) return Response.json(dep, { status: 201 });
  if (p.endsWith('/decisions')) return Response.json({ partyId: 'x', status: 'verified', revision: 2 });
  return Response.json({ id: 'req-1', kind: 'flag_flip', subject: 's', status: 'approved', approvals: 2, requestedBy: 'p', expiresAt: '2026-11-02T09:00:00Z', payload: { to: false } });
};

beforeEach(async () => {
  vi.resetModules();
  cookie = undefined;
  seen = [];
  conflict = false;
  override = undefined;
  const { privateKey } = await generateKeyPair('ES256', { extractable: true });
  const { httpAdminData } = await import('../data/http.ts'); // after the reset, so the handlers and the data layer share one error class
  const data = httpAdminData({ apis: { IL: 'https://api-il.zuz.example/v1' }, signer: await staffSigner(await exportJWK(privateKey), 'admin-1'), actor: async () => ACTOR, fetch: fakeFetch, stepUpToken: async () => cookie });
  vi.doMock('../data/index.ts', () => ({ getAdminData: async () => data }));
  vi.doMock('./actor.ts', async (orig) => ({ ...(await orig<Record<string, unknown>>()), currentActor: async () => ACTOR }));
});
afterEach(() => {
  vi.doUnmock('../data/index.ts');
  vi.doUnmock('./actor.ts');
});

type Post = (r: Request, c: { params: Promise<Record<string, string>> }) => Promise<Response>;
const load = async (rel: string) => ((await import(path.join(APP, rel))) as { POST: Post }).POST;
const form = (entries: Record<string, string>, headers: Record<string, string> = {}) => new Request('https://admin.zuz.example/x', { method: 'POST', body: new URLSearchParams(entries), headers });
const depositForm = { amount: '100.00', currency: 'ILS', rail: 'masav', bankReference: 'FT-1', valueDate: new Date().toISOString().slice(0, 10), key: 'form-key-1' };
const params = (p: Record<string, string>) => ({ params: Promise.resolve(p) });
const location = (r: Response) => r.headers.get('location');

describe('a route handler that calls a guarded operation', () => {
  it('deposit: without a step-up cookie the redirect says STEP_UP_REQUIRED (not CONFLICT); with a fresh one it records', async () => {
    const POST = await load('institutions/[id]/deposits/route.ts');
    const none = await POST(form(depositForm), params({ id: YESHIVA }));
    expect([none.status, location(none)]).toEqual([303, `/institutions/${YESHIVA}?error=STEP_UP_REQUIRED`]);
    cookie = FRESH;
    const done = await POST(form(depositForm), params({ id: YESHIVA }));
    expect(location(done)).toBe(`/institutions/${YESHIVA}?done=recorded`);
    // the same form entries send the same idempotency key every time, and the cookie travels as X-Step-Up
    const posts = seen.filter((c) => c.method === 'POST');
    expect(posts.map((c) => [c.idem, c.stepUp])).toEqual([['form-key-1', ''], ['form-key-1', FRESH]]);
  });

  it('a fetch from the prompt gets 401 problem+json STEP_UP_REQUIRED instead of a redirect', async () => {
    const POST = await load('institutions/[id]/deposits/route.ts');
    const r = await POST(form(depositForm, { [STEP_UP_PROMPT_HEADER]: '1' }), params({ id: YESHIVA }));
    expect(r.status).toBe(401);
    expect(await r.json()).toMatchObject({ code: 'STEP_UP_REQUIRED' });
  });

  it('flag approve, kill switch and the qualification decision answer the same way (adminAction-based handlers too)', async () => {
    const flip = await load('providers/[key]/flip/route.ts');
    const kill = await load('providers/[key]/kill/route.ts');
    const decide = await load('qualification/[id]/route.ts');
    const a = await flip(form({ action: 'approve' }), params({ key: 'billing.stripe' }));
    expect([a.status, location(a)]).toEqual([303, '/providers/billing.stripe?error=STEP_UP_REQUIRED']);
    const k = await kill(form({}), params({ key: 'billing.stripe' }));
    expect(location(k)).toBe('/providers/billing.stripe?error=STEP_UP_REQUIRED');
    const q = await decide(form({ status: 'verified', revision: '1' }), params({ id: 'p1' }));
    expect(location(q)).toBe('/qualification?error=STEP_UP_REQUIRED');
    cookie = FRESH;
    expect(location(await flip(form({ action: 'approve' }), params({ key: 'billing.stripe' })))).toBe('/providers/billing.stripe');
    expect((await decide(form({ status: 'verified', revision: '1' }), params({ id: 'p1' }))).headers.get('location')).toBe('/qualification');
  });

  it('the legal routes (T-1622) answer the prompt with 401 or redirect to /legal with STEP_UP_REQUIRED, and go through with a fresh step-up', async () => {
    const propose = await load('legal/documents/route.ts');
    const approve = await load('legal/documents/[requestId]/approve/route.ts');
    const legal = { docKey: 'terms', titleEn: 'T', titleHe: '\u05D0', bodyEn: 'B', bodyHe: '\u05D0', effectiveDate: '2099-03-01', effectiveTime: '10:00' };
    const multipart = (headers: Record<string, string> = {}) => new Request('https://admin.zuz.example/legal/documents', { method: 'POST', body: Object.entries(legal).reduce((f, [k, v]) => (f.append(k, v), f), new FormData()), headers });
    const ctx = params({ requestId: '01932e5a-0000-7000-8000-00000000f101' });
    expect(location(await propose(multipart(), {} as never))).toBe('/legal?error=STEP_UP_REQUIRED');
    expect(location(await approve(form({}), ctx))).toBe('/legal?error=STEP_UP_REQUIRED');
    expect((await propose(multipart({ [STEP_UP_PROMPT_HEADER]: '1' }), {} as never)).status).toBe(401);
    expect((await approve(form({}, { [STEP_UP_PROMPT_HEADER]: '1' }), ctx)).status).toBe(401);
    cookie = FRESH;
    expect(location(await propose(multipart(), {} as never))).toBe('/legal?done=proposed');
    expect(location(await approve(form({}), ctx))).toBe('/legal?done=approved');
  });

  it('the payout accounts route (T-1798) asks for the step-up on both actions', async () => {
    const POST = await load('institutions/[id]/payout-accounts/actions/route.ts');
    const ctx = params({ id: YESHIVA });
    const record = { action: 'record', iban: 'IL620108000000099999999', holderName: 'Yeshivat Example', evidenceRef: 'e', key: 'form-key-1' };
    expect(location(await POST(form(record), ctx))).toBe(`/institutions/${YESHIVA}/payout-accounts?error=STEP_UP_REQUIRED`);
    expect((await POST(form(record, { [STEP_UP_PROMPT_HEADER]: '1' }), ctx)).status).toBe(401);
    const approve = { action: 'approve', accountId: payout.id };
    expect(location(await POST(form(approve), ctx))).toBe(`/institutions/${YESHIVA}/payout-accounts?error=STEP_UP_REQUIRED`);
    expect((await POST(form(approve, { [STEP_UP_PROMPT_HEADER]: '1' }), ctx)).status).toBe(401);
    cookie = FRESH;
    expect(location(await POST(form(approve), ctx))).toBe(`/institutions/${YESHIVA}/payout-accounts?done=approved`);
  });

  it('the credit limits route (T-1799) asks for the step-up on both actions', async () => {
    const POST = await load('institutions/[id]/credit-limits/actions/route.ts');
    const ctx = params({ id: YESHIVA });
    const back = `/institutions/${YESHIVA}/credit-limits`;
    for (const [fields, done] of [
      [{ action: 'propose', currency: 'ILS', amount: '1.00', reason: 'r', key: 'form-key-1' }, 'proposed'],
      [{ action: 'approve', requestId: proposal.id }, 'approved'],
    ] as [Record<string, string>, string][]) {
      cookie = undefined;
      expect(location(await POST(form(fields), ctx))).toBe(`${back}?error=STEP_UP_REQUIRED`);
      expect((await POST(form(fields, { [STEP_UP_PROMPT_HEADER]: '1' }), ctx)).status).toBe(401);
      cookie = FRESH;
      expect(location(await POST(form(fields), ctx))).toBe(`${back}?done=${done}`);
    }
  });

  it('TST-INS-008: the credit limits route (T-2212) answers a refused proposal in place: the typed values and the key stay, and no address holds them', async () => {
    const POST = await load('institutions/[id]/credit-limits/actions/route.ts');
    const ctx = params({ id: YESHIVA });
    const typed = { currency: 'USD', amount: ' 1,250.50 ', reason: 'Term opens <early> & "soon"', key: 'form-key-1' };
    const fields = { action: 'propose', ...typed };
    cookie = FRESH;
    for (const [name, sent, answer, status, code, words] of [
      ['an amount the console cannot read', { ...fields, amount: '1,50' }, undefined, 422, 'VALIDATION_FAILED', 'Enter the limit as an amount'],
      ['422', fields, () => problemOf(422, 'VALIDATION_FAILED'), 422, 'INVALID', 'Check the amount and the reason'],
      ['429', fields, () => problemOf(429, 'RATE_LIMITED'), 429, 'RATE_LIMITED', 'Wait a minute'],
      ['credit closed', fields, () => problemOf(404, 'FEATURE_OFF'), 409, 'KYB_CLOSED', 'Credit is closed'],
      ['403', fields, () => problemOf(403, 'FORBIDDEN'), 403, 'FORBIDDEN', 'Only Zuz admins'],
      ['500', fields, () => problemOf(500, 'INTERNAL'), 503, 'PROPOSE_UNKNOWN', 'we do not know whether'],
      ['no answer', fields, () => Promise.reject(new TypeError('fetch failed')), 503, 'PROPOSE_UNKNOWN', 'we do not know whether'],
    ] as const) {
      override = answer && ((method) => (method === 'POST' ? answer() : undefined));
      seen = [];
      const res = await POST(form(sent), ctx);
      expect([res.status, location(res)], name).toEqual([status, null]);
      expect(res.headers.get('cache-control'), name).toBe('no-store');
      const page = await res.text();
      expect(page, name).toContain(words);
      expect(page, name).toContain(`action="/institutions/${YESHIVA}/credit-limits/actions"`);
      expect(page, name).toContain('name="action" value="propose"');
      expect(page, name).toContain('name="key" value="form-key-1"');
      expect(page, name).toContain('value="USD" selected');
      expect(page, name).toContain(`name="amount" required maxlength="26" inputmode="decimal" autocomplete="off" value="${sent.amount}"`);
      expect(page, name).toContain('value="Term opens &lt;early&gt; &amp; &quot;soon&quot;"');
      const prompted = await POST(form(sent, { [STEP_UP_PROMPT_HEADER]: '1' }), ctx);
      expect([prompted.status, location(prompted)], name).toEqual([status, null]);
      expect(prompted.headers.get(UNKNOWN_WORDS_HEADER), name).toBe(code === 'PROPOSE_UNKNOWN' ? '1' : null);
      expect(await prompted.json(), name).toMatchObject({ code, detail: expect.stringContaining(words) });
      // The same form again is the same attempt.
      expect(seen.filter((c) => c.method === 'POST').map((c) => c.idem), name).toEqual(answer ? ['form-key-1', 'form-key-1'] : []);
    }
    // A key that already proposed another limit cannot go through by pressing again: a fresh form, with the code only.
    override = (method) => (method === 'POST' ? problemOf(409, 'IDEMPOTENCY_CONFLICT') : undefined);
    expect(location(await POST(form(fields), ctx))).toBe(`/institutions/${YESHIVA}/credit-limits?error=PROPOSE_CONFLICT`);
  });

  it('TST-ADM-004: the staff route (T-2212) answers too many requests to end a sign-in link in place, with the button for another try', async () => {
    const POST = await load('institutions/[id]/staff/actions/route.ts');
    const ctx = params({ id: YESHIVA });
    const fields = { action: 'unlink', partyId: MEMBER, reason: 'Left the identity provider' };
    cookie = FRESH;
    override = (method) => (method === 'POST' ? problemOf(429, 'RATE_LIMITED') : undefined);
    const res = await POST(form(fields), ctx);
    expect([res.status, location(res)]).toEqual([429, null]);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const page = await res.text();
    expect(page).toContain('Too many tries');
    expect(page).toContain('name="action" value="unlink"');
    expect(page).toContain(`name="partyId" value="${MEMBER}"`);
    expect(page).toContain('value="Left the identity provider"');
    expect(page).toContain('<button type="submit">End the link</button>');
    const prompted = await POST(form(fields, { [STEP_UP_PROMPT_HEADER]: '1' }), ctx);
    expect([prompted.status, location(prompted)]).toEqual([429, null]);
    expect(await prompted.json()).toMatchObject({ detail: expect.stringContaining('Too many tries') });
  });

  it('the institution staff route (T-1801, T-1817) asks for the step-up on all four actions', async () => {
    const POST = await load('institutions/[id]/staff/actions/route.ts');
    const ctx = params({ id: YESHIVA });
    const back = `/institutions/${YESHIVA}/staff`;
    for (const [fields, done] of [
      [{ action: 'add', partyId: MEMBER, role: 'finance', reason: 'r', key: 'form-key-1' }, 'grant_opened'],
      [{ action: 'remove', partyId: MEMBER, reason: 'r' }, 'removed'],
      [{ action: 'approve', grantId: proposal.id }, 'approved'],
      [{ action: 'unlink', partyId: MEMBER, reason: 'r' }, 'sso_unlinked&sessions=2'],
    ] as [Record<string, string>, string][]) {
      cookie = undefined;
      expect(location(await POST(form(fields), ctx))).toBe(`${back}?error=STEP_UP_REQUIRED`);
      expect((await POST(form(fields, { [STEP_UP_PROMPT_HEADER]: '1' }), ctx)).status).toBe(401);
      cookie = FRESH;
      expect(location(await POST(form(fields), ctx))).toBe(`${back}?done=${done}`);
    }
  });

  it('the risk level route (T-1913) asks for the step-up on all three actions', async () => {
    const POST = await load('customers/[id]/risk-tier/actions/route.ts');
    const ctx = params({ id: MEMBER });
    const back = `/customers/${MEMBER}/risk-tier`;
    for (const [fields, done] of [
      [{ action: 'propose', tier: 'standard', reason: 'r', key: 'form-key-1' }, 'proposed'],
      [{ action: 'approve', requestId: riskProposal.id }, 'approved'],
      [{ action: 'reject', requestId: riskProposal.id, reason: 'r' }, 'rejected'],
    ] as [Record<string, string>, string][]) {
      cookie = undefined;
      expect(location(await POST(form(fields), ctx))).toBe(`${back}?error=STEP_UP_REQUIRED`);
      expect((await POST(form(fields, { [STEP_UP_PROMPT_HEADER]: '1' }), ctx)).status).toBe(401);
      cookie = FRESH;
      expect(location(await POST(form(fields), ctx))).toBe(`${back}?done=${done}`);
    }
  });

  it('the club rates route (T-1804) asks for the step-up on all three actions', async () => {
    const POST = await load('rates/actions/route.ts');
    for (const [fields, done] of [
      [{ action: 'propose', mid: '3.71', reason: 'r' }, 'proposed'],
      [{ action: 'approve', rateId: fxId }, 'approved'],
      [{ action: 'reject', rateId: fxId, reason: 'r' }, 'rejected'],
    ] as [Record<string, string>, string][]) {
      cookie = undefined;
      expect(location(await POST(form(fields), params({})))).toBe('/rates?error=STEP_UP_REQUIRED');
      expect((await POST(form(fields, { [STEP_UP_PROMPT_HEADER]: '1' }), params({}))).status).toBe(401);
      cookie = FRESH;
      expect(location(await POST(form(fields), params({})))).toBe(`/rates?done=${done}`);
    }
  });

  it('the ledger corrections route (T-1810) asks for the step-up on all three actions', async () => {
    const POST = await load('ledger/corrections/actions/route.ts');
    const back = '/ledger/corrections';
    for (const [fields, done] of [
      [{ action: 'propose', journalId: correction.journalId, reason: 'r', key: 'form-key-1' }, 'proposed'],
      [{ action: 'approve', id: correction.id }, 'approved'],
      [{ action: 'reject', id: correction.id, reason: 'r' }, 'rejected'],
    ] as [Record<string, string>, string][]) {
      cookie = undefined;
      expect(location(await POST(form(fields), params({})))).toBe(`${back}?error=STEP_UP_REQUIRED`);
      expect((await POST(form(fields, { [STEP_UP_PROMPT_HEADER]: '1' }), params({}))).status).toBe(401);
      cookie = FRESH;
      expect(location(await POST(form(fields), params({})))).toBe(`${back}?done=${done}`);
    }
  });

  it('the closure refund route (T-2135) asks for the step-up on all three actions, and sends the same key with it', async () => {
    vi.doMock('../config.ts', () => ({ getConfig: () => ({ ADMIN_BASE_URL: 'https://admin.zuz.example' }) }));
    const POST = await load('closure-refunds/[refundId]/actions/route.ts');
    const ctx = params({ refundId });
    const back = `/closure-refunds/${refundId}`;
    const own = { 'sec-fetch-site': 'same-origin' };
    for (const [fields, done] of [
      [{ action: 'propose', outcome: 'not_paid' }, 'proposed'],
      [{ action: 'approve', proposalId: refundProposal.id }, 'approved_failed'],
      [{ action: 'reject', proposalId: refundProposal.id, reason: 'r' }, 'rejected'],
    ] as [Record<string, string>, string][]) {
      const sent = { ...fields, market: 'IL', key: `form-key-${fields['action']}` };
      cookie = undefined;
      seen = [];
      expect(location(await POST(form(sent, own), ctx))).toBe(`${back}?error=STEP_UP_REQUIRED`);
      expect((await POST(form(sent, { ...own, [STEP_UP_PROMPT_HEADER]: '1' }), ctx)).status).toBe(401);
      cookie = FRESH;
      expect(location(await POST(form(sent, own), ctx))).toBe(`${back}?done=${done}`);
      expect(seen.filter((c) => c.method === 'POST').map((c) => [c.idem, c.stepUp])).toEqual([[sent.key, ''], [sent.key, ''], [sent.key, FRESH]]);
    }
    vi.doUnmock('../config.ts');
  });

  it('the webhooks route (T-1829) asks for the step-up, then sends the same key with it', async () => {
    const POST = await load('webhooks/actions/route.ts');
    const fields = { action: 'replay', messageId: 'msg_1', endpointId: 'ep_1', key: 'form-key-1' };
    expect(location(await POST(form(fields), params({})))).toBe('/webhooks?error=STEP_UP_REQUIRED');
    expect((await POST(form(fields, { [STEP_UP_PROMPT_HEADER]: '1' }), params({}))).status).toBe(401);
    cookie = FRESH;
    expect(location(await POST(form(fields), params({})))).toBe('/webhooks?done=delivered');
    expect(seen.filter((c) => c.method === 'POST').map((c) => [c.path, c.idem, c.stepUp])).toEqual([
      ['/admin/webhook-deliveries/msg_1/replay', 'form-key-1', ''],
      ['/admin/webhook-deliveries/msg_1/replay', 'form-key-1', ''],
      ['/admin/webhook-deliveries/msg_1/replay', 'form-key-1', FRESH],
    ]);
  });

  it('the KYB route (T-2203) gives each write its code, and keeps the form and key of a keyed write with no clear answer', async () => {
    const POST = await load('institutions/[id]/kyb/actions/route.ts');
    const ctx = params({ id: YESHIVA });
    const back = `/institutions/${YESHIVA}/kyb`;
    cookie = FRESH;
    const writes: Record<string, string>[] = [
      { action: 'add-person', fullName: 'Dov Example', roles: 'board', key: 'form-key-1' },
      { action: 'record-check', check: 'pep:institution', result: 'clear', evidenceRef: 'e' },
      { action: 'dispose', checkId: 'c1', outcome: 'false_positive', note: 'n' },
      { action: 'decide', status: 'rejected', reasons: 'Bank letter\nBoard list', key: 'form-key-2' },
      { action: 'approve', approvalId: 'a1' },
    ];
    for (const [name, answer, codes] of [
      ['409', () => problemOf(409, 'IDEMPOTENCY_CONFLICT'), ['PERSON_CONFLICT', 'CHECK_FAILED', 'CONFLICT', 'CONFLICT', 'CONFLICT']],
      ['422', () => problemOf(422, 'VALIDATION_FAILED'), ['PERSON_INVALID', 'CHECK_INVALID', 'INVALID', 'INVALID', 'INVALID']],
      ['429', () => problemOf(429, 'RATE_LIMITED'), Array(5).fill('RATE_LIMITED')],
      ['feature off', () => problemOf(404, 'FEATURE_OFF'), Array(5).fill('UNAVAILABLE')],
      ['500', () => problemOf(500, 'INTERNAL'), Array(5).fill('OUTCOME_UNKNOWN')],
      ['502 page', () => new Response('<html></html>', { status: 502 }), Array(5).fill('OUTCOME_UNKNOWN')],
      ['503', () => problemOf(503, 'PROVIDER_UNAVAILABLE'), Array(5).fill('OUTCOME_UNKNOWN')],
      ['no answer', () => Promise.reject(new TypeError('fetch failed')), Array(5).fill('OUTCOME_UNKNOWN')],
      ['timeout', () => Promise.reject(new DOMException('timed out', 'TimeoutError')), Array(5).fill('OUTCOME_UNKNOWN')],
    ] as const) {
      override = (method) => (method === 'POST' ? answer() : method === 'GET' ? Response.json(kybRecord) : undefined);
      for (const [i, fields] of writes.entries()) {
        const code = codes[i]!;
        const res = await POST(form(fields), ctx);
        if (code === 'OUTCOME_UNKNOWN' && fields['key']) {
          // Answered in place: the same key and entries are sent by the next press, and nothing typed is in an address.
          expect([res.status, location(res)], `${name} ${fields['action']}`).toEqual([503, null]);
          expect(res.headers.get('cache-control')).toBe('no-store');
          const page = await res.text();
          for (const [k, v] of Object.entries(fields)) expect(page).toContain(`name="${k}" value="${v}"`);
          expect(page).toContain('Reload the page and look at the record below before trying again');
          const prompted = await POST(form(fields, { [STEP_UP_PROMPT_HEADER]: '1' }), ctx);
          expect([prompted.status, location(prompted)]).toEqual([503, null]);
          expect(await prompted.json()).toMatchObject({ code: 'OUTCOME_UNKNOWN' });
        } else expect(location(res), `${name} ${fields['action']}`).toBe(`${back}?error=${code}`);
      }
    }
  });

  it('the KYB route (T-2203) sends no check when the record cannot be read first, and says so', async () => {
    const POST = await load('institutions/[id]/kyb/actions/route.ts');
    const ctx = params({ id: YESHIVA });
    const back = `/institutions/${YESHIVA}/kyb`;
    const check = { action: 'record-check', check: 'pep:institution', result: 'clear', evidenceRef: 'e' };
    cookie = FRESH;
    for (const [answer, code] of [
      [() => problemOf(500, 'INTERNAL'), 'CHECK_NOT_SENT'],
      [() => new Response('<html></html>', { status: 502 }), 'CHECK_NOT_SENT'],
      [() => Promise.reject(new TypeError('fetch failed')), 'CHECK_NOT_SENT'],
      [() => Promise.reject(new DOMException('timed out', 'TimeoutError')), 'CHECK_NOT_SENT'],
      [() => problemOf(429, 'RATE_LIMITED'), 'RATE_LIMITED'],
      [() => problemOf(404, 'NOT_FOUND'), 'NOT_FOUND'],
    ] as const) {
      seen = [];
      override = () => answer();
      expect(location(await POST(form(check), ctx))).toBe(`${back}?error=${code}`);
      expect(seen.filter((c) => c.method !== 'GET')).toEqual([]);
    }
  });

  it('every other API refusal maps exactly as before (a conflict is still error=CONFLICT)', async () => {
    const POST = await load('institutions/[id]/deposits/route.ts');
    cookie = FRESH;
    conflict = true;
    expect(location(await POST(form(depositForm), params({ id: YESHIVA })))).toBe(`/institutions/${YESHIVA}?error=CONFLICT`);
  });
});

// ---- the scan -------------------------------------------------------------------------------------------------------------------------

const walk = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
const CLIENT = fs.readFileSync(path.resolve(ADMIN, '../../packages/sdk/src/client.ts'), 'utf8');
const stepUpRows = new Set([...CLIENT.matchAll(/^ {2}'((?:get|post|patch|delete) [^']+)': \{ idempotency: (?:true|false), stepUp: true \},$/gm)].map((m) => m[1]!));

/** The AdminData methods (in http.ts) that reach a step-up operation: they call `client.<verb>('<path>')` of a stepUp row, or another such method. */
export function guardedDataMethods(source: string, rows: ReadonlySet<string>): Set<string> {
  const sf = ts.createSourceFile('http.ts', source, ts.ScriptTarget.Latest, true);
  const direct = new Map<string, { paths: Set<string>; calls: Set<string> }>();
  const visit = (n: ts.Node, method?: string): void => {
    let m = method;
    if (ts.isMethodDeclaration(n) && ts.isIdentifier(n.name) && n.parent && ts.isObjectLiteralExpression(n.parent)) {
      m = n.name.text;
      direct.set(m, direct.get(m) ?? { paths: new Set(), calls: new Set() });
    }
    if (m && ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
      const callee = n.expression;
      const first = n.arguments[0];
      if (/^(get|post|patch|delete)$/.test(callee.name.text) && first && ts.isStringLiteralLike(first)) direct.get(m)!.paths.add(`${callee.name.text} ${first.text}`);
      if (ts.isIdentifier(callee.expression) && callee.expression.text === 'data') direct.get(m)!.calls.add(callee.name.text);
    }
    ts.forEachChild(n, (c) => visit(c, m));
  };
  visit(sf);
  const guarded = new Set([...direct].filter(([, v]) => [...v.paths].some((p) => rows.has(p))).map(([k]) => k));
  for (let grew = true; grew;) {
    grew = false;
    for (const [k, v] of direct) if (!guarded.has(k) && [...v.calls].some((c) => guarded.has(c))) {
        guarded.add(k);
        grew = true;
      }
  }
  return guarded;
}

/** Problems in one route handler source: it calls a guarded data method but does not export `POST = withStepUpRoute(...)`. */
export function stepUpRouteProblems(source: string, guarded: ReadonlySet<string>): string[] {
  const sf = ts.createSourceFile('route.ts', source, ts.ScriptTarget.Latest, true);
  const called = new Set<string>();
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && guarded.has(n.expression.name.text)) called.add(n.expression.name.text);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  if (called.size === 0) return [];
  const wrapped = sf.statements.some(
    (s) =>
      ts.isVariableStatement(s) &&
      !!ts.getModifiers(s)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) &&
      s.declarationList.declarations.some((d) => ts.isIdentifier(d.name) && d.name.text === 'POST' && !!d.initializer && ts.isCallExpression(d.initializer) && ts.isIdentifier(d.initializer.expression) && d.initializer.expression.text === 'withStepUpRoute'),
  );
  return wrapped ? [] : [`calls ${[...called].join(', ')} but does not export POST = withStepUpRoute(...)`];
}

describe('every route handler that reaches a guarded operation goes through withStepUpRoute', () => {
  const guarded = guardedDataMethods(fs.readFileSync(path.join(ADMIN, 'src/data/http.ts'), 'utf8'), stepUpRows);
  const routes = walk(APP).filter((f) => /\/route\.ts$/.test(f));

  it('derives the guarded data methods from the SDK header table (positive control)', () => {
    expect(stepUpRows.size).toBeGreaterThanOrEqual(39);
    expect([...guarded].sort()).toEqual(['approveAddonResolution', 'approveClosureRefundResolution', 'approveCreditLimit', 'approveFlip', 'approveFxConversionEnd', 'approveFxRate', 'approveKybDecision', 'approveLedgerCorrection', 'approveLegalDocument', 'approvePayoutAccount', 'approvePayoutEnd', 'approveRiskTier', 'approveStaffGrant', 'approveTopUpEnd', 'assignInstitutionStaff', 'blockAssistantClient', 'decideDeposit', 'decideKyb', 'decidePlanVersion', 'decidePriceRule', 'decideQualification', 'decideTeamChange', 'killSwitch', 'proposeAddonResolution', 'proposeClosureRefundResolution', 'proposeCreditLimit', 'proposeFlip', 'proposeFxConversionEnd', 'proposeFxRate', 'proposeLedgerCorrection', 'proposeLegalDocument', 'proposePayoutEnd', 'proposePlanVersion', 'proposePriceRule', 'proposeRiskTier', 'proposeTeamChange', 'proposeTopUpEnd', 'recordDeposit', 'recordPayoutAccount', 'rejectAddonResolution', 'rejectClosureRefundResolution', 'rejectFxConversionEnd', 'rejectFxRate', 'rejectLedgerCorrection', 'rejectPayoutEnd', 'rejectRiskTier', 'rejectTopUpEnd', 'removeInstitutionStaff', 'replayWebhookDelivery', 'revokeCustomerGrant', 'signFlagGate', 'suspendStaff', 'unblockAssistantClient', 'unlinkInstitutionStaffSso']);
  });

  it('no route handler under app/ calls one without the wrapper, and the walk finds the twenty-nine that do', () => {
    const problems = routes.map((f) => [path.relative(ADMIN, f), stepUpRouteProblems(fs.readFileSync(f, 'utf8'), guarded)] as const).filter(([, p]) => p.length > 0);
    expect(problems).toEqual([]);
    const wrapped = routes.filter((f) => /withStepUpRoute\(/.test(fs.readFileSync(f, 'utf8')));
    expect(wrapped.length).toBe(29); // the per-diem loads route (T-2392), the flag gate route (T-2296), the held payouts route (T-2165), the closure refund route (T-2135), the add-on order route (T-1841), the grant revoke route (T-1876), the assistant clients route (T-1875), the webhooks route (T-1829), the ledger corrections route (T-1810), the risk level route (T-1913), the institution staff route (T-1801), the club rates route (T-1804), the credit limits route (T-1799), the payout accounts route (T-1798), the eleven data-layer writes, the team route (T-1496), the passkey removal (T-1501, which calls the passkey API, not AdminData) and the two legal routes (T-1622)
  });

  it('negative controls: a planted handler without the wrapper, or with a non-exported one, is caught; an unrelated handler is not', () => {
    const planted = `import { getAdminData } from 'x';\nexport async function POST(r: Request) { await (await getAdminData()).approveFlip('k', by, now); return new Response(null); }`;
    expect(stepUpRouteProblems(planted, guarded)).toHaveLength(1);
    const notExported = `async function post() { await data.recordDeposit(); }\nconst POST = withStepUpRoute(() => '/x', post);`;
    expect(stepUpRouteProblems(notExported, guarded)).toHaveLength(1);
    const ok = `async function post() { await data.recordDeposit(); }\nexport const POST = withStepUpRoute(() => '/x', post);`;
    expect(stepUpRouteProblems(ok, guarded)).toEqual([]);
    expect(stepUpRouteProblems(`export async function POST() { await data.assignOpsCase(); }`, guarded)).toEqual([]);
  });
});
