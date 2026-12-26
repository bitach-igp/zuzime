// T-1799 (REQ-INS-008): an institution's credit limit is proposed by one admin and approved by another. The real pages and
// the real route handler run over the memory binding; only the data binding and the signed-in actor are faked.
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { money } from '@zuz/domain';
import InstitutionPage from '../../app/institutions/[id]/page.tsx';
import CreditLimitsPage from '../../app/institutions/[id]/credit-limits/page.tsx';
import { POST } from '../../app/institutions/[id]/credit-limits/actions/route.ts';
import { StepUpRequiredError } from '../data/http.ts';
import { memoryAdminData } from '../data/memory.ts';
import { AdminDataError, CreditLimitOutcomeUnknownError, type AdminActor, type AdminData, type CreditProposalRow, type KybView } from '../data/types.ts';
import { STEP_UP_PROMPT_HEADER } from '../ui/step-up-copy.ts';
import { canApprove, creditErrorWords, limitProblemWords, parseLimitForm, proposeRefusal, proposeRetryPage } from './credit-limits.ts';

const session = vi.hoisted(() => ({ data: undefined as unknown, actor: { subject: 'adm-1', roles: ['admin'] } as AdminActor }));
vi.mock('../data/index.ts', () => ({ getAdminData: async () => session.data }));
vi.mock('../ui/actor.ts', async (orig) => ({ ...(await orig<Record<string, unknown>>()), currentActor: async () => session.actor }));

// The seeded yeshiva's KYB is not decided; the seeded kollel is approved.
const YESHIVA = '01932e5a-0000-7000-8000-0000000000f1';
const KOLLEL = '01932e5a-0000-7000-8000-0000000000f2';
const ADA: AdminActor = { subject: 'adm-1', roles: ['admin'] };
const ABE: AdminActor = { subject: 'adm-2', roles: ['admin'] };
const FINA: AdminActor = { subject: 'fin-1', roles: ['finance'] };
const NOW = new Date('2026-12-22T09:00:00Z');
const good = { currency: 'ILS', amount: '1,250.50', reason: ' Term opens before the transfer lands ', key: 'form-key-1' };

const read = (amount: string, currency = 'ILS') => {
  const r = parseLimitForm({ ...good, currency, amount });
  return r.ok ? r.input.limit.minor : undefined;
};
const post = async (fields: Record<string, string>) => {
  const res = await POST(new Request('https://admin.example/actions', { method: 'POST', body: new URLSearchParams(fields) }), { params: Promise.resolve({ id: KOLLEL }) });
  return { status: res.status, location: res.headers.get('location') };
};
const back = (query: string) => ({ status: 303, location: `/institutions/${KOLLEL}/credit-limits?${query}` });
const render = async (query: Record<string, string> = {}) => renderToStaticMarkup(await CreditLimitsPage({ params: Promise.resolve({ id: KOLLEL }), searchParams: Promise.resolve(query) }));

let data: AdminData;
beforeEach(() => {
  data = memoryAdminData();
  session.data = data;
  session.actor = { ...ADA };
});

describe('the proposal form (T-1799)', () => {
  it('reads an amount into bigint minor units, zero included', () => {
    expect(read('0')).toBe(0n);
    expect(read('0.00')).toBe(0n);
    expect(read(' 1,250.50 ')).toBe(125_050n);
    expect(read('1250.5')).toBe(125_050n);
    expect(read('20,000.50')).toBe(2_000_050n);
    expect(read('₪ 1 250')).toBe(125_000n);
    expect(read('$100', 'USD')).toBe(10_000n);
    expect(read('90,071,992,547,409.93')).toBe(9_007_199_254_740_993n);
  });

  it('refuses every other shape of amount, never reading it as a different number', () => {
    for (const text of ['0,500', '00,500', '01,000', '', '-1', '-0', '1.234', 'abc', '1,50', '1 50', '1,2500', '12,50.00', '1.', '.5', '$100', '1e3', '92,233,720,368,547,758.08']) expect(read(text), text).toBeUndefined();
    expect(read('₪100', 'USD')).toBeUndefined();
    expect(parseLimitForm({ ...good, amount: '1,50' })).toEqual({ ok: false, problems: ['amount'] });
    expect(limitProblemWords('amount')).toBe('Enter the limit as an amount of zero or more, like 20,000.00, with a point before the decimals.');
  });

  it('names each field it refuses, and builds the proposal in minor units', () => {
    expect(parseLimitForm({})).toEqual({ ok: false, problems: ['currency', 'amount', 'reason'] });
    expect(parseLimitForm({ ...good, currency: 'EUR', reason: '  ' })).toEqual({ ok: false, problems: ['currency', 'reason'] });
    expect(parseLimitForm({ ...good, reason: 'r'.repeat(501) })).toEqual({ ok: false, problems: ['reason_long'] });
    expect(parseLimitForm({ ...good, reason: 'r'.repeat(500) }).ok).toBe(true);
    expect(parseLimitForm(good)).toEqual({ ok: true, input: { limit: money(125_050n, 'ILS'), reason: 'Term opens before the transfer lands', key: 'form-key-1' } });
  });

  it('approval is for an admin who did not propose an open, unexpired proposal', () => {
    const p: CreditProposalRow = { id: 'p', status: 'awaiting_second_approval', limit: money(1n, 'ILS'), reason: 'r', proposedBy: 'adm-1', expiresAt: '2026-12-29T09:00:00Z' };
    expect(canApprove(p, ADA, NOW)).toBe(false);
    expect(canApprove(p, ABE, NOW)).toBe(true);
    expect(canApprove(p, FINA, NOW)).toBe(false);
    expect(canApprove({ ...p, expiresAt: NOW.toISOString() }, ABE, NOW)).toBe(false);
    expect(canApprove({ ...p, status: 'approved' }, ABE, NOW)).toBe(false);
  });
});

describe('the credit limits page and its actions (T-1799)', () => {
  const propose = (over: Record<string, string> = {}) => post({ action: 'propose', ...good, ...over });
  const first = async () => (await data.listCreditLimits(KOLLEL, ADA)).pending[0]!;
  const ils = async () => (await data.listCreditLimits(KOLLEL, ADA)).limits.find((l) => l.currency === 'ILS')!;

  it('is linked from the institution page', async () => {
    const html = renderToStaticMarkup(await InstitutionPage({ params: Promise.resolve({ id: KOLLEL }), searchParams: Promise.resolve({}) }));
    expect(html).toContain(`href="/institutions/${KOLLEL}/credit-limits"`);
  });

  it('shows the limit per currency and what it does, and gives the form to admins only', async () => {
    const html = await render();
    expect(html).toContain('₪0.00');
    expect(html).toContain('$0.00');
    expect(html).toContain('minus the limit');
    expect(html).toContain('Payouts never use it');
    expect(html).toContain('value="propose"');
    session.actor = { ...FINA };
    expect(await render()).not.toContain('<form');
  });

  it('proposes, shows the proposal to its proposer with no Approve, and another admin approves it', async () => {
    expect(await propose()).toEqual(back('done=proposed'));
    const mine = await render({ done: 'proposed' });
    expect(mine).toContain('₪1,250.50');
    expect(mine).toContain('Term opens before the transfer lands');
    expect(mine).toContain('a different admin has to approve');
    expect(mine).not.toContain('value="approve"');
    const proposal = await first();
    session.actor = { ...ABE };
    expect(await render()).toContain(`name="requestId" value="${proposal.id}"`);
    expect(await post({ action: 'approve', requestId: proposal.id })).toEqual(back('done=approved'));
    expect((await ils()).limit).toEqual(money(125_050n, 'ILS'));
    expect((await ils()).setAt).toBeDefined();
    expect((await data.listCreditLimits(KOLLEL, ABE)).pending).toEqual([]);
  });

  it('sends nothing for the proposer’s own approval, a proposal no longer open, or a failed read', async () => {
    await propose();
    const proposal = await first();
    const approve = vi.fn();
    session.data = { ...data, approveCreditLimit: approve };
    expect(await post({ action: 'approve', requestId: proposal.id })).toEqual(back('error=SAME_APPROVER'));
    session.actor = { ...ABE };
    expect(await post({ action: 'approve', requestId: 'no-such-proposal' })).toEqual(back('error=NOT_OPEN'));
    session.data = { ...data, approveCreditLimit: approve, listCreditLimits: async () => ({ limits: [], pending: [{ ...proposal, expiresAt: '2000-01-01T00:00:00Z' }] }) };
    expect(await post({ action: 'approve', requestId: proposal.id })).toEqual(back('error=NOT_OPEN'));
    session.data = { ...data, approveCreditLimit: approve, listCreditLimits: async () => Promise.reject(new TypeError('fetch failed')) };
    expect(await post({ action: 'approve', requestId: proposal.id })).toEqual(back('error=APPROVE_NOT_SENT'));
    expect(approve).not.toHaveBeenCalled();
  });

  it('never calls it a success when the answer says the limit did not apply or the proposal is settled', async () => {
    await propose();
    const proposal = await first();
    session.actor = { ...ABE };
    session.data = { ...data, approveCreditLimit: async () => ({ status: 'awaiting_second_approval' }) };
    expect(await post({ action: 'approve', requestId: proposal.id })).toEqual(back('error=NOT_APPLIED'));
    session.data = { ...data, approveCreditLimit: async () => ({ status: 'approved' }) };
    expect(await post({ action: 'approve', requestId: proposal.id })).toEqual(back('error=NOT_APPLIED'));
    for (const settled of [{ status: 'approved' }, { expiresAt: '2000-01-01T00:00:00Z' }]) {
      session.data = { ...data, proposeCreditLimit: async () => ({ ...proposal, ...settled }) };
      expect(await propose()).toEqual(back('error=PROPOSE_SETTLED'));
    }
  });

  const prompted = async (over: Record<string, string> = {}) => {
    const body = new URLSearchParams({ action: 'propose', ...good, ...over });
    const res = await POST(new Request('https://admin.example/actions', { method: 'POST', body, headers: { [STEP_UP_PROMPT_HEADER]: '1' } }), { params: Promise.resolve({ id: KOLLEL }) });
    return { status: res.status, location: res.headers.get('location'), body: (await res.json()) as { code: string; detail: string } };
  };

  it('answers a refused proposal in place: its own status, code and words, and no address', async () => {
    expect(await prompted({ amount: '1,50' })).toMatchObject({ status: 422, location: null, body: { code: 'VALIDATION_FAILED', detail: limitProblemWords('amount') } });
    expect((await prompted({ amount: '', reason: ' ' })).body.detail).toBe(`${limitProblemWords('amount')} ${limitProblemWords('reason')}`);
    expect(await propose({ amount: '1,50' })).toEqual({ status: 422, location: null });
    for (const [error, code, status] of [
      [new AdminDataError('INVALID', 'x'), 'INVALID', 422],
      [new AdminDataError('CONFLICT', 'x', 'kyb'), 'KYB_CLOSED', 409],
      [new AdminDataError('CONFLICT', 'x', 'rate'), 'RATE_LIMITED', 429],
      [new AdminDataError('FORBIDDEN', 'x'), 'FORBIDDEN', 403],
      [new AdminDataError('NOT_FOUND', 'x'), 'NOT_FOUND', 404],
      [new AdminDataError('UNAVAILABLE', 'x'), 'UNAVAILABLE', 503],
      [new CreditLimitOutcomeUnknownError('x'), 'PROPOSE_UNKNOWN', 503],
    ] as const) {
      session.data = { ...data, proposeCreditLimit: async () => Promise.reject(error) };
      expect(await prompted(), code).toMatchObject({ status, location: null, body: { code, detail: proposeRefusal(code).words } });
      expect(await propose(), code).toEqual({ status, location: null });
    }
    // The key already proposed a different limit: a fresh form, with the code only.
    session.data = { ...data, proposeCreditLimit: async () => Promise.reject(new AdminDataError('CONFLICT', 'x')) };
    expect(await propose()).toEqual(back('error=PROPOSE_CONFLICT'));
    expect(await render({ problem: 'amount,reason' })).toContain('role="alert"');
  });

  it('words each refusal of a proposal for the form that stays', () => {
    const words = ['INVALID', 'KYB_CLOSED', 'RATE_LIMITED', 'PROPOSE_UNKNOWN', 'FORBIDDEN', 'NOT_FOUND', 'UNAVAILABLE'].map((code) => proposeRefusal(code).words);
    expect(new Set(words).size).toBe(words.length);
    // The answer to a plain post has no list on it.
    for (const w of words.slice(0, -1)) expect(w).not.toContain('below');
    expect(proposeRefusal('INVALID').words).toContain('Check the amount and the reason');
    expect(proposeRefusal('RATE_LIMITED').words).toContain('press Propose limit again');
    expect(proposeRefusal('PROPOSE_UNKNOWN').words).toContain('the same press, with nothing changed, cannot make a second proposal');
  });

  it('gives a plain post the form back with what was typed, escaped, in the answer’s body', () => {
    const page = proposeRetryPage(`/institutions/${KOLLEL}/credit-limits`, { currency: 'ILS', amount: '"><b>', reason: "<script>'x'</script>", key: 'form-key-1' }, 'Say <why>.');
    expect(page).not.toContain('<script>');
    expect(page).not.toContain('<b>');
    expect(page).toContain('value="&quot;&gt;&lt;b&gt;"');
    expect(page).toContain('value="&lt;script&gt;&#39;x&#39;&lt;/script&gt;"');
    expect(page).toContain('<p role="alert">Say &lt;why&gt;.</p>');
    expect(page).toContain('value="ILS" selected');
    expect(page).toContain(`href="/institutions/${KOLLEL}/credit-limits"`);
  });

  it('answers every refusal of an approval with its own code', async () => {
    await propose();
    const proposal = await first();
    session.actor = { ...ABE };
    for (const [error, code] of [
      [new AdminDataError('CONFLICT', 'x'), 'APPROVE_CONFLICT'],
      [new AdminDataError('CONFLICT', 'x', 'kyb'), 'KYB_CLOSED'],
      [new AdminDataError('SAME_APPROVER', 'x'), 'SAME_APPROVER'],
      [new CreditLimitOutcomeUnknownError('x'), 'APPROVE_UNKNOWN'],
    ] as const) {
      session.data = { ...data, approveCreditLimit: async () => Promise.reject(error) };
      expect(await post({ action: 'approve', requestId: proposal.id })).toEqual(back(`error=${code}`));
    }
  });

  it('puts each code in words of its own, and claims neither way when no answer came', () => {
    const codes = ['INVALID', 'KYB_CLOSED', 'RATE_LIMITED', 'PROPOSE_CONFLICT', 'PROPOSE_SETTLED', 'PROPOSE_UNKNOWN', 'APPROVE_CONFLICT', 'APPROVE_UNKNOWN', 'APPROVE_NOT_SENT', 'NOT_OPEN', 'NOT_APPLIED', 'SAME_APPROVER', 'FORBIDDEN', 'NOT_FOUND', 'STEP_UP_REQUIRED'];
    const words = codes.map((c) => creditErrorWords(c)!);
    expect(new Set([...words, creditErrorWords('anything else')]).size).toBe(codes.length + 1);
    for (const code of ['PROPOSE_UNKNOWN', 'APPROVE_UNKNOWN']) {
      expect(creditErrorWords(code)).toContain('we do not know whether');
      expect(creditErrorWords(code)).toContain('before trying again');
    }
    expect(creditErrorWords('anything else')).not.toMatch(/nothing was/i);
    expect(creditErrorWords('toString')).toBe(creditErrorWords('anything else'));
  });

  const withKyb = (over: Partial<KybView>) => {
    session.data = { ...data, getKyb: async (id: string, by: AdminActor) => ({ ...(await data.getKyb(id, by))!, ...over }) };
  };
  /** A kollel proposal by ADA, read by ABE. */
  const waiting = async () => {
    await propose();
    session.actor = { ...ABE };
  };

  it('offers both actions and speaks of the limit as in force while KYB is approved', async () => {
    await waiting();
    const html = await render();
    expect(html).toContain('In force');
    expect(html).toContain('may take the balance down to minus the limit');
    expect(html).toContain('value="propose"');
    expect(html).toContain('value="approve"');
    expect(html).not.toContain('Credit is not available');
  });

  it('says why and offers neither action while credit is closed', async () => {
    const seeded = renderToStaticMarkup(await CreditLimitsPage({ params: Promise.resolve({ id: YESHIVA }), searchParams: Promise.resolve({}) }));
    expect(seeded).toContain('closed while needs more information');
    expect(seeded).not.toContain('<form');
    await waiting();
    for (const [over, why] of [
      [{ decision: { status: 'needs_more_info', reasons: [] } }, 'closed while needs more information'],
      [{ decision: { status: 'approved_with_limits', reasons: [] } }, 'closed while approved with limits'],
      [{ decision: { status: 'rejected', reasons: [] } }, 'closed while rejected'],
      [{ checks: [{ id: 'c', kind: 'sanctions', result: 'hit', provider: 'simulator', evidenceRef: 'e', checkedAt: NOW.toISOString() }] }, 'suspended by an open sanctions match'],
    ] as const) {
      withKyb(over as unknown as Partial<KybView>);
      const html = await render();
      expect(html, why).toContain('Credit is not available');
      expect(html, why).toContain(why);
      expect(html, why).toContain('₪1,250.50');
      expect(html, why).not.toContain('<form');
      expect(html, why).not.toContain('In force');
      expect(html, why).not.toContain('minus the limit');
    }
  });

  it('says the state is unknown when KYB cannot be read, and keeps both forms', async () => {
    await waiting();
    for (const getKyb of [async () => Promise.reject(new AdminDataError('UNAVAILABLE', 'x')), async () => undefined]) {
      session.data = { ...data, getKyb };
      const html = await render();
      expect(html).toContain('unknown whether credit is available');
      expect(html).toContain('value="propose"');
      expect(html).toContain('value="approve"');
      expect(html).not.toContain('In force');
    }
  });

  it('shows the change an approval makes beside its button, from a limit never set and from a limit', async () => {
    await waiting();
    expect(await render()).toContain('from ₪0.00 (never set) to ₪1,250.50');
    expect(await post({ action: 'approve', requestId: (await first()).id })).toEqual(back('done=approved'));
    session.actor = { ...ADA };
    await propose({ amount: '125,050', key: 'form-key-2' });
    session.actor = { ...ABE };
    expect(await render()).toContain('from ₪1,250.50 to ₪125,050.00');
  });

  it('says UTC beside each time', async () => {
    await waiting();
    await post({ action: 'approve', requestId: (await first()).id });
    session.actor = { ...ADA };
    await propose({ key: 'form-key-2' });
    expect((await render()).match(/\d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC/g)).toHaveLength(2);
  });

  it('shows a reason holding markup and direction marks as isolated text', async () => {
    await propose({ reason: '<img src=x onerror=1> \u202Egnp.exe \u200F' });
    expect(await render()).toContain('<bdi>&lt;img src=x onerror=1&gt; \u202Egnp.exe \u200F</bdi>');
  });

  it('words an invalid refusal for a proposal and an approval alike', () => {
    expect(creditErrorWords('INVALID')).not.toMatch(/propos(ed|al was)/i);
    expect(creditErrorWords('INVALID')).toContain('unchanged');
  });

  it('lets a step-up request through to the wrapper', async () => {
    session.data = { ...data, proposeCreditLimit: async () => Promise.reject(new StepUpRequiredError('confirm')) };
    expect(await propose()).toEqual(back('error=STEP_UP_REQUIRED'));
  });
});
