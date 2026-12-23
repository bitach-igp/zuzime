// /fx/* (T-0509, REQ-FX-001/002): a quote needs only the key; converting at it needs the fresh step-up
// too (REQ-AUTH-006) and respects the recovery hold (no FX for 24 h after a recovery sign-in). Closing a
// conversion key (T-1965) moves nothing, so it needs only the bearer: no step-up, hold or flag. Listing the
// caller's conversions (T-1966) reads only: the bearer, flag on or off.
import type { CeremonyRateLimiter } from '../auth/rate-limit.ts';
import { assertNotRestricted } from '../auth/recovery.ts';
import { requireStepUp, type StepUpService } from '../auth/step-up.ts';
import { created, ok, requireIdempotencyKey, requirePrincipal, route, type Handler } from '../http.ts';
import type { FxService } from './service.ts';

/** New closed-key markers one member may write in a minute. */
const CLOSES_PER_MINUTE = 10;
const CLOSE_RATE_CONTEXT = 'ops.fx_conversion.close_rate';

export function fxHandlers(fx: FxService, stepUp: StepUpService, closeRate: Pick<CeremonyRateLimiter, 'checkKey'>): Record<string, Handler> {
  return {
    createFxQuote: route(async (req) => {
      const p = requirePrincipal(req);
      const key = requireIdempotencyKey(req);
      return created(await fx.quote(p.partyId, req.body, key, req.now));
    }),
    convert: route(async (req) => {
      const p = requirePrincipal(req);
      await requireStepUp(stepUp, req);
      assertNotRestricted(p, 'fx_convert', req.now);
      const key = requireIdempotencyKey(req);
      return created(await fx.convert(p.partyId, req.body, key, req.now));
    }),
    listFxConversions: route(async (req) => ok(await fx.list(requirePrincipal(req).partyId))),
    closeFxConversionKey: route(async (req) => {
      const p = requirePrincipal(req);
      const key = requireIdempotencyKey(req);
      if (await fx.wouldMarkClosed(p.partyId, key)) await closeRate.checkKey(p.partyId, CLOSE_RATE_CONTEXT, req.now, 'Too many requests; try again in a minute', undefined, CLOSES_PER_MINUTE);
      return ok(await fx.closeKey(p.partyId, key, req.now));
    }),
  };
}
