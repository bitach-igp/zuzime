// The name others see when they pay a member, are paid by them or are asked to pay (T-0531, REQ-PAY-008). The member types a first and a last name
// once; only the first name and the last name's initial are kept, and others see "Avi E.". Nothing else
// about the last name is stored, so a lookup (T-0530) can name a recipient without identifying a stranger.
// Both parts are personal data (class P1): sealed by the PII cipher under their column's name, never written
// or logged in plaintext. The member's own text: shown as text, never interpreted. Bearer only.
//
// A display name is a plain person's name (T-2168): at most two combining marks on a letter (three on a Hebrew letter), no letter or mark
// that draws nothing, a first name of at most three words, and neither the club's name nor a word for its support, team or security. A
// stored name that breaks the rule is not shown: its member reads as one who set none.
import { DomainError } from '@zuz/domain';
import type { PiiCipher } from '../crypto/pii.ts';
import type { Database } from '../db.ts';
import { ok, requirePrincipal, route, type Handler } from '../http.ts';

export const FIRST_NAME_MAX = 40;
const FIRST = 'identity.member_display_name.first_name';
const INITIAL = 'identity.member_display_name.last_initial';
const LAST_NAME_MAX = 80;
const FIRST_NAME_WORDS_MAX = 3;
/** A letter of any script with its combining marks: up to three on a Hebrew letter (shin or sin dot, dagesh and vowel), else two. */
const LETTER = '(?:(?=\\p{Script=Hebrew})\\p{L}\\p{M}{0,3}|(?!\\p{Script=Hebrew})\\p{L}\\p{M}{0,2})';
/** Letters, spaces, hyphens, apostrophes and Hebrew geresh/gershayim; it starts with a letter. */
const NAME = new RegExp(`^${LETTER}(?:${LETTER}|[' \\-׳״’.])*$`, 'u');
/** Letters and marks that draw nothing: blank fillers, joiners, variation selectors. */
const BLANK = /\p{Default_Ignorable_Code_Point}/u;

/** What a name may not hold: the club's name, and the words for its support, team and security. */
const RESERVED = { club: ['zuz', 'זוז'], roles: ['support', 'team', 'security', 'תמיכה', 'צוות', 'אבטחה'] };
/** One or more of the words, written together, each with or without the Hebrew article. */
const madeOf = (words: readonly string[]): RegExp => new RegExp(`^(?:ה?(?:${words.join('|')}))+$`, 'u');
const CLUB = madeOf(RESERVED.club);
const ANY_RESERVED = madeOf([...RESERVED.club, ...RESERVED.roles]);
/** Letters that read as other letters, under the letters they read as. A capital is listed by itself: its small letter may look different. */
const LOOKALIKES: Record<string, string> = {
  a: 'АаΑαɑᴀ',
  c: 'Ссᴄ',
  e: 'ЕеΕεҽᴇ',
  i: 'ІіӀΙιıɪ',
  m: 'МмΜᴍ',
  o: 'ОоΟοՕօᴏ',
  p: 'РрΡρᴘ',
  r: 'Ггᴦʀ',
  s: 'Ѕѕꜱ',
  t: 'ТтΤτᴛ',
  u: 'Սսυᴜ',
  y: 'УуҮүΥγʏ',
  z: 'Ζᴢ',
  וו: '\u05F0', // double vav
};
const READS_AS = new Map(Object.entries(LOOKALIKES).flatMap(([as, letters]) => [...letters].map((letter) => [letter, as] as const)));

/** An apostrophe or geresh does not end a word ("ז׳וז׳ו" is one), except before a final English "s": "Team's" holds "team". */
const APOSTROPHES = /['’ʼ׳](?!s(?![\p{Ll}\p{Lo}]))/gu;
/** A final nun reads as a vav. */
const EVERY_FINAL_NUN = /ן/g;
/** The same, leaving one that ends a longer word as it is written. */
const INNER_FINAL_NUN = /^ן|ן(?!$)/g;

/** The words of a name as they read: compatibility forms opened, marks dropped, look-alikes and case folded. */
const wordsOf = (name: string, finalNun = EVERY_FINAL_NUN): string[] =>
  Array.from(name.normalize('NFKD').replace(/\p{M}/gu, ''), (c) => READS_AS.get(c) ?? c)
    .join('')
    .toLowerCase()
    .replace(APOSTROPHES, '')
    .split(/[^\p{L}]+|\p{Lm}+/u)
    .filter(Boolean)
    .map((word) => word.replace(finalNun, 'ו'));

/** True when a run of whole words, written together, matches: "Z u Z" does, "Zuzana" does not. */
const holds = (words: readonly string[], term: RegExp): boolean => words.some((_, from) => words.slice(from).some((__, more) => term.test(words.slice(from, from + more + 1).join(''))));

/**
 * The initial counts towards the club's name only: a first name such as "Téa" with an M after it is a person's. So is "זן" with a ז after
 * it: beside the initial, a final nun that ends a word stays a nun.
 */
const isReserved = (firstName: string, lastInitial: string | undefined): boolean =>
  holds(wordsOf(firstName), ANY_RESERVED) || holds(wordsOf(`${firstName} ${lastInitial ?? ''}`, INNER_FINAL_NUN), CLUB);

const isPlain = (part: string): boolean => NAME.test(part) && !BLANK.test(part);
const isFirstName = (firstName: string): boolean => isPlain(firstName) && firstName.split(' ').length <= FIRST_NAME_WORDS_MAX;

export interface DisplayName {
  /** "Avi E.", or "Avi" with no last name; absent until the member sets one. */
  displayName?: string;
  firstName?: string;
  lastInitial?: string;
  updatedAt?: string;
}

/** "Avi" and "E" read as "Avi E."; a first name alone reads as itself. */
export const formatDisplayName = (firstName: string, lastInitial: string | undefined): string => (lastInitial ? `${firstName} ${lastInitial}.` : firstName);

/** The parts kept from what the member typed: the first name, tidied, and the last name's first letter. */
export function parseName(input: { firstName?: unknown; lastName?: unknown }): { firstName: string; lastInitial?: string } {
  const tidy = (v: unknown) => (typeof v === 'string' ? v.normalize('NFC').replace(/\s+/g, ' ').trim() : '');
  const firstName = tidy(input.firstName);
  const lastName = tidy(input.lastName);
  if (!firstName || firstName.length > FIRST_NAME_MAX || !isFirstName(firstName)) throw new DomainError('VALIDATION_FAILED', `firstName must be 1 to ${FIRST_NAME_MAX} letters`, { field: 'firstName' });
  if (lastName && (lastName.length > LAST_NAME_MAX || !isPlain(lastName))) throw new DomainError('VALIDATION_FAILED', 'lastName must be letters', { field: 'lastName' });
  const initial = lastName ? [...lastName][0]!.toLocaleUpperCase() : undefined;
  if (isReserved(firstName, initial)) throw new DomainError('VALIDATION_FAILED', 'choose another name', { field: 'firstName' });
  return { firstName, ...(initial ? { lastInitial: initial } : {}) };
}

interface NameRow { first_name: Uint8Array; last_initial: Uint8Array | null; updated_at: string | Date }

export class DisplayNameService {
  private readonly db: Database;
  private readonly pii: PiiCipher;
  constructor(db: Database, pii: PiiCipher) {
    this.db = db;
    this.pii = pii;
  }

  async get(partyId: string): Promise<DisplayName> {
    const r = await this.db.query<NameRow>('select first_name, last_initial, updated_at from identity.member_display_name where party_id = $1', [partyId]);
    return this.name(r.rows[0]);
  }

  /**
   * `get` for many ids in one query (T-0776): each distinct id once, in the order first asked, `{}` for an id with
   * no row, as `get` answers it. An empty list reads nothing.
   */
  async getMany(partyIds: readonly string[]): Promise<Map<string, DisplayName>> {
    const ids = [...new Set(partyIds)];
    if (ids.length === 0) return new Map();
    const r = await this.db.query<NameRow & { party_id: string }>('select party_id, first_name, last_initial, updated_at from identity.member_display_name where party_id = any($1::uuid[])', [ids]);
    const rows = new Map(r.rows.map((row) => [row.party_id, row]));
    return new Map(ids.map((id) => [id, this.name(rows.get(id))]));
  }

  private name(row: NameRow | undefined): DisplayName {
    if (!row) return {};
    const firstName = this.pii.open(row.first_name, FIRST);
    const lastInitial = row.last_initial ? this.pii.open(row.last_initial, INITIAL) : undefined;
    if (!isFirstName(firstName) || (lastInitial && !isPlain(lastInitial)) || isReserved(firstName, lastInitial)) return {};
    return { displayName: formatDisplayName(firstName, lastInitial), firstName, ...(lastInitial ? { lastInitial } : {}), updatedAt: new Date(row.updated_at).toISOString() };
  }

  async set(partyId: string, input: { firstName?: unknown; lastName?: unknown }, now: Date): Promise<DisplayName> {
    const { firstName, lastInitial } = parseName(input);
    await this.db.query(
      `insert into identity.member_display_name (party_id, first_name, last_initial, updated_at) values ($1, $2, $3, $4)
       on conflict (party_id) do update set first_name = excluded.first_name, last_initial = excluded.last_initial, updated_at = excluded.updated_at`,
      [partyId, this.pii.seal(firstName, FIRST), lastInitial ? this.pii.seal(lastInitial, INITIAL) : null, now],
    );
    return { displayName: formatDisplayName(firstName, lastInitial), firstName, ...(lastInitial ? { lastInitial } : {}), updatedAt: now.toISOString() };
  }
}

/** GET and PATCH /me/display-name. */
export function displayNameHandlers(names: DisplayNameService): Record<string, Handler> {
  return {
    getDisplayName: route(async (req) => ok(await names.get(requirePrincipal(req).partyId))),
    updateDisplayName: route(async (req) => {
      const p = requirePrincipal(req);
      const b = (req.body ?? {}) as { firstName?: unknown; lastName?: unknown };
      return ok(await names.set(p.partyId, { firstName: b.firstName, lastName: b.lastName }, req.now));
    }),
  };
}
