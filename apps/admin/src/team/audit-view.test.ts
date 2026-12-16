// T-1626 (TST-ADM-001 a, c, d, e): the staff audit view. The label table covers every action the API writes for a staff subject, the page shows staff and
// actor text as text, a 403 is the role message, a malformed id is a 404 without an API call, and RUN-14 points at the screen.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { memoryAdminData } from '../data/memory.ts';
import { AdminDataError, type AdminData, type StaffAuditRow } from '../data/types.ts';
import { actionLabel, AUDIT_FORBIDDEN_COPY, loadStaffAudit, STAFF_ACTION_LABELS } from './audit-view.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../../../..');
const A = '01932e5a-0000-7000-8000-00000000d0a1';
const B = '01932e5a-0000-7000-8000-00000000d0a2';
const admin = { subject: B, roles: ['admin'] };
const row = (over: Partial<StaffAuditRow> = {}): StaffAuditRow => ({ seq: 2, at: '2026-12-14T08:00:00Z', actorId: B, actorRole: 'admin', action: 'zuz_staff.invited', reason: 'new hire', payload: {}, ...over });
const team = { members: [{ id: A, displayName: 'Dana', emailMasked: 'd***@zuz.example', status: 'active' as const, roles: ['admin' as const], passkeys: 2 }, { id: B, displayName: 'Eli', emailMasked: 'e***@zuz.example', status: 'active' as const, roles: ['admin' as const], passkeys: 1 }], changes: [] };

describe('the label table (TST-ADM-001 a)', () => {
  it('has a plain-English label for every zuz_staff action the API writes, read from the source', () => {
    const files = [...fs.readdirSync(path.join(repo, 'apps/api/src/admin')).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts')).map((f) => path.join(repo, 'apps/api/src/admin', f)), path.join(repo, 'apps/api/src/bootstrap/bootstrap.ts')];
    const written = new Set(files.flatMap((f) => fs.readFileSync(f, 'utf8').match(/zuz_staff\.[a-z_]+/g) ?? []));
    expect(written.size).toBeGreaterThanOrEqual(18);
    for (const a of written) expect(STAFF_ACTION_LABELS[a], a).toBeTruthy();
  });

  it('an unknown action shows raw', () => {
    expect(actionLabel('zuz_staff.invited')).toBe('Invited');
    expect(actionLabel('zuz_staff.something_new')).toBe('zuz_staff.something_new');
  });
});

describe('what the screen loads (TST-ADM-001 d)', () => {
  const data = (over: Partial<Pick<AdminData, 'listTeam' | 'staffAudit' | 'verifyAudit'>> = {}) => ({
    listTeam: vi.fn(async () => team),
    staffAudit: vi.fn(async () => [row()]),
    verifyAudit: vi.fn(async () => ({ ok: true, entries: 5 })),
    ...over,
  });

  it('a malformed id is not found and nothing is asked of the API', async () => {
    const d = data();
    expect(await loadStaffAudit(d, '../etc', admin)).toEqual({ kind: 'notfound' });
    expect(d.listTeam).not.toHaveBeenCalled();
    expect(d.staffAudit).not.toHaveBeenCalled();
    expect(d.verifyAudit).not.toHaveBeenCalled();
  });

  it('a 403 from the API is the role message, not an error', async () => {
    const forbidden = async () => { throw new AdminDataError('FORBIDDEN', 'Not permitted'); };
    expect(await loadStaffAudit(data({ staffAudit: forbidden }), A, admin)).toEqual({ kind: 'forbidden', copy: AUDIT_FORBIDDEN_COPY });
    expect(await loadStaffAudit(data({ verifyAudit: forbidden }), A, admin)).toEqual({ kind: 'forbidden', copy: AUDIT_FORBIDDEN_COPY });
    expect(AUDIT_FORBIDDEN_COPY).toBe('Only admin and compliance staff can read the audit log');
    await expect(loadStaffAudit(data({ staffAudit: async () => { throw new AdminDataError('UNAVAILABLE', 'down'); } }), A, admin)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  });

  it('an id that is on neither the team nor the chain is not found; a removed person with rows is shown by id', async () => {
    expect(await loadStaffAudit(data({ staffAudit: async () => [] }), '01932e5a-0000-7000-8000-00000000ffff', admin)).toEqual({ kind: 'notfound' });
    const gone = await loadStaffAudit(data(), '01932e5a-0000-7000-8000-00000000ffff', admin);
    expect(gone).toMatchObject({ kind: 'ok', view: { name: 'A former team member', status: undefined } });
  });

  it('a compliance viewer, refused the team list but allowed the audit, still sees the rows by id, with no status', async () => {
    const compliance = { subject: 'cmp-1', roles: ['compliance'] };
    const m = memoryAdminData();
    await expect(m.listTeam(compliance)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const r = await loadStaffAudit({ listTeam: m.listTeam, staffAudit: async () => [row({ actorId: B })], verifyAudit: m.verifyAudit }, A, compliance);
    expect(r).toMatchObject({ kind: 'ok', view: { name: A, status: undefined, rows: [{ actor: B }] } });
    // With no rows and no team to say the person exists, it is a 404.
    expect(await loadStaffAudit({ listTeam: m.listTeam, staffAudit: async () => [], verifyAudit: m.verifyAudit }, A, compliance)).toEqual({ kind: 'notfound' });
    // Any other failure of the team list is not swallowed.
    await expect(loadStaffAudit(data({ listTeam: async () => { throw new AdminDataError('UNAVAILABLE', 'down'); } }), A, admin)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  });

  it('rows read newest first with the actor as a name when known, else the id, and the time in Jerusalem', async () => {
    const r = await loadStaffAudit(data({ staffAudit: async () => [row({ seq: 3, actorId: A, at: '2026-12-14T22:30:00Z', action: 'zuz_staff.enrolled' }), row({ seq: 2, actorId: 'system-owner', actorRole: 'bootstrap' })] }), A, admin);
    if (r.kind !== 'ok') throw new Error('expected ok');
    expect(r.view.name).toBe('Dana');
    expect(r.view.rows.map((x) => x.seq)).toEqual([3, 2]);
    expect(r.view.rows[0]).toMatchObject({ actor: 'Dana', label: 'Enrolled', action: 'zuz_staff.enrolled', at: '2026-12-15 00:30' });
    expect(r.view.rows[1]!.actor).toBe('system-owner');
    expect(r.view.verdict).toEqual({ ok: true, entries: 5 });
  });
});

describe('the page (TST-ADM-001 c, d)', () => {
  // One module graph (so AdminDataError is one class); the mocks read what the test last set.
  let current: object = {};
  vi.doMock('../data/index.ts', () => ({ getAdminData: async () => current }));
  vi.doMock('../ui/actor.ts', () => ({ currentActor: async () => admin }));
  const render = async (id: string, d: object) => {
    current = d;
    const { default: Page } = await import('../../app/team/[id]/audit/page.tsx');
    return renderToStaticMarkup(await Page({ params: Promise.resolve({ id }) }));
  };

  it('shows a reason and a payload with markup as text, and the verification answer', async () => {
    const evil = '<img src=x onerror=alert(1)>';
    const html = await render(A, { listTeam: async () => team, staffAudit: async () => [row({ reason: evil, payload: { note: '<script>x</script>' } })], verifyAudit: async () => ({ ok: false, entries: 5, brokenAtSeq: 4 }) });
    expect(html).not.toContain('<img');
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).toContain('&lt;script&gt;x&lt;/script&gt;');
    expect(html).toContain('Dana');
    expect(html).toContain('zuz_staff.invited');
    expect(html).toContain('Verify the chain');
    expect(html).toContain('broken at sequence 4');
  });

  it('a 403 renders the role message', async () => {
    const html = await render(A, { listTeam: async () => team, staffAudit: async () => { throw new AdminDataError('FORBIDDEN', 'x'); }, verifyAudit: async () => ({ ok: true, entries: 0 }) });
    expect(html).toContain('Only admin and compliance staff can read the audit log');
  });

  it('a malformed id is a 404 page and the API is not called', async () => {
    const d = { listTeam: vi.fn(), staffAudit: vi.fn(), verifyAudit: vi.fn() };
    await expect(render('nope', d)).rejects.toMatchObject({ digest: expect.stringContaining('NEXT_HTTP_ERROR_FALLBACK;404') });
    expect(d.listTeam.mock.calls.length + d.staffAudit.mock.calls.length + d.verifyAudit.mock.calls.length).toBe(0);
  });

  it('the in-memory binding serves a staff subject the same way', async () => {
    const m = memoryAdminData();
    await expect(m.staffAudit(A, { subject: 'fin', roles: ['finance'] })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await m.staffAudit(A, admin)).toEqual([]);
    expect(await m.verifyAudit({ subject: 'fin', roles: ['finance'] }).catch((e: AdminDataError) => e.code)).toBe('FORBIDDEN');
    expect(await m.verifyAudit(admin)).toMatchObject({ ok: true });
  });
});

describe('RUN-14 (TST-ADM-001 e)', () => {
  const run = fs.readFileSync(path.join(repo, 'docs/runbooks/RUN-14-zuz-staff-access.md'), 'utf8');
  it('names the screen and no longer says the console has none', () => {
    expect(run).toContain('/team/{id}/audit');
    expect(run).not.toMatch(/console has no screen that lists them/);
    expect(run).not.toMatch(/Follow-up: an audit view/);
    for (const a of ['zuz_staff.invited', 'zuz_staff.reenrolment_issued', 'zuz_staff.passkey_added', 'zuz_staff.suspended', 'zuz_staff.removed', 'zuz_staff.sign_in_failures', 'zuz_staff.founding_issued']) expect(run).toContain(a);
    expect(run).toContain('Verify the chain');
  });
});
