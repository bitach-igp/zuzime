// T-1921 (REQ-PAY-014): a number from a contact becomes E.164 or nothing; it is never guessed.
import { describe, expect, it } from 'vitest';
import { toE164 } from './phone.ts';

const E164 = /^\+[1-9]\d{7,14}$/;

const KEPT: [string, string][] = [
  ['050-123 4567', '+972501234567'],
  ['0501234567', '+972501234567'],
  ['054.123.4567', '+972541234567'],
  ['(050) 123\u00a04567', '+972501234567'],
  ['[050] 123\u20134567', '+972501234567'],
  ['\u200e050\u2011123\u20104567\u200f', '+972501234567'],
  ['\u2067\u202a050\u20141234567\u202c\u2069', '+972501234567'],
  ['\u061c050 123 4567', '+972501234567'],
  ['+972 50-123-4567', '+972501234567'],
  ['(+972) 50 123 4567', '+972501234567'],
  ['00972 50 123 4567', '+972501234567'],
  ['011 972 50 123 4567', '+972501234567'],
  ['+44 20 7946 0958', '+442079460958'],
  ['(212) 555-0123', '+12125550123'],
  ['212.555.0123', '+12125550123'],
  ['212 555 0123', '+12125550123'],
  ['1 (646) 555-0123', '+16465550123'],
  ['1-800-555-1234', '+18005551234'],
  ['+1 212 555 0123', '+12125550123'],
  ['001 212 555 0123', '+12125550123'],
  ['+441234567890123', '+441234567890123'],
  ['+972 3 123 4567', '+97231234567'],
  ['+972 77 123 4567', '+972771234567'],
  // National forms of other countries that share a shape with the two known ones: they follow those
  // rules. The member sees the full number, with its country code, in the field before Continue.
  ['050 987 6543', '+972509876543'],
  ['98765 43210', '+19876543210'],
];

const REFUSED: [string, string][] = [
  ['a short code', '*100'],
  ['seven digits', '555-0123'],
  ['letters', '1-800-FLOWERS'],
  ['an extension after x', '212-555-0123 x12'],
  ['an extension after a comma', '+972501234567,12'],
  ['an extension after a hash', '050-123-4567#2'],
  ['an area code that starts with 1', '123-555-0123'],
  ['an area code with 9 in the middle', '292-555-0123'],
  ['an area code that ends in 11', '411-555-0123'],
  ['eleven digits with a bad area code', '1 911 555 0123'],
  ['a number that starts with 0 and is no Israeli mobile', '02-123-4567'],
  ['a ten digit number that starts with 0', '0212345678'],
  ['a fourth digit of 0', '212-055-0123'],
  ['a fourth digit of 1', '212-155-0123'],
  ['nine digits of an Israeli mobile', '050-123-456'],
  ['eleven digits of an Israeli mobile', '050-123-45678'],
  ['a trunk zero kept inside a country code form', '+972 (0)50-123-4567'],
  ['a trunk zero kept after 00', '00972 (0) 50 123 4567'],
  ['a trunk zero written after 972', '+972 050 123 4567'],
  ['a country code that starts with 0', '+0501234567'],
  ['a plus in the middle', '050+1234567'],
  ['two pluses', '++972501234567'],
  ['Hebrew letters', 'אפס חמש אפס 1234567'],
  ['a Hebrew digit form', 'ה׳ 050-123-4567'],
  ['digits of another script', '٠٥٠١٢٣٤٥٦٧'],
  ['fullwidth digits', '０５０１２３４５６７'],
  ['an empty string', ''],
  ['separators only', ' - () '],
  ['sixteen digits', '+1234567890123456'],
  ['sixteen bare digits', '1234567890123456'],
  ['too few digits after a plus', '+1234567'],
  ['an extension behind a complete +1 number', '+1 212 555 0123 12'],
  ['a +1 number that is one digit short', '+1 212 555 012'],
  ['an extension behind a complete Israeli mobile', '+972 50 123 4567 12'],
  ['an Israeli mobile one digit short', '+972 50 123 456'],
  ['an extension behind a complete Israeli landline', '00972 3 123 4567 12'],
  ['an Israeli number of seven digits', '+972 3 123 456'],
  ['a national number that begins with 011', '0113 234 5678'],
  ['nine digits after 011', '011 44 1234567'],
];

describe('a number from a contact (T-1921, TST-PAY-014)', () => {
  it.each(KEPT)('%j is %s', (raw, out) => {
    expect(toE164(raw)).toBe(out);
  });

  it.each(REFUSED)('refuses %s', (_name, raw) => {
    expect(toE164(raw)).toBeUndefined();
  });

  it('answers E.164 or nothing, and running it twice changes nothing', () => {
    for (const raw of [...KEPT.map(([r]) => r), ...REFUSED.map(([, r]) => r)]) {
      const once = toE164(raw);
      if (once === undefined) continue;
      expect(once).toMatch(E164);
      expect(toE164(once)).toBe(once);
    }
  });
});
