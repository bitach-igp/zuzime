import { AdminDataError } from '../../../../src/data/types.ts';
import { getAdminData } from '../../../../src/data/index.ts';
import { adminAction, field } from '../../../../src/ui/handler.ts';
import { withStepUpRoute } from '../../../../src/ui/step-up-route.ts';

async function post(request: Request, ctx: { params: Promise<{ key: string }> }): Promise<Response> {
  const { key } = await ctx.params;
  const form = await request.formData();
  const action = field(form, 'action');
  const to = field(form, 'to') === 'true';
  const back = `/providers/${encodeURIComponent(key)}`;
  try {
    return await adminAction(back, async (by, now) => (action === 'approve' ? (await getAdminData()).approveFlip(key, by, now) : (await getAdminData()).proposeFlip(key, to, by, now)));
  } catch (e) {
    if (e instanceof AdminDataError) return new Response(null, { status: 303, headers: { location: `${back}?error=${encodeURIComponent(e.message)}` } });
    throw e;
  }
}

// A step-up the API asks for is answered by the page's prompt, never reported as a conflict (T-1495).
export const POST = withStepUpRoute(async (ctx) => `/providers/${encodeURIComponent((await ctx.params).key)}`, post);
