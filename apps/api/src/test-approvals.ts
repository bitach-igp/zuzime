// T-2124: for a suite whose approvers are made-up people with no role rows.
import type { App } from './app.ts';

/**
 * Makes this app's approval service count every approval as given, as a service built with no role reader does. Only for a suite that is
 * about something else: whose approval counts is tested in `approvals/standing.test.ts` and `approvals/service.test.ts`.
 */
export function approvalsAsGiven(app: App): App {
  Object.assign(app.services.approvals, { standing: undefined });
  return app;
}
