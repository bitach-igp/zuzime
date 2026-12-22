// CardIssuingPort (REQ-CRD-001..005, 008, 009): outbound card lifecycle and the inbound JIT
// authorisation path (SEQ-01). PAN/CVV never cross this port (REQ-CRD-002): the PCI component
// is rendered by the processor from a short-lived `showDetailsToken`.
import type { Money } from '@zuz/domain';

export type CardType = 'virtual' | 'physical';
export type CardStatus = 'inactive' | 'active' | 'frozen' | 'closed';

export interface CardControls {
  /** Rolling daily spend cap, in the card's currency. */
  dailyLimit?: Money;
  monthlyLimit?: Money;
  blockedMccs: readonly string[];
  allowedCountries?: readonly string[];
  atm: boolean;
  online: boolean;
  /** Parent setting for agent purchases (REQ-CRD-008). */
  agentPurchases: 'off' | 'with_approval' | { underMinor: bigint };
}

export interface Card {
  cardId: string;
  cardholderId: string;
  type: CardType;
  status: CardStatus;
  last4: string;
  currency: 'USD';
  controls: CardControls;
  /** Physical only. */
  shipping?: { trackingUrl?: string; activatedAt?: string };
}

export interface JitAuthorizationRequest {
  authId: string;
  cardId: string;
  amount: Money;
  merchant: { name: string; mcc: string; country: string };
  channel: 'pos' | 'online' | 'atm';
  /** Device token id when a wallet token paid (REQ-CRD-004 cascades freezes to tokens). */
  tokenId?: string;
  /** Set when an agentic token initiated the purchase (REQ-CRD-008). */
  agentic?: boolean;
  receivedAt: string;
}

/**
 * The processor's settlement of an approved authorisation (SEQ-01, T-0410): the amount the merchant finally
 * claimed, in the authorisation's currency. Arrives on the processor's webhook beside the token events.
 */
export interface CardClearingEvent {
  eventId: string;
  type: 'authorization.cleared';
  authId: string;
  amount: Money;
}

/**
 * A card-network dispute on a cleared authorisation (T-0686): opened, then won or lost. The processor's own dispute
 * id is `disputeId`; the amount is what is in dispute, in the authorisation's currency. Arrives on the same webhook.
 */
export interface CardDisputeEvent {
  eventId: string;
  type: 'dispute.opened' | 'dispute.won' | 'dispute.lost';
  disputeId: string;
  authId: string;
  amount: Money;
}

export type JitDecision = { approve: true; holdAmount: Money } | { approve: false; reason: 'CARD_FROZEN' | 'INSUFFICIENT_FUNDS' | 'LIMIT_EXCEEDED' | 'MCC_BLOCKED' | 'COUNTRY_BLOCKED' | 'CHANNEL_BLOCKED' | 'AGENT_NOT_ALLOWED' | 'TIMEOUT' | 'UNKNOWN_CARD' };

export type ShipToCountry = 'US' | 'IL';
/** What an issuer that declares nothing ships to (REQ-CRD-010). */
export const DEFAULT_SHIP_TO_COUNTRIES: readonly ShipToCountry[] = ['US', 'IL'];

/**
 * The delivery address of a physical card: personal data. An adapter sends it to its issuer and does not keep it: no
 * database, log, metric, error message or idempotency record holds any of it (T-1779).
 */
export interface CardShipTo {
  name: string;
  line1: string;
  line2?: string;
  city: string;
  region?: string;
  postalCode: string;
  country: ShipToCountry;
}

export interface CardIssuingPort {
  /** Countries this issuer mails a physical card to: a non-empty subset of US and IL; absent means US and IL (REQ-CRD-010). */
  readonly shipToCountries?: readonly ShipToCountry[];
  createCardholder(input: { partyId: string; kycSessionId: string }, idempotencyKey: string): Promise<{ cardholderId: string }>;
  /**
   * Both creating calls keep the idempotency key, and an adapter makes this true whatever its issuer does on its own:
   * - A repeat of a key with the same input, later or while the first is still running, makes nothing new and answers what
   *   the first made. When the issuer answers that the key is in use by a running call, the adapter waits for that call and
   *   answers what it made, or throws `PROVIDER_UNAVAILABLE` once its own time limit passes.
   * - A repeat of a `createCardholder` key, also with other input, answers the first cardholder.
   * - A repeat of an `issueCard` key with other valid input makes nothing new: it answers the first card, or throws
   *   `IDEMPOTENCY_CONFLICT`. The adapter maps its issuer's refusal to that code and keeps none of the input.
   * - A call the issuer refused holds nothing under its key: the same key with corrected input goes through.
   *   `PROVIDER_UNAVAILABLE` is not a refusal, since the call may have made something.
   * - A key is held at least as long as what it made exists. Where an issuer forgets keys sooner, the adapter puts a
   *   reference derived from the key on what it creates, looks that up before creating, and answers what it finds.
   */
  /** Virtual cards must be active within 60 s of KYC approval (REQ-CRD-001). */
  /** `shipTo` is required for a physical card and refused for a virtual one; `CardShipTo` says how an adapter treats it. */
  issueCard(input: { cardholderId: string; type: CardType; controls: CardControls; shipTo?: CardShipTo }, idempotencyKey: string): Promise<Card>;
  setStatus(cardId: string, status: Exclude<CardStatus, 'inactive'>, idempotencyKey: string): Promise<Card>;
  updateControls(cardId: string, controls: CardControls, idempotencyKey: string): Promise<Card>;
  getCard(cardId: string): Promise<Card>;
  /** Short-lived token for the processor's PCI iframe / SDK; never the PAN. */
  showDetailsToken(cardId: string): Promise<{ token: string; expiresAt: string }>;
  /** Physical: activate on delivery with last4 + PIN set at the processor (REQ-CRD-009). */
  activate(cardId: string, input: { last4: string }, idempotencyKey: string): Promise<Card>;
  /** Inbound: verify the processor's signature and parse the JIT request (SEQ-01). */
  parseAuthorization(headers: Record<string, string>, rawBody: string): Promise<JitAuthorizationRequest>;
  /** Encodes our decision in the processor's response format. */
  encodeDecision(decision: JitDecision): { status: number; body: unknown };
}

export type CardIssuingErrorCode = 'UNKNOWN_CARD' | 'UNKNOWN_CARDHOLDER' | 'INVALID_STATE' | 'BAD_SIGNATURE' | 'VALIDATION_FAILED' | 'PROVIDER_UNAVAILABLE' | 'IDEMPOTENCY_CONFLICT';

export class CardIssuingError extends Error {
  readonly code: CardIssuingErrorCode;
  constructor(
    code: CardIssuingErrorCode,
    message: string,
  ) {
    super(message);
    this.code = code;
    this.name = 'CardIssuingError';
  }
}
