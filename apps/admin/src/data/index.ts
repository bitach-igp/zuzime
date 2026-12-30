// Which AdminData binding this process uses (ADR-013): `api` everywhere, `memory` only in local
// and preview. Chosen once from config; missing config crashes on boot like everything else.
import { cookies } from 'next/headers';
import { STEP_UP_COOKIE_BASE } from '../auth/sign-in.ts';
import { cookieName } from '../auth/staff-session.ts';
import { getConfig } from '../config.ts';
import { checklistEnforced } from '../providers/release-gates.ts';
import { currentActor } from '../ui/actor.ts';
import { ownApprovalAllowed } from '../ui/own-approval.ts';
import { staffSigner } from '../auth/staff-token.ts';
import { httpAdminData, panelClock } from './http.ts';
import { memoryAdminData } from './memory.ts';
import type { AdminData } from './types.ts';

/** The one place this file names the step-up cookie: `__Host-` prefixed outside a local console (T-1510). */
export const stepUpCookieName = (environment: string): string => cookieName(STEP_UP_COOKIE_BASE, environment);

let singleton: Promise<AdminData> | undefined;

export function getAdminData(): Promise<AdminData> {
  singleton ??= build();
  return singleton;
}

async function build(): Promise<AdminData> {
  const cfg = getConfig();
  if (cfg.ADMIN_DATA === 'memory') return memoryAdminData({ checklistEnforced: checklistEnforced(cfg.ADMIN_ENVIRONMENT), ownApproval: ownApprovalAllowed(cfg.ADMIN_ENVIRONMENT, cfg.ADMIN_DATA) });
  const signer = await staffSigner(cfg.ADMIN_API_SIGNING_KEY, cfg.ADMIN_API_SIGNING_KID);
  return httpAdminData({ apis: { IL: cfg.ADMIN_API_URL_IL, ...(cfg.ADMIN_API_URL_US ? { US: cfg.ADMIN_API_URL_US } : {}) }, signer, actor: currentActor, stepUpToken: async () => (await cookies()).get(stepUpCookieName(cfg.ADMIN_ENVIRONMENT))?.value, ...(cfg.ADMIN_CLOCK_URL ? { clock: panelClock(cfg.ADMIN_CLOCK_URL) } : {}) });
}
