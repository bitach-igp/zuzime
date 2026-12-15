// Propose a legal text (A08, T-1622, REQ-ADM-001, REQ-AUTH-006). This is the one console path the public ALB's WAF lets past 8 KB (T-1500:
// `^/legal/documents$`), because a body of 200 000 Hebrew letters is about 400 KB: the form posts multipart/form-data and this handler reads it whole.
// The texts are read as the browser sent them (never trimmed or cut: the API counts what it is given) and handed on unchanged. The API holds every rule;
// a refusal comes back on the redirect as a code the page words. A step-up the API asks for is answered by the page's prompt (T-1495).
import { getAdminData } from '../../../src/data/index.ts';
import { AdminDataError } from '../../../src/data/types.ts';
import { errorCodeOf, parseLegalForm } from '../../../src/legal/view.ts';
import { currentActor } from '../../../src/ui/actor.ts';
import { withStepUpRoute } from '../../../src/ui/step-up-route.ts';

const raw = (form: FormData, name: string): string | undefined => {
  const v = form.get(name);
  return typeof v === 'string' ? v : undefined;
};
const to = (query: string) => new Response(null, { status: 303, headers: { location: `/legal?${query}` } });

// A page, not a form: a plain visit to the post path goes to the screen.
export const GET = () => new Response(null, { status: 303, headers: { location: '/legal' } });

async function post(request: Request): Promise<Response> {
  const by = await currentActor();
  const form = await request.formData();
  const now = new Date();
  const parsed = parseLegalForm(
    { docKey: raw(form, 'docKey'), titleEn: raw(form, 'titleEn'), titleHe: raw(form, 'titleHe'), bodyEn: raw(form, 'bodyEn'), bodyHe: raw(form, 'bodyHe'), material: raw(form, 'material'), summaryEn: raw(form, 'summaryEn'), summaryHe: raw(form, 'summaryHe'), effectiveDate: raw(form, 'effectiveDate'), effectiveTime: raw(form, 'effectiveTime') },
    now,
  );
  if (!parsed.ok) return to(`problem=${parsed.problems.join(',')}`);
  try {
    await (await getAdminData()).proposeLegalDocument(parsed.input, by, now);
    return to('done=proposed');
  } catch (e) {
    if (e instanceof AdminDataError) return to(`error=${errorCodeOf(e)}`);
    throw e;
  }
}

export const POST = withStepUpRoute(() => '/legal', post);
