// Durable auth-event outbox and its consumer (T-1127, REQ-AUTH-008). Every sign-in method (passkey, Apple/Google, staff SSO) emits
// `new_device_sign_in` here BEFORE it writes the device row: the event is an insert-only ops.auth_event row keyed by party and device,
// so a failure after the emit leaves the device unknown and the retry emits again (the key makes it one row), and a session can never
// exist without its event. The worker's `auth-event-deliver` sends each undelivered event to the member's OTHER devices through the
// notify port (category security, one idempotency key per event and device) and records one ops.auth_event_delivery row. A failed run
// records an ops.auth_event_attempt row with exponential backoff (1 minute doubling to 1 hour); the batch takes only due events, ordered by
// when they are due, so events that keep failing never hold back a newer one. After AUTH_EVENT_MAX_ATTEMPTS tries, or when an undelivered
// event leaves the 7-day window, a terminal attempt row stops it and `auth.alert_undelivered` is emitted (a ticket alarm).
// The event body holds no IdP claim: type, party, device id and time only (and, in the key, an added passkey's credential id, a changed
// sign-in method's provider and the id of the change, T-1917, or the id of a passkey's removal, T-2008).
// The alert's copy and channel are a messaging card; this slice pushes the security template to the devices that have a push token.
import { uuidv7, type Metrics } from '@zuz/domain';
import { NotifyError, type NotifyPort } from '@zuz/ports';
import { sha256Url } from '../crypto/hash.ts';
import type { Database, SqlClient } from '../db.ts';
import { memberLanguageWithin } from '../notify/language.ts';
import type { FederatedLinkProvider, IdentityRepository } from './repository.ts';

/** `changeId` is the id of the flow that added the link, or of the removal; `deviceId` the device that made the change. */
export type SignInMethodEvent = { type: 'sign_in_method_added' | 'sign_in_method_removed'; partyId: string; deviceId: string; at: string; provider: FederatedLinkProvider; changeId: string };

/** `changeId` is the id of the removal; `deviceId` the device that asked for it. It names neither the passkey nor the device that lost it. */
export type PasskeyRemovedEvent = { type: 'passkey_removed'; partyId: string; deviceId: string; at: string; changeId: string };

export type AuthEvent = { type: 'new_device_sign_in'; partyId: string; deviceId: string; at: string } | { type: 'passkey_added'; partyId: string; deviceId: string; at: string; credentialId: string } | PasskeyRemovedEvent | SignInMethodEvent;

/** Where a sign-in puts its event. `emit` resolves only once the event is durable; a replay of the same event is a no-op. */
export interface AuthEventSink {
  emit(event: AuthEvent): Promise<void>;
}

/** A new device alerts once per party and device; an added passkey once per credential; a removed passkey and a changed sign-in method once per change. */
export function authEventKey(e: AuthEvent): string {
  switch (e.type) {
    case 'new_device_sign_in':
      return `${e.type}:${e.partyId}:${e.deviceId}`;
    case 'passkey_added':
      return `${e.type}:${e.partyId}:${e.credentialId}`;
    case 'passkey_removed':
      return `${e.type}:${e.partyId}:${e.changeId}`;
    default:
      return `${e.type}:${e.partyId}:${e.provider}:${e.changeId}`;
  }
}

export const AUTH_EVENT_TEMPLATES: Readonly<Record<AuthEvent['type'], string>> = {
  new_device_sign_in: 'security.new_device_sign_in',
  passkey_added: 'security.passkey_added',
  passkey_removed: 'security.passkey_removed',
  sign_in_method_added: 'security.sign_in_method_added',
  sign_in_method_removed: 'security.sign_in_method_removed',
};
/** The kinds this release delivers; the events of any other are left for a worker that knows them (T-2008). */
const KNOWN_KINDS = Object.keys(AUTH_EVENT_TEMPLATES);
/** The consumer's cycle; a security alert goes out within a minute. */
export const AUTH_EVENT_CYCLE_MS = 30_000;
/** An event older than this is not sent any more: a week-old "new device" alert tells the member nothing they can still act on. */
export const AUTH_EVENT_WINDOW_MS = 7 * 86_400_000;
/** Tries before an event is given up (about two hours of backoff). */
export const AUTH_EVENT_MAX_ATTEMPTS = 8;
/** The wait after the n-th failed try: 1 minute, doubling, at most 1 hour. */
export const authEventBackoffMs = (attempt: number): number => Math.min(60_000 * 2 ** (attempt - 1), 3_600_000);
/**
 * The push key of an event names the device's token (a hash). A new-device or added-passkey event asked for before this time keeps the key it had, the
 * event and the device only, until it ends (T-2175). Such events have all left the window a week after it.
 */
const TOKEN_KEYS_FROM = Date.parse('2026-12-26T00:00:00Z');
/** How far behind the window the expiry check looks: an event that left it while the worker was down longer than this is not counted. */
const EXPIRY_LOOKBACK_MS = 86_400_000;

interface EventRow {
  id: string;
  key: string;
  type: AuthEvent['type'];
  party_id: string;
  device_id: string;
  occurred_at: string | Date;
}
const toEvent = (r: EventRow): AuthEvent => {
  const base = { partyId: r.party_id, deviceId: r.device_id, at: new Date(r.occurred_at).toISOString() };
  // What the row has no column for is kept in the key only (see authEventKey); a uuid and a provider have no colon.
  if (r.type === 'new_device_sign_in') return { type: r.type, ...base };
  const rest = r.key.split(':').slice(2);
  if (r.type === 'passkey_added') return { type: r.type, ...base, credentialId: rest.join(':') };
  if (r.type === 'passkey_removed') return { type: r.type, ...base, changeId: rest.join(':') };
  return { type: r.type, ...base, provider: rest[0] as FederatedLinkProvider, changeId: rest.slice(1).join(':') };
};

/** The production sink: one insert per event, `on conflict (key) do nothing`. */
export class AuthEventOutbox implements AuthEventSink {
  private readonly db: SqlClient;
  constructor(db: SqlClient) {
    this.db = db;
  }

  async emit(e: AuthEvent): Promise<void> {
    await this.db.query('insert into ops.auth_event (id, key, type, party_id, device_id, occurred_at) values ($1, $2, $3, $4, $5, $6) on conflict (key) do nothing', [uuidv7(), authEventKey(e), e.type, e.partyId, e.deviceId, e.at]);
  }

  /** A party's events in time order (support and tests). */
  async list(partyId: string): Promise<AuthEvent[]> {
    const r = await this.db.query<EventRow>('select id, key, type, party_id, device_id, occurred_at from ops.auth_event where party_id = $1 order by occurred_at, created_at', [partyId]);
    return r.rows.map(toEvent);
  }
}

/** A unit-test sink with the outbox's key semantics. Never wired in the app: it keeps nothing across a restart. */
export class MemoryAuthEvents implements AuthEventSink {
  readonly items: AuthEvent[] = [];
  private readonly keys = new Set<string>();
  async emit(e: AuthEvent): Promise<void> {
    const key = authEventKey(e);
    if (this.keys.has(key)) return;
    this.keys.add(key);
    this.items.push(e);
  }
}

export interface AuthEventDeliveryDeps {
  db: Database;
  identity: Pick<IdentityRepository, 'listDevices'>;
  /** Resolved per run, so a binding that fails to build fails only this job. */
  notify: () => NotifyPort;
  clock: { now(): Date };
  /** `auth.alert_undelivered` per event given up or expired. */
  metrics: Pick<Metrics, 'put'>;
}

export interface AuthEventDeliveryResult {
  delivered: number;
  failed: number;
  /** Events stopped for good in this run: the last try failed, or the event left the window undelivered. */
  gaveUp: number;
  expired: number;
  /** Events in the window of a kind this release does not know: neither sent nor marked, and still due. */
  unknown: number;
  /** Error class names only, never a message (it may carry a recipient). */
  errorClasses: string[];
}

/** A `failed` delivery result the provider may turn into a send on a later try. */
const TRANSIENT_FAILURES: readonly string[] = ['RATE_LIMITED', 'PROVIDER_UNAVAILABLE'];

/** At least one device answered a transient `failed` result: the event is retried with backoff (the class name is what the attempt row keeps). */
export class TransientDeliveryError extends Error {
  constructor() {
    super('A device answered a transient delivery failure');
    this.name = 'TransientDeliveryError';
  }
}

/** A recipient the provider will never take: skipped, not retried. */
const permanent = (e: unknown): boolean => e instanceof NotifyError && (e.code === 'VALIDATION_FAILED' || e.code === 'UNSUPPORTED_CHANNEL');

export class AuthEventDelivery {
  private readonly d: AuthEventDeliveryDeps;
  constructor(deps: AuthEventDeliveryDeps) {
    this.d = deps;
  }

  /**
   * Stops the events that left the window undelivered, then delivers up to `limit` due events, the longest-due first (at least once; the
   * notify key makes a resend to a device a no-op). An event is due when it has no attempt yet (due at occurred_at) or its last attempt's
   * next_at has passed; a terminal attempt (next_at null) is never due. An event of a kind this release does not know is counted and left as it
   * is, outside the limit, so a newer worker delivers it.
   */
  async run(limit = 100): Promise<AuthEventDeliveryResult> {
    const now = this.d.clock.now();
    const windowStart = new Date(now.getTime() - AUTH_EVENT_WINDOW_MS);
    const out: AuthEventDeliveryResult = { delivered: 0, failed: 0, gaveUp: 0, expired: 0, unknown: 0, errorClasses: [] };
    out.expired = await this.expire(windowStart, now);
    const unknown = await this.d.db.query<{ n: number }>(
      `select count(*)::int as n from ops.auth_event e where e.occurred_at > $1 and e.type <> all($2::text[])
         and not exists (select 1 from ops.auth_event_delivery d where d.event_id = e.id)`,
      [windowStart.toISOString(), KNOWN_KINDS],
    );
    out.unknown = unknown.rows[0]!.n;
    const rows = await this.d.db.query<EventRow & { attempts: number }>(
      `select e.id, e.key, e.type, e.party_id, e.device_id, e.occurred_at, coalesce(a.attempt, 0) as attempts
       from ops.auth_event e
       left join lateral (select t.attempt, t.next_at from ops.auth_event_attempt t where t.event_id = e.id order by t.attempt desc limit 1) a on true
       where e.occurred_at > $1 and e.type = any($4::text[])
         and not exists (select 1 from ops.auth_event_delivery d where d.event_id = e.id)
         and (a.attempt is null or a.next_at is not null)
         and coalesce(a.next_at, e.occurred_at) <= $2
       order by coalesce(a.next_at, e.occurred_at), e.id limit $3`,
      [windowStart.toISOString(), now.toISOString(), limit, KNOWN_KINDS],
    );
    for (const row of rows.rows) {
      try {
        const recipients = await this.deliver(row.id, toEvent(row), Number(row.attempts));
        await this.d.db.query('insert into ops.auth_event_delivery (event_id, recipients, delivered_at) values ($1, $2, $3) on conflict (event_id) do nothing', [row.id, recipients, this.d.clock.now().toISOString()]);
        out.delivered += 1;
      } catch (e) {
        out.failed += 1;
        const cls = e instanceof Error ? e.name : typeof e;
        if (!out.errorClasses.includes(cls)) out.errorClasses.push(cls);
        const attempt = Number(row.attempts) + 1;
        const last = attempt >= AUTH_EVENT_MAX_ATTEMPTS;
        const at = this.d.clock.now();
        await this.d.db.query('insert into ops.auth_event_attempt (event_id, attempt, error_class, next_at, at) values ($1, $2, $3, $4, $5) on conflict do nothing', [
          row.id,
          attempt,
          last ? 'gave_up' : cls,
          last ? null : new Date(at.getTime() + authEventBackoffMs(attempt)).toISOString(),
          at.toISOString(),
        ]);
        if (last) {
          out.gaveUp += 1;
          this.d.metrics.put({ 'auth.alert_undelivered': 1 });
        }
      }
    }
    return out;
  }

  /** Writes a terminal `expired` attempt for each event that left the window in the last day undelivered and not stopped; one metric each. */
  private async expire(windowStart: Date, now: Date): Promise<number> {
    const r = await this.d.db.query(
      `insert into ops.auth_event_attempt (event_id, attempt, error_class, next_at, at)
       select e.id, coalesce((select max(t.attempt) from ops.auth_event_attempt t where t.event_id = e.id), 0) + 1, 'expired', null, $3
       from ops.auth_event e
       where e.occurred_at <= $1 and e.occurred_at > $2
         and not exists (select 1 from ops.auth_event_delivery d where d.event_id = e.id)
         and not exists (select 1 from ops.auth_event_attempt t where t.event_id = e.id and t.next_at is null)
       on conflict do nothing`,
      [windowStart.toISOString(), new Date(windowStart.getTime() - EXPIRY_LOOKBACK_MS).toISOString(), now.toISOString()],
    );
    if (r.rowCount > 0) this.d.metrics.put({ 'auth.alert_undelivered': r.rowCount });
    return r.rowCount;
  }

  /**
   * Sends the alert to every other device of the member with a push token; the device that signed in is never told about itself. A changed
   * sign-in method (T-1917) and a removed passkey (T-2008) go to every device with a push token.
   * Returns the number of devices the provider accepted.
   * - A thrown error (the provider unreachable) fails the whole event, which is retried with backoff.
   * - A `failed` result with RATE_LIMITED or PROVIDER_UNAVAILABLE is transient: the other devices are still tried, then the event fails
   *   (TransientDeliveryError) and is retried with backoff.
   * - Any other `failed` result (INVALID_RECIPIENT, UNSUBSCRIBED) is that device's final answer: not counted, not retried.
   * Keys: the port is idempotent by key, so a device is first asked under `auth-event:{event}:{device hash}:{token hash}` (see
   * `TOKEN_KEYS_FROM`); a device already sent answers its cached result and is not alerted again, and one with a new token is asked anew. Only a device whose answer under that key is a transient failure is asked again, under
   * `…:r1`, then `…:r2`, up to the number of tries already recorded, stopping at the first answer that is not transient. Each suffix is used
   * at most once per device: a device that succeeded under `…:r1` answers that cached success on every later try and never gets a second alert.
   */
  private async deliver(eventId: string, e: AuthEvent, priorAttempts: number): Promise<number> {
    const port = this.d.notify();
    const method = e.type === 'sign_in_method_added' || e.type === 'sign_in_method_removed';
    const everyDevice = method || e.type === 'passkey_removed';
    const byToken = everyDevice || Date.parse(e.at) >= TOKEN_KEYS_FROM;
    const targets = (await this.d.identity.listDevices(e.partyId)).filter((d) => (everyDevice || d.deviceId !== e.deviceId) && d.pushToken);
    const locale = targets.length ? await memberLanguageWithin(this.d.db, e.partyId) : 'en';
    let sent = 0;
    let transient = false;
    for (const t of targets) {
      // The adapter answers a repeated key from its store, and that answer belongs to one token.
      const base = `auth-event:${eventId}:${sha256Url(t.deviceId).slice(0, 22)}${byToken ? `:${sha256Url(t.pushToken!).slice(0, 16)}` : ''}`;
      const message = { channel: 'push' as const, to: t.pushToken!, template: AUTH_EVENT_TEMPLATES[e.type], locale, data: method ? { provider: e.provider, at: e.at } : { at: e.at }, category: 'security' as const };
      try {
        let outcome: 'sent' | 'final' | 'transient' = 'transient';
        for (let suffix = 0; suffix <= priorAttempts && outcome === 'transient'; suffix += 1) {
          const delivery = await port.send(message, suffix === 0 ? base : `${base}:r${suffix}`);
          outcome = delivery.status !== 'failed' ? 'sent' : TRANSIENT_FAILURES.includes(delivery.failureCode ?? '') ? 'transient' : 'final';
        }
        if (outcome === 'sent') sent += 1;
        if (outcome === 'transient') transient = true;
      } catch (err) {
        if (!permanent(err)) throw err;
      }
    }
    if (transient) throw new TransientDeliveryError();
    return sent;
  }
}
