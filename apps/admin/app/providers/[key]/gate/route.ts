// Signs a gate of the switch-on checklist off, or withdraws its sign-off (T-2296, REQ-ADM-002). The API holds every rule.
import { GATE_OUTCOMES } from '@zuz/domain';
import { getAdminData } from '../../../../src/data/index.ts';
import { AdminDataError } from '../../../../src/data/types.ts';
import { adminAction, field } from '../../../../src/ui/handler.ts';
import { withStepUpRoute } from '../../../../src/ui/step-up-route.ts';

async function post(request: Request, ctx: { params: Promise<{ key: string }> }): Promise<Response> {
  const { key } = await ctx.params;
  const form = await request.formData();
  const [gate, note, attempt] = [field(form, 'gate'), field(form, 'note'), field(form, 'key')];
  const outcome = GATE_OUTCOMES.find((o) => o === field(form, 'outcome'));
  return adminAction(`/providers/${encodeURIComponent(key)}`, async (by, now) => {
    if (!note) throw new AdminDataError('INVALID', 'Write a note before you save. Nothing was changed.');
    if (!gate || !outcome || !attempt) throw new AdminDataError('INVALID', 'This form is not complete. Reload the page and try again.');
    return (await getAdminData()).signFlagGate(key, { gate, outcome, note }, attempt, by, now);
  });
}

// A step-up the API asks for is answered by the page's prompt, never reported as a conflict (T-1495).
export const POST = withStepUpRoute(async (ctx) => `/providers/${encodeURIComponent((await ctx.params).key)}`, post);
