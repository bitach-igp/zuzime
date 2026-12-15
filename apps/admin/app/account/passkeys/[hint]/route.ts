// Remove one of my own passkeys (T-1501, REQ-AUTH-009): a guarded write, so it goes through `withStepUpRoute` (the prompt runs the passkey
// step-up and sends the same form again). The API refuses the last passkey (409) and another account's (404); the page puts either in words.
import { PasskeyError } from '../../../../src/account/passkeys-api.ts';
import { currentPasskeysApi } from '../../../../src/account/passkeys-server.ts';
import { currentActor } from '../../../../src/ui/actor.ts';
import { withStepUpRoute } from '../../../../src/ui/step-up-route.ts';

const BACK = '/account/passkeys';
const KIND_CODE: Record<PasskeyError['kind'], string> = { conflict: 'CONFLICT', ambiguous: 'AMBIGUOUS', not_found: 'NOT_FOUND', invalid: 'INVALID', unavailable: 'UNAVAILABLE', failed: 'FAILED' };

async function post(_request: Request, ctx: { params: Promise<{ hint: string }> }): Promise<Response> {
  await currentActor();
  const { hint } = await ctx.params;
  const to = (query: string) => new Response(null, { status: 303, headers: { location: `${BACK}?${query}` } });
  try {
    await (await currentPasskeysApi()).remove(hint);
  } catch (e) {
    if (e instanceof PasskeyError) return to(`error=${KIND_CODE[e.kind]}`);
    throw e;
  }
  return to('done=removed');
}

// A step-up the API asks for is answered by the page's prompt, never reported as a conflict (T-1495).
export const POST = withStepUpRoute(() => BACK, post);
