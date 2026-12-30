// A member's risk level in the console (T-1913, REQ-ADM-007): what the screen decides, apart from rendering. One compliance
// person proposes a change and a different one approves or turns it down; finance and admin read. A refusal travels as a code
// or is answered in place, so what was typed never goes into an address.
import { RiskTierBlockedError, RiskTierOutcomeUnknownError, type AdminActor, type AdminData, type AdminDataError, type RaiseBlock, type RiskTierInput, type RiskTierName, type RiskTierProposalRow } from '../data/types.ts';

export const REASON_MAX = 500;
export const TIERS: readonly RiskTierName[] = ['new', 'standard', 'trusted'];
export const TIER_WORDS: Record<RiskTierName, string> = { new: 'New', standard: 'Standard', trusted: 'Trusted' };

export const canReadRisk = (actor: AdminActor): boolean => ['finance', 'compliance', 'admin'].some((r) => actor.roles.includes(r));
export const canPropose = (actor: AdminActor): boolean => actor.roles.includes('compliance');

export const isOpen = (p: Pick<RiskTierProposalRow, 'status' | 'expiresAt'>, now: Date): boolean => (p.status === 'pending' || p.status === 'awaiting_second_approval') && Date.parse(p.expiresAt) > now.getTime();
/** Staff ids compare without regard to letter case. */
export const isProposer = (p: Pick<RiskTierProposalRow, 'proposedBy'>, actor: AdminActor): boolean => p.proposedBy.toLowerCase() === actor.subject.toLowerCase();
/** Approve alone, on one's own open proposal, where one person may (`ui/own-approval.ts`). */
export const canApproveOwn = (p: RiskTierProposalRow, actor: AdminActor, now: Date, own: boolean): boolean => own && canPropose(actor) && isOpen(p, now) && isProposer(p, actor);
/** Approving and turning down are a compliance person's, on an open proposal, and never its proposer's. */
export const canDecide = (p: RiskTierProposalRow, actor: AdminActor, now: Date): boolean => canPropose(actor) && isOpen(p, now) && !isProposer(p, actor);

/** A closed account's level does not change; while a raise is blocked only lower levels are offered. */
export function offeredTiers(current: RiskTierName, blocked: readonly RaiseBlock[]): RiskTierName[] {
  if (blocked.includes('account_closed')) return [];
  return TIERS.filter((t) => t !== current && (blocked.length === 0 || TIERS.indexOf(t) < TIERS.indexOf(current)));
}

const BLOCK_WORDS: Record<RaiseBlock, string> = {
  account_closed: 'The account is closed.',
  recovery_hold: 'A recovery hold is in force on the account.',
  open_alert: 'A compliance case about the member has not been cleared.',
  kyc_level: 'The approved identity check is not high enough: Standard needs T1 or T2, Trusted needs T2.',
};
export const riskBlockWords = (b: RaiseBlock): string => BLOCK_WORDS[b];

export type RiskProblem = 'tier' | 'reason' | 'reason_long';
const PROBLEM_WORDS: Record<RiskProblem, string> = { tier: 'Choose the level.', reason: 'Say why.', reason_long: `The reason is at most ${REASON_MAX} characters.` };
export const riskProblemWords = (p: RiskProblem): string => PROBLEM_WORDS[p];

const reasonProblems = (reason: string): RiskProblem[] => (!reason ? ['reason'] : reason.length > REASON_MAX ? ['reason_long'] : []);

export function parseProposeForm(f: { tier?: string | undefined; reason?: string | undefined; key?: string | undefined }): { ok: true; input: RiskTierInput } | { ok: false; problems: RiskProblem[] } {
  const tier = TIERS.find((t) => t === f.tier);
  const reason = (f.reason ?? '').trim();
  const problems: RiskProblem[] = [...(tier ? [] : ['tier' as const]), ...reasonProblems(reason)];
  return !tier || problems.length ? { ok: false, problems } : { ok: true, input: { tier, reason, key: f.key ?? '' } };
}
export function parseRejectReason(v: string | undefined): { ok: true; reason: string } | { ok: false; problems: RiskProblem[] } {
  const reason = (v ?? '').trim();
  const problems = reasonProblems(reason);
  return problems.length ? { ok: false, problems } : { ok: true, reason };
}

const DONE_WORDS: Record<string, string> = {
  proposed: 'Proposed. A different compliance person approves it; the level and the limit are unchanged until then.',
  approved: 'Approved. The level shown here is in force, and its limit applies from the approval.',
  rejected: 'Turned down. The level is unchanged.',
};
export const riskDoneWords = (code: string | undefined): string | undefined => (code && Object.hasOwn(DONE_WORDS, code) ? DONE_WORDS[code] : undefined);

const ERROR_WORDS: Record<string, string> = {
  INVALID: 'Nothing changed: the request was refused as invalid. The member may already be at that level, or the reason holds characters that are not plain text. Reload the page to see the level.',
  RATE_LIMITED: 'Too many requests. Wait a minute, then reload the page before trying again.',
  FEATURE_OFF: 'Nothing changed: risk level changes are off.',
  BLOCKED: 'Nothing changed: the level cannot be changed this way now.',
  PROPOSE_CONFLICT: 'Nothing was proposed now: a change for this member is already waiting, or this form already proposed a different one. Reload the page to see it.',
  PROPOSE_SETTLED: 'That proposal was already decided or has expired, so nothing new is waiting. Reload the page to see the level.',
  PROPOSE_UNKNOWN: 'No answer came back, so we do not know whether the change was proposed. Sending this same form again will not make a second proposal.',
  APPROVE_CONFLICT: 'The approval was refused and nothing changed: the proposal is already decided or past its time, the level moved since it was proposed, or its proposer no longer works in compliance. If it still shows as waiting, turn it down and propose again.',
  APPROVE_UNKNOWN: 'No answer came back, so we do not know whether the change was approved. Look at the level below before doing anything else.',
  APPROVE_NOT_SENT: 'The proposal could not be read, so the approval was not sent. Look at the level below before trying again.',
  REJECT_CONFLICT: 'Nothing changed: the proposal is already decided or past its time. Reload the page to see the level.',
  REJECT_UNKNOWN: 'No answer came back, so we do not know whether the proposal was turned down. Reload the page to see whether it still waits.',
  REJECT_NOT_SENT: 'The proposal could not be read, so nothing was sent. Try again.',
  NOT_OPEN: 'That proposal is no longer waiting, so nothing was sent. Reload the page to see the level.',
  NOT_APPLIED: 'The answer does not say the change was made. Look at the level below before doing anything else.',
  REJECT_NOT_APPLIED: 'The answer does not say the proposal was turned down. Reload the risk level page to see whether it still waits before doing anything else.',
  SAME_APPROVER: 'You proposed this change, so a different compliance person has to decide it.',
  FORBIDDEN: 'Only Zuz compliance proposes and decides risk level changes, and never about their own account.',
  NOT_FOUND: 'That member or proposal was not found.',
  STEP_UP_REQUIRED: 'Confirm with your passkey, then submit the form again.',
};
export function riskErrorWords(code: string | undefined): string | undefined {
  if (code === undefined) return undefined;
  return Object.hasOwn(ERROR_WORDS, code) ? ERROR_WORDS[code] : 'Something went wrong. Reload the page to see the level before trying again.';
}

export type RiskAction = 'propose' | 'approve' | 'reject';
/** A failed write as the status, the closed code and the words that answer it. */
export function riskRefusal(action: RiskAction, e: AdminDataError): { status: number; code: string; words: string } {
  const is = (status: number, code: string, extra = '') => ({ status, code, words: `${riskErrorWords(code)!}${extra}` });
  const verb = action.toUpperCase();
  if (e instanceof RiskTierOutcomeUnknownError) return is(503, `${verb}_UNKNOWN`);
  if (e instanceof RiskTierBlockedError) {
    const stays = action === 'approve' ? ' The proposal stays waiting until it is turned down or its time ends: turn it down and propose again once this is cleared.' : '';
    return is(409, 'BLOCKED', `${e.blockedBy.length ? ` What stops it: ${e.blockedBy.map(riskBlockWords).join(' ')}` : ''}${stays}`);
  }
  if (e.code === 'CONFLICT') {
    if (e.field === 'rate') return is(429, 'RATE_LIMITED');
    return e.field === 'off' ? is(404, 'FEATURE_OFF') : is(409, `${verb}_CONFLICT`);
  }
  const status = { NOT_FOUND: 404, FORBIDDEN: 403, SAME_APPROVER: 422, INVALID: 422, GATES_INCOMPLETE: 422, UNAVAILABLE: 503 }[e.code];
  return is(status, e.code);
}

/** The open proposal of this member with this id, read just before a decision is sent; `off` while the changes are off. */
export async function openProposal(data: AdminData, partyId: string, requestId: string, by: AdminActor, now: Date): Promise<RiskTierProposalRow | 'off' | undefined> {
  const view = await data.getRiskTier(partyId, by);
  if (!view) return 'off';
  const { open } = view;
  return open && open.id === requestId && isOpen(open, now) ? open : undefined;
}

const HTML_ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = (text: string | undefined): string => (text ?? '').replace(/[&<>"']/g, (c) => HTML_ENTITIES[c]!);

export type RiskTyped =
  | { action: 'propose'; tier?: string | undefined; reason?: string | undefined; key?: string | undefined }
  | { action: 'reject'; requestId?: string | undefined; reason?: string | undefined }
  | { action: 'approve' };

/** The answer to a plain post that did not go through: the words, and for a typed form the same entries, in the body only. */
export function riskRetryPage(back: string, typed: RiskTyped, words: string): string {
  const reason = (v: string | undefined) => `<p><label>Reason<br><input name="reason" dir="auto" maxlength="${REASON_MAX}" required value="${escapeHtml(v)}"></label></p>`;
  let fields = '';
  if (typed.action === 'propose') {
    const options = TIERS.map((t) => `<option value="${t}"${typed.tier === t ? ' selected' : ''}>${TIER_WORDS[t]}</option>`).join('');
    fields = `<input type="hidden" name="key" value="${escapeHtml(typed.key)}"><p><label>Level<br><select name="tier">${options}</select></label></p>${reason(typed.reason)}<p><button type="submit">Propose change</button></p>`;
  } else if (typed.action === 'reject') {
    fields = `<input type="hidden" name="requestId" value="${escapeHtml(typed.requestId)}">${reason(typed.reason)}<p><button type="submit">Turn down</button></p>`;
  }
  const form = fields ? `<form method="post" action="${escapeHtml(back)}/actions"><input type="hidden" name="action" value="${typed.action}">${fields}</form>` : '';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>Risk level</title></head><body><main><h1>Risk level</h1><p role="alert">${escapeHtml(words)}</p>${form}<p><a href="${escapeHtml(back)}">Back to the risk level</a></p></main></body></html>`;
}
