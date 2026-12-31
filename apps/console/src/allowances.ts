// I07 Allowances (T-0610, REQ-INS-003/004): what the screen decides, apart from rendering. A preview's rows
// must add up to its total; a run takes a step-up and is retried once with the same key after it; a run
// that the API says needs a second finance member waits for one (T-2331), and the requester is never offered Approve on their own run;
// a run that already happened shows its result instead of a Run button; FEATURE_OFF is the off state.
// A new schedule (T-0627) is checked before the call (a name, an amount above zero and at most 10,000.00 a
// member) and shows the dates it would run; it pays every active member, and takes a step-up as a run does. Its key stays with the
// name, the amount and the cadence until there is a clear answer (src/keyed.ts, T-2223), so pressing again is the same schedule.
// Only a run the API answers as completed reads as paid: a running one is still paying.
// A run is asked for with the count and total the person saw (T-2332); when the API says they changed, the new numbers are shown and nothing is sent again.
// A one-time schedule whose run paid is not offered again (T-2321); the API refuses a second date.
// Finance stops a schedule from its page (T-1812): asked once to confirm, and an answer that did not arrive is said as such.
import { format, fromWire, type Money } from '@zuz/domain';
import { ApiError, type components, type Schemas } from '@zuz/sdk';
import type { Result } from './api.ts';
import { intlLocale, t, type CopyKey, type Locale } from './i18n.ts';
import { press, type Kept } from './keyed.ts';
import { parseShekels } from './payouts.ts';
import { withStepUp } from './step-up.ts';

export type Schedule = Schemas['AllowanceSchedule'];
export type RunSummary = Schemas['AllowanceRunSummary'];
export type RunResult = Schemas['AllowanceRun'];
/** The count and total a run is asked for with: its preview's, or the waiting run's for its second approver (T-2332). */
export type RunNumbers = Schemas['AllowanceRunExpected'];
/** The API's answer that the run is another one now, with its numbers; that request paid nobody. */
export type RunChanged = { status: 'changed' } & RunNumbers;
export type RunAnswer = RunResult | RunChanged;
export type Role = Schemas['MyInstitution']['role'];
export type ScheduleRequest = Schemas['AllowanceScheduleRequest'];
export type Cadence = ScheduleRequest['cadence'];

export type { Result };

export const fmt = (m: Schemas['Money'], locale: Locale): string => format(fromWire(m), intlLocale(locale));

type PerDiemCopy = 'allowances.cohort.all' | 'allowances.cohort.listed' | 'allowances.preview.total' | 'allowances.preview.empty' | 'allowances.preview.members' | 'allowances.run.done' | 'dash.runs.line';
/** The per-diem rail pays more than the active members (T-2304), so its words say beneficiaries. An answer with no rail reads as the ledger's. */
export const paidKey = (key: PerDiemCopy, rail: Schedule['rail']): CopyKey => (rail === 'per_diem' ? `${key}.perDiem` : key);

/** "Every active member (12)" or "3 listed members"; on the per-diem rail "Beneficiaries (12)" or "3 listed beneficiaries". */
export const cohortText = (s: Schedule, locale: Locale): string => t(paidKey(s.cohort.kind === 'all' ? 'allowances.cohort.all' : 'allowances.cohort.listed', s.rail), locale, { count: s.cohort.memberCount });

/** The preview's rows, summed in minor units. */
export const rowsTotal = (rows: readonly { amount: Schemas['Money'] }[]): bigint => rows.reduce((n, r) => n + BigInt(r.amount.minor), 0n);

/** The list of schedules holds the active ones only: a waiting run whose schedule is not in it is of a stopped schedule. */
export const stoppedWhileWaiting = (run: RunSummary, active: readonly Pick<Schedule, 'id'>[]): boolean => run.status === 'awaiting_second_approval' && !active.some((s) => s.id === run.scheduleId);

/** Approve is for a different finance member, on a run waiting for them whose schedule is active. */
export const canApprove = (run: RunSummary, role: Role, active: readonly Pick<Schedule, 'id'>[]): boolean =>
  run.status === 'awaiting_second_approval' && !run.requestedByMe && role === 'finance' && !stoppedWhileWaiting(run, active);

/** The run already made for this schedule and date, if any: a preview is not a run. */
export const earlierRun = (runs: readonly RunSummary[], scheduleId: string, date: string): RunSummary | undefined =>
  runs.find((r) => r.scheduleId === scheduleId && r.runDate === date && r.status !== 'preview');

/**
 * A one-time schedule pays on one date (T-2321): with a run that paid anyone or is in flight it is not offered again. The API gives such a schedule
 * no next date once a run was asked for; a run it does not list is older than its history, and counts as paid.
 */
export function oncePaid(s: Pick<Schedule, 'id' | 'cadence' | 'nextDate'>, runs: readonly RunSummary[]): boolean {
  if (s.cadence !== 'once') return false;
  const own = runs.filter((r) => r.scheduleId === s.id && r.status !== 'preview');
  return own.length === 0 ? s.nextDate === undefined : own.some((r) => r.status === 'running' || r.paid > 0 || (r.pending ?? 0) > 0);
}

export type PreviewView = { kind: 'preview'; run: RunResult; total: Money } | { kind: 'off' } | { kind: 'error'; code: string };

export type RunView =
  | { kind: 'completed' | 'failed'; run: RunResult }
  | { kind: 'waiting' | 'running'; run: RunResult }
  | { kind: 'changed'; now: RunNumbers }
  | { kind: 'cancelled' }
  | { kind: 'off' }
  | { kind: 'unknown' }
  | { kind: 'error'; code: string };

/** A run that may or may not have been made: neither the API's codes nor the console's own. */
const RUN_UNKNOWN = 'OUTCOME_UNKNOWN';

const RUN_CHANGED: NonNullable<components['responses']['AllowanceRunRefused']['content']['application/problem+json']['reason']> = 'run_changed';

/** The API's own refusal of numbers that changed; nothing for any other error, or when the new numbers are not there to show. */
export function changedRun(e: unknown): RunChanged | undefined {
  if (!(e instanceof ApiError) || e.status !== 409 || e.problem['reason'] !== RUN_CHANGED) return undefined;
  const { memberCount, total } = (e.problem['current'] ?? {}) as Partial<RunNumbers>;
  if (!Number.isSafeInteger(memberCount) || !/^\d+$/.test(String(total?.minor)) || (total?.currency !== 'ILS' && total?.currency !== 'USD')) return undefined;
  return { status: 'changed', memberCount: memberCount!, total: { minor: total.minor, currency: total.currency } };
}

/**
 * Only a refusal of the API keeps its code. No answer, a time-out and a 5xx leave open whether the run was made. So does every
 * conflict but one: another start or approval of the same run may be paying. Numbers that changed (T-2332) come back as the answer they are.
 */
export function runRefusal(e: unknown): Result<RunChanged> {
  const changed = changedRun(e);
  if (changed) return { ok: true, value: changed };
  if (!(e instanceof ApiError) || e.status >= 500 || e.status === 408 || e.status === 409) return { ok: false, code: RUN_UNKNOWN };
  return { ok: false, code: String(e.code ?? e.status) };
}

export interface RunDeps {
  preview(scheduleId: string, date: string): Promise<Result<RunResult>>;
  run(scheduleId: string, date: string, idempotencyKey: string, expected: RunNumbers): Promise<Result<RunAnswer>>;
  /** The passkey step-up ceremony; false when the person cancelled or it failed. */
  stepUp(): Promise<boolean>;
  newKey(): string;
}

export async function previewRun(d: RunDeps, scheduleId: string, date: string): Promise<PreviewView> {
  // A preview that gets no answer is a failed preview, never a rejection the screen has to catch.
  const r = await d.preview(scheduleId, date).catch(() => ({ ok: false as const, code: 'NO_ANSWER' }));
  if (!r.ok) return r.code === 'FEATURE_OFF' ? { kind: 'off' } : { kind: 'error', code: r.code };
  const total = fromWire(r.value.total);
  // The rows are what the person checks; a total that is not their sum is not shown as a preview.
  if (rowsTotal(r.value.rows ?? []) !== total.minor) return { kind: 'error', code: 'PREVIEW_MISMATCH' };
  return { kind: 'preview', run: r.value, total };
}

/** Runs (or, for the second finance member, approves) once per key, with the numbers the person saw; one step-up and one retry when the API asks. */
export async function executeRun(d: RunDeps, scheduleId: string, date: string, expected: RunNumbers): Promise<RunView> {
  const key = d.newKey();
  // A call to the console server that fails leaves the run open too; a ceremony that fails comes before any payment.
  const { memberCount, total } = expected;
  const r = await withStepUp<RunAnswer>(
    () => d.run(scheduleId, date, key, { memberCount, total }).catch(runRefusal),
    () => d.stepUp().catch(() => false),
  );
  if (!r.ok) return r.code === RUN_UNKNOWN ? { kind: 'unknown' } : r.code === 'STEP_UP_CANCELLED' ? { kind: 'cancelled' } : r.code === 'FEATURE_OFF' ? { kind: 'off' } : { kind: 'error', code: r.code };
  if (r.value.status === 'changed') return { kind: 'changed', now: { memberCount: r.value.memberCount, total: r.value.total } };
  if (r.value.status === 'awaiting_second_approval') return { kind: 'waiting', run: r.value };
  const { status } = r.value;
  if (status === 'completed' || status === 'failed' || status === 'running') return { kind: status, run: r.value };
  return { kind: 'unknown' };
}

/** The API's ceiling, a typo guard: 10,000.00 a member a run. */
export const MAX_ALLOWANCE_MINOR = 1_000_000n;
const NAME_MAX = 80;

export interface ScheduleDraft {
  name: string;
  /** Major units as typed: "150" or "1,250.50". */
  amountText: string;
  cadence: Cadence;
}

export type ScheduleProblem = 'name' | 'amount' | 'over_max';

/** Everything the console can know before the call; the institution's currency follows its market. */
export function checkSchedule(d: ScheduleDraft, market: 'IL' | 'US'): { ok: true; body: ScheduleRequest } | { ok: false; problems: ScheduleProblem[] } {
  const problems: ScheduleProblem[] = [];
  const name = d.name.trim();
  if (!name || name.length > NAME_MAX) problems.push('name');
  const currency = market === 'US' ? 'USD' : 'ILS';
  const minor = parseShekels(d.amountText, currency);
  if (minor === undefined) problems.push('amount');
  else if (minor > MAX_ALLOWANCE_MINOR) problems.push('over_max');
  if (problems.length || minor === undefined) return { ok: false, problems };
  return { ok: true, body: { name, amount: { minor: minor.toString(), currency }, cadence: d.cadence, cohort: { kind: 'all' } } };
}

const isoDate = (d: Date): string => d.toISOString().slice(0, 10);

/** A new schedule runs first today (as the list shows it), then a week or a calendar month on, clamped to the month's end. */
export function runDates(cadence: Cadence, today: string): string[] {
  if (cadence === 'once') return [today];
  if (cadence === 'weekly') return [today, isoDate(new Date(Date.parse(`${today}T00:00:00Z`) + 7 * 86_400_000))];
  const [y, m, d] = today.split('-').map(Number) as [number, number, number];
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return [today, isoDate(new Date(Date.UTC(y, m, Math.min(d, last))))];
}

export type ScheduleOutcome = { kind: 'done'; schedule: Schedule } | { kind: 'invalid'; problems: ScheduleProblem[] } | { kind: 'cancelled' } | { kind: 'off' } | { kind: 'unknown' } | { kind: 'error'; code: string };

export interface ScheduleDeps {
  create(body: ScheduleRequest, idempotencyKey: string): Promise<Result<Schedule>>;
  /** The passkey step-up ceremony; false when the person cancelled or it failed. */
  stepUp(): Promise<boolean>;
  newKey(): string;
}

/**
 * Checks the draft, then creates the schedule, with one step-up when asked. `kept` is the form's own, for as long as it is on the page: the
 * key stays with what is sent until it has a clear answer. A passkey call that fails makes nothing.
 */
export async function createSchedule(d: ScheduleDeps, draft: ScheduleDraft, market: 'IL' | 'US', kept: Kept): Promise<ScheduleOutcome> {
  const checked = checkSchedule(draft, market);
  if (!checked.ok) return { kind: 'invalid', problems: checked.problems };
  const { body } = checked;
  const r = await press(kept, JSON.stringify(body), d.newKey, (key) => withStepUp(() => d.create(body, key), () => d.stepUp().catch(() => false)));
  if (r.kind === 'done') return { kind: 'done', schedule: r.value };
  if (r.kind === 'unknown') return r;
  if (r.code === 'STEP_UP_CANCELLED') return { kind: 'cancelled' };
  return r.code === 'FEATURE_OFF' ? { kind: 'off' } : { kind: 'error', code: r.code };
}

/** Finance stops a schedule (T-1812); the console offers it to nobody else, and the API decides. */
export const canStop = (role: Role): boolean => role === 'finance';

export type StopOutcome = { kind: 'stopped' | 'running' | 'forbidden' | 'off' | 'signed_out' | 'refused' | 'unknown' };

const RUN_IN_PROGRESS: NonNullable<components['responses']['AllowanceStopRefused']['content']['application/problem+json']['reason']> = 'run_in_progress';

/** Only the API's own reason reads as a run that is paying. No answer, a time-out and a 5xx leave open whether the schedule was stopped. */
export function stopRefusal(e: unknown): StopOutcome {
  if (!(e instanceof ApiError) || e.status >= 500 || e.status === 408) return { kind: 'unknown' };
  if (e.code === 'FEATURE_OFF') return { kind: 'off' };
  if (e.code === 'UNAUTHENTICATED') return { kind: 'signed_out' };
  if (e.code === 'FORBIDDEN' || e.code === 'NOT_FOUND') return { kind: 'forbidden' };
  return { kind: e.status === 409 && e.problem['reason'] === RUN_IN_PROGRESS ? 'running' : 'refused' };
}

export const STOP_PROBLEM: Record<Exclude<StopOutcome['kind'], 'stopped'>, CopyKey> = {
  running: 'allowances.stop.running',
  forbidden: 'error.forbidden',
  off: 'allowances.off',
  signed_out: 'error.signedOut',
  refused: 'allowances.stop.refused',
  unknown: 'allowances.stop.unknown',
};

export interface StopDeps {
  stop(scheduleId: string): Promise<StopOutcome>;
}

/** One request. It takes no key and no step-up: stopping a stopped schedule answers the same. */
export const stopSchedule = (d: StopDeps, scheduleId: string): Promise<StopOutcome> => d.stop(scheduleId).catch(() => ({ kind: 'unknown' as const }));
