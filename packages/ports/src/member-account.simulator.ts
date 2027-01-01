// MemberAccountPort simulator (T-1159). Stateful, in memory: homes, per-diem accounts, payments and rows. Fixtures by the owner's email:
// `ownerfail@example.test` -> owner_rejected (no account), `frozen@example.test` -> a frozen account, `outage@example.test` ->
// PROVIDER_UNAVAILABLE; they apply on the first create only. Refs mimic Crowded's (T-1161): `h:<chapter>` home, `o:<chapter>:<contact>`,
// `d:<chapter>:<account>`, `p:<chapter>:<payment>`, `k:<chapter>:<card>` (the digital card named with an account; MemberCardSimulator knows it only through `cardMade`, below). Homes exist on first use. Every key is bound to an HMAC-SHA256 of its input under a
// random per-instance key (as the Crowded key ledger does), so the keys, mobile index and subjects hold only keyed hashes and no name, email, mobile or date of birth is kept. The memo IS kept in the rows (`transactions` returns it); the privacy rule covers errors, logs and keys.
// Controls (the vendor's side, for tests): fundHome, credit, creditListedLater, adjustUnlisted, setStatus, listCards, losePaymentAnswer, pendingPayment, advance; read-only:
// homeBalance, homeRows. A move is applied the moment it is accepted (a `pending` one too); the hold is always zero. Nothing here logs.
// Links (T-2336): a host that also simulates the bank passes `postHome`, so a home's money is the bank's own account and is read there
// (`homeBalance` and `homeRows` refuse), and `cardMade`, which is told of each new account's card.
import { createHmac, randomBytes } from 'node:crypto';
import { money } from '@zuz/domain';
import type { Money } from '@zuz/domain';
import { type AdvanceableClock, type Clock, fixedClock, Sequence } from './base.ts';
import {
  MemberAccountError,
  type MemberAccountPort,
  type MemberAccountStatus,
  type MemberAccountTransaction,
  type MemberAccountView,
  type MoveInput,
  type MoveRejection,
  type MoveResult,
  type MoveStatusView,
  type OpenMemberAccountInput,
  type OpenedMemberAccount,
} from './member-account.ts';

interface Account {
  ref: string;
  ownerRef: string;
  cardRef: string;
  /** The digital cards the provider lists on the account: `cardRef` alone unless `listCards` says otherwise. */
  listed: string[];
  chapter: string;
  status: MemberAccountStatus;
  balance: bigint;
  rows: MemberAccountTransaction[];
}
interface Home {
  balance: bigint;
  rows: MemberAccountTransaction[];
}
interface Subject {
  ownerRef: string;
  account: Account | undefined;
}
interface Payment {
  status: 'sent' | 'pending';
  /** A `pending` payment that the next `moveStatus` read resolves. */
  settleOnRead: boolean;
}
/** What a key answered first: the MAC of its input, and the subject it opened or the payment (or rejection) it made. */
type Bound = { mac: string; subject: string } | { mac: string; paymentRef: string } | { mac: string; rejection: MoveRejection };

/** What the simulator shares with the rest of one simulated bank (T-2336). With none, it holds its homes' money and nobody else knows its cards. */
export interface MemberAccountLinks {
  /** One posting on the account that is the home `h:<chapter>`. A debit above what it holds changes nothing and answers false. */
  postHome?(chapter: string, kind: 'credit' | 'debit', minor: bigint, memo: string): boolean;
  /** Told of the card of each new account and the contact that holds it. */
  cardMade?(cardRef: string, ownerRef: string): void;
}

const ID = '[A-Za-z0-9_-]{1,64}';
const HOME = new RegExp(`^h:(${ID})$`);
const OWNER = new RegExp(`^o:(${ID}):(${ID})$`);
const ACCOUNT = new RegExp(`^d:(${ID}):(${ID})$`);
const PAYMENT = new RegExp(`^p:(${ID}):(${ID})$`);
const E164 = /^\+[1-9]\d{7,14}$/;
const EMAIL = /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/;
const MAX = { subjectId: 128, name: 100, email: 254, memo: 80, keyMin: 8, keyMax: 128 };
const MAX_CENTS = BigInt(Number.MAX_SAFE_INTEGER);
const USD = (minor: bigint): Money => money(minor, 'USD');
const homeOf = (r: unknown): string | undefined => (typeof r === 'string' ? HOME.exec(r)?.[1] : undefined);
const isAccountRef = (r: unknown): r is string => typeof r === 'string' && ACCOUNT.test(r);

function validDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(s);
}

function fail(code: ConstructorParameters<typeof MemberAccountError>[0], message: string): never {
  throw new MemberAccountError(code, message);
}

/** The card an answer names: the one digital card listed on an open account. */
const cardField = (a: Account): { cardRef?: string } => (a.status === 'open' && a.listed.length === 1 ? { cardRef: a.listed[0]! } : {});

export class MemberAccountSimulator implements MemberAccountPort {
  private readonly macKey = randomBytes(32);
  private readonly keys = new Map<string, Bound>();
  private readonly subjects = new Map<string, Subject>();
  /** MAC of (home, mobile) -> the subject that owns it. */
  private readonly mobiles = new Map<string, string>();
  private readonly accounts = new Map<string, Account>();
  private readonly payments = new Map<string, Payment>();
  private readonly homes = new Map<string, Home>();
  private readonly lost = new Set<string>();
  private readonly slow = new Set<string>();
  /** Rows `transactions` yields only once the clock reaches the instant (ms): a balance that moved before its row was listed. */
  private readonly listAt = new Map<MemberAccountTransaction, number>();
  private readonly contactIds = new Sequence('ct');
  private readonly accountIds = new Sequence('ac');
  private readonly cardIds = new Sequence('cd');
  private readonly paymentIds = new Sequence('pay');
  private readonly txIds = new Sequence('tx');

  readonly clock: Clock;
  private readonly links: MemberAccountLinks;
  constructor(clock: Clock = fixedClock(), links: MemberAccountLinks = {}) {
    this.clock = clock;
    this.links = links;
  }

  private mac(scope: string, ...parts: string[]): string {
    return createHmac('sha256', this.macKey).update(JSON.stringify([scope, ...parts])).digest('hex');
  }

  async openAccount(input: OpenMemberAccountInput, idempotencyKey: string): Promise<OpenedMemberAccount> {
    const i = input as Partial<Record<keyof OpenMemberAccountInput, unknown>>;
    const o = (typeof i.owner === 'object' && i.owner !== null ? i.owner : {}) as Partial<Record<string, unknown>>;
    const text = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';
    this.requireKey(idempotencyKey);
    if (!text(i.subjectId) || i.subjectId.length > MAX.subjectId) fail('VALIDATION_FAILED', 'subjectId is required and must not be too long');
    const home = homeOf(i.homeRef);
    if (home === undefined) fail('VALIDATION_FAILED', 'homeRef is not valid');
    if (!text(o.firstName) || !text(o.lastName)) fail('VALIDATION_FAILED', 'A first and last name are required');
    if (o.firstName.length > MAX.name || o.lastName.length > MAX.name) fail('VALIDATION_FAILED', 'A name is too long');
    if (typeof o.email !== 'string' || o.email.length > MAX.email || !EMAIL.test(o.email)) fail('VALIDATION_FAILED', 'email is not valid');
    if (typeof o.mobile !== 'string' || !E164.test(o.mobile)) fail('VALIDATION_FAILED', 'mobile must be E.164');
    if (o.dateOfBirth !== undefined && (typeof o.dateOfBirth !== 'string' || !validDate(o.dateOfBirth) || Date.parse(`${o.dateOfBirth}T00:00:00Z`) > this.clock.now().getTime())) {
      fail('VALIDATION_FAILED', 'dateOfBirth must be a past YYYY-MM-DD');
    }
    const email = o.email.toLowerCase();
    const dataMac = this.mac('data', o.firstName, o.lastName, email, o.mobile, typeof o.dateOfBirth === 'string' ? o.dateOfBirth : '');
    const inputMac = this.mac('open', i.subjectId, home, dataMac);

    const bound = this.keys.get(idempotencyKey);
    if (bound !== undefined && bound.mac !== inputMac) fail('IDEMPOTENCY_CONFLICT', 'The idempotency key was used with different input');
    let subjectKey = this.mac('subject', home, i.subjectId);
    if (bound === undefined) {
      if (!this.subjects.has(subjectKey)) {
        const mobileKey = this.mac('mobile', home, o.mobile);
        if (this.mobiles.has(mobileKey)) fail('DUPLICATE_MOBILE', 'The mobile number belongs to another contact');
        if (email === 'outage@example.test') fail('PROVIDER_UNAVAILABLE', 'Simulated funding vendor outage');
        const ownerRef = `o:${home}:${this.contactIds.next()}`;
        const account: Account | undefined =
          email === 'ownerfail@example.test' ? undefined : this.newAccount(home, ownerRef, email === 'frozen@example.test' ? 'frozen' : 'open');
        this.subjects.set(subjectKey, { ownerRef, account });
        this.mobiles.set(mobileKey, subjectKey);
        if (account) this.accounts.set(account.ref, account);
      }
      this.keys.set(idempotencyKey, { mac: inputMac, subject: subjectKey });
    } else if ('subject' in bound) {
      subjectKey = bound.subject;
    }
    const s = this.subjects.get(subjectKey)!;
    return s.account ? { ownerRef: s.ownerRef, accountRef: s.account.ref, status: s.account.status, ...cardField(s.account) } : { ownerRef: s.ownerRef, status: 'owner_rejected' };
  }

  async cardOf(accountRef: string, ownerRef: string): Promise<string | undefined> {
    const a = this.accountOf(accountRef);
    if (typeof ownerRef !== 'string' || OWNER.exec(ownerRef)?.[1] !== a.chapter) fail('UNKNOWN_ACCOUNT', 'Unknown account');
    return ownerRef === a.ownerRef ? cardField(a).cardRef : undefined;
  }

  async account(accountRef: string): Promise<MemberAccountView> {
    const a = this.accountOf(accountRef);
    return { status: a.status, balance: USD(a.balance), hold: USD(0n), available: USD(a.balance) };
  }

  async move(input: MoveInput, idempotencyKey: string): Promise<MoveResult> {
    const i = input as Partial<Record<keyof MoveInput, unknown>>;
    this.requireKey(idempotencyKey);
    const amount = i.amount as Partial<Money> | null | undefined;
    if (typeof amount !== 'object' || amount === null || typeof amount.minor !== 'bigint' || amount.currency !== 'USD') fail('VALIDATION_FAILED', 'amount must be USD Money');
    if (amount.minor <= 0n || amount.minor > MAX_CENTS) fail('VALIDATION_FAILED', 'amount must be above zero and within the safe cent range');
    if (typeof i.memo !== 'string' || i.memo.length > MAX.memo) fail('VALIDATION_FAILED', 'memo must be text of at most 80 characters');
    // The shape of a leg: exactly one home. Two homes (even the same one) and two accounts are VALIDATION_FAILED; an unparseable ref is UNKNOWN_ACCOUNT.
    const fromHome = homeOf(i.fromRef);
    const toHome = homeOf(i.toRef);
    if (fromHome !== undefined && toHome !== undefined) fail('VALIDATION_FAILED', 'A move has exactly one home side');
    if (fromHome === undefined && toHome === undefined && isAccountRef(i.fromRef) && isAccountRef(i.toRef)) fail('VALIDATION_FAILED', 'A move has exactly one home side');
    const home = (fromHome ?? toHome) as string | undefined;
    const accountRef = fromHome !== undefined ? i.toRef : i.fromRef;
    // The account must exist AND sit in the home's chapter: another chapter's account is unknown to this home (T-1161 follows this rule).
    if (home === undefined) fail('UNKNOWN_ACCOUNT', 'Unknown account');
    const account = typeof accountRef === 'string' ? this.accounts.get(accountRef) : undefined;
    if (!account || account.chapter !== home) fail('UNKNOWN_ACCOUNT', 'Unknown account');
    const toAccount = fromHome !== undefined;
    const inputMac = this.mac('move', i.fromRef as string, i.toRef as string, amount.minor.toString(), i.memo);

    const bound = this.keys.get(idempotencyKey);
    if (bound !== undefined && bound.mac !== inputMac) fail('IDEMPOTENCY_CONFLICT', 'The idempotency key was used with different input');
    if (bound !== undefined) return this.answer(bound);

    let rejection: MoveRejection | undefined =
      account.status === 'closed' ? 'ACCOUNT_CLOSED' : account.status === 'frozen' ? 'ACCOUNT_FROZEN' : !toAccount && account.balance < amount.minor ? 'INSUFFICIENT_FUNDS' : undefined;
    // The home side is posted here, as the last thing that can refuse the move.
    if (!rejection && !this.postHome(home, toAccount ? 'debit' : 'credit', amount.minor, i.memo)) rejection = 'INSUFFICIENT_FUNDS';
    if (rejection) {
      this.keys.set(idempotencyKey, { mac: inputMac, rejection });
      return { status: 'rejected', reason: rejection };
    }
    const paymentRef = `p:${home}:${this.paymentIds.next()}`;
    const slow = this.slow.delete(idempotencyKey);
    const lost = this.lost.delete(idempotencyKey);
    this.payments.set(paymentRef, { status: slow ? 'pending' : 'sent', settleOnRead: slow });
    account.balance += toAccount ? amount.minor : -amount.minor;
    this.post(this.home(home).rows, toAccount ? 'debit' : 'credit', amount.minor, i.memo, paymentRef);
    this.post(account.rows, toAccount ? 'credit' : 'debit', amount.minor, i.memo, paymentRef);
    this.keys.set(idempotencyKey, { mac: inputMac, paymentRef });
    // A lost answer: the money moved, but the caller is told `pending`; a replay or a status read then answers `sent`.
    return { paymentRef, status: lost || slow ? 'pending' : 'sent' };
  }

  async moveStatus(paymentRef: string): Promise<MoveStatusView> {
    const p = typeof paymentRef === 'string' && PAYMENT.test(paymentRef) ? this.payments.get(paymentRef) : undefined;
    if (!p) fail('UNKNOWN_ACCOUNT', 'Unknown payment');
    if (p.settleOnRead) {
      p.status = 'sent';
      p.settleOnRead = false;
    }
    return { status: p.status };
  }

  async *transactions(input: { accountRef: string; from: string; to: string }): AsyncGenerator<MemberAccountTransaction> {
    const a = this.accountOf(input.accountRef);
    const from = typeof input.from === 'string' ? Date.parse(input.from) : Number.NaN;
    const to = typeof input.to === 'string' ? Date.parse(input.to) : Number.NaN;
    if (Number.isNaN(from) || Number.isNaN(to)) fail('VALIDATION_FAILED', 'from and to must be ISO instants');
    for (const row of [...a.rows]) {
      const t = Date.parse(row.postedAt);
      if (t >= from && t < to && (this.listAt.get(row) ?? 0) <= this.clock.now().getTime()) yield { ...row, amount: { ...row.amount } };
    }
  }

  // Controls: the vendor's side, for tests.

  /** Puts money on the home (a credit row with no paymentRef). */
  fundHome(homeRef: string, amount: Money): void {
    const chapter = this.homeOrFail(homeRef);
    this.requirePositiveUsd(amount);
    this.postHome(chapter, 'credit', amount.minor, 'Funding');
    this.post(this.home(chapter).rows, 'credit', amount.minor, 'Funding');
  }

  /** Puts money on a per-diem account (a credit row with no paymentRef). It does not touch the home. */
  credit(accountRef: string, amount: Money): void {
    const a = this.accountOf(accountRef);
    this.requirePositiveUsd(amount);
    a.balance += amount.minor;
    this.post(a.rows, 'credit', amount.minor, 'Credit');
  }

  /** As `credit`, but the row is yielded by `transactions` only after the clock has advanced `listAfterMs` (its `postedAt` is now): the balance moves first, the listing follows. */
  creditListedLater(accountRef: string, amount: Money, listAfterMs: number): void {
    if (!Number.isSafeInteger(listAfterMs) || listAfterMs < 0) fail('VALIDATION_FAILED', 'listAfterMs must be a non-negative integer');
    const a = this.accountOf(accountRef);
    this.credit(accountRef, amount);
    this.listAt.set(a.rows[a.rows.length - 1]!, this.clock.now().getTime() + listAfterMs);
  }

  /** Changes a per-diem balance by a signed, non-zero USD `delta` with NO transaction row: a bank movement the listing never shows (T-1443). */
  adjustUnlisted(accountRef: string, delta: Money): void {
    const a = this.accountOf(accountRef);
    if (delta.currency !== 'USD' || typeof delta.minor !== 'bigint' || delta.minor === 0n) fail('VALIDATION_FAILED', 'delta must be a non-zero USD amount');
    a.balance += delta.minor;
  }

  /** What the provider lists on the account from now on (T-2319): its own digital card, none, that one and a second, or a physical one alone. */
  listCards(accountRef: string, cards: 'one' | 'none' | 'two' | 'physical'): void {
    const a = this.accountOf(accountRef);
    a.listed = cards === 'one' ? [a.cardRef] : cards === 'two' ? [a.cardRef, `k:${a.chapter}:${this.cardIds.next()}`] : [];
  }

  setStatus(accountRef: string, status: MemberAccountStatus): void {
    this.accountOf(accountRef).status = status;
  }

  /** The next first call with this key moves the money and answers `pending`; a replay or a status read then answers `sent`. */
  losePaymentAnswer(idempotencyKey: string): void {
    this.lost.add(idempotencyKey);
  }

  /** The next first call with this key answers `pending`; the next `moveStatus` read resolves it to `sent`. */
  pendingPayment(idempotencyKey: string): void {
    this.slow.add(idempotencyKey);
  }

  /** Moves the clock forward (a fixed clock only). */
  advance(ms: number): void {
    const c = this.clock as Partial<AdvanceableClock>;
    if (typeof c.advance !== 'function') fail('VALIDATION_FAILED', 'The clock cannot advance');
    c.advance(ms);
  }

  /** The home side of the books, read by a control, never through the port. */
  homeBalance(homeRef: string): Money {
    return USD(this.ownHome(homeRef).balance);
  }

  homeRows(homeRef: string): MemberAccountTransaction[] {
    return this.ownHome(homeRef).rows.map((r) => ({ ...r, amount: { ...r.amount } }));
  }

  private newAccount(chapter: string, ownerRef: string, status: MemberAccountStatus): Account {
    const cardRef = `k:${chapter}:${this.cardIds.next()}`;
    this.links.cardMade?.(cardRef, ownerRef);
    return { ref: `d:${chapter}:${this.accountIds.next()}`, ownerRef, cardRef, listed: [cardRef], chapter, status, balance: 0n, rows: [] };
  }

  private answer(bound: Bound): MoveResult {
    if ('rejection' in bound) return { status: 'rejected', reason: bound.rejection };
    if ('paymentRef' in bound) return { paymentRef: bound.paymentRef, status: this.payments.get(bound.paymentRef)!.status };
    return fail('IDEMPOTENCY_CONFLICT', 'The idempotency key was used with different input');
  }

  private post(rows: MemberAccountTransaction[], kind: 'credit' | 'debit', minor: bigint, memo: string, paymentRef?: string): void {
    rows.push({ transactionRef: this.txIds.next(), ...(paymentRef ? { paymentRef } : {}), kind, amount: USD(minor), postedAt: this.clock.now().toISOString(), memo });
  }

  private home(chapter: string): Home {
    let h = this.homes.get(chapter);
    if (!h) this.homes.set(chapter, (h = { balance: 0n, rows: [] }));
    return h;
  }

  private postHome(chapter: string, kind: 'credit' | 'debit', minor: bigint, memo: string): boolean {
    if (this.links.postHome) return this.links.postHome(chapter, kind, minor, memo);
    const h = this.home(chapter);
    if (kind === 'debit' && h.balance < minor) return false;
    h.balance += kind === 'credit' ? minor : -minor;
    return true;
  }

  /** A home whose money this simulator holds; one the bank holds is read on the bank's account. */
  private ownHome(homeRef: string): Home {
    if (this.links.postHome) fail('VALIDATION_FAILED', 'The bank holds this home: read its account there');
    return this.home(this.homeOrFail(homeRef));
  }

  private homeOrFail(homeRef: string): string {
    return homeOf(homeRef) ?? fail('UNKNOWN_ACCOUNT', 'Unknown home');
  }

  private requireKey(key: unknown): void {
    if (typeof key !== 'string' || key.length < MAX.keyMin || key.length > MAX.keyMax) fail('VALIDATION_FAILED', 'The idempotency key must be 8 to 128 characters');
  }

  private requirePositiveUsd(amount: Money): void {
    if (amount.currency !== 'USD') fail('VALIDATION_FAILED', 'only USD is supported');
    if (amount.minor <= 0n) fail('VALIDATION_FAILED', 'amount must be positive');
  }

  private accountOf(accountRef: string): Account {
    const a = isAccountRef(accountRef) ? this.accounts.get(accountRef) : undefined;
    return a ?? fail('UNKNOWN_ACCOUNT', 'Unknown account');
  }
}
