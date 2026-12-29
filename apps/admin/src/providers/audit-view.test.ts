// T-1637 (TST-ADM-001 a to e): the providers page's flag audit history. A restricted log says so and shows no table, 50 newest rows, the actor links by
// role and id shape, markup is text, and a failing audit read leaves the bindings table alone.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { exportJWK, generateKeyPair } from 'jose';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { staffSigner } from '../auth/staff-token.ts';
import { auditRestricted, httpAdminData } from '../data/http.ts';
import { memoryAdminData } from '../data/memory.ts';
import { AdminDataError, type AdminData } from '../data/types.ts';
import { providerRows } from './bindings.ts';
import { FLAG_AUDIT_LIMIT, flagAuditRows, loadFlagAudit } from './audit-view.ts';

const held = vi.hoisted(() => ({ data: undefined as unknown as AdminData }));
vi.mock('../data/index.ts', () => ({ getAdminData: async () => held.data }));
vi.mock('../config.ts', () => ({ getConfig: () => ({ ADMIN_ENVIRONMENT: 'production' }) }));
vi.mock('../ui/actor.ts', () => ({ currentActor: async () => ({ subject: 'zvi', roles: ['admin'] }) }));

const here = path.dirname(fileURLToPath(import.meta.url));
const page = fs.readFileSync(path.join(here, '../../app/providers/page.tsx'), 'utf8');
const STAFF = '01932e5a-0000-7000-8000-00000000d0a1';
const entry = (over: Partial<Awaited<ReturnType<AdminData['auditLog']>>[number]> = {}) => ({ at: '2026-12-14T08:00:00Z', actor: STAFF, action: 'flag.set', subject: 'wallet.send', detail: 'ramp', ...over });
const viewer = (...roles: string[]) => ({ subject: STAFF, roles });

// A real flagged-empty log: the http data layer's answer to a 403 on /admin/audit (T-1623).
async function restrictedViaHttp() {
  const { privateKey } = await generateKeyPair('ES256', { extractable: true });
  const signer = await staffSigner(await exportJWK(privateKey), 'admin-1');
  const fetchImpl: typeof globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/admin/flags')) return Response.json({ items: [{ key: 'esim.airalo', value: true, default: false, owner: 'o', gates: 'g', money: false, changedAt: '2026-11-01T09:00:00Z' }] });
    if (url.pathname.endsWith('/admin/audit')) return Response.json({ type: 'about:blank', title: 'FORBIDDEN', status: 403, code: 'FORBIDDEN', detail: 'Needs one of: admin, compliance' }, { status: 403, headers: { 'content-type': 'application/problem+json' } });
    return new Response('nope', { status: 500 });
  };
  return httpAdminData({ apis: { IL: 'https://api-il.zuz.example/v1' }, signer, actor: async () => ({ subject: 'zvi', roles: ['support'] }), fetch: fetchImpl }).auditLog();
}

describe('flagAuditRows (a)', () => {
  it('an empty unrestricted log is { restricted: false, rows: [] }', () => {
    expect(flagAuditRows([], viewer('admin'))).toEqual({ restricted: false, rows: [] });
  });

  it('60 entries give the 50 newest, newest first', () => {
    const log = Array.from({ length: 60 }, (_, i) => entry({ at: new Date(Date.UTC(2026, 11, 1, 0, i)).toISOString(), subject: `f${i}` }));
    const v = flagAuditRows(log, viewer('admin'));
    expect(v.rows).toHaveLength(FLAG_AUDIT_LIMIT);
    expect(v.rows[0]?.flag).toBe('f59');
    expect(v.rows[49]?.flag).toBe('f10');
    expect(v.rows[0]?.at).toBe('2026-12-01 02:59');
  });

  it('a log the data layer flagged restricted gives { restricted: true, rows: [] }, even with entries', async () => {
    const mem = memoryAdminData();
    const log = await mem.auditLog();
    expect(auditRestricted(log)).toBe(false);
    const flagged = await restrictedViaHttp();
    expect(auditRestricted(flagged)).toBe(true);
    expect(flagAuditRows(flagged, viewer('support'))).toEqual({ restricted: true, rows: [] });
  });
});

describe('the actor link (b)', () => {
  const href = (roles: string[], actor: string) => flagAuditRows([entry({ actor })], viewer(...roles)).rows[0]?.actorHref;
  it('a staff id links to its audit view for admin and compliance', () => {
    expect(href(['admin'], STAFF)).toBe(`/team/${STAFF}/audit`);
    expect(href(['compliance'], STAFF)).toBe(`/team/${STAFF}/audit`);
  });
  it('is plain text for support, ops and finance', () => {
    for (const r of ['support', 'ops', 'finance']) expect(href([r], STAFF), r).toBeUndefined();
  });
  it('a non-uuid actor is plain text for everyone', () => {
    for (const r of ['admin', 'compliance', 'support']) {
      expect(href([r], 'system'), r).toBeUndefined();
      expect(href([r], 'member-123'), r).toBeUndefined();
    }
  });
});

describe('text only (c)', () => {
  it('markup in a reason and an action stays a string, and the page never injects HTML', () => {
    const v = flagAuditRows([entry({ detail: '<img src=x onerror=alert(1)>', action: '<b>flag.set</b>' })], viewer('admin'));
    expect(v.rows[0]).toMatchObject({ reason: '<img src=x onerror=alert(1)>', action: '<b>flag.set</b>' });
    expect(page).not.toMatch(/dangerouslySetInnerHTML/);
  });
});

describe('the page source (d)', () => {
  it('calls auditLog and auditRestricted-backed loading, and the role line is conditional', () => {
    expect(page).toMatch(/loadFlagAudit\(/);
    expect(page).toContain("audit.kind === 'ok' && audit.restricted ? <p className=\"muted\">{FLAG_AUDIT_RESTRICTED_COPY}");
    expect(page).toContain('FLAG_AUDIT_RESTRICTED_COPY');
    expect(page).not.toContain('Flag audit history is visible to admin and compliance staff.');
    expect(page).toContain('FLAG_AUDIT_UNAVAILABLE_COPY');
  });
});

describe('an audit read that fails (e)', () => {
  it('UNAVAILABLE gives the unavailable state', async () => {
    expect(await loadFlagAudit({ auditLog: async () => { throw new AdminDataError('UNAVAILABLE', 'down'); } }, viewer('admin'))).toEqual({ kind: 'unavailable' });
  });
  it('the rendered page shows the unavailable text and still shows the bindings table', async () => {
    const mem = memoryAdminData();
    held.data = { ...mem, auditLog: async () => { throw new AdminDataError('UNAVAILABLE', 'down'); } };
    const { default: ProvidersPage } = await import('../../app/providers/page.tsx');
    const html = renderToStaticMarkup(await ProvidersPage());
    expect(html).toContain('The flag audit history is not available right now.');
    const bindings = await mem.listBindings();
    expect(bindings.length).toBeGreaterThan(0);
    expect(html).toContain(`<strong>${providerRows(bindings, await mem.listFlags())[0]?.port}</strong>`);
    expect(html).not.toContain('No flag changes recorded.');
  });
  it('a failure that is not a data error still throws', async () => {
    await expect(loadFlagAudit({ auditLog: async () => { throw new Error('boom'); } }, viewer('admin'))).rejects.toThrow('boom');
  });
});
