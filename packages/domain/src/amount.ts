// An amount as a member types it (T-1892), read into minor units. Every amount field of the app uses this one reader.
import type { Currency } from './money.ts';

/** The currency's own sign, first or last. */
const SIGN: Record<Currency, RegExp> = { ILS: /^₪ ?|[ \u00a0]?₪$/, USD: /^\$ ?|[ \u00a0]?\$$/ };
/** Longer than any amount that fits, so a huge text never becomes a bigint. */
const LONGEST = 32;
/** The largest signed 64-bit integer: what the ledger can hold. */
const MOST = 2n ** 63n - 1n;

/**
 * Minor units, or undefined when the text is not one amount. Digits with at most two decimals after a point. A comma or a space
 * only groups thousands, one kind per amount, so "1,50" or "1 50" is refused rather than read as 150. Another currency's sign,
 * other digits and direction marks are refused too. Zero answers zero.
 */
export function parseMajor(text: string, currency: Currency): bigint | undefined {
  const typed = text.trim();
  if (typed.length > LONGEST) return undefined;
  const m = /^(\d+|[1-9]\d{0,2}([, \u00a0\u202f])\d{3}(?:\2\d{3})*)(?:\.(\d{1,2}))?$/.exec(typed.replace(SIGN[currency], ''));
  if (!m) return undefined;
  const minor = BigInt(m[1]!.replace(/\D/g, '')) * 100n + BigInt((m[3] ?? '').padEnd(2, '0'));
  return minor <= MOST ? minor : undefined;
}
