// T-0926 an institution's KYB review (screen rows of TST-INS-011): every blocking reason reads as words naming
// whom it is about; each capability says whether ADR-017's table and any open sanctions match leave it open;
// the proposer of a high-risk approval gets no Approve; support sees the page with no buttons; the decide form
// is checked before the call.
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { POST } from '../../app/institutions/[id]/kyb/actions/route.ts';
import KybPage from '../../app/institutions/[id]/kyb/page.tsx';
import { memoryAdminData } from '../data/memory.ts';
import { gatesFor } from '../providers/release-gates.ts';
import { AdminDataError, KybChecksOffError, KybOutcomeUnknownError, type AdminActor, type AdminData, type KybView } from '../data/types.ts';
import { accountChoices, bankCheckChoices, bankCheckProblemWords, bankCheckWords, blockingWords, canAddPerson, canApprove, canDispose, capabilities, checkProblemWords, hitsInTheWay, kybErrorWords, kybRetryPage, parseBankCheckForm, parseCheckForm, parseDecisionForm, parsePersonForm, parseRunForm, personProblemWords, runProblemWords, subjectOf } from './kyb.ts';

const session = vi.hoisted(() => ({ actor: undefined as unknown, data: undefined as unknown }));
vi.mock('../data/index.ts', () => ({ getAdminData: async () => session.data }));
vi.mock('../ui/actor.ts', async (original) => ({ ...(await original<object>()), currentActor: async () => session.actor }));

const CLEO: AdminActor = { subject: 'staff-compliance-1', roles: ['compliance'] };
const SAM: AdminActor = { subject: 'staff-support-1', roles: ['support'] };
const record = (over: Partial<KybView> = {}): KybView => ({
  decision: { status: 'needs_more_info', reasons: [] },
  people: [{ id: 'p-rivka', fullName: 'Rivka Example', roles: ['control', 'signatory'], linked: true, kycTier: 'T1' }],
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
      'Rivka Example is a control person linked to a Zuz account whose T2 identity check is not approved. Record the bank’s identity check of them, or have the T2 of the linked account approved.',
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
    for (const words of ['has not been screened against the sanctions lists', 'has not been screened for politically exposed persons', 'is a control person not linked to a Zuz account']) expect(html).toContain(`&lt;b&gt;Dov&lt;/b&gt; Example ${words}`);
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

const YESHIVA_ID = '01932e5a-0000-7000-8000-0000000000f1';
const send = async (action: string, fields: [string, string][]) => {
  const body = new URLSearchParams([['action', action], ...fields]);
  const res = await POST(new Request('https://admin.example/actions', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body }), { params: Promise.resolve({ id: YESHIVA_ID }) });
  return { status: res.status, location: res.headers.get('location') };
};
const render = async (query: Record<string, string> = {}) => renderToStaticMarkup(await KybPage({ params: Promise.resolve({ id: YESHIVA_ID }), searchParams: Promise.resolve(query) }));
const back = (query: string) => ({ status: 303, location: `/institutions/${YESHIVA_ID}/kyb?${query}` });

describe('record a check (T-1797)', () => {
  let data: AdminData;
  beforeEach(() => {
    data = memoryAdminData();
    session.data = data;
    session.actor = CLEO;
  });
  const good = { kind: 'exempt_status', about: 'institution', result: 'clear', evidenceRef: ' drive:letter-1 ' };

  it('the longest Hebrew form the page takes fits the body limit of the public WAF', async () => {
    const f = { kind: 'exempt_status', about: '01890a5d-ac96-774b-bcce-b302099a8057', result: 'excepted', evidenceRef: 'א'.repeat(500), reason: 'א'.repeat(1000) };
    let longest = 1000;
    while (parseCheckForm({ ...f, about: 'institution', reason: f.reason.slice(0, longest) }, record()).ok === false) longest -= 1;
    expect(longest).toBe(750);
    const body = new URLSearchParams({ ...f, reason: f.reason.slice(0, longest), action: 'record-check', key: crypto.randomUUID() }).toString();
    expect(body.length).toBeLessThan(8192);
    expect(await render()).toMatch(/<textarea name="reason"[^>]*maxLength="750"/);
  });

  it('refuses each bad form with its code', () => {
    const problems = (over: Record<string, string | undefined>) => parseCheckForm({ ...good, ...over }, record());
    expect(problems({ result: 'excepted' })).toEqual({ ok: false, problems: ['reason'] });
    expect(problems({ result: 'excepted', reason: '  ' })).toEqual({ ok: false, problems: ['reason'] });
    expect(problems({ evidenceRef: undefined })).toEqual({ ok: false, problems: ['evidence'] });
    expect(problems({ evidenceRef: 'a'.repeat(501) })).toEqual({ ok: false, problems: ['evidence_long'] });
    expect(problems({ reason: 'a'.repeat(751) })).toEqual({ ok: false, problems: ['reason_long'] });
    expect(problems({ kind: 'credit_score' })).toEqual({ ok: false, problems: ['kind'] });
    expect(problems({ about: 'p-nobody' })).toEqual({ ok: false, problems: ['about'] });
    expect(problems({ about: undefined })).toEqual({ ok: false, problems: ['about'] });
    expect(problems({ result: 'maybe' })).toEqual({ ok: false, problems: ['result'] });
    expect(problems({ kind: 'sanctions', about: 'p-rivka' })).toEqual({ ok: false, problems: ['hit'] });
    expect((['kind', 'about', 'result', 'hit', 'evidence', 'evidence_long', 'reason', 'reason_long'] as const).every((p) => checkProblemWords(p).length > 0)).toBe(true);
  });

  it('parses valid forms to the bodies', () => {
    expect(parseCheckForm(good, record())).toEqual({ ok: true, input: { kind: 'exempt_status', result: 'clear', evidenceRef: 'drive:letter-1' } });
    expect(parseCheckForm({ kind: 'pep', about: 'p-rivka', result: 'excepted', evidenceRef: 'a'.repeat(500), reason: `${'a'.repeat(249)}\r\n${'b'.repeat(500)}` }, record())).toEqual({ ok: true, input: { kind: 'pep', personId: 'p-rivka', result: 'excepted', evidenceRef: 'a'.repeat(500), reason: `${'a'.repeat(249)}\n${'b'.repeat(500)}` } });
  });

  it('a subject whose latest sanctions or PEP check is a hit has no new-result option for that kind and has the disposition link', async () => {
    const html = await render();
    const form = html.slice(html.indexOf('aria-label="Record a check"'), html.indexOf('aria-label="Run the provider checks"'));
    expect(form).not.toContain('value="sanctions:kyb-p-2"');
    for (const value of ['pep:kyb-p-2', 'sanctions:kyb-p-1', 'sanctions:institution', 'registry:kyb-p-2']) expect(form).toContain(`value="${value}"`);
    expect(form).toContain('href="#check-kyb-c-sanctions-kyb-p-2"');
    expect(html).toContain('id="check-kyb-c-sanctions-kyb-p-2"');
    expect(form).toContain('excepted screening still does not open an approval');
    // Only the first check of a kind and subject is the latest: an older counting hit behind a clear one blocks no new result.
    const hit = record().checks[0]!;
    expect(hitsInTheWay({ checks: [{ ...hit, id: 'c-new', result: 'clear' }, hit] })).toEqual([]);
    expect(hitsInTheWay({ checks: [hit, { ...hit, id: 'c-old', result: 'clear' }] })).toEqual([hit]);
    expect(hitsInTheWay({ checks: [{ ...hit, kind: 'registry' }] })).toEqual([]);
  });

  it('records from the form, redirects with a code only, and the page shows the new check', async () => {
    const res = await send('record-check', [['check', 'exempt_status:institution'], ['result', 'excepted'], ['evidenceRef', 'drive:letter-77'], ['reason', 'Registrar letter']]);
    expect(res).toEqual(back('done=check_recorded'));
    const html = await render({ done: 'check_recorded' });
    expect(html).toContain('compliance · drive:letter-77');
    expect(await send('record-check', [['check', 'pep:kyb-p-9'], ['result', 'clear']])).toEqual(back('check=about,evidence'));
    expect(await render({ check: 'about,evidence' })).toContain(checkProblemWords('evidence'));
    session.data = { ...data, recordKybCheck: async () => Promise.reject(new AdminDataError('INVALID', 'drive:letter-77')) };
    expect(await send('record-check', [['check', 'pep:kyb-p-1'], ['result', 'clear'], ['evidenceRef', 'drive:letter-77']])).toEqual(back('error=CHECK_INVALID'));
    session.data = { ...data, recordKybCheck: async () => Promise.reject(new AdminDataError('CONFLICT', 'x')) };
    expect(await send('record-check', [['check', 'pep:kyb-p-1'], ['result', 'clear'], ['evidenceRef', 'e']])).toEqual(back('error=CHECK_FAILED'));
    expect(kybErrorWords('CHECK_INVALID')).toContain('not recorded');
  });

  it('shows neither form to support', async () => {
    session.actor = SAM;
    const html = await render();
    expect(html).not.toContain('Record a check');
    expect(html).not.toContain('Run the provider checks');
  });

  it('the memory binding: compliance only, a listed subject, an excepted screening still blocks, a counting hit stays', async () => {
    const input = { kind: 'sanctions' as const, result: 'excepted' as const, evidenceRef: 'e', reason: 'why' };
    await expect(data.recordKybCheck(YESHIVA_ID, input, SAM, new Date())).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(data.recordKybCheck('other', input, CLEO, new Date())).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(data.recordKybCheck(YESHIVA_ID, { ...input, personId: 'p-nobody' }, CLEO, new Date())).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(data.recordKybCheck(YESHIVA_ID, { ...input, reason: undefined }, CLEO, new Date())).rejects.toMatchObject({ code: 'INVALID' });
    await data.recordKybCheck(YESHIVA_ID, input, CLEO, new Date());
    await data.recordKybCheck(YESHIVA_ID, { kind: 'sanctions', personId: 'kyb-p-2', result: 'clear', evidenceRef: 'e2' }, CLEO, new Date());
    const k = (await data.getKyb(YESHIVA_ID, CLEO))!;
    expect(k.blocking).toContain('sanctions_not_screened:institution');
    expect(k.blocking).toContain('sanctions_hit_undisposed:kyb-c-sanctions-kyb-p-2');
    expect(k.checks.find((c) => c.kind === 'sanctions' && c.personId === 'kyb-p-2')!.result).toBe('clear');
    expect(k.checks.filter((c) => c.kind === 'sanctions' && !c.personId).map((c) => c.result)).toEqual(['excepted']);
  });
});

describe('run the checks (T-1797)', () => {
  let data: AdminData;
  beforeEach(() => {
    data = memoryAdminData();
    session.data = data;
    session.actor = CLEO;
  });

  it('refuses a blank or over-long registry number and name, and parses a valid form', () => {
    expect(parseRunForm({ identifier: '  ', legalName: undefined })).toEqual({ ok: false, problems: ['identifier', 'name'] });
    expect(parseRunForm({ identifier: '1'.repeat(21), legalName: 'a'.repeat(201) })).toEqual({ ok: false, problems: ['identifier_long', 'name_long'] });
    expect(parseRunForm({ identifier: ` ${'1'.repeat(20)} `, legalName: ` ${'a'.repeat(200)} ` })).toEqual({ ok: true, input: { identifier: '1'.repeat(20), legalName: 'a'.repeat(200) } });
    expect((['identifier', 'identifier_long', 'name', 'name_long'] as const).every((p) => runProblemWords(p).length > 0)).toBe(true);
  });

  it('answers codes only; off and outage are told apart in words', async () => {
    const fields: [string, string][] = [['identifier', '580000000'], ['legalName', 'Secret Legal Name']];
    expect(await send('run-checks', fields)).toEqual(back('error=RUN_OFF'));
    expect(await render({ error: 'RUN_OFF' })).toContain('provider checks are off');
    expect(await send('run-checks', [['identifier', '580000000']])).toEqual(back('run=name'));
    expect(await render({ run: 'name' })).toContain(runProblemWords('name'));
    const failing = async (e: Error) => {
      session.data = { ...data, runKybChecks: async () => Promise.reject(e) };
      return send('run-checks', fields);
    };
    expect(await failing(new KybChecksOffError('off'))).toEqual(back('error=RUN_OFF'));
    expect(await failing(new AdminDataError('UNAVAILABLE', 'down'))).toEqual(back('error=RUN_UNAVAILABLE'));
    expect(await failing(new AdminDataError('INVALID', '580000000'))).toEqual(back('error=RUN_INVALID'));
    expect(await failing(new AdminDataError('CONFLICT', 'x'))).toEqual(back('error=RUN_FAILED'));
    expect(kybErrorWords('RUN_UNAVAILABLE')).toContain('Nothing was recorded; try again');
    session.data = { ...data, runKybChecks: async () => undefined };
    expect(await send('run-checks', fields)).toEqual(back('done=checks_run'));
  });

  it('the memory binding: off by default; on, the simulator records every check and keeps a counting hit', async () => {
    const input = { identifier: '580000000', legalName: 'Yeshivat Example' };
    await expect(data.runKybChecks(YESHIVA_ID, input, CLEO, new Date())).rejects.toBeInstanceOf(KybChecksOffError);
    await expect(data.runKybChecks(YESHIVA_ID, input, SAM, new Date())).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(data.runKybChecks('other', input, CLEO, new Date())).rejects.toMatchObject({ code: 'NOT_FOUND' });
    for (const g of gatesFor('institutions.kyb.checks')) await data.tickGate('institutions.kyb.checks', g.id, true, CLEO, new Date());
    await data.proposeFlip('institutions.kyb.checks', true, CLEO, new Date());
    await data.approveFlip('institutions.kyb.checks', { subject: 'second', roles: ['compliance'] }, new Date());
    await data.runKybChecks(YESHIVA_ID, input, CLEO, new Date('2026-12-22T09:00:00Z'));
    const k = (await data.getKyb(YESHIVA_ID, CLEO))!;
    const latest = k.checks.filter((c) => c.checkedAt === '2026-12-22T09:00:00.000Z');
    expect(latest).toHaveLength(9);
    expect(k.checks.map((c) => c.id)).toContain('kyb-c-sanctions-kyb-p-2');
  });
});

describe('an unanswered write and the non-screening kinds (T-1797)', () => {
  let data: AdminData;
  beforeEach(() => {
    data = memoryAdminData();
    session.data = data;
    session.actor = CLEO;
  });

  it('an unknown outcome points at the record, on both forms, and claims neither way', async () => {
    const lost = async () => Promise.reject(new KybOutcomeUnknownError('no answer'));
    session.data = { ...data, recordKybCheck: lost, runKybChecks: lost };
    expect(await send('record-check', [['check', 'pep:kyb-p-1'], ['result', 'clear'], ['evidenceRef', 'e']])).toEqual(back('error=OUTCOME_UNKNOWN'));
    expect(await send('run-checks', [['identifier', '580000000'], ['legalName', 'Example']])).toEqual(back('error=OUTCOME_UNKNOWN'));
    const words = kybErrorWords('OUTCOME_UNKNOWN')!;
    expect(words).toContain('do not know whether it was recorded');
    expect(words).toContain('record below before trying again');
    expect(words).not.toMatch(/nothing was recorded/i);
  });

  it('the memory binding blocks on the registry, identifier and exempt-status checks as the API does', async () => {
    const put = (kind: 'registry' | 'identifier' | 'exempt_status', result: 'clear' | 'hit' | 'missing' | 'excepted') => data.recordKybCheck(YESHIVA_ID, { kind, result, evidenceRef: 'e', reason: 'why' }, CLEO, new Date());
    const codes = async () => (await data.getKyb(YESHIVA_ID, CLEO))!.blocking.filter((c) => /^(registry|identifier|exempt)/.test(c));
    for (const result of ['missing', 'hit', 'excepted'] as const) {
      await put('registry', result);
      await put('identifier', result);
      await put('exempt_status', result);
      expect(await codes()).toEqual(['registry_not_clear', 'identifier_not_clear', ...(result === 'excepted' ? [] : ['exempt_status_not_shown'])]);
    }
    for (const kind of ['registry', 'identifier', 'exempt_status'] as const) await put(kind, 'clear');
    expect(await codes()).toEqual([]);
    await put('registry', 'hit');
    const hit = (await data.getKyb(YESHIVA_ID, CLEO))!.checks.find((c) => c.kind === 'registry')!;
    await expect(data.disposeKybCheck(hit.id, 'false_positive', 'n', CLEO, new Date())).rejects.toMatchObject({ code: 'INVALID' });
  });

  it('a register or exempt-status hit says what clears it, never that it is disposed of', async () => {
    for (const kind of ['registry', 'identifier', 'exempt_status'] as const) await data.recordKybCheck(YESHIVA_ID, { kind, result: 'hit', evidenceRef: 'e' }, CLEO, new Date());
    for (const actor of [CLEO, SAM]) {
      session.actor = actor;
      const rows = (await render()).split('<tr').filter((r) => /register standing|registry number and name|exempt status/.test(r) && r.includes('>hit<'));
      expect(rows).toHaveLength(3);
      for (const row of rows) expect(row).not.toContain('disposes of it');
      expect(rows.filter((r) => r.includes('No disposition: an approval needs a later clear result'))).toHaveLength(2);
      expect(rows.filter((r) => r.includes('No disposition: an approval needs a later clear or excepted result'))).toHaveLength(1);
    }
  });
});

describe('the words for an answer that is unclear (T-2203, TST-INS-011)', () => {
  let data: AdminData;
  beforeEach(() => {
    data = memoryAdminData();
    session.data = data;
    session.actor = CLEO;
  });

  it('has words for each: not known, too many requests, not available, and a check never sent', () => {
    expect(kybErrorWords('OUTCOME_UNKNOWN')).toContain('Reload the page and look at the record below before trying again');
    expect(kybErrorWords('OUTCOME_UNKNOWN')).not.toMatch(/nothing was/i);
    expect(kybErrorWords('RATE_LIMITED')).toBe('Too many requests. Wait a little and try again. Nothing was recorded.');
    expect(kybErrorWords('UNAVAILABLE')).toBe('KYB is not available now. Nothing was recorded.');
    expect(kybErrorWords('CHECK_NOT_SENT')).toBe('The record could not be read, so the check was not sent. Nothing was recorded; try again.');
  });

  it('the retry form holds the entries and the key, as text', () => {
    const page = kybRetryPage('/institutions/x/kyb/actions', '/institutions/x/kyb', [['key', 'form-key-1'], ['fullName', '"><b>Dov & \'Co\'']], 'Look <first>');
    expect(page).toContain('<input type="hidden" name="key" value="form-key-1">');
    expect(page).toContain('value="&quot;&gt;&lt;b&gt;Dov &amp; &#39;Co&#39;"');
    expect(page).toContain('Look &lt;first&gt;');
    expect(page).toContain('<form method="post" action="/institutions/x/kyb/actions">');
    expect(page).toContain('href="/institutions/x/kyb"');
  });

  it('the memory binding: a second approval is refused while something blocks, and writes nothing', async () => {
    const d = memoryAdminData({ t2People: ['kyb-p-1'] });
    const second: AdminActor = { subject: 'staff-compliance-2', roles: ['compliance'] };
    const now = new Date('2026-12-25T09:00:00Z');
    await d.disposeKybCheck('kyb-c-sanctions-kyb-p-2', 'false_positive', 'Another person', CLEO, now);
    expect(await d.decideKyb(YESHIVA_ID, { status: 'approved', risk: 'high', reasons: ['Board checked'], key: 'form-key-1' }, CLEO, now)).toBe('awaiting_second_approval');
    await d.recordKybCheck(YESHIVA_ID, { kind: 'registry', result: 'missing', evidenceRef: 'e' }, CLEO, now);
    const before = (await d.getKyb(YESHIVA_ID, second))!;
    const log = await d.auditLog();
    await expect(d.approveKybDecision(before.pendingApproval!.id, second, now)).rejects.toMatchObject({ code: 'INVALID' });
    expect(await d.getKyb(YESHIVA_ID, second)).toEqual(before);
    expect(await d.auditLog()).toEqual(log);
    await d.recordKybCheck(YESHIVA_ID, { kind: 'registry', result: 'clear', evidenceRef: 'e' }, CLEO, now);
    await d.approveKybDecision(before.pendingApproval!.id, second, now);
    expect((await d.getKyb(YESHIVA_ID, second))!.decision.status).toBe('approved');
  });
});

describe('a person linked to their Zuz account (T-2310, TST-INS-011)', () => {
  const NOA = '01932e5a-0000-7000-8000-000000000001';
  const DANA = '01932e5a-0000-7000-8000-000000000002';
  const NOW = new Date('2026-12-30T09:00:00Z');
  const ADA: AdminActor = { subject: 'staff-admin-1', roles: ['admin'] };
  const FULL_PHONES = ['972501234567', '12125550123', '501234567', '2125550123'];
  let data: AdminData;
  beforeEach(() => {
    data = memoryAdminData({ t2People: ['kyb-p-1', NOA] });
    session.data = data;
    session.actor = CLEO;
  });
  const person = (id: string, over: Partial<KybView['people'][number]> = {}): KybView['people'][number] => ({ id, fullName: 'Dov Example', roles: ['control', 'board'], linked: false, ...over });
  const add = (fields: [string, string][], key: string) => send('add-person', [['fullName', 'Dov Example'], ['roles', 'control'], ['key', key], ...fields]);
  const peopleList = (html: string) => html.slice(html.indexOf('<h2>People</h2>'), html.indexOf('aria-label="Add a person"'));

  it('says which of the two a control person lacks: the account, or its T2 check', () => {
    const k = record({ people: [person('p-t0', { linked: true }), person('p-t1', { linked: true, kycTier: 'T1' }), person('p-none')] });
    expect(blockingWords(k, 'control_person_not_t2:p-none')).toBe('Dov Example is a control person not linked to a Zuz account. Record the bank’s identity check of them, or add them again with the same name and roles and a linked account whose T2 is approved.');
    for (const id of ['p-t0', 'p-t1']) expect(blockingWords(k, `control_person_not_t2:${id}`)).toBe('Dov Example is a control person linked to a Zuz account whose T2 identity check is not approved. Record the bank’s identity check of them, or have the T2 of the linked account approved.');
  });

  it('offers the active staff only, by masked phone and role', () => {
    const row = (partyId: string, over: object) => ({ partyId, role: 'staff' as const, active: true, phoneMasked: '•••• 4567', ...over });
    expect(accountChoices([row(NOA, { role: 'finance' }), row(DANA, { active: false }), row('p-3', { phoneMasked: undefined, role: 'admin' })])).toEqual([
      { partyId: NOA, words: '•••• 4567 · finance' },
      { partyId: 'p-3', words: 'admin' },
    ]);
  });

  it('takes an account id or none, and refuses one that is not a uuid', () => {
    const form = { fullName: 'Dov Example', roles: ['control'] };
    const input = { fullName: 'Dov Example', roles: ['control'] };
    for (const partyId of [undefined, '', '   ']) expect(parsePersonForm({ ...form, partyId })).toEqual({ ok: true, input });
    expect(parsePersonForm({ ...form, partyId: ` ${NOA.toUpperCase()} ` })).toEqual({ ok: true, input: { ...input, partyId: NOA } });
    for (const partyId of ['+972501234567', 'Dov', `${NOA}0`]) expect(parsePersonForm({ ...form, partyId })).toEqual({ ok: false, problems: ['account'] });
    expect(personProblemWords('account')).toContain('customer page');
  });

  it('says which entry was replaced as the record does, and works out nothing of its own', () => {
    const k = { people: [person('a', { replaced: true }), person('b', { linked: true })] };
    expect([subjectOf(k, 'a'), subjectOf(k, 'b')]).toEqual(['Dov Example (replaced entry)', 'Dov Example']);
    expect(subjectOf({ people: [person('a'), person('b', { linked: true })] }, 'a')).toBe('Dov Example');
  });

  it('the form offers the staff, links the person, and the page shows the earlier entry as replaced with no full phone number', async () => {
    await data.assignInstitutionStaff(YESHIVA_ID, { partyId: NOA, role: 'staff', reason: 'Office' }, 'staff-key-1', ADA, NOW);
    const before = await render();
    expect(before).toContain('Their Zuz account');
    expect(before).toMatch(new RegExp(`<option value="${NOA}"[^>]*>•••• 4567 · staff</option>`));
    expect(before).not.toContain(DANA);

    expect(await add([], 'form-key-1')).toEqual(back('done=person_added'));
    const unlinked = await render();
    expect(peopleList(unlinked)).toContain('Dov Example · control · <span class="tag amber">not linked</span> <span class="tag amber">no KYC</span>');
    expect(unlinked).toContain('Dov Example is a control person not linked to a Zuz account.');

    expect(await add([['partyId', NOA]], 'form-key-2')).toEqual(back('done=person_added'));
    const html = await render();
    expect(peopleList(html)).toContain('Dov Example · control · <span class="tag green">linked</span> <span class="tag green">T2</span>');
    expect(peopleList(html).match(new RegExp(`<a href="/customers/${NOA}">their account</a>`, 'g'))).toHaveLength(1);
    expect(unlinked).not.toContain('href="/customers/');
    expect(peopleList(html).match(/replaced by the linked entry/g)).toHaveLength(1);
    expect(html).not.toContain('is a control person not linked');
    expect(html).toContain('Dov Example has not been screened against the sanctions lists.');
    expect((await data.getKyb(YESHIVA_ID, CLEO))!.blocking.filter((c) => c.includes('kyb-p-3'))).toEqual([]);
    session.actor = SAM;
    const support = await render();
    expect(support).toContain('replaced by the linked entry');
    expect(support).toContain(`<a href="/customers/${NOA}">their account</a>`);
    expect(support).not.toContain('Their Zuz account');
    for (const page of [before, unlinked, html, support]) for (const phone of FULL_PHONES) expect(page).not.toContain(phone);
  });

  it('the memory binding: one linked entry takes one place', async () => {
    const replaced = async () => (await data.getKyb(YESHIVA_ID, CLEO))!.people.filter((p) => p.replaced).map((p) => p.id);
    await add([], 'form-key-1');
    await add([], 'form-key-2');
    await add([['partyId', NOA]], 'form-key-3');
    expect(await replaced()).toEqual(['kyb-p-3']);
    await add([['partyId', DANA]], 'form-key-4');
    expect(await replaced()).toEqual(['kyb-p-3', 'kyb-p-4']);
  });

  it('a hit on the replaced entry keeps blocking', async () => {
    await add([], 'form-key-1');
    await data.recordKybCheck(YESHIVA_ID, { kind: 'sanctions', personId: 'kyb-p-3', result: 'hit', evidenceRef: 'e' }, CLEO, NOW);
    await add([['partyId', NOA]], 'form-key-2');
    const k = (await data.getKyb(YESHIVA_ID, CLEO))!;
    const hit = k.checks.find((c) => c.personId === 'kyb-p-3')!;
    expect(k.blocking).toContain(`sanctions_hit_undisposed:${hit.id}`);
    expect(await render()).toContain('A potential sanctions match on Dov Example (replaced entry) waits for compliance');
  });

  it('a refused id answers a code that never holds what was typed, and the page says it beside the form', async () => {
    expect(await add([['partyId', '+972501234567']], 'form-key-1')).toEqual(back('person=account'));
    const html = await render({ person: 'account' });
    expect(html).toContain(personProblemWords('account'));
    expect(html).toMatch(/<input list="kyb-accounts"[^>]*aria-invalid="true" name="partyId"/);
    expect((await data.getKyb(YESHIVA_ID, CLEO))!.people).toHaveLength(2);
    session.data = { ...data, addKybPerson: async () => Promise.reject(new AdminDataError('INVALID', 'no', 'partyId')) };
    expect(await add([['partyId', NOA]], 'form-key-1')).toEqual(back('error=PERSON_ACCOUNT'));
    expect(kybErrorWords('PERSON_ACCOUNT')).toContain('no open Zuz account has that id');
  });

  it('support cannot link a person, whatever it posts', async () => {
    session.actor = SAM;
    expect(await add([['partyId', NOA]], 'form-key-1')).toEqual(back('error=FORBIDDEN'));
    expect((await data.getKyb(YESHIVA_ID, CLEO))!.people).toHaveLength(2);
  });

  it('the memory binding: the key is bound to the roles and the account too, and an id that is not an account is refused by field', async () => {
    const input = { fullName: 'Dov Example', roles: ['control' as const, 'board' as const], partyId: NOA };
    await data.addKybPerson(YESHIVA_ID, input, 'form-key-1', CLEO, NOW);
    await data.addKybPerson(YESHIVA_ID, { ...input, roles: ['board', 'control'] }, 'form-key-1', CLEO, NOW);
    for (const changed of [{ ...input, partyId: DANA }, { ...input, partyId: undefined }, { ...input, roles: ['control' as const] }]) {
      await expect(data.addKybPerson(YESHIVA_ID, changed, 'form-key-1', CLEO, NOW)).rejects.toMatchObject({ code: 'CONFLICT' });
    }
    for (const partyId of ['nope', '01932e5a-0000-7000-8000-0000000000ff']) await expect(data.addKybPerson(YESHIVA_ID, { ...input, partyId }, 'form-key-2', CLEO, NOW)).rejects.toMatchObject({ code: 'INVALID', field: 'partyId' });
    expect((await data.getKyb(YESHIVA_ID, CLEO))!.people).toHaveLength(3);
  });
});

describe('the bank’s identity check of a control person (T-2346, TST-INS-011)', () => {
  const NOA = '01932e5a-0000-7000-8000-000000000001';
  const DANA = '01932e5a-0000-7000-8000-000000000002';
  const NOW = new Date('2026-12-31T09:00:00Z');
  const second: AdminActor = { subject: 'staff-compliance-2', roles: ['compliance'] };
  const input = { personId: 'kyb-p-1', reference: 'BNK-77', note: 'Compliance folder, letter 4' };
  const FORM = 'aria-label="Record the bank’s identity check"';
  let data: AdminData;
  beforeEach(async () => {
    data = memoryAdminData();
    session.data = data;
    session.actor = CLEO;
    await data.disposeKybCheck('kyb-c-sanctions-kyb-p-2', 'false_positive', 'Another person', CLEO, NOW);
  });
  const check = (over: object = {}) => ({ note: 'Folder 4', recordedAt: '2026-12-31T09:00:00Z', counts: true, ...over });
  const person = (id: string, over: Partial<KybView['people'][number]> = {}): KybView['people'][number] => ({ id, fullName: 'Dov Example', roles: ['control'], linked: false, ...over });
  const blocking = async () => (await data.getKyb(YESHIVA_ID, CLEO))!.blocking;
  const form = (html: string) => html.slice(html.indexOf(FORM), html.indexOf('</form>', html.indexOf(FORM)));

  it('offers a control person whose entry stands, with no approved T2 and no check that counts', () => {
    const people = [
      person('none'),
      person('t1', { linked: true, kycTier: 'T1' }),
      person('ended', { identityCheck: check({ counts: false }) }),
      person('t2', { linked: true, kycTier: 'T2' }),
      person('counts', { identityCheck: check() }),
      person('replaced', { replaced: true }),
      person('board', { roles: ['board', 'signatory'] }),
    ];
    expect(bankCheckChoices({ people }).map((p) => p.id)).toEqual(['none', 't1', 'ended']);
  });

  it('checks the form first, each problem in words; the reference is optional', () => {
    const problems = (over: object) => parseBankCheckForm({ ...input, ...over });
    expect(problems({ personId: undefined })).toEqual({ ok: false, problems: ['person'] });
    expect(problems({ reference: 'a'.repeat(201) })).toEqual({ ok: false, problems: ['reference_long'] });
    expect(problems({ note: '   ' })).toEqual({ ok: false, problems: ['note'] });
    expect(problems({ note: 'a'.repeat(501) })).toEqual({ ok: false, problems: ['note_long'] });
    expect(problems({ personId: ' ', reference: undefined, note: undefined })).toEqual({ ok: false, problems: ['person', 'note'] });
    expect(problems({ reference: ` ${'א'.repeat(200)} `, note: ` ${'א'.repeat(500)} ` })).toEqual({ ok: true, input: { personId: 'kyb-p-1', reference: 'א'.repeat(200), note: 'א'.repeat(500) } });
    for (const reference of [undefined, '', '  ']) expect(problems({ reference })).toEqual({ ok: true, input: { personId: 'kyb-p-1', note: input.note } });
    expect((['person', 'reference_long', 'note', 'note_long'] as const).map(bankCheckProblemWords)).toEqual([
      'Choose the control person the bank checked.',
      'The bank’s reference is at most 200 characters.',
      'Say where the evidence is kept.',
      'The note is at most 500 characters.',
    ]);
  });

  it('says of a check when it was, its reference and note, and whether it counts', () => {
    expect(bankCheckWords(person('a', { identityCheck: check({ reference: 'BNK-77' }) }))).toBe('Bank’s identity check, 2026-12-31 · reference BNK-77 · Folder 4 · counts for the next approval');
    expect(bankCheckWords(person('a', { identityCheck: check({ counts: false }) }))).toBe('Bank’s identity check, 2026-12-31 · Folder 4 · ended by a decision: the next approval needs a new one');
    expect(bankCheckWords(person('a', { replaced: true, identityCheck: check() }))).toBe('Bank’s identity check, 2026-12-31 · Folder 4 · does not count for the entry that replaced this one');
    expect(bankCheckWords(person('a'))).toBeUndefined();
  });

  it('shows the form to compliance only, with no upload, and support reads the check', async () => {
    const html = form(await render());
    expect(html).toContain('<option value="kyb-p-1">Rivka Example · control, signatory</option>');
    expect(html).not.toContain('kyb-p-2');
    expect(html).toMatch(/name="key" value="[0-9a-f-]{36}"/);
    expect(html).toContain('Never enter an identity document or its number');
    expect(html).not.toContain('type="file"');
    await data.recordKybIdentityCheck(YESHIVA_ID, input, 'form-key-1', CLEO, NOW);
    session.actor = SAM;
    const support = await render();
    expect(support).not.toContain(FORM);
    expect(support).toContain('reference BNK-77 · Compliance folder, letter 4 · counts for the next approval');
  });

  it('records from the form with nothing typed in the address; a double submit records once; the text is escaped', async () => {
    const fields: [string, string][] = [['personId', 'kyb-p-1'], ['reference', 'BNK-77'], ['note', '<b>Folder</b> 4'], ['key', 'form-key-1']];
    for (let i = 0; i < 2; i++) expect(await send('record-bank-check', fields)).toEqual(back('done=bank_check_recorded'));
    expect((await data.auditLog()).filter((e) => e.action === 'institution.kyb.identity_check')).toHaveLength(1);
    const html = await render({ done: 'bank_check_recorded' });
    expect(html).toContain('reference BNK-77 · &lt;b&gt;Folder&lt;/b&gt; 4 · counts for the next approval');
    expect(html).not.toContain('<b>Folder');
    expect(html).toContain('No control person needs a bank’s check now');
    expect(html).toContain('Nothing blocks an approval');
    expect(await send('record-bank-check', [['personId', 'kyb-p-1'], ['note', 'Other'], ['key', 'form-key-1']])).toEqual(back('error=BANK_CHECK_CONFLICT'));
    expect(kybErrorWords('BANK_CHECK_CONFLICT')).toContain('already recorded a check with other details');
    expect(await send('record-bank-check', [['reference', 'S'.repeat(201)], ['key', 'form-key-2']])).toEqual(back('bank=person,reference_long,note'));
    expect(await render({ bank: 'person,reference_long,note' })).toContain(bankCheckProblemWords('reference_long'));
  });

  it('puts a refusal in words by its field, and offers an unclear answer again under the same key', async () => {
    const fields: [string, string][] = [['personId', 'kyb-p-1'], ['reference', 'BNK-77'], ['note', 'Folder 4'], ['key', 'form-key-1']];
    const failing = (e: Error) => { session.data = { ...data, recordKybIdentityCheck: async () => Promise.reject(e) }; };
    for (const [e, code] of [
      [new AdminDataError('INVALID', 'Folder 4', 'personId'), 'BANK_CHECK_PERSON'],
      [new AdminDataError('NOT_FOUND', 'x'), 'BANK_CHECK_PERSON'],
      [new AdminDataError('INVALID', 'Folder 4', 'note'), 'BANK_CHECK_INVALID'],
      [new AdminDataError('CONFLICT', 'x', 'rate'), 'RATE_LIMITED'],
    ] as const) {
      failing(e);
      expect(await send('record-bank-check', fields)).toEqual(back(`error=${code}`));
    }
    expect(kybErrorWords('BANK_CHECK_PERSON')).toContain('a control person whose entry was not replaced');
    expect(kybErrorWords('BANK_CHECK_INVALID')).toContain('The check was not recorded');
    failing(new KybOutcomeUnknownError('no answer'));
    const res = await POST(new Request('https://admin.example/actions', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams([['action', 'record-bank-check'], ...fields]) }), { params: Promise.resolve({ id: YESHIVA_ID }) });
    expect([res.status, res.headers.get('location')]).toEqual([503, null]);
    const page = await res.text();
    for (const [name, value] of [['action', 'record-bank-check'], ...fields]) expect(page).toContain(`name="${name}" value="${value}"`);
    // The first attempt was recorded after all: the same entry, sent again, is answered and records no second one.
    session.data = data;
    await data.recordKybIdentityCheck(YESHIVA_ID, { personId: 'kyb-p-1', reference: 'BNK-77', note: 'Folder 4' }, 'form-key-1', CLEO, NOW);
    expect(await send('record-bank-check', fields)).toEqual(back('done=bank_check_recorded'));
  });

  it('the approval opens once the last control person has a check, and closes again after the decision', async () => {
    await data.addKybPerson(YESHIVA_ID, { fullName: 'Dov Example', roles: ['control'] }, 'person-key-1', CLEO, NOW);
    for (const kind of ['sanctions', 'pep'] as const) await data.recordKybCheck(YESHIVA_ID, { kind, personId: 'kyb-p-3', result: 'clear', evidenceRef: 'e' }, CLEO, NOW);
    expect(await blocking()).toEqual(['control_person_not_t2:kyb-p-1', 'control_person_not_t2:kyb-p-3']);
    await data.recordKybIdentityCheck(YESHIVA_ID, input, 'form-key-1', CLEO, NOW);
    expect(await blocking()).toEqual(['control_person_not_t2:kyb-p-3']);
    await data.recordKybIdentityCheck(YESHIVA_ID, { personId: 'kyb-p-3', note: 'n' }, 'form-key-2', CLEO, NOW);
    expect(await blocking()).toEqual([]);
    const approve = { status: 'approved' as const, risk: 'low' as const, reasons: [], key: 'decide-key-1' };
    expect(await data.decideKyb(YESHIVA_ID, approve, CLEO, NOW)).toBe('decided');
    expect(await blocking()).toEqual(['control_person_not_t2:kyb-p-1', 'control_person_not_t2:kyb-p-3']);
    // A repeat of the decision answers it, although the decision ended the checks; another key asks for a new decision.
    expect(await data.decideKyb(YESHIVA_ID, approve, CLEO, NOW)).toBe('decided');
    await expect(data.decideKyb(YESHIVA_ID, { ...approve, risk: 'medium' }, CLEO, NOW)).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(data.decideKyb(YESHIVA_ID, { ...approve, key: 'decide-key-2' }, CLEO, NOW)).rejects.toMatchObject({ code: 'INVALID' });
    expect((await data.auditLog()).filter((e) => e.action === 'institution.kyb.decide')).toHaveLength(1);
    expect(await render()).toContain('ended by a decision');
  });

  it('the memory binding: a refusal ends a check; a high-risk proposal does not, its second approval does', async () => {
    await data.recordKybIdentityCheck(YESHIVA_ID, input, 'form-key-1', CLEO, NOW);
    await data.decideKyb(YESHIVA_ID, { status: 'needs_more_info', reasons: ['r'], key: 'decide-key-1' }, CLEO, NOW);
    expect(await blocking()).toEqual(['control_person_not_t2:kyb-p-1']);
    await data.recordKybIdentityCheck(YESHIVA_ID, input, 'form-key-2', CLEO, NOW);
    await data.decideKyb(YESHIVA_ID, { status: 'approved', risk: 'high', reasons: [], key: 'decide-key-2' }, CLEO, NOW);
    const k = (await data.getKyb(YESHIVA_ID, second))!;
    expect(k.blocking).toEqual([]);
    await data.approveKybDecision(k.pendingApproval!.id, second, NOW);
    expect(await blocking()).toEqual(['control_person_not_t2:kyb-p-1']);
  });

  it('the memory binding: compliance only, a control person whose entry stands, and a key bound to the whole entry', async () => {
    data = memoryAdminData({ t2People: [NOA] });
    const put = (over: object, key = 'form-key-1', by = CLEO, id = YESHIVA_ID) => data.recordKybIdentityCheck(id, { ...input, ...over }, key, by, NOW);
    await expect(put({}, 'form-key-1', SAM)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(put({}, 'form-key-1', CLEO, 'other')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(put({ personId: 'kyb-p-9' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(put({ personId: 'kyb-p-2' })).rejects.toMatchObject({ code: 'INVALID', field: 'personId' });
    await expect(put({ note: ' ' })).rejects.toMatchObject({ code: 'INVALID', field: 'note' });
    await expect(put({ reference: 'a'.repeat(201) })).rejects.toMatchObject({ code: 'INVALID', field: 'reference' });
    await expect(put({}, 'short')).rejects.toMatchObject({ code: 'INVALID' });
    await put({});
    await put({});
    for (const changed of [{ note: 'Other' }, { reference: undefined }]) await expect(put(changed)).rejects.toMatchObject({ code: 'CONFLICT' });
    // A check on an entry that is replaced later does not count for the entry that took its place.
    await data.addKybPerson(YESHIVA_ID, { fullName: 'Dov Example', roles: ['control'] }, 'person-key-1', CLEO, NOW);
    await put({ personId: 'kyb-p-3' }, 'form-key-2');
    await data.addKybPerson(YESHIVA_ID, { fullName: 'Dov Example', roles: ['control'], partyId: DANA }, 'person-key-2', CLEO, NOW);
    expect(await blocking()).toContain('control_person_not_t2:kyb-p-4');
    await expect(put({ personId: 'kyb-p-3' }, 'form-key-3')).rejects.toMatchObject({ code: 'INVALID', field: 'personId' });
  });
});
