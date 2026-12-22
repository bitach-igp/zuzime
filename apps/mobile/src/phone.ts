// A number as a contact holds it, made E.164 (T-1921, REQ-PAY-014). The answer is E.164 or nothing:
// a form this does not know is refused, never guessed.

/** The shape the API's lookup takes. */
const E164 = /^\+[1-9]\d{7,14}$/;
/** Spaces, dashes, dots, brackets and direction marks. */
const IGNORED = /[\s\p{Pd}\u2212.()[\]\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;
const ISRAELI_MOBILE = /^05\d{8}$/;
/** Area code: 2-9, then 0-8, never ending in 11; the exchange starts 2-9. */
const NORTH_AMERICAN = /^1?((?!\d11)[2-9][0-8]\d[2-9]\d{6})$/;

export function toE164(raw: string): string | undefined {
  const bare = raw.replace(IGNORED, '');
  const international = /^(?:\+|00|011)(\d+)$/.exec(bare);
  if (international) {
    const number = `+${international[1]}`;
    // A "(0)" or a 0 after 972 is the in-country prefix left inside the international form: which digits to dial is a guess.
    if (/\(\s*0\s*\)/.test(raw) || number.startsWith('+9720')) return undefined;
    return E164.test(number) ? number : undefined;
  }
  if (ISRAELI_MOBILE.test(bare)) return `+972${bare.slice(1)}`;
  const nanp = NORTH_AMERICAN.exec(bare);
  return nanp ? `+1${nanp[1]}` : undefined;
}
