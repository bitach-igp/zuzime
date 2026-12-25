// /loads (T-0501, REQ-WAL-002), /accounts/{id}/auto-reload (T-0503, REQ-WAL-004) and /me/closure (T-0504,
// REQ-WAL-005). The flag answers first (FEATURE_OFF, never 500), then the fresh
// step-up (REQ-AUTH-006), then the Idempotency-Key that names the LoadWorkflow. A load stays open
// during a recovery hold: money coming in is never restricted (REQ-AUTH-008).
import { assertNotRestricted } from '../auth/recovery.ts';
import { requireStepUp, type StepUpService } from '../auth/step-up.ts';
import type { FeatureFlags } from '../billing/capabilities.ts';
import { clientIp } from '../client-ip.ts';
import { created, ok, requireIdempotencyKey, requirePrincipal, route, type Handler } from '../http.ts';
import type { AutoReloadService } from './auto-reload.ts';
import type { ClosureService } from './closure.ts';
import { requireWalletOn } from './flag.ts';
import type { LoadService } from './loads.ts';

export function walletHandlers(loads: LoadService, stepUp: StepUpService, flags: FeatureFlags, autoReload: AutoReloadService, closure: ClosureService): Record<string, Handler> {
  return {
    createLoad: route(async (req) => {
      const p = requirePrincipal(req);
      await requireWalletOn(flags);
      await requireStepUp(stepUp, req);
      const key = requireIdempotencyKey(req);
      const payerIp = clientIp(req);
      return created(await loads.request(p.partyId, req.body, key, req.now, payerIp ? { payerIp } : {}));
    }),
    // T-2158: the maker's read of their own load. No flag, step-up or key: it starts nothing.
    getLoad: route(async (req) => ok(await loads.read(requirePrincipal(req).partyId, req.params['id'] ?? '', req.now))),
    getAutoReload: route(async (req) => {
      const p = requirePrincipal(req);
      return ok(await autoReload.get(p.partyId, req.params['id'] ?? '', req.now));
    }),
    setAutoReload: route(async (req) => {
      const p = requirePrincipal(req);
      await requireWalletOn(flags);
      await requireStepUp(stepUp, req);
      requireIdempotencyKey(req);
      return ok(await autoReload.set(p.partyId, req.params['id'] ?? '', req.body, req.now));
    }),
    // Closing needs no wallet flag, since a purse may hold money from before a flag was turned off. It sends the balance back,
    // so it waits for the end of a recovery hold; GET /me/closure still follows a refund that was sent,
    // and closes only when that refund was made since the latest recovery (T-2014): else the member closes once more.
    getClosure: route(async (req) => ok(await closure.status(requirePrincipal(req).partyId, req.now))),
    closeAccount: route(async (req) => {
      const p = requirePrincipal(req);
      await requireStepUp(stepUp, req);
      assertNotRestricted(p, 'payout', req.now);
      requireIdempotencyKey(req);
      return ok(await closure.close(p.partyId, req.now));
    }),
  };
}
