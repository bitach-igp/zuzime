// T-1941 (TST-UX-001, REQ-UX-001): a money line keeps its size where it fits and shrinks, by estimate, where the
// phone's text size would cut it. The widths are what a 390 and a 320 point screen leave the balance card
// (20 gutters, 22 inside) and the amount entry (20 gutters).
import { describe, expect, it } from 'vitest';
import { fitFontSize } from './fit-text.ts';

/** The estimate, in units of the font size: 0.98 for a shekel sign, 0.32 for a comma or a point, 0.67 for the rest. */
const units = (text: string) => [...text].reduce((sum, ch) => sum + (ch === '₪' ? 0.98 : ch === ',' || ch === '.' ? 0.32 : 0.67), 0);
/**
 * The widest bold glyphs measured in the fonts the app can draw with (Inter and Rubik, the two families the theme names,
 * and Roboto, Noto Sans Hebrew and Heebo as fallbacks), with tabular digits: Rubik has the widest digit, `$` and `₪`.
 */
const widest = (text: string) =>
  [...text.replace(/[\u200e\u200f]/g, '')].reduce((sum, ch) => sum + (ch === '₪' ? 0.971 : ch === ',' || ch === '.' ? 0.292 : /[ \u00a0]/.test(ch) ? 0.27 : 0.668), 0);
const HERO = { text: '₪1,240.50', base: 44, min: 16 };
const ENTRY = { text: '$50.00', base: 68, min: 28 };

describe('TST-UX-001 fitFontSize', () => {
  it('leaves the balance and the amount at their size on a 390 point screen', () => {
    expect(fitFontSize({ ...HERO, width: 306, fontScale: 1 })).toBe(44);
    expect(fitFontSize({ ...ENTRY, width: 350, fontScale: 1 })).toBe(68);
  });

  it('takes the largest size that still fits at 320 points with text at 200%', () => {
    for (const [line, width] of [[HERO, 236], [ENTRY, 280]] as const) {
      const size = fitFontSize({ ...line, width, fontScale: 2 });
      expect(size).toBeLessThan(line.base);
      expect(size).toBeGreaterThan(line.min);
      expect(size * 2 * units(line.text)).toBeLessThanOrEqual(width);
      expect((size + 1) * 2 * units(line.text)).toBeGreaterThan(width);
    }
  });

  it('counts a comma and a point as narrower than a digit', () => {
    const at = (text: string) => fitFontSize({ text, base: 100, min: 1, width: 100, fontScale: 1 });
    expect(at('1111')).toBe(37);
    expect(at('1,.1')).toBe(50);
  });

  it('takes a shekel sign as wider than a digit', () => {
    const at = (text: string) => fitFontSize({ text, base: 100, min: 1, width: 100, fontScale: 1 });
    expect(at('₪111')).toBe(33);
    expect(at('$111')).toBe(37);
  });

  it('keeps a shekel amount of any length up to a thousand million on one line at 320 points and 200%, in the widest glyphs', () => {
    for (let digits = 1; digits <= 9; digits++) {
      const whole = BigInt('987654321'.slice(0, digits)).toLocaleString('en-US');
      for (const text of [`₪${whole}.88`, `-₪${whole}.88`, `\u200f${whole}.88\u00a0\u200f₪`]) {
        for (const width of [236, 280]) {
          const size = fitFontSize({ text, base: 68, min: 10, width, fontScale: 2 });
          expect(size * 2 * widest(text), `${text} in ${width}`).toBeLessThanOrEqual(width);
        }
      }
    }
  });

  it('stops at min for an amount too long to fit, and never goes above base', () => {
    expect(fitFontSize({ text: '1'.repeat(25), base: 68, min: 28, width: 280, fontScale: 1 })).toBe(28);
    expect(fitFontSize({ text: '1', base: 44, min: 22, width: 1000, fontScale: 1 })).toBe(44);
  });

  it('counts text size only up to the 200% the text itself grows to, and a smaller setting as it is', () => {
    expect(fitFontSize({ ...HERO, width: 236, fontScale: 3.1 })).toBe(fitFontSize({ ...HERO, width: 236, fontScale: 2 }));
    expect(fitFontSize({ ...HERO, width: 200, fontScale: 0.8 })).toBeGreaterThan(fitFontSize({ ...HERO, width: 200, fontScale: 1 }));
  });

  it('gives no width to the invisible direction marks a Hebrew amount carries', () => {
    const marked = '\u200f1,240.50\u200e';
    expect(fitFontSize({ text: marked, base: 100, min: 1, width: 200, fontScale: 1 })).toBe(fitFontSize({ text: '1,240.50', base: 100, min: 1, width: 200, fontScale: 1 }));
  });

  it('keeps the base size for an empty line or a width not yet measured', () => {
    expect(fitFontSize({ text: '', base: 68, min: 28, width: 280, fontScale: 1 })).toBe(68);
    expect(fitFontSize({ text: '$50.00', base: 68, min: 28, width: 0, fontScale: 1 })).toBe(68);
  });
});
