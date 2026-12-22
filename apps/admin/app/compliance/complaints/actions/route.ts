// The complaints page's form (T-1805, REQ-CMP-002): log a complaint on a member's behalf. Only from this console's own page.
// The redirect carries codes only; the typed text stays in the request body. The API takes no attempt key for a complaint, so
// with no clear answer the person looks at the list before sending again. It lives under /actions because Next.js serves a
// page or a route handler at one path.
import { parseComplaintForm } from '../../../../src/compliance/forms.ts';
import { getConfig } from '../../../../src/config.ts';
import { getAdminData } from '../../../../src/data/index.ts';
import { AdminDataError, ComplianceOutcomeUnknownError } from '../../../../src/data/types.ts';
import { isSameOriginPost } from '../../../../src/auth/sign-in.ts';
import { currentActor } from '../../../../src/ui/actor.ts';

export async function POST(request: Request): Promise<Response> {
  const to = (query: string) => new Response(null, { status: 303, headers: { location: `/compliance/complaints?${query}` } });
  const by = await currentActor();
  if (!isSameOriginPost(request.headers, getConfig().ADMIN_BASE_URL)) return new Response(null, { status: 403, headers: { 'cache-control': 'no-store' } });
  const body = await request.formData();
  const form = (name: string): string | undefined => {
    const v = body.get(name);
    return typeof v === 'string' ? v : undefined;
  };
  if (form('action') !== 'log') return to('error=NOT_FOUND');
  const now = new Date();
  const parsed = parseComplaintForm({ partyId: form('partyId'), channel: form('channel'), category: form('category'), summary: form('summary'), escalatedToBank: form('escalatedToBank'), receivedAt: form('receivedAt') }, now);
  if (!parsed.ok) return to(`problem=${parsed.problems.join(',')}`);
  try {
    await (await getAdminData()).openComplaint(parsed.input, by, now);
    return to('done=logged');
  } catch (e) {
    if (e instanceof ComplianceOutcomeUnknownError) return to('error=OUTCOME_UNKNOWN');
    if (e instanceof AdminDataError) return to(`error=${e.field === 'rate' ? 'RATE_LIMITED' : e.field === 'session' ? 'SESSION_ENDED' : e.code}`);
    throw e;
  }
}
