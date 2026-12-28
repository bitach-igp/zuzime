// Staff approve a submitted request (REQ-INS-031). Off until T-2078, whatever the flag says.
import { requirePrincipal, route, type Handler } from '../../http.ts';
import { joinOff, type JoinDeps } from './deps.ts';

export function approveJoinHandlers(_d: JoinDeps): Record<string, Handler> {
  const off = route(async (req) => {
    requirePrincipal(req);
    throw joinOff();
  });
  return { approveJoinRequest: off };
}
