// The ledger corrections' actions (T-1810, REQ-LED-001, REQ-ADM-002): propose from the journal page, approve (or post an approved one
// that is not posted yet) and turn down from the list. The API holds every rule and each takes a step-up. An answer goes back to the list
// with a closed code. Two are answered in place instead: a typed form that can be sent again, so the reason and the attempt key stay, and
// a refusal to post, so that the API's own line is shown and never travels in an address. In place is problem+json for the page's script
// and a small page for a plain post. It lives under /actions because Next.js serves a page or a route handler at one path.
import { isUuidShape } from '@zuz/domain';
import { getAdminData } from '../../../../src/data/index.ts';
import { AdminDataError } from '../../../../src/data/types.ts';
import { correctionErrorWords, correctionRefusal, correctionRetryPage, CORRECTIONS_HREF, isOpen, parseProposal, parseReason, problemWords, type CorrectionProblem, type CorrectionTyped } from '../../../../src/ledger/corrections.ts';
import { currentActor, problem } from '../../../../src/ui/actor.ts';
import { STEP_UP_PROMPT_HEADER } from '../../../../src/ui/step-up-copy.ts';
import { withStepUpRoute } from '../../../../src/ui/step-up-route.ts';

/** A rejection is worth sending again as typed only after these. */
const SEND_AGAIN = ['RATE_LIMITED', 'INVALID', 'LEDGER'];

async function post(request: Request): Promise<Response> {
  const to = (query: string) => new Response(null, { status: 303, headers: { location: `${CORRECTIONS_HREF}?${query}` } });
  const by = await currentActor();
  const body = await request.formData();
  const form = (name: string): string | undefined => {
    const v = body.get(name);
    return typeof v === 'string' ? v : undefined;
  };
  const stay = (typed: CorrectionTyped, r: { status: number; code: string; words: string }): Response =>
    request.headers.get(STEP_UP_PROMPT_HEADER)
      ? problem(r.status, r.code, r.words)
      : new Response(correctionRetryPage(typed, r.words), { status: r.status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
  const invalid = (problems: readonly CorrectionProblem[]) => ({ status: 422, code: 'VALIDATION_FAILED', words: problems.map(problemWords).join(' ') });
  const data = await getAdminData();
  const now = new Date();
  const action = form('action');

  if (action === 'propose') {
    const typed = { action, journalId: form('journalId'), reason: form('reason'), key: form('key') } as const;
    const parsed = parseProposal(typed);
    if (!parsed.ok) return stay(typed, invalid(parsed.problems));
    try {
      // The same form sent again answers its first proposal, whatever has become of it and with the reason it had then.
      const answered = await data.proposeLedgerCorrection(parsed.input, by, now);
      if (!isOpen(answered, now)) return stay(typed, { status: 409, code: 'PROPOSE_SETTLED', words: correctionErrorWords('PROPOSE_SETTLED')! });
      return to(answered.reason === parsed.input.reason ? 'done=proposed' : 'done=proposed_before');
    } catch (e) {
      if (e instanceof AdminDataError) return stay(typed, correctionRefusal('propose', e));
      throw e;
    }
  }

  const id = form('id') ?? '';
  if ((action !== 'approve' && action !== 'reject') || !isUuidShape(id)) return to('error=NOT_FOUND');
  try {
    if (action === 'approve') {
      const answered = await data.approveLedgerCorrection(id, by, now);
      return to(answered.reversal ? 'done=posted' : isOpen(answered, now) ? 'done=approved' : 'error=APPROVE_UNCLEAR');
    }
    const parsed = parseReason(form('reason'));
    if (!parsed.ok) return stay({ action, id, reason: form('reason') }, invalid(parsed.problems));
    const answered = await data.rejectLedgerCorrection(id, parsed.reason, by, now);
    return to(answered.status === 'rejected' ? 'done=rejected' : 'error=REJECT_UNCLEAR');
  } catch (e) {
    if (!(e instanceof AdminDataError)) throw e;
    const r = correctionRefusal(action, e);
    if (action === 'reject' && SEND_AGAIN.includes(r.code)) return stay({ action, id, reason: form('reason') }, r);
    return r.code === 'LEDGER' ? stay({ action: 'approve' }, r) : to(`error=${r.code}`);
  }
}

// A step-up the API asks for is answered by the page's prompt, never reported as a conflict (T-1495).
export const POST = withStepUpRoute(() => CORRECTIONS_HREF, post);
