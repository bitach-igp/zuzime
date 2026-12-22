// The credit limits page's actions (T-1799, REQ-INS-008): propose a limit, or give a proposal its second approval. The API
// holds every rule, and a refusal comes back on the redirect as a code the page puts in words. The redirect carries codes
// only. The route lives under /actions because Next.js serves a page or a route handler at one path, not both.
import { getAdminData } from '../../../../../src/data/index.ts';
import { AdminDataError, CreditLimitOutcomeUnknownError } from '../../../../../src/data/types.ts';
import { isOpen, parseLimitForm } from '../../../../../src/institutions/credit-limits.ts';
import { currentActor } from '../../../../../src/ui/actor.ts';
import { field } from '../../../../../src/ui/handler.ts';
import { withStepUpRoute } from '../../../../../src/ui/step-up-route.ts';

function errorCode(action: 'propose' | 'approve', e: AdminDataError): string {
  if (e instanceof CreditLimitOutcomeUnknownError) return action === 'propose' ? 'PROPOSE_UNKNOWN' : 'APPROVE_UNKNOWN';
  if (e.code !== 'CONFLICT') return e.code;
  if (e.field === 'kyb') return 'KYB_CLOSED';
  if (e.field === 'rate') return 'RATE_LIMITED';
  return action === 'propose' ? 'PROPOSE_CONFLICT' : 'APPROVE_CONFLICT';
}

async function post(request: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const { id } = await ctx.params;
  const back = `/institutions/${encodeURIComponent(id)}/credit-limits`;
  const to = (query: string) => new Response(null, { status: 303, headers: { location: `${back}?${query}` } });
  const by = await currentActor();
  const form = await request.formData();
  const now = new Date();
  const data = await getAdminData();
  const action = field(form, 'action');
  if (action === 'propose') {
    const parsed = parseLimitForm({ currency: field(form, 'currency'), amount: field(form, 'amount'), reason: field(form, 'reason'), key: field(form, 'key') });
    if (!parsed.ok) return to(`problem=${parsed.problems.join(',')}`);
    try {
      // A retry of the same form answers the first proposal, which may have been decided or have expired since.
      const answered = await data.proposeCreditLimit(id, parsed.input, by, now);
      return to(isOpen(answered, now) ? 'done=proposed' : 'error=PROPOSE_SETTLED');
    } catch (e) {
      if (e instanceof AdminDataError) return to(`error=${errorCode('propose', e)}`);
      throw e;
    }
  }
  if (action !== 'approve') return to('error=NOT_FOUND');
  const requestId = field(form, 'requestId') ?? '';
  // Read again just before sending: only a proposal of this institution that is still open is approved.
  let proposal;
  try {
    proposal = (await data.listCreditLimits(id, by)).pending.find((p) => p.id === requestId);
  } catch {
    return to('error=APPROVE_NOT_SENT');
  }
  if (!proposal || !isOpen(proposal, now)) return to('error=NOT_OPEN');
  if (proposal.proposedBy === by.subject) return to('error=SAME_APPROVER');
  try {
    const answered = await data.approveCreditLimit(proposal.id, by, now);
    return to(answered.status === 'approved' && answered.limit ? 'done=approved' : 'error=NOT_APPLIED');
  } catch (e) {
    if (e instanceof AdminDataError) return to(`error=${errorCode('approve', e)}`);
    throw e;
  }
}

// A step-up the API asks for is answered by the page's prompt, never reported as a conflict (T-1495).
export const POST = withStepUpRoute(async (ctx) => `/institutions/${encodeURIComponent((await ctx.params).id)}/credit-limits`, post);
