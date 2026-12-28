// The join link opens and a phone is confirmed; public (REQ-INS-031). Off until T-2076, whatever the flag says.
import { route, type Handler } from '../../http.ts';
import { joinOff, type JoinDeps } from './deps.ts';

export function publicCodeJoinHandlers(_d: JoinDeps): Record<string, Handler> {
  const off = route(async () => {
    throw joinOff();
  });
  return { openJoinLink: off, startJoinCode: off, verifyJoinCode: off };
}
