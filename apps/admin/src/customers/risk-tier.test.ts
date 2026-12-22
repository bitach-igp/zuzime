// T-1913 (REQ-ADM-007): a member's risk level in the console. One compliance person proposes a change and a different one approves
// or turns it down. A write with no clear answer is never told as failed, and what was typed is kept.
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { money } from '@zuz/domain';
import { exportJWK, generateKeyPair } from 'jose';
import type * as Types from '../data/types.ts';
import type { AdminData, CustomerRecord, RiskTierProposalRow, RiskTierRecord } from '../data/types.ts';
import { STEP_UP_PROMPT_HEADER } from '../ui/step-up-copy.ts';
import { canDecide, canPropose, canReadRisk, offeredTiers, riskBlockWords, riskDoneWords, riskErrorWords, riskProblemWords } from './risk-tier.ts';

const NOW = new Date('2026-12-22T09:00:00Z');
const MEMBER = '01932e5a-0000-7000-8000-000000000001';
const ID = '01932e5a-0000-7000-8000-00000000ab01';
const CARL = { subject: '01932e5a-0000-7000-8000-00000000ca01', roles: ['compliance'] };
const CORA = { subject: '01932e5a-0000-7000-8000-00000000ca02', roles: ['compliance'] };
const SUE = { subject: 'sup-1', roles: ['support'] };
const FIN = { subject: 'fin-1', roles: ['finance'] };
const ADA = { subject: 'adm-1', roles: ['admin'] };

const open: RiskTierProposalRow = { id: ID, partyId: MEMBER, from: 'standard', to: 'trusted', reason: 'Two clean terms <b>', proposedBy: CARL.subject, status: 'awaiting_second_approval', expiresAt: '2026-12-29T09:00:00.000Z' };
const limit = (ils: bigint, usd: bigint) => ({ ILS: money(ils, 'ILS'), USD: money(usd, 'USD') });
const view: RiskTierRecord = {
  tier: 'standard',
  setBy: CORA.subject,
  setAt: '2026-12-01T10:00:00.000Z',
  reason: 'Identity checked',
  limits: { new: limit(100_000n, 30_000n), standard: limit(500_000n, 150_000n), trusted: limit(9_007_199_254_740_993n, 600_000n) },
  raiseBlockedBy: [],
};

describe('risk level view (T-1913, TST-ADM-007)', () => {
  it('lets compliance propose, and a second compliance person only approve or reject', () => {
    expect([CARL, CORA, SUE, FIN, ADA].map(canPropose)).toEqual([true, true, false, false, false]);
    expect([CARL, CORA, SUE, FIN, ADA].map(canReadRisk)).toEqual([true, true, false, true, true]);
    expect([CARL, CORA, SUE, FIN, ADA].map((a) => canDecide(open, a, NOW))).toEqual([false, true, false, false, false]);
    expect(canDecide(open, { ...CARL, subject: CARL.subject.toUpperCase() }, NOW)).toBe(false);
    expect(canDecide(open, CORA, new Date(open.expiresAt))).toBe(false);
    expect(canDecide({ ...open, status: 'rejected' }, CORA, NOW)).toBe(false);
  });

  it('offers only the lower levels while a raise is blocked, and none for a closed account', () => {
    expect(offeredTiers('standard', [])).toEqual(['new', 'trusted']);
    expect(offeredTiers('standard', ['recovery_hold'])).toEqual(['new']);
    expect(offeredTiers('new', ['kyc_level'])).toEqual([]);
    expect(offeredTiers('standard', ['account_closed'])).toEqual([]);
  });

  it('has words for each code, and an unknown code reads as a general one', () => {
    for (const code of ['account_closed', 'recovery_hold', 'open_alert', 'kyc_level'] as const) expect(riskBlockWords(code)).toMatch(/\w/);
    for (const code of ['proposed', 'approved', 'rejected']) expect(riskDoneWords(code)).toMatch(/\w/);
    for (const code of ['INVALID', 'RATE_LIMITED', 'FEATURE_OFF', 'BLOCKED', 'PROPOSE_CONFLICT', 'PROPOSE_SETTLED', 'PROPOSE_UNKNOWN', 'APPROVE_CONFLICT', 'APPROVE_UNKNOWN', 'APPROVE_NOT_SENT', 'REJECT_CONFLICT', 'REJECT_UNKNOWN', 'REJECT_NOT_SENT', 'REJECT_NOT_APPLIED', 'NOT_OPEN', 'NOT_APPLIED', 'SAME_APPROVER', 'FORBIDDEN', 'NOT_FOUND', 'STEP_UP_REQUIRED']) {
      expect(riskErrorWords(code), code).not.toBe(riskErrorWords('toString'));
    }
    expect(riskErrorWords('toString')).toMatch(/Something went wrong/);
    expect(riskErrorWords(undefined)).toBeUndefined();
    expect(riskDoneWords('toString')).toBeUndefined();
    expect(riskErrorWords('APPROVE_CONFLICT')).toContain('turn it down and propose again');
    for (const p of ['tier', 'reason', 'reason_long'] as const) expect(riskProblemWords(p)).toMatch(/\w/);
  });
});

describe('the risk level page and its actions (T-1913, TST-ADM-007)', () => {
  let types: typeof Types;
  let actor = CARL;
  let record: Partial<CustomerRecord> | undefined;
  let current: RiskTierRecord | undefined;
  let data: Partial<Record<keyof AdminData, ReturnType<typeof vi.fn>>>;

  beforeEach(async () => {
    vi.resetModules();
    vi.useFakeTimers({ toFake: ['Date'], now: NOW });
    types = await import('../data/types.ts');
    actor = CARL;
    record = { partyId: MEMBER, displayName: 'Noa Example', riskTier: 'standard' };
    current = structuredClone(view);
    data = {
      getCustomer: vi.fn(async () => record),
      getRiskTier: vi.fn(async () => current),
      proposeRiskTier: vi.fn(async () => open),
      approveRiskTier: vi.fn(async () => ({ ...open, status: 'approved' })),
      rejectRiskTier: vi.fn(async () => ({ ...open, status: 'rejected' })),
      listRiskTierProposals: vi.fn(async () => [open]),
      listAlerts: vi.fn(async () => []),
    };
    vi.doMock('../data/index.ts', () => ({ getAdminData: async () => data }));
    vi.doMock('../ui/actor.ts', async (orig) => ({ ...(await orig<Record<string, unknown>>()), currentActor: async () => actor }));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.doUnmock('../data/index.ts');
    vi.doUnmock('../ui/actor.ts');
  });

  const back = `/customers/${MEMBER}/risk-tier`;
  const page = async (sp: Record<string, string> = {}) => renderToStaticMarkup(await (await import('../../app/customers/[id]/risk-tier/page.tsx')).default({ params: Promise.resolve({ id: MEMBER }), searchParams: Promise.resolve(sp) }));
  const send = async (fields: Record<string, string>, prompted = false) => {
    const { POST } = await import('../../app/customers/[id]/risk-tier/actions/route.ts');
    return POST(new Request(`https://admin.zuz.example${back}/actions`, { method: 'POST', body: new URLSearchParams(fields), headers: prompted ? { [STEP_UP_PROMPT_HEADER]: '1' } : {} }), { params: Promise.resolve({ id: MEMBER }) });
  };
  const propose = { action: 'propose', tier: 'trusted', reason: 'Typed & "kept"', key: 'form-key-1' };
  const reject = { action: 'reject', requestId: ID, reason: 'Typed & "kept"' };
  const to = (res: Response) => res.headers.get('location');
  const words = async (res: Response) => ((await res.json()) as { detail: string }).detail;

  it('shows the level in force, who set it and why, and the limits in both currencies from bigint', async () => {
    const html = await page();
    for (const text of ['Standard', CORA.subject, '2026-12-01 10:00 UTC', 'Identity checked', '₪1,000.00', '$300.00', '₪5,000.00', '$1,500.00', '₪90,071,992,547,409.93', '$6,000.00']) expect(html).toContain(text);
    expect(html).toContain('the lower of the two');
    expect(html).toContain('for a raise and a lowering alike');
  });

  it('shows both levels, both limits and the reason of an open proposal as text, with the buttons for a second person only', async () => {
    current!.open = open;
    let html = await page();
    expect(html).toContain('a different compliance person has to decide');
    expect(html).not.toContain('aria-label="Approve this change"');
    expect(html).not.toContain('aria-label="Turn this change down"');
    expect(html).not.toContain('aria-label="Propose a change"');
    actor = CORA;
    html = await page();
    expect(html).toContain('Two clean terms &lt;b&gt;');
    expect(html).toContain('2026-12-29 09:00 UTC');
    expect(html).toContain('₪5,000.00 · $1,500.00');
    expect(html).toContain('₪90,071,992,547,409.93 · $6,000.00');
    expect(html).toContain('aria-label="Approve this change"');
    expect(html).toContain('aria-label="Turn this change down"');
    current!.open = { ...open, from: 'new' };
    html = await page();
    expect(html).toContain('turn it down and propose again');
    expect(html).not.toContain('aria-label="Approve this change"');
    expect(html).toContain('aria-label="Turn this change down"');
  });

  it('lists what stops a raise and offers only lower levels; only compliance proposes', async () => {
    current!.raiseBlockedBy = ['recovery_hold', 'open_alert'];
    let html = await page();
    expect(html).toContain(riskBlockWords('recovery_hold'));
    expect(html).toContain(riskBlockWords('open_alert'));
    expect(html).toContain('value="new"');
    expect(html).not.toContain('value="trusted"');
    actor = FIN;
    html = await page();
    expect(html).not.toContain('aria-label="Propose a change"');
  });

  it('is not found while the flag is off, and tells a role that does not read it so', async () => {
    actor = SUE;
    expect(await page()).toContain('not shown to your role');
    expect(data.getRiskTier).not.toHaveBeenCalled();
    record = { partyId: MEMBER, displayName: 'Noa Example' };
    await expect(page()).rejects.toThrow(/NEXT_HTTP_ERROR_FALLBACK;404/);
    actor = CARL;
    record!.riskTier = 'standard';
    current = undefined;
    await expect(page()).rejects.toThrow(/NEXT_HTTP_ERROR_FALLBACK;404/);
  });

  it('proposes with the form key; a replayed proposal that was decided or expired is not told as waiting', async () => {
    expect(to(await send(propose))).toBe(`${back}?done=proposed`);
    expect(data.proposeRiskTier).toHaveBeenCalledWith(MEMBER, { tier: 'trusted', reason: 'Typed & "kept"', key: 'form-key-1' }, CARL, NOW);
    for (const answered of [{ ...open, status: 'expired' }, { ...open, status: 'approved' }, { ...open, expiresAt: NOW.toISOString() }]) {
      data.proposeRiskTier!.mockResolvedValueOnce(answered);
      const res = await send(propose, true);
      expect(await words(res)).toBe(riskErrorWords('PROPOSE_SETTLED'));
    }
  });

  it('keeps what was typed when a proposal is refused or unclear, never in an address', async () => {
    for (const [error, status, said] of [
      [() => new types.RiskTierOutcomeUnknownError('no answer'), 503, riskErrorWords('PROPOSE_UNKNOWN')!],
      [() => new types.AdminDataError('CONFLICT', 'x'), 409, riskErrorWords('PROPOSE_CONFLICT')!],
      [() => new types.RiskTierBlockedError(['open_alert', 'kyc_level'], 'x'), 409, riskBlockWords('open_alert')],
      [() => new types.AdminDataError('CONFLICT', 'x', 'rate'), 429, riskErrorWords('RATE_LIMITED')!],
    ] as [() => Error, number, string][]) {
      data.proposeRiskTier!.mockRejectedValueOnce(error());
      const plain = await send(propose);
      expect([plain.status, to(plain), plain.headers.get('cache-control')]).toEqual([status, null, 'no-store']);
      const html = await plain.text();
      expect(html).toContain('value="Typed &amp; &quot;kept&quot;"');
      expect(html).toContain('value="form-key-1"');
      expect(html).toContain('<option value="trusted" selected>');
      data.proposeRiskTier!.mockRejectedValueOnce(error());
      const prompted = await send(propose, true);
      expect(prompted.status).toBe(status);
      expect(await words(prompted)).toContain(said);
    }
    const bad = await send({ ...propose, reason: ' ' }, true);
    expect([bad.status, data.proposeRiskTier!.mock.calls.length]).toEqual([422, 8]);
    expect(riskErrorWords('PROPOSE_UNKNOWN')).toContain('we do not know');
  });

  it('approves only an open proposal of this member, and never for its proposer', async () => {
    const approve = { action: 'approve', requestId: ID };
    current!.open = open;
    actor = { ...CARL, subject: CARL.subject.toUpperCase() };
    expect(to(await send(approve))).toBe(`${back}?error=SAME_APPROVER`);
    actor = CORA;
    expect(to(await send({ ...approve, requestId: '01932e5a-0000-7000-8000-00000000ab99' }))).toBe(`${back}?error=NOT_OPEN`);
    current!.open = { ...open, expiresAt: NOW.toISOString() };
    expect(to(await send(approve))).toBe(`${back}?error=NOT_OPEN`);
    data.getRiskTier!.mockRejectedValueOnce(new types.AdminDataError('UNAVAILABLE', 'x'));
    expect(to(await send(approve))).toBe(`${back}?error=APPROVE_NOT_SENT`);
    expect(data.approveRiskTier).not.toHaveBeenCalled();
    current!.open = open;
    expect(to(await send(approve))).toBe(`${back}?done=approved`);
    data.approveRiskTier!.mockResolvedValueOnce({ ...open });
    expect(to(await send(approve))).toBe(`${back}?error=NOT_APPLIED`);
    for (const [error, code] of [
      [new types.RiskTierOutcomeUnknownError('x'), 'APPROVE_UNKNOWN'],
      [new types.AdminDataError('CONFLICT', 'x'), 'APPROVE_CONFLICT'],
      [new types.AdminDataError('SAME_APPROVER', 'x'), 'SAME_APPROVER'],
    ] as const) {
      data.approveRiskTier!.mockRejectedValueOnce(error);
      expect(to(await send(approve))).toBe(`${back}?error=${code}`);
    }
    data.approveRiskTier!.mockRejectedValueOnce(new types.RiskTierBlockedError(['recovery_hold'], 'x'));
    const blocked = await send(approve, true);
    expect([blocked.status, await words(blocked)]).toEqual([409, expect.stringContaining(riskBlockWords('recovery_hold'))]);
  });

  it('turns a proposal down with a reason, and keeps the reason when that does not go through', async () => {
    current!.open = open;
    expect(await words(await send(reject, true))).toBe(riskErrorWords('SAME_APPROVER'));
    expect(data.rejectRiskTier).not.toHaveBeenCalled();
    actor = CORA;
    expect(to(await send(reject))).toBe(`${back}?done=rejected`);
    expect(data.rejectRiskTier).toHaveBeenCalledWith(ID, 'Typed & "kept"', CORA, NOW);
    for (const [error, status, code] of [
      [new types.RiskTierOutcomeUnknownError('x'), 503, 'REJECT_UNKNOWN'],
      [new types.AdminDataError('CONFLICT', 'x'), 409, 'REJECT_CONFLICT'],
    ] as const) {
      data.rejectRiskTier!.mockRejectedValueOnce(error);
      const res = await send(reject);
      expect([res.status, to(res)]).toEqual([status, null]);
      const html = await res.text();
      expect(html).toContain('value="Typed &amp; &quot;kept&quot;"');
      expect(html).toContain(`value="${ID}"`);
      expect(html).toContain(riskErrorWords(code)!.replace(/'/g, '&#39;'));
    }
    current = { ...structuredClone(view) };
    const gone = await send(reject);
    expect([gone.status, (await gone.text()).includes('value="Typed &amp; &quot;kept&quot;"')]).toEqual([409, true]);
    data.getRiskTier!.mockRejectedValueOnce(new types.AdminDataError('UNAVAILABLE', 'x'));
    expect(await words(await send(reject, true))).toBe(riskErrorWords('REJECT_NOT_SENT'));
    expect(data.rejectRiskTier).toHaveBeenCalledTimes(3);
    expect((await send({ ...reject, reason: '' }, true)).status).toBe(422);
  });

  it('says the changes are off, and keeps a reason, when a decision finds them off', async () => {
    actor = CORA;
    const off = riskErrorWords('FEATURE_OFF')!;
    const approve = { action: 'approve', requestId: ID };
    const answers = async (fields: Record<string, string>) => {
      const plain = await send(fields);
      expect([plain.status, to(plain)]).toEqual([404, null]);
      const html = await plain.text();
      expect(html).toContain(off);
      const prompted = await send(fields, true);
      expect([prompted.status, await words(prompted)]).toEqual([404, off]);
      return html;
    };
    current = undefined;
    await answers(approve);
    expect(await answers(reject)).toContain('value="Typed &amp; &quot;kept&quot;"');
    expect([data.approveRiskTier!.mock.calls.length, data.rejectRiskTier!.mock.calls.length]).toEqual([0, 0]);
    current = { ...structuredClone(view), open };
    data.approveRiskTier!.mockRejectedValue(new types.AdminDataError('CONFLICT', 'x', 'off'));
    await answers(approve);
  });

  it('words an unconfirmed rejection so that it reads true on the page that answers a plain post', async () => {
    current!.open = open;
    actor = CORA;
    data.rejectRiskTier!.mockResolvedValueOnce({ ...open });
    const res = await send(reject);
    const html = await res.text();
    expect([res.status, to(res)]).toEqual([409, null]);
    expect(html).toContain(riskErrorWords('REJECT_NOT_APPLIED')!);
    expect(html).not.toMatch(/\bbelow\b/);
    expect(riskErrorWords('REJECT_NOT_APPLIED')).toContain('turned down');
  });

  it('answers a read that gets no usable answer as not sent, through the HTTP data source', async () => {
    const { httpAdminData } = await import('../data/http.ts');
    const { staffSigner } = await import('../auth/staff-token.ts');
    const { privateKey } = await generateKeyPair('ES256', { extractable: true });
    const signer = await staffSigner(await exportJWK(privateKey), 'admin-1');
    actor = CORA;
    for (const answer of [async () => Promise.reject(new TypeError('fetch failed')), async () => new Response('<html>', { status: 200, headers: { 'content-type': 'application/json' } })]) {
      const posts: string[] = [];
      const fetchImpl: typeof fetch = async (url, init) => {
        if (init?.method === 'POST') posts.push(String(url));
        return new URL(String(url)).pathname.endsWith('/admin/alerts') ? Response.json({ items: [] }) : answer();
      };
      data = httpAdminData({ apis: { IL: 'https://api-il.zuz.example/v1' }, signer, actor: async () => CORA, fetch: fetchImpl }) as unknown as typeof data;
      expect(to(await send({ action: 'approve', requestId: ID }))).toBe(`${back}?error=APPROVE_NOT_SENT`);
      const res = await send(reject);
      expect([res.status, to(res)]).toEqual([503, null]);
      const html = await res.text();
      expect(html).toContain('value="Typed &amp; &quot;kept&quot;"');
      expect(html).toContain(riskErrorWords('REJECT_NOT_SENT')!);
      expect(await words(await send(reject, true))).toBe(riskErrorWords('REJECT_NOT_SENT'));
      const list = renderToStaticMarkup(await (await import('../../app/compliance/page.tsx')).default());
      expect(list).toContain('could not be read');
      expect(posts).toEqual([]);
    }
  });

  it('lists the open proposals on the compliance page, each with a link and its reason as text', async () => {
    const render = async () => renderToStaticMarkup(await (await import('../../app/compliance/page.tsx')).default());
    let html = await render();
    expect(html).toContain(`href="${back}"`);
    expect(html).toContain('Two clean terms &lt;b&gt;');
    data.listRiskTierProposals!.mockResolvedValueOnce(undefined);
    html = await render();
    expect(html).not.toContain('Risk level proposals');
    data.listRiskTierProposals!.mockRejectedValueOnce(new types.AdminDataError('UNAVAILABLE', 'x'));
    html = await render();
    expect(html).toContain('could not be read');
    expect(html).toContain('Queue empty.');
  });

  it('links the customer page to the level for the roles that read it', async () => {
    const full = async (riskTier?: 'trusted') => {
      const { memoryAdminData } = await import('../data/memory.ts');
      const base = (await memoryAdminData().getCustomer(MEMBER))!;
      record = { ...base, ...(riskTier ? { riskTier } : {}) };
      return renderToStaticMarkup(await (await import('../../app/customers/[id]/page.tsx')).default({ params: Promise.resolve({ id: MEMBER }) }));
    };
    let html = await full('trusted');
    expect(html).toContain('Risk level');
    expect(html).toContain('Trusted');
    expect(html).toContain(`href="${back}"`);
    actor = SUE;
    html = await full('trusted');
    expect(html).toContain('Trusted');
    expect(html).not.toContain(`href="${back}"`);
    expect(await full()).not.toContain('Risk level');
  });
});
