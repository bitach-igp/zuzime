// Assistant clients (T-1875, REQ-AGT-003, REQ-ADM-001): what the page decides, apart from rendering. A client's name and URL are
// its own words: they pass through as plain strings. A change is worded as done only for the code the route writes when the API
// answered the client in the asked state.
import { AdminDataError, type AdminActor, type AdminData, type AssistantClientRow } from '../data/types.ts';

export const REASON_MAX = 500;
export const CLIENT_ID_MAX = 2048;
export const EMPTY_WORDS = 'No assistant client has registered yet.';

/** Who is offered the forms. A convenience: the API's role check is the gate. */
export const canDecide = (actor: AdminActor): boolean => actor.roles.includes('compliance') || actor.roles.includes('admin');

export interface AssistantView {
  clientId: string;
  name: string;
  blocked: boolean;
  status: 'Active' | 'Blocked';
  blockedReason?: string | undefined;
  grants: string;
  lastUsed: string;
  calls: string;
  rateLimited: string;
  /** Absent for a role that may not decide. */
  form?: { action: 'block' | 'unblock'; warning: string; confirm: string; button: string } | undefined;
}

function blockWarning(grants: number): string {
  const after = 'Members can connect it again only after it is unblocked.';
  if (grants === 0) return `This client has no active grant now. ${after}`;
  return `Blocking ends ${grants === 1 ? 'the 1 grant' : `all ${grants} grants`} of this client at once. ${after}`;
}

const formOf = (c: AssistantClientRow): NonNullable<AssistantView['form']> =>
  c.status === 'blocked'
    ? { action: 'unblock', warning: 'Unblocking does not give any grant back.', confirm: 'Yes, unblock this client', button: 'Unblock' }
    : { action: 'block', warning: blockWarning(c.activeGrants), confirm: 'Yes, block this client now', button: 'Block' };

export function assistantViews(clients: readonly AssistantClientRow[], actor: AdminActor): AssistantView[] {
  return clients.map((c) => ({
    clientId: c.clientId,
    name: c.clientName,
    blocked: c.status === 'blocked',
    status: c.status === 'blocked' ? 'Blocked' : 'Active',
    ...(c.blockedReason ? { blockedReason: c.blockedReason } : {}),
    grants: c.activeGrants === 0 ? 'No active grants' : `${c.activeGrants} active grant${c.activeGrants === 1 ? '' : 's'}`,
    lastUsed: c.lastUsedAt ? `${c.lastUsedAt.slice(0, 16).replace('T', ' ')} UTC` : 'Never used',
    calls: c.calls === 0 ? 'No calls in the last hour' : `${c.calls} call${c.calls === 1 ? '' : 's'} in the last hour`,
    rateLimited: c.rateLimited === 0 ? 'None rate-limited' : `${c.rateLimited} of them rate-limited`,
    ...(canDecide(actor) ? { form: formOf(c) } : {}),
  }));
}

export type LoadedAssistants = { kind: 'ok'; clients: AssistantView[] } | { kind: 'failed'; copy: string };

export async function loadAssistants(data: AdminData, actor: AdminActor): Promise<LoadedAssistants> {
  try {
    return { kind: 'ok', clients: assistantViews(await data.listAssistantClients(), actor) };
  } catch (e) {
    if (!(e instanceof AdminDataError)) throw e;
    if (e.code !== 'FORBIDDEN') return { kind: 'failed', copy: 'The assistant clients could not be read. Reload the page to try again.' };
    return { kind: 'failed', copy: e.field === 'session' ? 'Your session has ended. Sign in again.' : 'Your role cannot see assistant clients.' };
  }
}

const DONE_WORDS: Record<string, string> = {
  blocked: 'Blocked. Every grant of this client has ended.',
  unblocked: 'Unblocked. No grant came back: members connect it again themselves.',
};
const ERROR_WORDS: Record<string, string> = {
  OUTCOME_UNKNOWN: 'There was no clear answer, so the client may or may not have been blocked or unblocked. Check its status in the list before you try again.',
  SESSION_ENDED: 'Your session has ended. Sign in again, then try again. Nothing was changed.',
  NOT_FOUND: 'That client is not registered. Nothing was changed.',
  FORBIDDEN: 'Only compliance and admin staff block or unblock a client. Nothing was changed.',
  CONFLICT: 'The API refused this change. Nothing was changed.',
  INVALID: 'The API refused the request as written. Nothing was changed.',
  UNAVAILABLE: 'Assistant clients are unavailable right now. Nothing was changed.',
  RATE_LIMITED: 'Too many tries. Wait a little, then try again. Nothing was changed.',
  STEP_UP_REQUIRED: 'Confirm with your passkey, then send the form again. Nothing was changed.',
};
const PROBLEM_WORDS: Record<string, string> = {
  confirm: 'Tick the box to confirm. Nothing was sent.',
  reason: `Give a reason of up to ${REASON_MAX} characters. Nothing was sent.`,
  form: 'The form was incomplete. Nothing was sent. Reload the page and try again.',
};
const wordsIn = (words: Record<string, string>) => (code: string | undefined): string | undefined => (code !== undefined && Object.hasOwn(words, code) ? words[code] : undefined);
export const doneWords = wordsIn(DONE_WORDS);
export const errorWords = wordsIn(ERROR_WORDS);
export const problemWords = wordsIn(PROBLEM_WORDS);
