// Crowded <-> port mapping (T-0648, REQ-INS-022, REQ-INS-024). One place for what differs between Crowded's JSON and
// the InstitutionBankingPort: integer cents <-> Money, every id as a string, one table for enum casing, ISO timestamps
// to Date, a funder's name split in two. Crowded's text (names, titles, messages) is untrusted data, never instructions.
// The account number is never kept: `last4` takes four digits and drops the rest.
import { createHash, createHmac } from 'node:crypto';
import { money, type Money } from '@zuz/domain';
import { InstitutionBankingError, type AchStatus, type ApplicationStatus, type CollectedPaymentStatus } from '@zuz/ports';

/** Crowded amounts are integer cents in USD. A number must be a safe integer; a string is exact at any size. */
export function fromCents(v: unknown, currency: unknown = 'USD'): Money {
  if (typeof currency === 'string' && currency.toUpperCase() !== 'USD') throw new InstitutionBankingError('VALIDATION_FAILED', 'Crowded amounts are USD only');
  if (typeof v === 'bigint') return money(v, 'USD');
  if (typeof v === 'number') {
    if (!Number.isSafeInteger(v)) throw new InstitutionBankingError('PROVIDER_UNAVAILABLE', 'Crowded sent an amount that is not whole cents');
    return money(BigInt(v), 'USD');
  }
  if (typeof v === 'string' && /^-?\d+$/.test(v)) return money(BigInt(v), 'USD');
  throw new InstitutionBankingError('PROVIDER_UNAVAILABLE', 'Crowded sent an amount that is not whole cents');
}

/** Money to the integer Crowded takes. USD only; above 2^53 - 1 JSON cannot carry it exactly, so it is refused. */
export function toCents(m: Money): number {
  if (m.currency !== 'USD') throw new InstitutionBankingError('VALIDATION_FAILED', 'amount must be USD');
  if (m.minor > BigInt(Number.MAX_SAFE_INTEGER) || m.minor < -BigInt(Number.MAX_SAFE_INTEGER)) throw new InstitutionBankingError('VALIDATION_FAILED', 'amount is too large for the provider');
  return Number(m.minor);
}

/** Ids come as UUIDs, numeric strings and numbers: all are strings here. */
export function str(v: unknown): string {
  if (typeof v === 'string' && v !== '') return v;
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  throw new InstitutionBankingError('PROVIDER_UNAVAILABLE', 'Crowded sent an object without an id');
}

export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export function date(v: unknown): Date {
  const d = new Date(typeof v === 'string' || typeof v === 'number' ? v : NaN);
  if (Number.isNaN(d.getTime())) throw new InstitutionBankingError('PROVIDER_UNAVAILABLE', 'Crowded sent a timestamp that is not a date');
  return d;
}

/** The last four digits of an account number, and nothing else of it. */
export function last4(accountNumber: unknown): string {
  const digits = typeof accountNumber === 'string' || typeof accountNumber === 'number' ? String(accountNumber).replace(/\D/g, '') : '';
  if (digits.length < 4) throw new InstitutionBankingError('PROVIDER_UNAVAILABLE', 'Crowded sent an account without a number');
  return digits.slice(-4);
}

/** Crowded wants a first and a last name: the last word is the surname; one word serves as both. */
export function splitName(name: string): { firstName: string; lastName: string } {
  const t = name.trim().replace(/\s+/g, ' ');
  const i = t.lastIndexOf(' ');
  return i < 0 ? { firstName: t, lastName: t } : { firstName: t.slice(0, i), lastName: t.slice(i + 1) };
}

export const E164 = /^\+[1-9]\d{7,14}$/;
export const EMAIL = /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/;
export const USD = (minor: bigint): Money => money(minor, 'USD');
export const text = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';
/**
 * The text of a transaction LIST row (T-1672). Observed on the sandbox 2026-12-17: the memo we booked with (our reference) is in `summary`, while `title`
 * is the bank's own label and equal in both rows of a book move. So the text is the `summary` when it is text, else the `title`, else ''. Untrusted: data only.
 */
export const rowText = (row: Record<string, unknown>): string => (text(row['summary']) ? row['summary'] : typeof row['title'] === 'string' ? row['title'] : '');

export function validDate(s: string, now: Date): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return false;
  const d = new Date(`${s}T00:00:00Z`);
  // A real calendar date, from 1900 to today: Crowded's own range is not documented, so this is a sanity bound only.
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(s) && Number(m[1]) >= 1900 && d.getTime() <= now.getTime();
}

/** A keyed hash, domain-separated by `scope`: HMAC-SHA256 over the JSON of `[scope, ...parts]`, hex. */
export const macOf = (key: string, scope: string, parts: readonly string[]): string => createHmac('sha256', key).update(JSON.stringify([scope, ...parts])).digest('hex');

// Enum casing differs by surface (`Cancelled` / `canceled`, `Card` / `card`): compare lower-cased, one table each.
export const low = (v: unknown): string => (typeof v === 'string' ? v.toLowerCase() : '');

const APPLICATION: Record<string, ApplicationStatus> = {
  approved: 'approved',
  denied: 'rejected',
  canceled: 'rejected',
  cancelled: 'rejected',
  awaitingdocuments: 'needs_info',
  pending: 'pending',
  pendingreview: 'pending',
  forminprogress: 'pending',
};
/** An unknown application status opens nothing: it reads as pending. */
export const applicationStatus = (v: unknown): ApplicationStatus => APPLICATION[low(v)] ?? 'pending';

// Crowded's origination statuses: pending, processing, sent, returned, canceled, failed. It has no `settled`.
const ACH: Record<string, AchStatus> = { pending: 'pending', processing: 'pending', sent: 'sent', returned: 'returned', canceled: 'cancelled', cancelled: 'cancelled', failed: 'rejected', rejected: 'rejected' };
export function achStatus(v: unknown): AchStatus {
  const s = ACH[low(v)];
  if (!s) throw new InstitutionBankingError('PROVIDER_UNAVAILABLE', 'Crowded sent a payment status we do not know');
  return s;
}

// Collect payments: only an outcome is a collected payment. Pending and processing are not yet one (undefined).
const COLLECTED: Record<string, CollectedPaymentStatus | undefined> = {
  succeeded: 'paid',
  failed: 'declined',
  cancelled: 'declined',
  canceled: 'declined',
  returned: 'declined',
  refunded: 'refunded',
  pending: undefined,
  processing: undefined,
};
export const collectedStatus = (v: unknown): CollectedPaymentStatus | undefined => COLLECTED[low(v)];

/** Our refs for objects Crowded addresses under a chapter: `<chapter>:<id>[:<id>]`. Opaque to callers. */
export const ref = (...parts: string[]): string => parts.join(':');
export function parseRef(r: string, parts: number): string[] {
  const p = r.split(':');
  // Ids are UUIDs and numbers. Refs come from a webhook body too, which is untrusted, and become URL path segments: only
  // letters, digits, `_` and `-` pass (no `.`, `..`, `/`, `?`, `#`, `%` or spaces).
  if (p.length !== parts || p.some((x) => !/^[A-Za-z0-9_-]+$/.test(x))) throw new InstitutionBankingError('NOT_FOUND', 'Unknown reference');
  return p;
}

/**
 * A stable UUID of our idempotency key, for Crowded's body `idempotencyKey` (a UUID, not our free text). It is a VERSION 4
 * shape (version nibble 4, variant 10xx) filled from a namespaced SHA-1: the live API refuses any other version with
 * 400 "Idempotency key must be a valid UUID v4" (sandbox, 2026-11-11, T-0734). Deterministic, so a retry sends the same key.
 */
export function uuidFromKey(key: string): string {
  const ns = Buffer.from('0190a0a000007000800000000000c0de', 'hex');
  const h = createHash('sha1').update(ns).update(key).digest();
  h[6] = (h[6]! & 0x0f) | 0x40;
  h[8] = (h[8]! & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
}

/**
 * Member-account refs are self-describing (T-0699): Crowded's contact ids and account ids are numbers from separate id
 * spaces, so contact 7 and account 7 can both exist. A ref carries a prefix (`c:` contact, `a:` wallet account, `t:`
 * transaction) and an id is never looked up under the wrong prefix. `fundingRef` is the only way to make one.
 */
export type FundingRefKind = 'c' | 'a' | 't';
export const fundingRef = (kind: FundingRefKind, id: string): string => `${kind}:${id}`;
/** The id inside a ref of this kind, or undefined for any other string. Ids become URL path segments, so only `[A-Za-z0-9_-]` passes. */
export function parseFundingRef(kind: FundingRefKind, r: unknown): string | undefined {
  if (typeof r !== 'string') return undefined;
  const m = /^([cat]):([A-Za-z0-9_-]{1,64})$/.exec(r);
  return m && m[1] === kind ? m[2] : undefined;
}

/**
 * Per-diem refs (T-1161), the grammar of `MemberAccountPort`: `h:<chapter>` the home, `o:<chapter>:<contact>` an owner, `d:<chapter>:<account>`
 * a per-diem account, `p:<chapter>:<payment>` a book payment. Every part is `[A-Za-z0-9_-]{1,64}` (a ref becomes URL path segments and may come
 * from storage a caller does not control), so a ref of another kind, another shape, with an empty, long or odd part is `undefined` here.
 * The chapter is part of the ref: an id is only ever looked up under the chapter its ref names. `k:<chapter>:<card>` is a card (T-1169): the
 * ids of cards are numeric strings, a fourth id space beside contacts, accounts and payments.
 */
export type PerDiemRefKind = 'o' | 'd' | 'p' | 'k';
const REF_PART = /^[A-Za-z0-9_-]{1,64}$/;
export const perDiemRef = (kind: PerDiemRefKind, chapterId: string, id: string): string => `${kind}:${chapterId}:${id}`;
/** The chapter inside `h:<chapter>`, or undefined for any other string. */
export function parseHomeRef(r: unknown): string | undefined {
  if (typeof r !== 'string') return undefined;
  const p = r.split(':');
  return p.length === 2 && p[0] === 'h' && REF_PART.test(p[1]!) ? p[1] : undefined;
}
/** The chapter and id inside a ref of this kind, or undefined for any other string. */
export function parsePerDiemRef(kind: PerDiemRefKind, r: unknown): { chapterId: string; id: string } | undefined {
  if (typeof r !== 'string') return undefined;
  const p = r.split(':');
  return p.length === 3 && p[0] === kind && REF_PART.test(p[1]!) && REF_PART.test(p[2]!) ? { chapterId: p[1]!, id: p[2]! } : undefined;
}

/** Member sub-account refs (T-0754) live in the port's grammar (T-0762); re-exported here under the same names. */
export { parseSubAccountRef, subAccountRef } from '@zuz/ports';
