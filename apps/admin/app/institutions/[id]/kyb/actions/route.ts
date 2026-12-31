// The KYB page's actions (T-0926): add a person (T-1796), record the bank's identity check of a control person (T-2346), record a check or run the
// provider checks (T-1797), dispose of a hit, decide, or give a high-risk approval its second approval.
// Compliance only; the API holds every rule, and a refusal comes back on the redirect as a code the page puts
// in words. The decide form is checked here first, and its key makes a double submit decide once. A write with
// that key and no clear answer is answered in place, so the key stays (T-2203). It lives under /actions because
// Next.js serves a page or a route handler at one path, not both.
import { getAdminData } from '../../../../../src/data/index.ts';
import { AdminDataError, KybChecksOffError, KybOutcomeUnknownError } from '../../../../../src/data/types.ts';
import { kybErrorWords, kybRetryPage, parseBankCheckForm, parseCheckForm, parseDecisionForm, parsePersonForm, parseRunForm } from '../../../../../src/institutions/kyb.ts';
import { currentActor, problem } from '../../../../../src/ui/actor.ts';
import { field } from '../../../../../src/ui/handler.ts';
import { STEP_UP_PROMPT_HEADER } from '../../../../../src/ui/step-up-copy.ts';
import { withStepUpRoute } from '../../../../../src/ui/step-up-route.ts';

/** The code the page puts in words: some refusals read differently on each form. */
function errorCode(action: string | undefined, e: AdminDataError): string {
  if (e instanceof KybOutcomeUnknownError) return 'OUTCOME_UNKNOWN';
  if (e.field === 'rate') return 'RATE_LIMITED';
  const own = (codes: Partial<Record<AdminDataError['code'], string>>) => codes[e.code] ?? e.code;
  switch (action) {
    case 'add-person':
      if (e.code === 'INVALID' && e.field === 'partyId') return 'PERSON_ACCOUNT';
      return own({ CONFLICT: 'PERSON_CONFLICT', INVALID: 'PERSON_INVALID' });
    case 'record-bank-check':
      if (e.code === 'INVALID' && e.field === 'personId') return 'BANK_CHECK_PERSON';
      return own({ CONFLICT: 'BANK_CHECK_CONFLICT', INVALID: 'BANK_CHECK_INVALID', NOT_FOUND: 'BANK_CHECK_PERSON' });
    case 'record-check':
      return own({ CONFLICT: 'CHECK_FAILED', INVALID: 'CHECK_INVALID' });
    case 'run-checks':
      return e instanceof KybChecksOffError ? 'RUN_OFF' : own({ CONFLICT: 'RUN_FAILED', INVALID: 'RUN_INVALID', UNAVAILABLE: 'RUN_UNAVAILABLE' });
    default:
      return e.code;
  }
}

async function post(request: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const { id } = await ctx.params;
  const back = `/institutions/${encodeURIComponent(id)}/kyb`;
  const to = (query: string) => new Response(null, { status: 303, headers: { location: `${back}?${query}` } });
  const by = await currentActor();
  const form = await request.formData();
  const now = new Date();
  const data = await getAdminData();
  const action = field(form, 'action');
  try {
    switch (action) {
      // The typed name and account id stay in the body: a redirect carries codes only.
      case 'add-person': {
        const parsed = parsePersonForm({ fullName: field(form, 'fullName'), roles: form.getAll('roles').map(String), partyId: field(form, 'partyId') });
        if (!parsed.ok) return to(`person=${parsed.problems.join(',')}`);
        await data.addKybPerson(id, parsed.input, field(form, 'key') ?? '', by, now);
        return to('done=person_added');
      }
      // The bank's reference and the note stay in the body as well.
      case 'record-bank-check': {
        const parsed = parseBankCheckForm({ personId: field(form, 'personId'), reference: field(form, 'reference'), note: field(form, 'note') });
        if (!parsed.ok) return to(`bank=${parsed.problems.join(',')}`);
        await data.recordKybIdentityCheck(id, parsed.input, field(form, 'key') ?? '', by, now);
        return to('done=bank_check_recorded');
      }
      // The registry number, names and evidence references stay in the body too.
      case 'record-check': {
        let k;
        try {
          k = await data.getKyb(id, by);
        } catch (e) {
          if (!(e instanceof AdminDataError)) throw e;
          return to(`error=${e.field === 'rate' ? 'RATE_LIMITED' : 'CHECK_NOT_SENT'}`);
        }
        if (!k) return to('error=NOT_FOUND');
        const [kind, about] = (field(form, 'check') ?? '').split(':');
        const parsed = parseCheckForm({ kind, about, result: field(form, 'result'), evidenceRef: field(form, 'evidenceRef'), reason: field(form, 'reason') }, k);
        if (!parsed.ok) return to(`check=${parsed.problems.join(',')}`);
        await data.recordKybCheck(id, parsed.input, by, now);
        return to('done=check_recorded');
      }
      case 'run-checks': {
        const parsed = parseRunForm({ identifier: field(form, 'identifier'), legalName: field(form, 'legalName') });
        if (!parsed.ok) return to(`run=${parsed.problems.join(',')}`);
        await data.runKybChecks(id, parsed.input, by, now);
        return to('done=checks_run');
      }
      case 'dispose': {
        const outcome = field(form, 'outcome');
        const note = field(form, 'note') ?? '';
        if ((outcome !== 'false_positive' && outcome !== 'true_match') || !note.trim()) return to('error=INVALID');
        await data.disposeKybCheck(field(form, 'checkId') ?? '', outcome, note.trim().slice(0, 1000), by, now);
        return to('done=disposed');
      }
      case 'decide': {
        const parsed = parseDecisionForm({ status: field(form, 'status'), risk: field(form, 'risk'), reasons: field(form, 'reasons'), key: field(form, 'key') });
        if (!parsed.ok) return to(`problem=${parsed.problems.join(',')}`);
        return to(`done=${await data.decideKyb(id, parsed.input, by, now)}`);
      }
      case 'approve':
        await data.approveKybDecision(field(form, 'approvalId') ?? '', by, now);
        return to('done=approved');
      default:
        return to('error=NOT_FOUND');
    }
  } catch (e) {
    if (!(e instanceof AdminDataError)) throw e;
    const code = errorCode(action, e);
    // A write with an attempt key is answered in place, so the next press sends the same key (T-2203).
    if (code !== 'OUTCOME_UNKNOWN' || !field(form, 'key')) return to(`error=${code}`);
    const words = kybErrorWords(code)!;
    if (request.headers.get(STEP_UP_PROMPT_HEADER)) return problem(503, code, words);
    const entries = [...form].map(([name, value]) => [name, String(value)] as const);
    return new Response(kybRetryPage(`${back}/actions`, back, entries, words), { status: 503, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
  }
}

// A step-up the API asks for is answered by the page's prompt, never reported as a conflict (T-1495).
export const POST = withStepUpRoute(async (ctx) => `/institutions/${encodeURIComponent((await ctx.params).id)}/kyb`, post);
