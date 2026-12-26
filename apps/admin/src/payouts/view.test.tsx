// TST-PO-002, TST-ADM-002, TST-ADM-005 (T-2165, REQ-PO-002, REQ-ADM-002, REQ-ADM-005): the page where finance ends a held payout. What each
// role sees, what the proposer sees, what is said before each button, what the one route answers for a refusal (in place, so what was typed
// stays) and for an outcome that could not be read (no second press). The page and the route run against the in-memory data.
import { readFileSync } from 'node:fs';
import { money } from '@zuz/domain';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { POST } from '../../app/payouts/held/actions/route.ts';
import HeldPage from '../../app/payouts/held/page.tsx';
import { StepUpRequiredError } from '../data/http.ts';
import { memoryAdminData } from '../data/memory.ts';
import { AdminDataError, PayoutEndOutcomeUnknownError, type AdminActor, type AdminData, type HeldPayout } from '../data/types.ts';
import { doneCode, doneWords, errorWords, heldModel, refusalCode, seesHeldPayouts } from './view.ts';

const held = vi.hoisted(() => ({ data: undefined as unknown, actor: { subject: 'fin-1', roles: ['finance'] } as { subject: string; roles: readonly string[] } }));
vi.mock('../config.ts', () => ({ getConfig: () => ({ ADMIN_BASE_URL: 'https://admin.example' }) }));
vi.mock('../data/index.ts', () => ({ getAdminData: async () => held.data }));
vi.mock('../ui/actor.ts', async (orig) => ({ ...(await orig<Record<string, unknown>>()), currentActor: async () => held.actor }));

const FIN: AdminActor = { subject: 'fin-1', roles: ['finance'] };
const FIN2: AdminActor = { subject: 'fin-2', roles: ['finance'] };
const READERS: AdminActor[] = ['ops', 'admin'].map((r) => ({ subject: `${r}-1`, roles: [r] }));
const STRANGERS: AdminActor[] = ['support', 'compliance'].map((r) => ({ subject: `${r}-1`, roles: [r] }));
const NOW = new Date();
const PAYOUT = '01932e5a-0000-7000-8000-00000000fa01';
const KEY = '7f1d0c1a-3b52-4a6e-9a3e-2f6a1f0b9c11';
const HREF = '/payouts/held';
const PROMPT = { 'sec-fetch-site': 'same-origin', 'x-zuz-step-up-prompt': '1' };
const paid = { payoutId: PAYOUT, market: 'IL' as const, key: 'form-key-1', outcome: 'paid' as const, reference: 'BANK-REF-771', paidOn: '2026-12-25' };
const NOT_ENOUGH = '“No such payout”, “pending” or no answer is not enough';

let data: AdminData;
beforeEach(() => {
  data = memoryAdminData();
  held.data = data;
  held.actor = FIN;
});
const one = async (): Promise<HeldPayout> => (await data.listHeldPayouts({}, FIN)).markets[0]!.items[0]!;
const page = async (by: AdminActor, query: Record<string, string> = {}) => {
  held.actor = by;
  return renderToStaticMarkup(await HeldPage({ searchParams: Promise.resolve(query) }));
};
const submit = async (fields: Record<string, string>, headers: Record<string, string> = { 'sec-fetch-site': 'same-origin' }) => {
  const body = new FormData();
  for (const [k, v] of Object.entries(fields)) body.set(k, v);
  return POST(new Request('https://admin.example/payouts/held/actions', { method: 'POST', body, headers }), {} as never);
};
const location = async (fields: Record<string, string>) => (await submit(fields)).headers.get('location');
const queryOf = (to: string | null): Record<string, string> => Object.fromEntries(new URL(to!, 'https://admin.example').searchParams);
const base = { market: 'IL', payoutId: PAYOUT, key: KEY };
const proposeFields = { ...base, action: 'propose', outcome: 'paid', reference: 'BANK-REF-771', paidOn: '2026-12-25' };

describe('what a held payout shows each role', () => {
  it('says what it is and what to ask the bank by: the reference when one is recorded, the key always', async () => {
    const p = await one();
    const facts = (x: HeldPayout) => Object.fromEntries(heldModel(x, FIN, NOW).facts.map((f) => [f.label, f.value]));
    expect(facts(p)).toMatchObject({ Amount: '₪1,200.00', Payer: 'Member', 'Account ends in': '4321', 'Status now': 'Under way at the bank', 'Ask the bank in its case by the key': p.payoutKey, 'Bank reference': 'None recorded', Payout: PAYOUT, Market: 'IL' });
    expect(facts({ ...p, bankReference: 'BNK-9', payerKind: 'institution' })).toMatchObject({ 'Bank reference': 'BNK-9', Payer: 'Institution' });
    const html = await page(FIN);
    expect(html).toContain('Ask the bank named in the payout’s case by the payout’s key or its reference');
    expect(html).toContain('for other_provider, ask the provider the case names');
    expect(html).toContain(p.payoutKey);
    expect(html).toContain('RUN-01');
  });

  it('shows a payout key that holds markup as text', async () => {
    vi.spyOn(data, 'listHeldPayouts').mockResolvedValue({ markets: [{ market: 'IL', items: [{ ...(await one()), payoutKey: '<img src=x onerror=alert(1)>' }] }] });
    const html = await page(FIN);
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).not.toContain('<img');
  });

  it('gives finance both choices, each with what will be posted before its button, and nothing filled in', async () => {
    const html = await page(FIN);
    expect(html.match(/<form/g)).toHaveLength(2);
    for (const label of ['Propose paid', 'Propose not paid']) {
      const form = new RegExp(`<form[^>]*aria-label="${label}"[\\s\\S]*?</form>`).exec(html)![0];
      expect(form, label).toContain('Proposing posts nothing');
      expect(form.indexOf('On approval'), label).toBeGreaterThan(0);
      expect(form.indexOf('On approval'), label).toBeLessThan(form.indexOf('<button'));
    }
    expect(html).toContain('the payout journal of ₪1,200.00 is posted if it is not there yet, and the payout is marked paid');
    expect(html).toContain('₪1,200.00 goes back to the account it came from');
    expect(html).not.toMatch(/name="(reference|paidOn)"[^>]*value=/);
  });

  it('allows not paid on the bank’s written statement alone, and says so before the button', async () => {
    const html = await page(FIN);
    const form = /<form[^>]*aria-label="Propose not paid"[\s\S]*?<\/form>/.exec(html)![0];
    expect(form).toContain('only when the bank states in writing that it has not paid and will not pay this payout, naming its key or reference and its amount');
    expect(form).toContain(NOT_ENOUGH);
    expect(form).toContain('the case stays open');
    expect(form.indexOf(NOT_ENOUGH)).toBeLessThan(form.indexOf('<button'));
  });

  it('is read only for ops and admin, with the open proposal, its maker and its choice', async () => {
    for (const by of READERS) expect(await page(by), by.subject).not.toContain('<form');
    await data.proposePayoutEnd(paid, FIN, NOW);
    for (const by of READERS) {
      const html = await page(by);
      expect(html, by.subject).not.toContain('<form');
      for (const said of ['Paid at the bank', 'BANK-REF-771', '2026-12-25', 'fin-1', 'Under way at the bank']) expect(html, said).toContain(said);
      expect(html).toContain('A second finance member decides this proposal.');
    }
  });

  it('is not shown to other roles, and the menu offers it to its readers alone', async () => {
    for (const by of STRANGERS) {
      const html = await page(by);
      expect(html, by.subject).toContain('Only admins, finance and ops see held payouts.');
      expect(html).not.toContain(PAYOUT);
      expect(html).not.toContain('<form');
      expect(seesHeldPayouts(by.roles)).toBe(false);
    }
    for (const by of [FIN, ...READERS]) expect(seesHeldPayouts(by.roles), by.subject).toBe(true);
    const layout = readFileSync(new URL('../../app/layout.tsx', import.meta.url), 'utf8');
    expect(layout).toContain('seesHeldPayouts(actor.roles)');
    expect(layout).toContain('href={HELD_HREF}');
  });

  it('gives the proposer no approve button and another finance member both decisions, with the posting said first', async () => {
    await data.proposePayoutEnd(paid, FIN, NOW);
    const own = await page(FIN);
    expect(own).not.toContain('<form');
    expect(own).toContain('You proposed this. A different finance member decides it.');
    const other = await page(FIN2);
    expect(other).toContain('aria-label="Approve this proposal"');
    expect(other).toContain('aria-label="Reject this proposal"');
    expect(other).not.toContain('value="propose"');
    expect(other.indexOf('On approval')).toBeGreaterThan(0);
    expect(other.indexOf('On approval')).toBeLessThan(other.indexOf('aria-label="Approve this proposal"'));
    // The id of the proposer is compared whatever its letter case; a proposal past its time is not decided.
    const p = await one();
    expect(heldModel(p, { subject: 'FIN-1', roles: ['finance'] }, NOW).proposal?.canApprove).toBe(false);
    expect(heldModel(p, FIN2, new Date(NOW.getTime() + 30 * 86_400_000)).proposal?.canApprove).toBe(false);
  });

  it('says to the approver of a not paid proposal what it takes', async () => {
    await data.proposePayoutEnd({ payoutId: PAYOUT, market: 'IL', key: 'form-key-1', outcome: 'not_paid' }, FIN, NOW);
    const html = await page(FIN2);
    expect(html).toContain('₪1,200.00 goes back to the account it came from');
    expect(html).toContain(NOT_ENOUGH);
    expect(html.indexOf(NOT_ENOUGH)).toBeLessThan(html.indexOf('aria-label="Approve this proposal"'));
  });

  it('a market that could not be read says so, and is not shown as having no held payout', async () => {
    vi.spyOn(data, 'listHeldPayouts').mockResolvedValue({ markets: [{ market: 'IL', items: [], unread: true }] });
    const html = await page(FIN);
    expect(html).toContain('The held payouts of IL could not be read. Reload before doing anything else.');
    expect(html).not.toContain('No held payouts');
    expect(html).not.toContain('<form');
    vi.spyOn(data, 'listHeldPayouts').mockResolvedValue({ markets: [{ market: 'IL', items: [] }] });
    expect(await page(FIN)).toContain('No held payouts in IL.');
  });

  it('links to the older payouts of a market', async () => {
    const spy = vi.spyOn(data, 'listHeldPayouts').mockResolvedValue({ markets: [{ market: 'US', items: [await one()], nextCursor: 'abc' }] });
    expect(await page(FIN, { market: 'US', cursor: 'xyz' })).toContain(`href="${HREF}?market=US&amp;cursor=abc"`);
    expect(spy.mock.calls.at(-1)![0]).toEqual({ market: 'US', cursor: 'xyz' });
  });
});

describe('the route', () => {
  it('proposes paid, and a different finance member approves: the payout leaves the list', async () => {
    expect(await location(proposeFields)).toBe(`${HREF}?done=proposed`);
    const { id } = (await one()).proposal!;
    held.actor = FIN2;
    expect(await location({ ...base, action: 'approve', proposalId: id })).toBe(`${HREF}?done=approved_settled`);
    expect((await data.listHeldPayouts({}, FIN)).markets[0]!.items).toEqual([]);
  });

  it('rejects with a reason, then proposes not paid and approves it', async () => {
    await location(proposeFields);
    held.actor = FIN2;
    const first = (await one()).proposal!.id;
    expect(await location({ ...base, action: 'reject', proposalId: first, reason: 'Not on the bank list' })).toBe(`${HREF}?done=rejected`);
    held.actor = FIN;
    expect(await location({ ...base, key: 'form-key-2', action: 'propose', outcome: 'not_paid' })).toBe(`${HREF}?done=proposed`);
    held.actor = FIN2;
    expect(await location({ ...base, action: 'approve', proposalId: (await one()).proposal!.id })).toBe(`${HREF}?done=approved_failed`);
  });

  it('takes a post of this console’s own page only, and a whole form', async () => {
    const spy = vi.spyOn(data, 'proposePayoutEnd');
    expect((await submit(proposeFields, {})).status).toBe(403);
    expect((await submit(proposeFields, { 'sec-fetch-site': 'cross-site' })).status).toBe(403);
    for (const bad of [{ market: 'GB' }, { key: 'short' }, { payoutId: '../team' }, { outcome: 'maybe' }, { action: 'pay' }, { action: 'approve', proposalId: 'x' }]) {
      expect(await location({ ...proposeFields, ...bad }), JSON.stringify(bad)).toBe(`${HREF}?error=FORM`);
    }
    expect(spy).not.toHaveBeenCalled();
  });

  it('answers a refusal in place to the page’s prompt, so what was typed stays in the form', async () => {
    vi.spyOn(data, 'proposePayoutEnd').mockRejectedValue(new AdminDataError('INVALID', 'x', 'reference_account'));
    const res = await submit(proposeFields, PROMPT);
    expect([res.status, res.headers.get('location')]).toEqual([422, null]);
    expect(await res.json()).toMatchObject({ detail: errorWords('reference_account') });
    // A plain post carries the code to the page, and nothing that was typed.
    expect(await location(proposeFields)).toBe(`${HREF}?error=reference_account`);
    expect(await page(FIN, { error: 'reference_account' })).toContain('reads as an account or card number');
    const incomplete = await submit({ ...proposeFields, key: 'short' }, PROMPT);
    expect([incomplete.status, ((await incomplete.json()) as { detail: string }).detail]).toEqual([422, errorWords('FORM')]);
  });

  it('puts each refusal in words of its own, none of which leads to not paid', async () => {
    const refusals: [AdminDataError, number, RegExp][] = [
      [new AdminDataError('FORBIDDEN', 'x', 'own'), 403, /A different finance member decides this proposal/],
      [new AdminDataError('FORBIDDEN', 'x', 'session'), 403, /sign in/i],
      [new AdminDataError('FORBIDDEN', 'x'), 403, /Only Zuz finance ends a held payout/],
      [new AdminDataError('SAME_APPROVER', 'x'), 409, /You already decided/],
      [new AdminDataError('NOT_FOUND', 'x'), 404, /is not there/],
      [new AdminDataError('CONFLICT', 'x', 'open'), 409, /already open/],
      [new AdminDataError('CONFLICT', 'x', 'key_used'), 409, /already proposed something else/],
      [new AdminDataError('CONFLICT', 'x', 'not_waiting'), 409, /no longer waiting for its outcome/],
      [new AdminDataError('CONFLICT', 'x', 'not_held'), 409, /not held as unconfirmed/],
      [new AdminDataError('CONFLICT', 'x', 'going_back'), 409, /going back already/],
      [new AdminDataError('CONFLICT', 'x', 'closed'), 409, /account that paid is closed/],
      [new AdminDataError('CONFLICT', 'x', 'not_returnable'), 409, /has ended or cannot be returned/],
      [new AdminDataError('CONFLICT', 'x', 'decided'), 409, /already decided or its time is over/],
      [new AdminDataError('CONFLICT', 'x', 'rate'), 429, /Too many requests/],
      [new AdminDataError('INVALID', 'x', 'reference_account'), 422, /reference reads as an account or card number/],
      [new AdminDataError('INVALID', 'x', 'reference_shape'), 422, /1 to 64 letters/],
      [new AdminDataError('INVALID', 'x', 'paid_on_range'), 422, /from the day of the payout to today/],
      [new AdminDataError('INVALID', 'x', 'paid_on_format'), 422, /Enter the day it was paid/],
      [new AdminDataError('INVALID', 'x', 'reason_account'), 422, /reason reads as holding an account or card number/],
      [new AdminDataError('INVALID', 'x', 'reason_length'), 422, /at most 500 characters/],
      [new AdminDataError('INVALID', 'x'), 422, /refused what was typed/],
      [new AdminDataError('CONFLICT', 'x'), 409, /The API refused this/],
    ];
    const seen = new Set<string>();
    const spy = vi.spyOn(data, 'approvePayoutEnd');
    for (const [e, status, words] of refusals) {
      const said = errorWords(refusalCode('approve', e))!;
      expect(said, e.field ?? e.code).toMatch(words);
      expect(said).not.toMatch(/propose not paid/i);
      seen.add(said);
      spy.mockRejectedValueOnce(e);
      const res = await submit({ ...base, action: 'approve', proposalId: KEY }, PROMPT);
      expect([res.status, ((await res.json()) as { detail: string }).detail], e.field ?? e.code).toEqual([status, said]);
    }
    expect(seen.size).toBe(refusals.length);
  });

  it('an outcome that could not be read says so and offers no second press for that payout', async () => {
    const unknown = async (action: 'propose' | 'approve' | 'reject', fields: Record<string, string>, by: AdminActor, words: string) => {
      held.actor = by;
      vi.spyOn(data, `${action}PayoutEnd`).mockRejectedValueOnce(new PayoutEndOutcomeUnknownError('no answer'));
      // A redirect, to the prompt too: it leaves the form that was pressed.
      const res = await submit({ ...base, ...fields, action }, PROMPT);
      expect(res.status, action).toBe(303);
      const to = res.headers.get('location');
      expect(queryOf(to)).toEqual({ error: `${action}_unknown`, payout: PAYOUT });
      const html = await page(by, queryOf(to));
      expect(html).toContain(words);
      expect(html).toContain(`href="${HREF}">Reload the held payouts</a>`);
      expect(html, action).not.toContain('<form');
    };
    // A proposal with no answer and none shown: neither choice is offered again.
    await unknown('propose', { outcome: 'not_paid' }, FIN, 'we do not know whether the proposal was recorded');
    await data.proposePayoutEnd(paid, FIN, NOW);
    const { id } = (await one()).proposal!;
    await unknown('approve', { proposalId: id }, FIN2, 'we do not know whether the approval was recorded or the payout ended');
    await unknown('reject', { proposalId: id, reason: 'r' }, FIN2, 'we do not know whether the proposal was rejected');
    // A reload reads what the API holds and offers its forms again.
    expect(await page(FIN2)).toContain('aria-label="Approve this proposal"');
    // With no payout named, none is offered a form; another payout keeps its own.
    expect(await page(FIN2, { error: 'approve_unknown' })).not.toContain('<form');
    expect(await page(FIN2, { error: 'approve_unknown', payout: KEY })).toContain('aria-label="Approve this proposal"');
  });

  it('does not let an approval with no answer be read as ended from the first page alone', () => {
    expect(errorWords('approve_unknown')).toContain('only each market’s first page: check “More held payouts” too before reading it as ended');
  });

  it('a step-up the API asks for is answered to the prompt, not reported as a refusal', async () => {
    vi.spyOn(data, 'proposePayoutEnd').mockRejectedValue(new StepUpRequiredError('again'));
    expect(await location(proposeFields)).toBe(`${HREF}?error=STEP_UP_REQUIRED`);
    expect((await submit(proposeFields, PROMPT)).status).toBe(401);
  });

  it('what was done is said by what the API answered', () => {
    const row = { id: 'p', outcome: 'paid' as const, payoutState: 'processing' as const, status: 'awaiting_second_approval' as const };
    expect(doneCode('propose', row)).toBe('proposed');
    expect(doneCode('propose', { ...row, status: 'rejected' })).toBe('proposed_before');
    expect(doneCode('approve', row)).toBe('approval_kept');
    expect(doneCode('approve', { ...row, status: 'approved' })).toBe('approved');
    expect(doneCode('approve', { ...row, status: 'approved', payoutState: 'failed' })).toBe('approved_failed');
    expect(doneCode('reject', row)).toBe('rejected');
    expect(doneWords('approval_kept')).toContain('still waits');
    expect(doneWords('nothing')).toBeUndefined();
    expect(heldModel({ id: PAYOUT, market: 'IL', payerKind: 'member', amount: money(5n, 'ILS'), state: 'submitted', createdAt: NOW.toISOString(), heldAt: NOW.toISOString(), payoutKey: 'k' }, FIN, NOW).facts.map((f) => f.label)).not.toContain('Account ends in');
  });
});
