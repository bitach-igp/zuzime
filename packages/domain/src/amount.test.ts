// TST-WAL-002, TST-PAY-001 (T-1892): the one reader for typed amounts. What it accepts it reads exactly; a comma or a space
// only groups thousands, so no text is read as a different amount from the one written.
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { parseMajor } from './index.ts';
import { format, money, type Currency } from './money.ts';

const CURRENCIES = ['ILS', 'USD'] as const;
const SIGN = { ILS: '₪', USD: '$' } as const;
const OTHER = { ILS: '$', USD: '₪' } as const;
const SEPARATORS = [',', ' ', '\u00a0', '\u202f'] as const;
const INT64_MAX = 2n ** 63n - 1n;

describe('TST-WAL-002, TST-PAY-001 parseMajor', () => {
  const accepted: [string, bigint][] = [
    ['0', 0n],
    ['0.00', 0n],
    ['50', 5_000n],
    ['49.9', 4_990n],
    ['49.90', 4_990n],
    ['0.05', 5n],
    ['1500.5', 150_050n],
    ['007', 700n],
    ['1,500', 150_000n],
    ['1 500', 150_000n],
    ['1\u00a0500', 150_000n],
    ['1\u202f500', 150_000n],
    ['1,234,567.89', 123_456_789n],
    ['  12 ', 1_200n],
    ['92233720368547758.07', INT64_MAX],
    ['92,233,720,368,547,758.07', INT64_MAX],
  ];
  const refused = [
    ...['', ' ', '.', '.5', '50.', '1.005', '-5', '+5', '−5', '1e3', '0x10', 'abc', 'NaN', 'Infinity'],
    // A comma or a space that does not group thousands.
    ...['1,50', '1 50', '12,5', '15,00', '1,5000', '1,500,00', ',50', '50,', '1,,500', '1  500', '1500 0', '1,500.5,0', '50 .5', '50. 5', '50.5 0'],
    // Two points.
    ...['1.5.0', '1.500.00', '1.5.', '1..5', '0.1.2', '1.50.000'],
    // Two kinds of separator, a group that starts with zero, other white space.
    ...['1,500 000', '1 500,000', '1\u00a0500 000', '0,500', '0 500', '05,000', '1\t500', '1\n500', '1\u2009500'],
    // Other digits and direction marks.
    ...['\u0661\u0665\u0660', '１５０', '\u200f1500', '1\u200e500', '1500\u2069', '\u061c5', '\u202b5\u202c'],
    // Beyond a signed 64-bit integer, and absurdly long.
    ...['92233720368547758.08', '100000000000000000', '9'.repeat(33), `${'0'.repeat(32)}1`, '9'.repeat(100_000)],
  ];

  describe.each(CURRENCIES)('%s', (currency) => {
    const sign = SIGN[currency];
    it.each(accepted)('reads %j', (text, minor) => {
      expect(parseMajor(text, currency)).toBe(minor);
    });
    it.each(refused)('refuses %j', (text) => {
      expect(parseMajor(text, currency)).toBeUndefined();
    });
    it('takes its own sign first or last', () => {
      for (const text of [`${sign}1500`, `${sign} 1500`, `1500${sign}`, `1500 ${sign}`, `1500\u00a0${sign}`, ` ${sign}1,500.00 `]) expect(parseMajor(text, currency), text).toBe(150_000n);
      expect(parseMajor(`${sign}92,233,720,368,547,758.07`, currency)).toBe(INT64_MAX);
    });
    it('refuses another sign, a sign inside or twice, and other space beside it', () => {
      const other = OTHER[currency];
      for (const text of [`${other}50`, `50 ${other}`, `1${sign}50`, `${sign}50${sign}`, `${sign}50 ${sign}`, `${sign}${sign}50`, `${sign}  50`, `50  ${sign}`, `${sign}\u00a050`, `50\u202f${sign}`, `50\t${sign}`, `${sign}-5`, sign]) {
        expect(parseMajor(text, currency), text).toBeUndefined();
      }
    });
    it('reads back what the app shows, in both languages', () => {
      for (const minor of [0n, 5n, 4_990n, 150_000n, 123_456_789n, INT64_MAX]) {
        for (const locale of ['en-US', 'he-IL'] as const) expect(parseMajor(format(money(minor, currency), locale), currency), locale).toBe(minor);
      }
    });
  });

  /** Every way of writing `minor` that is allowed: grouped or not, with as few decimals as hold it, with the sign or without. */
  const written = fc
    .record({
      currency: fc.constantFrom<Currency>(...CURRENCIES),
      minor: fc.oneof(fc.bigInt({ min: 0n, max: 10_000_000n }), fc.bigInt({ min: 0n, max: INT64_MAX })),
      separator: fc.constantFrom('', ...SEPARATORS),
      short: fc.boolean(),
      sign: fc.constantFrom('none', 'lead', 'leadSpace', 'trail', 'trailSpace', 'trailNbsp'),
    })
    .map(({ currency, minor, separator, short, sign }) => {
      const whole = (minor / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, separator);
      const cents = (minor % 100n).toString().padStart(2, '0');
      const frac = short ? cents.replace(/0+$/, '') : cents;
      const s = SIGN[currency];
      const n = frac ? `${whole}.${frac}` : whole;
      const text = { none: n, lead: s + n, leadSpace: `${s} ${n}`, trail: n + s, trailSpace: `${n} ${s}`, trailNbsp: `${n}\u00a0${s}` }[sign]!;
      return { text, currency, minor };
    });

  it('every amount written with and without grouping reads back exactly', () => {
    fc.assert(
      fc.property(written, ({ text, currency, minor }) => {
        expect(parseMajor(text, currency)).toBe(minor);
      }),
      { numRuns: 1000 },
    );
  });

  const piece = fc.constantFrom('0', '1', '5', '00', '500', '000', ...SEPARATORS, '.', '₪', '$', '\t', '-', '\u200f');
  const run = fc.array(piece, { maxLength: 9 }).map((p) => p.join(''));
  /** Also runs joined by points, so that texts with two points come up often. */
  const typed = fc.oneof(run, fc.array(fc.array(piece, { maxLength: 3 }).map((p) => p.join('')), { maxLength: 4 }).map((p) => p.join('.')));

  it('no accepted text changes its value: the only separators it holds are thousands groups', () => {
    fc.assert(
      fc.property(typed, fc.constantFrom<Currency>(...CURRENCIES), (text, currency) => {
        const minor = parseMajor(text, currency);
        if (minor === undefined) return;
        const parts = text.trim().replaceAll(SIGN[currency], '').trim().split('.');
        expect(parts.length).toBeLessThanOrEqual(2);
        const [whole = '', frac = ''] = parts;
        expect(frac).toMatch(/^\d{0,2}$/);
        const separators = new Set(whole.match(/\D/g));
        expect(separators.size).toBeLessThanOrEqual(1);
        const [first = '', ...rest] = whole.split(/\D/);
        if (rest.length) {
          expect(first).toMatch(/^[1-9]\d{0,2}$/);
          for (const group of rest) expect(group).toMatch(/^\d{3}$/);
        }
        expect(minor).toBe(BigInt(whole.replace(/\D/g, '')) * 100n + BigInt(frac.padEnd(2, '0')));
      }),
      { numRuns: 5000 },
    );
  });
});
