// A15 Club FX rates (T-1804, REQ-ADM-003, REQ-FX-003): what the rates screen decides, apart from rendering. A rate is a decimal
// string from the form to the wire; comparisons use an integer scaled by one million (bigint), so no rate passes through floating
// point. The proposer of a rate is offered Approve only where one person may (`ui/own-approval.ts`), and reads "Withdraw" where others read "Reject" (T-2178).
import type { AdminActor, FxRateRow } from '../data/types.ts';

export const REASON_MAX = 500;

/** "3.71" → 3_710_000n; undefined unless it matches the contract's pattern (at most six places) and is above zero. */
export function scaledMid(text: string): bigint | undefined {
  const m = /^(\d{1,6})(?:\.(\d{1,6}))?$/.exec(text);
  if (!m) return undefined;
  const scaled = BigInt(m[1]!) * 1_000_000n + BigInt((m[2] ?? '').padEnd(6, '0'));
  return scaled > 0n ? scaled : undefined;
}

export type RateProblem = 'mid' | 'reason' | 'reject_reason';

const PROBLEM_WORDS: Record<RateProblem, string> = {
  mid: 'Enter the rate as shekels for one dollar, above zero, with at most six decimal places, like 3.7125. Nothing was sent.',
  reason: 'Say why, up to 500 characters: the second approver and the audit log read it. Nothing was sent.',
  reject_reason: 'Say why you reject or withdraw it, up to 500 characters. Nothing was sent.',
};
export const rateProblemWords = (p: string): string | undefined => (Object.hasOwn(PROBLEM_WORDS, p) ? PROBLEM_WORDS[p as RateProblem] : undefined);

export const reasonOk = (reason: string): boolean => reason.length > 0 && reason.length <= REASON_MAX;

export function parseProposeForm(f: { mid?: string | undefined; reason?: string | undefined }): { ok: true; input: { mid: string; reason: string } } | { ok: false; problems: RateProblem[] } {
  const mid = (f.mid ?? '').trim();
  const reason = (f.reason ?? '').trim();
  const problems: RateProblem[] = [];
  if (scaledMid(mid) === undefined) problems.push('mid');
  if (!reasonOk(reason)) problems.push('reason');
  return problems.length ? { ok: false, problems } : { ok: true, input: { mid, reason } };
}

/** The proposed and the current mid as scaled integers, or undefined when either cannot be read. */
function pairOf(mid: string, current: string | undefined): { next: bigint; now: bigint } | undefined {
  const next = scaledMid(mid);
  const now = current === undefined ? undefined : scaledMid(current);
  return next === undefined || now === undefined ? undefined : { next, now };
}

/** The difference of `mid` from the rate in force in basis points, rounded half away from zero; undefined with no rate to compare. */
export function midDifferenceBps(mid: string, current: string | undefined): bigint | undefined {
  const p = pairOf(mid, current);
  if (!p) return undefined;
  const diff = p.next - p.now;
  const size = ((diff < 0n ? -diff : diff) * 20_000n + p.now) / (2n * p.now);
  return diff < 0n ? -size : size;
}

export function differenceWords(mid: string, current: string | undefined): string {
  const p = pairOf(mid, current);
  const bps = midDifferenceBps(mid, current);
  if (!p || bps === undefined) return 'no rate in force to compare with';
  if (p.next === p.now) return 'the same as the rate in force';
  const size = bps < 0n ? -bps : bps;
  const amount = size === 0n ? 'less than 1 basis point' : `${size} basis point${size === 1n ? '' : 's'}`;
  return `${amount} ${p.next > p.now ? 'above' : 'below'} the rate in force`;
}

export const isFinance = (actor: AdminActor): boolean => actor.roles.includes('finance');
/** Approve is for a different finance member, on a rate still proposed. */
export const canApprove = (r: FxRateRow, actor: AdminActor, own = false): boolean => r.status === 'proposed' && (own || r.proposedBy !== actor.subject) && isFinance(actor);
export const canReject = (r: FxRateRow, actor: AdminActor): boolean => r.status === 'proposed' && isFinance(actor);
/** What ending a proposal is called: its proposer withdraws it, another finance member rejects it. One operation does both. */
export const rejectWord = (r: FxRateRow, actor: AdminActor): 'Withdraw' | 'Reject' => (r.proposedBy === actor.subject ? 'Withdraw' : 'Reject');

export const DONE_WORDS: Record<string, string> = {
  proposed: 'Proposed. A different finance member approves it before it is used.',
  approved: 'Approved: this rate is now in force.',
  awaiting: 'Your approval is recorded. The rate is not in force yet.',
  rejected: 'Rejected. It will not be used.',
};

/** An API refusal, in words; the route puts the code on the redirect. */
export function errorWords(code: string | undefined): string | undefined {
  switch (code) {
    case undefined:
      return undefined;
    case 'SAME_APPROVER':
      return 'You proposed this rate or already decided it: a different finance member approves it. Nothing was changed.';
    case 'CONFLICT':
      return 'The API refused: this rate is already decided, its approval expired, or it is yours to leave to another finance member. Nothing was changed.';
    case 'FORBIDDEN':
      return 'Only Zuz finance can propose, approve or reject a rate. Nothing was changed.';
    case 'NOT_FOUND':
      return 'That rate proposal was not found. Nothing was changed.';
    case 'INVALID':
      return 'The API refused the rate or the reason as written. Nothing was changed.';
    case 'STEP_UP_REQUIRED':
      return 'Confirm with your passkey, then send it again. Nothing was changed.';
    case 'RATE_LIMITED':
      return 'Too many tries. Wait a little, then send it again. Nothing was changed.';
    case 'OUTCOME_UNKNOWN':
      return 'There was no clear answer, so it may or may not have been recorded. Check the list of rates before sending it again.';
    default:
      return 'The API is unavailable right now. Nothing was changed.';
  }
}
