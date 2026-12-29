// TST-WAL-005, TST-ADM-005 (T-2135, REQ-WAL-005, REQ-ADM-005): the page of a closure refund paid by hand. What each role sees in each
// state, what its one route sends, and what it says for a refusal or a lost answer. The page and the route run against the in-memory data.
import { money } from '@zuz/domain';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { POST } from '../../app/closure-refunds/[refundId]/actions/route.ts';
import RefundPage from '../../app/closure-refunds/[refundId]/page.tsx';
import OpsCasePage from '../../app/ops/[caseId]/page.tsx';
import { StepUpRequiredError } from '../data/http.ts';
import { memoryAdminData } from '../data/memory.ts';
import { AdminDataError, ClosureRefundOutcomeUnknownError, type AdminActor, type AdminData, type ClosureRefundDetail } from '../data/types.ts';
import { doneCode, doneWords, errorWords, refundModel, refusalCode, resendOf } from './view.ts';

const held = vi.hoisted(() => ({ data: undefined as unknown, actor: { subject: 'fin-1', roles: ['finance'] } as { subject: string; roles: readonly string[] } }));
vi.mock('../config.ts', () => ({ getConfig: () => ({ ADMIN_BASE_URL: 'https://admin.example' }) }));
vi.mock('../data/index.ts', () => ({ getAdminData: async () => held.data }));
vi.mock('../ui/actor.ts', async () => ({ currentActor: async () => held.actor, problem: (status: number, code: string) => Response.json({ code }, { status }) }));

const FIN: AdminActor = { subject: 'fin-1', roles: ['finance'] };
const FIN2: AdminActor = { subject: 'fin-2', roles: ['finance'] };
const OTHERS: AdminActor[] = ['support', 'ops', 'compliance', 'admin'].map((r) => ({ subject: `${r}-1`, roles: [r] }));
// The page reads the clock, so a proposal made here is dated from it.
const NOW = new Date();
const REFUND = '01932e5a-0000-7000-8000-00000000cf01';
const CASE = '01932e5a-0000-7000-8000-0000000c5005';
const KEY = '7f1d0c1a-3b52-4a6e-9a3e-2f6a1f0b9c11';
const HREF = `/closure-refunds/${REFUND}`;
const paid = { refundId: REFUND, market: 'IL' as const, key: 'form-key-1', outcome: 'paid' as const, reference: 'BANK-REF-771', paidOn: '2026-12-25' };

let data: AdminData;
beforeEach(() => {
  data = memoryAdminData();
  held.data = data;
  held.actor = FIN;
});
const refund = async (): Promise<ClosureRefundDetail> => (await data.getClosureRefund(REFUND, FIN))!;
const page = async (by: AdminActor, query: Record<string, string> = {}) => {
  held.actor = by;
  return renderToStaticMarkup(await RefundPage({ params: Promise.resolve({ refundId: REFUND }), searchParams: Promise.resolve(query) }));
};
const queryOf = (location: string | null): Record<string, string> => Object.fromEntries(new URL(location!, 'https://admin.example').searchParams);
const submit = async (fields: Record<string, string>, headers: Record<string, string> = { 'sec-fetch-site': 'same-origin' }, id = REFUND) => {
  const body = new FormData();
  for (const [k, v] of Object.entries(fields)) body.set(k, v);
  return POST(new Request('https://admin.example/x', { method: 'POST', body, headers }), { params: Promise.resolve({ refundId: id }) });
};
const location = async (fields: Record<string, string>) => (await submit(fields)).headers.get('location');
const proposeFields = { action: 'propose', market: 'IL', key: KEY, outcome: 'paid', reference: 'BANK-REF-771', paidOn: '2026-12-25' };
const keysIn = (html: string) => [...html.matchAll(/name="key" value="([^"]+)"/g)].map((m) => m[1]!);
const facts = (m: ReturnType<typeof refundModel>) => Object.fromEntries(m.facts.map((f) => [f.label, f.value]));

describe('the model of a closure refund paid by hand', () => {
  it('shows the amount in the purse and the amount to pay, each in its currency', async () => {
    const m = facts(refundModel(await refund(), FIN, NOW));
    expect(m['Set aside in the member’s purse']).toBe('₪365.00');
    expect(m['To pay to the member’s bank']).toBe('$100.00');
    const one = facts(refundModel({ ...(await refund()), amount: money(5n, 'USD'), sourceAmount: money(5n, 'USD') }, FIN, NOW));
    expect([one['Set aside in the member’s purse'], one['To pay to the member’s bank']]).toEqual(['$0.05', '$0.05']);
  });

  it('offers a proposal to finance alone, and only while the refund waits to be paid by hand', async () => {
    const r = await refund();
    expect(refundModel(r, FIN, NOW).canPropose).toBe(true);
    for (const by of OTHERS) {
      const m = refundModel(r, by, NOW);
      expect([m.canPropose, m.settling], by.subject).toEqual([false, 'Finance settles this refund.']);
    }
    for (const [state, words] of [['settled', 'Paid'], ['failed', 'Not paid: ended'], ['submitted', 'Under way at the funding provider']] as const) {
      const m = refundModel({ ...r, state, waitsByHand: false }, FIN, NOW);
      expect([m.canPropose, facts(m)['State']]).toEqual([false, words]);
      expect(m.settling).toBe('This refund does not wait to be paid by hand, so there is nothing to propose.');
    }
  });

  it('shows the proposal to every role; another finance member decides it, and its proposer cannot', async () => {
    await data.proposeClosureRefundResolution(paid, FIN, NOW);
    const r = await refund();
    const own = refundModel(r, FIN, NOW);
    expect([own.canPropose, own.proposal?.canApprove, own.proposal?.canReject]).toEqual([false, false, false]);
    expect(own.proposal?.waiting).toBe('You proposed this. A different finance member decides it.');
    const other = refundModel(r, FIN2, NOW);
    expect([other.canPropose, other.proposal?.canApprove, other.proposal?.canReject]).toEqual([false, true, true]);
    expect(Object.fromEntries(other.proposal!.facts.map((f) => [f.label, f.value]))).toMatchObject({ Outcome: 'Paid at the bank', 'Bank payment reference': 'BANK-REF-771', 'Paid on': '2026-12-25', 'Proposed by': 'fin-1' });
    for (const by of OTHERS) {
      const m = refundModel(r, by, NOW);
      expect([m.proposal?.canApprove, m.proposal?.canReject, m.proposal?.waiting], by.subject).toEqual([false, false, 'A second finance member decides this proposal.']);
    }
    // Past its time it is not decided; on a refund that moved on it is turned down only.
    expect(refundModel(r, FIN2, new Date(NOW.getTime() + 30 * 86_400_000)).proposal?.canReject).toBe(false);
    const moved = refundModel({ ...r, waitsByHand: false }, FIN2, NOW).proposal!;
    expect([moved.canApprove, moved.canReject]).toEqual([false, true]);
  });
});

describe('the page', () => {
  it('gives finance both forms, each with a key and no value filled in, and others no form', async () => {
    const html = await page(FIN);
    expect(html).toContain('₪365.00');
    expect(html).toContain('$100.00');
    expect(html.match(/<form/g)).toHaveLength(2);
    expect(html).toContain('name="reference"');
    expect(html).toContain('name="paidOn"');
    expect(html).not.toMatch(/name="(reference|paidOn)"[^>]*value=/);
    expect(keysIn(html)).toHaveLength(2);
    expect(html).toContain('check the refund at the funding provider');
    expect(html).toContain('RUN-17');
    for (const by of OTHERS) expect(await page(by), by.subject).not.toContain('<form');
  });

  it('after a proposal shows it, with the decisions for another finance member alone', async () => {
    await data.proposeClosureRefundResolution(paid, FIN, NOW);
    expect(await page(FIN)).not.toContain('<form');
    const html = await page(FIN2);
    expect(html).toContain('BANK-REF-771');
    expect(html).toContain('aria-label="Approve this proposal"');
    expect(html).toContain('aria-label="Reject this proposal"');
    expect(html).not.toContain('value="propose"');
  });

  it('a refund that could not be read says so and offers a reload, with no form', async () => {
    vi.spyOn(data, 'getClosureRefund').mockRejectedValue(new AdminDataError('UNAVAILABLE', 'x'));
    const html = await page(FIN);
    expect(html).toContain('This refund could not be read. Reload before doing anything else.');
    expect(html).toContain(`href="${HREF}"`);
    expect(html).not.toContain('<form');
  });

  it('a refund no market holds is not found', async () => {
    vi.spyOn(data, 'getClosureRefund').mockResolvedValue(undefined);
    await expect(page(FIN)).rejects.toThrow(/NEXT_HTTP_ERROR_FALLBACK|NEXT_NOT_FOUND/);
  });
});

describe('the route', () => {
  it('proposes, and a different finance member approves: the refund is paid', async () => {
    expect(await location(proposeFields)).toBe(`${HREF}?done=proposed`);
    const { id } = (await refund()).proposal!;
    held.actor = FIN2;
    expect(await location({ action: 'approve', market: 'IL', key: KEY, proposalId: id })).toBe(`${HREF}?done=approved_settled`);
    expect((await refund()).state).toBe('settled');
  });

  it('rejects with a reason, and proposes not paid: the refund ends without a payment', async () => {
    await location(proposeFields);
    held.actor = FIN2;
    const first = (await refund()).proposal!.id;
    expect(await location({ action: 'reject', market: 'IL', key: KEY, proposalId: first, reason: 'Not on the bank list' })).toBe(`${HREF}?done=rejected`);
    held.actor = FIN;
    expect(await location({ action: 'propose', market: 'IL', key: 'form-key-2', outcome: 'not_paid' })).toBe(`${HREF}?done=proposed`);
    held.actor = FIN2;
    expect(await location({ action: 'approve', market: 'IL', key: KEY, proposalId: (await refund()).proposal!.id })).toBe(`${HREF}?done=approved_failed`);
  });

  it('takes a post of this console’s own page only, for a whole refund id and a whole form', async () => {
    const spy = vi.spyOn(data, 'proposeClosureRefundResolution');
    expect((await submit(proposeFields, {})).status).toBe(403);
    expect((await submit(proposeFields, { 'sec-fetch-site': 'cross-site' })).status).toBe(403);
    expect((await submit(proposeFields, undefined, 'x')).status).toBe(404);
    for (const bad of [{ market: 'GB' }, { key: 'short' }, { outcome: 'maybe' }, { action: 'pay' }, { action: 'approve', proposalId: 'x' }]) {
      expect(await location({ ...proposeFields, ...bad }), JSON.stringify(bad)).toBe(`${HREF}?error=FORM`);
    }
    expect(spy).not.toHaveBeenCalled();
  });

  it('a lost answer says so, offers a reload, and the form it shows again sends the same key', async () => {
    vi.spyOn(data, 'proposeClosureRefundResolution').mockRejectedValueOnce(new ClosureRefundOutcomeUnknownError('no answer'));
    const to = await location(proposeFields);
    expect(queryOf(to)).toEqual({ error: 'propose_unknown', key: KEY });
    expect(to).not.toContain('BANK-REF');
    const html = await page(FIN, queryOf(to));
    expect(html).toContain('we do not know whether the proposal was recorded');
    expect(html).toContain(`href="${HREF}?error=propose_unknown&amp;key=${KEY}"`);
    expect(keysIn(html)).toEqual([KEY, KEY]);
    // Any other answer makes new keys.
    expect(keysIn(await page(FIN, { error: 'CONFLICT', key: KEY }))).not.toContain(KEY);
  });

  it('a lost approval of a paid refund offers to send the same approval again', async () => {
    await data.proposeClosureRefundResolution(paid, FIN, NOW);
    const { id } = (await refund()).proposal!;
    held.actor = FIN2;
    const spy = vi.spyOn(data, 'approveClosureRefundResolution');
    spy.mockImplementationOnce(async (input, by, now) => {
      spy.mockRestore();
      await data.approveClosureRefundResolution(input, by, now);
      throw new ClosureRefundOutcomeUnknownError('no answer');
    });
    const to = await location({ action: 'approve', market: 'IL', key: KEY, proposalId: id });
    expect(queryOf(to)).toEqual({ error: 'approve_unknown', key: KEY, proposalId: id });
    const html = await page(FIN2, queryOf(to));
    expect(html).toContain('aria-label="Send the approval again"');
    expect(html).toContain(`name="proposalId" value="${id}"`);
    expect(keysIn(html)).toEqual([KEY]);
    expect(await location({ action: 'approve', market: 'IL', key: KEY, proposalId: id })).toBe(`${HREF}?done=approved_settled`);
    for (const by of OTHERS) expect(await page(by, queryOf(to))).not.toContain('<form');
  });

  it('the approval is offered again only on a refund that reads paid', async () => {
    const r = await refund();
    const resend = { action: 'approve' as const, key: KEY, proposalId: KEY };
    expect(refundModel({ ...r, state: 'settled', waitsByHand: false }, FIN, NOW, resend).repeatApproval).toBe(KEY);
    for (const state of ['submitted', 'failed'] as const) expect(refundModel({ ...r, state, waitsByHand: false }, FIN, NOW, resend).repeatApproval, state).toBeUndefined();
  });

  it('only a whole key is taken back from the address', () => {
    expect(resendOf({ error: 'propose_unknown', key: '"><script>' })).toBeUndefined();
    expect(resendOf({ error: 'CONFLICT', key: KEY })).toBeUndefined();
    expect(resendOf({ error: 'approve_unknown', key: KEY, proposalId: 'x' })).toEqual({ action: 'approve', key: KEY });
  });

  it('a step-up the API asks for is answered to the page, not reported as a refusal', async () => {
    vi.spyOn(data, 'proposeClosureRefundResolution').mockRejectedValue(new StepUpRequiredError('again'));
    expect(await location(proposeFields)).toBe(`${HREF}?error=STEP_UP_REQUIRED`);
    expect((await submit(proposeFields, { 'sec-fetch-site': 'same-origin', 'x-zuz-step-up-prompt': '1' })).status).toBe(401);
  });

  it('each refusal is put in words of its own', async () => {
    const refusals: [AdminDataError, RegExp][] = [
      [new AdminDataError('FORBIDDEN', 'x', 'own'), /A different finance member decides this proposal/],
      [new AdminDataError('FORBIDDEN', 'x', 'session'), /sign in/i],
      [new AdminDataError('FORBIDDEN', 'x'), /Only Zuz finance settles/],
      [new AdminDataError('SAME_APPROVER', 'x'), /You already decided/],
      [new AdminDataError('NOT_FOUND', 'x'), /is not there/],
      [new AdminDataError('CONFLICT', 'x', 'open'), /already open/],
      [new AdminDataError('CONFLICT', 'x', 'payable'), /may still pay it/],
      [new AdminDataError('CONFLICT', 'x', 'not_waiting'), /does not wait to be paid by hand/],
      [new AdminDataError('CONFLICT', 'x', 'moved'), /has moved on/],
      [new AdminDataError('CONFLICT', 'x', 'key_used'), /already proposed something else/],
      [new AdminDataError('CONFLICT', 'x', 'decided'), /already decided or its time is over/],
      [new AdminDataError('CONFLICT', 'x', 'rate'), /Too many requests/],
      [new AdminDataError('INVALID', 'x', 'reference_account'), /reference reads as an account or card number/],
      [new AdminDataError('INVALID', 'x', 'reference_shape'), /1 to 64 letters/],
      [new AdminDataError('INVALID', 'x', 'paid_on_range'), /from the day of the refund to today/],
      [new AdminDataError('INVALID', 'x', 'paid_on_format'), /Enter the day it was paid/],
      [new AdminDataError('INVALID', 'x', 'reason_account'), /reason reads as holding an account or card number/],
      [new AdminDataError('INVALID', 'x', 'reason_length'), /at most 500 characters/],
      [new AdminDataError('INVALID', 'x'), /refused what was typed/],
      [new AdminDataError('CONFLICT', 'x'), /shows whether anything changed/],
    ];
    const seen = new Set<string>();
    for (const [e, words] of refusals) {
      const said = errorWords(refusalCode('propose', e))!;
      expect(said, e.field ?? e.code).toMatch(words);
      seen.add(said);
    }
    expect(seen.size).toBe(refusals.length);
    // An approval ends the refund and then closes the account: a refusal of an unnamed kind claims nothing about what was written.
    expect(refusalCode('approve', new AdminDataError('INVALID', 'x'))).toBe('CONFLICT');
    for (const action of ['propose', 'approve', 'reject'] as const) {
      expect(refusalCode(action, new ClosureRefundOutcomeUnknownError('x'))).toBe(`${action}_unknown`);
      expect(errorWords(`${action}_unknown`)).toMatch(/No answer came back.*Reload/);
    }
    // The route carries the code to the page.
    vi.spyOn(data, 'proposeClosureRefundResolution').mockRejectedValueOnce(new AdminDataError('CONFLICT', 'x', 'payable'));
    expect(await location(proposeFields)).toBe(`${HREF}?error=payable`);
  });

  it('what was done is said by the state the API answered', () => {
    const row = { id: 'p', outcome: 'paid' as const, refundState: 'submitted' as const, status: 'awaiting_second_approval' as const };
    expect(doneCode('propose', row)).toBe('proposed');
    expect(doneCode('propose', { ...row, status: 'rejected' })).toBe('proposed_before');
    expect(doneCode('approve', row)).toBe('approval_kept');
    expect(doneCode('approve', { ...row, status: 'approved' })).toBe('approved');
    expect(doneWords('approval_kept')).toContain('still waits');
    expect(doneWords('nothing')).toBeUndefined();
  });
});

describe('the ops case of a refund to pay by hand', () => {
  it('links to the refund’s page, for every role', async () => {
    for (const by of [FIN, ...OTHERS]) {
      held.actor = by;
      const html = renderToStaticMarkup(await OpsCasePage({ params: Promise.resolve({ caseId: CASE }), searchParams: Promise.resolve({}) }));
      expect(html, by.subject).toContain(`href="${HREF}"`);
    }
  });
});
