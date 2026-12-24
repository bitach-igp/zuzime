// T-1754 (REQ-AUTH-003): the refusals of a money action that have a next step, for the screen that pressed. Both come before the
// server does anything, so the screen keeps what was typed and the member presses again; nothing here sends. A consent owed
// (`CONSENT_REQUIRED`) holds the consent gate and goes to the consent screen with the way back; a recovery hold (`RECOVERY_HOLD`)
// is copy with its end. The step-up and every other refusal stay the screen's own.
import { errorIs, problemOf } from './api.ts';
import { CONSENT_HREF, safeReturnTo, type ConsentGate } from './consent.ts';
import { intlLocale, type CopyKey, type Locale } from './i18n.ts';
import { href, type Href, type Router } from './navigation.ts';

export interface HoldProblem {
  key: CopyKey;
  vars?: Record<string, string>;
}

/** The sentence of a recovery hold, with its end where the refusal carries a readable one; undefined for anything else. */
export function holdProblem(e: unknown, locale: Locale): HoldProblem | undefined {
  if (!errorIs(e, { code: 'RECOVERY_HOLD' })) return undefined;
  const raw = problemOf(e)?.['restrictedUntil'];
  const at = typeof raw === 'string' ? Date.parse(raw) : Number.NaN;
  if (Number.isNaN(at)) return { key: 'common.recoveryHold.noTime' };
  return { key: 'common.recoveryHold', vars: { until: new Date(at).toLocaleString(intlLocale(locale), { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) } };
}

export interface Refusals {
  /** `'routed'`: the member is on the way to the consent screen. A problem: show it. Undefined: not one of these. */
  handle(e: unknown, returnTo: Href): 'routed' | HoldProblem | undefined;
}

export function createRefusals({ gate, router, locale }: { gate: ConsentGate | undefined; router: Router; locale: Locale }): Refusals {
  return {
    handle(e, returnTo) {
      if (!gate || !errorIs(e, { code: 'CONSENT_REQUIRED' })) return holdProblem(e, locale);
      // Already held: the way there is taken, and the first way back is the one kept.
      if (!gate.get().pending) {
        const back = safeReturnTo(returnTo);
        gate.set({ pending: true, returnTo: back });
        router.replace(href(CONSENT_HREF, { returnTo: back }));
      }
      return 'routed';
    },
  };
}
