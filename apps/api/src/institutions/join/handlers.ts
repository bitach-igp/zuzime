// The nine operations of the join page (T-2073, REQ-INS-031), one builder per file, so that each later card replaces the body of its own.
import type { Handler } from '../../http.ts';
import { approveJoinHandlers } from './approve.ts';
import type { JoinDeps } from './deps.ts';
import { publicCodeJoinHandlers } from './public-code.ts';
import { publicSubmitJoinHandlers } from './public-submit.ts';
import { staffJoinHandlers } from './staff.ts';

export function joinHandlers(d: JoinDeps): Record<string, Handler> {
  return { ...staffJoinHandlers(d), ...publicCodeJoinHandlers(d), ...publicSubmitJoinHandlers(d), ...approveJoinHandlers(d) };
}
