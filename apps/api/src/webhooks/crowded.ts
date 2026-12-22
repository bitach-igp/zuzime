// Crowded webhook receiver (T-0649, REQ-INS-025): POST /webhooks/crowded (also /v1/webhooks/crowded), behind
// institutions.usBanking. Crowded sends events in batches, signed over the raw bytes, at least once and in any order.
//
//   flags off               -> 503 PROVIDER_UNAVAILABLE with Retry-After, nothing read or stored (T-1928: the sender retries a 503 and not a
//                              404; the route is open when institutions.usBanking OR wallet.enabled is on)
//   signature not valid     -> 401, one row in ops.inbound_rejected (a hash, never the body); claims no event id
//   signature valid         -> every event in the batch is stored in ops.inbound_event as (crowded, eventId); a repeat is a
//                              no-op; the answer is 200 straight away. Nothing is re-read here: the worker's webhook-replay
//                              job calls `process` for the rows still unprocessed (RUN-05).
//
// `process` treats an event as a HINT. It takes from the body only which object the event is about, then asks the provider
// for that object's current state through the port and hands only that state to the card that owns the object (T-0650 the
// application, T-0652 collected payments, T-0653 ACH). An older event arriving after a newer one therefore changes nothing:
// both re-read the same current state. Event bodies are untrusted text: stored as JSON, never interpreted.
import { createHash } from 'node:crypto';
import { crowdedHeaderValue, crowdedRef, CROWDED_SIGNATURE_HEADER, verifyCrowdedSignature } from '@zuz/adapters';
import { DomainError } from '@zuz/domain';
import { subAccountRef, type AchStatus, type ApplicationStatus, type InstitutionBankingPort } from '@zuz/ports';
import type { FeatureFlags } from '../billing/capabilities.ts';
import type { Database } from '../db.ts';
import { PROJECTION_ACCOUNT_PREFIX, PROJECTION_ACCOUNT_REF, PROJECTION_FLAG, type ProjectionService } from '../ledger/projection.ts';
import { PROJECTION_CARD_FLAG } from '../ledger/projection-cards.ts';
import { entityOf } from '../ops/external-ref.ts';
import { SUBACCOUNT_REF } from '../wallet/sub-accounts.ts';
import { HttpError, ok, route, type Handler, type HttpRequest } from '../http.ts';
import type { InboundEvent, InboundEventStore } from './store.ts';
import type { WebhookVerifier } from './verify.ts';

export const CROWDED_PROVIDER = 'crowded';
export const CROWDED_FLAG = 'institutions.usBanking';
/** A member-chapter payment event is a wallet load (T-0703); the route is open for it when this flag is on. */
export const CROWDED_WALLET_FLAG = 'wallet.enabled';
/** The `Retry-After` of the closed route, in seconds. The sender keeps its own back-off for about two days. */
export const CLOSED_RETRY_AFTER_SECONDS = 300;
/** More events than this in one delivery is refused whole (nothing stored). */
export const MAX_BATCH = 500;

/** What the cards that own each object do with the provider's CURRENT state. Absent means the event is stored and nothing more. */
export interface CrowdedHandlers {
  /** An application event: the entity's application, as the provider says it is now. */
  application?(entityRef: string, status: ApplicationStatus): Promise<void>;
  /** An ACH event: the payment's status, as the provider says it is now. */
  ach?(paymentRef: string, status: AchStatus): Promise<void>;
  /** A collection, payment, intent or refund event: this entity's collected payments changed, so read them with `collectPayments`. */
  collected?(entityRef: string): Promise<void>;
  /**
   * A `collect.payment.*` event of the platform member chapter (T-0703): a hosted load's payment. `paymentRef` is
   * `crowded:<chapter>:<payment>`; `intentRef` is the same for the intent when the event names one. The handler re-reads the load
   * through the funding port and moves the transfer; it never takes a status from the event.
   */
  funding?(chapterId: string, paymentRef: string, intentRef?: string): Promise<void>;
  /**
   * A `finance.transaction.created` event (T-1439): the projection account it is about (found by chapter and account id, nothing else taken
   * from the body). The handler re-lists that account's recent window; it never receives an amount, direction or title.
   */
  projection?(accountId: string, now: Date): Promise<void>;
  /**
   * A `finance.authorization.*` event (T-1446): the card it is about, as the card ref `k:<chapter>:<card>` built from the event's own chapter and
   * `data.cardId`. The handler re-lists `[receivedAt - 15 minutes, now)`, so a hint replayed late still covers its own authorization; it never
   * receives an amount, merchant or decline reason.
   */
  authorization?(cardRef: string, now: Date, receivedAt: Date): Promise<void>;
}

export interface CrowdedWebhookDeps {
  store: InboundEventStore;
  flags: FeatureFlags;
  /** The endpoint secret and, during a rotation, the previous one. Read on every delivery; none configured means 401. */
  secrets: () => readonly string[];
  /** Resolved when an event is processed, so an API without the capability still boots. */
  port: () => InstitutionBankingPort;
  handlers?: CrowdedHandlers;
  /** The platform member chapter at Crowded, where hosted loads are collected (injected by T-0709). None: every payment event is an institution one. */
  memberChapterId?: string;
  /**
   * Is this chapter a member's sub-account of ours (T-0757)? Answered from ops.external_ref (`subAccountChapters`). Absent: only
   * `memberChapterId` is a member chapter. The answer is cached for `CHAPTER_CACHE_MS`, so a burst of events costs one query per chapter.
   */
  isMemberChapter?(chapterId: string): Promise<boolean>;
  /** The projection account bound to this per-diem account ref (`d:<chapter>:<account>`), if any (T-1439; `projectionAccountLookup`). */
  projectionAccountOf?(accountRef: string): Promise<string | undefined>;
  /**
   * Does a transfer own this hosted-load ref (`crowded:<chapter>:<intent>`, `ops.external_ref`, T-1457)? Asked for a `collect.payment.*` event
   * of a chapter that is not a member chapter. Absent: no event is routed by link.
   */
  isLinkedLoad?(intentRef: string): Promise<boolean>;
  /** The instant handed to the projection handler. Absent: the wall clock. */
  now?: () => Date;
}

/** A transaction hint re-lists from this far before the account's cursor: the bank shows a row a few seconds after the move (probe 2026-12-06). A constant, not configuration. */
export const PROJECTION_OVERLAP_MS = 15 * 60_000;
/** A cursor older than this means the account is still catching up on its history (or has not listed for a month): T-1440's backfill owns that, a hint does nothing. */
export const PROJECTION_CATCH_UP_MS = 31 * 24 * 60 * 60_000;

/** The projection account whose `ops.external_ref` names this per-diem account ref, under the member-account provider. */
export function projectionAccountLookup(db: Database, provider: string): (accountRef: string) => Promise<string | undefined> {
  return (accountRef) => entityOf(db, PROJECTION_ACCOUNT_REF, provider, `${PROJECTION_ACCOUNT_PREFIX}${accountRef}`);
}

/**
 * The `projection` handler: one account's window `[cursor - 15 minutes, now)` through T-1437's `ingestWindow`. No cursor, or a cursor older than
 * 31 days: nothing (T-1440's backfill lists the history). A throw is the caller's: the row stays unprocessed for the replay job.
 */
export function projectionHint(db: Database, service: ProjectionService): NonNullable<CrowdedHandlers['projection']> {
  return async (accountId, now) => {
    const r = await db.query<{ listed_through: Date | string }>('select listed_through from ops.projection_cursor where account_id = $1', [accountId]);
    if (!r.rows[0]) return;
    const through = new Date(r.rows[0].listed_through).getTime();
    const from = new Date(through - PROJECTION_OVERLAP_MS);
    if (through < now.getTime() - PROJECTION_CATCH_UP_MS || from.getTime() >= now.getTime()) return;
    try {
      await service.ingestWindow({ accountId, from, to: now, now });
    } catch (e) {
      // A flag turned off between the check and the call: the hint is dropped like any other while the projection is off.
      if (!(e instanceof DomainError && e.code === 'FEATURE_OFF')) throw e;
    }
  };
}

/** How long a chapter's answer is kept: long enough for one replay pass over a batch, short enough that a new sub-account is seen at once. */
export const CHAPTER_CACHE_MS = 10_000;

/**
 * The `ops.external_ref` side of the sub-account dispatch (T-0757). A chapter is a member's when a `funding_subaccount` ref of the
 * funding provider reads exactly `s:<chapter>` (`subAccountRef`, T-0762); equality on the whole ref is the chapter boundary, so `s:ab1` is not chapter `ab`,
 * and a chapter with no ref (the nonprofit's own included) is not a member chapter. No pattern matching: the chapter id is compared as text.
 */
export function subAccountChapters(db: Database, provider: string): { isMemberChapter(chapterId: string): Promise<boolean> } {
  const match = `r.entity_type = $1 and r.provider = $2 and r.external_id = $3`;
  return {
    async isMemberChapter(chapterId) {
      const r = await db.query(`select 1 from ops.external_ref r where ${match} limit 1`, [SUBACCOUNT_REF, provider, subAccountRef(chapterId)]);
      return r.rows.length > 0;
    },
  };
}

/** The generic `/hooks/crowded` route must never accept a Crowded delivery: this verifier refuses everything. */
export const refuseAllVerifier: WebhookVerifier = { verify: () => ({ ok: false, eventId: '', payload: null, reason: 'Crowded deliveries go to /webhooks/crowded' }) };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const idOf = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : typeof v === 'number' && Number.isFinite(v) ? String(v) : undefined);

/**
 * What an event type is about. `payment` and `collected` (a collection, intent or refund) are the collected-payment families; `collect`
 * is any other `collect.*` type (a near-miss such as `collect.paymentx.created` included): it is never an institution event, but a
 * member chapter's still keeps it out of the institution path. `other` is everything we do not handle.
 */
export type CrowdedEventKind = 'application' | 'ach' | 'payment' | 'collected' | 'collect' | 'other';

export function classifyCrowdedEvent(type: string): CrowdedEventKind {
  if (type.startsWith('finance.application.')) return 'application';
  if (type.startsWith('finance.ach_payment.')) return 'ach';
  if (!type.startsWith('collect.')) return 'other';
  if (type.startsWith('collect.payment.')) return 'payment';
  return /^collect\.(collection|intent|refund)\./.test(type) ? 'collected' : 'collect';
}

/** `finance.transaction.created` is the projection's hint (T-1439). Kept apart from `classifyCrowdedEvent`, whose table is pinned by crowded.test.ts. */
export const isCrowdedTransactionEvent = (type: string): boolean => type === 'finance.transaction.created';

/** `finance.authorization.*` (created, amount_changed, canceled, declined) is the card projection's hint (T-1446). Kept apart from `classifyCrowdedEvent` for the same reason as the transaction event. */
export const isCrowdedAuthorizationEvent = (type: string): boolean => type.startsWith('finance.authorization.');

/** A Crowded id as it may appear in a ref: the adapter's own shape for a ref part, so a path or a pattern never gets through. */
const refPart = (v: unknown): string | undefined => {
  const id = idOf(v);
  return id !== undefined && /^[A-Za-z0-9_-]{1,64}$/.test(id) ? id : undefined;
};

export class CrowdedWebhook {
  private readonly d: CrowdedWebhookDeps;
  private readonly members = new Map<string, { member: boolean; at: number }>();
  constructor(deps: CrowdedWebhookDeps) {
    this.d = deps;
  }

  handler(): Handler {
    return route(async (req: HttpRequest) => {
      // Closed: a retryable answer, before anything of the request is looked at (T-1928). A flag store that fails throws, a 5xx too.
      if (!(await this.d.flags.isOn(CROWDED_FLAG)) && !(await this.d.flags.isOn(CROWDED_WALLET_FLAG))) {
        throw new HttpError(503, 'PROVIDER_UNAVAILABLE', 'US banking is not available', { 'retry-after': String(CLOSED_RETRY_AFTER_SECONDS) });
      }
      // The bytes as received are what is signed (the server keeps them; a caller with only the string gets its UTF-8). A
      // re-serialised body is not them, so there is no fallback to req.body. Nothing is parsed until the signature holds.
      const bytes = req.rawBytes ?? (typeof req.rawBody === 'string' ? Buffer.from(req.rawBody, 'utf8') : undefined);
      if (!bytes) throw new DomainError('VALIDATION_FAILED', 'The raw body is required');
      const failure = verifyCrowdedSignature({ header: crowdedHeaderValue(req.headers, CROWDED_SIGNATURE_HEADER), rawBody: bytes, secrets: this.d.secrets() });
      if (failure) {
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        await this.d.store.record({ provider: CROWDED_PROVIDER, eventId: `rejected-${sha256.slice(0, 32)}`, signatureOk: false, payload: { reason: failure, bytes: bytes.byteLength, sha256 }, receivedAt: req.now, reason: failure });
        throw new HttpError(401, 'invalid_signature', 'Webhook signature could not be verified');
      }
      const events = parseBatch(Buffer.from(bytes).toString('utf8'));
      let stored = 0;
      for (const e of events) {
        const { duplicate } = await this.d.store.record({ provider: CROWDED_PROVIDER, eventId: e.eventId, signatureOk: true, payload: e.event, receivedAt: req.now });
        if (!duplicate) stored += 1;
      }
      return ok({ received: events.length, stored, duplicates: events.length - stored });
    });
  }

  /** The platform member chapter, or a chapter the lookup knows as a member's sub-account (cached per chapter for a short window). */
  private async isMemberChapter(chapter: string): Promise<boolean> {
    if (this.d.memberChapterId !== undefined && chapter === this.d.memberChapterId) return true;
    const lookup = this.d.isMemberChapter;
    if (!lookup) return false;
    const at = Date.now();
    const hit = this.members.get(chapter);
    if (hit && at - hit.at < CHAPTER_CACHE_MS && at >= hit.at) return hit.member;
    const member = await lookup.call(this.d, chapter);
    if (this.members.size >= 1000) this.members.clear();
    this.members.set(chapter, { member, at });
    return member;
  }

  /**
   * A transaction event is a HINT (T-1439, owner decision R4): only `context.chapterId` and `data.accountId` are taken, as ids; the amount,
   * direction, title and summary are never read. Projection off, no handler, an id of another shape, or no projection account for that
   * chapter and account: stored and done. The window is listed by the handler through the port.
   */
  private async onTransaction(ctx: Record<string, unknown>, data: Record<string, unknown>): Promise<void> {
    const handler = this.d.handlers?.projection;
    const lookup = this.d.projectionAccountOf;
    if (!handler || !lookup || !(await this.d.flags.isOn(PROJECTION_FLAG))) return;
    const chapter = refPart(ctx['chapterId']);
    const account = refPart(data['accountId']);
    if (!chapter || !account) return;
    // `d:<chapter>:<account>` is the per-diem account ref of the Crowded adapter; the chapter in the ref is the event's own, so an account id of another chapter finds nothing.
    const accountId = await lookup.call(this.d, `d:${chapter}:${account}`);
    if (accountId) await handler(accountId, (this.d.now ?? (() => new Date()))());
  }

  /**
   * An authorization event is a HINT (T-1446): only `context.chapterId` and `data.cardId` are taken, as ids; the amount, merchant and decline
   * reason are never read. Either flag off, no handler, or an id of another shape: stored and done. `k:<chapter>:<card>` is the card ref of the
   * Crowded adapter, built from the event's own chapter, so a card id of another chapter finds nothing.
   */
  private async onAuthorization(ctx: Record<string, unknown>, data: Record<string, unknown>, receivedAt: string): Promise<void> {
    const handler = this.d.handlers?.authorization;
    if (!handler || !(await this.d.flags.isOn(PROJECTION_FLAG)) || !(await this.d.flags.isOn(PROJECTION_CARD_FLAG))) return;
    const chapter = refPart(ctx['chapterId']);
    const card = refPart(data['cardId']);
    if (!chapter || !card) return;
    const now = (this.d.now ?? (() => new Date()))();
    const received = new Date(receivedAt);
    // T-1439's rule: an event older than 31 days is done, not clamped (the listing's history is T-1459's sweep and T-1440's backfill, not a hint's).
    if (received.getTime() < now.getTime() - PROJECTION_CATCH_UP_MS) return;
    await handler(`k:${chapter}:${card}`, now, Number.isNaN(received.getTime()) || received.getTime() > now.getTime() ? now : received);
  }

  /** Re-reads the object the event is about and hands the provider's current state to its card. Throws are recorded and retried by replay. */
  async process(event: InboundEvent): Promise<void> {
    const e = isRecord(event.payload) ? event.payload : {};
    const type = typeof e['eventType'] === 'string' ? e['eventType'] : '';
    const ctx = isRecord(e['context']) ? e['context'] : {};
    const data = isRecord(e['data']) ? e['data'] : {};
    if (isCrowdedTransactionEvent(type)) return this.onTransaction(ctx, data);
    if (isCrowdedAuthorizationEvent(type)) return this.onAuthorization(ctx, data, event.receivedAt);
    const chapter = idOf(ctx['chapterId']) ?? idOf(data['chapterId']);
    if (!chapter) return; // nothing to re-read: stored, and that is all
    const h = this.d.handlers ?? {};
    const kind = classifyCrowdedEvent(type);
    // A hosted load's payment: a member chapter's `collect.payment.*` events (the platform member chapter, or a member's own sub-account
    // chapter, T-0757) belong to the wallet, never to the institution path. The refs are built from the event's own chapter, so one
    // member's event can only name that member's loads.
    if ((kind === 'payment' || kind === 'collected' || kind === 'collect') && (await this.isMemberChapter(chapter))) {
      if (kind !== 'payment') return; // collections, intents and refunds of the member chapter: stored and ignored
      // Flag off: this throws, the row stays unprocessed and the replay job applies it once the wallet is on.
      if (!(await this.d.flags.isOn(CROWDED_WALLET_FLAG))) throw new DomainError('FEATURE_OFF', 'The wallet is not enabled');
      const payment = idOf(data['paymentId']) ?? idOf(data['id']);
      const intent = idOf(data['intentId']);
      if (payment && h.funding) await h.funding(chapter, crowdedRef('crowded', chapter, payment), intent ? crowdedRef('crowded', chapter, intent) : undefined);
      return;
    }
    // T-1457: an institution chapter's payment event whose intent a transfer owns is a hosted load's too. The link decides, on the event's own
    // chapter (so another chapter naming this intent asks for a ref no transfer owns); fee items and unlinked intents fall through.
    if (kind === 'payment' && this.d.isLinkedLoad) {
      const intentId = refPart(data['intentId']);
      if (intentId !== undefined) {
        const intentRef = crowdedRef('crowded', chapter, intentId);
        if (await this.d.isLinkedLoad(intentRef)) {
          if (!(await this.d.flags.isOn(CROWDED_WALLET_FLAG))) throw new DomainError('FEATURE_OFF', 'The wallet is not enabled');
          const payment = idOf(data['paymentId']) ?? idOf(data['id']);
          if (payment && h.funding) await h.funding(chapter, crowdedRef('crowded', chapter, payment), intentRef);
          return;
        }
      }
    }
    // Everything else is the institution path. With only the wallet flag on, such an event is kept unprocessed until US banking is.
    if (kind !== 'collect' && kind !== 'other' && !(await this.d.flags.isOn(CROWDED_FLAG))) throw new DomainError('FEATURE_OFF', 'US banking is not available');
    if (kind === 'application') {
      if (h.application) await h.application(chapter, await this.d.port().applicationStatus(chapter));
    } else if (kind === 'ach') {
      const payment = idOf(data['id']) ?? idOf(data['paymentId']);
      if (payment && h.ach) {
        const paymentRef = crowdedRef(chapter, payment);
        await h.ach(paymentRef, await this.d.port().achStatus(paymentRef));
      }
    } else if (kind === 'payment' || kind === 'collected') {
      if (h.collected) await h.collected(chapter);
    }
    // Anything else (platform.*, finance.transaction.created, wires, event types we do not know yet) is stored and ignored.
  }
}

/** One event larger than this is refused with its batch: a stored event is data, not a file. */
export const MAX_EVENT_BYTES = 64 * 1024;

/** The events of a signed delivery, or a 400 for the whole thing: a batch is accepted whole or not at all. */
function parseBatch(rawBody: string): { eventId: string; event: Record<string, unknown> }[] {
  let b: unknown;
  try {
    // A byte-order mark is the sender's choice and the signature already holds: it is not part of the JSON.
    b = JSON.parse(rawBody.charCodeAt(0) === 0xfeff ? rawBody.slice(1) : rawBody);
  } catch {
    throw new DomainError('VALIDATION_FAILED', 'The body is not JSON');
  }
  if (!isRecord(b) || !Array.isArray(b['events']) || b['events'].length === 0 || b['events'].length > MAX_BATCH) {
    throw new DomainError('VALIDATION_FAILED', `A delivery carries 1 to ${MAX_BATCH} events`);
  }
  return b['events'].map((e: unknown) => {
    if (!isRecord(e) || typeof e['eventId'] !== 'string' || e['eventId'] === '' || e['eventId'].length > 200 || typeof e['eventType'] !== 'string' || e['eventType'].length > 200) {
      throw new DomainError('VALIDATION_FAILED', 'Every event needs an eventId and an eventType');
    }
    // Postgres refuses a NUL in text and in jsonb, on every retry: a batch holding one would block the events behind it for ever.
    const text = JSON.stringify(e);
    if (text.includes('\\u0000')) throw new DomainError('VALIDATION_FAILED', 'An event holds a NUL character');
    if (Buffer.byteLength(text) > MAX_EVENT_BYTES) throw new DomainError('VALIDATION_FAILED', 'An event is too large');
    return { eventId: e['eventId'], event: e };
  });
}
