// T-1848 (REQ-NOT-001): the amount a notice carries is text, in the notice's language. The Hebrew characters that set the direction are written as escapes.
import { money } from '@zuz/domain';
import { describe, expect, it } from 'vitest';
import { noticeAmount } from './amount.ts';

const he = (text: string) => `\u2067${text}\u2069`;

describe('REQ-NOT-001: the amount in a notice', () => {
  it('dollars and shekels in both languages', () => {
    expect(noticeAmount(money(123_450n, 'USD'), 'en')).toBe('$1,234.50');
    expect(noticeAmount(money(123_450n, 'ILS'), 'en')).toBe('\u20aa1,234.50');
    expect(noticeAmount(money(123_450n, 'USD'), 'he')).toBe(he('1,234.50\u00a0$'));
    expect(noticeAmount(money(123_450n, 'ILS'), 'he')).toBe(he('1,234.50\u00a0\u20aa'));
  });

  it('thousands, one minor unit, zero and the largest bigint amount are exact', () => {
    const cases: [bigint, string][] = [
      [0n, '0.00'],
      [1n, '0.01'],
      [99_999n, '999.99'],
      [100_000n, '1,000.00'],
      [100_000_000n, '1,000,000.00'],
      // One above what a double holds exactly, and the largest value of the column.
      [9_007_199_254_740_993n, '90,071,992,547,409.93'],
      [9_223_372_036_854_775_807n, '92,233,720,368,547,758.07'],
    ];
    for (const [minor, text] of cases) {
      expect(noticeAmount(money(minor, 'USD'), 'en')).toBe(`$${text}`);
      expect(noticeAmount(money(minor, 'ILS'), 'he')).toBe(he(`${text}\u00a0\u20aa`));
    }
  });

  it('the Hebrew text holds its isolates and the English none', () => {
    for (const currency of ['USD', 'ILS'] as const) {
      expect(noticeAmount(money(5_000n, currency), 'he')).toMatch(/^\u2067[\d,.]+\u00a0[$\u20aa]\u2069$/);
      // Plain ASCII but for the shekel sign.
      expect(noticeAmount(money(5_000n, currency), 'en')).toMatch(/^[$\u20aa][\d,.]+$/);
    }
  });

  it('a negative amount throws', () => {
    for (const language of ['en', 'he'] as const) expect(() => noticeAmount(money(-1n, 'USD'), language)).toThrow('never negative');
  });
});
