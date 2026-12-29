// T-0611 I08 Collections (screen rows of TST-INS-006): the owed and paid totals equal their rows (bigint);
// the export round-trips its bytes exactly (a CSV keeps its byte-order mark, an XLSX its zip magic number);
// a student who has not consented shows fees owed and nothing of their spending (REQ-INS-005).
// T-0629: billing checks the amount and the due date before the call. T-2224: a bill keeps its key until there is a clear answer, driven here
// with the real server action over a stubbed `fetch`; and a list of owed fees shorter than their count is known as partial.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { billMembers as billAction } from '../app/collections/actions.ts';
import { billMembers, byStudent, checkBill, decodeExport, hasBom, isZip, partialOwed, shiftMonth, totalsMatch, type BillDeps, type BillDraft, type Collections } from './collections.ts';
import type { Kept } from './keyed.ts';
import { encodeLanding } from './session.ts';

const state = vi.hoisted(() => ({ landing: '' }));
vi.mock('next/headers', () => ({
  headers: async () => ({ get: (n: string) => (n === 'x-zuz-console-landing' ? state.landing : n === 'x-zuz-console-access' ? 'access-tok' : null) }),
  cookies: async () => ({ get: () => undefined }),
}));

const ils = (minor: string) => ({ minor, currency: 'ILS' as const });
const receipt = (n: number, memberName: string, minor: string) => ({ receiptNumber: `ZUZ-202611-${n}`, feeItemId: `f${n}`, institutionId: 'i', institutionName: 'Yeshiva', memberPartyId: `p-${memberName}`, description: 'Tuition', amount: ils(minor), paidAt: '2026-11-03T09:00:00Z', journalId: `j${n}`, memberName });
const owed = (id: string, memberName: string, minor: string) => ({ feeItemId: id, memberName, description: 'Lab fee', amount: ils(minor), dueAt: '2026-11-30' });

const month: Collections = {
  month: '2026-11',
  items: [receipt(1, 'Noa Example', '12000'), receipt(2, 'Noa Example', '9007199254740993'), receipt(3, 'Eli Example', '3000')],
  total: [ils('9007199254755993')],
  owed: [owed('o1', 'Maya Example', '4500'), owed('o2', 'Noa Example', '500000')],
  owedTotal: [ils('504500')],
};

const b64 = (bytes: number[]) => btoa(String.fromCharCode(...bytes));
const utf8 = (s: string) => [...new TextEncoder().encode(s)];

describe('I08 collections (T-0611)', () => {
  it('owed and paid totals equal their rows in bigint, past 2^53; a total that does not is caught', () => {
    expect(totalsMatch(month)).toBe(true);
    expect(totalsMatch({ ...month, total: [ils('9007199254755992')] })).toBe(false);
    expect(totalsMatch({ ...month, owedTotal: [] })).toBe(false);
  });

  it('a list that holds fewer fees than are owed is not summed against the owed total, which covers them all (T-2171, TST-INS-023)', () => {
    const short = { ...month, owedCount: 3, owedTotal: [ils('600000')] };
    expect(totalsMatch(short)).toBe(true);
    expect(totalsMatch({ ...short, owedCount: 2 })).toBe(false);
    expect(totalsMatch({ ...short, total: [] })).toBe(false);
  });

  it('the list of owed fees is partial only when their count is above what is listed (T-2224, TST-INS-023)', () => {
    expect(partialOwed({ ...month, owedCount: 3 })).toEqual({ shown: 2, count: 3 });
    expect(partialOwed({ ...month, owedCount: 2 })).toBeUndefined();
    expect(partialOwed(month)).toBeUndefined();
  });

  it('one row per student: what they owe and what they paid this month, with the receipts, owing first', () => {
    expect(byStudent(month)).toEqual([
      { memberName: 'Noa Example', currency: 'ILS', owed: 500_000n, paid: 9_007_199_254_752_993n, receipts: ['ZUZ-202611-1', 'ZUZ-202611-2'] },
      { memberName: 'Maya Example', currency: 'ILS', owed: 4_500n, paid: 0n, receipts: [] },
      { memberName: 'Eli Example', currency: 'ILS', owed: 0n, paid: 3_000n, receipts: ['ZUZ-202611-3'] },
    ]);
  });

  it('a student who has not consented shows fees owed, and the row carries no spending at all (REQ-INS-005)', () => {
    const maya = byStudent(month).find((r) => r.memberName === 'Maya Example')!;
    expect(Object.keys(maya).sort()).toEqual(['currency', 'memberName', 'owed', 'paid', 'receipts']);
    expect(maya.owed).toBe(4_500n);
  });

  it('the export round-trips its bytes exactly: the CSV keeps its BOM and Hebrew, the XLSX its zip magic', () => {
    const csv = [0xef, 0xbb, 0xbf, ...utf8('member,amount\r\nנועה,120.00\r\n')];
    const out = decodeExport({ filename: 'collections-2026-11.csv', contentType: 'text/csv; charset=utf-8', base64: b64(csv), rows: 1, totals: { allowancesOut: ils('0'), feesIn: ils('12000'), payoutsOut: ils('0'), depositsIn: ils('0'), net: ils('12000') } });
    expect([...out]).toEqual(csv);
    expect(hasBom(out)).toBe(true);
    expect(new TextDecoder().decode(out.slice(3))).toContain('נועה');
    const xlsx = [0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00, 0xff, 0x00, 0x80];
    const back = decodeExport({ filename: 'collections-2026-11.xlsx', contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', base64: b64(xlsx), rows: 1, totals: { allowancesOut: ils('0'), feesIn: ils('0'), payoutsOut: ils('0'), depositsIn: ils('0'), net: ils('0') } });
    expect([...back]).toEqual(xlsx);
    expect([isZip(back), hasBom(back)]).toEqual([true, false]);
  });

  it('months step across the year', () => {
    expect([shiftMonth('2026-01', -1), shiftMonth('2026-12', 1), shiftMonth('2026-11', 0)]).toEqual(['2025-12', '2027-01', '2026-11']);
  });
});

describe('billing members (T-0629)', () => {
  const draft = (over: Partial<BillDraft> = {}): BillDraft => ({ description: 'Tuition, term 2', amountText: '120', dueDate: '2026-12-01', ...over });

  it('checks the amount and the due date before the call, in the market\'s currency', () => {
    expect(checkBill(draft(), 'IL', '2026-11-10')).toEqual({ ok: true, body: { description: 'Tuition, term 2', amount: { minor: '12000', currency: 'ILS' }, dueDate: '2026-12-01', members: { kind: 'all' } } });
    expect(checkBill(draft({ amountText: '10,000.00' }), 'US', '2026-11-10')).toMatchObject({ ok: true, body: { amount: { minor: '1000000', currency: 'USD' } } });
    expect(checkBill(draft({ amountText: '10,000.01' }), 'IL', '2026-11-10')).toEqual({ ok: false, problems: ['over_max'] });
    expect(checkBill(draft({ amountText: '0', dueDate: '2026-11-09', description: ' ' }), 'IL', '2026-11-10')).toEqual({ ok: false, problems: ['description', 'amount', 'due'] });
    expect(checkBill(draft({ dueDate: '2027-11-12' }), 'IL', '2026-11-10')).toEqual({ ok: false, problems: ['due'] });
  });

  it('refuses a text that is not one amount of the institution\'s currency (TST-PO-001)', () => {
    for (const amountText of ['1,50', '1 50', '0,500', '$120']) expect(checkBill(draft({ amountText }), 'IL', '2026-11-10'), amountText).toEqual({ ok: false, problems: ['amount'] });
    expect(checkBill(draft({ amountText: '₪120' }), 'US', '2026-11-10')).toEqual({ ok: false, problems: ['amount'] });
    expect(checkBill(draft({ amountText: '$120' }), 'US', '2026-11-10')).toMatchObject({ ok: true, body: { amount: { minor: '12000', currency: 'USD' } } });
  });

  it('a bill that is made ends its request; an invalid draft never calls; FEATURE_OFF is the off state', async () => {
    const keys: string[] = [];
    const batch = { id: 'b1', description: 'Tuition, term 2', amount: { minor: '12000', currency: 'ILS' as const }, dueDate: '2026-12-01', memberCount: 3, total: { minor: '36000', currency: 'ILS' as const } };
    let n = 0;
    const deps: BillDeps = { create: async (_body, key) => (keys.push(key), { ok: true, value: batch }), newKey: () => `key-${++n}` };
    const kept: Kept = new Map();
    expect(await billMembers(deps, draft(), 'IL', '2026-11-10', kept)).toEqual({ kind: 'done', batch });
    expect(await billMembers(deps, draft({ amountText: '' }), 'IL', '2026-11-10', kept)).toEqual({ kind: 'invalid', problems: ['amount'] });
    expect(keys).toEqual(['key-1']);
    await billMembers(deps, draft(), 'IL', '2026-11-10', kept);
    expect(keys).toEqual(['key-1', 'key-2']);
    expect(await billMembers({ create: async () => ({ ok: false, code: 'FEATURE_OFF' }), newKey: () => 'k' }, draft(), 'IL', '2026-11-10', new Map())).toEqual({ kind: 'off' });
  });
});

describe('the key of a fee bill (T-2224, REQ-INS-006, TST-INS-006)', () => {
  /** What the API answers: a status with its body (a string is a gateway's own page), or nothing that arrives. */
  type Reply = { status: number; body: unknown } | 'no answer';
  const made: Reply = { status: 201, body: { id: 'b1', dueDate: '2026-12-01' } };
  const problem = (status: number, code: string): Reply => ({ status, body: { type: 'about:blank', title: code, status, code } });
  const draft: BillDraft = { description: 'Tuition, term 2', amountText: '120', dueDate: '2026-12-01' };
  let replies: Reply[] = [];
  let keys: (string | null)[] = [];

  beforeEach(() => {
    replies = [];
    keys = [];
    state.landing = encodeLanding({ kind: 'dashboard', institution: { id: 'i1', name: 'Yeshiva', market: 'IL' }, role: 'finance', paymentReference: 'ZUZ-7M4QX2HD' });
    vi.stubEnv('CONSOLE_ENVIRONMENT', 'local');
    vi.stubEnv('CONSOLE_API_URL', 'http://api.example/v1');
    vi.stubGlobal('fetch', async (_url: unknown, init?: RequestInit) => {
      keys.push(new Headers(init?.headers).get('idempotency-key'));
      const r = replies.shift() ?? made;
      if (r === 'no answer') throw new TypeError('fetch failed');
      return new Response(typeof r.body === 'string' ? r.body : JSON.stringify(r.body), { status: r.status });
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  function form() {
    const kept: Kept = new Map();
    let n = 0;
    const deps: BillDeps = { create: billAction, newKey: () => `key-000${++n}` };
    return (over: Partial<BillDraft> = {}) => billMembers(deps, { ...draft, ...over }, 'IL', '2026-11-10', kept);
  }

  it.each<[string, Reply]>([
    ['no answer', 'no answer'],
    ['a 503', problem(503, 'PROVIDER_UNAVAILABLE')],
    ['a time-out of the API', problem(408, 'VALIDATION_FAILED')],
    ['a gateway page with a 500', { status: 500, body: '<html>Internal Server Error</html>' }],
    ['a gateway page with a 502', { status: 502, body: '<html>Bad Gateway</html>' }],
    ['a gateway page with a 504', { status: 504, body: '<html>Gateway Timeout</html>' }],
    ['a 409', problem(409, 'IDEMPOTENCY_CONFLICT')],
  ])('%s reads as not confirmed, and the next press is the same request', async (_name, reply) => {
    const press = form();
    replies = [reply];
    expect(await press()).toEqual({ kind: 'unknown' });
    expect(await press()).toMatchObject({ kind: 'done' });
    expect(keys).toEqual(['key-0001', 'key-0001']);
  });

  it('a 422 is a refusal: the next press is a new request', async () => {
    const press = form();
    replies = [problem(422, 'LIMIT_EXCEEDED')];
    expect(await press()).toEqual({ kind: 'error', code: 'LIMIT_EXCEEDED' });
    await press();
    expect(keys).toEqual(['key-0001', 'key-0002']);
  });

  it('a refusal after a press with no answer leaves it not confirmed, with the same key', async () => {
    const press = form();
    replies = ['no answer', problem(422, 'LIMIT_EXCEEDED')];
    expect(await press()).toEqual({ kind: 'unknown' });
    expect(await press()).toEqual({ kind: 'unknown' });
    await press();
    expect(keys).toEqual(['key-0001', 'key-0001', 'key-0001']);
  });

  it('another description, amount or due date is another request, and the first one keeps its key', async () => {
    const press = form();
    replies = ['no answer', 'no answer', 'no answer', 'no answer'];
    await press();
    await press({ description: 'Tuition, term 3' });
    await press({ amountText: '121' });
    await press({ dueDate: '2026-12-02' });
    await press();
    expect(keys).toEqual(['key-0001', 'key-0002', 'key-0003', 'key-0004', 'key-0001']);
  });
});
