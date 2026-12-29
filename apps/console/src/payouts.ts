// I09 Payouts (T-0612, REQ-PO-001/002, REQ-INS-004): the institution withdraws from its account to its own
// verified bank account (T-0625, REQ-INS-012), so the form asks only for an amount and a reference; the API
// fills the payee. A new account over ₪2,000 cools off for 24 hours and says until when; over ₪5,000 a second
// finance member approves; the requester is never offered Approve; a reject needs a reason; a payout the
// bank returned shows as reversed, with the money back in the account. A press with no clear answer is said as
// not confirmed (T-2222): a withdrawal keeps its key (src/keyed.ts), a decision is looked up in the list.
import { parseMajor, type Currency } from '@zuz/domain';
import type { Schemas } from '@zuz/sdk';
import type { Result } from './api.ts';
import type { CopyKey } from './i18n.ts';
import { press, UNCONFIRMED, type Kept } from './keyed.ts';
import { withStepUp } from './step-up.ts';

export type InstitutionPayout = Schemas['InstitutionPayout'];
export type PayoutRequest = Schemas['InstitutionPayoutRequest'];
export type OwnAccount = Schemas['InstitutionPayoutAccount'];
export type Role = Schemas['MyInstitution']['role'];

export interface Draft {
  /** Shekels as typed: "1,250.50". */
  amountText: string;
  reference: string;
}

export type DraftProblem = 'amount' | 'reference' | 'over_balance';

const REFERENCE_MAX = 64;

/** "1,250.50" → 125050 minor units; undefined when it is not one amount of that currency above zero. */
export function parseShekels(text: string, currency: Currency = 'ILS'): bigint | undefined {
  return parseMajor(text, currency) || undefined;
}

/** Everything the console can know before the call: an amount the account holds, a reference. */
export function checkDraft(d: Draft, available: bigint): { ok: true; body: PayoutRequest } | { ok: false; problems: DraftProblem[] } {
  const problems: DraftProblem[] = [];
  const minor = parseShekels(d.amountText);
  if (minor === undefined) problems.push('amount');
  else if (minor > available) problems.push('over_balance');
  const reference = d.reference.trim();
  if (!reference || reference.length > REFERENCE_MAX) problems.push('reference');
  if (problems.length || minor === undefined) return { ok: false, problems };
  return { ok: true, body: { amount: { minor: minor.toString(), currency: 'ILS' }, reference } };
}

/** Where a withdrawal goes, or why none can: no verified account yet, or a change waiting for Zuz compliance. */
export type Destination = { kind: 'own'; holderName: string; last4: string } | { kind: 'none' } | { kind: 'pending' };
export const destination = (a: OwnAccount): Destination =>
  a.changePending ? { kind: 'pending' } : a.account ? { kind: 'own', holderName: a.account.holderName, last4: a.account.ibanMasked.slice(-4) } : { kind: 'none' };

/** Approve and reject are for a different finance member, on a payout waiting for one. */
export const canDecide = (p: InstitutionPayout, role: Role): boolean => p.state === 'awaiting_second_approval' && !p.requestedByMe && role === 'finance';

export type Outcome = { kind: 'done'; payout: InstitutionPayout } | { kind: 'invalid'; problems: DraftProblem[] } | { kind: 'cancelled' } | { kind: 'unknown' } | { kind: 'error'; code: string };

export interface PayoutDeps {
  create(body: PayoutRequest, idempotencyKey: string): Promise<Result<InstitutionPayout>>;
  approve(id: string, idempotencyKey: string): Promise<Result<InstitutionPayout>>;
  reject(id: string, reason: string, idempotencyKey: string): Promise<Result<InstitutionPayout>>;
  stepUp(): Promise<boolean>;
  newKey(): string;
}

const refused = (code: string): Outcome => (code === 'STEP_UP_CANCELLED' ? { kind: 'cancelled' } : { kind: 'error', code });

/** A passkey call that fails moves nothing, as a cancelled one. */
const stepped = (d: PayoutDeps) => (): Promise<boolean> => d.stepUp().catch(() => false);

/**
 * Checks the draft, then creates the payout, with one step-up when asked. `kept` is the form's own, for as long as it is on the page: the key
 * stays with these contents until they have a clear answer.
 */
export async function submitPayout(d: PayoutDeps, draft: Draft, available: bigint, kept: Kept): Promise<Outcome> {
  let checked = checkDraft(draft, available);
  if (!checked.ok) {
    // A press that was not confirmed may itself have taken the money: the same contents still go, and the API answers them by their key.
    const whole = checkDraft(draft, parseShekels(draft.amountText) ?? 0n);
    if (!whole.ok || !kept.get(JSON.stringify(whole.body))?.unclear) return { kind: 'invalid', problems: checked.problems };
    checked = whole;
  }
  const { body } = checked;
  const r = await press(kept, JSON.stringify(body), d.newKey, (key) => withStepUp(() => d.create(body, key), stepped(d)));
  return r.kind === 'done' ? { kind: 'done', payout: r.value } : r.kind === 'unknown' ? r : refused(r.code);
}

/** An approval or a rejection. With no clear answer it is not confirmed, and the list says where the payout stands. */
async function decide(d: PayoutDeps, call: (key: string) => Promise<Result<InstitutionPayout>>): Promise<Outcome> {
  const key = d.newKey();
  const r = await withStepUp(() => call(key), stepped(d)).catch((): Result<InstitutionPayout> => ({ ok: false, code: UNCONFIRMED }));
  return r.ok ? { kind: 'done', payout: r.value } : r.code === UNCONFIRMED ? { kind: 'unknown' } : refused(r.code);
}

export async function approvePayout(d: PayoutDeps, id: string): Promise<Outcome> {
  return decide(d, (key) => d.approve(id, key));
}

/** A reject says why, or it is not sent. */
export async function rejectPayout(d: PayoutDeps, id: string, reason: string): Promise<Outcome> {
  const why = reason.trim();
  if (!why) return { kind: 'invalid', problems: ['reference'] };
  return decide(d, (key) => d.reject(id, why, key));
}

/** The sentence for a press the API did not answer with a payout. */
export function noteKey(o: Extract<Outcome, { kind: 'cancelled' | 'unknown' | 'error' }>, of: 'withdrawal' | 'decision'): CopyKey {
  if (o.kind === 'cancelled') return 'payouts.cancelled';
  if (o.kind === 'unknown') return of === 'withdrawal' ? 'payouts.unknown' : 'payouts.decide.unknown';
  if (o.code === 'UNAUTHENTICATED') return 'error.signedOut';
  if (o.code === 'INSUFFICIENT_FUNDS') return 'payouts.insufficient';
  return o.code === 'FORBIDDEN' || o.code === 'NOT_FOUND' ? 'error.forbidden' : 'error.generic';
}
