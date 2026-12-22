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
import { AdminDataError, CreditLimitOutcomeUnknownError, type AdminActor, type AdminData, type CreditProposalRow } from '../data/types.ts';
import { canApprove, creditErrorWords, parseLimitAmount, parseLimitForm } from './credit-limits.ts';

const session = vi.hoisted(() => ({ data: undefined as unknown, actor: { subject: 'adm-1', roles: ['admin'] } as AdminActor }));
vi.mock('../data/index.ts', () => ({ getAdminData: async () => session.data }));
vi.mock('../ui/actor.ts', async (orig) => ({ ...(await orig<Record<string, unknown>>()), currentActor: async () => session.actor }));

const YESHIVA = '01932e5a-0000-7000-8000-0000000000f1';
const ADA: AdminActor = { subject: 'adm-1', roles: ['admin'] };
const ABE: AdminActor = { subject: 'adm-2', roles: ['admin'] };
const FINA: AdminActor = { subject: 'fin-1', roles: ['finance'] };
const NOW = new Date('2026-12-22T09:00:00Z');
const good = { currency: 'ILS', amount: '1,250.50', reason: ' Term opens before the transfer lands ', key: 'form-key-1' };

const post = async (fields: Record<string, string>) => {
  const res = await POST(new Request('https://admin.example/actions', { method: 'POST', body: new URLSearchParams(fields) }), { params: Promise.resolve({ id: YESHIVA }) });
  return { status: res.status, location: res.headers.get('location') };
};
const back = (query: string) => ({ status: 303, location: `/institutions/${YESHIVA}/credit-limits?${query}` });
const render = async (query: Record<string, string> = {}) => renderToStaticMarkup(await CreditLimitsPage({ params: Promise.resolve({ id: YESHIVA }), searchParams: Promise.resolve(query) }));

let data: AdminData;
beforeEach(() => {
  data = memoryAdminData();
  session.data = data;
  session.actor = { ...ADA };
});

describe('the proposal form (T-1799)', () => {
  it('reads an amount into bigint minor units, zero included', () => {
    expect(parseLimitAmount('0')).toBe(0n);
    expect(parseLimitAmount('0.00')).toBe(0n);
    expect(parseLimitAmount(' 1,250.50 ')).toBe(125_050n);
    expect(parseLimitAmount('1250.5')).toBe(125_050n);
    expect(parseLimitAmount('90,071,992,547,409.93')).toBe(9_007_199_254_740_993n);
  });

  it('refuses every other shape of amount, never reading it as a different number', () => {
    for (const text of ['', '-1', '-0', '1.234', 'abc', '1,50', '1 50', '1,2500', '12,50.00', '1.', '.5', '$100', '1e3', '92,233,720,368,547,758.08']) expect(parseLimitAmount(text), text).toBeUndefined();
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
  const first = async () => (await data.listCreditLimits(YESHIVA, ADA)).pending[0]!;
  const ils = async () => (await data.listCreditLimits(YESHIVA, ADA)).limits.find((l) => l.currency === 'ILS')!;

  it('is linked from the institution page', async () => {
    const html = renderToStaticMarkup(await InstitutionPage({ params: Promise.resolve({ id: YESHIVA }), searchParams: Promise.resolve({}) }));
    expect(html).toContain(`href="/institutions/${YESHIVA}/credit-limits"`);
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
    expect((await data.listCreditLimits(YESHIVA, ABE)).pending).toEqual([]);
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

  it('answers every refusal of a proposal with its own code, and never the typed values', async () => {
    expect(await propose({ amount: '1,50' })).toEqual(back('problem=amount'));
    for (const [error, code] of [
      [new AdminDataError('INVALID', 'x'), 'INVALID'],
      [new AdminDataError('CONFLICT', 'x', 'kyb'), 'KYB_CLOSED'],
      [new AdminDataError('CONFLICT', 'x', 'rate'), 'RATE_LIMITED'],
      [new AdminDataError('CONFLICT', 'x'), 'PROPOSE_CONFLICT'],
      [new AdminDataError('FORBIDDEN', 'x'), 'FORBIDDEN'],
      [new AdminDataError('NOT_FOUND', 'x'), 'NOT_FOUND'],
      [new CreditLimitOutcomeUnknownError('x'), 'PROPOSE_UNKNOWN'],
    ] as const) {
      session.data = { ...data, proposeCreditLimit: async () => Promise.reject(error) };
      expect(await propose()).toEqual(back(`error=${code}`));
    }
    expect(await render({ problem: 'amount,reason' })).toContain('role="alert"');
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

  it('lets a step-up request through to the wrapper', async () => {
    session.data = { ...data, proposeCreditLimit: async () => Promise.reject(new StepUpRequiredError('confirm')) };
    expect(await propose()).toEqual(back('error=STEP_UP_REQUIRED'));
  });
});
