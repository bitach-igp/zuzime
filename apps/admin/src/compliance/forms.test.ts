// T-1805 (REQ-CMP-002): logging a complaint and recording a phone opt-out. The forms, the two action routes and the pages,
// against the in-memory and the API data layers. A typed phone number or complaint text travels in a request body only.
import { exportJWK, generateKeyPair } from 'jose';
import { notFound, redirect } from 'next/navigation';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ADMIN_ROLES_HEADER, ADMIN_SUBJECT_HEADER } from '../auth/proxy.ts';
import { staffSigner } from '../auth/staff-token.ts';
import { httpAdminData } from '../data/http.ts';
import { memoryAdminData } from '../data/memory.ts';
import type { AdminData } from '../data/types.ts';
import { gatesFor } from '../providers/release-gates.ts';
import { complaintProblemWords, parseComplaintForm, parseOptOutForm } from './forms.ts';

let seen = new Headers();
let current: AdminData;
vi.mock('next/headers', () => ({ headers: async () => seen, cookies: async () => ({ get: () => undefined, set: () => undefined }) }));
vi.mock('../data/index.ts', () => ({ getAdminData: async () => current }));
vi.mock('../config.ts', () => ({ getConfig: () => ({ ADMIN_BASE_URL: 'https://admin.example' }) }));

const BASE = 'https://admin.example';
const PARTY = '01932e5a-0000-7000-8000-000000000001';
const NOW = new Date('2026-11-10T12:00:30Z');
const PHONE = '+972501234567';
const SECRET_TEXT = 'private-words-of-the-member';
const SECRET_CATEGORY = 'private-category';
const good = { partyId: PARTY, channel: 'phone', category: 'fees', summary: 'Charged twice', escalatedToBank: undefined, receivedAt: '2026-11-09T08:30' };

const as = (roles: string) => void (seen = new Headers({ [ADMIN_SUBJECT_HEADER]: 'staff-1', [ADMIN_ROLES_HEADER]: roles }));
const SAME = { 'sec-fetch-site': 'same-origin' };
const send = async (which: 'complaints' | 'opt-outs', fields: Record<string, string>, headers: Record<string, string> = SAME) => {
  const { POST } = which === 'complaints' ? await import('../../app/compliance/complaints/actions/route.ts') : await import('../../app/compliance/opt-outs/actions/route.ts');
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.append(k, v);
  return POST(new Request(`${BASE}/compliance/${which}/actions`, { method: 'POST', body: f, headers }));
};
const location = (r: Response) => r.headers.get('location') ?? '';
const complaintFields = (over: Record<string, string> = {}) => ({ action: 'log', partyId: PARTY, channel: 'phone', category: SECRET_CATEGORY, summary: SECRET_TEXT, receivedAt: '2026-01-05T08:30', ...over });
const renderComplaints = async (sp: Record<string, string> = {}) => {
  const { default: Page } = await import('../../app/compliance/complaints/page.tsx');
  return renderToStaticMarkup(await Page({ searchParams: Promise.resolve(sp) }));
};
const renderOptOuts = async (sp: Record<string, string> = {}) => {
  const { default: Page } = await import('../../app/compliance/opt-outs/page.tsx');
  return renderToStaticMarkup(await Page({ searchParams: Promise.resolve(sp) }));
};
const optOutsOn = async () => {
  const key = 'phase1.phoneOptOut';
  const [a, b] = [{ subject: 'adm-1', roles: ['admin'] }, { subject: 'adm-2', roles: ['admin'] }];
  for (const g of gatesFor(key)) await current.tickGate(key, g.id, true, a, NOW);
  await current.proposeFlip(key, true, a, NOW);
  await current.approveFlip(key, b, NOW);
};
/** The API data layer over an API that gives this answer to every call. */
const apiAnswering = async (answer: () => Promise<Response>) => {
  const { privateKey } = await generateKeyPair('ES256', { extractable: true });
  const signer = await staffSigner(await exportJWK(privateKey), 'admin-1');
  return httpAdminData({ apis: { IL: 'https://api-il.zuz.example/v1' }, signer, actor: async () => ({ subject: 'staff-1', roles: ['compliance'] }), fetch: async () => answer() });
};
const problem = (status: number, code: string) => async () => Response.json({ type: 'about:blank', title: code, status, code }, { status });

let logs: ReturnType<typeof vi.spyOn>[];
beforeEach(() => {
  current = memoryAdminData();
  as('compliance');
  logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
});
afterEach(() => vi.restoreAllMocks());
const logged = () => JSON.stringify(logs.flatMap((s) => s.mock.calls));

describe('complaint', () => {
  const problems = (over: Partial<Record<keyof typeof good, string | undefined>>) => {
    const r = parseComplaintForm({ ...good, ...over }, NOW);
    return r.ok ? [] : r.problems;
  };

  it('takes a valid back-dated complaint, the received time read as UTC', () => {
    expect(parseComplaintForm({ ...good, partyId: ` ${PARTY.toUpperCase()} `, category: ' fees ', summary: ' one\r\ntwo ', escalatedToBank: 'yes' }, NOW)).toEqual({
      ok: true,
      input: { partyId: PARTY, channel: 'phone', category: 'fees', summary: 'one\ntwo', escalatedToBank: true, openedAt: '2026-11-09T08:30:00.000Z' },
    });
    expect(parseComplaintForm(good, NOW)).toMatchObject({ ok: true, input: { escalatedToBank: false } });
  });

  it('refuses a party id that is not a uuid and an unknown channel', () => {
    expect(problems({ partyId: 'noa' })).toEqual(['party']);
    expect(problems({ partyId: undefined })).toEqual(['party']);
    expect(problems({ channel: 'fax' })).toEqual(['channel']);
  });

  it('refuses blank and over-long fields, at 80 and 1000 characters', () => {
    expect(problems({ category: '  ' })).toEqual(['category']);
    expect(problems({ summary: '  ' })).toEqual(['summary']);
    expect(problems({ category: 'x'.repeat(81) })).toEqual(['category']);
    expect(problems({ summary: 'x'.repeat(1001) })).toEqual(['summary']);
    expect(problems({ category: 'x'.repeat(80), summary: 'x'.repeat(1000) })).toEqual([]);
    // The browser counts a line break as one character and posts two.
    expect(problems({ summary: `${'x'.repeat(498)}\r\n${'x'.repeat(501)}` })).toEqual([]);
  });

  it('refuses a time one minute ahead of now, takes the current minute, and refuses no or an impossible time', () => {
    expect(problems({ receivedAt: '2026-11-10T12:01' })).toEqual(['received_future']);
    expect(problems({ receivedAt: '2026-11-10T12:00' })).toEqual([]);
    for (const receivedAt of [undefined, '', '2026-02-30T10:00', '2026-11-09T24:00', '2026-11-09', 'yesterday', '2026-11-09T08:30+02:00']) expect(problems({ receivedAt }), String(receivedAt)).toEqual(['received']);
  });
});

describe('complaint received long ago', () => {
  const problems = (receivedAt: string) => {
    const r = parseComplaintForm({ ...good, receivedAt }, NOW);
    return r.ok ? [] : r.problems;
  };

  it('refuses a received time more than 10 years back, a mistyped year included, with words of its own', () => {
    expect(problems('2016-11-10T12:01')).toEqual([]);
    for (const at of ['2016-11-10T11:59', '0026-11-09T08:30', '1026-11-09T08:30']) expect(problems(at), at).toEqual(['received_old']);
    expect(complaintProblemWords('received_old')).toContain('more than 10 years ago');
  });
});

describe('opt-out', () => {
  it('takes an international number with spaces, dashes and brackets removed', () => {
    expect(parseOptOutForm(' +972 (50) 123-4567 ')).toEqual({ ok: true, phone: PHONE });
  });

  it('refuses a local number, letters, too many digits and nothing', () => {
    for (const v of ['050-123-4567', '+97250ABC4567', '+9725012345678901', '+0501234567', '', undefined]) expect(parseOptOutForm(v), String(v)).toEqual({ ok: false });
  });
});

describe('the complaint route and page', () => {
  it('logs the complaint and answers 303 with a done code; the list counts from the received time', async () => {
    as('support');
    const r = await send('complaints', complaintFields({ escalatedToBank: 'yes' }));
    expect([r.status, location(r)]).toEqual([303, '/compliance/complaints?done=logged']);
    expect((await current.listComplaints()).find((c) => c.summary === SECRET_TEXT)).toMatchObject({ openedAt: '2026-01-05T08:30:00.000Z', escalatedToBank: true, category: SECRET_CATEGORY });
    expect(await renderComplaints({ done: 'logged' })).toContain('The complaint is logged.');
  });

  it('a received time in the future is refused on the server', async () => {
    const before = (await current.listComplaints()).length;
    const r = await send('complaints', complaintFields({ receivedAt: '2099-01-01T00:00' }));
    expect(location(r)).toBe('/compliance/complaints?problem=received_future');
    expect(await current.listComplaints()).toHaveLength(before);
  });

  it('no redirect, log line or audit row holds a submitted value, refused or not', async () => {
    await optOutsOn();
    const answers = [
      await send('complaints', complaintFields()),
      await send('complaints', complaintFields({ partyId: 'private-party', channel: 'private-channel', receivedAt: 'private-time' })),
      await send('complaints', complaintFields({ action: 'private-action' })),
      await send('opt-outs', { action: 'record', phone: PHONE }),
      await send('opt-outs', { action: 'record', phone: PHONE }),
      await send('opt-outs', { action: 'record', phone: '0501234567' }),
      await send('opt-outs', { action: 'private-action', phone: PHONE }),
    ];
    for (const r of answers) {
      expect(r.status).toBe(303);
      expect(location(r)).toMatch(/^\/compliance\/(complaints|opt-outs)\?(done|error|problem)=[A-Za-z_,]+$/);
      expect(await r.text()).toBe('');
      expect(r.headers.get('set-cookie')).toBeNull();
    }
    const kept = JSON.stringify([answers.map(location), await current.auditLog()]) + logged();
    for (const v of [SECRET_TEXT, SECRET_CATEGORY, 'private-party', 'private-channel', 'private-time', 'private-action', '501234567']) expect(kept).not.toContain(v);
  });

  it('refuses a POST that is not from this console’s own page', async () => {
    await optOutsOn();
    const before = await current.auditLog();
    for (const headers of [{ 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site', origin: BASE }, { origin: 'https://other.example' }, {}] as Record<string, string>[]) {
      for (const r of [await send('complaints', complaintFields(), headers), await send('opt-outs', { action: 'record', phone: PHONE }, headers)]) {
        expect(r.status, JSON.stringify(headers)).toBe(403);
        expect(location(r)).toBe('');
      }
    }
    expect(await current.auditLog()).toEqual(before);
  });

  it('a role without the right gets FORBIDDEN, and the page shows it no form', async () => {
    as('marketing');
    expect(location(await send('complaints', complaintFields()))).toBe('/compliance/complaints?error=FORBIDDEN');
    expect(await renderComplaints()).not.toContain('Log a complaint');
    for (const role of ['support', 'ops', 'finance', 'compliance', 'admin']) {
      as(role);
      expect(await renderComplaints(), role).toContain('Log a complaint');
    }
  });

  it('says the time zone of the received time, on the label', async () => {
    const page = await renderComplaints();
    expect(page).toContain('Received, in UTC');
    expect(page).toContain('type="datetime-local"');
  });

  it('with no clear answer, says to look at the list before sending again and never that nothing was saved', async () => {
    const answers = [async () => Promise.reject(new DOMException('timed out', 'TimeoutError')), problem(500, 'PROVIDER_UNAVAILABLE'), async () => new Response('<html>', { status: 403 }), async () => Response.json({}, { status: 201 })];
    for (const answer of answers) {
      current = await apiAnswering(answer);
      expect(location(await send('complaints', complaintFields()))).toBe('/compliance/complaints?error=OUTCOME_UNKNOWN');
    }
    current = memoryAdminData();
    const page = await renderComplaints({ error: 'OUTCOME_UNKNOWN' });
    expect(page).toContain('Look at the list below before sending it again');
    expect(page).not.toMatch(/nothing was|not saved/i);
  });

  it('a rate limit has its own words', async () => {
    current = await apiAnswering(problem(429, 'RATE_LIMITED'));
    expect(location(await send('complaints', complaintFields()))).toBe('/compliance/complaints?error=RATE_LIMITED');
  });

  it('the largest valid Hebrew complaint stays within the request size of the console (8 192 bytes)', async () => {
    const page = await renderComplaints();
    // The renderer chooses the attribute order, so the tag is found first.
    const tags: string[] = page.match(/<(input|textarea)[^>]*>/g) ?? [];
    const max = (name: string) => Number(/maxLength="(\d+)"/.exec(tags.find((t) => t.includes(`name="${name}"`)) ?? '')?.[1]);
    expect([max('category'), max('summary')]).toEqual([80, 1000]);
    const fields = complaintFields({ channel: 'regulator', escalatedToBank: 'yes', partyId: 'f'.repeat(max('partyId') - 4).replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-'), category: 'א'.repeat(max('category')), summary: 'א'.repeat(max('summary')), receivedAt: '2026-01-05T08:30:00.000' });
    expect(Buffer.byteLength(new URLSearchParams(fields).toString())).toBeLessThan(8192);
    expect(location(await send('complaints', fields))).toBe('/compliance/complaints?done=logged');
  });
});

describe('the opt-out route and page', () => {
  it('says recorded for a new number and already on the list for a known one', async () => {
    await optOutsOn();
    expect(location(await send('opt-outs', { action: 'record', phone: '+972 50-123-4567' }))).toBe('/compliance/opt-outs?done=recorded');
    expect(location(await send('opt-outs', { action: 'record', phone: PHONE }))).toBe('/compliance/opt-outs?done=known');
    expect(await renderOptOuts({ done: 'recorded' })).toContain('Recorded.');
    expect(await renderOptOuts({ done: 'known' })).toContain('Already on the list.');
  });

  it('a refused number is a problem code, put in words', async () => {
    expect(location(await send('opt-outs', { action: 'record', phone: '0501234567' }))).toBe('/compliance/opt-outs?problem=phone');
    await optOutsOn();
    expect(await renderOptOuts({ problem: 'phone' })).toContain('international form');
  });

  it('while the flag is off the page says it is not available, and a post records nothing', async () => {
    const page = await renderOptOuts();
    expect(page).toContain('not available');
    expect(page).not.toContain('<form');
    expect(location(await send('opt-outs', { action: 'record', phone: PHONE }))).toBe('/compliance/opt-outs?error=UNAVAILABLE');
    await optOutsOn();
    expect(await renderOptOuts()).toContain('<form');
  });

  it('a role other than compliance gets no form and FORBIDDEN from the post', async () => {
    await optOutsOn();
    for (const role of ['admin', 'finance', 'support', 'ops']) {
      as(role);
      const page = await renderOptOuts();
      expect(page, role).toContain('Only Zuz compliance records phone opt-outs.');
      expect(page).not.toContain('<form');
      expect(location(await send('opt-outs', { action: 'record', phone: PHONE }))).toBe('/compliance/opt-outs?error=FORBIDDEN');
    }
  });

  it('with no clear answer, says the number may be on the list and that sending again is harmless', async () => {
    current = await apiAnswering(async () => Promise.reject(new DOMException('timed out', 'TimeoutError')));
    expect(location(await send('opt-outs', { action: 'record', phone: PHONE }))).toBe('/compliance/opt-outs?error=OUTCOME_UNKNOWN');
    current = memoryAdminData();
    await optOutsOn();
    const page = await renderOptOuts({ error: 'OUTCOME_UNKNOWN' });
    expect(page).toContain('Send it again: a number already on the list is not added twice.');
    expect(page).not.toMatch(/nothing was/i);
  });

  it('is linked from the compliance page for compliance only', async () => {
    const { default: Page } = await import('../../app/compliance/page.tsx');
    expect(renderToStaticMarkup(await Page())).toContain('href="/compliance/opt-outs"');
    as('admin');
    expect(renderToStaticMarkup(await Page())).not.toContain('/compliance/opt-outs');
  });

  it('the two routes have no GET', async () => {
    for (const m of [await import('../../app/compliance/complaints/actions/route.ts'), await import('../../app/compliance/opt-outs/actions/route.ts')]) expect('GET' in m).toBe(false);
  });
});

/** Reads that fail: no answer at all, a 5xx, too many requests. */
const FAILING_READS: [string, () => Promise<Response>][] = [
  ['no answer', async () => Promise.reject(new TypeError('fetch failed'))],
  ['500', async () => new Response('<html>', { status: 500 })],
  ['429', problem(429, 'RATE_LIMITED')],
];
const alertText = (html: string) => html.replace(/&#x27;/g, "'");

describe('the pages when the read after a write fails', () => {
  it('the complaints page keeps its words, says the list could not be read, and shows no empty list', async () => {
    const cases: [Record<string, string>, string][] = [
      [{ error: 'OUTCOME_UNKNOWN' }, 'may or may not have been saved'],
      [{ error: 'RATE_LIMITED' }, 'Too many tries.'],
      [{ error: 'FORBIDDEN' }, 'Your role cannot log complaints.'],
      [{ error: 'INVALID' }, 'The API refused the entry'],
      [{ error: 'SESSION_ENDED' }, 'Your session has expired.'],
      [{ done: 'logged' }, 'The complaint is logged.'],
      [{ problem: 'party' }, 'Enter the member'],
      [{}, 'Complaints'],
    ];
    for (const [name, answer] of FAILING_READS) {
      current = await apiAnswering(answer);
      for (const [sp, words] of cases) {
        const page = alertText(await renderComplaints(sp));
        expect(page, `${name} ${JSON.stringify(sp)}`).toContain(words);
        expect(page).toContain('The list of complaints could not be read. Reload the page before sending anything again.');
        expect(page).not.toContain('<table');
        expect(page).not.toMatch(/no complaints/i);
        // After an unknown outcome the form waits for the list; otherwise a complaint can still be logged.
        expect(page.includes('<form'), `${name} ${JSON.stringify(sp)}`).toBe(sp['error'] !== 'OUTCOME_UNKNOWN');
      }
      expect(await renderComplaints({ error: 'OUTCOME_UNKNOWN' })).toContain('The form is hidden until the list can be read, so that the same complaint is not logged twice.');
    }
    current = memoryAdminData();
    const read = await renderComplaints({ error: 'OUTCOME_UNKNOWN' });
    expect(read).toContain('<table');
    expect(read).toContain('<form');
    expect(read).not.toContain('could not be read');
  });

  it('the opt-outs page keeps its words and its form', async () => {
    const cases: [Record<string, string>, string][] = [
      [{ error: 'OUTCOME_UNKNOWN' }, 'Send it again'],
      [{ error: 'RATE_LIMITED' }, 'Too many tries.'],
      [{ error: 'FORBIDDEN' }, 'Only Zuz compliance records phone opt-outs.'],
      [{ error: 'UNAVAILABLE' }, 'not available now'],
      [{ error: 'INVALID' }, 'The API refused the number'],
      [{ error: 'SESSION_ENDED' }, 'Your session has expired.'],
      [{ done: 'recorded' }, 'Recorded.'],
      [{ done: 'known' }, 'Already on the list.'],
      [{ problem: 'phone' }, 'international form'],
    ];
    for (const [name, answer] of FAILING_READS) {
      current = await apiAnswering(answer);
      for (const [sp, words] of cases) {
        const page = await renderOptOuts(sp);
        expect(page, `${name} ${JSON.stringify(sp)}`).toContain(words);
        expect(page).toContain('<form');
      }
    }
  });

  it('a redirect or not-found from Next passes through both pages', async () => {
    for (const control of [() => redirect('/auth/sign-in'), () => notFound()]) {
      current = { ...memoryAdminData(), listComplaints: async () => control(), getFlag: async () => control() };
      await expect(renderComplaints()).rejects.toHaveProperty('digest');
      await expect(renderOptOuts()).rejects.toHaveProperty('digest');
    }
  });
});

describe('an ended session', () => {
  it('is said as such by both forms, never as a missing role', async () => {
    current = await apiAnswering(problem(401, 'UNAUTHENTICATED'));
    expect(location(await send('complaints', complaintFields()))).toBe('/compliance/complaints?error=SESSION_ENDED');
    expect(location(await send('opt-outs', { action: 'record', phone: PHONE }))).toBe('/compliance/opt-outs?error=SESSION_ENDED');
    current = memoryAdminData();
    expect(await renderComplaints({ error: 'SESSION_ENDED' })).toContain('Your session has expired. Sign in again.');
    await optOutsOn();
    expect(await renderOptOuts({ error: 'SESSION_ENDED' })).toContain('Your session has expired. Sign in again.');
  });
});
