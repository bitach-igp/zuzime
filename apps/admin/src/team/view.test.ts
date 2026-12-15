// T-1496 (A14 Team): the view model. TST-AUTH-011 (a), (b), (c), (g): what an admin is offered, what is hidden or disabled with its reason, and the
// roles the invite form offers. The API holds every rule; these are the conveniences in front of it.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { memoryAdminData } from '../data/memory.ts';
import { AdminDataError, type AdminActor, type StaffChangeRow, type StaffMemberRow, type StaffTeam } from '../data/types.ts';
import { visibleAreas } from '../ui/nav.ts';
import { ADMIN_FLOOR, errorCodeOf, errorWords, FORBIDDEN_COPY, GRANTABLE_ROLES, inviteCodePage, inviteCodeShown, loadTeam, parseProposal, teamView, type MemberView } from './view.ts';

const A = '01932e5a-0000-7000-8000-00000000d0a1';
const B = '01932e5a-0000-7000-8000-00000000d0a2';
const C = '01932e5a-0000-7000-8000-00000000d0a3';
const OPS = '01932e5a-0000-7000-8000-00000000d0b1';
const SUSP = '01932e5a-0000-7000-8000-00000000d0c1';
const NEW = '01932e5a-0000-7000-8000-00000000d0e1';
const member = (id: string, displayName: string, roles: StaffMemberRow['roles'], status: StaffMemberRow['status'] = 'active'): StaffMemberRow => ({ id, displayName, emailMasked: `${displayName[0]!.toLowerCase()}***@zuz.example`, status, roles, passkeys: 1 });
const change = (id: string, staffId: string, kind: StaffChangeRow['change'], proposedBy: string, roles?: StaffChangeRow['roles']): StaffChangeRow => ({ id, staffId, change: kind, ...(roles ? { roles } : {}), status: 'awaiting_second_approval', proposedBy, expiresAt: '2026-12-20T09:00:00Z' });
const actor = (subject: string, roles: string[] = ['admin']): AdminActor => ({ subject, roles });
const byId = (members: MemberView[], id: string) => members.find((m) => m.id === id)!;

/** Three active admins, an ops member, a suspended one and an invited one with an open invite; Dana (A) proposed it. */
const team = (over: Partial<StaffTeam> = {}): StaffTeam => ({
  members: [member(A, 'Dana', ['admin']), member(B, 'Eli', ['admin']), member(C, 'Gil', ['admin']), member(OPS, 'Noa', ['ops']), member(SUSP, 'Yossi', ['support'], 'suspended'), member(NEW, 'Miriam', [], 'invited')],
  changes: [change('chg-invite', NEW, 'invite', A, ['finance'])],
  ...over,
});

describe('what an admin is offered (TST-AUTH-011 a)', () => {
  it('an admin sees propose, approve and suspend', () => {
    const v = teamView(team(), actor(B));
    expect(v.canPropose).toBe(true);
    expect(v.changes).toHaveLength(1);
    expect(v.changes[0]).toMatchObject({ who: 'Miriam', proposedBy: 'Dana', label: 'Invite as finance', canDecide: true });
    const ops = byId(v.members, OPS);
    expect(ops.roleChange.allowed && ops.remove.allowed && ops.reenrol.allowed && ops.suspend.allowed).toBe(true);
    expect(ops.reinstate).toMatchObject({ allowed: false });
    expect(byId(v.members, SUSP).reinstate.allowed).toBe(true);
    expect(byId(v.members, SUSP).suspend).toMatchObject({ allowed: false, reason: expect.stringContaining('active') });
  });

  it('a finance-only member does not see /team in the navigation, and the page renders the 403 as "Only Zuz admins manage the team"', async () => {
    expect(visibleAreas(['finance']).map((a) => a.href)).not.toContain('/team');
    expect(visibleAreas(['admin']).map((a) => a.href)).toContain('/team');
    // The API's own answer (the memory binding refuses a non-admin as the API does) becomes the page's words, never an empty list.
    const data = memoryAdminData();
    expect(await loadTeam(data, actor('fin-1', ['finance']))).toEqual({ kind: 'forbidden', copy: 'Only Zuz admins manage the team' });
    expect(FORBIDDEN_COPY).toBe('Only Zuz admins manage the team');
    // Anything else is not swallowed as a 403.
    await expect(loadTeam({ listTeam: async () => { throw new AdminDataError('UNAVAILABLE', 'down'); } }, actor(A))).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  });

  it('a viewer without the admin role is offered no control at all, even if the API were to answer', () => {
    const v = teamView(team(), actor('fin-1', ['finance']));
    expect(v.canPropose).toBe(false);
    expect(v.changes[0]!.canDecide).toBe(false);
    for (const m of v.members) expect([m.roleChange, m.remove, m.reenrol, m.reinstate, m.suspend].every((g) => !g.allowed)).toBe(true);
  });
});

describe('no approval of your own change, or one about you (TST-AUTH-011 b)', () => {
  it('the proposer sees no Approve or Reject on their own change; neither does the person it is about', () => {
    const proposer = teamView(team(), actor(A));
    expect(proposer.changes[0]).toMatchObject({ canDecide: false, why: 'Yours: a different admin decides it.' });
    const about = teamView(team({ changes: [change('chg-remove', B, 'remove', A)] }), actor(B));
    expect(about.changes[0]).toMatchObject({ canDecide: false, why: 'About you: a different admin decides it.' });
    // A third admin may decide both.
    expect(teamView(team({ changes: [change('chg-remove', B, 'remove', A)] }), actor(C)).changes[0]!.canDecide).toBe(true);
  });

  it('a member with an open change cannot be given another: one open change per person', () => {
    const v = teamView(team(), actor(B));
    const invited = byId(v.members, NEW);
    expect(invited.openChange?.id).toBe('chg-invite');
    expect(invited.remove).toMatchObject({ allowed: false, reason: 'A change for this person is already open.' });
    const open = teamView(team({ changes: [change('c2', OPS, 'reenrol', A)] }), actor(B));
    expect(byId(open.members, OPS).roleChange).toMatchObject({ allowed: false, reason: 'A change for this person is already open.' });
  });
});

describe('the two-admin floor (TST-AUTH-012 c)', () => {
  const two = (): StaffTeam => team({ members: [member(A, 'Dana', ['admin']), member(B, 'Eli', ['admin', 'finance']), member(OPS, 'Noa', ['ops'])], changes: [] });

  it('with exactly two active admins, removing one is shown disabled with the reason, and the admin role of a role change is locked on', () => {
    const v = teamView(two(), actor(A));
    expect(v.activeAdmins).toBe(ADMIN_FLOOR);
    const eli = byId(v.members, B);
    expect(eli.remove).toEqual({ allowed: false, reason: 'At least 2 active admins must remain.' });
    expect(eli.adminLocked).toBe(true);
    expect(eli.roleChange.allowed).toBe(true); // other roles can still change
    expect(byId(v.members, OPS).remove.allowed).toBe(true); // the floor is about admins
    expect(byId(v.members, OPS).adminLocked).toBe(false);
  });

  it('suspension is exempt from the floor', () => {
    expect(byId(teamView(two(), actor(A)).members, B).suspend.allowed).toBe(true);
  });

  it('with a third active admin the removal is offered; a suspended admin does not count', () => {
    expect(byId(teamView(team(), actor(A)).members, B).remove.allowed).toBe(true);
    const oneSuspended = team({ members: [...two().members, member(C, 'Gil', ['admin'], 'suspended')], changes: [] });
    const v = teamView(oneSuspended, actor(A));
    expect(v.activeAdmins).toBe(2);
    expect(byId(v.members, B).remove.allowed).toBe(false);
  });

  it('the floor refusal from the API gets its own words, so the page can say why', () => {
    expect(errorCodeOf(new AdminDataError('FORBIDDEN', 'At least two active admins must remain'))).toBe('FLOOR');
    expect(errorCodeOf(new AdminDataError('FORBIDDEN', 'Not permitted'))).toBe('FORBIDDEN');
    expect(errorCodeOf(new AdminDataError('FORBIDDEN', 'Not permitted'), { deciding: true, admin: true })).toBe('NOT_DECIDER');
    expect(errorCodeOf(new AdminDataError('FORBIDDEN', 'Not permitted'), { deciding: true, admin: false })).toBe('FORBIDDEN');
    expect(errorWords('FLOOR')).toContain('At least 2 active admins');
    expect(errorWords('STEP_UP_REQUIRED')).toBeUndefined(); // the prompt words that one
  });
});

describe('the invite form offers the grantable roles from one constant (TST-AUTH-011 g)', () => {
  it('the five roles, once each, mirroring the API constant', () => {
    expect([...GRANTABLE_ROLES]).toEqual(['admin', 'compliance', 'finance', 'ops', 'support']);
    expect(teamView(team(), actor(A)).inviteRoles).toBe(GRANTABLE_ROLES);
    // The API's own list is the source: a change there (T-1488 / T-1494) must be followed here.
    const api = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../api/src/admin/team-handlers.ts'), 'utf8');
    const listed = /export const GRANTABLE_ROLES: readonly string\[\] = \[([^\]]*)\]/.exec(api)?.[1]?.split(',').map((s) => s.trim().replace(/'/g, ''));
    expect(listed).toEqual([...GRANTABLE_ROLES]);
  });

  it('parses an invite: only grantable roles, at least one, a name and an address; the e-mail never goes to a redirect', () => {
    const ok = parseProposal({ kind: 'invite', staffId: undefined, displayName: 'Noa Levi', email: 'noa@zuz.example', roles: ['support', 'admin', 'admin'] });
    expect(ok).toEqual({ ok: true, input: { kind: 'invite', displayName: 'Noa Levi', email: 'noa@zuz.example', roles: ['admin', 'support'] } });
    expect(parseProposal({ kind: 'invite', staffId: undefined, displayName: 'N', email: 'not-an-address', roles: [] })).toEqual({ ok: false, problems: ['email', 'roles'] });
    expect(parseProposal({ kind: 'invite', staffId: undefined, displayName: 'N', email: 'n@zuz.example', roles: ['root'] })).toEqual({ ok: false, problems: ['roles'] });
    expect(parseProposal({ kind: 'roles', staffId: B, displayName: undefined, email: undefined, roles: ['ops'] })).toEqual({ ok: true, input: { kind: 'roles', staffId: B, roles: ['ops'] } });
    expect(parseProposal({ kind: 'remove', staffId: undefined, displayName: undefined, email: undefined, roles: [] })).toEqual({ ok: false, problems: ['person'] });
    expect(parseProposal({ kind: 'reenrol', staffId: B, displayName: undefined, email: undefined, roles: [] })).toEqual({ ok: true, input: { kind: 'reenrol', staffId: B } });
    expect(parseProposal({ kind: 'nope', staffId: B, displayName: undefined, email: undefined, roles: [] })).toEqual({ ok: false, problems: ['kind'] });
  });
});

describe('the one-shot code page (a post before the script loaded)', () => {
  it('holds the code once, escaped, with the hours for an invite or a re-enrolment', () => {
    expect(inviteCodeShown('invite', 'ABCDE-FGHJK').hours).toBe(72);
    expect(inviteCodeShown('reenrol', 'ABCDE-FGHJK').hours).toBe(24);
    const html = inviteCodePage(inviteCodeShown('reenrol', 'A<B>"C'));
    expect(html).toContain('A&#60;B&#62;&#34;C');
    expect(html).not.toContain('A<B>');
    expect(html).toContain('for 24 hours');
  });
});
