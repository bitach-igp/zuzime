// The webhooks page's one action (T-1829, REQ-NOT-002): replay one message to one endpoint. The API holds every rule; the answer
// comes back on the redirect as a code the page puts in words, "delivered" only when the receiver accepted the attempt, and a
// call with no clear answer as an unknown outcome. The form's key makes a double submit replay once. It lives under /actions
// because Next.js serves a page or a route handler at one path, not both.
import { getAdminData } from '../../../src/data/index.ts';
import { AdminDataError, WebhookReplayOutcomeUnknownError } from '../../../src/data/types.ts';
import { currentActor } from '../../../src/ui/actor.ts';
import { field } from '../../../src/ui/handler.ts';
import { withStepUpRoute } from '../../../src/ui/step-up-route.ts';
import { cursorFrom, filterFrom, listQuery } from '../../../src/webhooks/view.ts';

// The message id becomes a path segment: nothing that could name another path.
const ID = /^[A-Za-z0-9_-]{1,128}$/;

async function post(request: Request): Promise<Response> {
  const by = await currentActor();
  const form = await request.formData();
  const list = listQuery(filterFrom({ institutionId: field(form, 'institutionId'), eventType: field(form, 'eventType') }), cursorFrom(field(form, 'cursor')));
  const to = (query: string) => new Response(null, { status: 303, headers: { location: `/webhooks?${query}${list ? `&${list}` : ''}` } });
  if (field(form, 'action') !== 'replay') return to('error=NOT_FOUND');
  const messageId = field(form, 'messageId') ?? '';
  const endpointId = field(form, 'endpointId') ?? '';
  const key = field(form, 'key') ?? '';
  if (!ID.test(messageId) || !ID.test(endpointId) || key.length < 8 || key.length > 128) return to('problem=form');
  try {
    const attempt = await (await getAdminData()).replayWebhookDelivery(messageId, endpointId, key, by);
    return to(`done=${attempt.status === 'succeeded' ? 'delivered' : attempt.status === 'pending' ? 'pending' : 'not_delivered'}`);
  } catch (e) {
    if (e instanceof WebhookReplayOutcomeUnknownError) return to('error=OUTCOME_UNKNOWN');
    if (e instanceof AdminDataError) return to(`error=${e.code === 'CONFLICT' && e.field === 'rate' ? 'RATE_LIMITED' : e.code === 'FORBIDDEN' && e.field === 'session' ? 'SESSION_ENDED' : e.code}`);
    throw e;
  }
}

// A step-up the API asks for is answered by the page's prompt, never reported as a refusal (T-1495).
export const POST = withStepUpRoute(() => '/webhooks', post);
