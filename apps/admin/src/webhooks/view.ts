// A16 Webhooks (T-1829, REQ-NOT-002): what the deliveries screen decides, apart from rendering. An endpoint's state is read
// from its attempts; "delivered" is said only for an attempt the receiver accepted.
import { WEBHOOK_EVENT_TYPES, type AdminActor, type WebhookAttemptRow, type WebhookDeliveryFilter, type WebhookEndpointRow } from '../data/types.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The filters on the address: a value the list does not know is dropped. */
export function filterFrom(q: { institutionId?: string | undefined; eventType?: string | undefined }): WebhookDeliveryFilter {
  const eventType = WEBHOOK_EVENT_TYPES.find((t) => t === q.eventType);
  return { ...(q.institutionId && UUID.test(q.institutionId) ? { institutionId: q.institutionId } : {}), ...(eventType ? { eventType } : {}) };
}

/** A cursor is the API's opaque text: only its alphabet and size are checked here. */
export const cursorFrom = (raw: string | undefined): string | undefined => (raw !== undefined && /^[A-Za-z0-9_-]{1,512}$/.test(raw) ? raw : undefined);

/** The query of one page of the list, empty for the first page of everything. */
export function listQuery(filter: WebhookDeliveryFilter, cursor: string | undefined): string {
  return new URLSearchParams({ ...(filter.institutionId ? { institutionId: filter.institutionId } : {}), ...(filter.eventType ? { eventType: filter.eventType } : {}), ...(cursor ? { cursor } : {}) }).toString();
}

export const at = (iso: string): string => `${iso.slice(0, 16).replace('T', ' ')} UTC`;

const lastOf = (attempts: readonly WebhookAttemptRow[]): WebhookAttemptRow | undefined => [...attempts].sort((a, b) => a.attemptNumber - b.attemptNumber || a.at.localeCompare(b.at)).at(-1);

export function statusWords(attempts: readonly WebhookAttemptRow[]): string {
  const last = lastOf(attempts);
  if (!last) return 'Not tried yet';
  if (last.status === 'succeeded') return 'Delivered';
  if (last.status === 'pending') return 'No outcome recorded yet';
  // A replay is outside the retry ladder: an earlier attempt's retry may still be ahead of it.
  const retry = [last, ...attempts].find((a) => a.status === 'failed' && a.nextRetryAt && Date.parse(a.nextRetryAt) > Date.parse(last.at))?.nextRetryAt;
  if (retry) return `Retrying at ${at(retry)}`;
  return last.status === 'exhausted' ? 'Given up' : 'Failed';
}

export function summaryOf(attempts: readonly WebhookAttemptRow[]): { status: string; response: string; attempts: string } {
  const code = lastOf(attempts)?.responseStatus;
  return { status: statusWords(attempts), response: code === undefined ? 'No response' : `Response ${code}`, attempts: `${attempts.length} attempt${attempts.length === 1 ? '' : 's'}` };
}

/** Replay is for an admin, on a live endpoint. A convenience: the API's checks are the gate. */
export const canReplay = (endpoint: WebhookEndpointRow, actor: AdminActor): boolean => endpoint.active && actor.roles.includes('admin');

export const DONE_WORDS: Record<string, string> = {
  delivered: 'Replayed: the receiver accepted it.',
  not_delivered: 'The replay was not delivered. The list below shows the answer.',
  pending: 'The replay was taken up and no outcome is recorded yet. The list below shows it when there is one.',
};

const ERROR_WORDS: Record<string, string> = {
  OUTCOME_UNKNOWN: 'There was no clear answer, so the receiver may or may not have been sent it. An attempt that is not listed below may still have been sent, and another replay carries the same webhook-id.',
  SESSION_ENDED: 'Your session has ended. Sign in again, then replay it. Nothing was sent.',
  NOT_FOUND: 'That message or endpoint is not there, or the endpoint is no longer active. Nothing was sent.',
  FORBIDDEN: 'Only Zuz admins replay a webhook. Nothing was sent.',
  CONFLICT: 'The API refused this replay. Nothing was sent.',
  INVALID: 'The API refused the request as written. Nothing was sent.',
  UNAVAILABLE: 'Webhooks are unavailable right now. Nothing was sent.',
  STEP_UP_REQUIRED: 'Confirm with your passkey, then press Replay again. Nothing was sent.',
  RATE_LIMITED: 'Too many tries. Wait a little, then replay it again. Nothing was sent.',
};
export const errorWords = (code: string | undefined): string | undefined => (code !== undefined && Object.hasOwn(ERROR_WORDS, code) ? ERROR_WORDS[code] : undefined);

export const problemWords = (problem: string | undefined): string | undefined => (problem === 'form' ? 'The form was incomplete. Nothing was sent. Reload the page and try again.' : undefined);
