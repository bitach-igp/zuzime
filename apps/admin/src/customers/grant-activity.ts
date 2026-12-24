// One grant's activity page (T-1879, REQ-AGT-008, REQ-AGT-009): what an assistant did under it, apart from rendering. The client's
// name is its own words and passes through as a plain string. Only an answered page of calls can be empty: a read that fails or is
// refused has its own words and no rows.
import { AdminDataError, type AdminData, type GrantCall } from '../data/types.ts';
import { scopePhrase } from './customer360.ts';

export const EMPTY_WORDS = 'No calls in the last 90 days.';
const UNREAD_WORDS = 'The calls could not be read. Reload the page to try again.';

export const grantHref = (partyId: string, grantId: string): string => `/customers/${encodeURIComponent(partyId)}/grants/${encodeURIComponent(grantId)}`;

const OUTCOME_WORDS: Record<GrantCall['outcome'], string> = { done: 'Done', refused: 'Refused', limited: 'Too many calls', failed: 'Failed' };
const when = (at: string): string => (Number.isNaN(Date.parse(at)) ? at : `${new Date(at).toISOString().slice(0, 16).replace('T', ' ')} UTC`);

export interface GrantHeading {
  clientName: string;
  state: string;
  can: string[];
}
export interface CallRow {
  at: string;
  tool: string;
  outcome: string;
}
export type GrantActivityLoad =
  | { kind: 'notfound' }
  | { kind: 'refused' | 'failed'; copy: string; grant?: GrantHeading | undefined }
  | { kind: 'ok'; grant: GrantHeading; rows: CallRow[]; next?: string | undefined };

const rowOf = (c: GrantCall): CallRow => ({
  at: when(c.at),
  tool: c.tool === 'unknown' ? 'Unknown tool' : c.tool,
  outcome: Object.hasOwn(OUTCOME_WORDS, c.outcome) ? OUTCOME_WORDS[c.outcome] : 'Unknown outcome',
});

/** The grant is the customer's own, read from their record; its calls are asked for only then. */
export async function loadGrantActivity(data: AdminData, partyId: string, grantId: string, cursor?: string): Promise<GrantActivityLoad> {
  let grant: GrantHeading | undefined;
  try {
    const g = (await data.getCustomer(partyId))?.grants.find((x) => x.id === grantId);
    if (!g) return { kind: 'notfound' };
    grant = { clientName: g.clientName, state: g.revokedAt ? `Revoked ${g.revokedAt.slice(0, 10)}` : 'Active', can: g.scopes.map(scopePhrase) };
    const page = await data.grantActivity(partyId, grantId, cursor);
    return { kind: 'ok', grant, rows: page.items.map(rowOf), ...(page.nextCursor ? { next: `${grantHref(partyId, grantId)}?cursor=${encodeURIComponent(page.nextCursor)}` } : {}) };
  } catch (e) {
    const code = e instanceof AdminDataError ? e.code : undefined;
    if (code === 'NOT_FOUND') return { kind: 'notfound' };
    const head = grant ? { grant } : {};
    if (code !== 'FORBIDDEN') return { kind: 'failed', copy: UNREAD_WORDS, ...head };
    return { kind: 'refused', copy: (e as AdminDataError).field === 'session' ? 'Your session has ended. Sign in again.' : 'Your role cannot see what an assistant did.', ...head };
  }
}
