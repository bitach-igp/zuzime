import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { exportJWK, generateKeyPair } from 'jose';
import { money } from '@zuz/domain';
import { SCOPES } from '@zuz/ports';
import { staffSigner } from '../auth/staff-token.ts';
import { memoryAdminData } from '../data/memory.ts';
import type { AdminActor, AdminData, CustomerRecord } from '../data/types.ts';
import { STEP_UP_PROMPT_HEADER } from '../ui/step-up-copy.ts';
import { customer360, grantDoneWords, grantErrorWords, grantProblemWords, maskEmail, maskPhone, scopePhrase } from './customer360.ts';

const now = new Date('2026-11-01T09:00:00Z');
const COMPLIANCE: AdminActor = { subject: 'cora', roles: ['compliance'] };

vi.mock('next/headers', () => ({ headers: async () => new Headers(), cookies: async () => ({ get: () => undefined }) }));

describe('Customer 360 (T-0901)', () => {
  it('masks contact details and never carries a PAN', async () => {
    const data = memoryAdminData();
    const [first] = await data.searchCustomers('noa');
    const c = await data.getCustomer(first!.partyId);
    const v = customer360(c!, now);
    expect(v.phoneMasked).toBe('•••• 4567');
    expect(v.emailMasked).toBe('n••@example.com');
    expect(JSON.stringify(v)).not.toContain('+972501234567');
    expect(maskPhone('+12125550123')).toBe('•••• 0123');
    expect(maskPhone('junk')).toBe('••••');
    expect(maskEmail(undefined)).toBeUndefined();
  });

  it('summarises balances as the member sees them (available) and with holds added (total), lists only open cases and active grants, and raises flags', async () => {
    const data = memoryAdminData();
    const [noa] = await data.searchCustomers('+97250');
    const c = (await data.getCustomer(noa!.partyId))!;
    c.restrictedUntil = '2026-11-02T00:00:00Z';
    c.cards[0]!.status = 'frozen';
    c.grants.push({ id: 'g-old', clientName: 'Old Bot', scopes: ['balances:read'], createdAt: '2026-09-01T00:00:00Z', revokedAt: '2026-10-01T00:00:00Z' });
    const v = customer360(c, now);
    expect(v.balances).toEqual([
      { id: 'acc-usd', currency: 'USD', available: '$125.50', holds: '$0.00', total: '$125.50' },
      { id: 'acc-ils', currency: 'ILS', available: '₪340.00', holds: '₪25.00', total: '₪365.00' },
    ]);
    expect(v.flags).toEqual(['recovery_hold', 'card_frozen', 'open_case']);
    expect(v.openCases.map((k) => k.id)).toEqual(['case-1']);
    expect(v.activeGrants.map((g) => g.id)).toEqual(['grant-1']);
    expect(v.audit[0]?.action).toBe('card.unfrozen');
  });

  it('carries the risk level only when the record has one (T-1913)', async () => {
    const data = memoryAdminData();
    const [noa] = await data.searchCustomers('noa');
    const c = (await data.getCustomer(noa!.partyId))!;
    expect(customer360(c, now)).not.toHaveProperty('riskTier');
    expect(customer360({ ...c, riskTier: 'trusted' }, now).riskTier).toBe('trusted');
  });

  it('search matches name, phone, email or id and returns summaries only', async () => {
    const data = memoryAdminData();
    expect((await data.searchCustomers('dana@example.com')).map((c) => c.displayName)).toEqual(['Dana Example']);
    expect(await data.searchCustomers('nobody')).toEqual([]);
    expect(Object.keys((await data.searchCustomers(''))[0]!)).not.toContain('accounts');
  });
});

// T-1529: fee authorizations are a read-only section; the holder kind and signer role are shown, the IP and device never.
describe('Customer 360 fee authorizations (T-1529)', () => {
  type Row = CustomerRecord['feeAuthorizations'][number];
  const live: Row = { id: 'fa-2', holderKind: 'member_enrolment', institutionName: 'Yeshivat Example', signerRole: 'member', agreementVersion: 2, fee: money(500n, 'USD'), grantedAt: '2026-10-10T09:00:00Z' };
  const gone: Row = { id: 'fa-1', holderKind: 'institution', institutionName: 'Beit Example', signerRole: 'institution_signatory', agreementVersion: 1, fee: money(0n, 'USD'), grantedAt: '2026-10-05T09:00:00Z', revokedAt: '2026-10-10T09:00:00Z', revocationReason: 'superseded' };
  const noa = async () => {
    const data = memoryAdminData();
    const [first] = await data.searchCustomers('noa');
    return (await data.getCustomer(first!.partyId))!;
  };

  it('C5: maps the rows with the holder, the signer role, the version and the fee, "Live" for no revocation and the reason label otherwise', async () => {
    const c = await noa();
    c.feeAuthorizations = [live, gone, { ...gone, id: 'fa-0', holderKind: 'member_enrolment', signerRole: 'member', revocationReason: 'account_closed' }];
    const v = customer360(c, now);
    expect(v.feeAuthorizations).toEqual([
      { id: 'fa-2', holder: 'Member at Yeshivat Example', signedAs: 'Member', version: 2, fee: '$5.00', granted: '2026-10-10', status: 'Live' },
      { id: 'fa-1', holder: 'Institution Beit Example', signedAs: 'Institution signatory', version: 1, fee: '$0.00', granted: '2026-10-05', status: 'Revoked 2026-10-10 (superseded)' },
      { id: 'fa-0', holder: 'Member at Beit Example', signedAs: 'Member', version: 1, fee: '$0.00', granted: '2026-10-05', status: 'Revoked 2026-10-10 (account closed)' },
    ]);
    expect(JSON.stringify(v.feeAuthorizations)).not.toMatch(/ip|device/i);
  });

  it('C5: the memory data source returns an empty list', async () => {
    const data = memoryAdminData();
    for (const s of await data.searchCustomers('')) expect((await data.getCustomer(s.partyId))!.feeAuthorizations).toEqual([]);
  });

  const renderPage = async (rows: Row[]) => {
    const data = memoryAdminData();
    const [first] = await data.searchCustomers('noa');
    const c = (await data.getCustomer(first!.partyId))!;
    c.feeAuthorizations = rows;
    vi.resetModules();
    vi.doMock('../data/index.ts', () => ({ getAdminData: async () => ({ getCustomer: async () => c }) }));
    vi.doMock('../ui/actor.ts', () => ({ currentActor: async () => COMPLIANCE }));
    const { default: CustomerPage } = await import('../../app/customers/[id]/page.tsx');
    return renderToStaticMarkup(await CustomerPage({ params: Promise.resolve({ id: c.partyId }) }));
  };

  it('C6: the page renders the section with its rows, and the empty state', async () => {
    const html = await renderPage([live, gone]);
    expect(html).toContain('Fee authorizations');
    expect(html).toContain('Member at Yeshivat Example');
    expect(html).toContain('Institution signatory');
    expect(html).toContain('Live');
    expect(html).toContain('Revoked 2026-10-10 (superseded)');
    expect(html).not.toMatch(/IP address|device/i);
    const empty = await renderPage([]);
    expect(empty).toContain('Fee authorizations');
    expect(empty).toMatch(/Fee authorizations<\/h2><p class="muted">None<\/p>/);
  });
});

// T-1876: the assistant grants on Customer 360, and the Revoke form of an active one.
describe('Customer 360 assistant grants (T-1876, TST-AGT-008)', () => {
  type Grant = CustomerRecord['grants'][number];
  const NOA = '01932e5a-0000-7000-8000-000000000001';
  const grant = (id: string, over: Partial<Grant> = {}): Grant => ({ id, clientName: `Bot ${id}`, scopes: ['balances:read'], createdAt: '2026-10-01T09:00:00Z', ...over });
  const noa = async () => (await memoryAdminData().getCustomer(NOA))!;
  const viewOf = async (grants: Grant[], actor?: AdminActor) => customer360({ ...(await noa()), grants }, now, actor);

  it('lists active grants and, apart from them, only the ten most recently revoked, newest revocation first', async () => {
    const revoked = Array.from({ length: 12 }, (_, i) => grant(`r${i + 1}`, { revokedAt: `2026-10-${String(i + 1).padStart(2, '0')}T00:00:00Z` }));
    const v = await viewOf([...revoked, grant('a1'), grant('a2')]);
    expect(v.activeGrants.map((g) => g.id)).toEqual(['a1', 'a2']);
    expect(v.revokedGrants.map((g) => g.id)).toEqual(['r12', 'r11', 'r10', 'r9', 'r8', 'r7', 'r6', 'r5', 'r4', 'r3']);
  });

  it('words the dates: connected on, last used or never, and the day of a revocation', async () => {
    const v = await viewOf([grant('a1', { lastUsedAt: '2026-10-31T20:00:59Z' }), grant('a2'), grant('r1', { revokedAt: '2026-10-15T23:00:00Z' })]);
    expect(v.activeGrants.map((g) => [g.connected, g.lastUsed, g.revoked])).toEqual([
      ['Connected 2026-10-01', 'Last used 2026-10-31 20:00 UTC', undefined],
      ['Connected 2026-10-01', 'Never used', undefined],
    ]);
    expect(v.revokedGrants.map((g) => [g.connected, g.lastUsed, g.revoked])).toEqual([['Connected 2026-10-01', 'Never used', 'Revoked 2026-10-15']]);
  });

  it('says each scope as a phrase, and an unknown scope as its raw text', async () => {
    for (const scope of Object.keys(SCOPES)) expect(scopePhrase(scope), scope).not.toBe(scope);
    expect(new Set(Object.keys(SCOPES).map(scopePhrase)).size).toBe(Object.keys(SCOPES).length);
    for (const raw of ['vault:<b>drain</b>', 'constructor', 'toString']) expect(scopePhrase(raw)).toBe(raw);
    const v = await viewOf([grant('a1', { scopes: ['balances:read', 'card:freeze', 'vault:open'] })]);
    expect(v.activeGrants[0]!.can).toEqual(['See balances', 'Freeze the card', 'vault:open']);
  });

  it('offers the form to compliance and admin only, and on an active grant only', async () => {
    const grants = [grant('a1'), grant('r1', { revokedAt: '2026-10-15T00:00:00Z' })];
    for (const role of ['compliance', 'admin']) {
      const v = await viewOf(grants, { subject: 's', roles: [role] });
      expect([v.activeGrants[0]!.revocable, v.revokedGrants[0]!.revocable], role).toEqual([true, false]);
    }
    expect((await viewOf(grants, { subject: 's', roles: ['support', 'ops', 'finance'] })).activeGrants[0]!.revocable).toBe(false);
    expect((await viewOf(grants)).activeGrants[0]!.revocable).toBe(false);
  });

  const renderPage = async (grants: Grant[], actor: AdminActor, sp?: Record<string, string>) => {
    const record = { ...(await noa()), grants };
    vi.resetModules();
    vi.doMock('../data/index.ts', () => ({ getAdminData: async () => ({ getCustomer: async () => record }) }));
    vi.doMock('../ui/actor.ts', () => ({ currentActor: async () => actor }));
    const { default: CustomerPage } = await import('../../app/customers/[id]/page.tsx');
    return renderToStaticMarkup(await CustomerPage({ params: Promise.resolve({ id: NOA }), ...(sp ? { searchParams: Promise.resolve(sp) } : {}) }));
  };

  it('shows the client name and an unknown scope as text, the dates, and None without a grant', async () => {
    const name = '<a href="https://bot.example">Bot</a>';
    const html = await renderPage([grant('a1', { clientName: name, scopes: ['<img src=x>'] }), grant('r1', { revokedAt: '2026-10-15T00:00:00Z' })], COMPLIANCE);
    expect(html).toContain('&lt;a href=&quot;https://bot.example&quot;&gt;Bot&lt;/a&gt;');
    expect(html).not.toContain('<a href="https://bot.example"');
    expect(html).toContain('&lt;img src=x&gt;');
    expect(html).not.toContain('<img');
    for (const text of ['Connected 2026-10-01', 'Never used', 'Revoked 2026-10-15', 'See balances']) expect(html).toContain(text);
    expect(html.indexOf('bot.example')).toBeLessThan(html.indexOf('Bot r1'));
    expect(await renderPage([], COMPLIANCE)).toMatch(/Assistants<\/h2><p class="muted">None<\/p>/);
  });

  it('the form posts to the grant’s own route with a key, a required reason and tick, and no control named action or method', async () => {
    const html = await renderPage([grant('g/1'), grant('r1', { revokedAt: '2026-10-15T00:00:00Z' })], COMPLIANCE);
    expect(html.match(/<form /g)).toHaveLength(1);
    expect(html).toContain(`action="/customers/${NOA}/grants/g%2F1/revoke"`);
    expect(html).toMatch(/<form[^>]*method="post"/);
    expect(html).toMatch(/<input type="hidden" name="key" value="[0-9a-f-]{36}"\/>/);
    const input = (name: string) => html.match(/<input [^>]*>/g)!.find((tag) => tag.includes(`name="${name}"`));
    for (const attribute of ['maxLength="500"', 'required=""']) expect(input('reason')).toContain(attribute);
    for (const attribute of ['type="checkbox"', 'required=""', 'value="yes"']) expect(input('confirm')).toContain(attribute);
    expect(html).toContain('The assistant loses access at its next call. The member can connect it again.');
    expect(html).not.toMatch(/name="(action|method)"/);
    expect(await renderPage([grant('a1')], { subject: 's', roles: ['support'] })).not.toContain('<form');
  });

  it('puts the result code of the address in words, and ignores a code it does not know', async () => {
    const page = async (sp: Record<string, string>) => renderPage([], COMPLIANCE, sp);
    expect(await page({ done: 'revoked' })).toContain(grantDoneWords('revoked')!);
    expect(await page({ error: 'NOT_FOUND' })).toContain('This grant was already revoked or is not this customer&#x27;s.');
    expect(await page({ error: 'OUTCOME_UNKNOWN' })).toContain(grantErrorWords('OUTCOME_UNKNOWN')!);
    expect(await page({ problem: 'confirm' })).toContain(grantProblemWords('confirm')!);
    const html = await page({ done: 'constructor', error: 'typed by someone', problem: 'toString' });
    expect(html).not.toMatch(/role="(alert|status)"/);
    expect(html).not.toContain('typed by someone');
  });

  it('the memory source marks the grant revoked and adds the audit line, once, for that customer only', async () => {
    const data = memoryAdminData();
    const WHY = 'Member reported it';
    const first = await data.revokeCustomerGrant(NOA, 'grant-1', ` ${WHY} `, 'form-key-1', COMPLIANCE, now);
    expect(first).toEqual({ id: 'grant-1', revokedAt: now.toISOString() });
    expect(await data.revokeCustomerGrant(NOA, 'grant-1', 'again', 'form-key-2', COMPLIANCE, new Date('2026-11-02T00:00:00Z'))).toEqual(first);
    const v = customer360((await data.getCustomer(NOA))!, now, COMPLIANCE);
    expect(v.activeGrants).toEqual([]);
    expect(v.revokedGrants.map((g) => [g.id, g.revoked])).toEqual([['grant-1', 'Revoked 2026-11-01']]);
    expect(v.audit.filter((a) => a.action === 'agent.grant.revoke')).toEqual([{ at: now.toISOString(), actor: 'cora', action: 'agent.grant.revoke', detail: WHY }]);
    expect((await data.auditLog()).filter((a) => a.action === 'agent.grant.revoke').map((a) => a.subject)).toEqual([NOA]);
  });

  it('the memory source keeps the API’s rules: the role, the key, the reason and the customer’s own grant', async () => {
    const data = memoryAdminData();
    const call = (partyId: string, grantId: string, reason: string, key: string, by: AdminActor) => data.revokeCustomerGrant(partyId, grantId, reason, key, by, now);
    await expect(call(NOA, 'grant-1', 'why', 'form-key-1', { subject: 's', roles: ['support', 'ops', 'finance'] })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(call(NOA, 'grant-1', 'why', 'short', COMPLIANCE)).rejects.toMatchObject({ code: 'INVALID' });
    await expect(call(NOA, 'grant-1', ' ', 'form-key-1', COMPLIANCE)).rejects.toMatchObject({ code: 'INVALID' });
    await expect(call(NOA, 'grant-1', 'x'.repeat(501), 'form-key-1', COMPLIANCE)).rejects.toMatchObject({ code: 'INVALID' });
    await expect(call('01932e5a-0000-7000-8000-000000000002', 'grant-1', 'why', 'form-key-1', COMPLIANCE)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(call(NOA, 'grant-nobody', 'why', 'form-key-1', COMPLIANCE)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect((await data.getCustomer(NOA))!.grants[0]!.revokedAt).toBeUndefined();
  });
});

// The route handler runs for real over the real HTTP data source; only the API, the identity and the step-up cookie are faked.
describe('the revoke route (T-1876, TST-AGT-008, TST-AUTH-006)', () => {
  const NOA = '01932e5a-0000-7000-8000-000000000001';
  const GRANT = '01932e5a-0000-7000-8000-00000000a901';
  const WHY = 'Member asked by phone';
  const back = `/customers/${NOA}`;
  let cookie: string | undefined;
  let posts: { path: string; key: string | null; stepUp: string | null; body: unknown }[] = [];
  let answer: () => Promise<Response>;
  const problemOf = (status: number, code: string) => Response.json({ type: 'about:blank', title: code, status, code, detail: code }, { status, headers: { 'content-type': 'application/problem+json' } });

  beforeEach(async () => {
    vi.resetModules();
    cookie = 'su_fresh';
    posts = [];
    answer = async () => Response.json({ id: GRANT, revokedAt: '2026-11-01T09:00:00Z' });
    const fetchImpl: typeof fetch = async (input, init) => {
      const h = new Headers(init?.headers);
      posts.push({ path: new URL(String(input)).pathname.replace(/^\/v1/, ''), key: h.get('idempotency-key'), stepUp: h.get('x-step-up'), body: JSON.parse(String(init?.body)) });
      return h.get('x-step-up') === 'su_fresh' ? answer() : problemOf(401, 'STEP_UP_REQUIRED');
    };
    const { privateKey } = await generateKeyPair('ES256', { extractable: true });
    const { httpAdminData } = await import('../data/http.ts'); // after the reset, so the handler and the data layer share one error class
    const data: AdminData = httpAdminData({ apis: { IL: 'https://api-il.zuz.example/v1' }, signer: await staffSigner(await exportJWK(privateKey), 'admin-1'), actor: async () => COMPLIANCE, fetch: fetchImpl, stepUpToken: async () => cookie });
    vi.doMock('../data/index.ts', () => ({ getAdminData: async () => data }));
    vi.doMock('../ui/actor.ts', async (orig) => ({ ...(await orig<Record<string, unknown>>()), currentActor: async () => COMPLIANCE }));
  });
  afterEach(() => {
    vi.doUnmock('../data/index.ts');
    vi.doUnmock('../ui/actor.ts');
  });

  const fields = { key: 'form-key-1', reason: WHY, confirm: 'yes' };
  const send = async (entries: Record<string, string>, prompted = false) => {
    const { POST } = await import('../../app/customers/[id]/grants/[grantId]/revoke/route.ts');
    const request = new Request(`https://admin.zuz.example${back}/grants/${GRANT}/revoke`, { method: 'POST', body: new URLSearchParams(entries), headers: prompted ? { [STEP_UP_PROMPT_HEADER]: '1' } : {} });
    return POST(request, { params: Promise.resolve({ id: NOA, grantId: GRANT }) });
  };
  const to = (r: Response) => [r.status, r.headers.get('location')];

  it('sends the reason with the form’s key and goes back with a result code that holds no reason', async () => {
    const res = await send(fields);
    expect(to(res)).toEqual([303, `${back}?done=revoked`]);
    expect(posts).toEqual([{ path: `/admin/customers/${NOA}/agent-grants/${GRANT}/revoke`, key: 'form-key-1', stepUp: 'su_fresh', body: { reason: WHY } }]);
  });

  it('sends nothing without the tick, the reason or the form key', async () => {
    for (const [entries, problem] of [
      [{ key: 'form-key-1', reason: WHY }, 'confirm'],
      [{ key: 'form-key-1', confirm: 'yes' }, 'reason'],
      [{ ...fields, reason: '   ' }, 'reason'],
      [{ ...fields, reason: 'x'.repeat(501) }, 'reason'],
      [{ reason: WHY, confirm: 'yes' }, 'form'],
      [{ ...fields, key: 'short' }, 'form'],
      [{ ...fields, key: 'k'.repeat(129) }, 'form'],
    ] as [Record<string, string>, string][]) {
      expect(to(await send(entries)), JSON.stringify(entries).slice(0, 80)).toEqual([303, `${back}?problem=${problem}`]);
    }
    expect(posts).toEqual([]);
  });

  it('asks for the step-up, and the second send carries the same key', async () => {
    cookie = undefined;
    const asked = await send(fields, true);
    expect(asked.status).toBe(401);
    expect(await asked.json()).toMatchObject({ code: 'STEP_UP_REQUIRED' });
    expect(to(await send(fields))).toEqual([303, `${back}?error=STEP_UP_REQUIRED`]);
    cookie = 'su_fresh';
    expect(to(await send(fields, true))).toEqual([303, `${back}?done=revoked`]);
    expect(posts.map((p) => [p.key, p.stepUp])).toEqual([['form-key-1', ''], ['form-key-1', ''], ['form-key-1', 'su_fresh']]);
  });

  it('a refusal goes back with its code, and no answer is never reported as done', async () => {
    for (const [reply, code] of [
      [async () => problemOf(404, 'NOT_FOUND'), 'NOT_FOUND'],
      [async () => problemOf(403, 'FORBIDDEN'), 'FORBIDDEN'],
      [async () => problemOf(401, 'UNAUTHENTICATED'), 'SESSION_ENDED'],
      [async () => problemOf(429, 'RATE_LIMITED'), 'RATE_LIMITED'],
      [async () => problemOf(409, 'IDEMPOTENCY_CONFLICT'), 'CONFLICT'],
      [async () => problemOf(422, 'VALIDATION_FAILED'), 'INVALID'],
      [async () => problemOf(500, 'INTERNAL'), 'OUTCOME_UNKNOWN'],
      [async () => Promise.reject(new TypeError('fetch failed')), 'OUTCOME_UNKNOWN'],
      [async () => Response.json({}), 'OUTCOME_UNKNOWN'],
    ] as const) {
      answer = reply;
      expect(to(await send(fields)), code).toEqual([303, `${back}?error=${code}`]);
      expect(grantErrorWords(code), code).toBeDefined();
    }
  });
});
