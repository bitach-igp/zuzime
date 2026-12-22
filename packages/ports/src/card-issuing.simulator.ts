// CardIssuingPort simulator. Fixtures: kycSessionId "kyc_outage" -> PROVIDER_UNAVAILABLE;
// JIT requests are JSON signed with `x-sim-signature: sim`. `authorize()` is the control-panel hook
// that builds a signed request for a card, so the API's JIT handler can be driven in tests.
import { toWire, fromWire } from '@zuz/domain';
import { addMs, type Clock, fixedClock, IdempotencyStore, Sequence } from './base.ts';
import { CardIssuingError, type ShipToCountry, type Card, type CardControls, type CardIssuingPort, type CardShipTo, type CardStatus, type CardType, type JitAuthorizationRequest, type JitDecision } from './card-issuing.ts';

export class CardIssuingSimulator implements CardIssuingPort {
  private readonly cardholders = new Set<string>();
  private readonly cards = new Map<string, Card>();
  private readonly idem = new IdempotencyStore<unknown>();
  private readonly ids = new Sequence('card');
  private readonly chIds = new Sequence('ch');
  private readonly authIds = new Sequence('auth');
  private readonly running = new Map<string, Promise<unknown>>();
  private shippedTo: CardShipTo | undefined;

  readonly clock: Clock;
  /** Declared only when the option is given, so a test can model a US-only issuer (REQ-CRD-010). */
  readonly shipToCountries?: readonly ShipToCountry[];
  constructor(clock: Clock = fixedClock(), opts: { shipToCountries?: readonly ShipToCountry[] } = {}) {
    this.clock = clock;
    if (opts.shipToCountries) this.shipToCountries = opts.shipToCountries;
  }

  async createCardholder(input: { partyId: string; kycSessionId: string }, key: string): Promise<{ cardholderId: string }> {
    if (input.kycSessionId === 'kyc_outage') throw new CardIssuingError('PROVIDER_UNAVAILABLE', 'Simulated processor outage');
    return (await this.once(key, async () => {
      const cardholderId = this.chIds.next();
      this.cardholders.add(cardholderId);
      return { cardholderId };
    })) as { cardholderId: string };
  }

  async issueCard(input: { cardholderId: string; type: CardType; controls: CardControls; shipTo?: CardShipTo }, key: string): Promise<Card> {
    if (!this.cardholders.has(input.cardholderId)) throw new CardIssuingError('UNKNOWN_CARDHOLDER', input.cardholderId);
    if (input.type === 'virtual' && input.shipTo) throw new CardIssuingError('VALIDATION_FAILED', 'A virtual card takes no shipTo');
    if (input.type === 'physical') {
      const to = input.shipTo;
      if (!to) throw new CardIssuingError('VALIDATION_FAILED', 'Physical cards need a shipTo address');
      // The message names the field and never holds a value of the address.
      const required = ['name', 'line1', 'city', 'postalCode', ...(to.country === 'US' ? (['region'] as const) : [])] as const;
      for (const field of required) if (!to[field]?.trim()) throw new CardIssuingError('VALIDATION_FAILED', `shipTo.${field} is required`);
    }
    if (input.type === 'physical' && this.shipToCountries && input.shipTo && !this.shipToCountries.includes(input.shipTo.country)) throw new CardIssuingError('VALIDATION_FAILED', `Cannot ship to ${input.shipTo.country}`);
    return (await this.once(key, async () => {
      const cardId = this.ids.next();
      const card: Card = {
        cardId,
        cardholderId: input.cardholderId,
        type: input.type,
        status: input.type === 'virtual' ? 'active' : 'inactive',
        last4: cardId.slice(-4),
        currency: 'USD',
        controls: input.controls,
        ...(input.type === 'physical' ? { shipping: { trackingUrl: `https://track.sim.zuz.example/${cardId}` } } : {}),
      };
      this.cards.set(cardId, card);
      if (input.shipTo) this.shippedTo = { ...input.shipTo };
      return { ...card };
    })) as Card;
  }

  /** Test hook, not part of the port: the address of the last physical card issued. */
  lastShipTo(): CardShipTo | undefined {
    return this.shippedTo ? { ...this.shippedTo } : undefined;
  }

  async setStatus(cardId: string, status: Exclude<CardStatus, 'inactive'>, key: string): Promise<Card> {
    return (await this.idem.run(key, async () => {
      const c = this.must(cardId);
      if (c.status === 'closed') throw new CardIssuingError('INVALID_STATE', 'Card is closed');
      if (c.status === 'inactive' && status === 'active') throw new CardIssuingError('INVALID_STATE', 'Activate with activate()');
      const next = { ...c, status };
      this.cards.set(cardId, next);
      return { ...next };
    })) as Card;
  }

  async updateControls(cardId: string, controls: CardControls, key: string): Promise<Card> {
    return (await this.idem.run(key, async () => {
      const next = { ...this.must(cardId), controls };
      this.cards.set(cardId, next);
      return { ...next };
    })) as Card;
  }

  async getCard(cardId: string): Promise<Card> {
    return { ...this.must(cardId) };
  }

  async showDetailsToken(cardId: string): Promise<{ token: string; expiresAt: string }> {
    this.must(cardId);
    return { token: `sdt_${cardId}_${this.clock.now().getTime()}`, expiresAt: addMs(this.clock.now(), 60_000).toISOString() };
  }

  async activate(cardId: string, input: { last4: string }, key: string): Promise<Card> {
    return (await this.idem.run(key, async () => {
      const c = this.must(cardId);
      if (c.type !== 'physical' || c.status !== 'inactive') throw new CardIssuingError('INVALID_STATE', 'Only an inactive physical card activates');
      if (input.last4 !== c.last4) throw new CardIssuingError('VALIDATION_FAILED', 'last4 mismatch');
      const next: Card = { ...c, status: 'active', shipping: { ...c.shipping, activatedAt: this.clock.now().toISOString() } };
      this.cards.set(cardId, next);
      return { ...next };
    })) as Card;
  }

  async parseAuthorization(headers: Record<string, string>, rawBody: string): Promise<JitAuthorizationRequest> {
    if (headers['x-sim-signature'] !== 'sim') throw new CardIssuingError('BAD_SIGNATURE', 'JIT signature invalid');
    const b = JSON.parse(rawBody) as Omit<JitAuthorizationRequest, 'amount'> & { amount: { minor: string; currency: string } };
    return { ...b, amount: fromWire(b.amount) };
  }

  encodeDecision(decision: JitDecision): { status: number; body: unknown } {
    return decision.approve
      ? { status: 200, body: { result: 'APPROVED', holdAmount: toWire(decision.holdAmount) } }
      : { status: 200, body: { result: 'DECLINED', reason: decision.reason } };
  }

  /** Control-panel hook: a signed JIT request for a card. */
  authorize(cardId: string, input: Omit<JitAuthorizationRequest, 'authId' | 'cardId' | 'receivedAt' | 'amount'> & { amount: { minor: bigint; currency: 'USD' | 'ILS' } }): { headers: Record<string, string>; rawBody: string } {
    const req = { ...input, authId: this.authIds.next(), cardId, receivedAt: this.clock.now().toISOString(), amount: toWire(input.amount) };
    return { headers: { 'x-sim-signature': 'sim' }, rawBody: JSON.stringify(req) };
  }

  /** Control-panel hook (T-0410): the processor clears authorisation `authId` for `amount`, as a signed webhook body. */
  clear(authId: string, amount: { minor: bigint; currency: 'USD' | 'ILS' }, eventId = `clr_${authId}`): { headers: Record<string, string>; rawBody: string } {
    return { headers: { 'x-sim-signature': 'sim' }, rawBody: JSON.stringify({ eventId, type: 'authorization.cleared', authId, amount: toWire(amount) }) };
  }

  /** Control-panel hook (T-0686): the processor's dispute `kind` for authorisation `authId`, as a signed webhook body. */
  dispute(kind: 'opened' | 'won' | 'lost', input: { disputeId: string; authId: string; amount: { minor: bigint; currency: 'USD' | 'ILS' }; eventId?: string }): { headers: Record<string, string>; rawBody: string } {
    const eventId = input.eventId ?? `dsp_${input.disputeId}_${kind}`;
    return { headers: { 'x-sim-signature': 'sim' }, rawBody: JSON.stringify({ eventId, type: `dispute.${kind}`, disputeId: input.disputeId, authId: input.authId, amount: toWire(input.amount) }) };
  }

  /** The creating calls: a repeat of a key that is still running waits for it. */
  private once(key: string, make: () => Promise<unknown>): Promise<unknown> {
    let p = this.running.get(key);
    if (!p) {
      p = this.idem.run(key, make).finally(() => this.running.delete(key));
      this.running.set(key, p);
    }
    return p;
  }

  private must(id: string): Card {
    const c = this.cards.get(id);
    if (!c) throw new CardIssuingError('UNKNOWN_CARD', id);
    return c;
  }
}
