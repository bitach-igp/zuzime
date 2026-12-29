// Outbound webhooks (T-0803, REQ-NOT-002): institution-facing outbox messages become Standard
// Webhooks deliveries through the EventsPort (Svix or in-house), with the port's retry ladder
// (5 s … 24 h, 72 h) and a replay tool for ops. Payloads are thin: ids and a type.
import { DomainError, isUuidShape, uuidv7 } from '@zuz/domain';
import { EventsError, type DeliveryAttempt, type Endpoint, type EventsErrorCode, type EventsPort, type OutboundEventType, type RotatedEndpoint } from '@zuz/ports';
import type { AuditService } from '../audit/service.ts';
import type { FeatureFlags } from '../billing/capabilities.ts';
import type { Database, SqlClient } from '../db.ts';
import { created, noContent, ok, requireIdempotencyKey, route, type Handler, type HttpRequest } from '../http.ts';
import { institutionStaff, type StaffOf } from '../institutions/staff-role.ts';
import { requireStaff, staffActor } from '../admin/staff-token.ts';
import { REJECTED, type PayoutState } from '../payouts/service.ts';
import type { OutboxMessage, OutboxSink } from '../transfers/outbox.ts';

export const WEBHOOKS_FLAG = 'webhooks.outbound';

/**
 * An endpoint URL must be a public https host name: no credentials, port 443 only, no IP literal (private, loopback,
 * link-local and cloud-metadata addresses are all IP literals or internal names), no single-label or internal suffix
 * (`localhost`, `*.local`, `*.internal`, `*.localhost`, `*.lan`, `*.home.arpa`). The delivery host resolves the name
 * itself, so a public name that resolves to a private address (DNS rebinding) is the delivery provider's to refuse.
 */
export function assertPublicHttpsUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new DomainError('VALIDATION_FAILED', 'Endpoint must be a valid https URL');
  }
  if (raw.length > 2048 || u.protocol !== 'https:') throw new DomainError('VALIDATION_FAILED', 'Endpoint must be https');
  if (u.username || u.password) throw new DomainError('VALIDATION_FAILED', 'Endpoint must not carry credentials');
  if (u.port && u.port !== '443') throw new DomainError('VALIDATION_FAILED', 'Endpoint must use port 443');
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  const labels = host.split('.');
  const last = labels[labels.length - 1] ?? '';
  if (host.includes(':') || host.startsWith('[') || /^\d+$/.test(last) || /^0x/.test(last)) throw new DomainError('VALIDATION_FAILED', 'Endpoint must be a host name, not an IP address');
  if (labels.length < 2 || /(^|\.)(localhost|local|internal|lan|home|corp|intranet|home\.arpa)$/.test(host)) throw new DomainError('VALIDATION_FAILED', 'Endpoint must be a public host name');
  return u.href;
}

export interface EndpointView {
  endpointId: string;
  url: string;
  eventTypes: readonly OutboundEventType[];
  createdAt: string;
  rotatedAt?: string;
}

/** One attempt as staff see it: these fields, whatever more a port answers. */
export type AttemptView = Pick<DeliveryAttempt, 'attemptId' | 'messageId' | 'endpointId' | 'attemptNumber' | 'status' | 'responseStatus' | 'at' | 'nextRetryAt'>;

export interface AdminDeliveryView {
  messageId: string;
  institutionId: string;
  institutionName: string;
  eventType: string;
  sentAt: string;
  /** The endpoints tried, in the order of their first attempt. `active` is what `replay` asks: a live endpoint of the message's institution. */
  endpoints: { endpointId: string; url?: string; active: boolean; attempts: AttemptView[] }[];
}

export interface AdminDeliveryFilter {
  institutionId?: string;
  eventType?: OutboundEventType;
}

/** Bounds the fan-out of `listAttempts` too. */
const ADMIN_PAGE = 25;

/** The page's position: the last row's time and message id, so rows of one moment never repeat or drop. */
interface DeliveryCursor {
  at: string;
  id: string;
}
const encodeCursor = (c: DeliveryCursor): string => Buffer.from(JSON.stringify(c)).toString('base64url');
function decodeCursor(raw: string | undefined): DeliveryCursor | undefined {
  if (raw === undefined) return undefined;
  try {
    const c = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as { at?: unknown; id?: unknown };
    // Only what `encodeCursor` writes: a full UTC time in a year the database takes, and an id with no blank or control character.
    if (typeof c.at === 'string' && /^[1-9]\d{3}-/.test(c.at) && new Date(c.at).toISOString() === c.at && typeof c.id === 'string' && /^[\x21-\x7e]{1,128}$/.test(c.id)) return { at: c.at, id: c.id };
  } catch {
    // falls through to the refusal below
  }
  throw new DomainError('VALIDATION_FAILED', 'cursor is not one this API gave out');
}

function deliveryFilter(q: Record<string, string | undefined>): AdminDeliveryFilter {
  const institutionId = q['institutionId'];
  if (institutionId !== undefined && !isUuidShape(institutionId)) throw new DomainError('VALIDATION_FAILED', 'institutionId must be an id');
  const types = Object.values(INSTITUTION_EVENTS);
  const eventType = types.find((t) => t === q['eventType']);
  if (q['eventType'] !== undefined && !eventType) throw new DomainError('VALIDATION_FAILED', `eventType must be one of ${types.join(', ')}`);
  return { ...(institutionId ? { institutionId } : {}), ...(eventType ? { eventType } : {}) };
}

/** Origin and path only: a query string or fragment may carry the receiver's own token. */
const addressOf = (url: string): string => url.replace(/[?#].*$/s, '');

const attemptView = (a: DeliveryAttempt): AttemptView => ({
  attemptId: a.attemptId,
  messageId: a.messageId,
  endpointId: a.endpointId,
  attemptNumber: a.attemptNumber,
  status: a.status,
  at: a.at,
  ...(a.responseStatus === undefined ? {} : { responseStatus: a.responseStatus }),
  ...(a.nextRetryAt === undefined ? {} : { nextRetryAt: a.nextRetryAt }),
});

/** Outbox types that institutions may subscribe to, mapped to the public event names (Tab 3 §5). */
export const INSTITUTION_EVENTS: Readonly<Record<string, OutboundEventType>> = {
  'member.onboarded': 'member.onboarded',
  'membership.status_changed': 'membership.status_changed',
  'allowance.run.completed': 'allowance.run.completed',
  'collection.paid': 'collection.paid',
  'payout.status_changed': 'payout.status_changed',
  'roster.import.completed': 'roster.import.completed',
};

/**
 * The `InstitutionPayout.state` a transfer transition means (T-1819), read from the message alone so a late drain reports each
 * change in order. A transition with no such meaning answers undefined.
 */
function payoutStatus(m: OutboxMessage): PayoutState | undefined {
  switch (m.type) {
    case 'transfer.created':
      return 'awaiting_second_approval';
    case 'transfer.pending_hold':
      return 'cooling_off';
    case 'transfer.submitted':
    case 'transfer.pending':
      return m.payload['journalId'] ? 'processing' : undefined;
    case 'transfer.settled':
      return 'settled';
    case 'transfer.failed':
      return m.payload['failureCode'] === REJECTED ? 'rejected' : m.payload['reversalJournalId'] ? 'reversed' : 'failed';
    default:
      return undefined;
  }
}

/** An outbox message an institution may hear of as it stands: its type is subscribable and its payload names the institution. */
function institutionEvent(m: OutboxMessage): { type: OutboundEventType; institutionId: string; payload: Record<string, string> } | undefined {
  const type = INSTITUTION_EVENTS[m.type];
  if (!type) return undefined;
  const institutionId = typeof m.payload['institutionId'] === 'string' ? m.payload['institutionId'] : undefined;
  if (!institutionId) return undefined;
  const thin: Record<string, string> = {};
  for (const [k, v] of Object.entries(m.payload)) if (typeof v === 'string' && /id$|Id$|^type$|^status$|^count$|^paid$|^failures$/.test(k)) thin[k] = v;
  return { type, institutionId, payload: thin };
}

/** True for the port's answer of this kind. */
const isEvents = (e: unknown, code: EventsErrorCode): boolean => e instanceof EventsError && e.code === code;

/**
 * The port's errors as the API's codes, in fixed texts: the port's own message goes no further. `unknownEndpoint` is what a call
 * answers when the port does not have the endpoint; anything that is not the port's error passes unchanged. `publish` does not use
 * this: the publisher records what the port threw.
 */
function toDomain(e: unknown, unknownEndpoint: () => DomainError = () => new DomainError('NOT_FOUND', 'Webhook endpoint not found')): unknown {
  if (!(e instanceof EventsError)) return e;
  switch (e.code) {
    case 'PROVIDER_UNAVAILABLE':
      return new DomainError('PROVIDER_UNAVAILABLE', 'Webhooks are unavailable right now. Please try again.');
    case 'UNKNOWN_ENDPOINT':
      return unknownEndpoint();
    case 'UNKNOWN_MESSAGE':
      return new DomainError('NOT_FOUND', 'Webhook message not found');
    case 'VALIDATION_FAILED':
      return new DomainError('VALIDATION_FAILED', 'The webhook request was not accepted');
  }
}

export class OutboundEventsService implements OutboxSink {
  private readonly db: Database;
  private readonly port: EventsPort;
  private readonly flags: FeatureFlags;
  constructor(
    db: Database,
    port: EventsPort,
    flags: FeatureFlags,
  ) {
    this.db = db;
    this.port = port;
    this.flags = flags;
  }

  /** Console: register an endpoint. Returns the secret ONCE; it is never stored in our tables. */
  async createEndpoint(input: { institutionId: string; url: string; eventTypes: readonly OutboundEventType[]; createdBy: string; idempotencyKey?: string }, now: Date): Promise<Endpoint> {
    const url = assertPublicHttpsUrl(input.url);
    const unknown = input.eventTypes.filter((t) => !Object.values(INSTITUTION_EVENTS).includes(t));
    if (unknown.length) throw new DomainError('VALIDATION_FAILED', `Unknown event types: ${unknown.join(', ')}`);
    const ep = await this.port.createEndpoint({ institutionId: input.institutionId, url, eventTypes: input.eventTypes }, `ep:${input.institutionId}:${input.idempotencyKey ?? url}`).catch((e: unknown) => {
      throw toDomain(e, () => new DomainError('IDEMPOTENCY_CONFLICT', 'This Idempotency-Key created an endpoint that was deleted'));
    });
    // A repeated creation hands out the secret only until the first rotation; after it nothing is written or answered.
    if (ep.rotatedAt) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This Idempotency-Key created an endpoint whose secret has since been rotated');
    // A reused key answers its first endpoint only for the same request.
    if (ep.url !== url || [...ep.eventTypes].sort().join() !== [...input.eventTypes].sort().join()) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This Idempotency-Key created a different endpoint');
    await this.db.query('insert into notify.outbound_endpoint (endpoint_id, institution_id, url, event_types, created_by, created_at) values ($1, $2, $3, $4, $5, $6) on conflict (endpoint_id) do nothing', [ep.endpointId, input.institutionId, url, [...input.eventTypes], input.createdBy, now]);
    return ep;
  }

  async rotateSecret(endpointId: string, now: Date, idempotencyKey?: string): Promise<RotatedEndpoint> {
    const ep = await this.port.rotateSecret(endpointId, `rotate:${endpointId}:${idempotencyKey ?? now.getTime()}`).catch((e: unknown) => {
      throw toDomain(e);
    });
    // The port's time of its latest rotation, written on every call so a repeat also repairs a write that did not happen.
    // It only moves forward: of two rotations at once, the later time stays whichever is written last.
    await this.db.query('update notify.outbound_endpoint set rotated_at = greatest(rotated_at, $2::timestamptz) where endpoint_id = $1', [endpointId, ep.rotatedAt]);
    return ep;
  }

  /**
   * OutboxSink: called by the OutboxPublisher for every message; non-institution messages are ignored. With webhooks.outbound off
   * nothing is written or sent, and the publisher marks the row published: the event is not sent later. The flag is read through `tx`,
   * so the drain never waits on its own claim's connection.
   */
  async publish(m: OutboxMessage, tx?: SqlClient): Promise<void> {
    if (!(await this.flags.isOn(WEBHOOKS_FLAG, tx ? { db: tx } : {}))) return;
    const event = m.type.startsWith('transfer.') ? await this.payoutEvent(m, tx ?? this.db) : institutionEvent(m);
    if (!event) return;
    const { type, institutionId, payload } = event;
    const sent = await this.port.send({ type, institutionId, payload: { ...payload, aggregateId: m.aggregateId } }, `outbox:${m.id}`, tx);
    await (tx ?? this.db).query('insert into notify.outbound_message (message_id, outbox_id, institution_id, event_type, sent_at) values ($1, $2, $3, $4, $5) on conflict do nothing', [sent.messageId, m.id, institutionId, type, new Date(m.createdAt)]);
  }

  /** A transfer message of a payout from an institution becomes `payout.status_changed`; ids and the status only. */
  private async payoutEvent(m: OutboxMessage, db: SqlClient): Promise<{ type: OutboundEventType; institutionId: string; payload: Record<string, string> } | undefined> {
    const status = m.payload['kind'] === 'payout' ? payoutStatus(m) : undefined;
    if (!status) return undefined;
    const r = await db.query<{ id: string }>('select i.id from ops.transfer t join org.institution i on i.id = t.from_party_id where t.id = $1', [m.aggregateId]);
    const institutionId = r.rows[0]?.id;
    if (!institutionId) return undefined;
    return { type: 'payout.status_changed', institutionId, payload: { institutionId, payoutId: m.aggregateId, status } };
  }

  /** Replay UI: messages for an institution with their attempts. */
  async messages(institutionId: string, limit = 50): Promise<{ messageId: string; eventType: string; sentAt: string; attempts: readonly DeliveryAttempt[] }[]> {
    const r = await this.db.query<{ message_id: string; event_type: string; sent_at: string | Date }>('select message_id, event_type, sent_at from notify.outbound_message where institution_id = $1 order by sent_at desc limit $2', [institutionId, limit]);
    const attempts = await this.attemptsOf(r.rows.map((m) => m.message_id));
    return r.rows.map((m, i) => ({ messageId: m.message_id, eventType: m.event_type, sentAt: new Date(m.sent_at).toISOString(), attempts: attempts[i]! }));
  }

  /** The attempts of each message, in the order asked. */
  private async attemptsOf(messageIds: readonly string[]): Promise<(readonly DeliveryAttempt[])[]> {
    // The reads are side-effect free and start together (the events port is the in-house one today; bound the fan-out if it becomes a rate-limited vendor).
    // allSettled, not all: when several reads fail, the first in list order surfaces, as the one-by-one loop did, whatever the timing.
    const reads = await Promise.allSettled(messageIds.map(async (id) => this.port.listAttempts(id)));
    return reads.map((read) => {
      // A message the bound port does not know (listed while another adapter was bound) has no attempts to show.
      if (read.status === 'rejected' && !isEvents(read.reason, 'UNKNOWN_MESSAGE')) throw toDomain(read.reason);
      return read.status === 'fulfilled' ? read.value : [];
    });
  }

  /** Ops: every institution's messages, newest first, with the attempts per endpoint. No payload and no secret is read. */
  async adminDeliveries(filter: AdminDeliveryFilter, cursor?: string): Promise<{ items: AdminDeliveryView[]; nextCursor?: string }> {
    const after = decodeCursor(cursor);
    const r = await this.db.query<{ message_id: string; institution_id: string; name: string; event_type: string; sent_at: string | Date }>(
      `select m.message_id, m.institution_id, i.name, m.event_type, m.sent_at
         from notify.outbound_message m join org.institution i on i.id = m.institution_id
        where ($1::uuid is null or m.institution_id = $1) and ($2::text is null or m.event_type = $2)
          and ($3::timestamptz is null or (m.sent_at, m.message_id) < ($3::timestamptz, $4::text))
        order by m.sent_at desc, m.message_id desc limit ${ADMIN_PAGE + 1}`,
      [filter.institutionId ?? null, filter.eventType ?? null, after?.at ?? null, after?.id ?? null],
    );
    const page = r.rows.slice(0, ADMIN_PAGE);
    const attempts = await this.attemptsOf(page.map((m) => m.message_id));
    const tried = [...new Set(attempts.flat().map((a) => a.endpointId))];
    const known = tried.length ? (await this.db.query<{ endpoint_id: string; institution_id: string; url: string; active: boolean }>('select endpoint_id, institution_id, url, active from notify.outbound_endpoint where endpoint_id = any($1::text[])', [tried])).rows : [];
    const endpoints = new Map(known.map((e) => [e.endpoint_id, e]));
    const items = page.map((m, i): AdminDeliveryView => {
      const byEndpoint = new Map<string, AttemptView[]>();
      for (const a of attempts[i]!) byEndpoint.set(a.endpointId, [...(byEndpoint.get(a.endpointId) ?? []), attemptView(a)]);
      return {
        messageId: m.message_id,
        institutionId: m.institution_id,
        institutionName: m.name,
        eventType: m.event_type,
        sentAt: new Date(m.sent_at).toISOString(),
        endpoints: [...byEndpoint].map(([endpointId, made]) => {
          const e = endpoints.get(endpointId);
          return { endpointId, ...(e?.institution_id === m.institution_id ? { url: addressOf(e.url), active: e.active } : { active: false }), attempts: made };
        }),
      };
    });
    const last = r.rows.length > ADMIN_PAGE ? items.at(-1) : undefined;
    return { items, ...(last ? { nextCursor: encodeCursor({ at: last.sentAt, id: last.messageId }) } : {}) };
  }

  /** Ops replay: the same Idempotency-Key replays once; without one every call is a new attempt. */
  async replay(messageId: string, endpointId: string, by: string, now: Date, idempotencyKey?: string): Promise<DeliveryAttempt> {
    const owned = await this.db.query('select 1 from notify.outbound_message m join notify.outbound_endpoint e on e.institution_id = m.institution_id where m.message_id = $1 and e.endpoint_id = $2 and e.active', [messageId, endpointId]);
    if (owned.rowCount === 0) throw new DomainError('NOT_FOUND', 'Message or endpoint not found for this institution');
    return this.port.replay(messageId, endpointId, `replay:${messageId}:${endpointId}:${by}:${idempotencyKey ?? uuidv7(now)}`).catch((e: unknown) => {
      throw toDomain(e);
    });
  }

  /** Console: the institution's live endpoints. The secret is not kept, so it cannot be listed. */
  async endpoints(institutionId: string): Promise<EndpointView[]> {
    const r = await this.db.query<{ endpoint_id: string; url: string; event_types: OutboundEventType[]; created_at: string | Date; rotated_at: string | Date | null }>('select endpoint_id, url, event_types, created_at, rotated_at from notify.outbound_endpoint where institution_id = $1 and active order by created_at, endpoint_id', [institutionId]);
    return r.rows.map((e) => ({ endpointId: e.endpoint_id, url: e.url, eventTypes: e.event_types, createdAt: new Date(e.created_at).toISOString(), ...(e.rotated_at ? { rotatedAt: new Date(e.rotated_at).toISOString() } : {}) }));
  }

  /** True when the endpoint is a live one of this institution; another institution's reads as absent. */
  async owns(institutionId: string, endpointId: string): Promise<boolean> {
    return ((await this.db.query('select 1 from notify.outbound_endpoint where endpoint_id = $1 and institution_id = $2 and active', [endpointId, institutionId])).rowCount ?? 0) > 0;
  }

  /** Deactivates at the provider, then here (the table grants no delete, so `active` goes false). */
  async deleteEndpoint(institutionId: string, endpointId: string): Promise<boolean> {
    if (!(await this.owns(institutionId, endpointId))) return false;
    // The provider first: a failure leaves the endpoint live and the call retriable. An endpoint it does not have is already gone there.
    await this.port.deleteEndpoint(endpointId, `delete:${endpointId}`).catch((e: unknown) => {
      if (!isEvents(e, 'UNKNOWN_ENDPOINT')) throw toDomain(e);
    });
    const r = await this.db.query('update notify.outbound_endpoint set active = false where endpoint_id = $1 and institution_id = $2 and active', [endpointId, institutionId]);
    return (r.rowCount ?? 0) > 0;
  }
}

export interface WebhookHandlerDeps {
  svc: OutboundEventsService;
  flags: FeatureFlags;
  audit: AuditService;
  staffOf: StaffOf;
}

const strings = (v: unknown): string[] | undefined => (Array.isArray(v) && v.every((x) => typeof x === 'string') ? (v as string[]) : undefined);

export function webhookHandlers(d: WebhookHandlerDeps): Record<string, Handler> {
  const flagOn = async (): Promise<void> => {
    if (!(await d.flags.isOn(WEBHOOKS_FLAG))) throw new DomainError('FEATURE_OFF', 'Outbound webhooks are not enabled');
  };
  /** Active staff of this institution; `admin` only when asked. Another institution reads as not found. */
  const own = async (req: HttpRequest, admin: boolean) => {
    const { principal: p, staff } = await institutionStaff(req, d.staffOf);
    await flagOn();
    const institutionId = req.params['id'] ?? '';
    if (!staff || staff.institutionId !== institutionId) throw new DomainError('NOT_FOUND', 'Institution not found');
    if (admin && staff.role !== 'admin') throw new DomainError('FORBIDDEN', 'Only institution admins manage webhook endpoints');
    return { institutionId, partyId: p.partyId };
  };
  const secretBody = (ep: Endpoint & { rotatedAt?: string }) => ({ endpointId: ep.endpointId, url: ep.url, eventTypes: ep.eventTypes, secret: ep.secret, ...(ep.previousSecretValidUntil ? { previousSecretValidUntil: ep.previousSecretValidUntil } : {}), ...(ep.rotatedAt ? { rotatedAt: ep.rotatedAt } : {}) });
  return {
    createWebhookEndpoint: route(async (req) => {
      const { institutionId, partyId } = await own(req, true);
      const key = requireIdempotencyKey(req);
      const b = (req.body ?? {}) as Record<string, unknown>;
      const eventTypes = strings(b['eventTypes']);
      if (typeof b['url'] !== 'string' || !eventTypes?.length) throw new DomainError('VALIDATION_FAILED', 'url and eventTypes are required');
      const ep = await d.svc.createEndpoint({ institutionId, url: b['url'], eventTypes: eventTypes as OutboundEventType[], createdBy: partyId, idempotencyKey: key }, req.now);
      await d.audit.record({ actorId: partyId, actorRole: 'org_admin', action: 'institution.webhook.create', subject: ep.endpointId, reason: 'Webhook endpoint registered', payload: { institutionId, url: ep.url, eventTypes } }, req.now);
      return created(secretBody(ep));
    }),
    listWebhookEndpoints: route(async (req) => {
      const { institutionId } = await own(req, false);
      return ok({ items: await d.svc.endpoints(institutionId) });
    }),
    updateWebhookEndpoint: route(async (req) => {
      const { institutionId, partyId } = await own(req, true);
      const key = requireIdempotencyKey(req);
      const endpointId = req.params['endpointId'] ?? '';
      if (!(await d.svc.owns(institutionId, endpointId))) throw new DomainError('NOT_FOUND', 'Webhook endpoint not found');
      const b = (req.body ?? {}) as Record<string, unknown>;
      if (b['rotateSecret'] !== true) throw new DomainError('VALIDATION_FAILED', 'Only { "rotateSecret": true } is supported');
      const ep = await d.svc.rotateSecret(endpointId, req.now, key);
      await d.audit.record({ actorId: partyId, actorRole: 'org_admin', action: 'institution.webhook.rotate', subject: endpointId, reason: 'Webhook secret rotated', payload: { institutionId } }, req.now);
      return ok(secretBody(ep));
    }),
    deleteWebhookEndpoint: route(async (req) => {
      const { institutionId, partyId } = await own(req, true);
      const endpointId = req.params['endpointId'] ?? '';
      if (!(await d.svc.deleteEndpoint(institutionId, endpointId))) throw new DomainError('NOT_FOUND', 'Webhook endpoint not found');
      await d.audit.record({ actorId: partyId, actorRole: 'org_admin', action: 'institution.webhook.delete', subject: endpointId, reason: 'Webhook endpoint deleted', payload: { institutionId } }, req.now);
      return noContent();
    }),
    listWebhookDeliveries: route(async (req) => {
      const { institutionId } = await own(req, false);
      return ok({ items: await d.svc.messages(institutionId) });
    }),
    listAdminWebhookDeliveries: route(async (req) => {
      requireStaff(req, 'admin');
      await flagOn();
      return ok(await d.svc.adminDeliveries(deliveryFilter(req.query), req.query['cursor']));
    }),
    replayAdminWebhookDelivery: route(async (req) => {
      const p = requireStaff(req, 'admin');
      await flagOn();
      const key = requireIdempotencyKey(req);
      const messageId = req.params['id'] ?? '';
      const b = (req.body ?? {}) as Record<string, unknown>;
      if (typeof b['endpointId'] !== 'string') throw new DomainError('VALIDATION_FAILED', 'endpointId is required');
      const attempt = await d.svc.replay(messageId, b['endpointId'], p.partyId, req.now, key);
      await d.audit.record({ actorId: staffActor(p).partyId, actorRole: 'admin', action: 'ops.webhook.replay', subject: messageId, reason: 'Webhook delivery replayed', payload: { endpointId: b['endpointId'] } }, req.now);
      return ok(attempt);
    }),
  };
}
