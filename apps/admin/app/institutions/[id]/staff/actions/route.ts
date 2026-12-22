// The staff page's actions (T-1801, REQ-ADM-004): add, remove, approve. Admins only; the API holds every rule. Each takes a step-up.
// Remove and approve answer 303 back to the page with a closed code: a second remove answers the same and a second approve is refused,
// so the person looks at the list and presses again if it still shows. An add that did not go through is answered in place, so the
// attempt key and what was typed stay: problem+json for the page's script (the form is still on screen), the form itself for a plain post.
// It lives under /actions because Next.js serves a page or a route handler at one path, not both.
import { isUuidShape } from '@zuz/domain';
import { getAdminData } from '../../../../../src/data/index.ts';
import { AdminDataError, StaffOutcomeUnknownError, type AdminActor, type AdminData } from '../../../../../src/data/types.ts';
import { ADD_UNKNOWN_WORDS, addStaffRetryPage, parseAddStaff, parseRemoveStaff, STAFF_REFUSAL_STATUS, staffErrorWords, staffProblemWords, staffRefusal } from '../../../../../src/institutions/staff.ts';
import { currentActor, problem } from '../../../../../src/ui/actor.ts';
import { STEP_UP_PROMPT_HEADER } from '../../../../../src/ui/step-up-copy.ts';
import { withStepUpRoute } from '../../../../../src/ui/step-up-route.ts';

const pageOf = (id: string) => `/institutions/${encodeURIComponent(id)}/staff`;
const to = (location: string) => new Response(null, { status: 303, headers: { location } });

async function addStaff(request: Request, id: string, form: (name: string) => string | undefined, data: AdminData, by: AdminActor): Promise<Response> {
  const back = pageOf(id);
  const typed = { partyId: form('partyId'), role: form('role'), reason: form('reason'), key: form('key') };
  const stay = (status: number, code: string, words: string): Response =>
    request.headers.get(STEP_UP_PROMPT_HEADER)
      ? problem(status, code, words)
      : new Response(addStaffRetryPage(back, typed, words), { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
  const parsed = parseAddStaff(typed);
  if (!parsed.ok) return stay(422, 'VALIDATION_FAILED', parsed.problems.map(staffProblemWords).join(' '));
  try {
    const now = new Date();
    const { grant } = await data.assignInstitutionStaff(id, parsed.input, parsed.key, by, now);
    if (!grant) return to(`${back}?done=added`);
    // The same attempt answers the same grant, which may have been decided or have expired since.
    if (grant.status === 'approved') return to(`${back}?done=grant_already_approved`);
    const open = (grant.status === 'awaiting_second_approval' || grant.status === 'pending') && Date.parse(grant.expiresAt) > now.getTime();
    return to(open ? `${back}?done=grant_opened` : `${back}?error=GRANT_CLOSED`);
  } catch (e) {
    if (!(e instanceof AdminDataError)) throw e;
    if (e instanceof StaffOutcomeUnknownError) return stay(503, 'OUTCOME_UNKNOWN', ADD_UNKNOWN_WORDS);
    return stay(e.field === 'rate' ? 429 : STAFF_REFUSAL_STATUS[e.code], e.code, staffErrorWords(staffRefusal(e.code, e.field))!);
  }
}

async function post(request: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const { id } = await ctx.params;
  const back = pageOf(id);
  const by = await currentActor();
  const body = await request.formData();
  const form = (name: string): string | undefined => {
    const v = body.get(name);
    return typeof v === 'string' ? v : undefined;
  };
  const data = await getAdminData();
  const action = form('action');
  if (action === 'add') return addStaff(request, id, form, data, by);
  try {
    if (action === 'remove') {
      const parsed = parseRemoveStaff({ partyId: form('partyId'), reason: form('reason') });
      if (!parsed.ok) return to(`${back}?problem=${parsed.problems.join(',')}`);
      await data.removeInstitutionStaff(id, parsed.partyId, parsed.reason, by, new Date());
      return to(`${back}?done=removed`);
    }
    const grantId = form('grantId') ?? '';
    if (action !== 'approve' || !isUuidShape(grantId)) return to(`${back}?error=NOT_FOUND`);
    const { applied } = await data.approveStaffGrant(grantId, by, new Date());
    return to(`${back}?done=${applied ? 'approved' : 'approval_recorded'}`);
  } catch (e) {
    if (!(e instanceof AdminDataError)) throw e;
    if (e instanceof StaffOutcomeUnknownError) return to(`${back}?error=${action === 'remove' ? 'REMOVE' : 'APPROVE'}_UNKNOWN`);
    return to(`${back}?error=${staffRefusal(e.code, e.field)}`);
  }
}

// A step-up the API asks for is answered by the page's prompt, never reported as a conflict (T-1495).
export const POST = withStepUpRoute(async (ctx) => pageOf((await ctx.params).id), post);
