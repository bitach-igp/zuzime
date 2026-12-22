// A number as a contact holds it, made E.164 (T-1921, REQ-PAY-014). The answer is E.164 or nothing:
// a form this does not know is refused, never guessed.

/** The shape the API's lookup takes. */
const E164 = /^\+[1-9]\d{7,14}$/;
/** The exact lengths known: +1 and 10 digits; +972 and 8 or 9, a mobile (+9725) and 8. A longer one carries something else. */
const COUNTRY_LENGTHS: readonly [string, RegExp][] = [
  ['+1', /^\+1\d{10}$/],
  ['+972', /^\+972(5\d{8}|[1-46-9]\d{7,8})$/],
];
/** Spaces, dashes, dots, brackets and direction marks. */
const IGNORED = /[\s\p{Pd}\u2212.()[\]\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;
const ISRAELI_MOBILE = /^05\d{8}$/;
/** Area code: 2-9, then 0-8, never ending in 11; the exchange starts 2-9. */
const NORTH_AMERICAN = /^1?((?!\d11)[2-9][0-8]\d[2-9]\d{6})$/;

const known = (number: string): string | undefined => {
  if (!E164.test(number)) return undefined;
  const country = COUNTRY_LENGTHS.find(([code]) => number.startsWith(code));
  return !country || country[1].test(number) ? number : undefined;
};

/**
 * A national form is read as Israeli or North American by its shape, also where another country writes the same
 * shape: the member sees the full number, with its country code, in the field before anything is looked up.
 */
export function toE164(raw: string): string | undefined {
  const bare = raw.replace(IGNORED, '');
  // `011` is an international prefix only with a whole number behind it: national numbers begin so too.
  const international = /^(?:\+|00|011(?=\d{10}))(\d+)$/.exec(bare);
  if (international) {
    const number = `+${international[1]}`;
    // A "(0)" or a 0 after 972 is the in-country prefix left inside the international form: which digits to dial is a guess.
    if (/\(\s*0\s*\)/.test(raw) || number.startsWith('+9720')) return undefined;
    return known(number);
  }
  if (ISRAELI_MOBILE.test(bare)) return `+972${bare.slice(1)}`;
  const nanp = NORTH_AMERICAN.exec(bare);
  return nanp ? `+1${nanp[1]}` : undefined;
}
