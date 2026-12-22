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

/** What an add or a rotate hands back to the screen. `earlier`: it answers a rotate whose outcome was not confirmed before. */
export type Issued = { secret: string; url: string; previousUntil?: string; earlier?: true };
export type Refused = { kind: 'refused'; code: string; reason?: string };
export type Answer<T> = { kind: 'done'; value: T } | Refused | { kind: 'unknown' };

/** A 4xx is the API's refusal; anything else leaves the outcome open. The reason is passed on for a refused field only. */
export function answerOfError(e: unknown): Refused | { kind: 'unknown' } {
  if (!(e instanceof ApiError) || e.status >= 500 || e.status === 408) return { kind: 'unknown' };
  const code = String(e.code ?? e.status);
  const reason = e.status === 422 && code === 'VALIDATION_FAILED' ? e.problem.detail : undefined;
  return { kind: 'refused', code, ...(reason ? { reason } : {}) };
}

/**
 * For the rotate confirmation's text only: contracts/openapi.yaml, updateWebhookEndpoint, says "the previous one stays valid for 24
 * hours". Neither it nor EventsPort says anything about a secret older than the previous one, so the text does not either.
 */
export const PREVIOUS_SECRET_MS = 24 * 3_600_000;

export interface WebhookDeps {
  create(body: Body, idempotencyKey: string): Promise<Answer<Issued>>;
  rotate(endpointId: string, idempotencyKey: string): Promise<Answer<Issued>>;
  remove(endpointId: string): Promise<Answer<true>>;
  newKey(): string;
}

/** The key each unanswered request goes with, by what it asks for: asking for something else in between does not lose it. */
export type Kept = Map<string, { key: string; unclear: boolean }>;
export function keyFor(kept: Kept, what: string, newKey: () => string): string {
  const entry = kept.get(what) ?? { key: newKey(), unclear: false };
  kept.set(what, entry);
  return entry.key;
}

async function keyed(d: WebhookDeps, kept: Kept, what: string, call: (key: string) => Promise<Answer<Issued>>): Promise<Answer<Issued>> {
  const key = keyFor(kept, what, d.newKey);
  let a: Answer<Issued>;
  try {
    a = await call(key);
  } catch {
    a = { kind: 'unknown' };
  }
  // Done, or a key the API holds for something else: the next press is a new request. A later refusal does not settle an unclear press.
  if (a.kind === 'done' || (a.kind === 'refused' && a.code === 'IDEMPOTENCY_CONFLICT')) kept.delete(what);
  else if (a.kind === 'unknown') kept.set(what, { key, unclear: true });
  return a;
}

export async function submitCreate(d: WebhookDeps, draft: Draft, kept: Kept): Promise<Answer<Issued> | { kind: 'invalid'; problems: DraftProblem[] }> {
  const checked = checkEndpoint(draft);
  if (!checked.ok) return { kind: 'invalid', problems: checked.problems };
  return keyed(d, kept, JSON.stringify(checked.body), (key) => d.create(checked.body, key));
}

const rotation = (endpointId: string): string => `rotate:${endpointId}`;

/** True when the next rotate of this endpoint repeats a press that was not confirmed. */
export const isRepeat = (kept: Kept, endpointId: string): boolean => kept.get(rotation(endpointId))?.unclear === true;

export async function submitRotate(d: WebhookDeps, endpointId: string, kept: Kept): Promise<Answer<Issued>> {
  const repeat = isRepeat(kept, endpointId);
  const a = await keyed(d, kept, rotation(endpointId), (key) => d.rotate(endpointId, key));
  return repeat && a.kind === 'done' ? { kind: 'done', value: { ...a.value, earlier: true } } : a;
}

/** The address as the API writes it (it stores the parsed URL's `href`). */
const written = (url: string): string => {
  try {
    return new URL(url).href;
  } catch {
    return url;
  }
};

/**
 * A kept add for the deleted address could be answered with the deleted endpoint, so it is dropped once the delete succeeded or may have.
 * NOT_FOUND says the endpoint is gone already, so it counts as deleted. Any other refusal changed nothing.
 */
export async function submitDelete(d: WebhookDeps, endpoint: Pick<Endpoint, 'endpointId' | 'url'>, kept: Kept): Promise<Answer<true>> {
  let a: Answer<true>;
  try {
    a = await d.remove(endpoint.endpointId);
  } catch {
    a = { kind: 'unknown' };
  }
  if (a.kind !== 'refused' || a.code === 'NOT_FOUND') {
    for (const what of kept.keys()) {
      if (what.startsWith('{') && written((JSON.parse(what) as Body).url) === written(endpoint.url)) kept.delete(what);
    }
  }
  return a;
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

/** A `pending` attempt older than this has no outcome to wait for. */
const PENDING_FOR_MS = 10 * 60_000;

/**
 * An attempt that a later one to the same endpoint followed just failed (or was sent); only the last one says what happens next. A
 * `pending` one records no outcome, so it never reads as failed.
 */
export function attemptLines(attempts: readonly DeliveryAttempt[], endpoints?: readonly Endpoint[], now: number = Date.now()): AttemptLine[] {
  return attempts.map((attempt) => {
    const followed = attempts.some((o) => o.endpointId === attempt.endpointId && o.attemptNumber > attempt.attemptNumber);
    if (attempt.status === 'succeeded') return { attempt, key: 'webhooks.attempt.sent' };
    // Nothing more goes to an endpoint that has left the list; with no list read, that cannot be told.
    const removed = endpoints !== undefined && !endpoints.some((e) => e.endpointId === attempt.endpointId);
    if (attempt.status === 'pending') {
      const unknown = followed || removed || now - Date.parse(attempt.at) > PENDING_FOR_MS;
      return { attempt, key: unknown ? 'webhooks.attempt.unknown' : 'webhooks.attempt.pending' };
    }
    if (followed) return { attempt, key: 'webhooks.attempt.failed' };
    if (removed && attempt.nextRetryAt) return { attempt, key: 'webhooks.attempt.removed' };
    if (attempt.nextRetryAt) return { attempt, key: 'webhooks.attempt.retrying', retryAt: attempt.nextRetryAt };
    if (attempt.status === 'exhausted') return { attempt, key: 'webhooks.attempt.givenUp' };
    return { attempt, key: 'webhooks.attempt.failed' };
  });
}
