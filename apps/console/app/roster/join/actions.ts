'use server';
// The server action of the add-a-beneficiary page (T-2081): one createJoinRequest as the signed-in finance or admin staff member, with the
// browser's key. The link goes to the page that asked and nowhere else. T-2082: approve, refuse and a new link for one request, the same way.
// T-2301: an invite for a person who has an account.
import { ApiError } from '@zuz/sdk';
import type { Result } from '../../../src/api.ts';
import { canSend } from '../../../src/funder-link.ts';
import { codeOfDecision, type Added, type Reason } from '../../../src/join.ts';
import { orUnconfirmed } from '../../../src/keyed.ts';
import { asStaff, requestContext } from '../../../src/request.ts';

export async function addBeneficiary(name: string, idempotencyKey: string): Promise<Result<Added>> {
  const { landing } = await requestContext();
  if (landing.kind !== 'dashboard') return { ok: false, code: 'UNAUTHENTICATED' };
  if (!canSend(landing.role)) return { ok: false, code: 'FORBIDDEN' };
  return orUnconfirmed((heard) =>
    asStaff(async (api, id) => {
      const made = await heard(api.createJoinRequest(id, name, idempotencyKey));
      return { ...(made.url ? { url: made.url } : {}), expiresAt: made.expiresAt };
    }),
  );
}

async function decided<T>(call: (...args: Parameters<Parameters<typeof asStaff>[0]>) => Promise<T>): Promise<Result<T>> {
  const { landing } = await requestContext();
  if (landing.kind !== 'dashboard') return { ok: false, code: 'UNAUTHENTICATED' };
  if (!canSend(landing.role)) return { ok: false, code: 'FORBIDDEN' };
  const r = await asStaff(async (api, id): Promise<Result<T>> => {
    try {
      return { ok: true, value: await call(api, id) };
    } catch (e) {
      if (e instanceof ApiError) return { ok: false, code: codeOfDecision(e) };
      throw e;
    }
  });
  return r.ok ? r.value : r;
}

export async function approveJoin(requestId: string, idempotencyKey: string): Promise<Result<true>> {
  return decided<true>(async (api, id) => {
    await api.approveJoinRequest(id, requestId, idempotencyKey);
    return true;
  });
}

export async function refuseJoin(requestId: string, reason: Reason, idempotencyKey: string): Promise<Result<true>> {
  return decided<true>(async (api, id) => {
    await api.refuseJoinRequest(id, requestId, reason, idempotencyKey);
    return true;
  });
}

export async function renewLink(requestId: string, idempotencyKey: string): Promise<Result<Added>> {
  return decided<Added>(async (api, id) => {
    const made = await api.renewJoinLink(id, requestId, idempotencyKey);
    return { ...(made.url ? { url: made.url } : {}), expiresAt: made.expiresAt };
  });
}

export async function inviteJoin(requestId: string, idempotencyKey: string): Promise<Result<Added>> {
  return decided<Added>(async (api, id) => {
    const made = await api.inviteFromJoinRequest(id, requestId, idempotencyKey);
    return { ...(made.url ? { url: made.url } : {}), expiresAt: made.expiresAt };
  });
}
