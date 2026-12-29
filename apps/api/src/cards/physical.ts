// Physical cards (T-0407, REQ-CRD-009): order to a US or Israeli address, track the shipment, activate
// in-app with the last four digits under a fresh step-up, and set the PIN at the processor. We record
// the card like any other (cards.card, status inactive until activation) and keep nothing about the
// shipment or the PIN: the address goes to the processor once, tracking and the activation stamp are
// read back from it, and the PIN is set inside the processor's SDK so it never reaches this API.
// A card ordered after the last one was closed has that card's controls and funder locks (T-2241); card limits count its spend (jit.ts).
// A first physical card has the controls and funder locks of the member's virtual card issued last, open or closed (T-2260).
import { createHash } from 'node:crypto';
import { DomainError, uuidv7 } from '@zuz/domain';
import { CardIssuingError, DEFAULT_SHIP_TO_COUNTRIES, type Card, type CardIssuingPort, type CardShipTo } from '@zuz/ports';
import { assertNotRestricted } from '../auth/recovery.ts';
import type { FeatureFlags } from '../billing/capabilities.ts';
import type { Database } from '../db.ts';
import type { KycService } from '../kyc/service.ts';
import { provisionPendingAccounts } from '../ledger/accounts.ts';
import { getMarker, putMarker } from '../ops/workflow-marker.ts';
import { controlsFromWire, controlsToWire, DEFAULT_VIRTUAL_CONTROLS, issuerRefusal, issueWorkflowId, type Caller, type CardService, type CardView, type WireControls } from './service.ts';

export const PHYSICAL_FLAG = 'card.physical';
/** last_event_id marker on tokens deleted because the card was closed (lost, stolen, damaged). */
export const CLOSE_MARKER = 'card.closed';
export type CloseReason = 'lost' | 'stolen' | 'damaged' | 'other';
/**
 * One order per place: `place` is the number of the member's physical card, closed ones counted. Earlier rows end in their request's
 * idempotency key instead, which is at least 8 characters and so never reads as a place.
 */
export const physicalWorkflowId = (partyId: string, place: number | string): string => `card-physical:${partyId}:${place}`;
/** The workflow marker that keeps which place a request's key ordered (subject: the member). It holds a hash of the key and the place. */
const keyMarker = (idempotencyKey: string): string => `card_physical_key:${createHash('sha256').update(idempotencyKey).digest('hex')}`;

/** The workflow marker that keeps what a first order copies (subject: the member, seq: the place), so every try for the place sends the same. */
const SEED_MARKER = 'card_physical_seed';
/** What a new physical card starts with. */
interface Seed {
  controls: WireControls;
  locked: string[];
}

export type ShipTo = CardShipTo;

export interface Shipping {
  trackingUrl?: string;
  activatedAt?: string;
  /** The PIN is set at the processor during activation; we record only that it was. */
  pinSet: boolean;
}

export type PhysicalCardView = CardView & { shipping?: Shipping };

const LAST4 = /^\d{4}$/;
const text = (v: unknown, what: string, max: number, required = true): string | undefined => {
  if (v === undefined || v === null || v === '') {
    if (required) throw new DomainError('VALIDATION_FAILED', `shipTo.${what} is required`);
    return undefined;
  }
  if (typeof v !== 'string' || v.trim().length === 0 || v.length > max) throw new DomainError('VALIDATION_FAILED', `shipTo.${what} must be text up to ${max} characters`);
  return v.trim();
};

/** Validates the address the member typed; the API forwards it to the processor and never stores it. */
export function parseShipTo(input: unknown): ShipTo {
  const b = (input ?? {}) as Record<string, unknown>;
  if (b['country'] !== 'US' && b['country'] !== 'IL') throw new DomainError('VALIDATION_FAILED', 'shipTo.country must be US or IL');
  const line2 = text(b['line2'], 'line2', 120, false);
  const region = text(b['region'], 'region', 60, b['country'] === 'US');
  return {
    name: text(b['name'], 'name', 120)!,
    line1: text(b['line1'], 'line1', 120)!,
    ...(line2 ? { line2 } : {}),
    city: text(b['city'], 'city', 80)!,
    ...(region ? { region } : {}),
    postalCode: text(b['postalCode'], 'postalCode', 16)!,
    country: b['country'],
  };
}

interface Row {
  id: string;
  party_id: string;
  processor_card_id: string;
  type: 'virtual' | 'physical';
  status: 'inactive' | 'active' | 'frozen' | 'closed';
  workflow_id: string;
  controls: WireControls;
  locked_by_funder: string[];
}

export class PhysicalCardService {
  private readonly db: Database;
  private readonly port: CardIssuingPort;
  private readonly kyc: KycService;
  private readonly cards: CardService;
  private readonly flags: FeatureFlags;
  private readonly processor: string;
  constructor(
    db: Database,
    port: CardIssuingPort,
    kyc: KycService,
    cards: CardService,
    flags: FeatureFlags,
    processor = 'simulator',
  ) {
    this.db = db;
    this.port = port;
    this.kyc = kyc;
    this.cards = cards;
    this.flags = flags;
    this.processor = processor;
  }

  /**
   * Orders one physical card for the member: flag on, T2 approved, a valid address in a country the issuer ships to (US or IL unless it declares fewer), and no
   * physical card already on its way or in use. Idempotent by key: the same key returns the card the
   * first call ordered. The card arrives inactive; activation makes it active.
   * The issuer is called with a key made from the place, so requests for one place make one card, and an order whose answer
   * was lost is settled by the next one. No transaction or lock is held during an issuer call.
   * A new order is refused in the caller's recovery hold; the repeat of one that made its card is not.
   */
  async order(partyId: string, shipTo: ShipTo, idempotencyKey: string, now: Date, caller: Caller): Promise<PhysicalCardView> {
    if (!(await this.flags.isOn(PHYSICAL_FLAG, { partyId }))) throw new DomainError('FEATURE_OFF', 'Physical cards are not available');
    // REQ-CRD-010: the issuer decides where it mails; refuse before it is called and before anything is written.
    const countries = this.port.shipToCountries ?? DEFAULT_SHIP_TO_COUNTRIES;
    if (!countries.includes(shipTo.country)) throw new DomainError('VALIDATION_FAILED', `shipTo.country must be ${countries.join(' or ')}`, { countries: [...countries] });
    // One statement gives the open card, the place and the card ordered last. The marker is read after it: a row seen here has its key's marker.
    const had = (await this.db.query<Row>(`select * from cards.card where party_id = $1 and type = 'physical' order by issued_at desc, id desc`, [partyId])).rows;
    const kept = await getMarker(this.db, keyMarker(idempotencyKey), partyId);
    const same = had.find((c) => c.workflow_id === physicalWorkflowId(partyId, idempotencyKey) || (kept !== undefined && c.workflow_id === physicalWorkflowId(partyId, kept)));
    if (same) return this.view(same.id, partyId, undefined, true);
    await this.kyc.requireApproved(partyId, 'T2');
    if (had.some((c) => c.status !== 'closed')) throw new DomainError('IDEMPOTENCY_CONFLICT', 'A physical card is already on its way or in use; freeze and replace it instead');
    assertNotRestricted(caller, 'card_physical_order', now);
    const place = had.length + 1;
    const wf = physicalWorkflowId(partyId, place);
    const cardholder = await this.db.query<{ cardholder_id: string }>(`select cardholder_id from cards.card where party_id = $1 order by issued_at desc limit 1`, [partyId]);
    const approved = await this.db.query<{ session_id: string }>(`select session_id from identity.kyc_session where party_id = $1 and tier = 'T2' and status = 'approved' order by decided_at desc limit 1`, [partyId]);
    const cardholderId = cardholder.rows[0]?.cardholder_id ?? (await this.provider(() => this.port.createCardholder({ partyId, kycSessionId: approved.rows[0]!.session_id }, `${issueWorkflowId(partyId)}:cardholder`))).cardholderId;
    await putMarker(this.db, { kind: keyMarker(idempotencyKey), subjectId: partyId, value: String(place) });
    // No physical card is open here, so the one ordered last is closed and this order replaces it: the new card takes its controls and the
    // funder's locks. A closed card's controls do not change, so every request for this place sends the issuer the same. A first order
    // copies the virtual card as the first try for the place found it.
    const closed = had[0];
    const from: Seed = closed ? { controls: closed.controls, locked: closed.locked_by_funder } : await this.firstSeed(partyId, place);
    const controls = controlsFromWire(from.controls);
    // The address goes to the issuing port and nowhere else.
    const card = await this.provider(() => this.port.issueCard({ cardholderId, type: 'physical', controls, shipTo }, `${wf}:card`));
    await provisionPendingAccounts(this.db, partyId); // T-0413: the authorisation path only reads accounts
    await this.db.query(
      `insert into cards.card (id, party_id, processor, processor_card_id, cardholder_id, type, status, last4, currency, controls, locked_by_funder, workflow_id, issued_at, updated_at)
       values ($1, $2, $3, $4, $5, 'physical', $6, $7, $8, $9, $12, $10, $11, $11)
       on conflict do nothing`,
      [uuidv7(now), partyId, this.processor, card.cardId, card.cardholderId, card.status, card.last4, card.currency, JSON.stringify(from.controls), wf, now, from.locked],
    );
    // The row of this place: ours, or the one a request running beside this one wrote.
    const r = await this.db.query<Row>(`select * from cards.card where workflow_id = $1`, [wf]);
    if (!r.rows[0]) throw new DomainError('IDEMPOTENCY_CONFLICT', 'The card order could not be recorded; check your cards');
    return this.view(r.rows[0].id, partyId, card);
  }

  /**
   * The controls and locks of the virtual card issued last, or the defaults with no lock when there is none. The first call for a
   * place records them; every call for it answers what is recorded.
   */
  private async firstSeed(partyId: string, place: number): Promise<Seed> {
    const virtual = (await this.db.query<Row>(`select * from cards.card where party_id = $1 and type = 'virtual' order by issued_at desc, id desc limit 1`, [partyId])).rows[0];
    const found: Seed = virtual ? { controls: virtual.controls, locked: virtual.locked_by_funder } : { controls: controlsToWire(DEFAULT_VIRTUAL_CONTROLS), locked: [] };
    await putMarker(this.db, { kind: SEED_MARKER, subjectId: partyId, seq: place, value: JSON.stringify(found) });
    return JSON.parse((await getMarker(this.db, SEED_MARKER, partyId, place))!) as Seed;
  }

  /**
   * Activation on delivery: owner only, the last four digits must match, a fresh step-up is the handler's check. The issuer's
   * answer moves only an inactive card. A card that has moved on by then is refused if closed, and otherwise answered as it stands.
   * A card the issuer already holds as active is finished here, for the digits of that card only.
   * An inactive card is not activated in the caller's recovery hold; one that reads active is answered in it.
   */
  async activate(partyId: string, cardId: string, last4: string, idempotencyKey: string, now: Date, caller: Caller): Promise<PhysicalCardView> {
    if (!LAST4.test(last4)) throw new DomainError('VALIDATION_FAILED', 'last4 must be four digits');
    const r = await this.db.query<Row>(`select * from cards.card where id = $1 and party_id = $2`, [cardId, partyId]);
    const row = r.rows[0];
    if (!row) throw new DomainError('NOT_FOUND', 'Card not found');
    if (row.type !== 'physical') throw new DomainError('VALIDATION_FAILED', 'Only a physical card is activated');
    if (row.status === 'active') return this.view(cardId, partyId, undefined, true);
    if (row.status !== 'inactive') throw new DomainError('VALIDATION_FAILED', `A ${row.status} card cannot be activated`);
    assertNotRestricted(caller, 'card_activate', now);
    const card = await this.askOrHeld(row.processor_card_id, (c) => c.status === 'active' && c.last4 === last4, () => this.port.activate(row.processor_card_id, { last4 }, idempotencyKey));
    const moved = await this.db.query(`update cards.card set status = $2, updated_at = $3 where id = $1 and status = 'inactive' returning id`, [cardId, card.status, now]);
    if (!moved.rows[0] && (await this.db.query<Row>(`select * from cards.card where id = $1`, [cardId])).rows[0]!.status === 'closed') throw new DomainError('VALIDATION_FAILED', 'Card is closed');
    return this.view(cardId, partyId, card);
  }

  /**
   * Lost, stolen or damaged: closes the card at the processor and here, deletes every wallet token,
   * and frees the member to order a replacement. Final; a closed card never reopens. Owner only.
   * A card the issuer already holds as closed is finished here; a repeat on a card closed here deletes any token left.
   */
  async close(partyId: string, cardId: string, reason: CloseReason, idempotencyKey: string, now: Date): Promise<PhysicalCardView> {
    const r = await this.db.query<Row>(`select * from cards.card where id = $1 and party_id = $2`, [cardId, partyId]);
    const row = r.rows[0];
    if (!row) throw new DomainError('NOT_FOUND', 'Card not found');
    const deleteTokens = (db: Pick<Database, 'query'>) => db.query(`update cards.card_token set status = 'deleted', last_event_id = $2, updated_at = $3 where card_id = $1 and status <> 'deleted'`, [cardId, `${CLOSE_MARKER}:${reason}`, now]);
    if (row.status === 'closed') {
      await deleteTokens(this.db);
      return this.view(cardId, partyId, undefined, true);
    }
    const card = await this.askOrHeld(row.processor_card_id, (c) => c.status === 'closed', () => this.port.setStatus(row.processor_card_id, 'closed', idempotencyKey));
    await this.db.transaction(async (tx) => {
      await tx.query(`update cards.card set status = 'closed', updated_at = $2 where id = $1`, [cardId, now]);
      await deleteTokens(tx);
    });
    return this.view(cardId, partyId, card);
  }

  /**
   * The card view plus, for a physical card, what the processor knows about the shipment and activation. `landed`: the answer
   * to a change that is already made, which a failed read of the shipment does not turn into an error; the shipment is left out.
   */
  async view(cardId: string, partyId: string, fromProcessor?: Card, landed = false): Promise<PhysicalCardView> {
    const base = await this.cards.getCard(partyId, cardId);
    if (!base) throw new DomainError('NOT_FOUND', 'Card not found');
    if (base.type !== 'physical') return base;
    const row = (await this.db.query<Row>(`select * from cards.card where id = $1`, [cardId])).rows[0]!;
    let card = fromProcessor;
    try {
      card ??= await this.provider(() => this.port.getCard(row.processor_card_id));
    } catch (e) {
      if (landed) return base;
      throw e;
    }
    return { ...base, shipping: { ...(card.shipping?.trackingUrl ? { trackingUrl: card.shipping.trackingUrl } : {}), ...(card.shipping?.activatedAt ? { activatedAt: card.shipping.activatedAt } : {}), pinSet: Boolean(card.shipping?.activatedAt) } };
  }

  /**
   * Asks the issuer for a change it may already hold from an earlier try. When it refuses, its card is read: one that `holds`
   * accepts answers for the change. Otherwise the refusal, or the failure of the read, is the answer.
   */
  private async askOrHeld(processorCardId: string, holds: (card: Card) => boolean, ask: () => Promise<Card>): Promise<Card> {
    try {
      return await this.provider(ask);
    } catch (e) {
      if (!(e instanceof DomainError && e.code === 'VALIDATION_FAILED')) throw e;
      // A card the read does not find tells nothing about the change: the refusal stays the answer.
      const held = await this.provider(() => this.port.getCard(processorCardId)).catch((read: unknown) => {
        throw read instanceof DomainError && read.code === 'NOT_FOUND' ? e : read;
      });
      if (!holds(held)) throw e;
      return held;
    }
  }

  private async provider<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof CardIssuingError) {
        if (e.code === 'PROVIDER_UNAVAILABLE') throw new DomainError('PROVIDER_UNAVAILABLE', 'The card processor is unavailable right now');
        // Our own words: an issuer's message about a repeated key is not passed on.
        if (e.code === 'IDEMPOTENCY_CONFLICT') throw new DomainError('IDEMPOTENCY_CONFLICT', 'An earlier card order is still being settled; order again with the same address to complete it');
        if (e.code === 'VALIDATION_FAILED' || e.code === 'INVALID_STATE') throw issuerRefusal(e.code);
        if (e.code === 'UNKNOWN_CARD' || e.code === 'UNKNOWN_CARDHOLDER') throw new DomainError('NOT_FOUND', 'Card not found at the processor');
      }
      throw e;
    }
  }
}
