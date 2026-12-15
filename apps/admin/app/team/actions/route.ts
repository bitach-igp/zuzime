// Team changes (A14, T-1496, REQ-AUTH-011, REQ-AUTH-012): propose an invite, a role change, a removal, a re-enrolment or a reinstatement; approve or reject
// a change; suspend now. The API holds every rule and the audit; a refusal comes back on the redirect as a code the page words. Every call is guarded by a
// step-up (T-1495), so the handler runs inside `withStepUpRoute`, and every form carries its attempt key, the Idempotency-Key.
//
// The invite code an approve issues is shown ONCE and never stored: it travels in the body of this POST's own answer, in memory. Never in a redirect, a URL, a
// cookie or a log line. The page's prompt hands the JSON to the one-shot display; a plain post (script not loaded yet) is answered with a small page that holds it.
import { getAdminData } from '../../../src/data/index.ts';
import { AdminDataError } from '../../../src/data/types.ts';
import { errorCodeOf, inviteCodePage, inviteCodeShown, parseProposal } from '../../../src/team/view.ts';
import { currentActor } from '../../../src/ui/actor.ts';
import { field } from '../../../src/ui/handler.ts';
import { ONE_SHOT_HEADER } from '../../../src/ui/one-shot.ts';
import { STEP_UP_PROMPT_HEADER } from '../../../src/ui/step-up-copy.ts';
import { withStepUpRoute } from '../../../src/ui/step-up-route.ts';

async function post(request: Request): Promise<Response> {
  const by = await currentActor();
  const form = await request.formData();
  const to = (query: string) => new Response(null, { status: 303, headers: { location: `/team?${query}` } });
  const key = field(form, 'key');
  if (!key) return to('error=INVALID');
  const action = field(form, 'action');
  const data = await getAdminData();
  const now = new Date();
  try {
    switch (action) {
      case 'propose': {
        const parsed = parseProposal({ kind: field(form, 'kind'), staffId: field(form, 'staffId'), displayName: field(form, 'displayName'), email: field(form, 'email'), roles: form.getAll('roles').filter((r): r is string => typeof r === 'string') });
        if (!parsed.ok) return to(`problem=${parsed.problems.join(',')}`);
        await data.proposeTeamChange(parsed.input, key, by, now);
        return to('done=proposed');
      }
      case 'approve':
      case 'reject': {
        const decision = action === 'approve' ? 'approve' : 'reject';
        const changeId = field(form, 'changeId');
        if (!changeId) return to('error=NOT_FOUND');
        const reason = field(form, 'reason');
        if (decision === 'reject' && !reason) return to('error=INVALID');
        const r = await data.decideTeamChange(changeId, decision, key, by, reason, now);
        if (r.inviteCode) {
          const shown = inviteCodeShown(r.change.change === 'reenrol' ? 'reenrol' : 'invite', r.inviteCode);
          const headers = { 'cache-control': 'no-store' };
          if (request.headers.get(STEP_UP_PROMPT_HEADER)) return Response.json(shown, { headers: { ...headers, [ONE_SHOT_HEADER]: '1' } });
          return new Response(inviteCodePage(shown), { status: 200, headers: { ...headers, 'content-type': 'text/html; charset=utf-8' } });
        }
        return to(r.inviteCodeShown ? 'done=code-shown' : `done=${decision}`);
      }
      case 'suspend': {
        const staffId = field(form, 'staffId');
        const reason = field(form, 'reason');
        if (!staffId) return to('error=NOT_FOUND');
        if (field(form, 'confirm') !== 'yes') return to('error=CONFIRM');
        if (!reason) return to('error=INVALID');
        await data.suspendStaff(staffId, reason, key, by, now);
        return to('done=suspend');
      }
      default:
        return to('error=INVALID');
    }
  } catch (e) {
    if (e instanceof AdminDataError) return to(`error=${errorCodeOf(e, { deciding: action === 'approve' || action === 'reject', admin: by.roles.includes('admin') })}`);
    throw e;
  }
}

// A step-up the API asks for is answered by the page's prompt, never reported as a conflict (T-1495).
export const POST = withStepUpRoute(() => '/team', post);
