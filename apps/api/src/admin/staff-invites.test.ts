// T-1508 (a) TST-AUTH-009: invite codes are 16 random bytes as 26 Crockford base32 characters in five groups; the hash is the only
// thing stored, and it never contains the code.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { FOUNDING_INVITE_TTL_MS, INVITE_TTL_MS, REENROLMENT_INVITE_TTL_MS, inviteHash, newInviteCode, normaliseInviteCode } from './staff-invites.ts';

const SHAPE = /^[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{6}$/;
const HOUR = 3_600_000;

describe('T-1508 (a) invite codes', () => {
  it('a new code has the shown shape and round-trips through normalise with case, spaces, dashes and look-alikes', () => {
    fc.assert(
      fc.property(fc.uint8Array({ minLength: 16, maxLength: 16 }), fc.constantFrom(' ', '-', '  ', ''), (bytes, sep) => {
        const code = newInviteCode(bytes);
        expect(code).toMatch(SHAPE);
        const plain = normaliseInviteCode(code);
        expect(plain).toHaveLength(26);
        expect(normaliseInviteCode(code.toLowerCase().split('-').join(sep))).toBe(plain);
        // Look-alikes: 1 may be typed I or L, 0 may be typed O.
        const sloppy = code.replaceAll('1', 'l').replaceAll('0', 'o');
        expect(normaliseInviteCode(sloppy)).toBe(plain);
        expect(normaliseInviteCode(code.replaceAll('1', 'I').replaceAll('0', 'O'))).toBe(plain);
      }),
    );
  });
  it('a wrong length, a U or any other character is refused', () => {
    const code = newInviteCode();
    const plain = normaliseInviteCode(code);
    for (const bad of [plain.slice(1), `${plain}0`, `U${plain.slice(1)}`, `${plain.slice(1)}!`, '', 'abc', plain.replace(/.$/, 'u'), `${plain.slice(1)}é`]) {
      expect(() => normaliseInviteCode(bad)).toThrowError(expect.objectContaining({ code: 'UNAUTHENTICATED', message: 'Invite code not valid' }));
    }
  });
  it('two codes differ, and the hash of a code never contains the code', () => {
    expect(newInviteCode()).not.toBe(newInviteCode());
    fc.assert(
      fc.property(fc.uint8Array({ minLength: 16, maxLength: 16 }), (bytes) => {
        const code = newInviteCode(bytes);
        const h = inviteHash(code);
        expect(h).toBe(inviteHash(code.toLowerCase().replaceAll('-', ' ')));
        expect(h).not.toContain(normaliseInviteCode(code));
        expect(h).not.toContain(code);
        expect(h).not.toBe(inviteHash(newInviteCode()));
      }),
    );
  });
  it('the lifetimes are founding 24 h, invite 72 h, re-enrolment 24 h', () => {
    expect([FOUNDING_INVITE_TTL_MS, INVITE_TTL_MS, REENROLMENT_INVITE_TTL_MS]).toEqual([24 * HOUR, 72 * HOUR, 24 * HOUR]);
  });
});
