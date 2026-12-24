// The size at which a money line fits one row (T-1941): the balance card and the amount entry. An estimate from the
// characters, because React Native's own shrinking is not used here (rtl.test.tsx refuses it) and nothing is measured.
import { MAX_FONT_SCALE } from './components/Txt.tsx';

// Advance widths as a share of the font size, with a margin over the widest bold glyph measured in Inter and Rubik (the
// families the theme names, built into the app) and Roboto, Noto Sans Hebrew and Heebo (fallbacks), digits tabular: a digit or
// `$` 0.668 (Rubik), the shekel sign 0.971 (Rubik), a comma or a point 0.292 (Noto Sans, Roboto). A label that must keep a
// number whole asks for tabular figures (useWholeNumbers): Inter's proportional figures and comma are a little wider.
const WIDE = 0.67; // a digit, a symbol and anything else that is not listed below
const SHEKEL = 0.98;
const NARROW = 0.32; // a comma or a point
/** Direction marks and isolates a right-to-left amount carries; they draw nothing. */
const INVISIBLE = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;

/** The words of a text: what a line may be broken between. A no-break space keeps a symbol with its number. */
export const wordsOf = (text: string): string[] => text.split(/[^\S\u00a0\u2007\u202f]+/);

export interface FitFontSize {
  text: string;
  /** The type style's own size, the most it can be. */
  base: number;
  /** The points the line has. */
  width: number;
  /** The phone's text size; the text grows with it up to MAX_FONT_SCALE. */
  fontScale: number;
  /** The least it can be. A line still too long at this size wraps. */
  min: number;
}

/** The largest size up to `base`, before the phone's text size is applied, at which `text` fits `width` on one line. */
export function fitFontSize({ text, base, width, fontScale, min }: FitFontSize): number {
  const units = [...text.replace(INVISIBLE, '')].reduce((sum, ch) => sum + (ch === '₪' ? SHEKEL : ch === ',' || ch === '.' ? NARROW : WIDE), 0);
  if (units === 0 || width <= 0) return base;
  const fits = Math.floor(width / (units * Math.min(fontScale, MAX_FONT_SCALE)));
  return Math.min(base, Math.max(min, fits));
}
