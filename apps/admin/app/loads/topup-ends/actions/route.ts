// The writes of the per-diem loads page (T-2392, REQ-WAL-016, REQ-ADM-005): propose, approve and reject (T-2382), from this console's own
// page only. The API holds every rule; each takes a step-up and the form's key. A refusal is answered in place to the page's prompt, so what
// was typed stays in the form; a plain post goes back with a closed code. An outcome that could not be read always goes back to the page,
// which then offers no second send for that load. It lives under /actions because Next.js serves a page or a route handler at one path.
import { isSameOriginPost } from '../../../../src/auth/sign-in.ts';
import { getConfig } from '../../../../src/config.ts';
import { getAdminData } from '../../../../src/data/index.ts';
import { AdminDataError, TopUpEndOutcomeUnknownError } from '../../../../src/data/types.ts';
import { doneCode, errorWords, parseForm, refusalCode, refusalStatus, TOPUP_ENDS_HREF, unknownQuery } from '../../../../src/loads/topup-ends.ts';
import { currentActor, problem } from '../../../../src/ui/actor.ts';
import { STEP_UP_PROMPT_HEADER } from '../../../../src/ui/step-up-copy.ts';
import { withStepUpRoute } from '../../../../src/ui/step-up-route.ts';

async function post(request: Request): Promise<Response> {
  const by = await currentActor();
  if (!isSameOriginPost(request.headers, getConfig().ADMIN_BASE_URL)) return new Response(null, { status: 403, headers: { 'cache-control': 'no-store' } });
  const to = (query: string) => new Response(null, { status: 303, headers: { location: `${TOPUP_ENDS_HREF}?${query}` } });
  const refused = (code: string, status: number) => (request.headers.get(STEP_UP_PROMPT_HEADER) ? problem(status, code, errorWords(code)!) : to(`error=${code}`));
  const body = await request.formData();
  const form = parseForm((name) => {
    const v = body.get(name);
    return typeof v === 'string' ? v.trim() : '';
  });
  if (!form) return refused('FORM', 422);
  const data = await getAdminData();
  const now = new Date();
  try {
    const answered = await (form.action === 'propose' ? data.proposeTopUpEnd(form.input, by, now) : form.action === 'approve' ? data.approveTopUpEnd(form.input, by, now) : data.rejectTopUpEnd(form.input, by, now));
    return to(`done=${doneCode(form.action, answered)}`);
  } catch (e) {
    if (e instanceof TopUpEndOutcomeUnknownError) return to(unknownQuery(form));
    if (e instanceof AdminDataError) return refused(refusalCode(form.action, e), refusalStatus(e));
    throw e;
  }
}

// A step-up the API asks for is answered by the page's prompt, never reported as a refusal (T-1495).
export const POST = withStepUpRoute(() => TOPUP_ENDS_HREF, post);
