// I06's "Send money to this account" (T-2307, REQ-INS-029): finance pays one beneficiary from their page. A payment is a one-time schedule of
// that member alone (T-0627), then its run (T-0607) on the day the API gives the schedule. A run pays a member once per schedule and date, so a
// payment is held, with its schedule, its date and its two keys, until its outcome is known: the next press is the same payment whatever is
// typed, and it is first looked for in the run history. It is kept in the browser (T-2384, src/fund-member-store.ts) before its first call and
// before its run, so that it outlives the page. A schedule that is not on the per-diem rail is never run from here, because its money would not
// come from the institution's US account. The run is asked for with one beneficiary and the amount (T-2332). The API's answer says that a
// payment failed, not why.
import { fromWire, money, type Money } from '@zuz/domain';
import { checkSchedule, type Role, type RunAnswer, type RunNumbers, type RunResult, type RunSummary, type Schedule, type ScheduleRequest } from './allowances.ts';
import type { Result } from './api.ts';
import type { FundStore, Stored } from './fund-member-store.ts';
import { t, type CopyKey, type Locale } from './i18n.ts';
import { UNCONFIRMED } from './keyed.ts';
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
  /** The browser's record: it could not be written, so nothing was sent; or it cannot be read as a payment, which closes the card. */
  | { kind: 'unsaved' | 'unreadable' }
  /** Another press of this member's payment had the lock and left nothing open: nothing was sent by this one. */
  | { kind: 'elsewhere' }
  /** Nothing was sent. */
  | { kind: 'cancelled' | 'signed_out' | 'off' | 'not_payable' | 'forbidden' | 'error' };

interface Held {
  /** The schedule as it is sent: another amount is another payment. */
  what: string;
  body: ScheduleRequest;
  /** The language of the schedule's name. */
  locale: Locale;
  keys: { schedule: string; run: string };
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

const amountOf = (h: Held): Money => money(BigInt(h.body.amount.minor), h.body.amount.currency);
/** The open payment's amount. */
export const openAmount = (p: Payment): Money | undefined => (p.held?.open ? amountOf(p.held) : undefined);
/** An amount as it is typed. */
export const typedAmount = (m: Money): string => `${m.minor / 100n}.${String(m.minor % 100n).padStart(2, '0')}`;

export interface FundDeps {
  /** The passkey step-up ceremony; false when the person cancelled or it failed. `signedOut` is told when the sign-in had ended. */
  stepUp(signedOut: () => void): Promise<boolean>;
  makeSchedule(body: ScheduleRequest, idempotencyKey: string): Promise<Result<Schedule>>;
  run(scheduleId: string, date: string, idempotencyKey: string, expected: RunNumbers): Promise<Result<RunAnswer>>;
  /** The run the schedule has had, if any; a preview is not a run. */
  look(scheduleId: string): Promise<Result<RunSummary | undefined>>;
  newKey(): string;
  /** The record of this member's open payment in this browser. */
  store: FundStore;
}

export interface Order {
  memberId: string;
  memberName: string;
  /** The language of the schedule's name. */
  locale: Locale;
  amountText: string;
}
type Member = Pick<Order, 'memberId' | 'memberName'>;

const nameOf = (locale: Locale, m: Member): string => t('fundMember.schedule', locale, { name: m.memberName });

/** The record's payment, its request built again. A call under way when the page went counts as one with no answer, so it is open. */
function found(p: Payment, s: Stored, m: Member): boolean {
  const r = requestOf(nameOf(s.locale, m), typedAmount(money(BigInt(s.amount.minor), s.amount.currency)), m.memberId);
  if (!r.ok) return false;
  p.held = { what: JSON.stringify(r.body), body: r.body, locale: s.locale, keys: s.keys, ...(s.made ? { made: s.made } : {}), open: true };
  return true;
}

/** Reads the record as the card opens. `damaged` closes the card. */
export function recall(store: FundStore, p: Payment, m: Member): 'open' | 'damaged' | 'none' {
  const s = store.read();
  if (s === undefined) return 'none';
  return s !== 'damaged' && found(p, s, m) ? 'open' : 'damaged';
}

const recordOf = (h: Held): Stored => ({ amount: { minor: h.body.amount.minor, currency: 'USD' }, keys: h.keys, ...(h.made ? { made: h.made } : {}), locale: h.locale });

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
export function fundMember(d: FundDeps, p: Payment, order: Order): Promise<FundView> {
  p.busy ??= d.store
    .alone((waited) => pay(d, p, order, { waited, confirmed: false }))
    .finally(() => {
      p.busy = undefined;
    });
  return p.busy;
}

/** `waited`: another press had the lock. `confirmed`: the passkey has been given for this press. */
async function pay(d: FundDeps, p: Payment, order: Order, press: { waited: boolean; confirmed: boolean }): Promise<FundView> {
  // The record first: the payment that is there is the one, whatever this card holds or has typed.
  const there = d.store.read();
  if (there === 'damaged' || (there && !found(p, there, order))) return { kind: 'unreadable' };
  if (!there && !p.held?.open) {
    if (press.waited) return { kind: 'elsewhere' };
    const r = requestOf(nameOf(order.locale, order), order.amountText, order.memberId);
    if (!r.ok) return { kind: 'invalid', problem: r.problem };
    const what = JSON.stringify(r.body);
    if (p.held?.what !== what) p.held = { what, body: r.body, locale: order.locale, keys: { schedule: d.newKey(), run: d.newKey() }, open: false };
  }
  const h = p.held!;
  const amount = amountOf(h);
  /** The record goes when this payment's outcome is known; another payment's is left. */
  const forget = () => {
    const s = d.store.read();
    if (s !== 'damaged' && s?.keys.schedule === h.keys.schedule) d.store.remove();
  };
  const ended = (view: FundView): FundView => {
    forget();
    p.held = undefined;
    return view;
  };
  /**
   * Writes the payment as it now stands; answers what stops the next call. `changed`: another tab has written since this press read the
   * record, so the press starts again from what is there.
   */
  const keep = (): FundView | 'changed' | undefined => {
    const s = d.store.read();
    if (s === 'damaged') return { kind: 'unreadable' };
    if (s && (s.keys.schedule !== h.keys.schedule || (s.made && !h.made))) return 'changed';
    if (s && !s.made === !h.made) return undefined;
    if (d.store.write(recordOf(h))) return undefined;
    // A record that is there stays an open payment.
    if (s) h.open = true;
    else if (h.open) return { kind: h.made ? 'unknown' : 'unmade' };
    return { kind: 'unsaved' };
  };
  const again = () => pay(d, p, order, { waited: press.waited, confirmed: true });
  const unknown = (): FundView => {
    h.open = true;
    keep();
    return { kind: 'unknown' };
  };
  /** The payment's outcome in the run history: `none` for no run, `unread` when it cannot be read or does not say. */
  const look = async (scheduleId: string): Promise<FundView | 'none' | 'unread'> => {
    const r = await d.look(scheduleId).catch((): Result<undefined> => ({ ok: false, code: 'NO_ANSWER' }));
    if (!r.ok) return 'unread';
    if (!r.value) return 'none';
    const view = outcomeOf(r.value.status, fromWire(r.value.paidTotal), r.value.pending ?? 0, amount);
    // A schedule that has a run is never run from here.
    return view ? ended(view) : 'unread';
  };

  // The schedule is there from an earlier press: this one may have paid, or a colleague may have run it from Allowances.
  if (h.made) {
    const seen = await look(h.made.scheduleId);
    if (typeof seen === 'object') return seen;
    if (seen === 'unread' || h.made.date === undefined) return unknown();
  }

  if (!press.confirmed) {
    let signedOut = false;
    if (!(await d.stepUp(() => (signedOut = true)).catch(() => false))) {
      if (h.open) return { kind: h.made ? 'unknown' : 'unmade' };
      return { kind: signedOut ? 'signed_out' : 'cancelled' };
    }
  }

  if (!h.made) {
    const stop = keep();
    if (stop) return stop === 'changed' ? again() : stop;
    const r = await d.makeSchedule(h.body, h.keys.schedule).catch((): Result<Schedule> => ({ ok: false, code: UNCONFIRMED }));
    if (!r.ok) {
      // A refusal does not settle a payment that was not confirmed.
      if (h.open || r.code === UNCONFIRMED) {
        h.open = true;
        return { kind: 'unmade' };
      }
      return ended(refusal(r.code));
    }
    h.open = false;
    const s = r.value;
    h.made = { scheduleId: s.id, date: s.nextDate };
    if (s.nextDate === undefined) {
      keep();
      const seen = await look(s.id);
      return typeof seen === 'object' ? seen : unknown();
    }
    if (s.rail !== 'per_diem') return ended({ kind: 'off' });
    if (s.cohort.memberCount !== 1) return ended({ kind: 'not_payable' });
  }

  const stop = keep();
  if (stop) return stop === 'changed' ? again() : stop;
  const { scheduleId, date } = h.made;
  const r = await d.run(scheduleId, date!, h.keys.run, { memberCount: 1, total: h.body.amount }).catch((): Result<RunAnswer> => ({ ok: false, code: UNCONFIRMED }));
  if (!r.ok && r.code !== UNCONFIRMED && !h.open) {
    // Nothing was sent. The card keeps the schedule for the same amount.
    forget();
    return refusal(r.code);
  }
  const ran = r.ok && r.value.status !== 'changed' ? r.value : undefined;
  if (r.ok && !ran && !h.open) {
    // The run would not pay this beneficiary now, and paid nobody: as a refusal. After a call with no clear answer it is looked for, as any other.
    forget();
    return { kind: 'not_payable' };
  }
  const view = ran ? outcomeOf(ran.status, fromWire(ran.total), ran.pending ?? 0, amount) : undefined;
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
  unsaved: 'fundMember.unsaved',
  unreadable: 'fundMember.unreadable',
  elsewhere: 'fundMember.elsewhere',
  cancelled: 'allowances.stepUp.cancelled',
  signed_out: 'error.signedOut',
  off: 'fundMember.off',
  not_payable: 'fundMember.notPayable',
  forbidden: 'error.forbidden',
  error: 'error.generic',
};
