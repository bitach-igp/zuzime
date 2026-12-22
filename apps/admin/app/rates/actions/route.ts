// The club FX rate actions (T-1804, REQ-ADM-003): propose a manual rate, approve or reject a proposal. The API holds every rule;
// a refusal comes back on the redirect as a code the page puts in words, and "approved" or "rejected" is said only when the API
// answers that status. The route lives under /actions because Next.js serves a page or a route handler at one path, not both.
import { getAdminData } from '../../../src/data/index.ts';
import { AdminDataError, FxOutcomeUnknownError } from '../../../src/data/types.ts';
import { parseProposeForm, reasonOk } from '../../../src/rates/view.ts';
import { currentActor } from '../../../src/ui/actor.ts';
import { field } from '../../../src/ui/handler.ts';
import { withStepUpRoute } from '../../../src/ui/step-up-route.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function post(request: Request): Promise<Response> {
  const to = (query: string) => new Response(null, { status: 303, headers: { location: `/rates?${query}` } });
  const by = await currentActor();
  const form = await request.formData();
  const now = new Date();
  const data = await getAdminData();
  const action = field(form, 'action');
  const rateId = field(form, 'rateId') ?? '';
  try {
    if (action === 'propose') {
      const parsed = parseProposeForm({ mid: field(form, 'mid'), reason: field(form, 'reason') });
      if (!parsed.ok) return to(`problem=${parsed.problems.join(',')}`);
      await data.proposeFxRate(parsed.input, by, now);
      return to('done=proposed');
    }
    if (!UUID.test(rateId)) return to('error=NOT_FOUND');
    if (action === 'approve') {
      const rate = await data.approveFxRate(rateId, by, now);
      return to(rate.status === 'active' ? 'done=approved' : 'done=awaiting');
    }
    if (action === 'reject') {
      const reason = field(form, 'reason') ?? '';
      if (!reasonOk(reason)) return to('problem=reject_reason');
      const rate = await data.rejectFxRate(rateId, reason, by, now);
      return to(rate.status === 'rejected' ? 'done=rejected' : 'error=OUTCOME_UNKNOWN');
    }
    return to('error=NOT_FOUND');
  } catch (e) {
    if (e instanceof FxOutcomeUnknownError) return to('error=OUTCOME_UNKNOWN');
    if (e instanceof AdminDataError) return to(`error=${e.code === 'CONFLICT' && e.field === 'rate' ? 'RATE_LIMITED' : e.code}`);
    throw e;
  }
}

// A step-up the API asks for is answered by the page's prompt, never reported as a conflict (T-1495).
export const POST = withStepUpRoute(() => '/rates', post);
