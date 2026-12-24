// Customer 360's Revoke form (T-1876, REQ-AGT-008, REQ-AUTH-006): end one assistant grant of one customer. Nothing is sent without
// the confirm tick and a reason. The API holds every rule and the audit; the answer comes back on the redirect as a code the page
// puts in words, never with the reason. The form's key is the Idempotency-Key.
import { REASON_MAX } from '../../../../../../src/customers/customer360.ts';
import { getAdminData } from '../../../../../../src/data/index.ts';
import { AdminDataError, AgentGrantOutcomeUnknownError } from '../../../../../../src/data/types.ts';
import { currentActor } from '../../../../../../src/ui/actor.ts';
import { field } from '../../../../../../src/ui/handler.ts';
import { withStepUpRoute } from '../../../../../../src/ui/step-up-route.ts';

type Ctx = { params: Promise<{ id: string; grantId: string }> };
const pageOf = (id: string) => `/customers/${encodeURIComponent(id)}`;

async function post(request: Request, ctx: Ctx): Promise<Response> {
  const { id, grantId } = await ctx.params;
  const by = await currentActor();
  const form = await request.formData();
  const to = (query: string) => new Response(null, { status: 303, headers: { location: `${pageOf(id)}?${query}` } });
  const key = field(form, 'key') ?? '';
  if (key.length < 8 || key.length > 128) return to('problem=form');
  if (field(form, 'confirm') !== 'yes') return to('problem=confirm');
  const reason = field(form, 'reason');
  if (!reason || reason.length > REASON_MAX) return to('problem=reason');
  const data = await getAdminData();
  try {
    await data.revokeCustomerGrant(id, grantId, reason, key, by, new Date());
    return to('done=revoked');
  } catch (e) {
    if (e instanceof AgentGrantOutcomeUnknownError) return to('error=OUTCOME_UNKNOWN');
    if (e instanceof AdminDataError) return to(`error=${e.code === 'CONFLICT' && e.field === 'rate' ? 'RATE_LIMITED' : e.code === 'FORBIDDEN' && e.field === 'session' ? 'SESSION_ENDED' : e.code}`);
    throw e;
  }
}

// A step-up the API asks for is answered by the page's prompt, never reported as a refusal (T-1495).
export const POST = withStepUpRoute(async (ctx: Ctx) => pageOf((await ctx.params).id), post);
