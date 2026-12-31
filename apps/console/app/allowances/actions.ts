'use server';
// I07 server actions (T-0610): preview and run as the signed-in finance member (the step-up relay is in
// app/step-up.ts), create a schedule (T-0627), and stop one (T-1812). Errors come back as codes: server actions do not throw across the wire.
// A run carries the numbers the person saw (T-2332). A new schedule's answer that leaves it open comes back as unconfirmed (T-2223).
import { runRefusal, stopRefusal, type Result, type RunAnswer, type RunNumbers, type RunResult, type Schedule, type ScheduleRequest, type StopOutcome } from '../../src/allowances.ts';
import { orUnconfirmed } from '../../src/keyed.ts';
import { asStaff } from '../../src/request.ts';

export async function previewAllowance(scheduleId: string, date: string): Promise<Result<RunResult>> {
  return asStaff((api, id) => api.runAllowance(id, { scheduleId, date, dryRun: true }, `preview-${crypto.randomUUID()}`));
}

/** Runs, or (for the second finance member) approves, the schedule's run for the date. */
export async function runAllowance(scheduleId: string, date: string, idempotencyKey: string, expected: RunNumbers): Promise<Result<RunAnswer>> {
  const r = await asStaff(async (api, id): Promise<Result<RunAnswer>> => {
    try {
      return { ok: true, value: await api.runAllowance(id, { scheduleId, date, dryRun: false, expected }, idempotencyKey) };
    } catch (e) {
      return runRefusal(e);
    }
  });
  return r.ok ? r.value : r;
}

export async function createSchedule(body: ScheduleRequest, idempotencyKey: string): Promise<Result<Schedule>> {
  return orUnconfirmed((heard) => asStaff((api, id) => heard(api.createSchedule(id, body, idempotencyKey))));
}

/** The API's refusal comes back as the outcome: its reason tells a run in progress from any other conflict. */
export async function stopSchedule(scheduleId: string): Promise<StopOutcome> {
  const r = await asStaff(async (api, id): Promise<StopOutcome> => {
    try {
      await api.stopSchedule(id, scheduleId);
      return { kind: 'stopped' };
    } catch (e) {
      return stopRefusal(e);
    }
  });
  return r.ok ? r.value : { kind: r.code === 'UNAUTHENTICATED' ? 'signed_out' : 'refused' };
}
