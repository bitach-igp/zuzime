// The credit limits page's actions (T-1799, REQ-INS-008): propose a limit, or give a proposal its second approval. The API
// holds every rule. A redirect carries codes only, which the page puts in words. A refused proposal is answered in place, so the
// attempt key and what was typed stay: problem+json for the page's script (the form is still on screen), the form itself for a
// plain post. Typed text never goes into an address. The route lives under /actions because Next.js serves a page or a route
// handler at one path, not both.
import { getAdminData } from '../../../../../src/data/index.ts';
import { AdminDataError, CreditLimitOutcomeUnknownError } from '../../../../../src/data/types.ts';
import { isOpen, limitProblemWords, parseLimitForm, proposeRefusal, proposeRetryPage } from '../../../../../src/institutions/credit-limits.ts';
import { currentActor, problem } from '../../../../../src/ui/actor.ts';
import { field } from '../../../../../src/ui/handler.ts';
import { STEP_UP_PROMPT_HEADER } from '../../../../../src/ui/step-up-copy.ts';
import { withStepUpRoute } from '../../../../../src/ui/step-up-route.ts';
import { ownApprovalHere } from '../../../../../src/ui/own-approval.ts';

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
    const raw = (name: string): string | undefined => {
      const v = form.get(name);
      return typeof v === 'string' ? v : undefined;
    };
    const typed = { currency: raw('currency'), amount: raw('amount'), reason: raw('reason'), key: raw('key') };
    const stay = (status: number, code: string, words: string): Response =>
      request.headers.get(STEP_UP_PROMPT_HEADER)
        ? problem(status, code, words)
        : new Response(proposeRetryPage(back, typed, words), { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
    const parsed = parseLimitForm({ currency: field(form, 'currency'), amount: field(form, 'amount'), reason: field(form, 'reason'), key: field(form, 'key') });
    if (!parsed.ok) return stay(422, 'VALIDATION_FAILED', parsed.problems.map(limitProblemWords).join(' '));
    try {
      // A retry of the same form answers the first proposal, which may have been decided or have expired since.
      const answered = await data.proposeCreditLimit(id, parsed.input, by, now);
      return to(isOpen(answered, now) ? 'done=proposed' : 'error=PROPOSE_SETTLED');
    } catch (e) {
      if (!(e instanceof AdminDataError)) throw e;
      const code = errorCode('propose', e);
      // This form's key already proposed a different limit, so pressing it again cannot go through: a fresh form.
      if (code === 'PROPOSE_CONFLICT') return to(`error=${code}`);
      const { status, words } = proposeRefusal(code);
      return stay(status, code, words);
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
  if (proposal.proposedBy === by.subject && !ownApprovalHere()) return to('error=SAME_APPROVER');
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
