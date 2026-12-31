// TST-INS-029 (T-2307): one payment to one beneficiary, against a small bank that pays as the API does: a schedule per Idempotency-Key, one
// payment per schedule and date. A lost answer, a double press, a refusal and a change of day never make a second payment.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Result } from './api.ts';
import type { RunAnswer, RunNumbers, RunResult, RunSummary, Schedule, ScheduleRequest } from './allowances.ts';
import { checkAmount, fundMember, isOpen, newPayment, showFund, type FundDeps, type FundView } from './fund-member.ts';
import { UNCONFIRMED } from './keyed.ts';

type Fault = 'lost before' | 'lost after' | 'unconfirmed' | { code: string };

/** The API's side: what it made and paid, and what goes wrong on the next calls. */
function bank() {
  let n = 0;
  const b = {
    today: '2026-12-30',
    rail: 'per_diem' as Schedule['rail'],
    memberCount: 1,
    /** How many the run pays when it is asked for: 0 once the beneficiary cannot be paid. */
    payable: 1,
    /** How the bank answers a payment. */
    ends: 'completed' as RunResult['status'],
    stepUps: [] as (boolean | 'signed out' | 'throws')[],
    faults: { make: [] as (Fault | undefined)[], run: [] as (Fault | undefined)[], look: [] as (Fault | undefined)[] },
    calls: [] as string[],
    schedules: new Map<string, { id: string; body: ScheduleRequest }>(),
    runs: new Map<string, RunSummary>(),
    keys: { make: [] as string[], run: [] as string[] },
    dates: [] as string[],
    expected: [] as RunNumbers[],
  };
  const faulty = async <T>(fault: Fault | undefined, act: () => Result<T>): Promise<Result<T>> => {
    if (fault === 'lost before') throw new Error('network down');
    if (typeof fault === 'object') return { ok: false, code: fault.code };
    const r = act();
    if (fault === 'lost after') throw new Error('network down');
    return fault === 'unconfirmed' ? { ok: false, code: UNCONFIRMED } : r;
  };
  const amountOf = (scheduleId: string) => [...b.schedules.values()].find((s) => s.id === scheduleId)!.body.amount;
  const runOn = (scheduleId: string, date: string) => {
    const id = `allowance:${scheduleId}:${date}`;
    const amount = amountOf(scheduleId);
    const paid = b.ends === 'completed' ? b.memberCount : 0;
    if (!b.runs.has(id)) {
      const zero = { minor: '0', currency: amount.currency };
      b.runs.set(id, {
        workflowId: id, scheduleId, scheduleName: 's', runDate: date, status: b.ends, memberCount: b.memberCount, total: amount, paidTotal: paid ? amount : zero,
        paid, failed: b.ends === 'failed' ? 1 : 0, pending: b.ends === 'running' ? 1 : 0, approvedBy: [], requestedByMe: true,
      });
    }
    return b.runs.get(id)!;
  };
  const deps: FundDeps = {
    stepUp: async (signedOut) => {
      b.calls.push('step-up');
      const s = b.stepUps.shift() ?? true;
      if (s === 'throws') throw new Error('network down');
      if (s === 'signed out') signedOut();
      return s === true;
    },
    makeSchedule: (body, key) => {
      b.calls.push('make');
      b.keys.make.push(key);
      return faulty(b.faults.make.shift(), () => {
        const s = b.schedules.get(key) ?? { id: `s${b.schedules.size + 1}`, body };
        b.schedules.set(key, s);
        const ran = [...b.runs.values()].some((r) => r.scheduleId === s.id);
        return { ok: true, value: { id: s.id, name: body.name, amount: body.amount, cadence: 'once', cohort: { kind: 'listed', memberCount: b.memberCount }, ...(b.rail ? { rail: b.rail } : {}), ...(ran ? {} : { nextDate: b.today }) } };
      });
    },
    run: (scheduleId, date, key, expected) => {
      b.calls.push('run');
      b.expected.push(expected);
      b.keys.run.push(key);
      b.dates.push(date);
      return faulty<RunAnswer>(b.faults.run.shift(), () => {
        const amount = amountOf(scheduleId);
        const now: RunNumbers = { memberCount: b.payable, total: { minor: `${BigInt(amount.minor) * BigInt(b.payable)}`, currency: amount.currency } };
        // The API compares the numbers with the list it would pay (T-2332); a run that was made keeps its list.
        if (!b.runs.has(`allowance:${scheduleId}:${date}`) && JSON.stringify(expected) !== JSON.stringify(now)) return { ok: true, value: { status: 'changed', ...now } };
        const r = runOn(scheduleId, date);
        return { ok: true, value: { workflowId: r.workflowId, status: r.status, memberCount: r.memberCount, total: r.paidTotal, rail: 'per_diem', ...(r.pending ? { pending: r.pending } : {}) } };
      });
    },
    look: (scheduleId) => {
      b.calls.push('look');
      return faulty(b.faults.look.shift(), () => ({ ok: true, value: [...b.runs.values()].find((r) => r.scheduleId === scheduleId) }));
    },
    newKey: () => `key-${++n}`,
  };
  return { b, deps, runOn };
}

let world: ReturnType<typeof bank>;
let payment: ReturnType<typeof newPayment>;
const send = (amountText = '50.00'): Promise<FundView> => fundMember(world.deps, payment, { memberId: 'm1', name: 'Payment to Noa', amountText });
const fifty = { minor: 5000n, currency: 'USD' };
beforeEach(() => {
  world = bank();
  payment = newPayment();
});

describe('the amount (T-2307)', () => {
  it.each([
    ['0.01', 1n],
    ['50', 5000n],
    ['1,250.50', 125050n],
    ['10,000.00', 1_000_000n],
  ])('%s is %s cents, a bigint', (text, minor) => {
    expect(checkAmount(text)).toEqual({ ok: true, amount: { minor, currency: 'USD' } });
  });

  it.each([['', 'amount'], ['  ', 'amount'], ['0', 'amount'], ['-5', 'amount'], ['1.005', 'amount'], ['1e3', 'amount'], ['fifty', 'amount'], ['10000.01', 'over_max']] as const)('"%s" is refused and nothing is sent', async (text, problem) => {
    expect(checkAmount(text)).toEqual({ ok: false, problem });
    expect(await send(text)).toEqual({ kind: 'invalid', problem });
    expect(world.b.calls).toEqual([]);
  });
});

describe('one payment to one beneficiary (T-2307)', () => {
  it('confirms once, makes a one-time schedule of this member alone, and runs it on the day the API gives', async () => {
    expect(await send()).toEqual({ kind: 'paid', amount: fifty });
    expect(world.b.calls).toEqual(['step-up', 'make', 'run']);
    expect([...world.b.schedules.values()][0]!.body).toEqual({ name: 'Payment to Noa', amount: { minor: '5000', currency: 'USD' }, cadence: 'once', cohort: { kind: 'listed', memberIds: ['m1'] } });
    expect(world.b.dates).toEqual(['2026-12-30']);
    expect(world.b.keys).toEqual({ make: ['key-1'], run: ['key-2'] });
  });

  it('a second payment after a clear answer is a new one, with new keys', async () => {
    await send();
    expect(isOpen(payment)).toBe(false);
    await send();
    expect(world.b.runs.size).toBe(2);
    expect(world.b.keys).toEqual({ make: ['key-1', 'key-3'], run: ['key-2', 'key-4'] });
  });

  it('a double press is one payment, and both presses have its answer', async () => {
    expect(await Promise.all([send(), send()])).toEqual([{ kind: 'paid', amount: fifty }, { kind: 'paid', amount: fifty }]);
    expect(world.b.calls).toEqual(['step-up', 'make', 'run']);
  });

  it.each([[false, 'cancelled'], ['throws', 'cancelled'], ['signed out', 'signed_out']] as const)('a passkey that is %s sends nothing', async (answer, kind) => {
    world.b.stepUps = [answer];
    expect(await send()).toEqual({ kind });
    expect(world.b.calls).toEqual(['step-up']);
  });

  it('a long name fits the limit of a schedule', async () => {
    await fundMember(world.deps, payment, { memberId: 'm1', name: `${'a'.repeat(79)}\u{1F600}`, amountText: '1' });
    expect([...world.b.schedules.values()][0]!.body.name).toBe('a'.repeat(79));
  });
});

describe('no answer to the first call (T-2307)', () => {
  it.each(['lost before', 'lost after', 'unconfirmed'] as const)('%s: nothing is run; the same press repeats it, whatever is typed, and there is one schedule and one payment', async (fault) => {
    world.b.faults.make = [fault, fault];
    expect(await send()).toEqual({ kind: 'unmade' });
    expect(isOpen(payment)).toBe(true);
    expect(await send('70')).toEqual({ kind: 'unmade' });
    expect(world.b.runs.size).toBe(0);
    expect(await send('70')).toEqual({ kind: 'paid', amount: fifty });
    expect(world.b.keys.make).toEqual(['key-1', 'key-1', 'key-1']);
    expect(world.b.keys.run).toEqual(['key-2']);
    expect(world.b.schedules.size).toBe(1);
  });

  it('a refusal or a cancelled passkey after it does not settle it', async () => {
    world.b.faults.make = ['lost after', { code: 'VALIDATION_FAILED' }];
    await send();
    expect(await send()).toEqual({ kind: 'unmade' });
    world.b.stepUps = [false];
    expect(await send()).toEqual({ kind: 'unmade' });
    expect(await send()).toEqual({ kind: 'paid', amount: fifty });
    expect(world.b.schedules.size).toBe(1);
  });

  it('a colleague ran the schedule from Allowances meanwhile: its outcome is shown and it is not run again on another day', async () => {
    world.b.faults.make = ['lost after'];
    await send();
    world.runOn('s1', '2026-12-30');
    world.b.today = '2026-12-31';
    expect(await send()).toEqual({ kind: 'paid', amount: fifty });
    expect(world.b.keys.run).toEqual([]);
    expect(world.b.runs.size).toBe(1);
  });
});

describe('no answer to the second call (T-2307)', () => {
  it.each([['completed', 'paid'], ['failed', 'refused'], ['running', 'on_its_way'], ['awaiting_second_approval', 'waiting']] as const)('the run is read: %s is said as %s', async (ends, kind) => {
    world.b.ends = ends;
    world.b.faults.run = ['lost after'];
    expect(await send()).toMatchObject({ kind });
    expect(world.b.calls).toEqual(['step-up', 'make', 'run', 'look']);
    expect(isOpen(payment)).toBe(false);
  });

  it('with no run to read it is not confirmed, and the next press is the same payment under the same keys and date', async () => {
    world.b.faults.run = ['lost before', 'unconfirmed'];
    world.b.faults.look = [undefined, undefined, 'lost before'];
    expect(await send()).toEqual({ kind: 'unknown' });
    expect(isOpen(payment)).toBe(true);
    world.b.today = '2026-12-31';
    // Another amount is not another payment while this one is not known.
    expect(await send('70')).toEqual({ kind: 'unknown' });
    expect(await send('70')).toEqual({ kind: 'paid', amount: fifty });
    expect(world.b.keys).toEqual({ make: ['key-1'], run: ['key-2', 'key-2'] });
    expect(world.b.dates).toEqual(['2026-12-30', '2026-12-30']);
    expect(world.b.runs.size).toBe(1);
  });

  it('while the run cannot be read, nothing is sent again', async () => {
    world.b.faults.run = ['lost before'];
    world.b.faults.look = ['lost before', { code: 'UNAUTHENTICATED' }];
    await send();
    world.b.calls.length = 0;
    expect(await send()).toEqual({ kind: 'unknown' });
    expect(world.b.calls).toEqual(['look']);
  });

  it('a refusal or a cancelled passkey after it does not settle it', async () => {
    world.b.faults.run = ['lost before', { code: 'FEATURE_OFF' }];
    await send();
    expect(await send()).toEqual({ kind: 'unknown' });
    world.b.stepUps = [false];
    expect(await send()).toEqual({ kind: 'unknown' });
    expect(isOpen(payment)).toBe(true);
    expect(await send()).toEqual({ kind: 'paid', amount: fifty });
    expect(new Set(world.b.keys.run).size).toBe(1);
  });

  it('an answer that does not say how the payment stands leaves it open, and a refusal after it does not settle it', async () => {
    const run = vi.spyOn(world.deps, 'run').mockResolvedValueOnce({ ok: true, value: { workflowId: 'w', status: 'running', memberCount: 1, total: { minor: '0', currency: 'USD' } } });
    expect(await send()).toEqual({ kind: 'unknown' });
    run.mockResolvedValueOnce({ ok: false, code: 'FORBIDDEN' });
    expect(await send()).toEqual({ kind: 'unknown' });
    expect(isOpen(payment)).toBe(true);
    expect(run.mock.calls.map((c) => c[2])).toEqual(['key-2', 'key-2']);
  });

  it('a run that is still working, with no payment at the bank, is not confirmed', async () => {
    world.b.faults.run = ['lost after'];
    world.b.ends = 'running';
    const look = world.deps.look;
    vi.spyOn(world.deps, 'look').mockImplementation(async (id) => {
      const r = await look(id);
      return r.ok && r.value ? { ok: true, value: { ...r.value, pending: 0 } } : r;
    });
    expect(await send()).toEqual({ kind: 'unknown' });
  });
});

describe('the outcomes (T-2307)', () => {
  it.each([['failed', 'refused'], ['running', 'on_its_way'], ['awaiting_second_approval', 'waiting']] as const)('a run that answers %s reads as %s, and the press is over', async (ends, kind) => {
    world.b.ends = ends;
    expect(await send()).toEqual({ kind, amount: fifty });
    expect(isOpen(payment)).toBe(false);
  });

  it('a completed run that paid nobody never reads as paid', async () => {
    const run = world.deps.run;
    vi.spyOn(world.deps, 'run').mockImplementation(async (...args) => {
      const r = await run(...args);
      return r.ok ? { ok: true, value: { ...r.value, total: { minor: '0', currency: 'USD' } } } : r;
    });
    expect(await send()).toEqual({ kind: 'refused', amount: fifty });
  });

  it.each([['VALIDATION_FAILED', 'not_payable'], ['FEATURE_OFF', 'off'], ['UNAUTHENTICATED', 'signed_out'], ['FORBIDDEN', 'forbidden'], ['NOT_FOUND', 'forbidden'], ['RECOVERY_HOLD', 'error'], ['STEP_UP_REQUIRED', 'cancelled']] as const)(
    'the API refusing either call with %s reads as %s; nothing is paid',
    async (code, kind) => {
      world.b.faults.make = [{ code }];
      expect(await send()).toEqual({ kind });
      world.b.faults.run = [{ code }];
      expect(await send()).toEqual({ kind });
      expect(world.b.runs.size).toBe(0);
      expect(isOpen(payment)).toBe(false);
    },
  );

  it('a run refused before it started keeps its schedule for the same amount, and another amount has its own', async () => {
    world.b.faults.run = [{ code: 'FEATURE_OFF' }, { code: 'FEATURE_OFF' }];
    await send();
    await send();
    expect(world.b.schedules.size).toBe(1);
    expect(await send('70')).toEqual({ kind: 'paid', amount: { minor: 7000n, currency: 'USD' } });
    expect(world.b.schedules.size).toBe(2);
    expect(world.b.runs.size).toBe(1);
  });

  it('that schedule, run by a colleague before the next press, is not paid twice', async () => {
    world.b.faults.run = [{ code: 'FEATURE_OFF' }];
    await send();
    world.runOn('s1', '2026-12-31');
    expect(await send()).toEqual({ kind: 'paid', amount: fifty });
    expect(world.b.runs.size).toBe(1);
  });

  it.each([['ledger' as const], [undefined]])('a schedule on the rail %s is not run: the money would not come from the US account', async (rail) => {
    world.b.rail = rail;
    expect(await send()).toEqual({ kind: 'off' });
    expect(world.b.calls).toEqual(['step-up', 'make']);
  });

  it('a schedule that would pay nobody is not run', async () => {
    world.b.memberCount = 0;
    expect(await send()).toEqual({ kind: 'not_payable' });
    expect(world.b.keys.run).toEqual([]);
  });
});

describe('who sees the card (T-2307)', () => {
  const on = { 'wallet.perDiem': true, 'institutions.perDiemFunding': true };
  const open = { status: 'verified', perDiem: { account: 'open', card: 'none' } } as const;
  const show = (role: 'finance' | 'admin' | 'staff' = 'finance', features: Record<string, boolean> = on, member: Parameters<typeof showFund>[3] = open, market: 'US' | 'IL' = 'US') => showFund(role, market, features, member);

  it('finance alone', () => {
    expect([show('finance'), show('admin'), show('staff')]).toEqual([true, false, false]);
  });
  it('the per-diem flag, and one of the two that open allowances', () => {
    expect(show('finance', { 'wallet.perDiem': true, 'institutions.money': true })).toBe(true);
    expect(show('finance', { 'wallet.perDiem': true })).toBe(false);
    expect(show('finance', { 'institutions.perDiemFunding': true, 'institutions.money': true })).toBe(false);
    expect(show('finance', {})).toBe(false);
  });
  it('an open account of a member the API pays, at an institution whose allowances are in dollars', () => {
    for (const account of ['none', 'opening', 'refused'] as const) expect(show('finance', on, { ...open, perDiem: { account, card: 'none' } })).toBe(false);
    expect(show('finance', on, { status: 'active' })).toBe(false);
    expect(show('finance', on, { ...open, status: 'active' })).toBe(true);
    for (const status of ['removed', 'invited', 'declined'] as const) expect(show('finance', on, { ...open, status })).toBe(false);
    expect(show('finance', on, open, 'IL')).toBe(false);
  });
});

describe('the numbers of a payment (T-2332)', () => {
  it('the run is asked for with one beneficiary and the amount', async () => {
    expect(await send('1,250.00')).toMatchObject({ kind: 'paid' });
    expect(world.b.expected).toEqual([{ memberCount: 1, total: { minor: '125000', currency: 'USD' } }]);
  });

  it('a beneficiary who cannot be paid any more: it says so, nothing is held open, and it is not sent again by itself', async () => {
    world.b.payable = 0;
    expect(await send()).toEqual({ kind: 'not_payable' });
    expect(isOpen(payment)).toBe(false);
    expect(world.b.expected).toHaveLength(1);
    expect(world.b.runs.size).toBe(0);
    // The next press is the person's own, and once they can be paid it pays once.
    world.b.payable = 1;
    expect(await send()).toEqual({ kind: 'paid', amount: fifty });
    expect([world.b.schedules.size, world.b.runs.size]).toEqual([1, 1]);
  });

  it('after a run with no clear answer it stays not confirmed, and the run is looked for', async () => {
    world.b.faults.run = ['lost before'];
    expect(await send()).toEqual({ kind: 'unknown' });
    world.b.payable = 0;
    expect(await send()).toEqual({ kind: 'unknown' });
    expect(world.b.calls.at(-1)).toBe('look');
    expect(isOpen(payment)).toBe(true);
  });
});
