// T-1496 (A14 Team): the team route handler and page against the data layer, end to end below the HTTP edge. TST-AUTH-011 (d) the invite code is shown once
// and never in a URL, cookie, redirect or log line, a re-render shows none, a replayed approve says it was already shown; (f) the in-memory binding keeps the
// API's two-person and floor rules; (h) the page and route write nothing to the audit chain (the API audits).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { exportJWK, generateKeyPair } from 'jose';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ADMIN_ROLES_HEADER, ADMIN_SESSION_HEADER, ADMIN_SUBJECT_HEADER } from '../auth/proxy.ts';
import { staffSigner } from '../auth/staff-token.ts';
import { httpAdminData, StepUpRequiredError } from '../data/http.ts';
import { memoryAdminData, MEMORY_TEAM as M } from '../data/memory.ts';
import type { AdminActor, AdminData, StaffProposal } from '../data/types.ts';
import { ONE_SHOT_HEADER } from '../ui/one-shot.ts';
import { STEP_UP_ERROR, STEP_UP_PROMPT_HEADER } from '../ui/step-up-copy.ts';

let seen = new Headers();
let current: AdminData;
vi.mock('next/headers', () => ({ headers: async () => seen, cookies: async () => ({ get: () => undefined, set: () => undefined }) }));
vi.mock('../data/index.ts', () => ({ getAdminData: async () => current }));

const BASE = 'https://admin.example';
const as = (subject: string, roles = 'admin') => void (seen = new Headers({ [ADMIN_SUBJECT_HEADER]: subject, [ADMIN_ROLES_HEADER]: roles, [ADMIN_SESSION_HEADER]: 'sess-1' }));
const DANA: AdminActor = { subject: M.danaAdmin, roles: ['admin'] };
const ELI: AdminActor = { subject: M.eliAdmin, roles: ['admin'] };
const KEY = (n: string) => `attempt-key-${n}`;
const form = (fields: Record<string, string | string[]>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) for (const x of Array.isArray(v) ? v : [v]) f.append(k, x);
  return f;
};
const post = async (fields: Record<string, string | string[]>, headers: Record<string, string> = {}) => {
  const { POST } = await import('../../app/team/actions/route.ts');
  return POST(new Request(`${BASE}/team/actions`, { method: 'POST', body: form(fields), headers }), {});
};
const render = async (searchParams: Record<string, string> = {}) => {
  const { default: TeamPage } = await import('../../app/team/page.tsx');
  return renderToStaticMarkup(await TeamPage({ searchParams: Promise.resolve(searchParams) }));
};
const location = (r: Response) => r.headers.get('location') ?? '';
const CODE = /\b[0-9A-Z]{5}-[0-9A-Z]{5}-[0-9A-Z]{5}-[0-9A-Z]{5}-[0-9A-Z]{6}\b/;

let logs: ReturnType<typeof vi.spyOn>[];
beforeEach(() => {
  current = memoryAdminData();
  logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
});
afterEach(() => vi.restoreAllMocks());
const logged = () => JSON.stringify(logs.flatMap((s) => s.mock.calls));

describe('the invite code is shown once (TST-AUTH-011 d)', () => {
  it('an approve from the prompt answers the code in its own body, with no redirect, cookie or URL, and nothing is logged', async () => {
    as(M.danaAdmin);
    const r = await post({ action: 'approve', changeId: M.openInvite, key: KEY('1') }, { [STEP_UP_PROMPT_HEADER]: '1' });
    expect(r.status).toBe(200);
    expect(r.headers.get(ONE_SHOT_HEADER)).toBe('1');
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(r.headers.get('set-cookie')).toBeNull();
    expect(r.headers.get('location')).toBeNull();
    const body = (await r.json()) as { kind: string; code: string; hours: number; change: string };
    expect(body).toMatchObject({ kind: 'invite-code', hours: 72, change: 'invite' });
    expect(body.code).toMatch(CODE);
    expect(logged()).not.toContain(body.code);
    expect([...r.headers.entries()].some(([, v]) => v.includes(body.code))).toBe(false);
  });

  it('re-rendering the page after the approve shows no code, and the change is no longer open', async () => {
    as(M.danaAdmin);
    const before = await render();
    expect(before).toContain(`change-${M.openInvite}`);
    const r = await post({ action: 'approve', changeId: M.openInvite, key: KEY('2') }, { [STEP_UP_PROMPT_HEADER]: '1' });
    const { code } = (await r.json()) as { code: string };
    const after = await render();
    expect(after).not.toContain(code);
    expect(after).not.toMatch(CODE);
    expect(after).not.toContain(`change-${M.openInvite}`);
    expect(after).not.toContain('data-testid="invite-code"');
    // The list the API gives never carries a code either.
    expect(JSON.stringify(await current.listTeam(DANA))).not.toContain(code);
  });

  it('a replayed approve (same approver, any key) says the code was already shown, in words, and carries no code', async () => {
    as(M.danaAdmin);
    const first = await post({ action: 'approve', changeId: M.openInvite, key: KEY('3') }, { [STEP_UP_PROMPT_HEADER]: '1' });
    const { code } = (await first.json()) as { code: string };
    for (const key of [KEY('3'), KEY('other')]) {
      const replay = await post({ action: 'approve', changeId: M.openInvite, key }, { [STEP_UP_PROMPT_HEADER]: '1' });
      expect(replay.status).toBe(303);
      expect(location(replay)).toBe('/team?done=code-shown');
      expect(replay.headers.get(ONE_SHOT_HEADER)).toBeNull();
      expect(await replay.text()).not.toContain(code);
      expect(location(replay)).not.toContain(code);
    }
    const page = await render({ done: 'code-shown' });
    expect(page).toContain('The code was already shown once. Propose a re-enrolment to issue a new one.');
    expect(page).not.toContain(code);
  });

  it('a plain post (script not loaded yet) is answered with a page that holds the code once; a reload shows none', async () => {
    as(M.danaAdmin);
    const r = await post({ action: 'approve', changeId: M.openInvite, key: KEY('4') });
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toContain('text/html');
    expect(r.headers.get('cache-control')).toBe('no-store');
    const html = await r.text();
    const code = CODE.exec(html)![0];
    expect(html).toContain('for 72 hours');
    expect(r.headers.get('set-cookie')).toBeNull();
    expect(await render()).not.toContain(code);
    expect(logged()).not.toContain(code);
  });

  it('a re-enrolment code works for 24 hours; a decision that issues none (a role change) redirects with done=approve', async () => {
    as(M.eliAdmin);
    const proposed = await post({ action: 'propose', kind: 'reenrol', staffId: M.noaOps, key: KEY('5') });
    expect(location(proposed)).toBe('/team?done=proposed');
    const open = (await current.listTeam(ELI)).changes.find((c) => c.change === 'reenrol')!;
    as(M.danaAdmin);
    const r = await post({ action: 'approve', changeId: open.id, key: KEY('6') }, { [STEP_UP_PROMPT_HEADER]: '1' });
    expect(await r.json()).toMatchObject({ kind: 'invite-code', hours: 24, change: 'reenrol' });

    as(M.eliAdmin);
    await post({ action: 'propose', kind: 'roles', staffId: M.noaOps, roles: ['ops', 'support'], key: KEY('7') });
    const roles = (await current.listTeam(ELI)).changes.find((c) => c.change === 'roles')!;
    as(M.danaAdmin);
    const done = await post({ action: 'approve', changeId: roles.id, key: KEY('8') });
    expect(done.status).toBe(303);
    expect(location(done)).toBe('/team?done=approve');
  });

  it('the proposer cannot approve their own change, nor the person it is about; a missing key or change id is refused before the data layer', async () => {
    as(M.eliAdmin);
    expect(location(await post({ action: 'approve', changeId: M.openInvite, key: KEY('9') }))).toBe('/team?error=NOT_DECIDER');
    expect(location(await post({ action: 'approve', changeId: M.openInvite }))).toBe('/team?error=INVALID');
    expect(location(await post({ action: 'approve', key: KEY('9') }))).toBe('/team?error=NOT_FOUND');
    expect(location(await post({ action: 'reject', changeId: M.openInvite, key: KEY('9') }))).toBe('/team?error=INVALID'); // a reason is required
    expect(location(await post({ action: 'reject', changeId: M.openInvite, reason: 'not him', key: KEY('9') }))).toBe('/team?error=NOT_DECIDER');
    as(M.danaAdmin);
    expect(location(await post({ action: 'reject', changeId: M.openInvite, reason: 'not him', key: KEY('10') }))).toBe('/team?done=reject');
    expect((await current.listTeam(DANA)).members.map((m) => m.id)).not.toContain(M.miriamInvited); // a rejected invite removes the invited account
  });
});

describe('the in-memory binding keeps the API rules (TST-AUTH-011 f)', () => {
  it('two people for every change: neither the proposer nor the subject decides it', async () => {
    const data = memoryAdminData();
    const now = new Date('2026-12-15T09:00:00Z');
    const change = await data.proposeTeamChange({ kind: 'remove', staffId: M.noaOps }, KEY('a'), DANA, now);
    await expect(data.decideTeamChange(change.id, 'approve', KEY('b'), DANA, undefined, now)).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'Not permitted' });
    const noa: AdminActor = { subject: M.noaOps, roles: ['admin'] };
    await expect(data.decideTeamChange(change.id, 'approve', KEY('c'), noa, undefined, now)).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'Not permitted' });
    await expect(data.proposeTeamChange({ kind: 'reenrol', staffId: M.noaOps }, KEY('d'), ELI, now)).rejects.toMatchObject({ code: 'CONFLICT' }); // one open change per person
    const done = await data.decideTeamChange(change.id, 'approve', KEY('e'), ELI, undefined, now);
    expect(done.change.status).toBe('approved');
    expect(done.inviteCode).toBeUndefined();
    expect((await data.listTeam(ELI)).members.map((m) => m.id)).not.toContain(M.noaOps);
  });

  it('at least two active admins remain: a removal or an admin drop is refused at proposal, suspension is exempt', async () => {
    const data = memoryAdminData();
    const now = new Date('2026-12-15T09:00:00Z');
    await expect(data.proposeTeamChange({ kind: 'remove', staffId: M.eliAdmin }, KEY('a'), DANA, now)).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'At least two active admins must remain' });
    await expect(data.proposeTeamChange({ kind: 'roles', staffId: M.eliAdmin, roles: ['finance'] }, KEY('b'), DANA, now)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(data.proposeTeamChange({ kind: 'roles', staffId: M.eliAdmin, roles: ['admin', 'ops'] }, KEY('c'), DANA, now)).resolves.toMatchObject({ change: 'roles' });
    const suspended = await data.suspendStaff(M.eliAdmin, 'left the team', KEY('d'), DANA, now);
    expect(suspended.status).toBe('suspended');
    expect((await data.listTeam(DANA)).changes.find((c) => c.change === 'roles')?.status).toBe('awaiting_second_approval'); // Dana's own change stands; Eli proposed none
  });

  it('suspension expires what the suspended person proposed (an unused invite goes with it); an inactive account is not suspended', async () => {
    const data = memoryAdminData();
    const now = new Date('2026-12-15T09:00:00Z');
    expect((await data.listTeam(DANA)).changes.map((c) => c.id)).toContain(M.openInvite); // proposed by Eli
    await data.suspendStaff(M.eliAdmin, 'phone lost', KEY('a'), DANA, now);
    const after = await data.listTeam(DANA);
    expect(after.changes.map((c) => c.id)).not.toContain(M.openInvite);
    expect(after.members.map((m) => m.id)).not.toContain(M.miriamInvited);
    await expect(data.suspendStaff(M.yossiSuspended, 'again', KEY('b'), DANA, now)).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(data.suspendStaff(M.noaOps, '  ', KEY('c'), DANA, now)).rejects.toMatchObject({ code: 'INVALID' });
  });

  it('only admins call it, keys are 8 to 128 characters, a live address is a conflict, a repeated key proposes once', async () => {
    const data = memoryAdminData();
    const now = new Date('2026-12-15T09:00:00Z');
    const finance: AdminActor = { subject: 'fin-1', roles: ['finance'] };
    await expect(data.listTeam(finance)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(data.proposeTeamChange({ kind: 'remove', staffId: M.noaOps }, 'short', DANA, now)).rejects.toMatchObject({ code: 'INVALID' });
    await expect(data.proposeTeamChange({ kind: 'invite', displayName: 'Dana Again', email: 'Dana@zuz.example', roles: ['ops'] }, KEY('a'), ELI, now)).rejects.toMatchObject({ code: 'CONFLICT' });
    const invite: StaffProposal = { kind: 'invite', displayName: 'Rina', email: 'rina@zuz.example', roles: ['support'] };
    const one = await data.proposeTeamChange(invite, KEY('b'), DANA, now);
    expect((await data.proposeTeamChange(invite, KEY('b'), DANA, now)).id).toBe(one.id);
    expect((await data.listTeam(DANA)).changes.filter((c) => c.staffId === one.staffId)).toHaveLength(1);
  });
});

describe('the route handler (T-1496)', () => {
  it('propose goes to the data layer with the form key and the actor; a bad form comes back as field codes, never the e-mail address typed', async () => {
    as(M.danaAdmin);
    const spy = vi.spyOn(current, 'proposeTeamChange');
    const r = await post({ action: 'propose', kind: 'invite', displayName: 'Rina', email: 'rina@zuz.example', roles: ['support', 'ops'], key: KEY('p1') });
    expect(location(r)).toBe('/team?done=proposed');
    expect(spy).toHaveBeenCalledWith({ kind: 'invite', displayName: 'Rina', email: 'rina@zuz.example', roles: ['ops', 'support'] }, KEY('p1'), expect.objectContaining({ subject: M.danaAdmin }), expect.any(Date));
    const bad = await post({ action: 'propose', kind: 'invite', displayName: 'Rina', email: 'secret@nowhere', roles: [], key: KEY('p2') });
    expect(location(bad)).toBe('/team?problem=email,roles');
    expect(location(bad)).not.toContain('secret');
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('suspend needs the confirmation box and a reason, and refuses before the data layer without them', async () => {
    as(M.danaAdmin);
    const spy = vi.spyOn(current, 'suspendStaff');
    expect(location(await post({ action: 'suspend', staffId: M.noaOps, reason: 'x', key: KEY('s1') }))).toBe('/team?error=CONFIRM');
    expect(location(await post({ action: 'suspend', staffId: M.noaOps, confirm: 'yes', key: KEY('s1') }))).toBe('/team?error=INVALID');
    expect(spy).not.toHaveBeenCalled();
    expect(location(await post({ action: 'suspend', staffId: M.noaOps, confirm: 'yes', reason: 'left', key: KEY('s1') }))).toBe('/team?done=suspend');
    expect(spy).toHaveBeenCalledWith(M.noaOps, 'left', KEY('s1'), expect.objectContaining({ subject: M.danaAdmin }), expect.any(Date));
  });

  it('the floor refusal and an unknown action come back as their own codes', async () => {
    as(M.danaAdmin);
    expect(location(await post({ action: 'propose', kind: 'remove', staffId: M.eliAdmin, key: KEY('f1') }))).toBe('/team?error=FLOOR');
    expect(location(await post({ action: 'wipe', key: KEY('f2') }))).toBe('/team?error=INVALID');
  });

  it('a step-up the API asks for is answered to the prompt as 401, and to a plain post as a redirect back with error=STEP_UP_REQUIRED', async () => {
    as(M.danaAdmin);
    current = { ...current, proposeTeamChange: async () => { throw new StepUpRequiredError('Confirm with your passkey'); } };
    const fields = { action: 'propose', kind: 'remove', staffId: M.noaOps, key: KEY('u1') };
    const prompted = await post(fields, { [STEP_UP_PROMPT_HEADER]: '1' });
    expect(prompted.status).toBe(401);
    expect(await prompted.json()).toMatchObject({ code: STEP_UP_ERROR });
    expect(location(await post(fields))).toBe(`/team?error=${STEP_UP_ERROR}`);
  });
});

describe('the API own refusal of a self-approval (T-1496 review)', () => {
  it('over the API binding, the real 403 Not permitted is worded for an admin as "a different admin decides", and for a non-admin as the 403 copy', async () => {
    const { privateKey } = await generateKeyPair('ES256', { extractable: true });
    const signer = await staffSigner(await exportJWK(privateKey), 'admin-1');
    const refusal = () => Response.json({ type: 'about:blank', title: 'Forbidden', status: 403, code: 'FORBIDDEN', detail: 'Not permitted' }, { status: 403, headers: { 'content-type': 'application/problem+json' } });
    const api = (subject: string, roles: string[]) => httpAdminData({ apis: { IL: 'https://api-il.example/v1' }, signer, actor: async () => ({ subject, roles }), fetch: async () => refusal(), stepUpToken: async () => 'su_token' });
    current = api(M.eliAdmin, ['admin']);
    as(M.eliAdmin);
    const own = await post({ action: 'approve', changeId: M.openInvite, key: KEY('r1') });
    expect(location(own)).toBe('/team?error=NOT_DECIDER');
    current = memoryAdminData(); // the page's own list read is not what is refused here
    expect(await render({ error: 'NOT_DECIDER' })).toContain('A different admin, not the proposer or the person concerned, decides this change.');
    current = api(M.eliAdmin, ['admin']);
    expect(location(await post({ action: 'reject', changeId: M.openInvite, reason: 'x', key: KEY('r2') }))).toBe('/team?error=NOT_DECIDER');
    // A proposal refused the same way, or a non-admin's approve, is not a self-approval.
    expect(location(await post({ action: 'propose', kind: 'remove', staffId: M.noaOps, key: KEY('r3') }))).toBe('/team?error=FORBIDDEN');
    current = api('fin-1', ['finance']);
    as('fin-1', 'finance');
    expect(location(await post({ action: 'approve', changeId: M.openInvite, key: KEY('r4') }))).toBe('/team?error=FORBIDDEN');
  });
});

describe('the page', () => {
  it('shows the list, the open change with Approve to a different admin, the invite form with every grantable role, and suspend with a confirmation', async () => {
    as(M.danaAdmin);
    const html = await render();
    expect(html).toContain('Eli Admin');
    expect(html).toContain('e***@zuz.example');
    expect(html).toContain('Approve');
    expect(html).toContain('Suspend now');
    expect(html).toContain('name="confirm"');
    for (const r of ['admin', 'compliance', 'finance', 'ops', 'support']) expect(html).toContain(`name="roles" value="${r}"`);
    // The two seeded admins are at the floor: removing one is off with the reason, and the admin box is locked on in their role form.
    expect(html).toContain(`data-testid="remove-off-${M.eliAdmin}"`);
    expect(html).toContain('At least 2 active admins must remain.');
    expect(html).toContain(`data-testid="admin-locked-${M.eliAdmin}"`);
  });

  it('the proposer sees the open change without Approve; a finance member sees the 403 words and no list', async () => {
    as(M.eliAdmin);
    const html = await render();
    expect(html).toContain('Yours: a different admin decides it.');
    expect(html).not.toContain(`value="${M.openInvite}"`);
    as('fin-1', 'finance');
    const denied = await render();
    expect(denied).toContain('Only Zuz admins manage the team');
    expect(denied).not.toContain('Eli Admin');
  });

  it('shows refusals and problems in words from the redirect codes', async () => {
    as(M.danaAdmin);
    expect(await render({ error: 'FLOOR' })).toContain('At least 2 active admins must remain');
    expect(await render({ problem: 'email,roles' })).toContain('Choose at least one role.');
  });
});

describe('the page writes nothing to the audit chain (TST-ADM-001 h)', () => {
  async function apiBacked() {
    const { privateKey } = await generateKeyPair('ES256', { extractable: true });
    const signer = await staffSigner(await exportJWK(privateKey), 'admin-1');
    const calls: { method: string; path: string; idem: string | null; stepUp: string | null }[] = [];
    const MEMBER = { id: M.noaOps, displayName: 'Noa Ops', emailMasked: 'n***@zuz.example', status: 'active', roles: ['ops'], passkeys: 1 };
    const CHANGE = { id: M.openInvite, staffId: M.miriamInvited, change: 'invite', roles: ['finance'], status: 'approved', proposedBy: M.eliAdmin, expiresAt: '2026-12-20T09:00:00Z' };
    const fetchImpl: typeof globalThis.fetch = async (input, init) => {
      const url = new URL(String(input));
      const h = new Headers(init?.headers);
      const p = url.pathname.replace(/^\/v1/, '');
      calls.push({ method: init?.method ?? 'GET', path: p, idem: h.get('idempotency-key'), stepUp: h.get('x-step-up') });
      if (p === '/admin/team' && (init?.method ?? 'GET') === 'GET') return Response.json({ items: [MEMBER], changes: [] });
      if (p.endsWith('/approve')) return Response.json({ change: CHANGE, inviteCode: 'API00-ISSUED-ONCE0-ABCDE-FGHJKM' }, { headers: { 'cache-control': 'no-store' } });
      if (p.endsWith('/suspensions')) return Response.json({ ...MEMBER, status: 'suspended' });
      return Response.json({ change: { ...CHANGE, status: 'awaiting_second_approval' } }, { status: 201 });
    };
    current = httpAdminData({ apis: { IL: 'https://api-il.example/v1' }, signer, actor: async () => ({ subject: M.danaAdmin, roles: ['admin'] }), fetch: fetchImpl, stepUpToken: async () => 'su_token' });
    return calls;
  }

  it('a full round (list, propose, approve, suspend, render) over the API binding touches only /admin/team routes, and the page never calls the audit log', async () => {
    const calls = await apiBacked();
    as(M.danaAdmin);
    const auditLog = vi.spyOn(current, 'auditLog');
    await post({ action: 'propose', kind: 'reenrol', staffId: M.noaOps, key: KEY('h1') });
    const approved = await post({ action: 'approve', changeId: M.openInvite, key: KEY('h2') }, { [STEP_UP_PROMPT_HEADER]: '1' });
    expect(await approved.json()).toMatchObject({ code: 'API00-ISSUED-ONCE0-ABCDE-FGHJKM' });
    await post({ action: 'suspend', staffId: M.noaOps, confirm: 'yes', reason: 'left', key: KEY('h3') });
    const html = await render();
    expect(html).not.toContain('API00-ISSUED');
    expect(auditLog).not.toHaveBeenCalled();
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(['POST /admin/team/' + M.noaOps + '/reenrolments', `POST /admin/team-changes/${M.openInvite}/approve`, `POST /admin/team/${M.noaOps}/suspensions`, 'GET /admin/team']);
    expect(calls.some((c) => c.path.includes('audit'))).toBe(false);
    // Every write carried the form's key and the step-up; the read carried neither.
    expect(calls.slice(0, 3).map((c) => [c.idem, c.stepUp])).toEqual([[KEY('h1'), 'su_token'], [KEY('h2'), 'su_token'], [KEY('h3'), 'su_token']]);
    expect(calls[3]).toMatchObject({ idem: null, stepUp: null });
    expect(logged()).not.toContain('API00-ISSUED');
  });

  it('the team page and route source never name the audit log', () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
    for (const f of ['app/team/page.tsx', 'app/team/actions/route.ts', 'app/team/InviteCode.tsx', 'src/team/view.ts']) expect(fs.readFileSync(path.join(root, f), 'utf8'), f).not.toMatch(/auditLog\s*\(|\/admin\/audit/);
  });
});

