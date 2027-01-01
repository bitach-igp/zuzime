// The Staff page's search for a person (T-2334, REQ-ADM-004): admins only. The typed text arrives in the body and goes to the API's customer
// search as it is. Nothing here writes a log line, and no answer is cached. The proxy takes this post from the console's own pages only.
import { getAdminData } from '../../../../../src/data/index.ts';
import { AdminDataError } from '../../../../../src/data/types.ts';
import { foundPerson, SEARCH_MAX, wanted } from '../../../../../src/institutions/find-person.ts';
import { canManageStaff, STAFF_REFUSAL_STATUS } from '../../../../../src/institutions/staff.ts';
import { currentActor, problem } from '../../../../../src/ui/actor.ts';

const uncached = (res: Response): Response => {
  res.headers.set('cache-control', 'no-store');
  return res;
};
const refuse = (status: number, code: string): Response => uncached(problem(status, code, 'The search was not made'));

export async function POST(request: Request): Promise<Response> {
  const actor = await currentActor();
  if (!canManageStaff(actor)) return refuse(403, 'FORBIDDEN');
  // Everything after this is caught: an error that reached the framework's log could quote what was typed.
  try {
    const q = (await request.formData()).get('q');
    const asked = typeof q === 'string' && q.length <= SEARCH_MAX ? wanted(q) : undefined;
    if (!asked || asked.kind === 'nothing') return refuse(422, 'VALIDATION_FAILED');
    if (asked.kind === 'part_number') return uncached(Response.json({ partNumber: true }));
    const found = await (await getAdminData()).searchCustomers(asked.q);
    return uncached(Response.json({ people: found.map(foundPerson) }));
  } catch (e) {
    if (!(e instanceof AdminDataError)) return refuse(503, 'UNAVAILABLE');
    return refuse(e.field === 'rate' ? 429 : STAFF_REFUSAL_STATUS[e.code], e.code);
  }
}
