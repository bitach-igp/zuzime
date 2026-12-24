// The assistant clients page's one action (T-1875, REQ-AGT-003, REQ-AUTH-006): block or unblock one client. Nothing is sent without
// the confirm tick and a reason. The API holds every rule and the audit; the answer comes back on the redirect as a code the page
// puts in words, never with the client id or the reason. The form's key is the Idempotency-Key. It lives under /actions because
// Next.js serves a page or a route handler at one path, not both.
import { CLIENT_ID_MAX, REASON_MAX } from '../../../src/assistants/view.ts';
import { getAdminData } from '../../../src/data/index.ts';
import { AdminDataError, AssistantClientOutcomeUnknownError } from '../../../src/data/types.ts';
import { currentActor } from '../../../src/ui/actor.ts';
import { field } from '../../../src/ui/handler.ts';
import { withStepUpRoute } from '../../../src/ui/step-up-route.ts';

async function post(request: Request): Promise<Response> {
  const by = await currentActor();
  const form = await request.formData();
  const to = (query: string) => new Response(null, { status: 303, headers: { location: `/assistants?${query}` } });
  const decision = field(form, 'decision');
  // The client id goes back exactly as listed: `field` would trim it and cut it short.
  const clientId = form.get('clientId');
  const key = field(form, 'key') ?? '';
  if ((decision !== 'block' && decision !== 'unblock') || typeof clientId !== 'string' || !clientId || clientId.length > CLIENT_ID_MAX || key.length < 8 || key.length > 128) return to('problem=form');
  if (field(form, 'confirm') !== 'yes') return to('problem=confirm');
  const reason = field(form, 'reason');
  if (!reason || reason.length > REASON_MAX) return to('problem=reason');
  const data = await getAdminData();
  try {
    const input = { clientId, reason, key };
    if (decision === 'block') await data.blockAssistantClient(input, by, new Date());
    else await data.unblockAssistantClient(input, by, new Date());
    return to(`done=${decision}ed`);
  } catch (e) {
    if (e instanceof AssistantClientOutcomeUnknownError) return to('error=OUTCOME_UNKNOWN');
    if (e instanceof AdminDataError) return to(`error=${e.code === 'CONFLICT' && e.field === 'rate' ? 'RATE_LIMITED' : e.code === 'FORBIDDEN' && e.field === 'session' ? 'SESSION_ENDED' : e.code}`);
    throw e;
  }
}

// A step-up the API asks for is answered by the page's prompt, never reported as a refusal (T-1495).
export const POST = withStepUpRoute(() => '/assistants', post);
