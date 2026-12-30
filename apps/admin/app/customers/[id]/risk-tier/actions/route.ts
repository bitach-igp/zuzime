// The risk level page's actions (T-1913, REQ-ADM-007): propose, approve, turn down. The API holds every rule and each takes a
// step-up. A form with typed text that did not go through is answered in place, so the attempt key and what was typed stay:
// problem+json for the page's script (the form is still on screen), the form itself for a plain post. Everything else answers
// 303 back to the page with a closed code. It lives under /actions because Next.js serves a page or a route handler at one path.
import { getAdminData } from '../../../../../src/data/index.ts';
import { AdminDataError, RiskTierBlockedError, type AdminActor, type AdminData } from '../../../../../src/data/types.ts';
import { isOpen, isProposer, openProposal, parseProposeForm, parseRejectReason, riskErrorWords, riskProblemWords, riskRefusal, riskRetryPage, type RiskTyped } from '../../../../../src/customers/risk-tier.ts';
import { currentActor, problem } from '../../../../../src/ui/actor.ts';
import { STEP_UP_PROMPT_HEADER } from '../../../../../src/ui/step-up-copy.ts';
import { withStepUpRoute } from '../../../../../src/ui/step-up-route.ts';
import { ownApprovalHere } from '../../../../../src/ui/own-approval.ts';

const pageOf = (id: string) => `/customers/${encodeURIComponent(id)}/risk-tier`;
const to = (location: string) => new Response(null, { status: 303, headers: { location } });

async function post(request: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const { id } = await ctx.params;
  const back = pageOf(id);
  const by: AdminActor = await currentActor();
  const body = await request.formData();
  const form = (name: string): string | undefined => {
    const v = body.get(name);
    return typeof v === 'string' ? v : undefined;
  };
  const data: AdminData = await getAdminData();
  const now = new Date();
  const action = form('action');
  const stay = (typed: RiskTyped, status: number, code: string, words: string): Response =>
    request.headers.get(STEP_UP_PROMPT_HEADER)
      ? problem(status, code, words)
      : new Response(riskRetryPage(back, typed, words), { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });

  if (action === 'propose') {
    const typed = { action: 'propose' as const, tier: form('tier'), reason: form('reason'), key: form('key') };
    const parsed = parseProposeForm(typed);
    if (!parsed.ok) return stay(typed, 422, 'VALIDATION_FAILED', parsed.problems.map(riskProblemWords).join(' '));
    try {
      // A retry of the same form answers the first proposal, which may have been decided or have expired since.
      const answered = await data.proposeRiskTier(id, parsed.input, by, now);
      return isOpen(answered, now) ? to(`${back}?done=proposed`) : stay(typed, 409, 'PROPOSE_SETTLED', riskErrorWords('PROPOSE_SETTLED')!);
    } catch (e) {
      if (!(e instanceof AdminDataError)) throw e;
      const r = riskRefusal('propose', e);
      return stay(typed, r.status, r.code, r.words);
    }
  }

  if (action !== 'approve' && action !== 'reject') return to(`${back}?error=NOT_FOUND`);
  const requestId = form('requestId') ?? '';
  const typed: RiskTyped = action === 'reject' ? { action, requestId, reason: form('reason') } : { action };
  // A refused approval has nothing typed: it goes back to the page with its code. It is answered in place when the API named
  // what stops it, or when the changes are off, since the page is not found then.
  const refused = (status: number, code: string, words = riskErrorWords(code)!): Response => (action === 'reject' || code === 'FEATURE_OFF' ? stay(typed, status, code, words) : to(`${back}?error=${code}`));
  let reason = '';
  if (action === 'reject') {
    const parsed = parseRejectReason(form('reason'));
    if (!parsed.ok) return stay(typed, 422, 'VALIDATION_FAILED', parsed.problems.map(riskProblemWords).join(' '));
    reason = parsed.reason;
  }
  // Read again just before sending: only this member's open proposal is decided.
  let proposal;
  try {
    proposal = await openProposal(data, id, requestId, by, now);
  } catch (e) {
    if (!(e instanceof AdminDataError)) throw e;
    return refused(503, `${action.toUpperCase()}_NOT_SENT`);
  }
  if (proposal === 'off') return refused(404, 'FEATURE_OFF');
  if (!proposal) return refused(409, 'NOT_OPEN');
  if (isProposer(proposal, by) && !(action === 'approve' && ownApprovalHere())) return refused(422, 'SAME_APPROVER');
  try {
    if (action === 'reject') {
      const answered = await data.rejectRiskTier(proposal.id, reason, by, now);
      return answered.status === 'rejected' ? to(`${back}?done=rejected`) : refused(409, 'REJECT_NOT_APPLIED');
    }
    const answered = await data.approveRiskTier(proposal.id, by, now);
    return answered.status === 'approved' ? to(`${back}?done=approved`) : refused(409, 'NOT_APPLIED');
  } catch (e) {
    if (!(e instanceof AdminDataError)) throw e;
    const r = riskRefusal(action, e);
    return e instanceof RiskTierBlockedError ? stay(typed, r.status, r.code, r.words) : refused(r.status, r.code, r.words);
  }
}

// A step-up the API asks for is answered by the page's prompt, never reported as a conflict (T-1495).
export const POST = withStepUpRoute(async (ctx) => pageOf((await ctx.params).id), post);
