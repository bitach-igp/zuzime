// T-1501 (TST-AUTH-009 at the screen): the "My passkeys" model. Remove is offered on every passkey but the only one, which says why; the rows are
// the API's order; a missing nickname reads as the hint, never a full id; the words for the page's error and done codes.
import { describe, expect, it } from 'vitest';
import { doneWords, errorWords, LAST_PASSKEY_REASON, nicknameInput, ONE_PASSKEY_ADVICE, passkeysModel, type PasskeyItem } from './passkeys-view.ts';

const item = (over: Partial<PasskeyItem> = {}): PasskeyItem => ({ credentialIdHint: 'aB3_xZ', createdAt: '2026-12-15T09:30:00.000Z', ...over });

describe('passkeysModel', () => {
  it('the only passkey cannot be removed, and the row and the page both say why and ask for a second', () => {
    const m = passkeysModel([item()]);
    expect(m.rows).toHaveLength(1);
    expect(m.rows[0]).toMatchObject({ hint: 'aB3_xZ', removable: false, reason: LAST_PASSKEY_REASON });
    expect(m.advice).toBe(ONE_PASSKEY_ADVICE);
  });

  it('with two or more, every row can be removed, there is no reason and no advice', () => {
    const m = passkeysModel([item(), item({ credentialIdHint: 'k9Q-pL', nickname: 'Yubikey' })]);
    expect(m.rows.map((r) => r.removable)).toEqual([true, true]);
    expect(m.rows.every((r) => r.reason === undefined)).toBe(true);
    expect(m.advice).toBeUndefined();
  });

  it('no passkeys at all (a signed-in session always has one, but the page must not crash) offers no Remove', () => {
    expect(passkeysModel([])).toEqual({ rows: [], advice: ONE_PASSKEY_ADVICE });
  });

  it('labels by nickname or by the 6-character hint, shows added and last used in UTC, and posts Remove to the console route with the hint escaped', () => {
    const m = passkeysModel([item({ nickname: '  ', lastUsedAt: '2026-12-16T01:02:03.000Z' }), item({ credentialIdHint: 'a/b?c#', nickname: '<b>Key</b>' })]);
    expect(m.rows[0]).toMatchObject({ label: 'Passkey ending aB3_xZ', added: '2026-12-15 09:30 UTC', lastUsed: '2026-12-16 01:02 UTC', action: '/account/passkeys/aB3_xZ' });
    expect(m.rows[1]).toMatchObject({ label: '<b>Key</b>', lastUsed: 'Not used yet', action: '/account/passkeys/a%2Fb%3Fc%23' });
  });
});

describe('words', () => {
  it('nickname: trimmed, blank is none, capped at 60 characters', () => {
    expect(nicknameInput('  Work key ')).toBe('Work key');
    expect(nicknameInput('   ')).toBeUndefined();
    expect([...(nicknameInput('x'.repeat(80)) ?? '')]).toHaveLength(60);
  });

  it('the page words every refusal; STEP_UP_REQUIRED is left to the shell prompt', () => {
    expect(errorWords('CONFLICT')).toBe(LAST_PASSKEY_REASON);
    expect(errorWords('AMBIGUOUS')).toMatch(/same characters/);
    expect(errorWords('AMBIGUOUS')).not.toBe(errorWords('CONFLICT'));
    expect(errorWords('NOT_FOUND')).toMatch(/no longer/);
    expect(errorWords('FAILED')).toMatch(/not removed/);
    expect(errorWords('STEP_UP_REQUIRED')).toBeUndefined();
    expect(errorWords(undefined)).toBeUndefined();
    expect(doneWords('removed')).toMatch(/removed/);
    expect(doneWords('added')).toBe('Passkey added.');
    expect(doneWords('x')).toBeUndefined();
  });
});
