// POST /qualification/{member}: one decision from the queue's form. The API holds every rule (role, evidence list, required fields); this only
// forwards what was typed. Form text is data, never interpreted.
import { getAdminData } from '../../../src/data/index.ts';
import { problem } from '../../../src/ui/actor.ts';
import { adminAction, field } from '../../../src/ui/handler.ts';
import { withStepUpRoute } from '../../../src/ui/step-up-route.ts';

const STATUSES = new Set(['verified', 'rejected', 'needs_more']);

async function post(request: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const { id } = await ctx.params;
  const form = await request.formData();
  const status = field(form, 'status');
  if (!status || !STATUSES.has(status)) return problem(400, 'VALIDATION_FAILED', 'A decision is required');
  // T-1237: the decision names the request revision the reviewer read; the API answers 409 when a later one is pending.
  const revision = Number(field(form, 'revision'));
  if (!Number.isSafeInteger(revision) || revision < 1) return problem(400, 'VALIDATION_FAILED', 'The request revision is required; reload the queue');
  return adminAction('/qualification', async (by) =>
    (await getAdminData()).decideQualification(id, { revision, status: status as 'verified' | 'rejected' | 'needs_more', basis: field(form, 'basis'), evidenceRef: field(form, 'evidenceRef'), reasonCode: field(form, 'reasonCode'), note: field(form, 'note') }, by),
  );
}

// A step-up the API asks for is answered by the page's prompt, never reported as a conflict (T-1495).
export const POST = withStepUpRoute(() => '/qualification', post);
