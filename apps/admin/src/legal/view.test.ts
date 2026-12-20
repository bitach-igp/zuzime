// T-1622 (A08 Legal documents). TST-ADM-001 (a) the form's limits, in code points, each failing field named; (e) a multipart body of 200 000 Hebrew characters per text
// reaches the data layer unchanged through the real route handler; (f) the proposer's own proposal shows no Approve button, a second admin's does; (g) a text
// holding markup is rendered as text. The routes and the page run for real over the in-memory store; only the identity header is faked.
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ADMIN_ROLES_HEADER, ADMIN_SESSION_HEADER, ADMIN_SUBJECT_HEADER } from '../auth/proxy.ts';
import { jerusalem } from '../team/audit-view.ts';
import { memoryAdminData, MEMORY_LEGAL as L, MEMORY_TEAM as M } from '../data/memory.ts';
import { AdminDataError, type AdminActor, type AdminData, type LegalProposalInput } from '../data/types.ts';
import { errorWords, FIELD_WORDS, jerusalemInstant, LEGAL_LIMITS, loadLegal, parseLegalForm, refusalQuery, type LegalFormFields } from './view.ts';

const NOW = new Date('2026-12-15T09:00:00Z');
const HE = 'א';
const ok: LegalFormFields = { docKey: 'terms', titleEn: 'Terms', titleHe: HE, bodyEn: 'Body', bodyHe: HE, material: 'yes', effectiveDate: '2027-03-01', effectiveTime: '10:00' };
const problems = (over: LegalFormFields) => {
  const r = parseLegalForm({ ...ok, ...over }, NOW);
  return r.ok ? [] : r.problems;
};

describe('parseLegalForm: every limit at its maximum parses, one more names its field (TST-ADM-001 a)', () => {
  it('accepts every field at its limit, counting code points as the API does (200 000 Hebrew letters; astral characters count once)', () => {
    const r = parseLegalForm({ ...ok, titleEn: HE.repeat(LEGAL_LIMITS.title), titleHe: '\u{1F600}'.repeat(LEGAL_LIMITS.title), bodyEn: '\u{1F600}'.repeat(LEGAL_LIMITS.body), bodyHe: HE.repeat(LEGAL_LIMITS.body), summaryEn: HE.repeat(LEGAL_LIMITS.summary), summaryHe: HE.repeat(LEGAL_LIMITS.summary) }, NOW);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect([...r.input.body.he]).toHaveLength(200_000);
      expect(r.input.body.he).toBe(HE.repeat(200_000));
      expect(r.input).toMatchObject({ docKey: 'terms', material: true, effectiveAt: '2027-03-01T08:00:00.000Z' });
    }
  });

  it('one more character names exactly that field', () => {
    expect(problems({ titleEn: HE.repeat(201) })).toEqual(['titleEn']);
    expect(problems({ titleHe: HE.repeat(201) })).toEqual(['titleHe']);
    expect(problems({ bodyEn: HE.repeat(200_001) })).toEqual(['bodyEn']);
    expect(problems({ bodyHe: HE.repeat(200_001) })).toEqual(['bodyHe']);
    expect(problems({ summaryEn: HE.repeat(2_001), summaryHe: HE })).toEqual(['summaryEn']);
    expect(problems({ summaryEn: HE, summaryHe: HE.repeat(2_001) })).toEqual(['summaryHe']);
  });

  it('names every failing field at once, and a text of blanks or a missing one is refused', () => {
    expect(problems({ titleEn: ' ', bodyHe: undefined, docKey: 'nope' })).toEqual(['docKey', 'titleEn', 'bodyHe']);
  });

  it('a change summary is both languages or neither; the title takes no line break, the body may', () => {
    expect(parseLegalForm({ ...ok, summaryEn: '', summaryHe: '  ' }, NOW)).toMatchObject({ ok: true });
    expect(problems({ summaryEn: 'Why' })).toEqual(['summaryHe']);
    expect(problems({ titleEn: 'a\nb' })).toEqual(['titleEn']);
    expect(problems({ bodyEn: 'a\r\nb\tc' })).toEqual([]);
    expect(problems({ bodyEn: 'a‮b' })).toEqual(['bodyEn']);
  });

  it('refuses an unknown document key', () => {
    expect(problems({ docKey: 'cookies' })).toEqual(['docKey']);
    expect(problems({ docKey: undefined })).toEqual(['docKey']);
  });

  it('refuses a past effective instant, an impossible date and a missing time; the moment now is allowed', () => {
    expect(problems({ effectiveDate: '2026-12-14' })).toEqual(['effectiveAt']);
    expect(problems({ effectiveDate: '2027-02-30' })).toEqual(['effectiveAt']);
    expect(problems({ effectiveTime: undefined })).toEqual(['effectiveAt']);
    expect(problems({ effectiveDate: '2026-12-15', effectiveTime: '11:00' })).toEqual([]); // 09:00Z is 11:00 in Israel
    expect(problems({ effectiveDate: '2026-12-15', effectiveTime: '10:59' })).toEqual(['effectiveAt']);
  });

  it('reads the date and time as Asia/Jerusalem, summer and winter', () => {
    expect(jerusalemInstant('2027-01-15', '09:30')?.toISOString()).toBe('2027-01-15T07:30:00.000Z');
    expect(jerusalemInstant('2027-07-15', '09:30')?.toISOString()).toBe('2027-07-15T06:30:00.000Z');
  });
});

// ---- route and page ---------------------------------------------------------------------------------------------------------------------

let seen = new Headers();
let current: AdminData;
vi.mock('next/headers', () => ({ headers: async () => seen, cookies: async () => ({ get: () => undefined, set: () => undefined }) }));
vi.mock('../data/index.ts', () => ({ getAdminData: async () => current }));

const as = (subject: string, roles = 'admin') => void (seen = new Headers({ [ADMIN_SUBJECT_HEADER]: subject, [ADMIN_ROLES_HEADER]: roles, [ADMIN_SESSION_HEADER]: 'sess-1' }));
const DANA: AdminActor = { subject: M.danaAdmin, roles: ['admin'] };
const location = (r: Response) => r.headers.get('location') ?? '';
const render = async (searchParams: Record<string, string> = {}) => {
  const { default: LegalPage } = await import('../../app/legal/page.tsx');
  return renderToStaticMarkup(await LegalPage({ searchParams: Promise.resolve(searchParams) }));
};
const multipart = (fields: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.append(k, v);
  return f;
};
const proposeRequest = (fields: Record<string, string>) => new Request('https://admin.example/legal/documents', { method: 'POST', body: multipart(fields) });

beforeEach(() => {
  current = memoryAdminData();
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('the propose route (TST-ADM-001 e)', () => {
  const big = { docKey: 'privacy', titleEn: 'Privacy', titleHe: HE.repeat(200), bodyEn: HE.repeat(200_000), bodyHe: HE.repeat(200_000), summaryEn: 'More', summaryHe: HE.repeat(2_000), material: 'yes', effectiveDate: '2027-03-01', effectiveTime: '10:00' };

  it('a multipart body of 200 000 Hebrew characters per text reaches proposeLegalDocument unchanged', async () => {
    as(M.danaAdmin);
    const calls: LegalProposalInput[] = [];
    const inner = current;
    current = { ...inner, proposeLegalDocument: async (input, by, now) => (calls.push(input), inner.proposeLegalDocument(input, by, now)) };
    const { POST } = await import('../../app/legal/documents/route.ts');
    const body = proposeRequest(big);
    expect(Buffer.byteLength(await body.clone().text())).toBeGreaterThan(800_000); // past the WAF's 8 KB by two orders: this is why the path is exempt
    const r = await POST(body, {});
    expect([r.status, location(r)]).toEqual([303, '/legal?done=proposed']);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body).toEqual({ en: big.bodyEn, he: big.bodyHe });
    expect(calls[0]!.title.he).toBe(big.titleHe);
    expect(calls[0]!.changeSummary).toEqual({ en: 'More', he: big.summaryHe });
    // and the store holds the whole text for the second admin to read
    const listed = await inner.listLegalProposals(DANA);
    expect(listed.proposals.find((p) => p.docKey === 'privacy' && p.body.he.length === 200_000)).toBeDefined();
  });

  it('a refused form goes back with the failing fields and writes nothing; a GET goes to the page', async () => {
    as(M.danaAdmin);
    const { POST, GET } = await import('../../app/legal/documents/route.ts');
    const before = (await current.listLegalProposals(DANA)).proposals.length;
    const r = await POST(proposeRequest({ ...big, bodyEn: HE.repeat(200_001), effectiveDate: '2020-01-01' }), {});
    expect(location(r)).toBe('/legal?problem=bodyEn,effectiveAt');
    expect((await current.listLegalProposals(DANA)).proposals).toHaveLength(before);
    expect([GET().status, GET().headers.get('location')]).toEqual([303, '/legal']);
  });

  it('an API refusal comes back as a code', async () => {
    as(M.eliAdmin, 'finance');
    const { POST } = await import('../../app/legal/documents/route.ts');
    expect(location(await POST(proposeRequest(big), {}))).toBe('/legal?error=FORBIDDEN');
  });
});

describe('the approve route', () => {
  it('a second admin approves and the text is in force; the proposer is refused with a code', async () => {
    // The route reads the real clock; the seeded proposal expires on 2026-12-20, so the clock is pinned an hour after it.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(NOW.getTime() + 3_600_000));
    const { POST } = await import('../../app/legal/documents/[requestId]/approve/route.ts');
    const ctx = { params: Promise.resolve({ requestId: L.eliTerms }) };
    as(M.eliAdmin);
    expect(location(await POST(new Request('https://admin.example/x', { method: 'POST' }), ctx))).toBe('/legal?error=CONFLICT');
    as(M.danaAdmin);
    expect(location(await POST(new Request('https://admin.example/x', { method: 'POST' }), ctx))).toBe('/legal?done=approved');
    expect((await current.listLegalProposals(DANA)).inForce.find((v) => v.docKey === 'terms')?.version).toBe(4);
  });
});

describe('the page', () => {
  it('(f) the proposer\'s own proposal shows no Approve button; a second admin\'s does', async () => {
    as(M.danaAdmin);
    const dana = await render();
    expect(dana).toContain(`data-testid="approve-${L.eliTerms}"`);
    expect(dana).not.toContain(`data-testid="approve-${L.danaPrivacy}"`);
    expect(dana).toContain(`data-testid="approve-off-${L.danaPrivacy}"`);
    as(M.eliAdmin);
    const eli = await render();
    expect(eli).toContain(`data-testid="approve-${L.danaPrivacy}"`);
    expect(eli).not.toContain(`data-testid="approve-${L.eliTerms}"`);
  });

  it('shows the version in force, the whole text of each open proposal, and a propose form that posts multipart to /legal/documents', async () => {
    as(M.danaAdmin);
    const html = await render();
    expect(html).toContain('In force: version 3, Terms of service');
    expect(html).toContain('Section 2. Keep your passkey safe.');
    const propose = /<form [^>]*aria-label="Propose a legal text"[^>]*>/.exec(html)?.[0] ?? '';
    expect(propose).toContain('action="/legal/documents"');
    expect(propose).toContain('method="post"');
    expect(propose.toLowerCase()).toContain('enctype="multipart/form-data"');
    expect(html).toContain(`action="/legal/documents/${L.eliTerms}/approve"`);
  });

  it('(g) a proposal body containing <script> is rendered as text, never as markup', async () => {
    as(M.danaAdmin);
    const evil = '<script>alert(1)</script><img src=x onerror=alert(2)>';
    await current.proposeLegalDocument({ docKey: 'funder', title: { en: 'T', he: 'ת' }, body: { en: evil, he: evil }, material: false, effectiveAt: '2027-03-01T08:00:00.000Z' }, DANA, NOW);
    as(M.eliAdmin);
    const html = await render();
    expect(html).not.toContain('<script');
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
  });

  it('a non-admin sees the refusal in words, not the texts', async () => {
    as(M.noaOps, 'ops');
    const html = await render();
    expect(html).toContain('Only Zuz admins manage the legal documents');
    expect(html).not.toContain('Section 2.');
  });

  it('words a done code, an API code and each failing field', async () => {
    as(M.danaAdmin);
    const html = await render({ done: 'proposed', error: 'CONFLICT', problem: 'bodyHe,effectiveAt' });
    expect(html).toContain('Proposed. A second admin approves');
    expect(html).toContain('cannot approve your own proposal');
    expect(html).toContain('Text (Hebrew): required');
    expect(html).toContain('Effective date and time');
  });
});

describe('T-1633 clock changes, CRLF counting and Israel time on the page (TST-ADM-001 a to e)', () => {
  const iso = (d: string, t: string) => jerusalemInstant(d, t)?.toISOString();
  it('(a) the skipped spring hour is refused and the instants either side are exact', () => {
    expect(jerusalemInstant('2027-03-26', '02:30')).toBeUndefined();
    expect(jerusalemInstant('2027-03-26', '02:00')).toBeUndefined();
    expect(iso('2027-03-26', '01:59')).toBe('2027-03-25T23:59:00.000Z');
    expect(iso('2027-03-26', '03:00')).toBe('2027-03-26T00:00:00.000Z');
    expect(problems({ effectiveDate: '2027-03-26', effectiveTime: '02:30' })).toEqual(['effectiveAt']);
  });
  it('(b) the repeated autumn hour is the first occurrence (summer time)', () => {
    expect(iso('2027-10-31', '01:30')).toBe('2027-10-30T22:30:00.000Z');
    expect(iso('2027-10-31', '00:59')).toBe('2027-10-30T21:59:00.000Z');
    expect(iso('2027-10-31', '02:00')).toBe('2027-10-31T00:00:00.000Z');
  });
  it('(c) CRLF counts as one line break, is handed on as LF, and one more character still fails', () => {
    const lf = (n: number) => 'a\n'.repeat(n / 2);
    for (const [field, max] of [['bodyEn', LEGAL_LIMITS.body], ['summaryEn', LEGAL_LIMITS.summary]] as const) {
      const raw = lf(max).replace(/\n/g, '\r\n');
      expect(raw.length).toBeGreaterThan(max);
      const extra = field === 'summaryEn' ? { summaryHe: HE } : {};
      const r = parseLegalForm({ ...ok, ...extra, [field]: raw }, NOW);
      expect(r.ok).toBe(true);
      if (r.ok) {
        const got = field === 'bodyEn' ? r.input.body.en : r.input.changeSummary!.en;
        expect(got).toBe(lf(max));
        expect(got).not.toContain('\r');
      }
      expect(problems({ ...extra, [field]: raw + 'a' })).toEqual([field]);
    }
    const r = parseLegalForm({ ...ok, bodyHe: 'x\ry\r\nz', summaryEn: 's\r\nt', summaryHe: 'u\rv' }, NOW);
    expect(r.ok && [r.input.body.he, r.input.changeSummary!.en, r.input.changeSummary!.he]).toEqual(['x\ny\nz', 's\nt', 'u\nv']);
  });
  it('(d) jerusalem() shows Israel time and the page uses it without printing UTC', () => {
    expect(jerusalem('2027-10-30T22:30:00.000Z')).toBe('2027-10-31 01:30');
    expect(jerusalem('2027-01-15T07:30:00.000Z')).toBe('2027-01-15 09:30');
    const src = readFileSync(new URL('../../app/legal/page.tsx', import.meta.url), 'utf8');
    expect(src).toContain("from '../../src/team/audit-view.ts'");
    expect(src).not.toContain('UTC');
    expect(src).toContain('Israel time');
  });
  it('(e) winter and summer stay right', () => {
    expect(iso('2027-01-15', '09:30')).toBe('2027-01-15T07:30:00.000Z');
    expect(iso('2027-07-15', '09:30')).toBe('2027-07-15T06:30:00.000Z');
  });
});

describe('T-1634 legal console errors (TST-ADM-001 c to f)', () => {
  const read = (e: unknown) => ({ listLegalProposals: async () => { throw e; } });
  it('(c) loadLegal answers unavailable with the copy, forbidden for a FORBIDDEN, and rethrows a plain Error', async () => {
    expect(await loadLegal(read(new AdminDataError('UNAVAILABLE', 'x')), DANA)).toEqual({ kind: 'unavailable', copy: 'The legal documents are not available right now. Try again shortly.' });
    expect(await loadLegal(read(new AdminDataError('FORBIDDEN', 'x')), DANA)).toMatchObject({ kind: 'forbidden' });
    await expect(loadLegal(read(new Error('boom')), DANA)).rejects.toThrow('boom');
  });
  it('(d) the redirect query names a known field and leaves an unknown one out; the route uses it', async () => {
    expect(`/legal?${refusalQuery(new AdminDataError('INVALID', 'x', 'effectiveAt'))}`).toBe('/legal?error=INVALID&field=effectiveAt');
    expect(`/legal?${refusalQuery(new AdminDataError('INVALID', 'x', 'nope'))}`).toBe('/legal?error=INVALID');
    expect(`/legal?${refusalQuery(new AdminDataError('FORBIDDEN', 'x', 'effectiveAt'))}`).toBe('/legal?error=FORBIDDEN');
    as(M.danaAdmin);
    current = { ...current, proposeLegalDocument: async () => { throw new AdminDataError('INVALID', 'x', 'effectiveAt'); } };
    const { POST } = await import('../../app/legal/documents/route.ts');
    const r = await POST(proposeRequest({ docKey: 'terms', titleEn: 'T', titleHe: HE, bodyEn: 'B', bodyHe: HE, effectiveDate: '2027-03-01', effectiveTime: '10:00' }), {});
    expect(location(r)).toBe('/legal?error=INVALID&field=effectiveAt');
  });
  it('(e) every API field has words, and an unknown field gets the plain INVALID line', async () => {
    for (const f of ['docKey', 'material', 'effectiveAt', 'title', 'body', 'changeSummary']) expect(FIELD_WORDS[f]).toMatch(/^The API refused the /);
    as(M.danaAdmin);
    expect(await render({ error: 'INVALID', field: 'effectiveAt' })).toContain('The API refused the effective date');
    const plain = errorWords('INVALID')!;
    expect(await render({ error: 'INVALID', field: 'nope' })).toContain(plain.slice(0, 40));
    expect(await render({ error: 'INVALID' })).toContain(plain.slice(0, 40));
    expect(await render({ error: 'INVALID', field: 'nope' })).not.toContain('The API refused the effective');
  });
  it('(f) the page renders the unavailable branch, and shows it without the form', async () => {
    const src = readFileSync(new URL('../../app/legal/page.tsx', import.meta.url), 'utf8');
    expect(src).toContain("loaded.kind === 'unavailable'");
    as(M.danaAdmin);
    current = { ...current, listLegalProposals: async () => { throw new AdminDataError('UNAVAILABLE', 'x'); } };
    const html = await render();
    expect(html).toContain('The legal documents are not available right now. Try again shortly.');
    expect(html).not.toContain('Propose a new version');
  });
});
