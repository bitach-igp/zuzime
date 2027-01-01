// T-1801 (REQ-ADM-004): an institution's staff are added and removed in the console, and a finance or admin role applies when a
// second admin approves it. The page's role checks follow the API's answers; a write with no clear answer is never told as failed.
// T-2155 (REQ-INS-020): an institution is left without an active admin only when the box that sends `leavesNoAdmin` is ticked.
import { renderToStaticMarkup } from 'react-dom/server';
import { exportJWK, generateKeyPair } from 'jose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as Types from '../data/types.ts';
import type { AdminData, StaffGrantRow } from '../data/types.ts';
import { STEP_UP_PROMPT_HEADER } from '../ui/step-up-copy.ts';
import { staffSigner } from '../auth/staff-token.ts';
import { httpAdminData } from '../data/http.ts';
import { askedBy, canApprove, canEndSsoLink, canManageStaff, isOnlyActiveAdmin, parseAddStaff, parseRemoveStaff, staffDoneWords, staffErrorWords, staffProblemWords, staffRefusal } from './staff.ts';

const NOW = new Date('2026-11-10T09:00:00Z');
const ADA = { subject: '01932e5a-0000-7000-8000-00000000ada1', roles: ['admin'] };
const BEN = { subject: '01932e5a-0000-7000-8000-00000000be02', roles: ['admin'] };
const FERN = { subject: 'staff-finance-2', roles: ['finance'] };
const YESHIVA = '01932e5a-0000-7000-8000-0000000000f1';
const NOA = '01932e5a-0000-7000-8000-000000000001';
const OTHER = '01932e5a-0000-7000-8000-000000000002';
const grant = (over: Partial<StaffGrantRow> = {}): StaffGrantRow => ({ id: '01932e5a-0000-7000-8000-00000000b001', partyId: NOA, role: 'finance', reason: 'r', requestedBy: ADA.subject, status: 'awaiting_second_approval', expiresAt: '2026-11-17T09:00:00.000Z', ...over });
const typed = { partyId: ` ${NOA.toUpperCase()} `, role: 'finance', reason: ' Signs the transfers ', key: 'attempt-key-0001' };

describe('the staff forms (T-1801)', () => {
  const problemsOf = (over: Record<string, string | undefined>) => {
    const r = parseAddStaff({ ...typed, ...over });
    return r.ok ? [] : r.problems;
  };

  it('refuses a party id that is not a uuid, an unknown role, a blank or too long reason and a missing key', () => {
    expect(problemsOf({ partyId: 'noa' })).toEqual(['party']);
    expect(problemsOf({ partyId: undefined })).toEqual(['party']);
    expect(problemsOf({ role: 'owner' })).toEqual(['role']);
    expect(problemsOf({ reason: '   ' })).toEqual(['reason']);
    expect(problemsOf({ reason: 'r'.repeat(501) })).toEqual(['reason']);
    expect(problemsOf({ reason: ` ${'r'.repeat(500)} ` })).toEqual([]);
    expect(problemsOf({ key: undefined })).toEqual(['key']);
    for (const p of ['party', 'role', 'reason', 'key'] as const) expect(staffProblemWords(p)).toContain('.');
  });

  it('parses a valid form to the body and the key', () => {
    expect(parseAddStaff(typed)).toEqual({ ok: true, input: { partyId: NOA, role: 'finance', reason: 'Signs the transfers' }, key: 'attempt-key-0001' });
    expect(parseRemoveStaff({ partyId: NOA, reason: ' Left ' })).toEqual({ ok: true, partyId: NOA, reason: 'Left' });
    expect(parseRemoveStaff({ partyId: NOA, reason: ' ' })).toEqual({ ok: false, problems: ['reason'] });
    expect(parseRemoveStaff({ partyId: '../x', reason: 'r' })).toEqual({ ok: false, problems: ['party'] });
  });

  it('offers Approve to another admin only: not the asker in any letter case, not finance, not on an expired or decided grant', () => {
    expect(canApprove(grant(), BEN, NOW)).toBe(true);
    expect(canApprove(grant(), ADA, NOW)).toBe(false);
    expect(canApprove(grant({ requestedBy: ADA.subject.toUpperCase() }), ADA, NOW)).toBe(false);
    expect(canApprove(grant(), { ...ADA, subject: ADA.subject.toUpperCase() }, NOW)).toBe(false);
    expect(canApprove(grant(), FERN, NOW)).toBe(false);
    expect(canApprove(grant({ expiresAt: NOW.toISOString() }), BEN, NOW)).toBe(false);
    expect(canApprove(grant({ status: 'approved' }), BEN, NOW)).toBe(false);
    expect([canManageStaff(ADA), canManageStaff(FERN)]).toEqual([true, false]);
  });

  it('says who asked: you, the institution’s own admin, or only that the person is not on the list', () => {
    const staff = [{ partyId: OTHER, role: 'admin' as const, active: true, phoneMasked: '•••• 4444' }];
    expect(askedBy(grant(), staff, ADA)).toBe('you');
    expect(askedBy(grant({ requestedBy: OTHER }), staff, ADA)).toBe('the institution’s admin •••• 4444');
    expect(askedBy(grant(), staff, BEN)).toBe(`${ADA.subject}, who is not on this staff list`);
  });

  it('knows the only active admin', () => {
    const admin = { partyId: NOA, role: 'admin' as const, active: true };
    expect(isOnlyActiveAdmin(admin, [admin, { ...admin, partyId: OTHER, active: false }])).toBe(true);
    expect(isOnlyActiveAdmin(admin, [admin, { ...admin, partyId: OTHER }])).toBe(false);
    expect(isOnlyActiveAdmin({ ...admin, role: 'finance' }, [admin])).toBe(false);
  });

  it('offers ending a sign-in link to an admin only, on a row that says it has one (T-1817)', () => {
    const row = { partyId: NOA, role: 'staff' as const, active: true };
    expect(canEndSsoLink({ ...row, ssoLinked: true }, ADA)).toBe(true);
    expect(canEndSsoLink({ ...row, active: false, ssoLinked: true }, ADA)).toBe(true);
    expect(canEndSsoLink({ ...row, ssoLinked: false }, ADA)).toBe(false);
    expect(canEndSsoLink(row, ADA)).toBe(false);
    expect(canEndSsoLink({ ...row, ssoLinked: true }, FERN)).toBe(false);
  });

  it('words both outcomes of ending a link with the count of sessions, and prints only a number (T-1817)', () => {
    expect(staffDoneWords('sso_unlinked', '3')).toBe('The institution sign-in link has ended. Sessions ended: 3.');
    expect(staffDoneWords('sso_already_ended', '0')).toBe('The link had already ended; sessions were ended again. Sessions ended: 0.');
    for (const odd of [undefined, '', '-1', '1.5', '<b>', '3 and more']) expect(staffDoneWords('sso_unlinked', odd), String(odd)).toBe('The institution sign-in link has ended.');
    expect(staffDoneWords('added', '3')).toBe(staffDoneWords('added'));
  });

  it('has words for each outcome, none of which calls a lost answer failed, and nothing for a made-up code', () => {
    expect(staffDoneWords('added')).toBe('Added. The role applies now; it reaches their sign-in at the next one.');
    expect(staffDoneWords('grant_opened')).toContain('A different admin must approve it');
    expect(staffDoneWords('grant_already_approved')).toContain('already approved');
    expect(staffDoneWords('removed')).toContain('not active staff');
    expect(staffDoneWords('approved')).toBe('Approved. The role applies now; it reaches their sign-in at the next one.');
    expect(staffDoneWords('approval_recorded')).toContain('still needs');
    expect(staffDoneWords('<b>')).toBeUndefined();
    expect(staffDoneWords('constructor')).toBeUndefined();
    for (const code of ['REMOVE_UNKNOWN', 'APPROVE_UNKNOWN']) expect(staffErrorWords(code)).toMatch(/may or may not.*staff list/s);
    for (const code of ['SAME_APPROVER', 'GRANT_DECIDED', 'GRANT_EXPIRED', 'ELSEWHERE', 'ACCOUNT', 'FORBIDDEN', 'NOT_FOUND', 'RATE', 'CONFLICT', 'INVALID', 'UNAVAILABLE', 'STEP_UP_REQUIRED']) expect(staffErrorWords(code), code).toBeTruthy();
    expect(staffErrorWords(undefined)).toBeUndefined();
    expect(staffErrorWords('constructor')).toMatch(/^Something went wrong/);
  });
});

describe('the staff page and its actions (T-1801)', () => {
  let data: AdminData;
  let errors: typeof Types;
  let linked: (parties: string[]) => AdminData;
  let actor = ADA;
  beforeEach(async () => {
    vi.resetModules();
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
    errors = await import('../data/types.ts');
    const { memoryAdminData } = await import('../data/memory.ts');
    data = memoryAdminData();
    linked = (parties) => memoryAdminData({ ssoLinked: parties });
    actor = ADA;
    vi.doMock('../data/index.ts', () => ({ getAdminData: async () => data }));
    vi.doMock('../ui/actor.ts', async (orig) => ({ ...(await orig<Record<string, unknown>>()), currentActor: async () => actor }));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.doUnmock('../data/index.ts');
    vi.doUnmock('../ui/actor.ts');
  });

  const back = `/institutions/${YESHIVA}/staff`;
  const page = async (sp: Record<string, string> = {}) => renderToStaticMarkup(await (await import('../../app/institutions/[id]/staff/page.tsx')).default({ params: Promise.resolve({ id: YESHIVA }), searchParams: Promise.resolve(sp) }));
  const overview = async () => renderToStaticMarkup(await (await import('../../app/institutions/[id]/page.tsx')).default({ params: Promise.resolve({ id: YESHIVA }), searchParams: Promise.resolve({}) }));
  const send = async (fields: Record<string, string>, prompted = false) => {
    const { POST } = await import('../../app/institutions/[id]/staff/actions/route.ts');
    return POST(new Request(`https://admin.zuz.example${back}/actions`, { method: 'POST', body: new URLSearchParams(fields), headers: prompted ? { [STEP_UP_PROMPT_HEADER]: '1' } : {} }), { params: Promise.resolve({ id: YESHIVA }) });
  };
  const add = { action: 'add', ...typed, partyId: NOA };
  const to = (res: Response) => res.headers.get('location');
  const read = async () => (await data.getInstitution(YESHIVA, actor))!;

  it('adds staff at once, with the phone masked, and removing them says access has ended', async () => {
    expect(to(await send({ ...add, role: 'staff' }))).toBe(`${back}?done=added`);
    const [row] = (await read()).staff;
    expect(row).toMatchObject({ partyId: NOA, role: 'staff', active: true });
    let html = await page();
    expect(html).toContain(row!.phoneMasked);
    expect(html).toContain('Removing ends their access to this institution at once');
    expect(html).toContain('stay signed in');
    const remove = { action: 'remove', partyId: NOA, reason: 'Left the office' };
    expect(to(await send(remove))).toBe(`${back}?done=removed`);
    expect((await read()).staff[0]).toMatchObject({ active: false });
    // Removing someone already removed answers the same.
    expect(to(await send(remove))).toBe(`${back}?done=removed`);
    html = await page();
    expect(html).toContain('removed');
    expect(html).not.toContain('aria-label="Remove');
  });

  it('adds by a pasted party id with the fields the add form has, and asks for the person by phone, name or id (TST-ADM-004)', async () => {
    const form = /<form[^>]*aria-label="Add staff"[\s\S]*?<\/form>/.exec(await page())![0];
    // The search field has no name, so the form sends what it always sent.
    expect([...form.matchAll(/ name="(\w+)"/g)].map((m) => m[1])).toEqual(['action', 'key', 'partyId', 'role', 'reason']);
    expect(to(await send({ action: 'add', key: 'attempt-key-0009', partyId: `  ${NOA.toUpperCase()} `, role: 'staff', reason: 'Runs the office' }))).toBe(`${back}?done=added`);
    expect((await read()).staff[0]).toMatchObject({ partyId: NOA, role: 'staff', active: true });
    expect(staffProblemWords('party')).toContain('by phone or name');
    expect(staffProblemWords('party')).toContain('party id');
  });

  it('opens a grant for finance that the asker cannot approve and another admin can; the institution page counts it', async () => {
    expect(await overview()).not.toContain('waiting for a second admin');
    expect(to(await send(add))).toBe(`${back}?done=grant_opened`);
    // The same press again opens nothing more.
    expect(to(await send(add))).toBe(`${back}?done=grant_opened`);
    const [open] = (await read()).pendingGrants;
    expect((await read()).pendingGrants).toHaveLength(1);
    expect(await overview()).toContain('1 grant(s) waiting for a second admin');
    expect(await overview()).toContain(`href="${back}"`);
    let html = await page();
    expect(html).toContain('A different admin approves it');
    expect(html).not.toContain('value="approve"');
    actor = { ...ADA, subject: ADA.subject.toUpperCase() };
    expect(await page()).not.toContain('value="approve"');
    actor = BEN;
    html = await page();
    expect(html).toContain('value="approve"');
    expect(html).toContain(`value="${open!.id}"`);
    expect(to(await send({ action: 'approve', grantId: open!.id }))).toBe(`${back}?done=approved`);
    expect((await read()).staff[0]).toMatchObject({ partyId: NOA, role: 'finance', active: true });
    expect((await read()).pendingGrants).toEqual([]);
    expect(to(await send({ action: 'approve', grantId: open!.id }))).toBe(`${back}?error=GRANT_DECIDED`);
    // The first press of the add form, answered again after the approval.
    actor = ADA;
    expect(to(await send(add))).toBe(`${back}?done=grant_already_approved`);
  });

  it('refuses the asker and a finance member with the API’s answer, and an expired grant says so', async () => {
    await send(add);
    const [open] = (await read()).pendingGrants;
    expect(to(await send({ action: 'approve', grantId: open!.id }))).toBe(`${back}?error=SAME_APPROVER`);
    actor = FERN;
    expect(to(await send({ action: 'approve', grantId: open!.id }))).toBe(`${back}?error=FORBIDDEN`);
    expect(to(await send({ action: 'remove', partyId: NOA, reason: 'r' }))).toBe(`${back}?error=FORBIDDEN`);
    const html = await page();
    expect(html).not.toContain('aria-label="Add staff"');
    expect(html).not.toContain('value="approve"');
    expect(html).toContain('Only admins');
    actor = BEN;
    vi.setSystemTime(new Date('2026-11-18T09:00:00Z'));
    expect(to(await send({ action: 'approve', grantId: open!.id }))).toBe(`${back}?error=GRANT_EXPIRED`);
  });

  it('warns on the only active admin, and on an open grant for a person who is not active staff', async () => {
    await send({ ...add, role: 'admin' });
    let html = await page();
    expect(html).toContain('not active staff now: approving makes them active');
    actor = BEN;
    await send({ action: 'approve', grantId: (await read()).pendingGrants[0]!.id });
    html = await page();
    expect(html).toContain('only active admin');
    expect(html).not.toContain('not active staff now');
  });

  it('says on the add form and on a lower grant that the only admin’s role would change, and leaves the institution with none', async () => {
    const words = 'leaves the institution with no admin';
    await send({ ...add, role: 'staff' });
    expect(await page()).not.toContain(words);
    await send({ ...add, role: 'admin', key: 'attempt-key-0002' });
    actor = BEN;
    await send({ action: 'approve', grantId: (await read()).pendingGrants[0]!.id });
    const [only] = (await read()).staff;
    let html = await page();
    expect(html).toContain(`${only!.phoneMasked} is the only active admin: adding them here as staff or finance replaces that role and ${words}.`);
    // A grant of the same role changes nothing for them.
    await send({ ...add, role: 'admin', key: 'attempt-key-0005' });
    expect(await page()).not.toContain('approving replaces that role');
    await send({ ...add, key: 'attempt-key-0003', leavesNoAdmin: 'yes' });
    html = await page();
    expect(html).toContain(`This is the only active admin: approving replaces that role and ${words}.`);
    // With a second active admin neither is said.
    await send({ ...add, partyId: OTHER, role: 'admin', key: 'attempt-key-0004' });
    actor = ADA;
    await send({ action: 'approve', grantId: (await read()).pendingGrants.find((g) => g.partyId === OTHER)!.id });
    expect(await page()).not.toContain(words);
  });

  it('never tells a repeat that answers a closed grant as asked', async () => {
    for (const over of [{ status: 'expired' }, { status: 'rejected' }, { expiresAt: NOW.toISOString() }] as Partial<StaffGrantRow>[]) {
      data.assignInstitutionStaff = async () => ({ grant: grant(over) });
      expect(to(await send(add)), JSON.stringify(over)).toBe(`${back}?error=GRANT_CLOSED`);
    }
    expect(await page({ error: 'GRANT_CLOSED' })).toContain('closed without the role being given');
  });

  it('says an approval that does not yet apply the role is recorded', async () => {
    data.approveStaffGrant = async () => ({ applied: false });
    expect(to(await send({ action: 'approve', grantId: grant().id }))).toBe(`${back}?done=approval_recorded`);
    expect(await page({ done: 'approval_recorded' })).toContain('still needs another admin');
  });

  it('answers too many tries as 429 on add, in place, and with its code on remove and approve', async () => {
    const limited = async () => {
      throw new errors.AdminDataError('CONFLICT', 'Slow down', 'rate');
    };
    data.assignInstitutionStaff = data.removeInstitutionStaff = data.approveStaffGrant = limited;
    const res = await send(add);
    expect(res.status).toBe(429);
    expect(await res.text()).toContain('name="key" value="attempt-key-0001"');
    const prompted = await send(add, true);
    expect(prompted.status).toBe(429);
    expect(await prompted.json()).toMatchObject({ detail: staffErrorWords('RATE') });
    expect(to(await send({ action: 'remove', partyId: NOA, reason: 'Left' }))).toBe(`${back}?error=RATE`);
    expect(to(await send({ action: 'approve', grantId: grant().id }))).toBe(`${back}?error=RATE`);
  });

  it('answers too many tries to end a sign-in link in place, so the same press stays reachable (T-2212)', async () => {
    data.unlinkInstitutionStaffSso = async () => {
      throw new errors.AdminDataError('CONFLICT', 'Slow down', 'rate');
    };
    const fields = { action: 'unlink', partyId: NOA, reason: '<b>Left</b>' };
    const res = await send(fields);
    expect([res.status, to(res)]).toEqual([429, null]);
    const html = await res.text();
    expect(html).toContain(staffErrorWords('RATE'));
    expect(html).toContain('<button type="submit">End the link</button>');
    expect(html).toContain(`value="${NOA}"`);
    expect(html).toContain('value="&lt;b&gt;Left&lt;/b&gt;"');
    const prompted = await send(fields, true);
    expect(prompted.status).toBe(429);
    expect(await prompted.json()).toMatchObject({ detail: staffErrorWords('RATE') });
  });

  it('keeps the key and the typed text in the body after a refused or unclear add, and nothing in an address', async () => {
    data.assignInstitutionStaff = async () => {
      throw new errors.StaffOutcomeUnknownError('timeout');
    };
    const res = await send(add);
    expect(res.status).toBe(503);
    expect(res.headers.get('location')).toBeNull();
    expect(res.headers.get('cache-control')).toBe('no-store');
    const html = await res.text();
    expect(html).toContain('may or may not');
    expect(html).not.toMatch(/failed|did not go through/i);
    expect(html).toContain(`action="${back}/actions"`);
    expect(html).toContain('name="action" value="add"');
    expect(html).toContain('name="key" value="attempt-key-0001"');
    expect(html).toContain(`value="${NOA}"`);
    expect(html).toContain('value="finance" selected');
    expect(html).toContain('Signs the transfers');
    const prompted = await send(add, true);
    expect(prompted.status).toBe(503);
    expect(await prompted.json()).toMatchObject({ code: 'OUTCOME_UNKNOWN' });
  });

  it('answers a refused add in place, escaped, with the refusal in words and without the reason or id in it', async () => {
    const reason = '<script>"x"</script>';
    const unknownParty = await send({ ...add, partyId: '01932e5a-0000-7000-8000-00000000dead', reason }, true);
    expect(unknownParty.status).toBe(404);
    const body = JSON.stringify(await unknownParty.json());
    expect(body).not.toContain('dead');
    expect(body).not.toContain('script');
    const invalid = await send({ ...add, partyId: 'noa', reason });
    expect(invalid.status).toBe(422);
    const html = await invalid.text();
    expect(html).toContain('&lt;script&gt;');
    expect(html).not.toContain('<script>');
    expect((await read()).pendingGrants).toEqual([]);
  });

  it('after no clear answer to remove or approve, sends back to the list to look, with a closed code', async () => {
    const lost = async () => {
      throw new errors.StaffOutcomeUnknownError('timeout');
    };
    data.removeInstitutionStaff = lost;
    data.approveStaffGrant = lost;
    expect(to(await send({ action: 'remove', partyId: NOA, reason: 'Left' }))).toBe(`${back}?error=REMOVE_UNKNOWN`);
    expect(to(await send({ action: 'approve', grantId: grant().id }))).toBe(`${back}?error=APPROVE_UNKNOWN`);
    expect(await page({ error: 'REMOVE_UNKNOWN' })).toContain('may or may not');
  });

  it('refuses a remove without a reason or with a bad id before any call, with codes only', async () => {
    let calls = 0;
    data.removeInstitutionStaff = async () => void calls++;
    data.approveStaffGrant = async () => (calls++, { applied: true });
    expect(to(await send({ action: 'remove', partyId: NOA, reason: ' ' }))).toBe(`${back}?problem=reason`);
    expect(to(await send({ action: 'approve', grantId: 'x/../y' }))).toBe(`${back}?error=NOT_FOUND`);
    expect(to(await send({ action: 'nope' }))).toBe(`${back}?error=NOT_FOUND`);
    expect(calls).toBe(0);
    expect(await page({ problem: 'reason' })).toContain(staffProblemWords('reason'));
  });

  /** NOA becomes the institution's only active admin, approved by BEN, who stays the actor. */
  const onlyAdminNoa = async () => {
    await send({ ...add, role: 'admin', key: 'attempt-key-only' });
    actor = BEN;
    await send({ action: 'approve', grantId: (await read()).pendingGrants[0]!.id });
  };
  const BOX = 'name="leavesNoAdmin" value="yes"';
  const boxes = (html: string) => html.split(BOX).length - 1;
  const removeNoa = { action: 'remove', partyId: NOA, reason: 'Left the office' };

  it('TST-INS-020, TST-ADM-001: offers the box on the only admin only, saying what a removal ends, and refuses in words without it (T-2155)', async () => {
    await send({ ...add, partyId: OTHER, role: 'staff', key: 'attempt-key-other' });
    expect(boxes(await page())).toBe(0);
    await onlyAdminNoa();
    let html = await page();
    // One on their row and one on the add form.
    expect(boxes(html)).toBe(2);
    expect(html).toContain('Leave this institution with no admin. Removing ends their access here, the institution sign-in no longer lets them in, and their open grants here end. Their sessions are not ended.');
    expect(html).toContain('their next action for it is refused, the institution sign-in no longer lets them in, and their open grants here end');
    expect(html).not.toContain('does not close an open grant');

    expect(to(await send(removeNoa))).toBe(`${back}?error=LAST_ADMIN`);
    expect((await read()).staff.find((s) => s.partyId === NOA)).toMatchObject({ active: true, role: 'admin' });
    html = await page({ error: 'LAST_ADMIN' });
    expect(html).toContain('only active admin, so nothing changed');
    expect(html).toContain('tick “Leave this institution with no admin”');
    expect(boxes(html)).toBe(2);

    expect(to(await send({ ...removeNoa, leavesNoAdmin: 'yes' }))).toBe(`${back}?done=removed`);
    expect((await read()).staff.find((s) => s.partyId === NOA)).toMatchObject({ active: false });
  });

  it('TST-INS-020: a lower role for the only admin is refused in place with the box, and goes through with it (T-2155)', async () => {
    await onlyAdminNoa();
    for (const role of ['staff', 'finance']) {
      const lower = { ...add, role, key: `attempt-key-${role}` };
      const res = await send(lower);
      expect(res.status, role).toBe(409);
      const html = await res.text();
      expect(html).toContain('only active admin, so nothing changed');
      expect(html).toContain(BOX);
      expect((await send(lower, true)).status).toBe(409);
    }
    expect([(await read()).staff[0]!.role, (await read()).pendingGrants]).toEqual(['admin', []]);
    expect(to(await send({ ...add, role: 'finance', key: 'attempt-key-finance', leavesNoAdmin: 'yes' }))).toBe(`${back}?done=grant_opened`);
    actor = ADA;
    expect(to(await send({ action: 'approve', grantId: (await read()).pendingGrants[0]!.id }))).toBe(`${back}?done=approved`);
    expect((await read()).staff[0]).toMatchObject({ role: 'finance', active: true });
  });

  it('TST-INS-020: gives the only admin the staff role at once with the box (T-2155)', async () => {
    await onlyAdminNoa();
    expect(to(await send({ ...add, role: 'staff', leavesNoAdmin: 'yes' }))).toBe(`${back}?done=added`);
    expect((await read()).staff[0]).toMatchObject({ role: 'staff', active: true });
  });

  it('TST-INS-020: says that a waiting lower grant which did not ask is refused once its person is the only admin (T-2155)', async () => {
    await onlyAdminNoa();
    await send({ ...add, partyId: OTHER, role: 'admin', key: 'attempt-key-second' });
    actor = ADA;
    await send({ action: 'approve', grantId: (await read()).pendingGrants[0]!.id });
    await send({ ...add, key: 'attempt-key-lower' });
    expect(to(await send({ action: 'remove', partyId: OTHER, reason: 'Left' }))).toBe(`${back}?done=removed`);
    actor = BEN;
    const html = await page();
    expect(html).toContain('did not ask to leave the institution with no admin: approving is refused');
    expect(html).not.toContain('approving replaces that role');
    expect(to(await send({ action: 'approve', grantId: (await read()).pendingGrants[0]!.id }))).toBe(`${back}?error=LAST_ADMIN`);
    expect((await read()).staff.find((s) => s.partyId === NOA)).toMatchObject({ role: 'admin' });
  });

  it('after a refusal, offers the box on every active admin, so one the console counts and the API does not can still be asked (T-2155)', async () => {
    await onlyAdminNoa();
    await send({ ...add, partyId: OTHER, role: 'admin', key: 'attempt-key-second' });
    actor = ADA;
    await send({ action: 'approve', grantId: (await read()).pendingGrants[0]!.id });
    expect(boxes(await page())).toBe(0);
    expect(boxes(await page({ error: 'LAST_ADMIN' }))).toBe(3);
  });

  it('keeps the tick in the add form given back after no clear answer (T-2155)', async () => {
    data.assignInstitutionStaff = async () => {
      throw new errors.StaffOutcomeUnknownError('timeout');
    };
    expect(await (await send(add)).text()).not.toContain(BOX);
    expect(await (await send({ ...add, leavesNoAdmin: 'yes' })).text()).toContain(`${BOX} checked`);
  });

  const unlink = { action: 'unlink', partyId: NOA, reason: 'Left the identity provider' };
  const marker = 'institution sign-in linked';

  it('shows the link and End the link to admins on a linked row only, and says what ending does (T-1817)', async () => {
    data = linked([NOA]);
    await send({ ...add, role: 'staff' });
    await send({ ...add, partyId: OTHER, role: 'staff', key: 'attempt-key-0002' });
    let html = await page();
    expect(html.split(marker)).toHaveLength(2);
    expect(html.split('value="unlink"')).toHaveLength(2);
    expect(html).toContain('End the link');
    expect(html).toContain('every session of that person ends');
    expect(html).toContain('still sign in with their passkey while they are staff');
    actor = FERN;
    html = await page();
    expect(html).toContain(marker);
    expect(html).not.toContain('value="unlink"');
    expect(html).not.toContain('End the link');
    expect(html).not.toContain('every session of that person ends');
  });

  it('shows nothing about links where no row has one, whether the field is false or absent (T-1817)', async () => {
    await send({ ...add, role: 'staff' });
    const detail = await read();
    for (const row of [detail.staff[0]!, { ...detail.staff[0]!, ssoLinked: false }]) {
      data.getInstitution = async () => ({ ...detail, staff: [row] });
      const html = await page();
      expect(html).not.toContain(marker);
      expect(html).not.toContain('End the link');
      expect(html).not.toContain('every session of that person ends');
    }
  });

  it('ends the link with its reason and says how many sessions ended, and a repeat says it had already ended (T-1817)', async () => {
    data = linked([NOA]);
    await send({ ...add, role: 'staff' });
    const calls: unknown[][] = [];
    const real = data.unlinkInstitutionStaffSso.bind(data);
    data.unlinkInstitutionStaffSso = async (...args) => (calls.push(args.slice(0, 3)), real(...args));
    expect(to(await send({ ...unlink, reason: ' Left the identity provider ' }))).toBe(`${back}?done=sso_unlinked&sessions=1`);
    expect(calls).toEqual([[YESHIVA, NOA, 'Left the identity provider']]);
    expect((await read()).staff[0]).toMatchObject({ ssoLinked: false, active: true, role: 'staff' });
    expect(await page({ done: 'sso_unlinked', sessions: '1' })).toContain('The institution sign-in link has ended. Sessions ended: 1.');
    expect(await page()).not.toContain('value="unlink"');
    expect(to(await send(unlink))).toBe(`${back}?done=sso_already_ended&sessions=0`);
    expect(await page({ done: 'sso_already_ended', sessions: '0' })).toContain('The link had already ended; sessions were ended again');
  });

  it('holds the reason to 1 to 500 characters before any call (T-1817)', async () => {
    let calls = 0;
    data.unlinkInstitutionStaffSso = async () => (calls++, { unlinked: true, sessionsRevoked: 0 });
    for (const reason of ['', '   ', 'r'.repeat(501)]) expect(to(await send({ ...unlink, reason }))).toBe(`${back}?problem=reason`);
    expect(to(await send({ ...unlink, partyId: 'x/../y' }))).toBe(`${back}?problem=party`);
    expect(calls).toBe(0);
    expect(to(await send({ ...unlink, reason: ` ${'r'.repeat(500)} ` }))).toBe(`${back}?done=sso_unlinked&sessions=0`);
    expect(calls).toBe(1);
  });

  it('answers a refusal to end a link with its closed code: not an admin, no link here (T-1817)', async () => {
    await send({ ...add, role: 'staff' });
    expect(to(await send(unlink))).toBe(`${back}?error=NOT_FOUND`);
    actor = FERN;
    expect(to(await send(unlink))).toBe(`${back}?error=FORBIDDEN`);
  });

  it('after no clear answer to ending a link, keeps the press in the body so it can be made again (T-1817)', async () => {
    data.unlinkInstitutionStaffSso = async () => {
      throw new errors.StaffOutcomeUnknownError('timeout');
    };
    const reason = '<script>"x"</script>';
    const res = await send({ ...unlink, reason });
    expect(res.status).toBe(503);
    expect(res.headers.get('location')).toBeNull();
    expect(res.headers.get('cache-control')).toBe('no-store');
    const html = await res.text();
    expect(html).toContain('may or may not');
    expect(html).not.toMatch(/failed|did not go through/i);
    expect(html).toContain(`action="${back}/actions"`);
    expect(html).toContain('name="action" value="unlink"');
    expect(html).toContain(`name="partyId" value="${NOA}"`);
    expect(html).toContain('&lt;script&gt;');
    expect(html).not.toContain('<script>');
    const prompted = await send(unlink, true);
    expect(prompted.status).toBe(503);
    expect(await prompted.json()).toMatchObject({ code: 'OUTCOME_UNKNOWN' });
  });
});

describe('TST-INS-020: the request that leaves no admin, over HTTP (T-2155)', () => {
  const WHO = { subject: ADA.subject, roles: ['admin'] };
  const member = { partyId: NOA, institutionId: YESHIVA, role: 'admin', active: false, createdAt: '2026-11-01T09:00:00Z' };
  const wire = (payload: object) => ({ id: grant().id, kind: 'staff_grant', subject: 's', status: 'awaiting_second_approval', approvals: 1, requestedBy: ADA.subject, expiresAt: '2026-11-17T09:00:00Z', payload: { institutionId: YESHIVA, partyId: NOA, role: 'finance', reason: 'r', ...payload } });

  async function api(answer: () => Response) {
    const { privateKey } = await generateKeyPair('ES256', { extractable: true });
    const bodies: unknown[] = [];
    const data = httpAdminData({
      apis: { IL: 'https://api-il.zuz.example/v1' },
      signer: await staffSigner(await exportJWK(privateKey), 'admin-1'),
      actor: async () => WHO,
      stepUpToken: async () => 'su',
      fetch: async (_url, init) => {
        bodies.push(init?.body ? JSON.parse(String(init.body)) : undefined);
        return answer();
      },
    });
    return { data, bodies };
  }

  it('sends the field with a removal and an assignment only when asked, and reads it back from a grant', async () => {
    const removal = await api(() => Response.json(member));
    await removal.data.removeInstitutionStaff(YESHIVA, NOA, 'Left', WHO, NOW, true);
    await removal.data.removeInstitutionStaff(YESHIVA, NOA, 'Left', WHO, NOW);
    expect(removal.bodies).toEqual([{ reason: 'Left', leavesNoAdmin: true }, { reason: 'Left' }]);

    let payload: object = { leavesNoAdmin: true };
    const adding = await api(() => Response.json({ grant: wire(payload) }, { status: 201 }));
    const input = { partyId: NOA, role: 'finance' as const, reason: 'r' };
    expect((await adding.data.assignInstitutionStaff(YESHIVA, { ...input, leavesNoAdmin: true }, 'attempt-key-0001', WHO, NOW)).grant).toMatchObject({ leavesNoAdmin: true });
    payload = {};
    expect((await adding.data.assignInstitutionStaff(YESHIVA, input, 'attempt-key-0002', WHO, NOW)).grant).not.toHaveProperty('leavesNoAdmin');
    expect(adding.bodies).toEqual([{ ...input, leavesNoAdmin: true }, input]);
  });

  it('reads the refusal by its reason, and words it', async () => {
    const problem = { type: 'about:blank', title: 'Conflict', status: 409, code: 'IDEMPOTENCY_CONFLICT', detail: 'x', reason: 'last_admin' };
    const { data } = await api(() => Response.json(problem, { status: 409, headers: { 'content-type': 'application/problem+json' } }));
    await expect(data.removeInstitutionStaff(YESHIVA, NOA, 'Left', WHO, NOW)).rejects.toMatchObject({ code: 'CONFLICT', field: 'last_admin' });
    expect(staffRefusal('CONFLICT', 'last_admin')).toBe('LAST_ADMIN');
    expect(staffErrorWords('LAST_ADMIN')).toContain('nothing changed');
  });
});
