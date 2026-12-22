// T-0615 the console's institutions area (screen rows of TST-INS-007, TST-ADM-004): an amount typed in major
// units leaves as minor units (bigint, past 2^53); Masav is shekels and ACH dollars; the recorder gets no
// Approve; support records nothing; a 409 reads as words.
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { money } from '@zuz/domain';
import { memoryAdminData } from '../data/memory.ts';
import type { Deposit } from '../data/types.ts';
import type * as Types from '../data/types.ts';
import type { AdminData } from '../data/types.ts';
import { STEP_UP_PROMPT_HEADER } from '../ui/step-up-copy.ts';
import { canCreateInstitution, canDecide, errorWords, isFinance, newInstitutionProblemWords, parseDepositForm, parseNewInstitution, problemWords } from './view.ts';

const NOW = new Date('2026-11-10T09:00:00Z');
const FINN = { subject: 'staff-finance-1', roles: ['admin', 'finance'] };
const FERN = { subject: 'staff-finance-2', roles: ['admin', 'finance'] };
const SAM = { subject: 'staff-support-1', roles: ['admin', 'support'] };
const pending = (over: Partial<Deposit> = {}): Deposit => ({ id: 'd1', amount: money(2_000_000n, 'ILS'), rail: 'masav', bankReference: 'FT2611-ABC', valueDate: '2026-11-09', status: 'pending', approvals: 1, recordedByMe: false, createdAt: NOW.toISOString(), ...over });
const form = { amount: '20,000.00', currency: 'ILS', rail: 'masav', bankReference: ' ft 2611-abc ', valueDate: '2026-11-09', key: 'k-1' };

describe('console institutions (T-0615)', () => {
  it('an amount in major units leaves as minor units, in bigint, past 2^53', () => {
    const read = (amount: string, currency = 'ILS') => {
      const r = parseDepositForm({ ...form, rail: 'wire', currency, amount }, NOW);
      return r.ok ? r.input.amount.minor : r.problems;
    };
    expect(read('20,000.50')).toBe(2_000_050n);
    expect(read('90071992547409.93')).toBe(9_007_199_254_740_993n);
    expect(read('₪250')).toBe(25_000n);
    expect(read('$250', 'USD')).toBe(25_000n);
    // TST-INS-008: a text that is not one amount of the chosen currency is refused, in the field's words.
    for (const bad of ['1,50', '1 50', '0,500', '0', '', '1.234', 'abc', '1,000 000', '$250', '2,0,000']) expect(read(bad), bad).toEqual(['amount']);
    expect(read('₪250', 'USD')).toEqual(['amount']);
    expect(parseDepositForm({ ...form, amount: '0', bankReference: '' }, NOW)).toEqual({ ok: false, problems: ['amount', 'reference'] });
    expect(problemWords('amount')).toBe('Enter the amount from the statement, above zero, like 20,000.00.');
    expect(parseDepositForm(form, NOW)).toEqual({ ok: true, input: { amount: money(2_000_000n, 'ILS'), rail: 'masav', bankReference: 'FT2611-ABC', valueDate: '2026-11-09', key: 'k-1' } });
  });

  it('Masav is shekels and ACH dollars; a future date, a missing reference and a missing rail are refused before any call', () => {
    expect(parseDepositForm({ ...form, currency: 'USD' }, NOW)).toEqual({ ok: false, problems: ['currency'] });
    expect(parseDepositForm({ ...form, rail: 'ach' }, NOW)).toEqual({ ok: false, problems: ['currency'] });
    expect(parseDepositForm({ ...form, rail: 'wire', currency: 'USD' }, NOW).ok).toBe(true);
    expect(parseDepositForm({ ...form, valueDate: '2026-11-11', bankReference: '' }, NOW)).toEqual({ ok: false, problems: ['reference', 'date'] });
    expect(parseDepositForm({ ...form, rail: undefined }, NOW)).toEqual({ ok: false, problems: ['rail'] });
  });

  it('the recorder gets no Approve; a second finance member does; support never does', () => {
    expect(canDecide(pending({ recordedByMe: true }), FINN)).toBe(false);
    expect(canDecide(pending(), FERN)).toBe(true);
    expect(canDecide(pending(), SAM)).toBe(false);
    expect(canDecide(pending({ status: 'posted' }), FERN)).toBe(false);
    expect([isFinance(FINN), isFinance(SAM)]).toEqual([true, false]);
  });

  it('a 409 for a reference already used reads as words, as do the other refusals', () => {
    expect(errorWords('CONFLICT')).toMatch(/already recorded on this rail/);
    expect(errorWords('SAME_APPROVER')).toMatch(/different finance member/);
    expect(errorWords(undefined)).toBeUndefined();
    expect(errorWords('<script>')).toBe('Something went wrong. Nothing was recorded; try again.');
  });

  it('the seeded binding keeps the two-person rule: Finn records, Finn cannot decide, Fern approves and the balance rises once', async () => {
    const data = memoryAdminData();
    const [row] = await data.listInstitutions();
    const parsed = parseDepositForm(form, NOW);
    if (!parsed.ok) throw new Error('form');
    const d = await data.recordDeposit(row!.id, parsed.input, FINN, NOW);
    expect((await data.getInstitution(row!.id, FINN))!.deposits[0]).toMatchObject({ id: d.id, recordedByMe: true });
    expect((await data.getInstitution(row!.id, FERN))!.deposits[0]).toMatchObject({ id: d.id, recordedByMe: false });
    await expect(data.recordDeposit(row!.id, { ...parsed.input, key: 'k-2' }, FINN, NOW)).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(data.recordDeposit(row!.id, { ...parsed.input, bankReference: 'X-1' }, SAM, NOW)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(data.decideDeposit(d.id, 'approve', FINN, undefined, NOW)).rejects.toMatchObject({ code: 'SAME_APPROVER' });
    await data.decideDeposit(d.id, 'approve', FERN, undefined, NOW);
    await expect(data.decideDeposit(d.id, 'approve', FERN, undefined, NOW)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect((await data.getInstitution(row!.id, FERN))!.balances).toContainEqual(money(2_000_000n, 'ILS'));
  });
});

describe('new institution (T-1800)', () => {
  const ADA = { subject: 'staff-admin-1', roles: ['admin'] };
  const typed = { name: ' Yeshivat Or ', market: 'US', reason: ' Signed the pilot letter ', key: 'attempt-key-0001' };
  const problemsOf = (over: Record<string, string | undefined>) => {
    const r = parseNewInstitution({ ...typed, ...over });
    return r.ok ? [] : r.problems;
  };

  it('refuses blank and too long names, an unknown market, a blank or too long reason and a missing key, each with its code', () => {
    expect(problemsOf({ name: '   ' })).toEqual(['name']);
    expect(problemsOf({ name: undefined })).toEqual(['name']);
    expect(problemsOf({ name: 'n'.repeat(121) })).toEqual(['name']);
    // Counted as the API counts: trimmed, in UTF-16 units.
    expect(problemsOf({ name: ` ${'n'.repeat(120)} ` })).toEqual([]);
    expect(problemsOf({ name: '\u{1F393}'.repeat(61) })).toEqual(['name']);
    expect(problemsOf({ market: 'UK' })).toEqual(['market']);
    expect(problemsOf({ reason: ' ' })).toEqual(['reason']);
    expect(problemsOf({ reason: 'r'.repeat(501) })).toEqual(['reason']);
    expect(problemsOf({ reason: 'r'.repeat(500) })).toEqual([]);
    expect(problemsOf({ key: undefined })).toEqual(['key']);
    for (const p of ['name', 'market', 'reason', 'key'] as const) expect(newInstitutionProblemWords(p)).toContain('.');
  });

  it('parses a valid form to the body and the key', () => {
    expect(parseNewInstitution(typed)).toEqual({ ok: true, input: { name: 'Yeshivat Or', market: 'US', reason: 'Signed the pilot letter' }, key: 'attempt-key-0001' });
  });

  let data: AdminData;
  let actor = ADA;
  let errors: typeof Types;
  beforeEach(async () => {
    vi.resetModules();
    errors = await import('../data/types.ts');
    const { memoryAdminData } = await import('../data/memory.ts');
    data = memoryAdminData();
    actor = ADA;
    vi.doMock('../data/index.ts', () => ({ getAdminData: async () => data }));
    vi.doMock('../ui/actor.ts', async (orig) => ({ ...(await orig<Record<string, unknown>>()), currentActor: async () => actor }));
  });
  afterEach(() => {
    vi.doUnmock('../data/index.ts');
    vi.doUnmock('../ui/actor.ts');
  });

  const list = async () => renderToStaticMarkup(await (await import('../../app/institutions/page.tsx')).default());
  const formPage = async (sp: Record<string, string> = {}) => renderToStaticMarkup(await (await import('../../app/institutions/new/page.tsx')).default({ searchParams: Promise.resolve(sp) }));
  const detail = async (id: string, sp: Record<string, string> = {}) => renderToStaticMarkup(await (await import('../../app/institutions/[id]/page.tsx')).default({ params: Promise.resolve({ id }), searchParams: Promise.resolve(sp) }));
  const keyOf = (html: string) => /name="key" value="([^"]+)"/.exec(html)?.[1];
  const send = async (fields: Record<string, string>, prompted = false) => {
    const { POST } = await import('../../app/institutions/new/actions/route.ts');
    return POST(new Request('https://admin.zuz.example/institutions/new/actions', { method: 'POST', body: new URLSearchParams(fields), headers: prompted ? { [STEP_UP_PROMPT_HEADER]: '1' } : {} }));
  };
  const named = async (name: string) => (await data.listInstitutions()).filter((i) => i.name === name);

  it('shows the link and the form to an admin only', async () => {
    expect(canCreateInstitution(ADA)).toBe(true);
    expect(await list()).toContain('href="/institutions/new"');
    const html = await formPage();
    expect(html).toContain('action="/institutions/new/actions"');
    expect(html).toContain('method="post"');
    expect(html).toMatch(/name="name"[^>]*maxLength="120"|maxLength="120"[^>]*name="name"/);
    expect(keyOf(html)).toMatch(/^[0-9a-f-]{36}$/);
    expect(keyOf(await formPage())).not.toBe(keyOf(html));
    actor = { subject: 'staff-finance-9', roles: ['finance', 'support', 'ops', 'compliance'] };
    expect(canCreateInstitution(actor)).toBe(false);
    expect(await list()).not.toContain('/institutions/new');
    const other = await formPage();
    expect(other).toContain('Only admins create institutions.');
    expect(other).not.toContain('<form');
  });

  it('answers 303 to the new institution, whose page says no money moves until its KYB is approved', async () => {
    const res = await send(typed);
    expect(res.status).toBe(303);
    const [made] = await named('Yeshivat Or');
    expect(made).toMatchObject({ market: 'US', activeStaff: 0 });
    expect(res.headers.get('location')).toBe(`/institutions/${made!.id}?done=created`);
    const html = await detail(made!.id, { done: 'created' });
    expect(html).toContain('No money moves until its KYB is approved.');
    expect(html).not.toContain('Nothing posted');
  });

  it('the same key twice makes one institution; the key with other details sends to a fresh form that says so', async () => {
    const first = await send(typed);
    const again = await send(typed);
    expect(again.headers.get('location')).toBe(first.headers.get('location'));
    expect(await named('Yeshivat Or')).toHaveLength(1);
    const other = await send({ ...typed, name: 'Another name' }, true);
    expect(other.status).toBe(303);
    expect(other.headers.get('location')).toBe('/institutions/new?error=CONFLICT');
    expect(await named('Another name')).toEqual([]);
    const html = await formPage({ error: 'CONFLICT' });
    expect(html).toMatch(/role="alert">An earlier press of this form already created an institution with other details/);
    expect(keyOf(html)).not.toBe(typed.key);
  });

  it('after no clear answer, gives the form back with the same key and what was typed, never in an address', async () => {
    data.createInstitution = async () => {
      throw new errors.InstitutionOutcomeUnknownError('timeout');
    };
    const hostile = { ...typed, name: '"><script>alert(1)</script> & Sons', reason: 'why " <b>' };
    const res = await send(hostile);
    expect(res.status).toBe(503);
    expect(res.headers.get('location')).toBeNull();
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('content-type')).toContain('text/html');
    const html = await res.text();
    expect(html).toContain('may or may not have been created');
    expect(html).toContain('without changing anything');
    expect(html).not.toContain('Nothing was');
    expect(keyOf(html)).toBe(typed.key);
    expect(html).toContain('value="&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt; &amp; Sons"');
    expect(html).toContain('value="why &quot; &lt;b&gt;"');
    expect(html).not.toContain('<script>');
    expect(html).toContain('<option value="US" selected>');
    expect(html).toContain('action="/institutions/new/actions"');

    // With the page's script the form never left the screen: a problem answer keeps it, with its key, as it is.
    const prompted = await send(typed, true);
    expect(prompted.status).toBe(503);
    expect(prompted.headers.get('location')).toBeNull();
    expect(((await prompted.json()) as { detail: string }).detail).toContain('without changing anything');
  });

  it('keeps the form and its key on every other refusal, and calls nothing for a form that fails its checks', async () => {
    const calls: string[] = [];
    for (const [code, field, status, words] of [
      ['FORBIDDEN', undefined, 403, 'Only admins create institutions.'],
      ['INVALID', undefined, 422, 'The API refused the name, market or reason'],
      ['UNAVAILABLE', undefined, 503, 'unavailable'],
      ['CONFLICT', 'rate', 429, 'Too many tries'],
    ] as const) {
      data.createInstitution = async () => {
        calls.push(code);
        throw new errors.AdminDataError(code, 'refused', field);
      };
      const res = await send(typed);
      expect(res.status, code).toBe(status);
      const html = await res.text();
      expect(html, code).toContain(words);
      expect(keyOf(html), code).toBe(typed.key);
    }
    expect(calls).toHaveLength(4);
    const blank = await send({ ...typed, name: '  ' });
    expect(blank.status).toBe(422);
    const html = await blank.text();
    expect(html).toContain(newInstitutionProblemWords('name'));
    expect(keyOf(html)).toBe(typed.key);
    expect(html).toContain('value="  "');
    expect(calls).toHaveLength(4);
  });

  it('isolates the name for mixed directions and shows it as text, in the list and on its page', async () => {
    await send({ ...typed, name: 'ישיבה <i>(Or)</i>' });
    const [made] = await named('ישיבה <i>(Or)</i>');
    const shown = '<bdi>ישיבה &lt;i&gt;(Or)&lt;/i&gt;</bdi>';
    expect(await list()).toContain(shown);
    expect(await detail(made!.id)).toContain(shown);
  });

  it('the local store asks for the admin role, as the API does', async () => {
    await expect(data.createInstitution({ name: 'X', market: 'IL', reason: 'r' }, 'attempt-key-0002', { subject: 's', roles: ['finance'] }, NOW)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await named('X')).toEqual([]);
  });
});
