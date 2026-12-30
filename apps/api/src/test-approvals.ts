// T-2124: for a suite whose approvers are made-up people with no role rows.
import type { App } from './app.ts';
import type { SqlClient } from './db.ts';

/**
 * Makes this app's approval service count every approval as given, as a service built with no role reader does. Only for a suite that is
 * about something else: whose approval counts is tested in `approvals/standing.test.ts` and `approvals/service.test.ts`.
 */
export function approvalsAsGiven(app: App): App {
  Object.assign(app.services.approvals, { standing: undefined });
  return app;
}

/** The deployment the app's approvals read (T-2322), as if the process had stated it. */
export function stateDeployment(app: App, appEnv: string | undefined): void {
  for (const service of [app.services.approvals, app.services.payoutAccounts]) Object.assign(service, { appEnv });
}

/**
 * T-2322: one person approves their own proposal, first where two people are needed (none stated, `development`, `prod`), then in `staging`.
 * `alone` is what each of the first three answered, `done` the last answer, and `audited` the actions whose entry says that the proposer
 * approved, written by these calls. The app is left with the deployment it had.
 */
export async function approveOwn<R extends { status: number }>(app: App, db: SqlClient, approve: () => Promise<R>): Promise<{ alone: number[]; done: R; audited: string[] }> {
  const noted = async (): Promise<string[]> => (await db.query<{ action: string }>(`select action from audit.entry where payload->>'approvedOwnProposal' = 'true' order by seq`)).rows.map((r) => r.action);
  const stated = app.services.approvals.appEnv;
  const before = (await noted()).length;
  const alone: number[] = [];
  try {
    for (const appEnv of [undefined, 'development', 'prod']) {
      stateDeployment(app, appEnv);
      alone.push((await approve()).status);
    }
    if ((await noted()).length !== before) throw new Error('a refused approval was audited as made');
    stateDeployment(app, 'staging');
    return { alone, done: await approve(), audited: (await noted()).slice(before) };
  } finally {
    stateDeployment(app, stated);
  }
}
