'use server';
// I06 server actions: send the roster's parent one sign-up link (T-1376), cancel the open one (T-1807), or open the
// student's per-diem account (T-1806), as the signed-in finance or admin staff member. Finance alone sends money to that account (T-2307): a
// one-time schedule, its run, and the run read back; an answer that leaves a call open comes back as unconfirmed.
// The answer is data the card reads, not a thrown error; the address and the student's details are never in the request or the answer.
import { ApiError } from '@zuz/sdk';
import { changedRun, type RunAnswer, type RunNumbers, type RunSummary, type Schedule, type ScheduleRequest } from '../../../src/allowances.ts';
import type { Result } from '../../../src/api.ts';
import { answerOfError, canSend, type FunderLinkAnswer } from '../../../src/funder-link.ts';
import { orUnconfirmed } from '../../../src/keyed.ts';
import { answerOfError as perDiemError, answerOfOpened, type PerDiemAnswer } from '../../../src/per-diem.ts';
import { asStaff, requestContext } from '../../../src/request.ts';

/** One call as finance or an admin; an API refusal comes back as the answer. */
async function asSender<A>(call: (...args: Parameters<Parameters<typeof asStaff>[0]>) => Promise<A>, refused: (e: ApiError) => A): Promise<Result<A>> {
  const { landing } = await requestContext();
  if (landing.kind !== 'dashboard') return { ok: false, code: 'UNAUTHENTICATED' };
  if (!canSend(landing.role)) return { ok: false, code: 'FORBIDDEN' };
  return asStaff(async (api, id): Promise<A> => {
    try {
      return await call(api, id);
    } catch (e) {
      if (e instanceof ApiError) return refused(e);
      throw e;
    }
  });
}

export async function sendFunderLink(memberId: string, idempotencyKey: string): Promise<Result<FunderLinkAnswer>> {
  return asSender<FunderLinkAnswer>(async (api, id) => {
    const sent = await api.sendMemberFunderLink(id, memberId, idempotencyKey);
    return { kind: 'sent', expiresAt: sent.expiresAt };
  }, answerOfError);
}

export async function cancelFunderLink(memberId: string): Promise<Result<FunderLinkAnswer>> {
  return asSender<FunderLinkAnswer>(async (api, id) => {
    await api.cancelMemberFunderLink(id, memberId);
    return { kind: 'cancelled' };
  }, answerOfError);
}

export async function openPerDiem(memberId: string, idempotencyKey: string): Promise<Result<PerDiemAnswer>> {
  return asSender<PerDiemAnswer>(async (api, id) => answerOfOpened(await api.openMemberPerDiem(id, memberId, idempotencyKey)), perDiemError);
}

/** One call of a payment, as finance; `heard` tells a refusal from an answer that leaves the call open. */
async function asFinance<A>(call: (...args: [...Parameters<Parameters<typeof asStaff>[0]>, <V>(c: Promise<V>) => Promise<V>]) => Promise<A>): Promise<Result<A>> {
  const { landing } = await requestContext();
  if (landing.kind !== 'dashboard') return { ok: false, code: 'UNAUTHENTICATED' };
  if (landing.role !== 'finance') return { ok: false, code: 'FORBIDDEN' };
  return orUnconfirmed((heard) => asStaff((api, id) => call(api, id, heard)));
}

export async function createFundSchedule(body: ScheduleRequest, idempotencyKey: string): Promise<Result<Schedule>> {
  return asFinance((api, id, heard) => heard(api.createSchedule(id, body, idempotencyKey)));
}

/** Numbers that changed (T-2332) are a clear answer; any other conflict leaves the run open. */
export async function runFundSchedule(scheduleId: string, date: string, idempotencyKey: string, expected: RunNumbers): Promise<Result<RunAnswer>> {
  return asFinance((api, id, heard) =>
    heard<RunAnswer>(
      api.runAllowance(id, { scheduleId, date, dryRun: false, expected }, idempotencyKey).catch((e: unknown) => {
        const changed = changedRun(e);
        if (changed) return changed;
        throw e;
      }),
    ),
  );
}

/** The latest run of the schedule; a preview is not a run. */
export async function readFundRun(scheduleId: string): Promise<Result<RunSummary | undefined>> {
  return asFinance(async (api, id) => (await api.runs(id)).items.find((r) => r.scheduleId === scheduleId && r.status !== 'preview'));
}
