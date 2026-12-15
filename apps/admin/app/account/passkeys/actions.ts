'use server';
// The add-a-passkey server actions (T-1501, REQ-AUTH-009): the browser's create ceremony runs in the client component, and these relay its two
// halves to the API, so the step-up token (an httpOnly cookie) and the staff token never reach page script. A step-up the API asks for is answered
// as `reason: 'step_up'`: the client runs the passkey step-up once and sends the same call again.
import { PasskeyError } from '../../../src/account/passkeys-api.ts';
import { ADD_EXISTS_COPY, ADD_FAILED_COPY } from '../../../src/account/passkeys-view.ts';
import { currentPasskeysApi } from '../../../src/account/passkeys-server.ts';
import { StepUpRequiredError } from '../../../src/data/http.ts';
import { currentActor } from '../../../src/ui/actor.ts';

export type AddFailed = { ok: false; reason: 'step_up' | 'failed'; message: string };

const failed = (e: unknown): AddFailed => {
  if (e instanceof StepUpRequiredError) return { ok: false, reason: 'step_up', message: 'Confirm with your passkey to continue' };
  return { ok: false, reason: 'failed', message: e instanceof PasskeyError && e.kind === 'conflict' ? ADD_EXISTS_COPY : ADD_FAILED_COPY };
};

export async function beginAddPasskey(): Promise<{ ok: true; options: unknown } | AddFailed> {
  await currentActor();
  try {
    return { ok: true, ...(await (await currentPasskeysApi()).begin()) };
  } catch (e) {
    return failed(e);
  }
}

export async function finishAddPasskey(nickname: string | undefined, response: unknown): Promise<{ ok: true } | AddFailed> {
  await currentActor();
  try {
    await (await currentPasskeysApi()).finish({ response, nickname });
    return { ok: true };
  } catch (e) {
    return failed(e);
  }
}
