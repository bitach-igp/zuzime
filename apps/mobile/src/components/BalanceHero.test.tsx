// @vitest-environment jsdom
// T-1944 (TST-UX-001, REQ-UX-001): the balance card. A gradient and facets behind the text, each purse one button that opens its
// activity, and no amount cut or shortened at any width or text size. jsdom lays nothing out, so this holds the styles the
// component sets; what a phone draws is checked on a phone (T-1956).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { format, money, type Currency, type Money } from '@zuz/domain';
import { mobileTheme } from '@zuz/tokens';

const phone = vi.hoisted(() => ({ width: 390, fontScale: 1 }));
vi.mock('react-native', async (original) => ({
  ...(await original<object>()),
  useWindowDimensions: () => ({ width: phone.width, height: 844, scale: 1, fontScale: phone.fontScale }),
}));

import { COPY, intlLocale, LocaleProvider, t, type Locale } from '../i18n.ts';
import { ThemeOverrideProvider, type ThemeMode } from '../theme.ts';
import { BalanceHero, type HeroPurse } from './BalanceHero.tsx';

afterEach(() => {
  cleanup();
  phone.width = 390;
  phone.fontScale = 1;
});

const show = (node: ReactNode, mode: ThemeMode = 'light', locale: Locale = 'en') =>
  render(
    <ThemeOverrideProvider value={mode}>
      <LocaleProvider value={locale}>{node}</LocaleProvider>
    </ThemeOverrideProvider>,
  );
/** A token colour as jsdom reports it. */
const rgb = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  return `rgb(${r}, ${g}, ${b})`;
};
const css = (el: Element) => getComputedStyle(el) as CSSStyleDeclaration;
const light = mobileTheme.light;
const spoken = (el: Element) => el.getAttribute('aria-label') ?? '';

const opened: Currency[] = [];
const purse = (currency: Currency, available: Money, extra: Partial<HeroPurse> = {}): HeroPurse => ({
  currency,
  available,
  availableLabel: currency === 'ILS' ? 'Shekels available' : 'Dollars available',
  seeAllLabel: 'See all',
  onOpen: () => opened.push(currency),
  ...extra,
});
const ils = money(124_050n, 'ILS');
const usd = money(50_000n, 'USD');
const two = [purse('ILS', ils), purse('USD', usd)];
const card = (purses: readonly HeroPurse[] = two) => <BalanceHero label="Your balance" ils={ils} purses={purses} testID="hero" />;
/** The element that holds exactly this text. */
const textOf = (value: string) => screen.getByText((_, el) => el?.textContent === value && el.children.length === 0);
const shown = (amount: Money, locale: Locale = 'en') => textOf(format(amount, intlLocale(locale)));

describe('TST-UX-001 the card and what is drawn behind it', () => {
  it.each([
    ['light', '55%'],
    ['dark', '50%'],
  ] as const)('has the gradient of the tokens over the middle colour (%s)', (mode, middle) => {
    show(card(), mode);
    const { hero } = mobileTheme[mode].color;
    const layer = screen.getByTestId('hero-backdrop');
    const image = css(layer).backgroundImage;
    expect(image).toMatch(/^linear-gradient\(135deg,/);
    const stops = [`${rgb(hero.start)} 0%`, `${rgb(hero.mid)} ${middle}`, `${rgb(hero.end)} 100%`];
    const plain = [`${hero.start} 0%`, `${hero.mid} ${middle}`, `${hero.end} 100%`];
    expect(stops.every((s) => image.includes(s)) || plain.every((s) => image.toUpperCase().includes(s.toUpperCase()))).toBe(true);
    expect(css(layer).backgroundColor).toBe(rgb(hero.mid));
    expect(css(layer).borderTopLeftRadius).toBe(`${light.radius.xl}px`);
    expect([css(layer).overflow, css(layer).overflowX]).toContain('hidden');
    expect(css(layer).position).toBe('absolute');
    expect(css(screen.getByTestId('hero')).borderTopLeftRadius).toBe(`${light.radius.xl}px`);
    expect(css(screen.getByTestId('hero')).boxShadow).not.toBe('');
  });

  it('draws the facets stretched in that layer, behind the text and hidden from screen readers', () => {
    show(card());
    const layer = screen.getByTestId('hero-backdrop');
    expect(layer.getAttribute('aria-hidden')).toBe('true');
    expect(layer.querySelector('img')?.getAttribute('src')).toMatch(/hero\/facets[^/]*\.png$/);
    expect(layer.textContent).toBe('');
    expect(screen.getByTestId('hero').firstElementChild).toBe(layer);
  });

  it('mirrors that layer alone in Hebrew, and nothing in English', () => {
    const { unmount } = show(card(), 'light', 'he');
    expect(css(screen.getByTestId('hero-backdrop')).transform).toContain('scaleX(-1)');
    expect(css(screen.getByTestId('hero')).transform).not.toContain('scaleX');
    expect(css(screen.getByTestId('hero')).direction).toBe('rtl');
    unmount();
    show(card());
    expect(css(screen.getByTestId('hero-backdrop')).transform).not.toContain('scaleX');
  });
});

describe('TST-UX-001 purses', () => {
  it('each purse is one button, over its whole area, with a name that says everything', () => {
    opened.length = 0;
    show(card([purse('ILS', ils, { holds: money(2_000n, 'ILS'), holdsText: '₪20.00 on hold' }), purse('USD', usd, { holds: money(100n, 'USD'), holdsText: '$1.00 on hold' })]));
    const buttons = screen.getAllByRole('button');
    expect(buttons.map((b) => b.getAttribute('data-testid'))).toEqual(['home-wallet-ILS', 'home-wallet-USD']);
    expect(buttons.map(spoken)).toEqual(['Shekels available. ₪1,240.50. ₪20.00 on hold. See all', 'Dollars available. $500.00. $1.00 on hold. See all']);
    for (const [i, c] of (['ILS', 'USD'] as const).entries()) {
      const area = screen.getByTestId(`home-purse-${c}`);
      expect(buttons[i]!.contains(area)).toBe(true);
      expect(area.contains(screen.getByTestId(`home-holds-${c}`))).toBe(true);
    }
    fireEvent.click(shown(usd));
    fireEvent.click(shown(ils));
    fireEvent.click(screen.getByText('$1.00 on hold'));
    expect(opened).toEqual(['USD', 'ILS', 'USD']);
    // Only the name says "See all": the picture has no such line.
    expect(screen.queryByText('See all')).toBeNull();
  });

  it('has the heading "Your balance" for a screen reader, before the purses, drawn in no colour and taking no room', () => {
    show(card());
    const heading = screen.getByRole('heading', { name: 'Your balance' });
    expect(css(heading).color).toBe('rgba(0, 0, 0, 0)');
    expect(css(heading).position).toBe('absolute');
    expect(css(heading).pointerEvents).toBe('none');
    expect(heading.closest('[aria-hidden="true"]')).toBeNull();
    expect(heading.compareDocumentPosition(screen.getAllByRole('button')[0]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('the copy no purse reads is gone', () => {
    for (const locale of ['en', 'he'] as const) expect(COPY[locale]).not.toHaveProperty(['home.purse.available']);
  });

  it('the first purse is large on the card; the other sits in a panel with a chevron', () => {
    show(card());
    const [first, second] = screen.getAllByRole('button') as [HTMLElement, HTMLElement];
    expect(first.querySelector('img')).toBeNull();
    expect(css(shown(ils)).fontSize).toBe('44px');
    expect(css(shown(ils)).lineHeight).toBe('52px');
    expect(css(shown(usd)).fontSize).toBe('22px');
    expect(css(shown(usd)).fontWeight).toBe('700');
    expect(css(textOf('Shekels available')).fontSize).toBe('14px');
    expect(css(textOf('Shekels available')).fontWeight).toBe('500');
    expect(css(textOf('Shekels available')).color).toBe(rgb(light.color.hero.label));
    expect(css(textOf('Dollars available')).fontSize).toBe('13px');
    expect(css(shown(usd)).color).toBe(rgb(light.color.hero.text));
    expect(css(second).backgroundColor).toBe('rgba(1, 2, 53, 0.55)');
    expect(css(second).borderTopLeftRadius).toBe(`${light.radius.md}px`);
    expect(second.querySelector('img')?.getAttribute('src')).toMatch(/chevron-right[^/]*\.png$/);
    expect(second.querySelector('feFlood')?.getAttribute('flood-color')).toBe(light.color.hero.accent);
  });

  it('one purse has no panel, and no purse reads as one line', () => {
    const { unmount } = show(card([purse('ILS', ils)]));
    expect(screen.getAllByRole('button')).toHaveLength(1);
    expect(screen.getByTestId('hero').querySelectorAll('img[src$="chevron-right.png"]')).toHaveLength(0);
    unmount();
    show(<BalanceHero label="Balance" ils={ils} usd={usd} testID="hero" />);
    expect(screen.queryByRole('button')).toBeNull();
    expect(spoken(screen.getByTestId('hero'))).toBe('Balance. ₪1,240.50. $500.00');
    expect(screen.getByTestId('hero-backdrop')).toBeTruthy();
    expect(css(shown(ils)).fontSize).toBe('44px');
    expect(css(textOf('Balance')).color).toBe(rgb(light.color.hero.label));
  });
});

/** `₪123,456,789.00` and 25 digits. */
const long = money(12_345_678_900n, 'ILS');
const longest = money(1_234_567_890_123_456_789_012_345n, 'ILS');

describe('TST-UX-001 no amount is cut or shortened', () => {
  it.each(['en', 'he'] as const)('keeps every digit of a 25-digit amount, in the panel too, and in the name (%s)', (locale) => {
    phone.width = 320;
    phone.fontScale = 2;
    show(card([purse('ILS', longest), purse('USD', money(longest.minor, 'USD'))]), 'light', locale);
    for (const amount of [longest, money(longest.minor, 'USD')]) {
      const el = shown(amount, locale);
      expect(css(el).textOverflow).not.toBe('ellipsis');
      expect([css(el).overflow, css(el).overflowX]).not.toContain('hidden');
      expect(spoken(el.closest('[role="button"]')!)).toContain(format(amount, intlLocale(locale)));
    }
  });

  it.each([
    // width, text size, amount, size before the text size is applied
    [390, 1, ils, 44],
    [320, 2, ils, 20],
    [320, 1, long, 25],
    [320, 2, long, 12],
    // T-1946: as small as the line needs, so a number is never broken.
    [320, 1, longest, 11],
    [320, 2, longest, 5],
    [320, 3, longest, 5],
    [320, 0.85, longest, 13],
  ])('at %i wide and text %f, the first amount is sized %o to fit one line', (width, fontScale, amount, size) => {
    phone.width = width;
    phone.fontScale = fontScale;
    show(card([purse('ILS', amount)]));
    const el = shown(amount);
    expect(css(el).fontSize).toBe(`${size}px`);
    expect(css(el).lineHeight).toBe(`${Math.ceil(Math.ceil((size * 52) / 44) * Math.min(Math.max(fontScale, 1), 2))}px`);
  });

  it('shrinks the panel amount as far as it takes to stay on one line', () => {
    phone.width = 320;
    const { unmount } = show(card([purse('ILS', ils), purse('USD', long)]));
    expect(css(shown(long)).fontSize).toBe('18px');
    unmount();
    phone.fontScale = 2;
    show(card([purse('ILS', ils), purse('USD', longest)]));
    expect(css(shown(longest)).fontSize).toBe('4px');
  });

  it.each([320, 390, 430])('keeps the labels and the first held line in the first part of the card at %i wide; the amounts run on', (width) => {
    phone.width = width;
    show(card([purse('ILS', ils, { holds: ils, holdsText: 'held one' }), purse('USD', usd, { holds: usd, holdsText: 'held two' })]));
    const cardWidth = width - 2 * light.layout.gutter.mobile;
    // [text, how far from the card's start it begins]
    for (const [text, start] of [['Shekels available', 22], ['held one', 22], ['Dollars available', 38]] as const) {
      expect(start + parseFloat(css(textOf(text)).maxWidth)).toBeCloseTo(cardWidth * 0.6, 5);
    }
    for (const amount of [ils, usd]) expect(css(shown(amount)).maxWidth).not.toMatch(/px/);
    // The dark panel holds the contrast everywhere (T-1938), so a held amount in it has the panel's whole line.
    expect(css(textOf('held two')).maxWidth).not.toMatch(/px/);
  });
});

describe('TST-UX-001 a held amount is never broken', () => {
  /** A width no glyph exceeds, as shares of the font size (T-1941). */
  const units = (text: string) => [...text.replace(/[\u200E\u200F]/g, '')].reduce((sum, ch) => sum + (ch === '₪' ? 0.98 : ch === ',' || ch === '.' ? 0.32 : 0.67), 0);
  const usual = money(1_234_500n, 'ILS');

  it.each(
    (['en', 'he'] as const).flatMap((locale) => [usual, long, longest].map((held) => [locale, format(held, intlLocale(locale)), held] as const)),
  )('at 320 and twice the text size, %s: %s fits its line on the card and in the panel', (locale, amount, held) => {
    phone.width = 320;
    phone.fontScale = 2;
    const holdsText = t('home.purse.holds', locale, { amount });
    show(card([purse('ILS', ils, { holds: held, holdsText }), purse('USD', usd, { holds: held, holdsText })]), 'light', locale);
    // [currency, the points the amount has: 60% of a 280 card less 22 on the card, the panel's whole line in the panel]
    for (const [currency, room] of [['ILS', 146], ['USD', 176]] as const) {
      const line = screen.getByTestId(`home-holds-${currency}`);
      expect(line.textContent).toBe(holdsText);
      // An amount too long at the caption size is a piece of the line with a size of its own; the words around it may wrap.
      const piece = Array.from(line.querySelectorAll('*')).find((el) => el.textContent === amount) ?? line;
      const size = parseFloat(css(piece).fontSize);
      expect(size * 2 * units(amount)).toBeLessThanOrEqual(room);
      // And no smaller than that needs.
      if (size < 13) expect((size + 1) * 2 * units(amount)).toBeGreaterThan(room);
      else expect(size).toBe(13);
      if (held !== longest) expect(size * 2).toBeGreaterThanOrEqual(13);
      expect(css(piece).color).toBe(rgb(light.color.hero.label));
    }
    for (const button of screen.getAllByRole('button')) expect(spoken(button)).toContain(holdsText);
  });

  it('draws a held amount with figures of one width, which its size counts on (T-2042)', () => {
    show(card([purse('ILS', ils, { holds: usual, holdsText: '₪12,345.00 on hold' })]));
    expect(css(screen.getByTestId('home-holds-ILS')).fontVariant).toBe('tabular-nums');
    cleanup();
    phone.width = 320;
    phone.fontScale = 2;
    const amount = format(longest, 'en-US');
    show(card([purse('ILS', ils, { holds: longest, holdsText: `${amount} on hold` })]));
    const piece = Array.from(screen.getByTestId('home-holds-ILS').querySelectorAll('*')).find((el) => el.textContent === amount)!;
    expect(css(piece).fontVariant).toBe('tabular-nums');
  });

  it('a held amount that fits is one plain line at the caption size', () => {
    show(card([purse('ILS', ils, { holds: usual, holdsText: '₪12,345.00 on hold' })]));
    const line = screen.getByTestId('home-holds-ILS');
    expect(line.children).toHaveLength(0);
    expect(css(line).fontSize).toBe('13px');
  });
});

describe('TST-UX-001 the facets files', () => {
  const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
  const DIR = path.join(ROOT, 'apps/mobile/assets/hero');
  const FILES = [
    ['facets.png', 1],
    ['facets@2x.png', 2],
    ['facets@3x.png', 3],
    // A web build takes one file per image: this one, with the 3x pixels.
    ['facets.web.png', 3],
  ] as const;
  /** The rows of an RGBA PNG written with no filter. */
  const read = (file: string) => {
    const data = fs.readFileSync(file);
    const width = data.readUInt32BE(16);
    const height = data.readUInt32BE(20);
    const idat: Buffer[] = [];
    for (let at = 8; at < data.length; at += 12 + data.readUInt32BE(at)) if (data.toString('latin1', at + 4, at + 8) === 'IDAT') idat.push(data.subarray(at + 8, at + 8 + data.readUInt32BE(at)));
    const raw = inflateSync(Buffer.concat(idat));
    /** The pixel at a point of the drawing. */
    const at = (x: number, y: number) => {
      const scale = width / 350;
      const from = Math.floor(y * scale) * (width * 4 + 1) + 1 + Math.floor(x * scale) * 4;
      return [...raw.subarray(from, from + 4)];
    };
    return { width, height, raw, at };
  };

  it('are what the committed script makes from the drawing, at 1x to 3x, the same every time', () => {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'facets-'));
    try {
      execFileSync(process.execPath, [path.join(ROOT, 'tools/brand/make-hero-facets.mjs'), out]);
      for (const [name, scale] of FILES) {
        const made = read(path.join(out, name));
        const kept = read(path.join(DIR, name));
        expect([made.width, made.height], name).toEqual([350 * scale, 216 * scale]);
        expect([kept.width, kept.height], name).toEqual([350 * scale, 216 * scale]);
        // The pixels, not the file's bytes: another zlib may pack them differently.
        expect(made.raw.equals(kept.raw), name).toBe(true);
      }
    } finally {
      fs.rmSync(out, { recursive: true, force: true });
    }
  }, 60_000);

  it('are clear at the start side, with the two facets and the lines of the drawing', () => {
    const { at } = read(path.join(DIR, 'facets@3x.png'));
    expect(at(40, 100)[3]).toBe(0);
    expect(at(340, 150)).toEqual([4, 247, 232, Math.round(0.16 * 255)]);
    expect(at(275, 30)).toEqual([255, 255, 255, Math.round(0.07 * 255)]);
    expect(at(237, 42)[3]).toBeGreaterThan(0.45 * 255 - 2);
  });
});

/** A browser's size observer, run by hand: react-native-web reports no text size, so the line is measured there. */
function observed() {
  const checks: (() => void)[] = [];
  vi.stubGlobal('ResizeObserver', class {
    check: (entries: []) => void;
    constructor(check: (entries: []) => void) {
      this.check = check;
    }
    observe() {
      checks.push(() => this.check([]));
    }
    unobserve() {}
    disconnect() {}
  });
  return () => checks.forEach((check) => check());
}
/** Lays the element out as a line of `line` points whose words take `words` at its present size. */
const laidOut = (el: HTMLElement, line: number, words: number) => {
  const start = parseFloat(el.style.fontSize || css(el).fontSize);
  Object.defineProperties(el, { clientWidth: { configurable: true, get: () => line }, scrollWidth: { configurable: true, get: () => Math.max(line, (words * parseFloat(el.style.fontSize || css(el).fontSize)) / start) } });
};

describe('TST-UX-001 an amount never wraps inside a number (T-1946)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('a browser may not break inside an amount, on the card or in the panel', () => {
    show(card());
    for (const amount of [ils, usd]) expect((shown(amount) as HTMLElement).style.overflowWrap || (shown(amount) as HTMLElement).style.wordWrap).toBe('normal');
  });

  it.each(['en', 'he'] as const)('an amount and its currency sign stay on one line in a browser (%s)', (locale) => {
    show(card(), 'light', locale);
    // The Hebrew amount has a place to break before the sign.
    for (const amount of [ils, usd]) expect(css(shown(amount, locale)).whiteSpace).toBe('nowrap');
  });

  it.each(['purses', 'one line'] as const)('an amount the browser drew wider than its line takes a size that fits (%s)', (kind) => {
    const run = observed();
    show(kind === 'purses' ? card() : <BalanceHero label="Balance" ils={ils} usd={usd} testID="hero" />);
    const main = shown(ils) as HTMLElement;
    const other = shown(usd) as HTMLElement;
    laidOut(main, 236, 291);
    laidOut(other, 180, 150);
    run();
    expect(main.style.fontSize).toBe('35px');
    expect(other.style.fontSize).toBe('22px');
    laidOut(other, 100, 150);
    run();
    expect(other.style.fontSize).toBe('14px');
  });
});
