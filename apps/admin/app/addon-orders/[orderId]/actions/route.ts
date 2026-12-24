// The add-on order page's writes (T-1841, REQ-ADM-005): propose, approve and reject (T-1840), from this console's own page only. The
// API holds every rule; each takes a step-up and the form's key. Every answer goes back to the order as a closed code alone, so nothing that was typed, the activation
// code included, is kept, logged or rendered again. It lives under /actions because Next.js serves a page or a route handler at one
// path, not both.
import { isUuidShape } from '@zuz/domain';
import { doneCode, orderHref, parseForm, refusalCode } from '../../../../src/addons/view.ts';
import { isSameOriginPost } from '../../../../src/auth/sign-in.ts';
import { getConfig } from '../../../../src/config.ts';
import { getAdminData } from '../../../../src/data/index.ts';
import { AdminDataError } from '../../../../src/data/types.ts';
import { currentActor, problem } from '../../../../src/ui/actor.ts';
import { withStepUpRoute } from '../../../../src/ui/step-up-route.ts';

type Context = { params: Promise<{ orderId: string }> };

async function post(request: Request, { params }: Context): Promise<Response> {
  const by = await currentActor();
  if (!isSameOriginPost(request.headers, getConfig().ADMIN_BASE_URL)) return new Response(null, { status: 403, headers: { 'cache-control': 'no-store' } });
  const { orderId } = await params;
  if (!isUuidShape(orderId)) return problem(404, 'NOT_FOUND', 'Order not found');
  const to = (query: string) => new Response(null, { status: 303, headers: { location: `${orderHref(orderId)}?${query}` } });
  const body = await request.formData();
  const form = parseForm(orderId, (name) => {
    const v = body.get(name);
    return typeof v === 'string' ? v.trim() : '';
  });
  if (!form) return to('error=FORM');
  const data = await getAdminData();
  const now = new Date();
  try {
    const answered = await (form.action === 'propose' ? data.proposeAddonResolution(form.input, by, now) : form.action === 'approve' ? data.approveAddonResolution(form.input, by, now) : data.rejectAddonResolution(form.input, by, now));
    return to(`done=${doneCode(form.action, answered)}`);
  } catch (e) {
    if (e instanceof AdminDataError) return to(`error=${refusalCode(form.action, e)}`);
    throw e;
  }
}

// A step-up the API asks for is answered by the page's prompt, never reported as a refusal (T-1495).
export const POST = withStepUpRoute(async ({ params }: Context) => orderHref((await params).orderId), post);
