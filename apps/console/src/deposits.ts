// Deposits for a US institution (T-0630, REQ-INS-009): finance pull dollars from the institution's bank by ACH
// (T-0617). The bank holds a pull for a few business days: the screen shows what is on hold and until when,
// apart from what the institution can spend, and says plainly when the bank returned a pull. A retry of the same
// amount keeps its Idempotency-Key until it has a clear answer (src/keyed.ts, T-2222), so a pull whose answer was
// lost is never made twice; a new amount is a new pull. IL institutions fund by recorded transfer (T-0614) and have
// no Deposits screen.
import { parseMajor } from '@zuz/domain';
import type { Schemas } from '@zuz/sdk';
import type { Result } from './api.ts';
import type { CopyKey } from './i18n.ts';
import { press, type Kept } from './keyed.ts';
import type { Landing } from './session.ts';
import { withStepUp } from './step-up.ts';

export type AchPull = Schemas['InstitutionAchPull'];
export type AchPullRequest = Schemas['InstitutionAchPullRequest'];

/** Only a US institution's finance staff pull by ACH. */
export const showsDeposits = (l: Landing): boolean => l.kind === 'dashboard' && l.institution.market === 'US' && l.role === 'finance';

/** "10,000.50" → 1000050 cents; undefined when it is not one dollar amount above zero. */
export function parseDollars(text: string): bigint | undefined {
  return parseMajor(text, 'USD') || undefined;
}

/** Where a pull stands, as a line of copy. */
export function stateLine(p: AchPull): { key: CopyKey; vars?: Record<string, string> } {
  switch (p.state) {
    case 'on_hold':
      return { key: 'deposits.state.on_hold', vars: { date: p.holdUntil ?? '' } };
    case 'settled':
      return { key: 'deposits.state.settled' };
    case 'failed':
      return { key: 'deposits.state.failed', vars: { code: p.failureCode ?? '' } };
    default:
      return { key: 'deposits.state.processing' };
  }
}

export type Outcome = { kind: 'done'; pull: AchPull } | { kind: 'invalid' } | { kind: 'cancelled' } | { kind: 'unknown' } | { kind: 'error'; code: string };

export interface PullDeps {
  create(body: AchPullRequest, idempotencyKey: string): Promise<Result<AchPull>>;
  stepUp(): Promise<boolean>;
  newKey(): string;
}

/**
 * Checks the amount, then pulls, with one step-up when asked. `kept` is the form's own, for as long as it is on the page: the key stays with
 * the amount until it has a clear answer, so pressing again is the same pull, not a second one. A passkey call that fails moves nothing.
 */
export async function submitPull(d: PullDeps, amountText: string, kept: Kept): Promise<Outcome> {
  const minor = parseDollars(amountText);
  if (minor === undefined) return { kind: 'invalid' };
  const body: AchPullRequest = { amount: { minor: minor.toString(), currency: 'USD' } };
  const r = await press(kept, JSON.stringify(body), d.newKey, (key) => withStepUp(() => d.create(body, key), () => d.stepUp().catch(() => false)));
  if (r.kind === 'done') return { kind: 'done', pull: r.value };
  if (r.kind === 'unknown') return r;
  return r.code === 'STEP_UP_CANCELLED' ? { kind: 'cancelled' } : { kind: 'error', code: r.code };
}

/** A refusal as a plain sentence. */
export const errorKey = (code: string): CopyKey => (code === 'UNAUTHENTICATED' ? 'error.signedOut' : code === 'FEATURE_OFF' ? 'deposits.off' : code === 'FORBIDDEN' || code === 'NOT_FOUND' ? 'error.forbidden' : 'error.generic');

/** The sentence for a press the API did not answer with a pull. */
export function noteKey(o: Extract<Outcome, { kind: 'cancelled' | 'unknown' | 'error' }>): CopyKey {
  return o.kind === 'cancelled' ? 'deposits.cancelled' : o.kind === 'unknown' ? 'deposits.unknown' : errorKey(o.code);
}
