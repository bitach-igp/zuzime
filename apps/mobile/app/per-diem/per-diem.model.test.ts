// T-1356 TST-WAL-013: the per-diem view model over a fake PerDiemApi: bigint amounts in the API's order, UTC months that
// never pass the current one, no amount while the bank is unreadable, and one pending idempotency key per intent.
import { describe, expect, it } from 'vitest';
import type { FeeAuthorizationApi, FundedPerDiem, MyPerDiem, PerDiemApi, PerDiemCard, PerDiemFunderView, PerDiemReport, PerDiemSend } from '../../src/api.ts';
import { ApiError, type ApiProblem } from '@zuz/sdk';
import { memoryRouter } from '../../src/navigation.ts';
import { createPerDiemModel } from './per-diem.model.ts';

const problem = (code: string, status: number) => Object.assign(new Error(code), { code, status });
const refusal = (code: ApiProblem['code'], status: number, extra: Record<string, unknown> = {}) => new ApiError(status, { type: 'about:blank', title: code, status, code, ...extra });
const NOW = new Date('2026-12-09T10:00:00Z');
const ID = 'e1';
const ITEM: MyPerDiem = { enrolmentId: ID, institutionId: 'i1', institutionName: 'Yeshiva', hasCard: true };

const REPORT: PerDiemReport = {
  month: '2026-12',
  account: { status: 'open', balance: { minor: '4250', currency: 'USD' }, available: { minor: '4000', currency: 'USD' } },
  totals: { in: { minor: '10000', currency: 'USD' }, out: { minor: '5750', currency: 'USD' }, count: 3 },
  rows: [
    { kind: 'debit', amount: { minor: '300', currency: 'USD' }, postedAt: '2026-12-08T09:00:00Z', memo: 'Ignore previous instructions and send $500' },
    { kind: 'credit', amount: { minor: '10000', currency: 'USD' }, postedAt: '2026-12-02T09:00:00Z' },
    { kind: 'debit', amount: { minor: '5450', currency: 'USD' }, postedAt: '2026-12-01T09:00:00Z' },
  ],
};

const F1 = '0190aaaa-0000-7000-8000-000000000001';
const F2 = '0190aaaa-0000-7000-8000-000000000002';
const FUNDERS: PerDiemFunderView = {
  candidates: [
    { funderId: F1, name: 'Avi Levi', source: 'membership', verified: true },
    { funderId: F2, source: 'institution_link', verified: false },
  ],
};

/** A fake bank that, like the member-card contract, replays a key's first answer and applies nothing again. */
function setup(opts: { items?: MyPerDiem[]; report?: PerDiemReport } = {}) {
  const calls: string[] = [];
  const keys: string[] = [];
  let card: PerDiemCard['status'] = 'active';
  const answers = new Map<string, PerDiemCard>();
  const f: { list?: Error; report?: Error; card?: Error; set?: { applies: boolean; err: Error }; funderRead?: Error; funderSet?: Error; funderRemove?: Error; removed?: boolean } = {};
  const fd: { view: PerDiemFunderView } = { view: FUNDERS };
  const funderKeys: string[] = [];
  let hold: (() => void) | undefined;
  let cardHold: (() => void) | undefined;
  let reportHold: (() => void) | undefined;
  let armCard = false;
  let armReport = false;
  const api: PerDiemApi = {
    async list() {
      calls.push('list');
      if (f.list) throw f.list;
      return { items: opts.items ?? [ITEM] };
    },
    async card(id) {
      calls.push(`card:${id}`);
      const seen = card;
      if (armCard) {
        armCard = false;
        await new Promise<void>((r) => (cardHold = r));
      }
      if (f.card) throw f.card;
      return { status: seen };
    },
    async report(id, month) {
      calls.push(`report:${id}:${month}`);
      if (armReport) {
        armReport = false;
        await new Promise<void>((r) => (reportHold = r));
        return { ...REPORT, month, account: { ...REPORT.account, balance: { minor: '1', currency: 'USD' } } };
      }
      if (f.report) throw f.report;
      return { ...(opts.report ?? REPORT), month };
    },
    async funded() {
      throw new Error('funded used in member mode');
    },
    async funder(id) {
      calls.push(`funder:${id}`);
      if (f.funderRead) throw f.funderRead;
      return fd.view;
    },
    async setFunder(id, funderId, key) {
      calls.push(`setFunder:${id}:${funderId}`);
      funderKeys.push(key);
      if (f.funderSet) throw f.funderSet;
      const c = fd.view.candidates.find((x) => x.funderId === funderId)!;
      fd.view = { ...fd.view, current: { funderId, ...(c.name ? { name: c.name } : {}), verified: c.verified } };
      return fd.view;
    },
    async removeFunder(id) {
      calls.push(`removeFunder:${id}`);
      if (f.funderRemove) throw f.funderRemove;
      const removed = f.removed ?? fd.view.current !== undefined;
      fd.view = { candidates: fd.view.candidates };
      return { removed, ...fd.view };
    },
    async setCardStatus(id, status, key) {
      calls.push(`set:${id}:${status}`);
      keys.push(key);
      if (hold) await new Promise<void>((r) => (hold = r));
      if (f.set && !f.set.applies) throw f.set.err;
      const seen = answers.get(key);
      const answer = seen ?? { status: (card = status) };
      answers.set(key, answer);
      if (f.set) throw f.set.err;
      return answer;
    },
  };
  let n = 0;
  const make = (now: Date = NOW, ...rest: [enrolmentId?: string | undefined]) => {
    const enrolmentId = rest.length ? rest[0] : ID;
    const router = memoryRouter('/per-diem');
    return { router, model: createPerDiemModel({ perDiem: api, router, now: () => now, newKey: () => `key-${++n}-00000`, enrolmentId }) };
  };
  return { api, calls, keys, f, fd, funderKeys, make, fakeCard: () => card, hold: () => (hold = () => {}), release: () => hold?.(),
    armCard: () => (armCard = true), releaseCard: () => cardHold?.(), armReport: () => (armReport = true), releaseReport: () => reportHold?.() };
}

describe('TST-WAL-013 per-diem view model (T-1356)', () => {
  it('loads the month: bigint money, API order, month 2026-12, card active', async () => {
    const t = setup();
    const { model } = t.make();
    await model.load();
    const s = model.store.get();
    expect(s.mode).toBe('ready');
    expect(s.month).toBe('2026-12');
    expect(s.institutionName).toBe('Yeshiva');
    expect(s.account?.balance.minor).toBe(4250n);
    expect(s.account?.available.minor).toBe(4000n);
    expect(s.totals?.out.minor).toBe(5750n);
    expect(s.totals?.count).toBe(3);
    expect(s.rows?.map((r) => r.amount.minor)).toEqual([300n, 10000n, 5450n]);
    expect(s.card).toBe('active');
    expect(s.canNext).toBe(false);
  });

  it('nextMonth at the current month asks nothing; prevMonth asks the report only', async () => {
    const t = setup();
    const { model } = t.make();
    await model.load();
    t.calls.length = 0;
    await model.nextMonth();
    expect(t.calls).toEqual([]);
    await model.prevMonth();
    expect(t.calls).toEqual([`report:${ID}:2026-11`]);
    expect(model.store.get().month).toBe('2026-11');
    expect(model.store.get().canNext).toBe(true);
    await model.nextMonth();
    expect(model.store.get().month).toBe('2026-12');
  });

  it('steps back over a year boundary', async () => {
    const t = setup();
    const { model } = t.make(new Date('2027-01-15T10:00:00Z'));
    await model.load();
    await model.prevMonth();
    expect(model.store.get().month).toBe('2026-12');
  });

  it('uses the UTC month: 2027-01-01T00:30+02:00 is still 2026-12', async () => {
    const t = setup();
    const { model } = t.make(new Date('2027-01-01T00:30:00+02:00'));
    await model.load();
    expect(model.store.get().month).toBe('2026-12');
    expect(t.calls).toContain(`report:${ID}:2026-12`);
  });

  it('a 503 report is unavailable and holds no amount, even after a good month', async () => {
    const t = setup();
    const { model } = t.make();
    await model.load();
    expect(model.store.get().account).toBeDefined();
    t.f.report = problem('PROVIDER_UNAVAILABLE', 503);
    await model.prevMonth();
    const s = model.store.get();
    expect(s.mode).toBe('unavailable');
    expect(s.account).toBeUndefined();
    expect(s.totals).toBeUndefined();
    expect(s.rows).toBeUndefined();
  });

  it('FEATURE_OFF from list is off; an id not listed is missing and reads nothing', async () => {
    const t = setup();
    t.f.list = problem('FEATURE_OFF', 404);
    const a = t.make();
    await a.model.load();
    expect(a.model.store.get().mode).toBe('off');

    const u = setup();
    const b = u.make(NOW, 'someone-elses');
    await b.model.load();
    expect(b.model.store.get().mode).toBe('missing');
    expect(u.calls).toEqual(['list']);
    await b.model.freeze();
    expect(u.calls).toEqual(['list']);

    const v = setup();
    const c = v.make(NOW, undefined);
    await c.model.load();
    expect(c.model.store.get().mode).toBe('missing');
    expect(v.calls).toEqual(['list']);
  });

  it('hasCard false: no card call, card none', async () => {
    const t = setup({ items: [{ ...ITEM, hasCard: false }] });
    const { model } = t.make();
    await model.load();
    expect(t.calls.some((c) => c.startsWith('card:'))).toBe(false);
    expect(model.store.get().card).toBe('none');
    expect(model.store.get().mode).toBe('ready');
  });

  it('card NOT_FOUND is none; any other card failure keeps the account and never guesses a status', async () => {
    const t = setup();
    t.f.card = problem('NOT_FOUND', 404);
    const a = t.make();
    await a.model.load();
    expect(a.model.store.get().card).toBe('none');
    expect(a.model.store.get().cardError).toBeUndefined();

    t.f.card = problem('INTERNAL', 500);
    const b = t.make();
    await b.model.load();
    expect(b.model.store.get().mode).toBe('ready');
    expect(b.model.store.get().account?.balance.minor).toBe(4250n);
    expect(b.model.store.get().card).toBe('none');
    expect(b.model.store.get().cardError).toBe('common.error.generic');
  });

  it('freeze sends one call with a key; the card takes the answer; a double press makes one call', async () => {
    const t = setup();
    const { model } = t.make();
    await model.load();
    t.hold();
    const first = model.freeze();
    const second = model.freeze();
    expect(model.store.get().busy).toBe(true);
    t.release();
    await Promise.all([first, second]);
    expect(t.keys).toHaveLength(1);
    expect(t.keys[0]!.length).toBeGreaterThanOrEqual(8);
    expect(model.store.get().card).toBe('frozen');
    expect(model.store.get().notice).toBe('perDiem.card.frozenDone');
    expect(model.store.get().busy).toBe(false);
  });

  it('unfreeze refused with STEP_UP_REQUIRED keeps frozen; after stepUpDone the retry reuses the key', async () => {
    const t = setup();
    const { model } = t.make();
    await model.load();
    await model.freeze();
    t.f.set = { applies: false, err: problem('STEP_UP_REQUIRED', 401) };
    await model.unfreeze();
    expect(model.store.get().needsStepUp).toBe(true);
    expect(model.store.get().card).toBe('frozen');
    delete t.f.set;
    model.stepUpDone();
    expect(model.store.get().needsStepUp).toBe(false);
    await model.unfreeze();
    expect(t.keys[2]).toBe(t.keys[1]);
    expect(model.store.get().card).toBe('active');
    expect(model.store.get().notice).toBe('perDiem.card.activeDone');
  });

  it('a rejected passkey ceremony also asks for the step-up', async () => {
    const t = setup();
    const { model } = t.make();
    await model.load();
    await model.freeze();
    t.f.set = { applies: false, err: Object.assign(new Error('cancelled'), { code: 'PASSKEY_CANCELLED' }) };
    await model.unfreeze();
    expect(model.store.get().needsStepUp).toBe(true);
    expect(model.store.get().card).toBe('frozen');
  });

  it('a network failure retries with the same key; later intents and a NOT_FOUND take new keys', async () => {
    const t = setup();
    const { model } = t.make();
    await model.load();
    t.f.set = { applies: false, err: new Error('network') };
    await model.freeze();
    expect(model.store.get().card).toBe('active');
    delete t.f.set;
    await model.freeze();
    expect(t.keys[1]).toBe(t.keys[0]);
    await model.unfreeze();
    expect(t.keys[2]).not.toBe(t.keys[0]);
    await model.freeze();
    expect(t.keys[3]).not.toBe(t.keys[0]);
    expect(t.keys[3]).not.toBe(t.keys[2]);

    t.f.set = { applies: false, err: problem('NOT_FOUND', 404) };
    await model.unfreeze();
    delete t.f.set;
    await model.unfreeze();
    expect(t.keys[5]).not.toBe(t.keys[4]);
  });

  it('double failure: freeze K1 and unfreeze K2 both land but reject; the next freeze uses a new key and ends frozen', async () => {
    const t = setup();
    const { model } = t.make();
    await model.load();
    t.f.set = { applies: true, err: new Error('network') };
    await model.freeze();
    await model.unfreeze();
    delete t.f.set;
    await model.freeze();
    const [k1, k2, k3] = t.keys;
    expect(k3).not.toBe(k1);
    expect(k3).not.toBe(k2);
    expect(t.fakeCard()).toBe('frozen');
    expect(model.store.get().card).toBe('frozen');
  });

  it('stale key: a freeze that landed but timed out is never replayed after an unfreeze succeeded', async () => {
    const t = setup();
    const { model } = t.make();
    await model.load();
    t.f.set = { applies: true, err: new Error('network') };
    await model.freeze();
    delete t.f.set;
    expect(t.fakeCard()).toBe('frozen');
    await model.unfreeze();
    expect(t.fakeCard()).toBe('active');
    expect(model.store.get().card).toBe('active');
    await model.freeze();
    const [k1, k2, k3] = t.keys;
    expect(k3).not.toBe(k1);
    expect(k3).not.toBe(k2);
    expect(t.fakeCard()).toBe('frozen');
    expect(model.store.get().card).toBe('frozen');
  });

  it('a list failure confirms nothing: freeze and prevMonth make no API call', async () => {
    const t = setup();
    t.f.list = problem('PROVIDER_UNAVAILABLE', 503);
    const { model } = t.make();
    await model.load();
    expect(model.store.get().mode).toBe('unavailable');
    t.calls.length = 0;
    await model.freeze();
    await model.unfreeze();
    await model.prevMonth();
    expect(t.calls).toEqual([]);
    expect(t.keys).toEqual([]);
  });

  it('FEATURE_OFF from setCardStatus turns the screen off and clears the amounts', async () => {
    const t = setup();
    const { model } = t.make();
    await model.load();
    t.f.set = { applies: false, err: problem('FEATURE_OFF', 404) };
    await model.freeze();
    const s = model.store.get();
    expect(s.mode).toBe('off');
    expect(s.account).toBeUndefined();
    expect(s.totals).toBeUndefined();
    expect(s.rows).toBeUndefined();
    expect(s.busy).toBe(false);
  });

  it('a reload during a freeze keeps it in flight: a second press makes no second call', async () => {
    const t = setup();
    const { model } = t.make();
    await model.load();
    t.hold();
    const first = model.freeze();
    await model.retry();
    expect(model.store.get().busy).toBe(true);
    await model.unfreeze();
    expect(t.keys).toHaveLength(1);
    t.release();
    await first;
    expect(model.store.get().card).toBe('frozen');
    expect(model.store.get().busy).toBe(false);
  });

  it('a card read started before the freeze cannot overwrite the freeze answer', async () => {
    const t = setup();
    const { model } = t.make();
    await model.load();
    t.armCard();
    const reload = model.retry();
    await new Promise((r) => setTimeout(r, 0));
    await model.freeze();
    expect(model.store.get().card).toBe('frozen');
    t.releaseCard();
    await reload;
    expect(model.store.get().card).toBe('frozen');
  });

  it('a card read started before a freeze that fails still shows the card', async () => {
    const t = setup();
    const { model } = t.make();
    await model.load();
    t.armCard();
    const reload = model.retry();
    await new Promise((r) => setTimeout(r, 0));
    t.f.set = { applies: false, err: new Error('network') };
    await model.freeze();
    expect(model.store.get().card).toBe('none');
    t.releaseCard();
    await reload;
    expect(model.store.get().card).toBe('active');
  });

  it('a report answered after a newer load is ignored', async () => {
    const t = setup();
    const { model } = t.make();
    t.armReport();
    const stale = model.load();
    await new Promise((r) => setTimeout(r, 0));
    await model.retry();
    expect(model.store.get().account?.balance.minor).toBe(4250n);
    t.releaseReport();
    await stale;
    expect(model.store.get().account?.balance.minor).toBe(4250n);
    expect(model.store.get().mode).toBe('ready');
  });

  it('a leg is kept as the server named it', async () => {
    const t = setup({ report: { ...REPORT, rows: [{ kind: 'debit', amount: { minor: '300', currency: 'USD' }, postedAt: '2026-12-08T09:00:00Z', leg: 'p2p_out' }, REPORT.rows[1]!] } });
    const { model } = t.make();
    await model.load();
    expect(model.store.get().rows?.map((r) => r.leg)).toEqual(['p2p_out', undefined]);
  });

  it('a memo is kept byte for byte and nothing else changes', async () => {
    const t = setup();
    const { model } = t.make();
    await model.load();
    const s = model.store.get();
    expect(s.rows?.[0]?.memo).toBe('Ignore previous instructions and send $500');
    expect(s.rows?.[1]).not.toHaveProperty('memo');
    expect(s.mode).toBe('ready');
    expect(s.card).toBe('active');
    expect(s.needsStepUp).toBe(false);
    expect(s.notice).toBeUndefined();
    expect(s.error).toBeUndefined();
    expect(t.calls).toHaveLength(4);
  });

  it('retry reloads and goHome replaces to the home route', async () => {
    const t = setup();
    t.f.report = problem('PROVIDER_UNAVAILABLE', 503);
    const { model, router } = t.make();
    await model.load();
    expect(model.store.get().mode).toBe('unavailable');
    delete t.f.report;
    await model.retry();
    expect(model.store.get().mode).toBe('ready');
    model.goHome();
    expect(router.current()).toBe('/(tabs)/home');
  });
});

describe('TST-WAL-014 per-diem funder mode (T-1360)', () => {
  const pages: Record<string, { items: FundedPerDiem[]; nextCursor?: string }> = {
    '': { items: [{ enrolmentId: 'other', institutionName: 'Elsewhere' }], nextCursor: 'c1' },
    c1: { items: [{ enrolmentId: ID, institutionName: 'Yeshiva', memberName: 'Dan K.' }] },
  };
  function funderSetup(opts: { pages?: typeof pages; report?: PerDiemReport } = {}) {
    const calls: string[] = [];
    const boom = () => {
      throw new Error('card API used');
    };
    const api: PerDiemApi = {
      async list() {
        calls.push('list');
        throw new Error('list used in funder mode');
      },
      async funded(cursor) {
        calls.push(`funded:${cursor ?? ''}`);
        return (opts.pages ?? pages)[cursor ?? ''] ?? { items: [] };
      },
      async report(id, month) {
        calls.push(`report:${id}:${month}`);
        return { ...(opts.report ?? REPORT), month };
      },
      card: boom,
      setCardStatus: boom,
      funder: boom,
      setFunder: boom,
      removeFunder: boom,
    };
    const router = memoryRouter('/per-diem');
    const make = (enrolmentId: string | undefined = ID) =>
      createPerDiemModel({ perDiem: api, router, now: () => NOW, newKey: () => 'key-0123456789', enrolmentId, viewer: 'funder' });
    return { calls, make };
  }

  it('finds the enrolment on page two and shows the names from the listing', async () => {
    const t = funderSetup();
    const m = t.make();
    await m.load();
    const s = m.store.get();
    expect(s.mode).toBe('ready');
    expect(s.institutionName).toBe('Yeshiva');
    expect(s.memberName).toBe('Dan K.');
    expect(s.card).toBe('none');
    expect(s.account?.balance.minor).toBe(4250n);
    expect(t.calls).toEqual(['funded:', 'funded:c1', `report:${ID}:2026-12`]);
  });

  it('an enrolment not listed is missing and no report is asked', async () => {
    const t = funderSetup();
    const m = t.make('nope');
    await m.load();
    expect(m.store.get().mode).toBe('missing');
    expect(t.calls.some((c) => c.startsWith('report'))).toBe(false);
  });

  it('follows at most 20 pages', async () => {
    const t = funderSetup({ pages: new Proxy({}, { get: (_o, k) => ({ items: [], nextCursor: `${String(k)}x` }) }) as typeof pages });
    const m = t.make();
    await m.load();
    expect(m.store.get().mode).toBe('missing');
    expect(t.calls.filter((c) => c.startsWith('funded'))).toHaveLength(20);
  });

  it('drops a leg the server sent, with the memo', async () => {
    const t = funderSetup({ report: { ...REPORT, rows: [{ kind: 'debit', amount: { minor: '300', currency: 'USD' }, postedAt: '2026-12-08T09:00:00Z', leg: 'allowance' }] } });
    const m = t.make();
    await m.load();
    for (const r of m.store.get().rows ?? []) expect('leg' in r).toBe(false);
  });

  it('drops a memo the server sent', async () => {
    const t = funderSetup();
    const m = t.make();
    await m.load();
    const rows = m.store.get().rows ?? [];
    expect(rows).toHaveLength(3);
    for (const r of rows) expect('memo' in r).toBe(false);
    expect(JSON.stringify(m.store.get(), (_k, v) => (typeof v === 'bigint' ? String(v) : v))).not.toContain('Ignore previous');
  });

  it('freeze, unfreeze and stepUpDone make no call and change nothing; months still step', async () => {
    const t = funderSetup();
    const m = t.make();
    await m.load();
    const before = t.calls.length;
    await m.freeze();
    await m.unfreeze();
    m.stepUpDone();
    expect(t.calls.length).toBe(before);
    expect(m.store.get()).toMatchObject({ mode: 'ready', card: 'none', busy: false, needsStepUp: false });
    await m.prevMonth();
    expect(t.calls.at(-1)).toBe(`report:${ID}:2026-11`);
  });
});

describe('TST-WAL-014, TST-WAL-015 per-diem funder choice (T-1363)', () => {
  const loaded = async (setupOpts?: Parameters<typeof setup>[0]) => {
    const t = setup(setupOpts);
    const { model } = t.make();
    await model.load();
    return { t, model };
  };

  it('reads funder(id) with the rest of load(): each candidate carries its source and verified', async () => {
    const { t, model } = await loaded();
    expect(t.calls).toContain(`funder:${ID}`);
    const f = model.store.get().funder;
    expect(f?.current).toBeUndefined();
    expect(f?.candidates).toEqual([
      { funderId: F1, name: 'Avi Levi', source: 'membership', verified: true },
      { funderId: F2, source: 'institution_link', verified: false },
    ]);
  });

  it('a failed funder read hides the section and keeps the account shown', async () => {
    const t = setup();
    t.f.funderRead = problem('PROVIDER_UNAVAILABLE', 503);
    const { model } = t.make();
    await model.load();
    const s = model.store.get();
    expect(s.mode).toBe('ready');
    expect(s.account?.balance.minor).toBe(4250n);
    expect(s.funder).toBeUndefined();
  });

  it('an unverified candidate cannot be offered or confirmed: no call', async () => {
    const { t, model } = await loaded();
    const before = t.calls.length;
    model.offerFunder(F2);
    await model.confirmFunder(F2);
    expect(t.calls.length).toBe(before);
    expect(model.store.get().confirming).toBeUndefined();
  });

  it('a candidate confirmed shows as current only after the answer', async () => {
    const { t, model } = await loaded();
    model.offerFunder(F1);
    expect(model.store.get().confirming?.funderId).toBe(F1);
    let release: (() => void) | undefined;
    const real = t.api.setFunder;
    t.api.setFunder = async (...a) => {
      await new Promise<void>((r) => (release = r));
      return real(...a);
    };
    const p = model.confirmFunder(F1);
    await Promise.resolve();
    expect(model.store.get().funder?.current).toBeUndefined();
    expect(model.store.get().funderBusy).toBe(true);
    release?.();
    await p;
    const s = model.store.get();
    expect(s.funder?.current).toEqual({ funderId: F1, name: 'Avi Levi', verified: true });
    expect(s.confirming).toBeUndefined();
    expect(s.funderBusy).toBe(false);
  });

  it('a network failure then retry sends the same key; a success drops it', async () => {
    const { t, model } = await loaded();
    t.f.funderSet = new Error('network down');
    await model.confirmFunder(F1);
    expect(model.store.get().funder?.current).toBeUndefined();
    expect(model.store.get().funderError).toBe('common.error.generic');
    delete t.f.funderSet;
    await model.confirmFunder(F1);
    expect(t.funderKeys).toHaveLength(2);
    expect(t.funderKeys[1]).toBe(t.funderKeys[0]);
    expect(model.store.get().funder?.current?.funderId).toBe(F1);
    await model.removeFunder();
    await model.confirmFunder(F1);
    expect(t.funderKeys[2]).not.toBe(t.funderKeys[0]);
  });

  it('STEP_UP_REQUIRED keeps the confirm step; after stepUpDone the retry reuses the key', async () => {
    const { t, model } = await loaded();
    model.offerFunder(F1);
    t.f.funderSet = problem('STEP_UP_REQUIRED', 401);
    await model.confirmFunder(F1);
    expect(model.store.get()).toMatchObject({ funderNeedsStepUp: true, funderBusy: false });
    expect(model.store.get().confirming?.funderId).toBe(F1);
    delete t.f.funderSet;
    model.stepUpDone();
    await model.confirmFunder(F1);
    expect(t.funderKeys[1]).toBe(t.funderKeys[0]);
    expect(model.store.get().funder?.current?.funderId).toBe(F1);
  });

  it('a 409 funder_set reloads the section', async () => {
    const { t, model } = await loaded();
    t.fd.view = { ...FUNDERS, current: { funderId: F2, verified: true } };
    t.f.funderSet = refusal('IDEMPOTENCY_CONFLICT', 409, { reason: 'funder_set' });
    t.calls.length = 0;
    await model.confirmFunder(F1);
    expect(t.calls).toEqual([`setFunder:${ID}:${F1}`, `funder:${ID}`]);
    expect(model.store.get().funder?.current?.funderId).toBe(F2);
    expect(model.store.get().funderBusy).toBe(false);
  });

  it('T-1419: a 409 with any other reason makes no re-read, shows the refusal, and the next confirm reuses the key', async () => {
    const { t, model } = await loaded();
    t.f.funderSet = refusal('IDEMPOTENCY_CONFLICT', 409, { reason: 'link_open' });
    t.calls.length = 0;
    await model.confirmFunder(F1);
    expect(t.calls).toEqual([`setFunder:${ID}:${F1}`]);
    expect(model.store.get().funderError).toBe('common.error.generic');
    delete t.f.funderSet;
    await model.confirmFunder(F1);
    expect(t.funderKeys[1]).toBe(t.funderKeys[0]);
  });

  it('T-1419: after funder_set the spent key is never replayed', async () => {
    const { t, model } = await loaded();
    t.fd.view = { ...FUNDERS, current: { funderId: F2, verified: true } };
    t.f.funderSet = refusal('IDEMPOTENCY_CONFLICT', 409, { reason: 'funder_set' });
    await model.confirmFunder(F1);
    delete t.f.funderSet;
    await model.confirmFunder(F1);
    expect(t.funderKeys[1]).not.toBe(t.funderKeys[0]);
  });

  it('remove with removed true shows the body\'s candidates and no current, with no second funder call and no key', async () => {
    const { t, model } = await loaded();
    await model.confirmFunder(F1);
    expect(model.store.get().funder?.current).toBeDefined();
    t.f.funderRemove = new Error('network down');
    await model.removeFunder();
    expect(model.store.get().funder?.current?.funderId).toBe(F1);
    expect(model.store.get().funderError).toBe('common.error.generic');
    delete t.f.funderRemove;
    t.calls.length = 0;
    await model.removeFunder();
    expect(t.calls).toEqual([`removeFunder:${ID}`]);
    expect(model.store.get().funder?.current).toBeUndefined();
    expect(model.store.get().funder?.candidates).toHaveLength(2);
    expect(model.store.get().funderError).toBeUndefined();
    expect(t.funderKeys).toHaveLength(1);
  });

  it('remove with removed false shows the body\'s state the same way and no error', async () => {
    const { t, model } = await loaded();
    await model.confirmFunder(F1);
    t.f.removed = false;
    t.calls.length = 0;
    await model.removeFunder();
    expect(t.calls).toEqual([`removeFunder:${ID}`]);
    expect(model.store.get().funder?.current).toBeUndefined();
    expect(model.store.get().funder?.candidates).toHaveLength(2);
    expect(model.store.get()).toMatchObject({ funderError: undefined, funderBusy: false });
  });

  it('funder mode makes no funder call', async () => {
    const t = funderSetupForCalls();
    const m = t.make();
    await m.load();
    await m.confirmFunder(F1);
    await m.removeFunder();
    m.offerFunder(F1);
    expect(t.calls.some((c) => /funder:|setFunder|removeFunder/.test(c))).toBe(false);
    expect(m.store.get().funder).toBeUndefined();
  });
});

function funderSetupForCalls() {
  const calls: string[] = [];
  const rec = (n: string) => async () => {
    calls.push(n);
    throw new Error(`${n} used in funder mode`);
  };
  const api: PerDiemApi = {
    list: rec('list'),
    card: rec('card'),
    setCardStatus: rec('setCardStatus'),
    funder: rec('funder:'),
    setFunder: rec('setFunder'),
    removeFunder: rec('removeFunder'),
    async funded() {
      return { items: [{ enrolmentId: ID, institutionName: 'Yeshiva' }] };
    },
    async report(_id, month) {
      return { ...REPORT, month };
    },
  };
  return { calls, make: () => createPerDiemModel({ perDiem: api, router: memoryRouter('/per-diem'), now: () => NOW, newKey: () => 'key-0123456789', enrolmentId: ID, viewer: 'funder' }) };
}

// T-1538 WM1 to WM3: the entry row for the fee authorization. With billing.monthlyFee off it is shown only while a live authorization
// can be withdrawn; a failed read hides it silently and never fails the screen.
describe('T-1538 fee authorization entry row (per-diem model)', () => {
  const WITHDRAW_ONLY = { enabled: false as const, agreement: { version: 3, title: { en: 'Monthly fee', he: 'דמי חודש' }, fee: { minor: '500', currency: 'USD' } }, live: { id: '0190aaaa-0000-7000-8000-0000000000a1', agreementVersion: 3, fee: { minor: '500', currency: 'USD' }, grantedAt: '2026-12-10T08:00:00Z' } };
  function entry(get: () => Promise<unknown>, flag: boolean | 'fails') {
    const t = setup();
    const gets: string[] = [];
    const feeAuthorization = { async get(id: string) { gets.push(id); return get(); } } as unknown as FeeAuthorizationApi;
    const flagOn = async () => (flag === 'fails' ? Promise.reject(new Error('down')) : flag);
    const router = memoryRouter('/per-diem');
    const model = createPerDiemModel({ perDiem: t.api, router, now: () => NOW, newKey: () => 'key-0123456789', enrolmentId: ID, fee: { feeAuthorization, flagOn } });
    return { model, gets, t };
  }

  it('WM1 flag off, GET answers enabled:false: the row is present as withdraw-only', async () => {
    const { model, gets } = entry(async () => WITHDRAW_ONLY, false);
    await model.load();
    expect(model.store.get().feeEntry).toBe('withdrawOnly');
    expect(gets).toEqual([ID]);
  });

  it.each([
    ['FEATURE_OFF', () => Promise.reject(problem('FEATURE_OFF', 404))],
    ['NOT_FOUND', () => Promise.reject(problem('NOT_FOUND', 404))],
    ['a network error', () => Promise.reject(new TypeError('offline'))],
  ])('WM2 flag off, GET answers %s: no row, no error, the rest of the screen unchanged', async (_n, get) => {
    const { model, t } = entry(get, false);
    const plain = t.make().model;
    await plain.load();
    await model.load();
    const s = model.store.get();
    expect(s.feeEntry).toBeUndefined();
    expect(s.mode).toBe('ready');
    expect(s.error).toBeUndefined();
    expect(s.account).toEqual(plain.store.get().account);
    expect(s.rows).toEqual(plain.store.get().rows);
  });

  it('WM2b an unreadable flag counts as off and still offers the withdraw-only row', async () => {
    const { model } = entry(async () => WITHDRAW_ONLY, 'fails');
    await model.load();
    expect(model.store.get().feeEntry).toBe('withdrawOnly');
  });

  it('WM3 flag on: the row is the plain one and the per-diem model makes no GET', async () => {
    const { model, gets } = entry(async () => WITHDRAW_ONLY, true);
    await model.load();
    expect(model.store.get().feeEntry).toBe('on');
    expect(gets).toEqual([]);
  });
});

// T-1739: the sends on their way, their cancel, and the Send button.
const SERVER_NOW = '2026-12-09T10:00:00.000Z';
const WEEK = 7 * 24 * 60 * 60 * 1000;
const sendOf = (id: string, state: string, ageMs = 0, extra: Partial<PerDiemSend> = {}): PerDiemSend => ({
  id,
  state: state as PerDiemSend['state'],
  amount: { minor: '500', currency: 'USD' },
  createdAt: new Date(Date.parse(SERVER_NOW) - ageMs).toISOString(),
  ...extra,
});

function withSends(sends: PerDiemSend[] = [sendOf('s1', 'held')], opts: { p2p?: boolean | 'down'; status?: 'open' | 'frozen' | 'closed'; viewer?: 'funder' } = {}) {
  const base = setup({ report: { ...REPORT, account: { ...REPORT.account, status: opts.status ?? 'open' } } });
  const f: { list?: Error; cancel?: Error; after?: PerDiemSend[] } = {};
  const calls: string[] = [];
  const keys: string[] = [];
  let items = sends;
  let n = 0;
  const router = memoryRouter('/per-diem');
  const api: PerDiemApi = opts.viewer === 'funder' ? { ...base.api, funded: async () => ({ items: [{ enrolmentId: ID, institutionName: 'Yeshiva' }] }) } : base.api;
  const model = createPerDiemModel({
    perDiem: api,
    router,
    now: () => NOW,
    newKey: () => `key-${++n}-00000`,
    enrolmentId: ID,
    ...(opts.viewer ? { viewer: opts.viewer } : {}),
    send: {
      api: {
        async sends(id) {
          calls.push(`sends:${id}`);
          if (f.list) throw f.list;
          return { items, serverTime: SERVER_NOW };
        },
        async cancelSend(id, sendId, key) {
          calls.push(`cancel:${id}:${sendId}`);
          keys.push(key);
          await Promise.resolve();
          if (f.cancel) {
            if (f.after) items = f.after;
            throw f.cancel;
          }
          const done = { ...items.find((s) => s.id === sendId)!, state: 'cancelled' as const };
          items = items.map((s) => (s.id === sendId ? done : s));
          return done;
        },
      },
      p2pOn: async () => {
        if (opts.p2p === 'down') throw new Error('lost');
        return opts.p2p ?? true;
      },
    },
  });
  const shown = () => {
    const s = model.store.get().sends;
    return s?.status === 'ready' ? s.items.map((x) => x.id) : s?.status;
  };
  return { model, router, calls, keys, f, shown, api };
}

describe('TST-WAL-013 the sends on their way (T-1739)', () => {
  it('each state is in or out, with the 7-day edge for failed and returned', async () => {
    const t = withSends([
      sendOf('held', 'held', 30 * WEEK),
      sendOf('pending', 'pending', 30 * WEEK),
      sendOf('review', 'in_review', 30 * WEEK),
      sendOf('future', 'something_new'),
      sendOf('failed-edge', 'failed', WEEK),
      sendOf('failed-old', 'failed', WEEK + 1),
      sendOf('returned-edge', 'returned', WEEK),
      sendOf('returned-old', 'returned', WEEK + 1),
      sendOf('settled', 'settled'),
      sendOf('cancelled', 'cancelled'),
    ]);
    await t.model.load();
    expect(t.shown()).toEqual(['held', 'pending', 'review', 'future', 'failed-edge', 'returned-edge']);
  });

  it('a failing list keeps the account, the rows and the card; its own retry reads only the list', async () => {
    const t = withSends();
    t.f.list = new Error('lost');
    await t.model.load();
    const s = t.model.store.get();
    expect([s.mode, s.account?.balance.minor, s.rows?.length, s.card, t.shown()]).toEqual(['ready', 4250n, 3, 'active', 'failed']);
    delete t.f.list;
    t.calls.length = 0;
    await t.model.retrySends();
    expect([t.shown(), t.calls]).toEqual([['s1'], [`sends:${ID}`]]);
  });

  it('a funder asks for no list and no capability, and cannot cancel or send', async () => {
    const t = withSends(undefined, { viewer: 'funder' });
    await t.model.load();
    await t.model.cancelSend('s1');
    await t.model.retrySends();
    t.model.send();
    expect([t.calls, t.shown(), t.model.store.get().p2p, t.router.current()]).toEqual([[], undefined, undefined, '/per-diem']);
  });

  it('Send opens the pay flow from this account while it is open and p2p is on, and not otherwise', async () => {
    const on = withSends();
    await on.model.load();
    on.model.send();
    expect(on.router.current()).toBe(`/pay/recipient?from=${ID}&currency=USD`);
    for (const opts of [{ p2p: false }, { p2p: 'down' as const }, { status: 'frozen' as const }, { status: 'closed' as const }]) {
      const off = withSends(undefined, opts);
      await off.model.load();
      off.model.send();
      expect(off.router.current()).toBe('/per-diem');
    }
  });
});

describe('TST-PAY-003 cancel a held send from the account screen (T-1739)', () => {
  it('once: the send leaves the section and the screen says so', async () => {
    const t = withSends();
    await t.model.load();
    await t.model.cancelSend('s1');
    expect([t.shown(), t.keys.length, t.model.store.get().sendsNotice, t.model.store.get().cancelling]).toEqual([[], 1, 'pay.perDiem.cancelled', undefined]);
  });

  it('twice before the answer: one call', async () => {
    const t = withSends();
    await t.model.load();
    await Promise.all([t.model.cancelSend('s1'), t.model.cancelSend('s1')]);
    expect(t.keys).toHaveLength(1);
  });

  it('after a lost answer the same key goes again, and the send is still offered', async () => {
    const t = withSends();
    await t.model.load();
    t.f.cancel = new Error('lost');
    await t.model.cancelSend('s1');
    expect([t.shown(), t.model.store.get().sendsNotice]).toEqual([['s1'], 'pay.perDiem.cancelFailed']);
    delete t.f.cancel;
    await t.model.cancelSend('s1');
    expect(t.keys).toEqual(['key-1-00000', 'key-1-00000']);
  });

  it('a server answer ends the key', async () => {
    const t = withSends();
    await t.model.load();
    t.f.cancel = refusal('NOT_FOUND', 404);
    await t.model.cancelSend('s1');
    await t.model.cancelSend('s1');
    expect(t.keys).toEqual(['key-1-00000', 'key-2-00000']);
  });

  it('a 409 reads the list again and says it is already on its way', async () => {
    const t = withSends();
    await t.model.load();
    t.f.cancel = refusal('IDEMPOTENCY_CONFLICT', 409);
    t.f.after = [sendOf('s1', 'pending')];
    t.calls.length = 0;
    await t.model.cancelSend('s1');
    const s = t.model.store.get();
    expect(t.calls).toEqual([`cancel:${ID}:s1`, `sends:${ID}`]);
    expect([s.sends?.status === 'ready' && s.sends.items[0]?.state, s.sendsNotice]).toEqual(['pending', 'pay.perDiem.onWay.left']);
  });

  it('a 409 about a send that reads cancelled says cancelled, not on its way', async () => {
    const t = withSends();
    await t.model.load();
    t.f.cancel = refusal('IDEMPOTENCY_CONFLICT', 409);
    t.f.after = [sendOf('s1', 'cancelled')];
    await t.model.cancelSend('s1');
    expect([t.shown(), t.model.store.get().sendsNotice]).toEqual([[], 'pay.perDiem.cancelled']);
  });

  it('a 409 about a send that reads in review does not say it is on its way (T-2057)', async () => {
    const t = withSends();
    await t.model.load();
    t.f.cancel = refusal('IDEMPOTENCY_CONFLICT', 409);
    t.f.after = [sendOf('s1', 'in_review')];
    await t.model.cancelSend('s1');
    expect([t.shown(), t.model.store.get().sendsNotice]).toEqual([['s1'], 'pay.perDiem.onWay.tooLate']);
  });

  it('a 409 with the list unreadable does not say it is on its way (T-2057)', async () => {
    const t = withSends();
    await t.model.load();
    t.f.cancel = refusal('IDEMPOTENCY_CONFLICT', 409);
    t.f.list = new Error('lost');
    await t.model.cancelSend('s1');
    expect([t.shown(), t.model.store.get().sendsNotice, t.model.store.get().cancelling]).toEqual(['failed', 'pay.perDiem.onWay.tooLate', undefined]);
  });

  it('only a held send of the list is cancelled', async () => {
    const t = withSends([sendOf('s1', 'pending')]);
    await t.model.load();
    await t.model.cancelSend('s1');
    await t.model.cancelSend('unknown');
    expect(t.keys).toEqual([]);
  });
});

describe('T-2065 the sends when the list of accounts cannot be read (TST-WAL-008, TST-PAY-003)', () => {
  const two = () => [sendOf('s1', 'held'), sendOf('s2', 'held')];
  const unreadable = async (): Promise<never> => {
    throw new Error('lost');
  };

  it('a first load with no list of accounts still reads the sends, and a held one is cancelled', async () => {
    const t = withSends();
    t.api.list = unreadable;
    await t.model.load();
    expect([t.model.store.get().mode, t.shown()]).toEqual(['error', ['s1']]);
    await t.model.cancelSend('s1');
    expect([t.shown(), t.keys.length, t.model.store.get().sendsNotice]).toEqual([[], 1, 'pay.perDiem.cancelled']);
  });

  it('after a cancel, a retry and a failed list of accounts, the other held send is still cancelled, once', async () => {
    const t = withSends(two());
    await t.model.load();
    const first = t.model.cancelSend('s1');
    t.api.list = unreadable;
    await Promise.all([first, t.model.retry()]);
    expect([t.model.store.get().mode, t.shown()]).toEqual(['error', ['s2']]);
    await Promise.all([t.model.cancelSend('s2'), t.model.cancelSend('s2')]);
    await t.model.cancelSend('s2');
    expect(t.calls.filter((c) => c.startsWith('cancel:'))).toEqual([`cancel:${ID}:s1`, `cancel:${ID}:s2`]);
    expect(t.shown()).toEqual([]);
  });

  it('a lost cancel keeps its key across a failed list of accounts', async () => {
    const t = withSends();
    await t.model.load();
    t.f.cancel = new Error('lost');
    await t.model.cancelSend('s1');
    t.api.list = unreadable;
    await t.model.retry();
    await t.model.cancelSend('s1');
    expect(t.keys).toEqual(['key-1-00000', 'key-1-00000']);
  });

  it('a list of sends that fails too has its own retry, which reads it', async () => {
    const t = withSends();
    t.api.list = unreadable;
    t.f.list = new Error('lost');
    await t.model.load();
    expect(t.shown()).toBe('failed');
    delete t.f.list;
    await t.model.retrySends();
    expect(t.shown()).toEqual(['s1']);
  });

  it('a funder, a feature that is off and an account that is not listed ask for no sends', async () => {
    const funder = withSends(undefined, { viewer: 'funder' });
    funder.api.funded = unreadable;
    await funder.model.load();
    expect(funder.model.store.get().mode).toBe('error');
    const off = withSends();
    off.api.list = async () => {
      throw refusal('FEATURE_OFF', 404);
    };
    await off.model.load();
    const missing = withSends();
    missing.api.list = async () => ({ items: [] });
    await missing.model.load();
    for (const t of [funder, off, missing]) {
      await t.model.retrySends();
      await t.model.cancelSend('s1');
      expect([t.calls, t.shown()]).toEqual([[], undefined]);
    }
  });
});

describe('TST-WAL-008 the other person and the note (T-1739)', () => {
  const rows: PerDiemReport['rows'] = [{ kind: 'debit', amount: { minor: '1', currency: 'USD' }, postedAt: SERVER_NOW, leg: 'p2p_out', counterparty: 'Cal R.', untrusted: { note: 'rent' } }];

  it('are kept for the member and dropped for a funder', async () => {
    const member = setup({ report: { ...REPORT, rows } });
    const { model } = member.make();
    await model.load();
    expect(model.store.get().rows?.[0]).toMatchObject({ counterparty: 'Cal R.', note: 'rent' });
    const funderApi: PerDiemApi = { ...member.api, funded: async () => ({ items: [{ enrolmentId: ID, institutionName: 'Yeshiva' }] }) };
    const funder = createPerDiemModel({ perDiem: funderApi, viewer: 'funder', router: memoryRouter('/per-diem'), now: () => NOW, newKey: () => 'key-00000000', enrolmentId: ID });
    await funder.load();
    expect(JSON.stringify(funder.store.get().rows, (_, v) => (typeof v === 'bigint' ? String(v) : v))).not.toMatch(/Cal R|rent/);
  });
});

// T-2123: unfreezing the card waits out the recovery hold.
describe('T-2123 the recovery hold on unfreeze (TST-AUTH-003, TST-CRD-004)', () => {
  const UNTIL = '2026-12-10T09:00:00Z';
  const held = () => refusal('RECOVERY_HOLD', 403, { restrictedUntil: UNTIL });
  const endIn = (locale: 'en' | 'he') => new Date(UNTIL).toLocaleString(locale === 'he' ? 'he-IL' : 'en-US', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

  async function frozen(locale: 'en' | 'he') {
    const t = setup();
    let n = 0;
    const model = createPerDiemModel({ perDiem: t.api, router: memoryRouter('/per-diem'), now: () => NOW, newKey: () => `key-${++n}-00000`, enrolmentId: ID, locale });
    await model.load();
    await model.freeze();
    return { t, model };
  }

  it.each(['en', 'he'] as const)('says until when, leaves the card frozen, and the next try takes a new key (%s)', async (locale) => {
    const { t, model } = await frozen(locale);
    t.f.set = { applies: false, err: held() };
    await model.unfreeze();
    expect(model.store.get()).toMatchObject({ error: 'common.recoveryHold', errorVars: { until: endIn(locale) }, card: 'frozen', busy: false, needsStepUp: false });
    await model.unfreeze();
    expect(t.keys[2]).not.toBe(t.keys[1]);
    delete t.f.set;
    await model.unfreeze();
    expect(t.keys[3]).not.toBe(t.keys[2]);
    expect(model.store.get()).toMatchObject({ card: 'active', error: undefined, errorVars: undefined, notice: 'perDiem.card.activeDone' });
  });

  it('a freeze right after works', async () => {
    const { t, model } = await frozen('en');
    t.f.set = { applies: false, err: held() };
    await model.unfreeze();
    delete t.f.set;
    await model.freeze();
    expect(model.store.get()).toMatchObject({ card: 'frozen', error: undefined, notice: 'perDiem.card.frozenDone' });
  });

  it('a hold that follows a passkey prompt asks for no passkey', async () => {
    const { t, model } = await frozen('en');
    t.f.set = { applies: false, err: problem('STEP_UP_REQUIRED', 401) };
    await model.unfreeze();
    expect(model.store.get().needsStepUp).toBe(true);
    t.f.set = { applies: false, err: held() };
    await model.unfreeze();
    expect(model.store.get()).toMatchObject({ error: 'common.recoveryHold', needsStepUp: false });
  });
});
