// T-1960 (TST-PAY-005, REQ-PAY-001, REQ-PAY-005): what the server lists of the member's sends to one person for one amount.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, type ApiProblem } from '@zuz/sdk';
import { SEND_CALL_TIMEOUT_MS } from './api.ts';
import { readRecentSends, RECENT_SEND_WINDOW_MS, unreadKey, type RecentLists } from './recent-send.ts';

const BOB = '22222222-2222-7222-8222-222222222222';
const CAL = '33333333-3333-7333-8333-333333333333';
const NOW = new Date('2026-12-24T12:00:00.000Z');
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
const usd = (minor: string) => ({ minor, currency: 'USD' as const });
const refusal = (code: ApiProblem['code'], status: number, extra: Record<string, unknown> = {}) => new ApiError(status, { type: 'about:blank', title: code, status, code, ...extra } as ApiProblem);
const diem = (id: string, extra: Record<string, unknown> = {}) => ({ id, state: 'settled', toPartyId: BOB, amount: usd('5000'), createdAt: ago(60_000), ...extra });
const row = (id: string, extra: Record<string, unknown> = {}) => ({ id, kind: 'p2p', direction: 'out', amount: usd('5000'), at: ago(60_000), state: 'settled', sendState: 'settled', counterpartyPartyId: BOB, ...extra });

interface World {
  perDiems: unknown;
  sends: Record<string, unknown>;
  accounts: unknown;
  /** By account id, the pages in order. */
  pages: Record<string, unknown[]>;
}
function lists(over: Partial<World> = {}) {
  const world: World = { perDiems: { items: [] }, sends: {}, accounts: { items: [{ id: 'usd', currency: 'USD' }] }, pages: { usd: [{ items: [] }] }, ...over };
  const calls: string[] = [];
  const answer = (v: unknown) => (v instanceof Error ? Promise.reject(v) : v === 'never' ? new Promise<never>(() => undefined) : Promise.resolve(v));
  const api = {
    perDiem: {
      list: () => (calls.push('per-diem'), answer(world.perDiems)),
      sends: (id: string) => (calls.push(`sends ${id}`), answer(world.sends[id] ?? { items: [] })),
    },
    pay: { listAccounts: () => (calls.push('accounts'), answer(world.accounts)) },
    wallet: { listTransactions: (id: string, cursor?: string) => (calls.push(`page ${id} ${cursor ?? 0}`), answer(world.pages[id]![Number(cursor ?? 0)])) },
  } as unknown as RecentLists;
  return { api, calls };
}
const read = (api: RecentLists, amount = usd('5000'), toPartyId = BOB) => readRecentSends(api, { toPartyId, amount }, NOW);
const ids = async (api: RecentLists, amount = usd('5000'), toPartyId = BOB) => (await read(api, amount, toPartyId)).sends.map((s) => s.id);
const two = { items: [{ enrolmentId: 'e1', institutionName: 'School 1' }, { enrolmentId: 'e2', institutionName: 'School 2' }] };

afterEach(() => vi.useRealTimers());

describe('the window (TST-PAY-005)', () => {
  it('is 24 hours', () => expect(RECENT_SEND_WINDOW_MS).toBe(24 * 3_600_000));

  it('takes a send at both edges and none older, on either list', async () => {
    const at = (id: string, age: number) => [diem(`d-${id}`, { createdAt: ago(age) }), row(`p-${id}`, { at: ago(age) })] as const;
    const all = [at('now', 0), at('edge', RECENT_SEND_WINDOW_MS), at('old', RECENT_SEND_WINDOW_MS + 1), at('ahead', -60_000)];
    const { api } = lists({ perDiems: two, sends: { e1: { items: all.map((x) => x[0]) } }, pages: { usd: [{ items: all.map((x) => x[1]) }] } });
    expect((await ids(api)).sort()).toEqual(['d-ahead', 'd-edge', 'd-now', 'p-ahead', 'p-edge', 'p-now']);
  });
});

describe('what matches (TST-PAY-005)', () => {
  it('the same person by id, the same amount and currency', async () => {
    const { api } = lists({
      perDiems: two,
      sends: { e1: { items: [diem('d-same', { toPartyId: BOB.toUpperCase() }), diem('d-person', { toPartyId: CAL, recipientName: 'Bob E.' }), diem('d-amount', { amount: usd('5001') })] } },
      pages: { usd: [{ items: [row('p-same'), row('p-person', { counterpartyPartyId: CAL }), row('p-amount', { amount: usd('500') }), row('p-currency', { amount: { minor: '5000', currency: 'ILS' } })] }] },
    });
    expect((await ids(api)).sort()).toEqual(['d-same', 'p-same']);
    expect(await ids(api, usd('5000'), CAL)).toEqual(['d-person', 'p-person']);
    expect(await ids(api, { minor: '5000', currency: 'ILS' } as never)).toEqual(['p-currency']);
  });

  it('only an outgoing p2p row of a purse', async () => {
    const other = (id: string, extra: Record<string, unknown>) => ({ id, direction: 'out', amount: usd('5000'), at: ago(1), state: 'settled', ...extra });
    const { api } = lists({ pages: { usd: [{ items: [other('card', { kind: 'card' }), other('in', { kind: 'p2p', direction: 'in' }), other('back', { kind: 'reversal', direction: 'in' }), row('mine')] }] } });
    expect(await read(api)).toMatchObject({ unread: [], sends: [{ id: 'mine', source: 'purse' }] });
  });

  it.each(['held', 'pending', 'in_review', 'settled', 'returned', 'failed', 'cancelled', 'something_new'])('a send in any state: %s', async (state) => {
    const { api } = lists({ perDiems: two, sends: { e1: { items: [diem('d', { state })] } }, pages: { usd: [{ items: [row('p', { sendState: state, state: 'reversed' })] }] } });
    expect((await read(api)).sends.map((s) => [s.id, s.state])).toEqual([['d', state], ['p', state]]);
  });

  it('in every per-diem and every purse, newest first', async () => {
    const { api } = lists({
      perDiems: two,
      sends: { e1: { items: [diem('d1', { createdAt: ago(3000) })] }, e2: { items: [diem('d2', { createdAt: ago(1000) })] } },
      accounts: { items: [{ id: 'usd', currency: 'USD' }, { id: 'ils', currency: 'ILS' }] },
      pages: { usd: [{ items: [] }], ils: [{ items: [row('p', { at: ago(2000) })] }] },
    });
    expect(await ids(api)).toEqual(['d2', 'p', 'd1']);
  });

  it('reads page after page until a row older than the window, and no further', async () => {
    const { api, calls } = lists({ pages: { usd: [{ items: [row('one')], nextCursor: '1' }, { items: [row('two')], nextCursor: '2' }, { items: [row('old', { at: ago(RECENT_SEND_WINDOW_MS + 1) })], nextCursor: '3' }, { items: [] }] } });
    expect(await ids(api)).toEqual(['one', 'two']);
    expect(calls.filter((c) => c.startsWith('page'))).toEqual(['page usd 0', 'page usd 1', 'page usd 2']);
  });
});

describe('a per-diem answers its newest 50 sends only (TST-PAY-005)', () => {
  const many = (n: number, age = 60_000) => Array.from({ length: n }, (_, i) => diem(`d${i}`, { createdAt: ago(age) }));
  const readOf = (items: unknown[]) => read(lists({ perDiems: two, sends: { e1: { items } } }).api);

  it('50 all inside the window: that per-diem was not read to the end, and what it did answer is kept', async () => {
    const got = await readOf(many(50));
    expect([got.unread.map(unreadKey), got.sends.length]).toEqual([['per_diem e1'], 50]);
  });

  it('49, or 50 that reach past the window, are read', async () => {
    expect((await readOf(many(49))).unread).toEqual([]);
    expect((await readOf([...many(49), diem('old', { createdAt: ago(RECENT_SEND_WINDOW_MS + 1) })])).unread).toEqual([]);
  });
});

describe('a list that cannot be read (TST-PAY-005)', () => {
  const failures = {
    429: refusal('RATE_LIMITED', 429),
    500: new ApiError(500, { type: 'about:blank', title: 'Unexpected response', status: 500, code: 'PROVIDER_UNAVAILABLE' } as ApiProblem),
    503: refusal('PROVIDER_UNAVAILABLE', 503),
    'no answer': new Error('lost'),
    'an unreadable body': '<html>',
    'items that are no list': { items: 'none' },
    'a row with no fields': { items: [{}] },
  } as const;

  describe.each(Object.entries(failures))('%s', (_name, bad) => {
    it('on the list of per-diems', async () => {
      const { api } = lists({ perDiems: bad, pages: { usd: [{ items: [row('p')] }] } });
      const got = await read(api);
      expect([got.unread, got.sends.map((s) => s.id)]).toEqual([[{ list: 'per_diems' }], ['p']]);
    });
    it('on one per-diem', async () => {
      const { api } = lists({ perDiems: two, sends: { e1: bad, e2: { items: [diem('d')] } } });
      const got = await read(api);
      expect([got.unread, got.sends.map((s) => s.id)]).toEqual([[{ list: 'per_diem', enrolmentId: 'e1', institutionName: 'School 1' }], ['d']]);
    });
    it('on a purse, keeping the pages before it', async () => {
      const { api } = lists({ pages: { usd: [{ items: [row('p')], nextCursor: '1' }, bad] } });
      const got = await read(api);
      expect([got.unread, got.sends.map((s) => s.id)]).toEqual([[{ list: 'purse', currency: 'USD' }], ['p']]);
    });
    it('on the purses themselves', async () => {
      const { api } = lists({ accounts: bad, perDiems: two, sends: { e1: { items: [diem('d')] } } });
      const got = await read(api);
      expect([got.unread, got.sends.map((s) => s.id)]).toEqual([[{ list: 'purses' }], ['d']]);
    });
  });

  it('a read that never answers is no answer after the time limit', async () => {
    vi.useFakeTimers();
    const { api } = lists({ perDiems: 'never', accounts: 'never' });
    const got = read(api);
    await vi.advanceTimersByTimeAsync(SEND_CALL_TIMEOUT_MS);
    expect((await got).unread.map(unreadKey)).toEqual(['per_diems', 'purses']);
  });

  it('a cursor that comes round again is not followed for ever', async () => {
    const { api } = lists({ pages: { usd: [{ items: [row('p')], nextCursor: '0' }] } });
    expect((await read(api)).unread).toEqual([{ list: 'purse', currency: 'USD' }]);
  });

  it('a recent send that does not say to whom cannot be matched, so its list was not checked', async () => {
    const { api } = lists({ perDiems: two, sends: { e1: { items: [diem('d', { toPartyId: undefined })] } }, pages: { usd: [{ items: [row('p', { counterpartyPartyId: undefined })] }] } });
    expect((await read(api)).unread.map(unreadKey)).toEqual(['per_diem e1', 'purse USD']);
  });

  it('FEATURE_OFF on the per-diems is an empty list only when the server says nothing recent was sent', async () => {
    const off = (extra: Record<string, unknown>) => read(lists({ perDiems: refusal('FEATURE_OFF', 404, extra) }).api).then((r) => r.unread);
    expect(await off({ recentPerDiemSends: false })).toEqual([]);
    for (const extra of [{ recentPerDiemSends: true }, {}, { recentPerDiemSends: 'false' }]) expect(await off(extra)).toEqual([{ list: 'per_diems' }]);
  });

  it('FEATURE_OFF on one per-diem\'s sends could not be checked', async () => {
    const { api } = lists({ perDiems: two, sends: { e1: refusal('FEATURE_OFF', 404, { recentPerDiemSends: false }) } });
    expect((await read(api)).unread.map(unreadKey)).toEqual(['per_diem e1']);
  });
});
