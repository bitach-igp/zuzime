import { getAdminData } from '../../../../src/data/index.ts';
import { adminAction, field } from '../../../../src/ui/handler.ts';
import { withStepUpRoute } from '../../../../src/ui/step-up-route.ts';

async function post(request: Request, ctx: { params: Promise<{ key: string }> }): Promise<Response> {
  const { key } = await ctx.params;
  const form = await request.formData();
  const action = field(form, 'action');
  const to = field(form, 'to') === 'true';
  const back = `/providers/${encodeURIComponent(key)}`;
  return adminAction(back, async (by, now) => (action === 'approve' ? (await getAdminData()).approveFlip(key, by, now) : (await getAdminData()).proposeFlip(key, to, by, now)));
}

// A step-up the API asks for is answered by the page's prompt, never reported as a conflict (T-1495).
export const POST = withStepUpRoute(async (ctx) => `/providers/${encodeURIComponent((await ctx.params).key)}`, post);
