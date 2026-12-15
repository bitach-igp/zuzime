// Step-up for the console's route handlers (T-1495, REQ-AUTH-006): a handler that calls a guarded admin operation runs inside
// `withStepUpRoute`. When the API answers STEP_UP_REQUIRED (no step-up cookie, or an expired one), the wrapper answers the page instead
// of the handler's usual `error=CONFLICT`: a fetch from the prompt (header below) gets 401 problem+json so it can run the passkey ceremony and
// send the SAME form again; a plain form post is redirected back with `error=STEP_UP_REQUIRED`. Every other error passes through unchanged.
import { StepUpRequiredError } from '../data/http.ts';
import { problem } from './actor.ts';
import { STEP_UP_ERROR, STEP_UP_PROMPT_HEADER } from './step-up-copy.ts';


type RouteHandler<C> = (request: Request, ctx: C) => Promise<Response>;

/** `back` is the page the handler redirects to (without a query); it is where a plain form post lands with `error=STEP_UP_REQUIRED`. */
export function withStepUpRoute<C>(back: (ctx: C) => Promise<string> | string, handler: RouteHandler<C>): RouteHandler<C> {
  return async (request, ctx) => {
    try {
      return await handler(request, ctx);
    } catch (e) {
      if (!(e instanceof StepUpRequiredError)) throw e;
      if (request.headers.get(STEP_UP_PROMPT_HEADER)) return problem(401, STEP_UP_ERROR, 'Confirm with your passkey to continue');
      return new Response(null, { status: 303, headers: { location: `${await back(ctx)}?error=${STEP_UP_ERROR}` } });
    }
  };
}
