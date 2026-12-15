'use server';
// The step-up relay (T-1491, REQ-AUTH-006): the API's 5-minute step-up token goes into the httpOnly `zuz_admin_stepup` cookie and is never
// returned. Page script runs the passkey ceremony (`passkeyStepUp`) and never holds the token. Nothing requires it yet (T-1495).
// No staff session or no API makes `stepUpDeps` throw; that is the same failure line as any other, so the caller's step-up is cancelled, not crashed.
import { stepUpDeps } from '../src/auth/relay.ts';
import { beginStepUpWith, finishStepUpWith, type Failed } from '../src/auth/sign-in.ts';

export async function beginStepUp(): Promise<{ ok: true; options: unknown } | Failed> {
  return beginStepUpWith(async () => (await stepUpDeps()).api);
}

export async function finishStepUp(response: unknown): Promise<{ ok: true } | Failed> {
  return finishStepUpWith(stepUpDeps, response);
}
