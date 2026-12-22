'use server';
// I06 server actions: send the roster's parent one sign-up link (T-1376), cancel the open one (T-1807), or open the
// student's per-diem account (T-1806), as the signed-in finance or admin staff member.
// The answer is data the card reads, not a thrown error; the address and the student's details are never in the request or the answer.
import { ApiError } from '@zuz/sdk';
import type { Result } from '../../../src/api.ts';
import { answerOfError, canSend, type FunderLinkAnswer } from '../../../src/funder-link.ts';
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
