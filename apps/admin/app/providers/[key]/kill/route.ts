import { getAdminData } from '../../../../src/data/index.ts';
import { adminAction } from '../../../../src/ui/handler.ts';
import { withStepUpRoute } from '../../../../src/ui/step-up-route.ts';

async function post(_request: Request, ctx: { params: Promise<{ key: string }> }): Promise<Response> {
  const { key } = await ctx.params;
  return adminAction(`/providers/${encodeURIComponent(key)}`, async (by, now) => (await getAdminData()).killSwitch(key, by, now));
}

// A step-up the API asks for is answered by the page's prompt, never reported as a conflict (T-1495).
export const POST = withStepUpRoute(async (ctx) => `/providers/${encodeURIComponent((await ctx.params).key)}`, post);
