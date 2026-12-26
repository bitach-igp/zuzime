// Work an ops case (T-0931): take it, decide it with a note, or record its suspense credit as a deposit against
// the institution finance chose. The deposit's fields come from the case, never the form, so nothing is retyped;
// the form's key makes a double submit record once. Refusals come back on the redirect, and the page words them.
// A decision sends the version of the case the person had on the screen (T-2001).
import { DECISION_REASONS } from '../../../../src/data/http.ts';
import { getAdminData } from '../../../../src/data/index.ts';
import { AdminDataError } from '../../../../src/data/types.ts';
import { depositPrefill, parseNote } from '../../../../src/ops/view.ts';
import { currentActor } from '../../../../src/ui/actor.ts';
import { field } from '../../../../src/ui/handler.ts';
import { withStepUpRoute } from '../../../../src/ui/step-up-route.ts';

async function post(request: Request, ctx: { params: Promise<{ caseId: string }> }): Promise<Response> {
  const { caseId } = await ctx.params;
  const back = `/ops/${encodeURIComponent(caseId)}`;
  const to = (query: string) => new Response(null, { status: 303, headers: { location: `${back}?${query}` } });
  const by = await currentActor();
  const form = await request.formData();
  const now = new Date();
  const data = await getAdminData();
  const action = field(form, 'action') ?? '';
  try {
    switch (action) {
      case 'assign':
        await data.assignOpsCase(caseId, by, now);
        return to('done=assign');
      case 'decide': {
        const decision = field(form, 'decision');
        if (decision !== 'resolved' && decision !== 'dismissed') return to('error=INVALID');
        const note = parseNote(field(form, 'note'));
        if (!note.ok) return to(`error=${note.problem}`);
        const version = field(form, 'version');
        if (!version) return to('error=version_missing');
        await data.decideOpsCase(caseId, decision, note.note, version, by, now);
        return to(`done=${decision}`);
      }
      case 'record': {
        const c = await data.getOpsCase(caseId);
        const prefill = c ? depositPrefill(c) : undefined;
        if (!prefill) return to('error=INVALID');
        const institutionId = field(form, 'institutionId');
        if (!institutionId) return to('error=institution');
        const key = field(form, 'key');
        if (!key) return to('error=INVALID');
        const note = field(form, 'note');
        await data.recordDeposit(institutionId, { amount: prefill.amount, rail: prefill.rail, bankReference: prefill.bankReference, valueDate: prefill.valueDate, ...(note ? { note: note.slice(0, 500) } : {}), key, caseId }, by, now);
        return to('done=recorded');
      }
      case 'fx_end_propose': {
        const c = await data.getOpsCase(caseId);
        const transferId = c?.kind === 'fx_conversion_unclear' && c.payload['reason'] === 'reserve_returned' ? c.payload['transferId'] : undefined;
        if (typeof transferId !== 'string') return to('error=fx_NOT_FOUND');
        const [key, filled, statementReference, reason] = ['key', 'vendorFilled', 'statementReference', 'reason'].map((name) => field(form, name)?.trim());
        if (!key || (filled !== 'yes' && filled !== 'no') || !statementReference || !reason) return to('error=fx_missing');
        await data.proposeFxConversionEnd({ transferId, reason, vendorFilled: filled === 'yes', statementReference, key }, by, now);
        return to('done=fx_asked');
      }
      case 'fx_end_approve': {
        const answered = await data.approveFxConversionEnd(field(form, 'id') ?? '', by, now);
        return to(answered.ended ? 'done=fx_ended' : 'done=fx_approved');
      }
      case 'fx_end_reject': {
        const reason = field(form, 'reason')?.trim();
        if (!reason) return to('error=fx_missing');
        await data.rejectFxConversionEnd(field(form, 'id') ?? '', reason, by, now);
        return to('done=fx_rejected');
      }
      default:
        return to('error=INVALID');
    }
  } catch (e) {
    if (!(e instanceof AdminDataError)) throw e;
    if (action.startsWith('fx_end_')) return to(`error=fx_${e.field === 'fill_known' || e.field === 'settlement_in_force' ? e.field : e.code}`);
    if (e.field && DECISION_REASONS.includes(e.field)) return to(`error=${e.field}`);
    // T-2221: a resolution's 503 and 403 are marked as such, and the page words them by the case.
    const resolving = action === 'decide' && field(form, 'decision') === 'resolved';
    return to(`error=${resolving && (e.code === 'UNAVAILABLE' || e.code === 'FORBIDDEN') ? `resolve_${e.code}` : e.code}`);
  }
}

// A step-up the API asks for is answered by the page's prompt, never reported as a conflict (T-1495).
export const POST = withStepUpRoute(async (ctx) => `/ops/${encodeURIComponent((await ctx.params).caseId)}`, post);
