'use server';
// I08 server actions (T-0611): the month's export as the signed-in staff member. The envelope goes to the
// browser, which turns it back into the file's exact bytes. And billing members a fee (T-0629): a bill's answer that leaves it open comes back as
// unconfirmed (T-2224).
// And the payment pages of a US fee batch (T-1813): a funder's contact is in the arguments and in the API's request body only. An error becomes an
// answer here and is never rethrown or logged, so nothing said about a contact reaches the server's error log or the browser.
import type { Result } from '../../src/api.ts';
import type { ExportFile, FeeBatch, FeeBillRequest } from '../../src/collections.ts';
import { orUnconfirmed } from '../../src/keyed.ts';
import { asStaff } from '../../src/request.ts';
import { answerOfError, answerOfPages, COLLECT_TIMEOUT_MS, READ_TIMEOUT_MS, type Answer, type Row } from '../../src/us-collect.ts';

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

export async function exportMonth(month: string, format: 'csv' | 'xlsx'): Promise<Result<ExportFile>> {
  if (!MONTH.test(month) || (format !== 'csv' && format !== 'xlsx')) return { ok: false, code: 'VALIDATION_FAILED' };
  return asStaff((api, id) => api.exportCollections(id, month, format));
}

export async function billMembers(body: FeeBillRequest, idempotencyKey: string): Promise<Result<FeeBatch>> {
  return orUnconfirmed((heard) => asStaff((api, id) => heard(api.billMembers(id, body, idempotencyKey))));
}

export async function collectInUs(batchId: string, funders: Row[], idempotencyKey: string): Promise<Answer> {
  const r = await asStaff(async (api, id): Promise<Answer> => {
    try {
      return answerOfPages(await api.collectFeeBatchInUs(id, batchId, funders, idempotencyKey, AbortSignal.timeout(COLLECT_TIMEOUT_MS)), funders);
    } catch (e) {
      const a = answerOfError(e);
      if (a.kind !== 'refused' || a.why !== 'invalid') return a;
      // The API gives an account that is not approved the same code as any other refused request: the account itself tells them apart.
      const account = await api.usBanking(id, AbortSignal.timeout(READ_TIMEOUT_MS)).catch(() => undefined);
      return account && account.status !== 'approved' ? { kind: 'refused', why: 'not_approved' } : a;
    }
  });
  if (r.ok) return r.value;
  return { kind: 'refused', why: r.code === 'UNAUTHENTICATED' ? 'signed_out' : 'try_again' };
}
