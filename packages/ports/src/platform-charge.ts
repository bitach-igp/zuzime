// PlatformChargePort (T-1526, ADR-019 decision 5, owner decision F8). ONE method: debit a member's per-diem account into the platform's
// charge account. At Crowded this is `POST /chapters/{chapterId}/payments/platform-charges`; its adapter belongs to the `member-account`
// binding (T-1145) and is NOT written here. There is no registry binding: a binding's interface is found with `isPlatformChargePort`.
//
// Rules every implementation follows:
// - `amount.minor` must be > 0n: a zero charge is the CALLER's skip (owner decision O2) and is VALIDATION_FAILED here so a bug cannot send one.
//   USD only while Crowded is USD only (ILS: VALIDATION_FAILED).
// - `description` is 1 to 100 characters of plain text, no control or bidi characters (statement text). It is passed through and never put
//   in an error. Nothing is logged.
// - `idempotencyKey` is a strict UUID v4 (8-4-4-4-12 hex, version nibble 4, variant 8 to b). Anything else, a v5 or free text included, is
//   VALIDATION_FAILED, checked before anything else. Derive it with `platformChargeKey(workflowKey)`; the adapter sends it unchanged and
//   must NOT hash it again.
// - The same key and the same input answer the same charge with its CURRENT status (that is the read: Crowded has no read endpoint). The same
//   key with other input is IDEMPOTENCY_CONFLICT. The vendor remembers a key only for a limited time (about 48 h at Crowded, open question
//   14): past it the same key may create a NEW charge, so a status replay must happen well inside that window.
// - A rejection is RETURNED, never thrown, and the key stays bound to it: a caller retries a rejection under a NEW key (dunning is the
//   workflow's, not a retry loop). No retries in the port.
// - Refs are opaque (`d:<chapterId>:<accountId>` at Crowded, from `ops.external_ref`).
//
// Domain mapping for callers (no new domain code): rejected INSUFFICIENT_FUNDS -> INSUFFICIENT_FUNDS; ACCOUNT_FROZEN / ACCOUNT_CLOSED ->
// FEATURE_OFF naming the status; NOT_AUTHORIZED -> CONSENT_REQUIRED; IDEMPOTENCY_CONFLICT -> 409; PROVIDER_UNAVAILABLE -> 503;
// UNKNOWN_ACCOUNT -> NOT_FOUND.
import { createHash } from 'node:crypto';
import type { Money } from '@zuz/domain';

export type PlatformChargeStatus = 'pending' | 'sent' | 'rejected';

export interface PlatformChargeInput {
  sourceAccountRef: string;
  amount: Money;
  description: string;
  idempotencyKey: string;
}

export type PlatformChargeRejection = 'INSUFFICIENT_FUNDS' | 'ACCOUNT_FROZEN' | 'ACCOUNT_CLOSED' | 'NOT_AUTHORIZED' | 'OTHER';

export type PlatformCharge =
  | { chargeRef: string; status: 'pending' | 'sent'; amount: Money }
  | { chargeRef: string; status: 'rejected'; amount: Money; reason: PlatformChargeRejection };

export type PlatformChargeErrorCode = 'VALIDATION_FAILED' | 'UNKNOWN_ACCOUNT' | 'IDEMPOTENCY_CONFLICT' | 'PROVIDER_UNAVAILABLE';

/** Messages are fixed text: they never carry the description, a ref or an amount. */
export class PlatformChargeError extends Error {
  readonly code: PlatformChargeErrorCode;
  constructor(code: PlatformChargeErrorCode, message: string) {
    super(message);
    this.code = code;
    this.name = 'PlatformChargeError';
  }
}

export interface PlatformChargePort {
  /** Debits `sourceAccountRef` into the platform's charge account. Same key and same input: the same charge with its CURRENT status (the read). Same key, other input: IDEMPOTENCY_CONFLICT. */
  collectPlatformCharge(input: PlatformChargeInput): Promise<PlatformCharge>;
}

/** True when a binding also implements PlatformChargePort (a method-exists guard, no registry capability). */
export function isPlatformChargePort(port: unknown): port is PlatformChargePort {
  const p = port as Partial<Record<keyof PlatformChargePort, unknown>> | null | undefined;
  return !!p && typeof p.collectPlatformCharge === 'function';
}

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const isUuidV4 = (key: string): boolean => typeof key === 'string' && UUID_V4.test(key);

/**
 * Deterministic UUID v4 for a workflow key: the same construction as `uuidFromKey` in `packages/adapters/src/crowded/map.ts` over
 * `'platform-charge:' + workflowKey` (SHA-1 over a fixed 16-byte namespace and the key, version nibble 4, variant 10xx). Same key, same
 * output, so a retry resends the same key. Pinned against `uuidFromKey` by a test vector (P14).
 */
export function platformChargeKey(workflowKey: string): string {
  const ns = Buffer.from('0190a0a000007000800000000000c0de', 'hex');
  const h = createHash('sha1').update(ns).update(`platform-charge:${workflowKey}`).digest();
  h[6] = (h[6]! & 0x0f) | 0x40;
  h[8] = (h[8]! & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
}
