// Finding the person to give an institution role to (T-2334, REQ-ADM-004): what was typed is read as a phone or a name, and a person found
// is cut down to what the Staff page shows. No server imports: the field's script uses it too. The typed text travels in a request body only.
import type { CustomerSummary } from '../data/types.ts';

/** The longest search the API takes. */
export const SEARCH_MAX = 200;

export type Wanted = { kind: 'search'; q: string } | { kind: 'part_number' } | { kind: 'nothing' };

/** What a phone is written with besides its digits: spaces, dashes, dots, brackets, and the marks that set writing direction. */
const SEPARATORS = /[\s\p{Pd}\p{Cf}.()[\]]/gu;
/** A whole number after `+` or `00`: North American and Israeli ones at their own lengths, any other within E.164's. */
const INTERNATIONAL = /^(?:1\d{10}|972\d{8,9}|(?!1|972)[1-9]\d{6,14})$/;

function wholeNumber(bare: string): string | undefined {
  const prefixed = /^(?:\+|00)(.*)$/.exec(bare);
  if (prefixed) {
    const digits = prefixed[1]!.replace(/^9720/, '972'); // `+972 (0)50…`: the local 0 is not part of the number
    return INTERNATIONAL.test(digits) ? `+${digits}` : undefined;
  }
  if (!/^\d{10}$/.test(bare)) return undefined;
  // A local number: one that starts with 0 is Israeli, any other American.
  return bare.startsWith('0') ? `+972${bare.slice(1)}` : `+1${bare}`;
}

export function wanted(typed: string): Wanted {
  const text = typed.trim();
  if (!text) return { kind: 'nothing' };
  const bare = text.replace(SEPARATORS, '');
  if (!/^\+?\d+$/.test(bare)) return { kind: 'search', q: text };
  const q = wholeNumber(bare);
  return q ? { kind: 'search', q } : { kind: 'part_number' };
}

export interface FoundPerson {
  partyId: string;
  name: string;
  last4: string;
  status: CustomerSummary['status'];
  /** The day the account was made. */
  made: string;
}

export const foundPerson = (c: CustomerSummary): FoundPerson => ({ partyId: c.partyId, name: c.displayName, last4: c.phone.replace(/\D/g, '').slice(-4), status: c.status, made: c.createdAt.slice(0, 10) });

export const canChoose = (p: FoundPerson): boolean => p.status !== 'closed';

export const NO_MATCH_WORDS = 'No match. Search finds a whole phone number, or a name on an institution’s roster. A person without a Zuz account first makes one in the app.';
export const PART_NUMBER_WORDS = 'Type the whole phone number: part of a number is not searched for.';
const failed = (why: string) => `${why} You can still paste the party id.`;

export type Found = { kind: 'people'; people: FoundPerson[] } | { kind: 'said'; words: string } | { kind: 'failed'; words: string };

/** Asks the console's own server. `typed` goes in the body; `path` carries none of it. */
export async function askPeople(path: string, typed: string): Promise<Found> {
  const unmade: Found = { kind: 'failed', words: failed('The search could not be made. Try again.') };
  try {
    const res = await fetch(path, { method: 'POST', body: new URLSearchParams({ q: typed }), credentials: 'same-origin', cache: 'no-store' });
    // An ended session is sent to sign-in.
    if (res.redirected) return { kind: 'failed', words: failed('Your session ended. Load the page again to sign in.') };
    if (res.status === 403) return { kind: 'failed', words: failed('Only admins search here.') };
    if (res.status === 429) return { kind: 'failed', words: failed('Too many tries. Wait a little, then try again.') };
    if (!res.ok) return unmade;
    const body = (await res.json()) as { people?: unknown; partNumber?: unknown };
    if (body.partNumber === true) return { kind: 'said', words: PART_NUMBER_WORDS };
    if (!Array.isArray(body.people)) return unmade;
    return body.people.length ? { kind: 'people', people: body.people as FoundPerson[] } : { kind: 'said', words: NO_MATCH_WORDS };
  } catch {
    return unmade;
  }
}
