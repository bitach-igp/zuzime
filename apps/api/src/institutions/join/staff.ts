// Staff add one beneficiary, list the requests, renew a link and refuse (REQ-INS-031). Off until T-2075, whatever the flag says.
import { requirePrincipal, route, type Handler } from '../../http.ts';
import { joinOff, type JoinDeps } from './deps.ts';

export function staffJoinHandlers(_d: JoinDeps): Record<string, Handler> {
  const off = route(async (req) => {
    requirePrincipal(req);
    throw joinOff();
  });
  return { createJoinRequest: off, listJoinRequests: off, renewJoinLink: off, refuseJoinRequest: off };
}
