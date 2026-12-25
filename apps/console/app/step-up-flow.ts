// The browser half of a step-up (T-0610, T-0612): options from the server action, the passkey assertion
// here, the token into the httpOnly cookie there. False when the person cancelled or the ceremony failed; `signedOut` is told when
// the sign-in had ended, so that a button which confirms before it calls can say so (T-2210).
import { stepUpAssert } from '../src/passkey.ts';
import { beginStepUp, finishStepUp } from './step-up.ts';

export async function passkeyStepUp(signedOut?: () => void): Promise<boolean> {
  const begun = await beginStepUp();
  if (!begun.ok) {
    if (begun.code === 'UNAUTHENTICATED') signedOut?.();
    return false;
  }
  let response: unknown;
  try {
    response = await stepUpAssert(begun.value);
  } catch {
    return false;
  }
  return (await finishStepUp(response)).ok;
}
