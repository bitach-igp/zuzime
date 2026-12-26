'use server';
// I09 server actions (T-0612): withdraw to the institution's own account (T-0625), and the second finance member's
// approve or reject, as the signed-in staff member (the step-up relay is in app/step-up.ts). An answer that leaves
// the request open comes back as unconfirmed (T-2222).
import type { Result } from '../../src/api.ts';
import { orUnconfirmed } from '../../src/keyed.ts';
import type { InstitutionPayout, PayoutRequest } from '../../src/payouts.ts';
import { asStaff } from '../../src/request.ts';

export async function createPayout(body: PayoutRequest, idempotencyKey: string): Promise<Result<InstitutionPayout>> {
  return orUnconfirmed((heard) => asStaff((api, id) => heard(api.createPayout(id, body, idempotencyKey))));
}

export async function approvePayout(payoutId: string, idempotencyKey: string): Promise<Result<InstitutionPayout>> {
  return orUnconfirmed((heard) => asStaff((api) => heard(api.approvePayout(payoutId, idempotencyKey))));
}

export async function rejectPayout(payoutId: string, reason: string, idempotencyKey: string): Promise<Result<InstitutionPayout>> {
  return orUnconfirmed((heard) => asStaff((api) => heard(api.rejectPayout(payoutId, reason, idempotencyKey))));
}
