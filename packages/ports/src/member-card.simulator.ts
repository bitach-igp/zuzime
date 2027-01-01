// MemberCardPort simulator (T-1165). Stateful, in memory: per-diem cards with a status and a count of the changes the "vendor" applied.
// Refs mimic Crowded's (T-1169): `k:<chapter>:<card>`, every part `[A-Za-z0-9_-]{1,64}`; a ref names the chapter that holds the card, so
// a ref naming another chapter is unknown. Every key is bound to an HMAC-SHA256 of its input (action and ref) under a random per-instance
// key, so the key table holds only keyed hashes and the answer's status; no card number, expiry, CVC or last four digits exists here at
// all. Failure fixtures are controls (the vendor's side, for tests), each one-shot per card and fired only by an action that WOULD change
// the status (a no-op and a refusal never reach "the vendor"): `outage` (PROVIDER_UNAVAILABLE, nothing changed) and `loseAnswer` (the
// change is applied, the call still fails PROVIDER_UNAVAILABLE). Other controls: addCard, adoptCard, setStatus (the vendor's side, no key,
// not counted), applied. Nothing here logs.
// Authorizations (T-1445): kept per card, listed by `authorizations` (window `[from, to)`, oldest first, ties in the order made). Hooks, the
// vendor's side: `authorize(cardRef, amount, { mcc, status, recurring, at })` (`at` defaults to the clock; $0 is allowed; `declined` is
// refused at once), `increase` (the held amount grows), `cancel` and `complete` (only from `authorized`). A misuse is VALIDATION_FAILED.
// Details tokens (T-2280): `detailsToken` gives a random token for an active or frozen card, live for `DETAILS_TTL_MS` on the clock; a new one ends the
// card's last. An `outage` armed on the card fails it too. `detailsTokenLive(token)` is the vendor's side: whether its component would take the token.
import { createHmac, randomBytes } from 'node:crypto';
import { money, type Money } from '@zuz/domain';
import { fixedClock, Sequence, type Clock } from './base.ts';
import {
  authorizationWindow,
  cardTransition,
  MemberCardError,
  type MemberCardAction,
  type MemberCardAuthorization,
  type MemberCardAuthorizationStatus,
  type MemberCardAuthorizationWindow,
  type MemberCardDetailsPort,
  type MemberCardDetailsToken,
  type MemberCardErrorCode,
  type MemberCardPort,
  type MemberCardResult,
  type MemberCardStatus,
} from './member-card.ts';

interface Card {
  /** The contact that holds it, `o:<chapter>:<contact>`. */
  owner: string;
  status: MemberCardStatus;
  /** Status changes applied through the port. */
  applied: number;
}

interface Authorization {
  ref: string;
  cardRef: string;
  status: MemberCardAuthorizationStatus;
  minor: bigint;
  mcc?: string;
  recurring: boolean;
  at: Date;
}

const ID = '[A-Za-z0-9_-]{1,64}';
const CARD = new RegExp(`^k:(${ID}):(${ID})$`);
const CHAPTER = new RegExp(`^${ID}$`);
const KEY = { min: 8, max: 128 };
/** The simulator's own choice; the vendor says how long each of its tokens lives. */
const DETAILS_TTL_MS = 60_000;

function fail(code: MemberCardErrorCode, message: string): never {
  throw new MemberCardError(code, message);
}

export class MemberCardSimulator implements MemberCardPort, MemberCardDetailsPort {
  private readonly macKey = randomBytes(32);
  /** key -> the MAC of its input and the status it answered. */
  private readonly keys = new Map<string, { mac: string; status: MemberCardStatus }>();
  private readonly cards = new Map<string, Card>();
  private readonly down = new Set<string>();
  private readonly lose = new Set<string>();
  private readonly ids = new Sequence('card');
  private readonly contactIds = new Sequence('contact');
  private readonly authIds = new Sequence('auth');
  /** In the order made. */
  private readonly auths: Authorization[] = [];
  /** cardRef -> its one live details token. */
  private readonly details = new Map<string, MemberCardDetailsToken>();
  private readonly clock: Clock;

  constructor(opts: { clock?: Clock } = {}) {
    this.clock = opts.clock ?? fixedClock();
  }

  async freezeCard(cardRef: string, idempotencyKey: string): Promise<MemberCardResult> {
    return this.act('freeze', cardRef, idempotencyKey);
  }
  async unfreezeCard(cardRef: string, idempotencyKey: string): Promise<MemberCardResult> {
    return this.act('unfreeze', cardRef, idempotencyKey);
  }
  async closeCard(cardRef: string, idempotencyKey: string): Promise<MemberCardResult> {
    return this.act('close', cardRef, idempotencyKey);
  }
  async reportLost(cardRef: string, idempotencyKey: string): Promise<MemberCardResult> {
    return this.act('lost', cardRef, idempotencyKey);
  }
  async reportStolen(cardRef: string, idempotencyKey: string): Promise<MemberCardResult> {
    return this.act('stolen', cardRef, idempotencyKey);
  }

  async cardStatus(cardRef: string): Promise<MemberCardResult> {
    return { status: this.cardOf(cardRef).status };
  }

  async detailsToken(cardRef: string, ownerRef: string): Promise<MemberCardDetailsToken> {
    const { status, owner } = this.cardOf(cardRef);
    if (ownerRef !== owner) fail('UNKNOWN_CARD', 'Unknown card');
    if (status !== 'active' && status !== 'frozen') fail('ILLEGAL_TRANSITION', 'The card has ended');
    if (this.down.delete(cardRef)) fail('PROVIDER_UNAVAILABLE', 'The card provider is not available');
    const t = { token: `sim_details_${randomBytes(24).toString('hex')}`, expiresAt: new Date(this.clock.now().getTime() + DETAILS_TTL_MS).toISOString() };
    this.details.set(cardRef, t);
    return { ...t };
  }

  async *authorizations(input: MemberCardAuthorizationWindow): AsyncGenerator<MemberCardAuthorization> {
    const ref = (input as Partial<MemberCardAuthorizationWindow> | null | undefined)?.cardRef;
    this.cardOf(ref);
    const w = authorizationWindow(input.from, input.to);
    const rows = this.auths
      .map((a, i) => ({ a, i }))
      .filter(({ a }) => a.cardRef === ref && a.at >= w.from && a.at < w.to)
      .sort((x, y) => x.a.at.getTime() - y.a.at.getTime() || x.i - y.i)
      .map(({ a }) => this.view(a));
    yield* rows;
  }

  private view(a: Authorization): MemberCardAuthorization {
    return { authorizationRef: a.ref, status: a.status, amount: money(a.minor, 'USD'), ...(a.mcc !== undefined ? { mcc: a.mcc } : {}), recurring: a.recurring, createdAt: a.at.toISOString() };
  }

  /** Order: the key's length, the ref's shape, the key's binding, the card, the table, then the vendor. */
  private act(action: MemberCardAction, ref: string, key: string): MemberCardResult {
    if (typeof key !== 'string' || key.length < KEY.min || key.length > KEY.max) fail('VALIDATION_FAILED', 'The idempotency key must be 8 to 128 characters');
    if (typeof ref !== 'string' || !CARD.test(ref)) fail('UNKNOWN_CARD', 'Unknown card');
    const mac = createHmac('sha256', this.macKey).update(JSON.stringify([action, ref])).digest('hex');
    const bound = this.keys.get(key);
    if (bound !== undefined) {
      if (bound.mac !== mac) fail('IDEMPOTENCY_CONFLICT', 'The idempotency key was used with different input');
      return { status: bound.status };
    }
    const card = this.cardOf(ref);
    const target = cardTransition(card.status, action);
    if (target === undefined) fail('ILLEGAL_TRANSITION', 'The card cannot make that change');
    if (target !== card.status) {
      if (this.down.delete(ref)) fail('PROVIDER_UNAVAILABLE', 'The card provider is not available');
      card.status = target;
      card.applied++;
      if (this.lose.delete(ref)) fail('PROVIDER_UNAVAILABLE', 'The card provider is not available');
    }
    this.keys.set(key, { mac, status: target });
    return { status: target };
  }

  // Controls: the vendor's side, for tests.

  /** The owner ref of the contact that holds the card: each card has its own. */
  ownerOf(cardRef: string): string {
    return this.cardOf(cardRef).owner;
  }

  detailsTokenLive(token: string): boolean {
    return [...this.details.values()].some((t) => t.token === token && Date.parse(t.expiresAt) > this.clock.now().getTime());
  }

  /** A new per-diem card in a chapter (any `[A-Za-z0-9_-]{1,64}` name; chapters exist on first use). Returns its ref. */
  addCard(chapter: string, status: MemberCardStatus = 'active'): string {
    if (typeof chapter !== 'string' || !CHAPTER.test(chapter)) fail('VALIDATION_FAILED', 'The chapter is not valid');
    const ref = `k:${chapter}:${this.ids.next()}`;
    this.cards.set(ref, { owner: `o:${chapter}:${this.contactIds.next()}`, status, applied: 0 });
    return ref;
  }

  /** A card another simulator of the same bank made (T-2336), under its ref and the contact that holds it, `active`. */
  adoptCard(cardRef: string, ownerRef: string): void {
    this.cards.set(cardRef, { owner: ownerRef, status: 'active', applied: 0 });
  }

  /** The vendor changes the card with no key and no port call. */
  setStatus(cardRef: string, status: MemberCardStatus): void {
    this.cardOf(cardRef).status = status;
  }

  /** The next action on this card that would change it fails PROVIDER_UNAVAILABLE and changes nothing. */
  outage(cardRef: string): void {
    this.cardOf(cardRef);
    this.down.add(cardRef);
  }

  /** The next action on this card that would change it is applied, and the call still fails PROVIDER_UNAVAILABLE. */
  loseAnswer(cardRef: string): void {
    this.cardOf(cardRef);
    this.lose.add(cardRef);
  }

  /** The number of status changes applied to this card through the port. */
  applied(cardRef: string): number {
    return this.cardOf(cardRef).applied;
  }

  /** A new authorization on the card. Returns its ref. */
  authorize(cardRef: string, amount: Money, o: { mcc?: string; status?: 'authorized' | 'declined'; recurring?: boolean; at?: string } = {}): string {
    this.cardOf(cardRef);
    if (amount.currency !== 'USD' || amount.minor < 0n) fail('VALIDATION_FAILED', 'The amount must be USD and not negative');
    if (o.mcc !== undefined && !/^\d{4}$/.test(o.mcc)) fail('VALIDATION_FAILED', 'The mcc must be 4 digits');
    const at = o.at === undefined ? this.clock.now() : authorizationWindow(o.at, o.at).from;
    const ref = `a:${cardRef.slice(2)}:${this.authIds.next()}`;
    this.auths.push({ ref, cardRef, status: o.status ?? 'authorized', minor: amount.minor, ...(o.mcc !== undefined ? { mcc: o.mcc } : {}), recurring: o.recurring ?? false, at });
    return ref;
  }

  /** The held amount of an `authorized` authorization grows by `by` (more than zero). */
  increase(authorizationRef: string, by: Money): void {
    const a = this.authOf(authorizationRef);
    if (by.currency !== 'USD' || by.minor <= 0n) fail('VALIDATION_FAILED', 'The increase must be USD and more than zero');
    a.minor += by.minor;
  }

  cancel(authorizationRef: string): void {
    this.authOf(authorizationRef).status = 'canceled';
  }

  complete(authorizationRef: string): void {
    this.authOf(authorizationRef).status = 'completed';
  }

  /** Only an `authorized` authorization can change. */
  private authOf(ref: string): Authorization {
    const a = this.auths.find((x) => x.ref === ref);
    if (!a || a.status !== 'authorized') fail('VALIDATION_FAILED', 'No such authorization that can change');
    return a;
  }

  private cardOf(ref: unknown): Card {
    const card = typeof ref === 'string' && CARD.test(ref) ? this.cards.get(ref) : undefined;
    return card ?? fail('UNKNOWN_CARD', 'Unknown card');
  }
}
