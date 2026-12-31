// TST-INS-029 (T-2384): the browser's record of an open payment to one beneficiary. It holds no name, a record that cannot be written stops the
// call, one that cannot be read closes the payment, and two tabs of one member share it, with the browser's lock or without.
import { describe, expect, it, vi } from 'vitest';
import { fundStore, type FundLocks, type FundStorage } from './fund-member-store.ts';
import { fundMember, isOpen, newPayment, recall, type FundDeps, type Order, type Payment } from './fund-member.ts';

const KEY = 'zuz.fund-member:i1:m1';
const fifty = { minor: 5000n, currency: 'USD' };

function memory() {
  const items = new Map<string, string>();
  const storage = {
    items,
    /** How many writes go through before the storage takes no more. */
    room: Infinity,
    getItem: (k: string) => items.get(k) ?? null,
    setItem: (k: string, v: string) => {
      if (storage.room-- <= 0) throw new Error('QuotaExceededError');
      items.set(k, v);
    },
    removeItem: (k: string) => void items.delete(k),
  };
  return storage;
}

/** The browser's locks: one holder of a name at a time; `ifAvailable` answers null while it is held. */
function webLocks(): FundLocks {
  const held = new Map<string, Promise<unknown>>();
  const request = async (name: string, a: unknown, b?: unknown): Promise<unknown> => {
    const callback = (b ?? a) as (lock: unknown) => Promise<unknown>;
    if (b && held.has(name)) return callback(null);
    while (held.has(name)) await held.get(name);
    const running = callback({ name });
    held.set(name, running.then(() => void held.delete(name), () => void held.delete(name)));
    return running;
  };
  return { request: request as FundLocks['request'] };
}

/** An API that makes a schedule per key and pays once per schedule and date. */
function server() {
  const s = { schedules: new Map<string, string>(), runs: new Set<string>(), calls: [] as string[], lose: [] as ('make' | 'run')[] };
  const lost = (call: 'make' | 'run') => {
    s.calls.push(call);
    if (s.lose[0] !== call) return false;
    s.lose.shift();
    return true;
  };
  const amount = { minor: '5000', currency: 'USD' as const };
  const deps: Omit<FundDeps, 'store' | 'newKey' | 'stepUp'> = {
    makeSchedule: async (body, key) => {
      const gone = lost('make');
      if (!s.schedules.has(key)) s.schedules.set(key, `s${s.schedules.size + 1}`);
      if (gone) throw new Error('network down');
      const id = s.schedules.get(key)!;
      const ran = s.runs.has(`${id}:2026-12-30`);
      return { ok: true, value: { id, name: body.name, amount: body.amount, cadence: 'once', cohort: { kind: 'listed', memberCount: 1 }, rail: 'per_diem', ...(ran ? {} : { nextDate: '2026-12-30' }) } };
    },
    run: async (scheduleId, date) => {
      const gone = lost('run');
      s.runs.add(`${scheduleId}:${date}`);
      if (gone) throw new Error('network down');
      return { ok: true, value: { workflowId: 'w', status: 'completed', memberCount: 1, total: amount, rail: 'per_diem' } };
    },
    look: async (scheduleId) => {
      s.calls.push('look');
      const ran = s.runs.has(`${scheduleId}:2026-12-30`);
      const value = { workflowId: 'w', scheduleId, scheduleName: 'n', runDate: '2026-12-30', status: 'completed' as const, memberCount: 1, total: amount, paidTotal: amount, paid: 1, failed: 0, pending: 0, approvedBy: [], requestedByMe: true };
      return { ok: true, value: ran ? value : undefined };
    },
  };
  return { s, deps };
}

/** One browser and its API; each `tab` is a card with its own memory and the shared record. */
function browser(locks?: FundLocks) {
  const storage = memory();
  const api = server();
  let n = 0;
  const tab = (stepUp: FundDeps['stepUp'] = async () => true, institutionId = 'i1', memberId = 'm1') => {
    const deps: FundDeps = { ...api.deps, stepUp, newKey: () => `key-${++n}`, store: fundStore(institutionId, memberId, () => storage, () => locks) };
    const payment: Payment = newPayment();
    const order: Order = { memberId, memberName: 'Noa', locale: 'en', amountText: '50' };
    return { deps, payment, send: (amountText = '50') => fundMember(deps, payment, { ...order, amountText }) };
  };
  return { storage, ...api, tab };
}

/** A passkey that is answered when the test says. */
function passkey() {
  let give = (_: boolean) => {};
  const stepUp = vi.fn(() => new Promise<boolean>((resolve) => (give = resolve)));
  return { stepUp, give: () => give(true) };
}

describe('what the record holds (T-2384)', () => {
  it('the amount, the two keys, the language, and the schedule once it is made; no name', async () => {
    const b = browser();
    const tab = b.tab();
    b.s.lose = ['make', 'run'];
    await tab.send();
    expect(JSON.parse(b.storage.items.get(KEY)!)).toEqual({ amount: { minor: '5000', currency: 'USD' }, keys: { schedule: 'key-1', run: 'key-2' }, locale: 'en' });
    vi.spyOn(tab.deps, 'look').mockResolvedValue({ ok: false, code: 'NO_ANSWER' });
    await tab.send();
    expect(JSON.parse(b.storage.items.get(KEY)!)).toEqual({ amount: { minor: '5000', currency: 'USD' }, keys: { schedule: 'key-1', run: 'key-2' }, made: { scheduleId: 's1', date: '2026-12-30' }, locale: 'en' });
    expect(b.storage.items.get(KEY)).not.toContain('Noa');
    expect([...b.storage.items.keys()]).toEqual([KEY]);
  });

  it('a schedule with no date is kept with none, and read back', () => {
    const store = browser().tab().deps.store;
    const record = { amount: { minor: '5000', currency: 'USD' as const }, keys: { schedule: 'a', run: 'b' }, made: { scheduleId: 's1', date: undefined }, locale: 'he' as const };
    expect(store.write(record)).toBe(true);
    expect(store.read()).toEqual(record);
  });
});

describe('a record that cannot be written (T-2384)', () => {
  it('before the first call: no call is made, and it reads as nothing sent', async () => {
    const b = browser();
    const tab = b.tab();
    b.storage.room = 0;
    expect(await tab.send()).toEqual({ kind: 'unsaved' });
    expect(b.s.calls).toEqual([]);
    expect(b.storage.items.size).toBe(0);
  });

  it('once the schedule is made: no run is sent, the payment stays open, and the next press is the same one', async () => {
    const b = browser();
    const tab = b.tab();
    b.storage.room = 1;
    expect(await tab.send()).toEqual({ kind: 'unsaved' });
    expect(b.s.calls).toEqual(['make']);
    // The record is there, so the card's amount is closed.
    expect(isOpen(tab.payment)).toBe(true);
    expect(await tab.send('70')).toEqual({ kind: 'unsaved' });
    expect(b.s.calls).toEqual(['make', 'make']);
    b.storage.room = Infinity;
    expect(await tab.send('70')).toEqual({ kind: 'paid', amount: fifty });
    expect([b.s.schedules.size, b.s.runs.size]).toEqual([1, 1]);
  });
});

describe('a record that cannot be read (T-2384)', () => {
  const good = { amount: { minor: '5000', currency: 'USD' }, keys: { schedule: 'a', run: 'b' }, locale: 'en' };
  it.each([
    ['not JSON', '{'],
    ['empty', ''],
    ['null', 'null'],
    ['another shape', '[]'],
    ['no keys', JSON.stringify({ ...good, keys: undefined })],
    ['one key', JSON.stringify({ ...good, keys: { schedule: 'a' } })],
    ['no amount', JSON.stringify({ ...good, amount: undefined })],
    ['a zero amount', JSON.stringify({ ...good, amount: { minor: '0', currency: 'USD' } })],
    ['a number for an amount', JSON.stringify(good).replace('"5000"', '5000')],
    ['an amount over the limit', JSON.stringify({ ...good, amount: { minor: '1000001', currency: 'USD' } })],
    ['another currency', JSON.stringify({ ...good, amount: { minor: '5000', currency: 'ILS' } })],
    ['no language', JSON.stringify({ ...good, locale: undefined })],
    ['a schedule with no id', JSON.stringify({ ...good, made: { date: '2026-12-30' } })],
    ['a schedule that is null', JSON.stringify({ ...good, made: null })],
    ['a date that is not one', JSON.stringify({ ...good, made: { scheduleId: 's1', date: 'soon' } })],
  ])('%s: the card is closed, nothing is sent and it is left as it is', async (_what, raw) => {
    const b = browser();
    const tab = b.tab();
    b.storage.items.set(KEY, raw);
    expect(recall(tab.deps.store, tab.payment, { memberId: 'm1', memberName: 'Noa' })).toBe('damaged');
    expect(await tab.send()).toEqual({ kind: 'unreadable' });
    expect(b.s.calls).toEqual([]);
    expect(b.storage.items.get(KEY)).toBe(raw);
  });

  it('storage the browser does not let be read is the same', async () => {
    const storage: FundStorage = { getItem: () => { throw new Error('SecurityError'); }, setItem: () => {}, removeItem: () => {} };
    expect(fundStore('i1', 'm1', () => storage, () => undefined).read()).toBe('damaged');
  });

  it('one that turns unreadable during the passkey stops the press', async () => {
    const b = browser();
    const tab = b.tab(async () => {
      b.storage.items.set(KEY, '{');
      return true;
    });
    expect(await tab.send()).toEqual({ kind: 'unreadable' });
    expect(b.s.calls).toEqual([]);
  });
});

describe('each member of each institution has its own record (T-2384)', () => {
  it.each([['another member', 'i1', 'm2'], ['another institution', 'i2', 'm1']])('%s does not see it, and its payment leaves it', async (_who, institutionId, memberId) => {
    const b = browser();
    b.s.lose = ['make'];
    await b.tab().send();
    const other = b.tab(undefined, institutionId, memberId);
    expect(recall(other.deps.store, other.payment, { memberId, memberName: 'Noa' })).toBe('none');
    expect(await other.send()).toEqual({ kind: 'paid', amount: fifty });
    expect([...b.storage.items.keys()]).toEqual([KEY]);
  });
});

describe('two tabs of one member (T-2384)', () => {
  it('pressing at once, with the lock: the second waits, and after the first has paid it sends nothing', async () => {
    const b = browser(webLocks());
    const second = b.tab();
    expect(await Promise.all([b.tab().send(), second.send()])).toEqual([{ kind: 'paid', amount: fifty }, { kind: 'elsewhere' }]);
    expect(b.s.calls).toEqual(['make', 'run']);
    expect(b.s.runs.size).toBe(1);
    // A press after that is the person's own, with the outcome before them.
    expect(await second.send()).toEqual({ kind: 'paid', amount: fifty });
    expect(b.s.runs.size).toBe(2);
  });

  it('pressing at once, with the lock: a payment the first left open is the one the second goes on with', async () => {
    const b = browser(webLocks());
    b.s.lose = ['make'];
    expect(await Promise.all([b.tab().send(), b.tab().send('70')])).toEqual([{ kind: 'unmade' }, { kind: 'paid', amount: fifty }]);
    expect([b.s.schedules.size, b.s.runs.size]).toEqual([1, 1]);
  });

  it('with no locks, the read just before the write decides: the payment written meanwhile is the one', async () => {
    const b = browser();
    const slow = passkey();
    const second = b.tab(slow.stepUp);
    const pressed = second.send('70');
    b.s.lose = ['make'];
    expect(await b.tab().send()).toEqual({ kind: 'unmade' });
    slow.give();
    expect(await pressed).toEqual({ kind: 'paid', amount: fifty });
    expect(slow.stepUp).toHaveBeenCalledTimes(1);
    expect([b.s.schedules.size, b.s.runs.size]).toEqual([1, 1]);
  });

  it('with no locks, a schedule the other tab has made meanwhile is looked for before anything is sent', async () => {
    const b = browser();
    b.s.lose = ['make'];
    const first = b.tab();
    await first.send();
    const slow = passkey();
    const pressed = b.tab(slow.stepUp).send();
    b.s.lose = ['run'];
    vi.spyOn(first.deps, 'look').mockResolvedValue({ ok: false, code: 'NO_ANSWER' });
    expect(await first.send()).toEqual({ kind: 'unknown' });
    b.s.calls.length = 0;
    slow.give();
    expect(await pressed).toEqual({ kind: 'paid', amount: fifty });
    expect(b.s.calls).toEqual(['look']);
  });

  it('a card left with an open payment, after the other tab has finished it, sends nothing under new keys', async () => {
    const b = browser();
    b.s.lose = ['make'];
    const first = b.tab();
    await first.send();
    expect(await b.tab().send()).toEqual({ kind: 'paid', amount: fifty });
    expect(await first.send('70')).toEqual({ kind: 'paid', amount: fifty });
    expect([b.s.schedules.size, b.s.runs.size]).toEqual([1, 1]);
    expect(b.storage.items.size).toBe(0);
  });

  it('a payment that ends leaves the record another tab has since written', async () => {
    const b = browser();
    const tab = b.tab();
    const run = tab.deps.run;
    const other = JSON.stringify({ amount: { minor: '7000', currency: 'USD' }, keys: { schedule: 'x', run: 'y' }, locale: 'en' });
    vi.spyOn(tab.deps, 'run').mockImplementation(async (...args) => {
      b.storage.items.set(KEY, other);
      return run(...args);
    });
    expect(await tab.send()).toEqual({ kind: 'paid', amount: fifty });
    expect(b.storage.items.get(KEY)).toBe(other);
  });
});
