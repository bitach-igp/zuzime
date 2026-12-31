// TST-WAL-016, TST-ADM-005 (T-2392, REQ-WAL-016, REQ-ADM-005): the page where finance ends a per-diem load that waits for it. What each role
// sees, what the proposer sees, the three outcomes and their fields, what is said before each button, the loads with no form, what the one
// route answers for a refusal (in place, so what was typed stays) and for an outcome that could not be read (no second press). The page and
// the route run against the in-memory data.
import { readFileSync } from 'node:fs';
import { money } from '@zuz/domain';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST } from '../../app/loads/topup-ends/actions/route.ts';
import TopUpEndsPage from '../../app/loads/topup-ends/page.tsx';
import { StepUpRequiredError } from '../data/http.ts';
import { memoryAdminData } from '../data/memory.ts';
import { AdminDataError, TopUpEndOutcomeUnknownError, type AdminActor, type AdminData, type TopUpEndLoad } from '../data/types.ts';
import { doneCode, doneWords, errorWords, refusalCode, seesTopUpEnds, topUpEndModel } from './topup-ends.ts';

const held = vi.hoisted(() => ({ data: undefined as unknown, actor: { subject: 'fin-1', roles: ['finance'] } as { subject: string; roles: readonly string[] } }));
vi.mock('../config.ts', () => ({ getConfig: () => ({ ADMIN_BASE_URL: 'https://admin.example' }) }));
vi.mock('../data/index.ts', () => ({ getAdminData: async () => held.data }));
vi.mock('../ui/actor.ts', async (orig) => ({ ...(await orig<Record<string, unknown>>()), currentActor: async () => held.actor }));

const FIN: AdminActor = { subject: 'fin-1', roles: ['finance'] };
const FIN2: AdminActor = { subject: 'fin-2', roles: ['finance'] };
const READERS: AdminActor[] = ['ops', 'admin'].map((r) => ({ subject: `${r}-1`, roles: [r] }));
const STRANGERS: AdminActor[] = ['support', 'compliance'].map((r) => ({ subject: `${r}-1`, roles: [r] }));
const NOW = new Date();
/** The seeded load that waits for finance, and the one only the bank can end. */
const LOAD = '01932e5a-0000-7000-8000-00000000fd01';
const BANK_LOAD = '01932e5a-0000-7000-8000-00000000fd02';
const KEY = '7f1d0c1a-3b52-4a6e-9a3e-2f6a1f0b9c11';
const HREF = '/loads/topup-ends';
const PROMPT = { 'sec-fetch-site': 'same-origin', 'x-zuz-step-up-prompt': '1' };
const LABELS = { topup_paid: 'Propose top-up at the bank', paid_by_hand: 'Propose paid by hand', payer_repaid: 'Propose payer repaid' } as const;
const paid = { loadId: LOAD, market: 'IL' as const, key: 'form-key-1', outcome: 'topup_paid' as const, reference: 'BANK-REF-771', paidOn: '2026-12-25' };

let data: AdminData;
beforeEach(() => {
  data = memoryAdminData();
  held.data = data;
  held.actor = FIN;
});
afterEach(() => vi.unstubAllEnvs());

const loads = async (): Promise<TopUpEndLoad[]> => (await data.listTopUpEnds({}, FIN)).markets[0]!.items;
const one = async (): Promise<TopUpEndLoad> => (await loads()).find((l) => l.id === LOAD)!;
const shows = (...items: TopUpEndLoad[]) => vi.spyOn(data, 'listTopUpEnds').mockResolvedValue({ markets: [{ market: 'IL', items }] });
const page = async (by: AdminActor, query: Record<string, string> = {}) => {
  held.actor = by;
  return renderToStaticMarkup(await TopUpEndsPage({ searchParams: Promise.resolve(query) }));
};
/** The part of the page about one load. */
const section = (html: string, id: string) => [...html.matchAll(/<section[\s\S]*?<\/section>/g)].map((m) => m[0]).find((s) => s.includes(id))!;
const formOf = (html: string, label: string) => new RegExp(`<form[^>]*aria-label="${label}"[\\s\\S]*?</form>`).exec(html)?.[0];
const inputOf = (form: string, name: string) => [...form.matchAll(/<input[^>]*>/g)].map((m) => m[0]).find((i) => i.includes(`name="${name}"`));
const submit = async (fields: Record<string, string>, headers: Record<string, string> = { 'sec-fetch-site': 'same-origin' }) => {
  const body = new FormData();
  for (const [k, v] of Object.entries(fields)) body.set(k, v);
  return POST(new Request(`https://admin.example${HREF}/actions`, { method: 'POST', body, headers }), {} as never);
};
const location = async (fields: Record<string, string>) => (await submit(fields)).headers.get('location');
const queryOf = (to: string | null): Record<string, string> => Object.fromEntries(new URL(to!, 'https://admin.example').searchParams);
const base = { market: 'IL', loadId: LOAD, key: KEY };
const proposeFields = { ...base, action: 'propose', outcome: 'topup_paid', reference: 'BANK-REF-771', paidOn: '2026-12-25' };

describe('what a load that waits for finance shows', () => {
  it('says what it is and the memo to look for at the bank', async () => {
    const l = await one();
    const html = section(await page(FIN), LOAD);
    for (const said of ['₪370.00', '$100.00', l.attempt!.memo, 'Memo to look for at the bank', 'Attempt 1']) expect(html, said).toContain(said);
    expect(await page(FIN)).toContain('Read the bank before you propose');
  });

  it('says so when no attempt was marked, and shows what the provider and the bank wrote as text', async () => {
    const { attempt: _a, ...none } = await one();
    shows({ ...none, returned: true, returnCode: '<img src=x onerror=alert(1)>' });
    const html = await page(FIN);
    expect(html).toContain('No attempt was marked for this load, so it has no memo.');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).not.toContain('<img');
  });

  it('gives finance the three outcomes, each with its reference and day, what will be recorded and that it sends no money, before the button', async () => {
    const html = section(await page(FIN), LOAD);
    expect(html.match(/<form/g)).toHaveLength(3);
    for (const [outcome, label] of Object.entries(LABELS)) {
      const form = formOf(html, label)!;
      expect(form, label).toContain(`value="${outcome}"`);
      for (const said of ['maxLength="64"', 'required=""']) expect(inputOf(form, 'reference'), label).toContain(said);
      for (const said of ['type="date"', 'required=""']) expect(inputOf(form, 'paidOn'), label).toContain(said);
      expect(form.indexOf('On approval'), label).toBeGreaterThan(0);
      expect(form.indexOf('On approval'), label).toBeLessThan(form.indexOf('<button'));
      expect(form.indexOf('This sends no money'), label).toBeLessThan(form.indexOf('<button'));
      expect(form.indexOf('This sends no money'), label).toBeGreaterThan(0);
    }
    expect(formOf(html, LABELS.topup_paid)).toContain('the load of ₪370.00 is recorded as settled');
    expect(formOf(html, LABELS.paid_by_hand)).toContain('shows no payment with that memo, made or pending');
    expect(formOf(html, LABELS.paid_by_hand)).toContain('the load of ₪370.00 is recorded as settled');
    expect(formOf(html, LABELS.payer_repaid)).toContain('the load of ₪370.00 is recorded as failed');
    expect(html).not.toMatch(/name="(reference|paidOn)"[^>]*value=/);
  });

  it('for a load whose payment came back: no paid by hand, and the repayment’s reference and day may be left empty', async () => {
    shows({ ...(await one()), returned: true, returnCode: 'returned' });
    const html = await page(FIN);
    expect(formOf(html, LABELS.paid_by_hand)).toBeUndefined();
    expect(html).toContain('Paid by hand is not offered: the payment of this load came back.');
    const repaid = formOf(html, LABELS.payer_repaid)!;
    expect(repaid).toContain('name="reference"');
    expect(repaid).toContain('name="paidOn"');
    expect(repaid).not.toContain('required');
    expect(repaid).toContain('may both be left empty');
    expect(formOf(html, LABELS.topup_paid)).toContain('required');
  });

  it('offers the top-up at the bank only for an attempt that was sent and waits for its answer', async () => {
    const l = await one();
    for (const attempt of [undefined, { number: 1, memo: 'm' }, { number: 1, memo: 'm', state: 'failed' as const }, { number: 1, memo: 'm', state: 'created' as const }]) {
      const { attempt: _a, ...rest } = l;
      shows({ ...rest, ...(attempt ? { attempt } : {}) });
      const html = await page(FIN);
      expect(formOf(html, LABELS.topup_paid), attempt?.state).toBeUndefined();
      expect(html).toContain('Top-up at the bank is not offered: no attempt of this load was sent to the bank and waits for its answer.');
      expect(formOf(html, LABELS.payer_repaid)).toBeDefined();
    }
  });

  it('a load only the bank can end says so and has no form, whatever proposal it holds', async () => {
    const html = section(await page(FIN), BANK_LOAD);
    expect(html).toContain('Only the bank can end this load');
    expect(html).not.toContain('<form');
    const l = (await loads()).find((x) => x.id === BANK_LOAD)!;
    shows({ ...l, proposal: { id: KEY, outcome: 'payer_repaid', requestedBy: 'fin-9', expiresAt: '2099-01-01T00:00:00Z' } });
    const held = await page(FIN2);
    expect(held).not.toContain('<form');
    expect(held).not.toContain('approve or reject');
    expect(held).toContain('Nothing is decided on this load here now.');
  });

  it('says that an open top-up case is resolved and a dismissed one stays dismissed', async () => {
    expect(await page(FIN)).toContain('An open top-up case of the load is resolved; a dismissed one stays dismissed.');
  });

  it('a payment by hand proposed before the load’s payment came back can be rejected and not approved', async () => {
    const l = await one();
    shows({ ...l, returned: true, proposal: { id: KEY, outcome: 'paid_by_hand', requestedBy: 'fin-9', expiresAt: '2099-01-01T00:00:00Z' } });
    const html = await page(FIN2);
    expect(formOf(html, 'Approve this proposal')).toBeUndefined();
    expect(formOf(html, 'Reject this proposal')).toBeDefined();
    expect(html).toContain('it cannot be approved');
  });

  it('after an unknown outcome a waiting proposal asks for nothing but a reload', async () => {
    const l = await one();
    shows({ ...l, proposal: { id: KEY, outcome: 'topup_paid', requestedBy: 'fin-9', expiresAt: '2099-01-01T00:00:00Z' } });
    const html = await page(FIN2, { error: 'approve_unknown', load: LOAD });
    expect(html).not.toContain('<form');
    expect(html).not.toContain('then approve or reject');
    expect(html).toContain('Nothing more is offered for this load here: reload first.');
  });

  it('a load that cannot be ended yet says from when it can, and has no form', async () => {
    const l = await one();
    shows({ ...l, endableFrom: '2099-01-02T03:04:00Z' });
    let html = await page(FIN);
    expect(html).toContain('It can be ended from 2099-01-02 03:04');
    expect(html).not.toContain('<form');
    const { endableFrom: _e, ...untimed } = l;
    shows(untimed);
    html = await page(FIN);
    expect(html).toContain('It cannot be ended yet');
    expect(html).not.toContain('<form');
    // From that moment on it can.
    expect(topUpEndModel({ ...l, endableFrom: NOW.toISOString() }, FIN, NOW).offered).toHaveLength(3);
    expect(topUpEndModel({ ...l, endableFrom: new Date(NOW.getTime() + 1).toISOString() }, FIN, NOW).offered).toEqual([]);
  });

  it('is read only for ops and admin, with the open proposal and who made it', async () => {
    for (const by of READERS) expect(await page(by), by.subject).not.toContain('<form');
    await data.proposeTopUpEnd(paid, FIN, NOW);
    for (const by of READERS) {
      const html = await page(by);
      expect(html, by.subject).not.toContain('<form');
      for (const said of ['The bank shows the top-up', 'BANK-REF-771', '2026-12-25', 'Proposed by', 'fin-1']) expect(html, said).toContain(said);
      expect(html).toContain('A second finance member decides this proposal.');
    }
  });

  it('is not shown to other roles, and the menu offers it to its readers alone', async () => {
    for (const by of STRANGERS) {
      const html = await page(by);
      expect(html, by.subject).toContain('Only admins, finance and ops see these loads.');
      expect(html).not.toContain(LOAD);
      expect(html).not.toContain('<form');
      expect(seesTopUpEnds(by.roles)).toBe(false);
    }
    for (const by of [FIN, ...READERS]) expect(seesTopUpEnds(by.roles), by.subject).toBe(true);
    const layout = readFileSync(new URL('../../app/layout.tsx', import.meta.url), 'utf8');
    expect(layout).toContain('seesTopUpEnds(actor.roles)');
    expect(layout).toContain('href={TOPUP_ENDS_HREF}');
  });

  it('gives the proposer no approve button, and another finance member both decisions with what is recorded said first', async () => {
    await data.proposeTopUpEnd(paid, FIN, NOW);
    const own = section(await page(FIN), LOAD);
    expect(own).not.toContain('<form');
    expect(own).toContain('You proposed this. A different finance member decides it.');
    const other = section(await page(FIN2), LOAD);
    expect(other).toContain('aria-label="Approve this proposal"');
    expect(other).toContain('aria-label="Reject this proposal"');
    expect(other).not.toContain('value="propose"');
    for (const said of ['On approval', 'This sends no money']) {
      expect(other.indexOf(said), said).toBeGreaterThan(0);
      expect(other.indexOf(said), said).toBeLessThan(other.indexOf('aria-label="Approve this proposal"'));
    }
    const l = await one();
    expect(topUpEndModel(l, { subject: 'FIN-1', roles: ['finance'] }, NOW).proposal?.canApprove).toBe(false);
    expect(topUpEndModel(l, FIN2, new Date(NOW.getTime() + 30 * 86_400_000)).proposal?.canApprove).toBe(false);
  });

  it('where the API lets one person do both, the proposer may approve and still may not reject', async () => {
    await data.proposeTopUpEnd(paid, FIN, NOW);
    vi.stubEnv('ADMIN_ENVIRONMENT', 'preview');
    const html = section(await page(FIN), LOAD);
    expect(html).toContain('aria-label="Approve this proposal"');
    expect(html).not.toContain('aria-label="Reject this proposal"');
    expect(html).toContain('you can also approve it yourself');
    vi.stubEnv('ADMIN_ENVIRONMENT', 'production');
    expect(section(await page(FIN), LOAD)).not.toContain('<form');
  });

  it('a market that could not be read says so, and is not shown as having no load', async () => {
    vi.spyOn(data, 'listTopUpEnds').mockResolvedValue({ markets: [{ market: 'IL', items: [], unread: true }] });
    const html = await page(FIN);
    expect(html).toContain('The per-diem loads of IL could not be read. Reload before doing anything else.');
    expect(html).not.toContain('No per-diem load waits');
    expect(html).not.toContain('<form');
    vi.spyOn(data, 'listTopUpEnds').mockResolvedValue({ markets: [{ market: 'IL', items: [] }] });
    expect(await page(FIN)).toContain('No per-diem load waits for finance in IL.');
    vi.spyOn(data, 'listTopUpEnds').mockRejectedValue(new AdminDataError('UNAVAILABLE', 'x'));
    expect(await page(FIN)).toContain('The per-diem loads could not be read. Reload before doing anything else.');
  });

  it('links to the further loads of a market', async () => {
    const spy = vi.spyOn(data, 'listTopUpEnds').mockResolvedValue({ markets: [{ market: 'US', items: [await one()], nextCursor: 'abc' }] });
    expect(await page(FIN, { market: 'US', cursor: 'xyz' })).toContain(`href="${HREF}?market=US&amp;cursor=abc"`);
    expect(spy.mock.calls.at(-1)![0]).toEqual({ market: 'US', cursor: 'xyz' });
  });
});

describe('the route', () => {
  it('proposes each outcome, and a different finance member approves: the load leaves the list', async () => {
    for (const [outcome, done] of [['topup_paid', 'approved_settled'], ['paid_by_hand', 'approved_settled'], ['payer_repaid', 'approved_failed']] as const) {
      data = memoryAdminData();
      held.data = data;
      held.actor = FIN;
      const spy = vi.spyOn(data, 'proposeTopUpEnd');
      expect(await location({ ...proposeFields, outcome })).toBe(`${HREF}?done=proposed`);
      expect(spy.mock.calls[0]![0]).toEqual({ ...paid, key: KEY, outcome });
      const { id } = (await one()).proposal!;
      held.actor = FIN2;
      expect(await location({ ...base, action: 'approve', proposalId: id }), outcome).toBe(`${HREF}?done=${done}`);
      expect((await loads()).map((l) => l.id)).toEqual([BANK_LOAD]);
    }
  });

  it('sends a repayment with no reference and no day only when both are empty', async () => {
    const spy = vi.spyOn(data, 'proposeTopUpEnd');
    await location({ ...proposeFields, outcome: 'payer_repaid', reference: '  ', paidOn: '' });
    expect(spy.mock.calls.at(-1)![0]).toEqual({ loadId: LOAD, market: 'IL', key: KEY, outcome: 'payer_repaid' });
    await location({ ...proposeFields, outcome: 'payer_repaid', paidOn: '' });
    expect(spy.mock.calls.at(-1)![0]).toEqual({ loadId: LOAD, market: 'IL', key: KEY, outcome: 'payer_repaid', reference: 'BANK-REF-771' });
  });

  it('rejects with a reason, and the load waits for a new proposal', async () => {
    await location(proposeFields);
    held.actor = FIN2;
    const first = (await one()).proposal!.id;
    expect(await location({ ...base, action: 'reject', proposalId: first, reason: 'Not on the bank list' })).toBe(`${HREF}?done=rejected`);
    expect((await one()).proposal).toBeUndefined();
  });

  it('takes a post of this console’s own page only, and a whole form', async () => {
    const spy = vi.spyOn(data, 'proposeTopUpEnd');
    expect((await submit(proposeFields, {})).status).toBe(403);
    expect((await submit(proposeFields, { 'sec-fetch-site': 'cross-site' })).status).toBe(403);
    for (const bad of [{ market: 'GB' }, { key: 'short' }, { loadId: '../team' }, { outcome: 'maybe' }, { action: 'pay' }, { action: 'approve', proposalId: 'x' }]) {
      expect(await location({ ...proposeFields, ...bad }), JSON.stringify(bad)).toBe(`${HREF}?error=FORM`);
    }
    expect(spy).not.toHaveBeenCalled();
  });

  it('answers a refusal in place to the page’s prompt, so what was typed stays in the form', async () => {
    vi.spyOn(data, 'proposeTopUpEnd').mockRejectedValue(new AdminDataError('INVALID', 'x', 'reference_account'));
    const res = await submit(proposeFields, PROMPT);
    expect([res.status, res.headers.get('location')]).toEqual([422, null]);
    expect(await res.json()).toMatchObject({ detail: errorWords('reference_account') });
    expect(await location(proposeFields)).toBe(`${HREF}?error=reference_account`);
    expect(await page(FIN, { error: 'reference_account' })).toContain('reads as an account or card number');
  });

  it('puts each refusal in words of its own', async () => {
    const conflict = (field: string) => new AdminDataError('CONFLICT', 'x', field);
    const invalid = (field: string) => new AdminDataError('INVALID', 'x', field);
    const refusals: [AdminDataError, number, RegExp][] = [
      [new AdminDataError('FORBIDDEN', 'x', 'own'), 403, /A different finance member decides this proposal/],
      [new AdminDataError('FORBIDDEN', 'x', 'session'), 403, /sign in/i],
      [new AdminDataError('FORBIDDEN', 'x'), 403, /Only Zuz finance ends a per-diem load/],
      [new AdminDataError('SAME_APPROVER', 'x'), 409, /You already decided/],
      [new AdminDataError('NOT_FOUND', 'x'), 404, /is not there/],
      [conflict('proposal_open'), 409, /already open/],
      [conflict('key_used'), 409, /already proposed something else/],
      [conflict('not_per_diem'), 409, /not on the per-diem rail/],
      [conflict('not_pending'), 409, /no longer waiting for its top-up/],
      [conflict('bank_call_may_start'), 409, /dismiss its case first/i],
      [conflict('too_soon'), 409, /may still be under way/],
      [conflict('key_conflict'), 409, /names another transfer/],
      [conflict('attempt_ended'), 409, /has its outcome/],
      [conflict('bank_answered'), 409, /The bank answered this top-up/],
      [conflict('no_submitted_attempt'), 409, /No attempt of this load was sent/],
      [conflict('payment_returned'), 409, /came back/],
      [conflict('changed'), 409, /changed since you read it/],
      [conflict('decided'), 409, /already decided or its time is over/],
      [conflict('rate'), 429, /Too many requests/],
      [invalid('reference_account'), 422, /reference reads as an account or card number/],
      [invalid('reference_shape'), 422, /1 to 64 letters/],
      [invalid('paid_on_range'), 422, /from the day of the load to today/],
      [invalid('paid_on_format'), 422, /Enter the day/],
      [invalid('repayment'), 422, /how and when the payer was repaid/],
      [invalid('reason_account'), 422, /reason reads as holding an account or card number/],
      [invalid('reason_length'), 422, /at most 500 characters/],
      [new AdminDataError('INVALID', 'x'), 422, /refused what was typed/],
      [new AdminDataError('CONFLICT', 'x'), 409, /The API refused this/],
    ];
    const seen = new Set<string>();
    const spy = vi.spyOn(data, 'approveTopUpEnd');
    for (const [e, status, words] of refusals) {
      const said = errorWords(refusalCode('approve', e))!;
      expect(said, e.field ?? e.code).toMatch(words);
      seen.add(said);
      spy.mockRejectedValueOnce(e);
      const res = await submit({ ...base, action: 'approve', proposalId: KEY }, PROMPT);
      expect([res.status, ((await res.json()) as { detail: string }).detail], e.field ?? e.code).toEqual([status, said]);
    }
    expect(seen.size).toBe(refusals.length);
  });

  it('an outcome that could not be read says so and offers no second press for that load', async () => {
    const unknown = async (action: 'propose' | 'approve' | 'reject', fields: Record<string, string>, by: AdminActor, words: string) => {
      held.actor = by;
      vi.spyOn(data, `${action}TopUpEnd`).mockRejectedValueOnce(new TopUpEndOutcomeUnknownError('no answer'));
      const res = await submit({ ...base, ...fields, action }, PROMPT);
      expect(res.status, action).toBe(303);
      const to = res.headers.get('location');
      expect(queryOf(to)).toEqual({ error: `${action}_unknown`, load: LOAD });
      const html = await page(by, queryOf(to));
      expect(html).toContain(words);
      expect(html).toContain(`href="${HREF}">Reload the per-diem loads</a>`);
      expect(html, action).not.toContain('<form');
    };
    await unknown('propose', { outcome: 'payer_repaid' }, FIN, 'we do not know whether the proposal was recorded');
    await data.proposeTopUpEnd(paid, FIN, NOW);
    const { id } = (await one()).proposal!;
    await unknown('approve', { proposalId: id }, FIN2, 'we do not know whether the approval was recorded or the load ended');
    await unknown('reject', { proposalId: id, reason: 'r' }, FIN2, 'we do not know whether the proposal was rejected');
    expect(await page(FIN2)).toContain('aria-label="Approve this proposal"');
    expect(await page(FIN2, { error: 'approve_unknown' })).not.toContain('<form');
    expect(await page(FIN2, { error: 'approve_unknown', load: KEY })).toContain('aria-label="Approve this proposal"');
  });

  it('a step-up the API asks for is answered to the prompt, not reported as a refusal', async () => {
    vi.spyOn(data, 'proposeTopUpEnd').mockRejectedValue(new StepUpRequiredError('again'));
    expect(await location(proposeFields)).toBe(`${HREF}?error=STEP_UP_REQUIRED`);
    expect((await submit(proposeFields, PROMPT)).status).toBe(401);
  });

  it('what was done is said by what the API answered', () => {
    const row = { id: 'p', outcome: 'topup_paid' as const, loadState: 'pending' as const, status: 'awaiting_second_approval' as const };
    expect(doneCode('propose', row)).toBe('proposed');
    expect(doneCode('propose', { ...row, status: 'rejected' })).toBe('proposed_before');
    expect(doneCode('approve', row)).toBe('approval_kept');
    expect(doneCode('approve', { ...row, status: 'approved' })).toBe('approved');
    expect(doneCode('approve', { ...row, status: 'approved', loadState: 'failed' })).toBe('approved_failed');
    expect(doneCode('reject', row)).toBe('rejected');
    expect(doneWords('approval_kept')).toContain('still waits');
    expect(doneWords('nothing')).toBeUndefined();
    const bare: TopUpEndLoad = { id: LOAD, market: 'IL', amount: money(5n, 'ILS'), createdAt: NOW.toISOString(), returned: false, onlyBankCanEnd: false };
    expect(topUpEndModel(bare, FIN, NOW).facts.map((f) => f.label)).not.toContain('Top-up to the per-diem');
  });
});
