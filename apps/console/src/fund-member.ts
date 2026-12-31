// I06's "Send money to this account" (T-2307, REQ-INS-029): finance pays one beneficiary from their page. A payment is a one-time schedule of
// that member alone (T-0627), then its run (T-0607) on the day the API gives the schedule. A run pays a member once per schedule and date, so a
// payment is held, with its schedule, its date and its two keys, until its outcome is known: the next press is the same payment whatever is
// typed, and it is first looked for in the run history. A schedule that is not on the per-diem rail is never run from here, because its money
// would not come from the institution's US account. The run is asked for with one beneficiary and the amount (T-2332). The API's answer says that a payment failed, not why.
import { fromWire, money, type Money } from '@zuz/domain';
import { checkSchedule, type Role, type RunAnswer, type RunNumbers, type RunResult, type RunSummary, type Schedule, type ScheduleRequest } from './allowances.ts';
import type { Result } from './api.ts';
import type { CopyKey } from './i18n.ts';
import { press, type Kept } from './keyed.ts';
import { FLAG } from './per-diem.ts';
import type { RosterMember } from './roster.ts';

const FUNDING_FLAGS = ['institutions.perDiemFunding', 'institutions.money'] as const;
const NAME_MAX = 80;

/** Finance alone, on an open account of a member the API pays, while the flags are on; the per-diem rail pays in dollars only. */
export const showFund = (role: Role, market: 'IL' | 'US', features: Readonly<Record<string, boolean>>, m: Pick<RosterMember, 'status' | 'perDiem'>): boolean =>
  role === 'finance' && market === 'US' && features[FLAG] === true && FUNDING_FLAGS.some((f) => features[f] === true) && (m.status === 'verified' || m.status === 'active') && m.perDiem?.account === 'open';

export type AmountProblem = 'amount' | 'over_max';

function requestOf(name: string, amountText: string, memberId: string): { ok: true; body: ScheduleRequest } | { ok: false; problem: AmountProblem } {
  // Cut to the API's limit, never through the middle of a character.
  const checked = checkSchedule({ name: name.slice(0, NAME_MAX).replace(/[\uD800-\uDBFF]$/, ''), amountText, cadence: 'once' }, 'US');
  if (!checked.ok) return { ok: false, problem: checked.problems.includes('over_max') ? 'over_max' : 'amount' };
  return { ok: true, body: { ...checked.body, cohort: { kind: 'listed', memberIds: [memberId] } } };
}

/** What is typed, in cents, with the limits of a schedule. */
export function checkAmount(amountText: string): { ok: true; amount: Money } | { ok: false; problem: AmountProblem } {
  const r = requestOf('-', amountText, '-');
  return r.ok ? { ok: true, amount: fromWire(r.body.amount) } : r;
}

export type FundView =
  | { kind: 'invalid'; problem: AmountProblem }
  /** The payment's own outcomes: each ends the press. */
  | { kind: 'paid' | 'on_its_way' | 'refused' | 'waiting'; amount: Money }
  /** No answer: `unmade` to the schedule, so nothing was sent; `unknown` to the run, so the money may have been. */
  | { kind: 'unmade' | 'unknown' }
  /** Nothing was sent. */
  | { kind: 'cancelled' | 'signed_out' | 'off' | 'not_payable' | 'forbidden' | 'error' };

interface Held {
  /** The schedule as it is sent: another amount is another payment. */
  what: string;
  body: ScheduleRequest;
  keys: { schedule: string; run: string };
  kept: Kept;
  /** The schedule once it is made. With no date it has run already, so it is looked for and never run from here. */
  made?: { scheduleId: string; date: string | undefined };
  /** A call of this payment had no clear answer. */
  open: boolean;
}

/** The card's own, for as long as it is on the page. */
export interface Payment {
  held?: Held | undefined;
  busy?: Promise<FundView> | undefined;
}
export const newPayment = (): Payment => ({});

/** While it is, the amount cannot be changed and the button sends the same payment. */
export const isOpen = (p: Payment): boolean => p.held?.open === true;

export interface FundDeps {
  /** The passkey step-up ceremony; false when the person cancelled or it failed. `signedOut` is told when the sign-in had ended. */
  stepUp(signedOut: () => void): Promise<boolean>;
  makeSchedule(body: ScheduleRequest, idempotencyKey: string): Promise<Result<Schedule>>;
  run(scheduleId: string, date: string, idempotencyKey: string, expected: RunNumbers): Promise<Result<RunAnswer>>;
  /** The run the schedule has had, if any; a preview is not a run. */
  look(scheduleId: string): Promise<Result<RunSummary | undefined>>;
  newKey(): string;
}

/** What a run says of its one payment; nothing while it does not say. */
function outcomeOf(status: RunResult['status'], paid: Money, pending: number, amount: Money): FundView | undefined {
  if (status === 'awaiting_second_approval') return { kind: 'waiting', amount };
  if (status === 'failed' || (status === 'completed' && paid.minor === 0n)) return { kind: 'refused', amount };
  if (status === 'completed' && paid.minor === amount.minor && paid.currency === amount.currency) return { kind: 'paid', amount };
  return status === 'running' && pending > 0 ? { kind: 'on_its_way', amount } : undefined;
}

/** A refusal of the API, with nothing sent under this payment before it. */
const REFUSED: Readonly<Record<string, 'off' | 'not_payable' | 'signed_out' | 'forbidden' | 'cancelled'>> = {
  FEATURE_OFF: 'off',
  VALIDATION_FAILED: 'not_payable',
  UNAUTHENTICATED: 'signed_out',
  FORBIDDEN: 'forbidden',
  NOT_FOUND: 'forbidden',
  STEP_UP_REQUIRED: 'cancelled',
};
const refusal = (code: string): FundView => ({ kind: REFUSED[code] ?? 'error' });

/** One press. A second press while the first is under way has the first one's answer. */
export function fundMember(d: FundDeps, p: Payment, order: { memberId: string; name: string; amountText: string }): Promise<FundView> {
  p.busy ??= pay(d, p, order).finally(() => {
    p.busy = undefined;
  });
  return p.busy;
}

async function pay(d: FundDeps, p: Payment, order: { memberId: string; name: string; amountText: string }): Promise<FundView> {
  if (!p.held?.open) {
    const r = requestOf(order.name, order.amountText, order.memberId);
    if (!r.ok) return { kind: 'invalid', problem: r.problem };
    const what = JSON.stringify(r.body);
    if (p.held?.what !== what) p.held = { what, body: r.body, keys: { schedule: d.newKey(), run: d.newKey() }, kept: new Map(), open: false };
  }
  const h = p.held!;
  const amount: Money = money(BigInt(h.body.amount.minor), h.body.amount.currency);
  const ended = (view: FundView): FundView => {
    p.held = undefined;
    return view;
  };
  const unknown = (): FundView => {
    h.open = true;
    return { kind: 'unknown' };
  };
  /** The payment's outcome in the run history: `none` for no run, `unread` when it cannot be read or does not say. */
  const look = async (scheduleId: string): Promise<FundView | 'none' | 'unread'> => {
    const r = await d.look(scheduleId).catch((): Result<undefined> => ({ ok: false, code: 'NO_ANSWER' }));
    if (!r.ok) return 'unread';
    if (!r.value) return 'none';
    const view = outcomeOf(r.value.status, fromWire(r.value.paidTotal), r.value.pending ?? 0, amount);
    return view ? ended(view) : h.made?.date === r.value.runDate ? 'none' : 'unread';
  };

  // The schedule is there from an earlier press: this one may have paid, or a colleague may have run it from Allowances.
  if (h.made) {
    const seen = await look(h.made.scheduleId);
    if (typeof seen === 'object') return seen;
    if (seen === 'unread' || h.made.date === undefined) return unknown();
  }

  let signedOut = false;
  if (!(await d.stepUp(() => (signedOut = true)).catch(() => false))) {
    if (h.open) return { kind: h.made ? 'unknown' : 'unmade' };
    return { kind: signedOut ? 'signed_out' : 'cancelled' };
  }

  if (!h.made) {
    const r = await press(h.kept, 'schedule', () => h.keys.schedule, (key) => d.makeSchedule(h.body, key));
    if (r.kind === 'unknown') {
      h.open = true;
      return { kind: 'unmade' };
    }
    if (r.kind === 'refused') return ended(refusal(r.code));
    h.open = false;
    const s = r.value;
    h.made = { scheduleId: s.id, date: s.nextDate };
    if (s.nextDate === undefined) {
      const seen = await look(s.id);
      return typeof seen === 'object' ? seen : unknown();
    }
    if (s.rail !== 'per_diem') return ended({ kind: 'off' });
    if (s.cohort.memberCount !== 1) return ended({ kind: 'not_payable' });
  }

  const { scheduleId, date } = h.made;
  const r = await press(h.kept, 'run', () => h.keys.run, (key) => d.run(scheduleId, date!, key, { memberCount: 1, total: h.body.amount }));
  if (r.kind === 'refused' && !h.open) return refusal(r.code);
  const changed = r.kind === 'done' && r.value.status === 'changed';
  // The run would not pay this beneficiary now, and paid nobody; after a call with no clear answer it is looked for, as any other.
  if (changed && !h.open) return { kind: 'not_payable' };
  const view = r.kind === 'done' && r.value.status !== 'changed' ? outcomeOf(r.value.status, fromWire(r.value.total), r.value.pending ?? 0, amount) : undefined;
  if (view) return ended(view);
  const seen = await look(scheduleId);
  return typeof seen === 'object' ? seen : unknown();
}

/** The one line a view reads as. */
export const FUND_LINE: Readonly<Record<Exclude<FundView['kind'], 'invalid'> | AmountProblem, CopyKey>> = {
  amount: 'allowances.form.problem.amount',
  over_max: 'fundMember.overMax',
  paid: 'fundMember.paid',
  on_its_way: 'fundMember.onItsWay',
  refused: 'fundMember.refused',
  waiting: 'fundMember.waiting',
  unmade: 'fundMember.unmade',
  unknown: 'fundMember.unknown',
  cancelled: 'allowances.stepUp.cancelled',
  signed_out: 'error.signedOut',
  off: 'fundMember.off',
  not_payable: 'fundMember.notPayable',
  forbidden: 'error.forbidden',
  error: 'error.generic',
};
