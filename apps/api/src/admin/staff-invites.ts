// Staff invite codes (T-1508, ADR-020 section 3): 16 random bytes as 26 Crockford base32 characters, shown in five groups. Only the
// hash is stored; typing is forgiving (case, spaces, dashes, I/L for 1, O for 0) and everything else is one "not valid".
import { randomBytes } from 'node:crypto';
import { DomainError } from '@zuz/domain';
import { sha256Url } from '../crypto/hash.ts';

const HOUR_MS = 3_600_000;
export const FOUNDING_INVITE_TTL_MS = 24 * HOUR_MS;
export const INVITE_TTL_MS = 72 * HOUR_MS;
export const REENROLMENT_INVITE_TTL_MS = 24 * HOUR_MS;

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const PLAIN = /^[0-9A-HJKMNP-TV-Z]{26}$/;

export const inviteNotValid = (): DomainError => new DomainError('UNAUTHENTICATED', 'Invite code not valid');

/** A code from 16 bytes (random by default; a test passes its own so a failure shrinks), `XXXXX-XXXXX-XXXXX-XXXXX-XXXXXX`: 128 bits, padded to 130 so the first character is 0 to 7. */
export function newInviteCode(bytes: Uint8Array = randomBytes(16)): string {
  let n = BigInt(`0x${Buffer.from(bytes).toString('hex')}`);
  let s = '';
  for (let i = 0; i < 26; i++, n >>= 5n) s = ALPHABET[Number(n & 31n)]! + s;
  return [s.slice(0, 5), s.slice(5, 10), s.slice(10, 15), s.slice(15, 20), s.slice(20)].join('-');
}

/** The 26 plain characters of what a person typed, or the one refusal. */
export function normaliseInviteCode(input: string): string {
  const plain = input.toUpperCase().replace(/[\s-]/g, '').replace(/[IL]/g, '1').replace(/O/g, '0');
  if (!PLAIN.test(plain)) throw inviteNotValid();
  return plain;
}

export const inviteHash = (code: string): string => sha256Url(normaliseInviteCode(code));
