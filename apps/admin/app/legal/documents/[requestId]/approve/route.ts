// Approve a legal text proposal (A08, T-1622): a different admin approves and the version publishes. A small body, so it needs no WAF exemption.
// The API refuses the proposer's own approval (409) whatever the page shows. A step-up the API asks for is answered by the page's prompt (T-1495).
import { getAdminData } from '../../../../../src/data/index.ts';
import { AdminDataError } from '../../../../../src/data/types.ts';
import { errorCodeOf } from '../../../../../src/legal/view.ts';
import { currentActor } from '../../../../../src/ui/actor.ts';
import { withStepUpRoute } from '../../../../../src/ui/step-up-route.ts';

const to = (query: string) => new Response(null, { status: 303, headers: { location: `/legal?${query}` } });

async function post(_request: Request, ctx: { params: Promise<{ requestId: string }> }): Promise<Response> {
  const { requestId } = await ctx.params;
  const by = await currentActor();
  try {
    await (await getAdminData()).approveLegalDocument(requestId, by, new Date());
    return to('done=approved');
  } catch (e) {
    if (e instanceof AdminDataError) return to(`error=${errorCodeOf(e)}`);
    throw e;
  }
}

export const POST = withStepUpRoute(() => '/legal', post);
