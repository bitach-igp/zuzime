// T-2175 (REQ-NOT-001, TST-NOT-001): the key of a notice about a transfer is the transfer's own key only when that is a UUID or has a letter in it.
import { describe, expect, it } from 'vitest';
import { uuidv7 } from '@zuz/domain';
import { noticeKey } from './tell.ts';

const transfer = { id: uuidv7() };

describe('noticeKey (REQ-NOT-001)', () => {
  it.each([
    ['a UUID', '0198c2a4-7b1e-7c3a-9f21-5d8e4a6b1c02'],
    ['a UUID of digits only', '01980000-1111-7222-8333-444455556666'],
    ['letters and digits', 'send-7f3a91c2'],
    ['one letter among digits', '1234567a'],
    ['a capital letter among digits', '1234567A'],
  ])('keeps a key that is %s', (_name, key) => {
    expect(noticeKey(transfer, key, 'notify')).toBe(`${key}:notify`);
    expect(noticeKey(transfer, key, 'notify')).toBe(noticeKey(transfer, key, 'notify'));
  });

  it.each([
    ['digits only', '12345678'],
    ['digits and hyphens', '050-123-4567'],
    ['digits, colons and underscores', '2026_12:000017'],
    ['other characters', 'key/with space'],
    ['too long', `a${'1'.repeat(200)}`],
  ])("gives the transfer's id for a key of %s, the same on a replay", (_name, key) => {
    expect(noticeKey(transfer, key, 'failed')).toBe(`transfer.${transfer.id}:failed`);
    expect(noticeKey(transfer, key, 'failed')).toBe(noticeKey(transfer, key, 'failed'));
  });
});
