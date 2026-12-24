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
const row = (id: string, extra: Record<string, unknown> = {}) => ({ id, state: 'settled', toPartyId: BOB, amount: usd('5000'), createdAt: ago(60_000), ...extra });

interface World {
  perDiems: unknown;
  sends: Record<string, unknown>;
  /** The server's time on a per-diem `sends` answer; `undefined` for a server that sends none. */
  serverTime: unknown;
  /** The pages of the caller's own purse sends, in order. */
  pages: unknown[];
}
function lists(over: Partial<World> = {}) {
  const world: World = { perDiems: { items: [], alsoSentFrom: [] }, sends: {}, serverTime: NOW.toISOString(), pages: [{ items: [] }], ...over };
  const timed = (v: unknown) => (v instanceof Error || typeof v !== 'object' || v === null || world.serverTime === undefined ? v : { serverTime: world.serverTime, ...v });
  const calls: string[] = [];
  const answer = (v: unknown) => (v instanceof Error ? Promise.reject(v) : v === 'never' ? new Promise<never>(() => undefined) : Promise.resolve(v));
  const api = {
    perDiem: {
      list: () => (calls.push('per-diem'), answer(world.perDiems)),
      sends: (id: string) => (calls.push(`sends ${id}`), answer(timed(world.sends[id] ?? { items: [] }))),
    },
    pay: { listSends: (cursor?: string) => (calls.push(`page ${cursor ?? 0}`), answer(world.pages[Number(cursor ?? 0)])) },
  } as unknown as RecentLists;
  return { api, calls };
}
const read = (api: RecentLists, amount = usd('5000'), toPartyId = BOB) => readRecentSends(api, { toPartyId, amount });
const ids = async (api: RecentLists, amount = usd('5000'), toPartyId = BOB) => (await read(api, amount, toPartyId)).sends.map((s) => s.id);
const two = { items: [{ enrolmentId: 'e1', institutionName: 'School 1' }, { enrolmentId: 'e2', institutionName: 'School 2' }], alsoSentFrom: [] };

afterEach(() => vi.useRealTimers());

describe('the window (TST-PAY-005)', () => {
  it('is 24 hours', () => expect(RECENT_SEND_WINDOW_MS).toBe(24 * 3_600_000));

  it('takes a per-diem send at both edges and none older', async () => {
    const at = (id: string, age: number) => diem(id, { createdAt: ago(age) });
    const all = [at('now', 0), at('edge', RECENT_SEND_WINDOW_MS), at('old', RECENT_SEND_WINDOW_MS + 1), at('ahead', -60_000)];
    const { api } = lists({ perDiems: two, sends: { e1: { items: all } } });
    expect((await ids(api)).sort()).toEqual(['ahead', 'edge', 'now']);
  });

  // T-2047: the server holds the window of this list by its own clock, so a device clock set ahead leaves none out.
  it('takes every purse send the server answers, whatever the device clock says', async () => {
    const { api } = lists({ pages: [{ items: [row('p', { createdAt: ago(RECENT_SEND_WINDOW_MS * 2) })] }] });
    expect(await ids(api)).toEqual(['p']);
  });
});

// T-2049: a per-diem's sends are judged by the server's time, which its answer carries.
describe('the window does not depend on the device clock (TST-PAY-005)', () => {
  const DAY = RECENT_SEND_WINDOW_MS;
  const at = (id: string, age: number) => diem(id, { createdAt: ago(age) });
  const all = { items: [at('now', 0), at('edge', DAY), at('old', DAY + 1)] };

  it.each([['a day ahead', DAY], ['a day behind', -DAY]])('a device clock %s: inside by the server\'s time at both edges, and none older', async (_name, skew) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW.getTime() + skew);
    const { api } = lists({ perDiems: two, sends: { e1: all } });
    const got = await read(api);
    expect([got.sends.map((s) => s.id), got.unread]).toEqual([['now', 'edge'], []]);
  });

  it.each([
    ['none', undefined],
    ['one that cannot be read', 'soon'],
    ['one that is not text', 12345],
  ])('with no server time (%s) every send answered counts as inside', async (_name, serverTime) => {
    const { api } = lists({ perDiems: two, serverTime, sends: { e1: all } });
    const got = await read(api);
    expect([got.sends.map((s) => s.id), got.unread]).toEqual([['now', 'edge', 'old'], []]);
  });

  it('with no server time a full answer was not read to the end, however old its sends', async () => {
    const items = Array.from({ length: 50 }, (_, i) => at(`d${i}`, DAY * 3));
    const { api } = lists({ perDiems: two, serverTime: undefined, sends: { e1: { items } } });
    expect((await read(api)).unread.map(unreadKey)).toEqual(['per_diem e1']);
  });
});

describe('what matches (TST-PAY-005)', () => {
  it('the same person by id, the same amount and currency', async () => {
    const { api } = lists({
      perDiems: two,
      sends: { e1: { items: [diem('d-same', { toPartyId: BOB.toUpperCase() }), diem('d-person', { toPartyId: CAL, recipientName: 'Bob E.' }), diem('d-amount', { amount: usd('5001') })] } },
      pages: [{ items: [row('p-same'), row('p-person', { toPartyId: CAL }), row('p-amount', { amount: usd('500') }), row('p-currency', { amount: { minor: '5000', currency: 'ILS' } })] }],
    });
    expect((await ids(api)).sort()).toEqual(['d-same', 'p-same']);
    expect((await ids(api, usd('5000'), CAL)).sort()).toEqual(['d-person', 'p-person']);
    expect(await ids(api, { minor: '5000', currency: 'ILS' } as never)).toEqual(['p-currency']);
  });

  it.each(['held', 'pending', 'in_review', 'settled', 'returned', 'failed', 'cancelled', 'something_new'])('a send in any state: %s', async (state) => {
    const { api } = lists({ perDiems: two, sends: { e1: { items: [diem('d', { state })] } }, pages: [{ items: [row('p', { state })] }] });
    expect((await read(api)).sends.map((s) => [s.id, s.source, s.state]).sort()).toEqual([['d', 'per_diem', state], ['p', 'purse', state]]);
  });

  it('per-diem and purse sends together, newest first', async () => {
    const { api } = lists({
      perDiems: two,
      sends: { e1: { items: [diem('d1', { createdAt: ago(3000) })] }, e2: { items: [diem('d2', { createdAt: ago(1000) })] } },
      pages: [{ items: [row('p', { createdAt: ago(2000) })] }],
    });
    expect(await ids(api)).toEqual(['d2', 'p', 'd1']);
  });

  it('reads the purse sends to the last page', async () => {
    const { api, calls } = lists({ pages: [{ items: [row('one', { createdAt: ago(1) })], nextCursor: '1' }, { items: [], nextCursor: '2' }, { items: [row('two')] }] });
    expect((await ids(api)).sort()).toEqual(['one', 'two']);
    expect(calls.filter((c) => c.startsWith('page'))).toEqual(['page 0', 'page 1', 'page 2']);
  });
});

// T-2048: an enrolment that has since ended is not in `items`; the list names it in `alsoSentFrom`.
describe('a send from an enrolment that has since ended (TST-PAY-005)', () => {
  const past = { enrolmentId: 'e9', institutionName: 'Old School' };

  it('is read and matched', async () => {
    const { api, calls } = lists({ perDiems: { items: [], alsoSentFrom: [past] }, sends: { e9: { items: [diem('gone'), diem('other', { toPartyId: CAL })] } } });
    const got = await read(api);
    expect([got.sends.map((s) => [s.id, s.source]), got.unread]).toEqual([[['gone', 'per_diem']], []]);
    expect(calls).toContain('sends e9');
  });

  it('a read of its sends that fails is named as not checked', async () => {
    const { api } = lists({ perDiems: { items: [], alsoSentFrom: [past] }, sends: { e9: new Error('lost') } });
    expect((await read(api)).unread).toEqual([{ list: 'per_diem', ...past }]);
  });

  it('one that is in both is read once', async () => {
    const { api, calls } = lists({ perDiems: { ...two, alsoSentFrom: [two.items[0]] } });
    await read(api);
    expect(calls.filter((c) => c === 'sends e1')).toHaveLength(1);
  });

  it.each([
    ['absent', {}],
    ['no list', { alsoSentFrom: 'none' }],
    ['an entry with no id', { alsoSentFrom: [{}] }],
  ])('with `alsoSentFrom` %s the per-diems were not checked, and those listed are still read', async (_name, extra) => {
    const { api } = lists({ perDiems: { items: two.items, ...extra }, sends: { e1: { items: [diem('d')] } } });
    const got = await read(api);
    expect([got.sends.map((s) => s.id), got.unread]).toEqual([['d'], [{ list: 'per_diems' }]]);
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
      const { api } = lists({ perDiems: bad, pages: [{ items: [row('p')] }] });
      const got = await read(api);
      expect([got.unread, got.sends.map((s) => s.id)]).toEqual([[{ list: 'per_diems' }], ['p']]);
    });
    it('on one per-diem', async () => {
      const { api } = lists({ perDiems: two, sends: { e1: bad, e2: { items: [diem('d')] } } });
      const got = await read(api);
      expect([got.unread, got.sends.map((s) => s.id)]).toEqual([[{ list: 'per_diem', enrolmentId: 'e1', institutionName: 'School 1' }], ['d']]);
    });
    it('on the purse sends, keeping the pages before it', async () => {
      const { api } = lists({ pages: [{ items: [row('p')], nextCursor: '1' }, bad], perDiems: two, sends: { e1: { items: [diem('d', { createdAt: ago(120_000) })] } } });
      const got = await read(api);
      expect([got.unread, got.sends.map((s) => s.id)]).toEqual([[{ list: 'purses' }], ['p', 'd']]);
    });
  });

  it('a read that never answers is no answer after the time limit', async () => {
    vi.useFakeTimers();
    const { api } = lists({ perDiems: 'never', pages: ['never'] });
    const got = read(api);
    await vi.advanceTimersByTimeAsync(SEND_CALL_TIMEOUT_MS);
    expect((await got).unread.map(unreadKey)).toEqual(['per_diems', 'purses']);
  });

  it('a cursor that comes round again is not followed for ever', async () => {
    const { api } = lists({ pages: [{ items: [row('p')], nextCursor: '0' }] });
    expect((await read(api)).unread).toEqual([{ list: 'purses' }]);
  });

  it('a recent send that does not say to whom cannot be matched, so its list was not checked', async () => {
    const { api } = lists({ perDiems: two, sends: { e1: { items: [diem('d', { toPartyId: undefined })] } }, pages: [{ items: [row('p', { toPartyId: undefined })] }] });
    expect((await read(api)).unread.map(unreadKey)).toEqual(['per_diem e1', 'purses']);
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
