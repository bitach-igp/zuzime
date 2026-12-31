// Create an institution (T-1800, REQ-ADM-004). The API decides who may and holds every rule. Only two answers leave the form:
// the new institution's page, and a fresh form when this attempt key already made a different one. Anything else is answered in
// place, so the attempt key and what was typed stay and pressing again is safe: problem+json for the page's script (the form is
// still on screen), the form itself for a plain post. Typed text never goes into an address. It lives under /actions because
// Next.js serves a page or a route handler at one path, not both.
import { getAdminData } from '../../../../src/data/index.ts';
import { AdminDataError, InstitutionOutcomeUnknownError } from '../../../../src/data/types.ts';
import { CREATE_UNKNOWN_WORDS, createRefusal, newInstitutionProblemWords, newInstitutionRetryPage, parseNewInstitution } from '../../../../src/institutions/view.ts';
import { currentActor, problem } from '../../../../src/ui/actor.ts';
import { STEP_UP_PROMPT_HEADER } from '../../../../src/ui/step-up-copy.ts';

const to = (location: string) => new Response(null, { status: 303, headers: { location } });

export async function POST(request: Request): Promise<Response> {
  const by = await currentActor();
  const form = await request.formData();
  const text = (name: string): string | undefined => {
    const v = form.get(name);
    return typeof v === 'string' ? v : undefined;
  };
  const typed = { name: text('name'), market: text('market'), reason: text('reason'), key: text('key') };
  const stay = (status: number, code: string, words: string, countryWords?: string): Response =>
    request.headers.get(STEP_UP_PROMPT_HEADER)
      ? problem(status, code, [words, countryWords].filter(Boolean).join(' '))
      : new Response(newInstitutionRetryPage(typed, words, countryWords), { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
  const parsed = parseNewInstitution(typed);
  if (!parsed.ok) {
    const above = parsed.problems.filter((p) => p !== 'market').map(newInstitutionProblemWords).join(' ');
    return stay(422, 'VALIDATION_FAILED', above, parsed.problems.includes('market') ? newInstitutionProblemWords('market') : undefined);
  }
  try {
    const made = await (await getAdminData()).createInstitution(parsed.input, parsed.key, by, new Date());
    return to(`/institutions/${encodeURIComponent(made.id)}?done=created`);
  } catch (e) {
    if (!(e instanceof AdminDataError)) throw e;
    if (e instanceof InstitutionOutcomeUnknownError) return stay(503, 'OUTCOME_UNKNOWN', CREATE_UNKNOWN_WORDS);
    if (e.code === 'CONFLICT' && e.field !== 'rate') return to('/institutions/new?error=CONFLICT');
    const { status, words } = createRefusal(e.code, e.field);
    return stay(status, e.code, words);
  }
}
