// The webhook page (T-1827, REQ-NOT-002), behind webhooks.outbound: the institution's endpoints and their deliveries. Every staff role
// reads; admins add, rotate and delete. A signing secret is in the answer of an add or a rotate only, and the component that shows it holds
// it in its own state. A request keeps its Idempotency-Key until it is answered, and an answer that cannot be confirmed (no answer, a
// timeout, a 5xx) is `unknown`: the change may have been made.
import { ApiError, type Schemas } from '@zuz/sdk';
import type { CopyKey } from './i18n.ts';

export type Endpoint = Schemas['WebhookEndpoint'];
export type Delivery = Schemas['WebhookDelivery'];
export type DeliveryAttempt = Schemas['WebhookAttempt'];
export type EventType = Schemas['WebhookEventType'];

const EVERY_TYPE: Record<EventType, true> = {
  'member.onboarded': true,
  'membership.status_changed': true,
  'allowance.run.completed': true,
  'collection.paid': true,
  'payout.status_changed': true,
  'roster.import.completed': true,
};
export const EVENT_TYPES = Object.keys(EVERY_TYPE) as EventType[];

export type Draft = { url: string; eventTypes: readonly EventType[] };
export type Body = { url: string; eventTypes: EventType[] };
export type DraftProblem = 'blank' | 'https' | 'types';

/** What the form can tell by itself; which hosts are accepted is the API's to say. */
export function checkEndpoint(d: Draft): { ok: true; body: Body } | { ok: false; problems: DraftProblem[] } {
  const url = d.url.trim();
  const problems: DraftProblem[] = [];
  if (!url) problems.push('blank');
  else if (!/^https:\/\//i.test(url)) problems.push('https');
  if (d.eventTypes.length === 0) problems.push('types');
  return problems.length ? { ok: false, problems } : { ok: true, body: { url, eventTypes: [...d.eventTypes].sort() } };
}

/** What an add or a rotate hands back to the screen. */
export type Issued = { secret: string; url: string; previousUntil?: string };
export type Refused = { kind: 'refused'; code: string; reason?: string };
export type Answer<T> = { kind: 'done'; value: T } | Refused | { kind: 'unknown' };

/** A 4xx is the API's refusal; anything else leaves the outcome open. The reason is passed on for a refused field only. */
export function answerOfError(e: unknown): Refused | { kind: 'unknown' } {
  if (!(e instanceof ApiError) || e.status >= 500 || e.status === 408) return { kind: 'unknown' };
  const code = String(e.code ?? e.status);
  const reason = e.status === 422 && code === 'VALIDATION_FAILED' ? e.problem.detail : undefined;
  return { kind: 'refused', code, ...(reason ? { reason } : {}) };
}

/** The previous secret verifies for this long after a rotation (the contract of the rotate operation). */
export const PREVIOUS_SECRET_MS = 24 * 3_600_000;
/** How far the API's and the delivery provider's stamps of one rotation may sit apart. */
const SAME_ROTATION_MS = 10_000;

/**
 * A repeated rotate is answered with the secret of the rotation it first made. `previousUntil` dates that rotation; a last rotation read
 * before the call that is later than it was made by someone else since, and the answer is no longer the current secret.
 */
export function superseded(lastRotatedAt: string | undefined, previousUntil: string | undefined): boolean {
  if (!lastRotatedAt || !previousUntil) return false;
  return Date.parse(lastRotatedAt) - (Date.parse(previousUntil) - PREVIOUS_SECRET_MS) > SAME_ROTATION_MS;
}

export interface WebhookDeps {
  create(body: Body, idempotencyKey: string): Promise<Answer<Issued>>;
  rotate(endpointId: string, idempotencyKey: string): Promise<Answer<Issued>>;
  remove(endpointId: string): Promise<Answer<true>>;
  newKey(): string;
}

/** The key each unanswered request goes with, by what it asks for: asking for something else in between does not lose it. */
export type Kept = Map<string, string>;
export function keyFor(kept: Kept, what: string, newKey: () => string): string {
  const key = kept.get(what) ?? newKey();
  kept.set(what, key);
  return key;
}

async function keyed(d: WebhookDeps, kept: Kept, what: string, call: (key: string) => Promise<Answer<Issued>>): Promise<Answer<Issued>> {
  const key = keyFor(kept, what, d.newKey);
  try {
    const a = await call(key);
    // Done, a key the API holds for something else, or one whose secret has been replaced since: the next press is a new request.
    if (a.kind === 'done' || (a.kind === 'refused' && (a.code === 'IDEMPOTENCY_CONFLICT' || a.code === 'SUPERSEDED'))) kept.delete(what);
    return a;
  } catch {
    return { kind: 'unknown' };
  }
}

export async function submitCreate(d: WebhookDeps, draft: Draft, kept: Kept): Promise<Answer<Issued> | { kind: 'invalid'; problems: DraftProblem[] }> {
  const checked = checkEndpoint(draft);
  if (!checked.ok) return { kind: 'invalid', problems: checked.problems };
  return keyed(d, kept, JSON.stringify(checked.body), (key) => d.create(checked.body, key));
}

const ROTATE = 'rotate:';
export const submitRotate = (d: WebhookDeps, endpointId: string, kept: Kept): Promise<Answer<Issued>> => keyed(d, kept, `${ROTATE}${endpointId}`, (key) => d.rotate(endpointId, key));

/** A kept add could be answered with the endpoint being deleted, so every delete drops them: adding again is a new request. */
export async function submitDelete(d: WebhookDeps, endpointId: string, kept: Kept): Promise<Answer<true>> {
  for (const what of kept.keys()) if (!what.startsWith(ROTATE)) kept.delete(what);
  try {
    return await d.remove(endpointId);
  } catch {
    return { kind: 'unknown' };
  }
}

export type Act = 'create' | 'rotate' | 'delete';
export type Note = { key: CopyKey; reason?: string };

/** The sentence for an answer that did not succeed. */
export function noteOf(act: Act, a: Refused | { kind: 'unknown' }): Note {
  if (a.kind === 'unknown') return { key: `webhooks.unknown.${act}` };
  switch (a.code) {
    case 'VALIDATION_FAILED':
      return { key: 'webhooks.invalid', ...(a.reason ? { reason: a.reason } : {}) };
    case 'IDEMPOTENCY_CONFLICT':
      return { key: 'webhooks.conflict' };
    case 'SUPERSEDED':
      return { key: 'webhooks.superseded' };
    case 'FORBIDDEN':
      return { key: 'webhooks.forbidden' };
    case 'NOT_FOUND':
      return { key: 'webhooks.gone' };
    case 'FEATURE_OFF':
      return { key: 'webhooks.off' };
    case 'UNAUTHENTICATED':
      return { key: 'webhooks.signedOut' };
    default:
      return { key: 'webhooks.refused' };
  }
}

export type AttemptLine = { attempt: DeliveryAttempt; key: CopyKey; retryAt?: string };

/** An attempt that a later one to the same endpoint followed just failed (or was sent); only the last one says what happens next. */
export function attemptLines(attempts: readonly DeliveryAttempt[], endpoints?: readonly Endpoint[]): AttemptLine[] {
  return attempts.map((attempt) => {
    const followed = attempts.some((o) => o.endpointId === attempt.endpointId && o.attemptNumber > attempt.attemptNumber);
    if (attempt.status === 'succeeded') return { attempt, key: 'webhooks.attempt.sent' };
    if (followed) return { attempt, key: 'webhooks.attempt.failed' };
    // Nothing more goes to an endpoint that has left the list; with no list read, that cannot be told.
    const removed = endpoints !== undefined && !endpoints.some((e) => e.endpointId === attempt.endpointId);
    if (removed && (attempt.nextRetryAt || attempt.status === 'pending')) return { attempt, key: 'webhooks.attempt.removed' };
    if (attempt.nextRetryAt) return { attempt, key: 'webhooks.attempt.retrying', retryAt: attempt.nextRetryAt };
    if (attempt.status === 'exhausted') return { attempt, key: 'webhooks.attempt.givenUp' };
    return { attempt, key: attempt.status === 'pending' ? 'webhooks.attempt.pending' : 'webhooks.attempt.failed' };
  });
}
