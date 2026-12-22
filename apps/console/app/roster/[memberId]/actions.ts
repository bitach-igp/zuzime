'use server';
// I06 server actions: send the roster's parent one sign-up link (T-1376) or cancel the open one (T-1807), as the signed-in finance or admin staff member.
// The answer is data the card reads, not a thrown error; the address is never in the request or the answer.
import { ApiError } from '@zuz/sdk';
import type { Result } from '../../../src/api.ts';
import { answerOfError, canSend, type FunderLinkAnswer } from '../../../src/funder-link.ts';
import { asStaff, requestContext } from '../../../src/request.ts';

/** One call as finance or an admin; an API refusal comes back as the answer. */
async function asSender(call: (...args: Parameters<Parameters<typeof asStaff>[0]>) => Promise<FunderLinkAnswer>): Promise<Result<FunderLinkAnswer>> {
  const { landing } = await requestContext();
  if (landing.kind !== 'dashboard') return { ok: false, code: 'UNAUTHENTICATED' };
  if (!canSend(landing.role)) return { ok: false, code: 'FORBIDDEN' };
  return asStaff(async (api, id): Promise<FunderLinkAnswer> => {
    try {
      return await call(api, id);
    } catch (e) {
      if (e instanceof ApiError) return answerOfError(e);
      throw e;
    }
  });
}

export async function sendFunderLink(memberId: string, idempotencyKey: string): Promise<Result<FunderLinkAnswer>> {
  return asSender(async (api, id) => {
    const sent = await api.sendMemberFunderLink(id, memberId, idempotencyKey);
    return { kind: 'sent', expiresAt: sent.expiresAt };
  });
}

export async function cancelFunderLink(memberId: string): Promise<Result<FunderLinkAnswer>> {
  return asSender(async (api, id) => {
    await api.cancelMemberFunderLink(id, memberId);
    return { kind: 'cancelled' };
  });
}
