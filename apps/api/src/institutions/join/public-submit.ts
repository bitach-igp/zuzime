// The person submits their details once; public (REQ-INS-031). Off until T-2077, whatever the flag says.
import { route, type Handler } from '../../http.ts';
import { joinOff, type JoinDeps } from './deps.ts';

export function publicSubmitJoinHandlers(_d: JoinDeps): Record<string, Handler> {
  const off = route(async () => {
    throw joinOff();
  });
  return { submitJoin: off };
}
