// A15 Club FX rates (T-1804, REQ-ADM-003, REQ-FX-003, REQ-FX-004): the form's mid is a decimal string checked without floating point,
// the difference from the rate in force is in basis points, and the page and its route show and report only what the API answered.
import { exportJWK, generateKeyPair } from 'jose';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { staffSigner } from '../auth/staff-token.ts';
import type * as Types from '../data/types.ts';
import type { AdminData, FxRateRow, FxRates } from '../data/types.ts';
import { canApprove, canReject, differenceWords, errorWords, midDifferenceBps, parseProposeForm, rateProblemWords, rejectWord, scaledMid } from './view.ts';

const ID = '01932e5a-0000-7000-8000-00000000f501';
const row = (over: Partial<FxRateRow> = {}): FxRateRow => ({ id: ID, pair: 'USD/ILS', version: 2, mid: '3.712345', source: 'manual', status: 'proposed', proposedBy: 'dana', reason: 'Fixing', createdAt: '2026-11-10T09:00:00Z', ...over });
const inForce = row({ id: '01932e5a-0000-7000-8000-00000000f500', version: 1, mid: '3.700000', source: 'port', status: 'active', proposedBy: 'worker', validFrom: '2026-11-10T09:00:00Z', validUntil: '2026-11-10T09:15:00Z' });
const zvi = { subject: 'zvi', roles: ['finance'] };

describe('the proposed mid', () => {
  it('is accepted as typed, as a string', () => {
    for (const mid of ['3.71', '3.712345']) expect(parseProposeForm({ mid, reason: ' Fixing ' })).toEqual({ ok: true, input: { mid, reason: 'Fixing' } });
    expect(scaledMid('3.71')).toBe(3_710_000n);
    expect(scaledMid('3.712345')).toBe(3_712_345n);
    expect(scaledMid('999999.999999')).toBe(999_999_999_999n);
  });

  it('is refused when zero, over six places, negative, in exponent form, too long or blank', () => {
    for (const mid of ['0', '0.000000', '3.7123456', '-1', '1e3', '', ' ', '1234567', '3,71', '.5', '3.', undefined]) {
      expect(scaledMid(mid ?? ''), String(mid)).toBeUndefined();
      expect(parseProposeForm({ mid, reason: 'r' }), String(mid)).toEqual({ ok: false, problems: ['mid'] });
    }
  });

  it('needs a reason of at most 500 characters', () => {
    expect(parseProposeForm({ mid: '3.7', reason: '  ' })).toEqual({ ok: false, problems: ['reason'] });
    expect(parseProposeForm({ mid: '3.7', reason: 'x'.repeat(501) })).toEqual({ ok: false, problems: ['reason'] });
    expect(parseProposeForm({ mid: '3.7', reason: 'x'.repeat(500) }).ok).toBe(true);
    expect(rateProblemWords('mid')).toContain('six decimal places');
    expect(rateProblemWords('nonsense')).toBeUndefined();
  });
});

describe('the difference from the rate in force', () => {
  it('is in basis points in both directions, rounded half away from zero', () => {
    expect(midDifferenceBps('3.737', '3.700000')).toBe(100n);
    expect(midDifferenceBps('3.663', '3.700000')).toBe(-100n);
    expect(midDifferenceBps('37.12345', '3.700000')).toBe(90_334n);
    expect(midDifferenceBps('2.0001', '2.000000')).toBe(1n); // exactly half a basis point
    expect(midDifferenceBps('1.9999', '2.000000')).toBe(-1n);
    expect(differenceWords('3.737', '3.700000')).toBe('100 basis points above the rate in force');
    expect(differenceWords('3.663', '3.700000')).toBe('100 basis points below the rate in force');
    expect(differenceWords('3.700001', '3.700000')).toBe('less than 1 basis point above the rate in force');
    expect(differenceWords('3.699999', '3.700000')).toBe('less than 1 basis point below the rate in force');
    expect(differenceWords('3.7', '3.700000')).toBe('the same as the rate in force');
  });

  it('says there is nothing to compare with when no rate is in force', () => {
    expect(midDifferenceBps('3.7', undefined)).toBeUndefined();
    expect(differenceWords('3.7', undefined)).toBe('no rate in force to compare with');
  });
});

describe('who decides', () => {
  it('offers Approve to a finance member who did not propose it, on a proposed rate only', () => {
    expect(canApprove(row(), zvi)).toBe(true);
    expect(canApprove(row({ proposedBy: 'zvi' }), zvi)).toBe(false);
    expect(canApprove(row(), { subject: 'zvi', roles: ['admin'] })).toBe(false);
    for (const status of ['active', 'superseded', 'rejected'] as const) expect(canApprove(row({ status }), zvi), status).toBe(false);
  });

  it('offers Reject to finance on a proposed rate only', () => {
    expect(canReject(row(), zvi)).toBe(true);
    expect(canReject(row({ proposedBy: 'zvi' }), zvi)).toBe(true);
    expect(canReject(row(), { subject: 'zvi', roles: ['admin'] })).toBe(false);
    expect(canReject(row({ status: 'active' }), zvi)).toBe(false);
  });

  it('calls it "Withdraw" for the proposer and "Reject" for anyone else (T-2178)', () => {
    expect(rejectWord(row({ proposedBy: 'zvi' }), zvi)).toBe('Withdraw');
    expect(rejectWord(row(), zvi)).toBe('Reject');
  });

  it('puts every refusal in words', () => {
    expect(errorWords(undefined)).toBeUndefined();
    for (const code of ['SAME_APPROVER', 'CONFLICT', 'FORBIDDEN', 'NOT_FOUND', 'INVALID', 'UNAVAILABLE', 'STEP_UP_REQUIRED']) expect(errorWords(code), code).toMatch(/Nothing was changed/);
    expect(errorWords('SAME_APPROVER')).toContain('different finance member');
    expect(errorWords('OUTCOME_UNKNOWN')).not.toMatch(/Nothing was changed/);
    expect(errorWords('OUTCOME_UNKNOWN')).toContain('Check the list');
    expect(errorWords('RATE_LIMITED')).toMatch(/Too many tries.*[Ww]ait.*Nothing was changed/);
    expect(errorWords('RATE_LIMITED')).not.toContain('decided');
  });
});

// The page and the route over a faked data layer and signed-in actor.
let data: AdminData;
let actor = zvi;
let errors: typeof Types;
beforeEach(async () => {
  vi.resetModules();
  errors = await import('../data/types.ts'); // after the reset, so the page, the route and the test share one error class
  const { memoryAdminData } = await import('../data/memory.ts');
  actor = zvi;
  data = memoryAdminData();
  vi.doMock('../data/index.ts', () => ({ getAdminData: async () => data }));
  vi.doMock('../ui/actor.ts', async (orig) => ({ ...(await orig<Record<string, unknown>>()), currentActor: async () => actor }));
});
afterEach(() => {
  vi.doUnmock('../data/index.ts');
  vi.doUnmock('../ui/actor.ts');
});

const render = async (sp: Record<string, string> = {}) => {
  const { default: Page } = await import('../../app/rates/page.tsx');
  return renderToStaticMarkup(await Page({ searchParams: Promise.resolve(sp) }));
};
const answers = (rates: FxRates) => (data = { ...data, listFxRates: async () => rates });

describe('the rates page', () => {
  it('shows the rate in force, the list, and on a proposal its difference and an Approve button that names the exact rate', async () => {
    answers({ current: inForce, items: [row(), inForce] });
    const html = await render();
    expect(html).toContain('3.700000');
    expect(html).toContain('Fixing');
    expect(html).toContain('dana');
    expect(html).toContain('33 basis points above the rate in force');
    expect(html).toMatch(/Approve 3\.712345/);
    expect(html).toContain(`value="${ID}"`);
    expect(html).toContain('Propose a manual rate');
  });

  it('says every open proposal is listed, ahead of the newest 50', async () => {
    answers({ items: [] });
    expect(await render()).toContain('Every open proposal is listed first, then the newest 50 rates.');
  });

  it('shows the validity dates of the rate in force, and a reason with markup as text', async () => {
    answers({ current: { ...inForce, validFrom: '2026-11-10T09:00:00Z', validUntil: '2026-11-11T09:30:00Z' }, items: [row({ reason: '<img src=x onerror=alert(1)>' })] });
    const html = await render();
    expect(html).toContain('from 2026-11-10 09:00 UTC');
    expect(html).toContain('until 2026-11-11 09:30 UTC');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).not.toContain('<img');
  });

  it('tags as active only the rate in force; an active rate past its validity is expired', async () => {
    const lapsed = row({ status: 'active', validUntil: '2026-11-11T09:00:00Z' });
    answers({ items: [lapsed] });
    const gone = await render();
    expect(gone).toContain('No valid rate: quotes are refused.');
    expect(gone).not.toContain('tag green');
    expect(gone).toMatch(/<span class="tag[^"]*">expired<\/span>/);
    answers({ current: inForce, items: [inForce] });
    expect(await render()).toContain('<span class="tag green">active</span>');
  });

  it('puts the error on the address into an alert', async () => {
    answers({ items: [] });
    for (const code of ['SAME_APPROVER', 'CONFLICT', 'RATE_LIMITED', 'OUTCOME_UNKNOWN']) {
      const html = await render({ error: code });
      expect(html, code).toContain(`<p class="tag red" role="alert">${errorWords(code)}</p>`);
      expect(html, code).not.toContain('role="status"');
    }
  });

  it('puts each done answer into a status line, and nothing for one it does not know', async () => {
    answers({ items: [] });
    for (const [done, words] of [
      ['proposed', 'Proposed. A different finance member approves it'],
      ['approved', 'Approved: this rate is now in force.'],
      ['awaiting', 'The rate is not in force yet.'],
      ['rejected', 'Rejected. It will not be used.'],
    ] as const) {
      const html = await render({ done });
      expect(html, done).toContain('role="status"');
      expect(html, done).toContain(words);
    }
    for (const done of ['activated', 'constructor']) expect(await render({ done }), done).not.toContain('role="status"');
  });

  it('lists the form problems on the address as an alert', async () => {
    answers({ items: [] });
    const html = await render({ problem: 'mid,reason,reject_reason,nonsense' });
    expect(html).toContain('<ul role="alert">');
    expect(html.match(/<li class="tag red">/g)).toHaveLength(3);
    for (const p of ['mid', 'reason', 'reject_reason']) expect(html).toContain(rateProblemWords(p)!.slice(0, 20));
  });

  it('keeps the unknown-outcome warning when the list cannot be reached over the network', async () => {
    const { httpAdminData } = await import('../data/http.ts');
    const { privateKey } = await generateKeyPair('ES256', { extractable: true });
    data = httpAdminData({
      apis: { IL: 'https://api-il.zuz.example/v1' },
      signer: await staffSigner(await exportJWK(privateKey), 'admin-1'),
      actor: async () => actor,
      fetch: async () => {
        throw new TypeError('fetch failed');
      },
    });
    const html = await render({ error: 'OUTCOME_UNKNOWN' });
    expect(html).toContain(errorWords('OUTCOME_UNKNOWN')!);
    expect(html).toContain('could not be read');
    expect(html).not.toContain('<form');
  });

  it('says quotes are refused when no rate is in force', async () => {
    answers({ items: [] });
    expect(await render()).toContain('No valid rate: quotes are refused.');
  });

  it('shows no form to a staff member without finance', async () => {
    answers({ current: inForce, items: [row(), inForce] });
    actor = { subject: 'zvi', roles: ['admin'] };
    const html = await render();
    expect(html).not.toContain('<form');
    expect(html).toContain('Only Zuz finance');
  });

  it('offers the proposer no Approve, and "Withdraw" where others read "Reject"', async () => {
    answers({ items: [row({ proposedBy: 'zvi' })] });
    const html = await render();
    expect(html).not.toContain('value="approve"');
    expect(html).toContain('value="reject"');
    expect(html).toContain('<button type="submit">Withdraw</button>');
    expect(html).toContain('aria-label="Reason to withdraw 3.712345"');
    expect(html).not.toContain('>Reject<');
    answers({ items: [row()] });
    const theirs = await render();
    expect(theirs).toContain('<button type="submit">Reject</button>');
    expect(theirs).toContain('aria-label="Reason to reject 3.712345"');
    expect(theirs).not.toContain('>Withdraw<');
  });

  it('shows a refusal in words and no list or form when the rates cannot be read', async () => {
    data = { ...data, listFxRates: async () => Promise.reject(new errors.AdminDataError('UNAVAILABLE', 'down')) };
    const html = await render();
    expect(html).toContain('could not be read');
    expect(html).not.toContain('<form');
    expect(html).not.toContain('quotes are refused');
  });
});

describe('the rates route', () => {
  const send = async (entries: Record<string, string>) => {
    const { POST } = await import('../../app/rates/actions/route.ts');
    const res = await POST(new Request('https://admin.zuz.example/rates/actions', { method: 'POST', body: new URLSearchParams(entries) }), {} as never);
    expect(res.status).toBe(303);
    return res.headers.get('location');
  };
  const spy = () => {
    const calls: unknown[][] = [];
    let answer: () => Promise<FxRateRow> = async () => row();
    const call = (name: string) => async (...args: unknown[]) => (calls.push([name, ...args.slice(0, name === 'approve' ? 1 : name === 'reject' ? 2 : 1)]), answer());
    data = { ...data, proposeFxRate: call('propose'), approveFxRate: call('approve'), rejectFxRate: call('reject') } as AdminData;
    return { calls, will: (fn: () => Promise<FxRateRow>) => void (answer = fn) };
  };

  it('sends the mid to the data layer as the string typed', async () => {
    const { calls } = spy();
    expect(await send({ action: 'propose', mid: '3.710000', reason: 'Fixing' })).toBe('/rates?done=proposed');
    expect(calls).toEqual([['propose', { mid: '3.710000', reason: 'Fixing' }]]);
  });

  it('sends nothing for a bad form, an unknown action or an id that is not one', async () => {
    const { calls } = spy();
    expect(await send({ action: 'propose', mid: '1e3', reason: '' })).toBe('/rates?problem=mid,reason');
    expect(await send({ action: 'reject', rateId: ID, reason: ' ' })).toBe('/rates?problem=reject_reason');
    expect(await send({ action: 'reject', rateId: ID, reason: 'x'.repeat(501) })).toBe('/rates?problem=reject_reason');
    expect(await send({ action: 'approve', rateId: '../x' })).toBe('/rates?error=NOT_FOUND');
    expect(await send({ action: 'activate', rateId: ID })).toBe('/rates?error=NOT_FOUND');
    expect(calls).toEqual([]);
  });

  it('says approved or rejected only when the API answers that status', async () => {
    const { calls, will } = spy();
    will(async () => row({ status: 'active' }));
    expect(await send({ action: 'approve', rateId: ID })).toBe('/rates?done=approved');
    will(async () => row({ status: 'proposed' }));
    expect(await send({ action: 'approve', rateId: ID })).toBe('/rates?done=awaiting');
    will(async () => row({ status: 'rejected' }));
    expect(await send({ action: 'reject', rateId: ID, reason: 'Typo' })).toBe('/rates?done=rejected');
    will(async () => row({ status: 'proposed' }));
    expect(await send({ action: 'reject', rateId: ID, reason: 'Typo' })).toBe('/rates?error=OUTCOME_UNKNOWN');
    expect(calls).toEqual([['approve', ID], ['approve', ID], ['reject', ID, 'Typo'], ['reject', ID, 'Typo']]);
  });

  it('carries the refusal code, and an unknown outcome as its own', async () => {
    const { will } = spy();
    will(async () => Promise.reject(new errors.AdminDataError('SAME_APPROVER', 'no')));
    expect(await send({ action: 'approve', rateId: ID })).toBe('/rates?error=SAME_APPROVER');
    will(async () => Promise.reject(new errors.AdminDataError('CONFLICT', 'slow down', 'rate')));
    expect(await send({ action: 'approve', rateId: ID })).toBe('/rates?error=RATE_LIMITED');
    will(async () => Promise.reject(new errors.FxOutcomeUnknownError('No answer')));
    expect(await send({ action: 'propose', mid: '3.7', reason: 'r' })).toBe('/rates?error=OUTCOME_UNKNOWN');
  });
});

describe('the local store follows the two-person rule', () => {
  it('lets another finance member activate a proposal, never its proposer', async () => {
    const store = data;
    const now = new Date();
    const dana = { subject: 'dana', roles: ['finance'] };
    await expect(store.proposeFxRate({ mid: '3.71', reason: 'r' }, { subject: 'eli', roles: ['admin'] }, now)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const p = await store.proposeFxRate({ mid: '3.71', reason: 'r' }, dana, now);
    expect(p).toMatchObject({ mid: '3.710000', status: 'proposed', proposedBy: 'dana' });
    await expect(store.approveFxRate(p.id, dana, now)).rejects.toMatchObject({ code: 'SAME_APPROVER' });
    expect(await store.approveFxRate(p.id, zvi, now)).toMatchObject({ status: 'active' });
    expect((await store.listFxRates()).current).toMatchObject({ id: p.id });
    expect((await store.listFxRates()).items.filter((r) => r.status === 'active')).toHaveLength(1);
    await expect(store.approveFxRate(p.id, zvi, now)).rejects.toMatchObject({ code: 'CONFLICT' });
    const q = await store.proposeFxRate({ mid: '3.8', reason: 'r' }, dana, now);
    expect(await store.rejectFxRate(q.id, 'Typo', zvi, now)).toMatchObject({ status: 'rejected' });
    expect((await store.auditLog())[0]).toMatchObject({ actor: 'zvi', action: 'fx_rate.reject' });
  });

  it('lets the proposer withdraw their own open proposal, as the API does (T-2178)', async () => {
    const now = new Date();
    const dana = { subject: 'dana', roles: ['finance'] };
    const p = await data.proposeFxRate({ mid: '3.71', reason: 'r' }, dana, now);
    await expect(data.rejectFxRate(p.id, 'Typo', { subject: 'dana', roles: ['admin'] }, now)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await data.rejectFxRate(p.id, 'Typo', dana, now)).toMatchObject({ status: 'rejected' });
    expect((await data.auditLog())[0]).toMatchObject({ actor: 'dana', action: 'fx_rate.withdraw', detail: 'Typo' });
    await expect(data.rejectFxRate(p.id, 'Typo', dana, now)).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(data.approveFxRate(p.id, zvi, now)).rejects.toMatchObject({ code: 'CONFLICT' });
  });
});
