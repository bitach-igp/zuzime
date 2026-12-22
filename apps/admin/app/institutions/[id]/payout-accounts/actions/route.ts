// The payout accounts page's actions (T-1798, REQ-INS-012): record an account, or give a recorded one its second approval. The
// API holds every rule, and a refusal comes back on the redirect as a code the page puts in words. The redirect carries codes
// only: the typed number stays in the request body. The route lives under /actions because Next.js serves a page or a route
// handler at one path, not both.
import { getAdminData } from '../../../../../src/data/index.ts';
import { AdminDataError, PayoutOutcomeUnknownError } from '../../../../../src/data/types.ts';
import { parsePayoutForm } from '../../../../../src/institutions/payout-accounts.ts';
import { currentActor } from '../../../../../src/ui/actor.ts';
import { field } from '../../../../../src/ui/handler.ts';
import { withStepUpRoute } from '../../../../../src/ui/step-up-route.ts';

const REFUSED_FIELDS: Record<string, string> = { holderName: 'HOLDER_REFUSED', registeredName: 'NO_REGISTERED_NAME', iban: 'IBAN_REFUSED' };

function errorCode(action: 'record' | 'approve', e: AdminDataError): string {
  if (e instanceof PayoutOutcomeUnknownError) return action === 'record' ? 'RECORD_UNKNOWN' : 'APPROVE_UNKNOWN';
  if (action === 'record' && e.code === 'INVALID') return REFUSED_FIELDS[e.field ?? ''] ?? 'INVALID';
  if (action === 'record' && e.code === 'CONFLICT') return 'RECORD_CONFLICT';
  return e.code;
}

async function post(request: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const { id } = await ctx.params;
  const back = `/institutions/${encodeURIComponent(id)}/payout-accounts`;
  const to = (query: string) => new Response(null, { status: 303, headers: { location: `${back}?${query}` } });
  const by = await currentActor();
  const form = await request.formData();
  const now = new Date();
  const data = await getAdminData();
  const action = field(form, 'action');
  if (action === 'record') {
    const parsed = parsePayoutForm({ iban: field(form, 'iban'), holderName: field(form, 'holderName'), evidenceRef: field(form, 'evidenceRef'), key: field(form, 'key') });
    if (!parsed.ok) return to(`problem=${parsed.problems.join(',')}`);
    try {
      await data.recordPayoutAccount(id, parsed.input, by, now);
    } catch (e) {
      if (e instanceof AdminDataError) return to(`error=${errorCode('record', e)}`);
      throw e;
    }
    return to('done=recorded');
  }
  if (action !== 'approve') return to('error=NOT_FOUND');
  const accountId = field(form, 'accountId') ?? '';
  // The approval is of the record the approver read: if a newer one has taken its place, nothing is sent.
  let account;
  try {
    account = (await data.listPayoutAccounts(id, by)).find((a) => a.id === accountId);
  } catch {
    return to('error=APPROVE_NOT_SENT');
  }
  if (!account) return to('error=NOT_FOUND');
  if (account.status === 'superseded') return to('error=REPLACED');
  try {
    const answered = await data.approvePayoutAccount(account.id, by, now);
    return to(answered.status === 'superseded' ? 'error=REPLACED_SINCE' : 'done=approved');
  } catch (e) {
    if (e instanceof AdminDataError) return to(`error=${errorCode('approve', e)}`);
    throw e;
  }
}

// A step-up the API asks for is answered by the page's prompt, never reported as a conflict (T-1495).
export const POST = withStepUpRoute(async (ctx) => `/institutions/${encodeURIComponent((await ctx.params).id)}/payout-accounts`, post);
