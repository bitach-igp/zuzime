// The phone opt-outs page's form (T-1805, REQ-CMP-002): put one number on the do-not-text list. Only from this console's own
// page. The number travels in the request body; the redirect carries codes only. A number already on the list is not added
// twice, so sending again is harmless. It lives under /actions because Next.js serves a page or a route handler at one path.
import { parseOptOutForm } from '../../../../src/compliance/forms.ts';
import { getConfig } from '../../../../src/config.ts';
import { getAdminData } from '../../../../src/data/index.ts';
import { AdminDataError, ComplianceOutcomeUnknownError } from '../../../../src/data/types.ts';
import { isSameOriginPost } from '../../../../src/auth/sign-in.ts';
import { currentActor } from '../../../../src/ui/actor.ts';

export async function POST(request: Request): Promise<Response> {
  const to = (query: string) => new Response(null, { status: 303, headers: { location: `/compliance/opt-outs?${query}` } });
  const by = await currentActor();
  if (!isSameOriginPost(request.headers, getConfig().ADMIN_BASE_URL)) return new Response(null, { status: 403, headers: { 'cache-control': 'no-store' } });
  const form = await request.formData();
  if (form.get('action') !== 'record') return to('error=NOT_FOUND');
  const phone = form.get('phone');
  const parsed = parseOptOutForm(typeof phone === 'string' ? phone : undefined);
  if (!parsed.ok) return to('problem=phone');
  try {
    const { recorded } = await (await getAdminData()).recordPhoneOptOut(parsed.phone, by, new Date());
    return to(recorded ? 'done=recorded' : 'done=known');
  } catch (e) {
    if (e instanceof ComplianceOutcomeUnknownError) return to('error=OUTCOME_UNKNOWN');
    if (e instanceof AdminDataError) return to(`error=${e.field === 'rate' ? 'RATE_LIMITED' : e.field === 'session' ? 'SESSION_ENDED' : e.code}`);
    throw e;
  }
}
