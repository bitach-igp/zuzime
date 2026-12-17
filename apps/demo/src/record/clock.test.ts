// T-1673: when a recording may use the admin console's own staff sign-in. That sign-in is signed at real time and the API checks it at the
// shared clock, 60 seconds old at most, so it only works while no recording has moved the clock.
import { describe, expect, it } from 'vitest';
import { CLOCK_SKEW_MS, clockMoved } from './clock.ts';

const REAL = Date.parse('2026-12-17T12:00:00.000Z');

describe('clockMoved', () => {
  it('(a) a clock on real time, or a few seconds off it, is not moved', () => {
    expect(clockMoved(new Date(REAL), REAL)).toBe(false);
    expect(clockMoved(new Date(REAL + 5_000), REAL)).toBe(false);
    expect(clockMoved(new Date(REAL - 5_000), REAL)).toBe(false);
  });

  it('(a2) the panel clock only runs ahead: a clock behind real time is not a move', () => {
    expect(clockMoved(new Date(REAL - 3_600_000), REAL)).toBe(false);
  });

  it('(b) the limit is the 60 seconds the API accepts a console assertion for: at it is not moved, one millisecond past it is', () => {
    expect(CLOCK_SKEW_MS).toBe(60_000);
    expect(clockMoved(new Date(REAL + 60_000), REAL)).toBe(false);
    expect(clockMoved(new Date(REAL + 60_001), REAL)).toBe(true);
  });

  it('(c) the moves the recordings make are moved: the 24 h of REC-13 (and its minute), the 5 days of REC-02, the 2 h of REC-06', () => {
    expect(clockMoved(new Date(REAL + 86_400_000 + 60_000), REAL)).toBe(true);
    expect(clockMoved(new Date(REAL + 5 * 86_400_000), REAL)).toBe(true);
    expect(clockMoved(new Date(REAL + 2 * 3_600_000 + 60_000), REAL)).toBe(true);
  });

  it('(d) it reads the real clock when none is given', () => {
    expect(clockMoved(new Date())).toBe(false);
    expect(clockMoved(new Date(Date.now() + 3_600_000))).toBe(true);
  });
});
