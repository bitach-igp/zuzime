// T-0926 an institution's KYB review (screen rows of TST-INS-011): every blocking reason reads as words naming
// whom it is about; each capability says whether ADR-017's table and any open sanctions match leave it open;
// the proposer of a high-risk approval gets no Approve; support sees the page with no buttons; the decide form
// is checked before the call.
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { POST } from '../../app/institutions/[id]/kyb/actions/route.ts';
import KybPage from '../../app/institutions/[id]/kyb/page.tsx';
import { memoryAdminData } from '../data/memory.ts';
import { AdminDataError, type AdminActor, type AdminData, type KybView } from '../data/types.ts';
import { blockingWords, canAddPerson, canApprove, canDispose, capabilities, kybErrorWords, parseDecisionForm, parsePersonForm, personProblemWords } from './kyb.ts';

const session = vi.hoisted(() => ({ actor: undefined as unknown, data: undefined as unknown }));
vi.mock('../data/index.ts', () => ({ getAdminData: async () => session.data }));
vi.mock('../ui/actor.ts', async (original) => ({ ...(await original<object>()), currentActor: async () => session.actor }));

const CLEO: AdminActor = { subject: 'staff-compliance-1', roles: ['compliance'] };
const SAM: AdminActor = { subject: 'staff-support-1', roles: ['support'] };
const record = (over: Partial<KybView> = {}): KybView => ({
  decision: { status: 'needs_more_info', reasons: [] },
  people: [{ id: 'p-rivka', fullName: 'Rivka Example', roles: ['control', 'signatory'], kycTier: 'T1' }],
  checks: [{ id: 'c-hit', kind: 'sanctions', personId: 'p-rivka', result: 'hit', provider: 'simulator', evidenceRef: 'sim-screen:1:sdn', checkedAt: '2026-11-10T09:00:00Z' }],
  blocking: [],
  ...over,
});

describe('KYB review (T-0926)', () => {
  it('reads every blocking reason as words, naming the institution or the person', () => {
    const k = record();
    expect(['registry_not_clear', 'exempt_status_not_shown', 'sanctions_not_screened:institution', 'pep_not_screened:p-rivka', 'sanctions_hit_undisposed:c-hit', 'control_person_not_t2:p-rivka', 'no_control_person', 'pep_requires_high_risk'].map((c) => blockingWords(k, c))).toEqual([
      'The register does not show the institution active and in good standing.',
      'Exempt status is not shown (ניהול תקין in Israel, the IRS listing in the US), and no exception is recorded.',
      'The institution has not been screened against the sanctions lists.',
      'Rivka Example has not been screened for politically exposed persons.',
      'A potential sanctions match on Rivka Example waits for compliance to dispose of it.',
      'Rivka Example is a control person without approved T2 KYC.',
      'Name at least one control person.',
      'A politically exposed person is a true match, so an approval must be rated high risk.',
    ]);
    expect(blockingWords(k, 'something_new:x')).toBe('something_new:x');
  });

  it('says what each capability does under the decision, and what an open sanctions match suspends', () => {
    const open = (k: KybView) => capabilities(k).map((c) => `${c.capability}:${c.open ? 'open' : c.why}`);
    expect(open(record({ checks: [] }))).toEqual(['deposits:closed while needs more information', 'allowances:closed while needs more information', 'credit:closed while needs more information', 'payouts:closed while needs more information']);
    expect(open(record({ decision: { status: 'approved_with_limits', risk: 'medium', reasons: ['refresh_overdue'] }, checks: [] }))).toEqual(['deposits:open', 'allowances:open', 'credit:closed while approved with limits', 'payouts:open']);
    expect(open(record({ decision: { status: 'approved', risk: 'low', reasons: [] } }))).toEqual(['deposits:open', 'allowances:open', 'credit:suspended by an open sanctions match', 'payouts:suspended by an open sanctions match']);
    const disposed = record({ decision: { status: 'approved', risk: 'low', reasons: [] }, checks: [{ ...record().checks[0]!, disposition: { outcome: 'false_positive', note: 'Different person', decidedBy: 'x', decidedAt: '2026-11-10T10:00:00Z' } }] });
    expect(open(disposed).every((c) => c.endsWith(':open'))).toBe(true);
  });

  it('the proposer of a high-risk approval gets no Approve; another compliance member does; support gets no buttons', () => {
    const pending = (proposedByMe: boolean) => record({ pendingApproval: { id: 'apr-1', status: 'awaiting_second_approval', risk: 'high', outcome: 'approved', proposedByMe } });
    expect(canApprove(pending(true), CLEO)).toBe(false);
    expect(canApprove(pending(false), CLEO)).toBe(true);
    expect(canApprove(pending(false), SAM)).toBe(false);
    expect(canApprove(record(), CLEO)).toBe(false);
    const hit = record().checks[0]!;
    expect([canDispose(hit, CLEO), canDispose(hit, SAM), canDispose({ ...hit, result: 'clear' }, CLEO)]).toEqual([true, false, false]);
  });

  it('checks the decide form first: an approval names its risk; the other outcomes say why', () => {
    expect(parseDecisionForm({ status: 'approved', reasons: '', key: 'k1' })).toEqual({ ok: false, problems: ['risk'] });
    expect(parseDecisionForm({ status: 'rejected', reasons: '  ', key: 'k1' })).toEqual({ ok: false, problems: ['reasons'] });
    expect(parseDecisionForm({ status: 'maybe', key: 'k1' })).toEqual({ ok: false, problems: ['status'] });
    expect(parseDecisionForm({ status: 'approved', risk: 'high', reasons: ' Board checked \n\n PEP chair ', key: 'k1' })).toEqual({ ok: true, input: { status: 'approved', risk: 'high', reasons: ['Board checked', 'PEP chair'], key: 'k1' } });
    // T-1620 (a): the field takes 1 000 characters (the WAF's 8 KB body limit in Hebrew); the 500-per-line cut is unchanged.
    const line = (n: number) => 'א'.repeat(n);
    expect(parseDecisionForm({ status: 'rejected', reasons: line(1000), key: 'k1' })).toMatchObject({ ok: true, input: { reasons: [line(500)] } });
    expect(parseDecisionForm({ status: 'rejected', reasons: line(1001), key: 'k1' })).toEqual({ ok: false, problems: ['reasons'] });
    expect(parseDecisionForm({ status: 'approved', risk: 'low', reasons: `${line(499)}\r\n${line(500)}`, key: 'k1' })).toMatchObject({ ok: true, input: { reasons: [line(499), line(500)] } });
    expect(parseDecisionForm({ status: 'rejected', reasons: `${line(500)}\n${line(500)}`, key: 'k1' })).toEqual({ ok: false, problems: ['reasons'] });
    expect(parseDecisionForm({ status: 'needs_more_info', risk: 'low', reasons: 'Bank letter', key: 'k1' })).toEqual({ ok: true, input: { status: 'needs_more_info', reasons: ['Bank letter'], key: 'k1' } });
  });
});

describe('add a person (T-1796)', () => {
  const YESHIVA = '01932e5a-0000-7000-8000-0000000000f1';
  const NOW = new Date('2026-12-22T09:00:00Z');
  let data: AdminData;
  beforeEach(() => {
    data = memoryAdminData();
    session.data = data;
    session.actor = CLEO;
  });

  const post = async (fields: [string, string][]) => {
    const body = new URLSearchParams([['action', 'add-person'], ...fields]);
    const res = await POST(new Request('https://admin.example/actions', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body }), { params: Promise.resolve({ id: YESHIVA }) });
    return { status: res.status, location: res.headers.get('location') };
  };
  const page = async (query: Record<string, string> = {}) => renderToStaticMarkup(await KybPage({ params: Promise.resolve({ id: YESHIVA }), searchParams: Promise.resolve(query) }));

  it('refuses a blank name, 201 characters, no role, an unknown role and a repeated role, each with its code', () => {
    const problems = (fullName: string | undefined, roles: string[]) => parsePersonForm({ fullName, roles });
    expect(problems('   ', ['board'])).toEqual({ ok: false, problems: ['name'] });
    expect(problems(undefined, ['board'])).toEqual({ ok: false, problems: ['name'] });
    expect(problems('a'.repeat(201), ['board'])).toEqual({ ok: false, problems: ['name_long'] });
    expect(problems('Dov Example', [])).toEqual({ ok: false, problems: ['roles'] });
    expect(problems('Dov Example', ['owner'])).toEqual({ ok: false, problems: ['role_unknown'] });
    expect(problems('Dov Example', ['board', 'board'])).toEqual({ ok: false, problems: ['role_repeated'] });
    expect(problems('', [])).toEqual({ ok: false, problems: ['name', 'roles'] });
    expect((['name', 'name_long', 'roles', 'role_unknown', 'role_repeated'] as const).every((p) => personProblemWords(p).length > 0)).toBe(true);
  });

  it('parses a valid form to the request body', () => {
    expect(parsePersonForm({ fullName: '  Dov Example ', roles: ['control', 'signatory'] })).toEqual({ ok: true, input: { fullName: 'Dov Example', roles: ['control', 'signatory'] } });
    expect(parsePersonForm({ fullName: 'א'.repeat(200), roles: ['board'] })).toMatchObject({ ok: true });
  });

  it('shows the form to compliance only', async () => {
    expect([canAddPerson(CLEO), canAddPerson(SAM)]).toEqual([true, false]);
    const html = await page();
    expect(html).toContain('aria-label="Add a person"');
    expect(html).toMatch(/name="key" value="[0-9a-f-]{36}"/);
    session.actor = SAM;
    expect(await page()).not.toContain('Add a person');
  });

  it('answers 303 with a code and never the typed name, and the page then lists the person and what blocks', async () => {
    const added = await post([['fullName', '<b>Dov</b> Example'], ['roles', 'control'], ['roles', 'board'], ['key', 'form-key-1']]);
    expect(added).toEqual({ status: 303, location: `/institutions/${YESHIVA}/kyb?done=person_added` });
    const html = await page({ done: 'person_added' });
    expect(html).toContain('&lt;b&gt;Dov&lt;/b&gt; Example · control, board');
    expect(html).not.toContain('<b>Dov');
    for (const words of ['has not been screened against the sanctions lists', 'has not been screened for politically exposed persons', 'is a control person without approved T2 KYC']) expect(html).toContain(`&lt;b&gt;Dov&lt;/b&gt; Example ${words}`);
    expect((await data.getKyb(YESHIVA, CLEO))!.checks.filter((c) => !['kyb-p-1', 'kyb-p-2', undefined].includes(c.personId))).toEqual([]);

    const refused = await post([['fullName', `Secret Name ${'a'.repeat(200)}`], ['key', 'form-key-2']]);
    expect(refused).toEqual({ status: 303, location: `/institutions/${YESHIVA}/kyb?person=name_long,roles` });
    expect(await page({ person: 'name_long,roles' })).toContain(personProblemWords('name_long'));

    const reused = await post([['fullName', 'Other Name'], ['roles', 'board'], ['key', 'form-key-1']]);
    expect(reused).toEqual({ status: 303, location: `/institutions/${YESHIVA}/kyb?error=PERSON_CONFLICT` });
    expect(kybErrorWords('PERSON_CONFLICT')).toContain('already added with other details; reload the page');

    session.data = { ...data, addKybPerson: async () => Promise.reject(new AdminDataError('INVALID', 'Dov Example')) };
    expect((await post([['fullName', 'Dov Example'], ['roles', 'board'], ['key', 'form-key-3']])).location).toBe(`/institutions/${YESHIVA}/kyb?error=PERSON_INVALID`);
  });

  it('the memory binding: the same key and body add one person; another name under that key is a conflict', async () => {
    const input = { fullName: 'Dov Example', roles: ['board' as const] };
    await data.addKybPerson(YESHIVA, input, 'form-key-1', CLEO, NOW);
    await data.addKybPerson(YESHIVA, input, 'form-key-1', CLEO, NOW);
    expect((await data.getKyb(YESHIVA, CLEO))!.people.filter((p) => p.fullName === 'Dov Example')).toHaveLength(1);
    await expect(data.addKybPerson(YESHIVA, { ...input, fullName: 'Other Name' }, 'form-key-1', CLEO, NOW)).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(data.addKybPerson(YESHIVA, input, 'form-key-2', SAM, NOW)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(data.addKybPerson('other', input, 'form-key-2', CLEO, NOW)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(data.addKybPerson(YESHIVA, input, 'short', CLEO, NOW)).rejects.toMatchObject({ code: 'INVALID' });
    expect((await data.getKyb(YESHIVA, CLEO))!.people).toHaveLength(3);
  });
});
