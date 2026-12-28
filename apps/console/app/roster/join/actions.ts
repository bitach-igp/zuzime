'use server';
// The server action of the add-a-beneficiary page (T-2081): one createJoinRequest as the signed-in finance or admin staff member, with the
// browser's key. The link goes to the page that asked and nowhere else.
import type { Result } from '../../../src/api.ts';
import { canSend } from '../../../src/funder-link.ts';
import type { Added } from '../../../src/join.ts';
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
