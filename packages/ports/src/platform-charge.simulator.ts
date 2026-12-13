// PlatformChargePort simulator (T-1526). Stateful, in memory: accounts with a balance and a status, charges, and a key ledger on an
// injectable clock. A key last used longer ago than `keyRetentionMs` (default 48 h, as Crowded may forget it) is forgotten, so the same
// key then makes a NEW charge. A non-v4 key is refused first. A new charge on an open account with enough balance is `pending` and debits
// at once. Fixtures by source ref: `d:sim:outage` always throws PROVIDER_UNAVAILABLE; `d:sim:noauth` always returns
// `rejected NOT_AUTHORIZED` (a missing mandate); any other unseeded ref is UNKNOWN_ACCOUNT.
// Controls (for the simulator panel and tests): seedAccount, fund, settle, advance; read-only: balanceOf, `writes` (accepted debit
// attempts: a rejection by balance, status or mandate counts, a replay, a validation error and an outage do not) and `calls` (refs,
// amounts and keys only, never the description). Nothing here logs.
import { money } from '@zuz/domain';
import type { Money } from '@zuz/domain';
import { type AdvanceableClock, type Clock, fixedClock, Sequence } from './base.ts';
import {
  PlatformChargeError,
  type PlatformCharge,
  type PlatformChargeInput,
  type PlatformChargePort,
  type PlatformChargeRejection,
  isUuidV4,
} from './platform-charge.ts';

type AccountStatus = 'open' | 'frozen' | 'closed';
interface Account {
  status: AccountStatus;
  balance: bigint;
}
interface Stored {
  fingerprint: string;
  lastUsedAt: number;
  chargeRef: string;
}
interface ChargeRow {
  accountRef: string;
  amount: bigint;
  status: 'pending' | 'sent' | 'rejected';
  reason?: PlatformChargeRejection;
}

const DEFAULT_RETENTION_MS = 48 * 60 * 60 * 1000;
const OUTAGE_REF = 'd:sim:outage';
const NOAUTH_REF = 'd:sim:noauth';
const MAX_CENTS = BigInt(Number.MAX_SAFE_INTEGER);
// Control characters, format characters (bidi marks and isolates, BOM), line and paragraph separators.
const FORBIDDEN_TEXT = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const USD = (minor: bigint): Money => money(minor, 'USD');

export class PlatformChargeSimulator implements PlatformChargePort {
  readonly keyRetentionMs: number;
  readonly calls: Array<{ sourceAccountRef: string; amount: Money; idempotencyKey: string }> = [];
  private _writes = 0;
  private readonly clock: Clock;
  private readonly accounts = new Map<string, Account>();
  private readonly keys = new Map<string, Stored>();
  private readonly charges = new Map<string, ChargeRow>();
  private readonly ids = new Sequence('chg');

  constructor(opts: { clock?: Clock; keyRetentionMs?: number } = {}) {
    this.clock = opts.clock ?? fixedClock();
    this.keyRetentionMs = opts.keyRetentionMs ?? DEFAULT_RETENTION_MS;
  }

  get writes(): number {
    return this._writes;
  }

  // ---- controls ----
  seedAccount(ref: string, balance: Money, status: AccountStatus = 'open'): void {
    if (balance.currency !== 'USD' || balance.minor < 0n || balance.minor > MAX_CENTS) throw new PlatformChargeError('VALIDATION_FAILED', 'Invalid balance');
    this.accounts.set(ref, { status, balance: balance.minor });
  }
  fund(ref: string, amount: Money): void {
    const a = this.accounts.get(ref);
    if (!a) throw new PlatformChargeError('UNKNOWN_ACCOUNT', 'Unknown account');
    if (amount.currency !== 'USD' || amount.minor <= 0n || a.balance + amount.minor > MAX_CENTS) throw new PlatformChargeError('VALIDATION_FAILED', 'Invalid amount');
    a.balance += amount.minor;
  }
  balanceOf(ref: string): Money {
    const a = this.accounts.get(ref);
    if (!a) throw new PlatformChargeError('UNKNOWN_ACCOUNT', 'Unknown account');
    return USD(a.balance);
  }
  /** Resolves a charge: `sent` keeps the debit, `rejected` returns the money and replays as `rejected OTHER`. */
  settle(chargeRef: string, to: 'sent' | 'rejected'): void {
    const c = this.charges.get(chargeRef);
    if (!c || c.status !== 'pending') throw new PlatformChargeError('UNKNOWN_ACCOUNT', 'Unknown or settled charge');
    if (to === 'sent') c.status = 'sent';
    else {
      c.status = 'rejected';
      c.reason = 'OTHER';
      const a = this.accounts.get(c.accountRef);
      if (a) a.balance += c.amount;
    }
  }
  advance(ms: number): void {
    const c = this.clock as Partial<AdvanceableClock>;
    if (typeof c.advance !== 'function') throw new Error('PlatformChargeSimulator: the injected clock cannot advance');
    c.advance(ms);
  }

  // ---- port ----
  async collectPlatformCharge(input: PlatformChargeInput): Promise<PlatformCharge> {
    // Validation comes first and binds nothing.
    if (typeof input.idempotencyKey !== 'string' || !isUuidV4(input.idempotencyKey)) throw new PlatformChargeError('VALIDATION_FAILED', 'Idempotency key must be a UUID v4');
    const { amount, description, sourceAccountRef: ref } = input;
    if (!amount || amount.currency !== 'USD' || typeof amount.minor !== 'bigint' || amount.minor <= 0n || amount.minor > MAX_CENTS) throw new PlatformChargeError('VALIDATION_FAILED', 'Amount must be a positive USD amount');
    if (typeof description !== 'string' || description.length < 1 || description.length > 100 || FORBIDDEN_TEXT.test(description)) throw new PlatformChargeError('VALIDATION_FAILED', 'Invalid description');
    if (typeof ref !== 'string' || ref.length === 0) throw new PlatformChargeError('VALIDATION_FAILED', 'Invalid source account');

    const now = this.clock.now().getTime();
    const fingerprint = JSON.stringify([ref, amount.minor.toString(), description]);
    const bound = this.keys.get(input.idempotencyKey);
    if (bound && now - bound.lastUsedAt > this.keyRetentionMs) this.keys.delete(input.idempotencyKey);
    else if (bound) {
      if (bound.fingerprint !== fingerprint) throw new PlatformChargeError('IDEMPOTENCY_CONFLICT', 'Idempotency key was used with other input');
      bound.lastUsedAt = now;
      return this.view(bound.chargeRef);
    }

    if (ref === OUTAGE_REF) throw new PlatformChargeError('PROVIDER_UNAVAILABLE', 'Provider unavailable');
    const account = this.accounts.get(ref);
    if (!account && ref !== NOAUTH_REF) throw new PlatformChargeError('UNKNOWN_ACCOUNT', 'Unknown account');

    this._writes += 1;
    this.calls.push({ sourceAccountRef: ref, amount: USD(amount.minor), idempotencyKey: input.idempotencyKey });
    const chargeRef = this.ids.next();
    const reason: PlatformChargeRejection | undefined = !account
      ? 'NOT_AUTHORIZED'
      : account.status === 'frozen'
        ? 'ACCOUNT_FROZEN'
        : account.status === 'closed'
          ? 'ACCOUNT_CLOSED'
          : account.balance < amount.minor
            ? 'INSUFFICIENT_FUNDS'
            : undefined;
    if (reason) this.charges.set(chargeRef, { accountRef: ref, amount: amount.minor, status: 'rejected', reason });
    else {
      account!.balance -= amount.minor;
      this.charges.set(chargeRef, { accountRef: ref, amount: amount.minor, status: 'pending' });
    }
    this.keys.set(input.idempotencyKey, { fingerprint, lastUsedAt: now, chargeRef });
    return this.view(chargeRef);
  }

  private view(chargeRef: string): PlatformCharge {
    const c = this.charges.get(chargeRef)!;
    const amount = USD(c.amount);
    return c.status === 'rejected' ? { chargeRef, status: 'rejected', amount, reason: c.reason ?? 'OTHER' } : { chargeRef, status: c.status, amount };
  }
}
