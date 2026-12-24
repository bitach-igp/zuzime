// @vitest-environment jsdom
// T-1942 (TST-UX-001, REQ-UX-001): rows in the app's look. The row with its icon tile, value and check, the avatar,
// the section title, the banner and the toggle draw with the app's tokens, say what they show and keep their targets.
import type { ReactNode } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { format, money } from '@zuz/domain';
import { mobileTheme } from '@zuz/tokens';
import { wordsOf } from '../fit-text.ts';

const phone = vi.hoisted(() => ({ width: 390, fontScale: 1 }));
vi.mock('react-native', async (original) => ({
  ...(await original<object>()),
  useWindowDimensions: () => ({ width: phone.width, height: 844, scale: 1, fontScale: phone.fontScale }),
}));

import { initialOf, LocaleProvider, type Locale } from '../i18n.ts';
import { ThemeOverrideProvider, type ThemeMode } from '../theme.ts';
import { Avatar } from './Avatar.tsx';
import { Banner, type BannerTone } from './Banner.tsx';
import { IconTile, type TileTint } from './IconTile.tsx';
import * as index from './index.ts';
import { Button } from './Button.tsx';
import { ListRow, Words } from './ListRow.tsx';
import { SectionTitle } from './SectionTitle.tsx';
import { Toggle } from './Toggle.tsx';
import { Txt } from './Txt.tsx';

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
const css = (el: Element) => getComputedStyle(el);
/** The names of the icon files drawn inside an element, in order. */
const icons = (el: Element) => Array.from(el.querySelectorAll('img')).map((i) => /([a-z0-9-]+)\.png$/.exec(i.getAttribute('src') ?? '')?.[1]);
const nothing = () => undefined;
const light = mobileTheme.light;

describe('TST-UX-001 IconTile', () => {
  it.each(['light', 'dark'] as const)('is its tint behind a 20-point icon, 40 or small 36, and hidden (%s)', (mode) => {
    const tints: readonly TileTint[] = ['blue', 'green', 'orange', 'pink'];
    show(<>{tints.map((t) => <IconTile key={t} name="link" tint={t} testID={t} />)}<IconTile name="bell" tint="blue" small testID="small" /></>, mode);
    const th = mobileTheme[mode];
    for (const t of tints) {
      const tile = css(screen.getByTestId(t));
      expect([tile.backgroundColor, tile.width, tile.height, tile.borderTopLeftRadius]).toEqual([rgb(th.color.tint[t].fill), '40px', '40px', '14px']);
      expect(screen.getByTestId(t).querySelector('feFlood')?.getAttribute('flood-color')).toBe(th.color.tint[t].ink);
      expect(screen.getByTestId(t).querySelector('[aria-hidden="true"]')).not.toBeNull();
    }
    const small = css(screen.getByTestId('small'));
    expect([small.width, small.height, small.borderTopLeftRadius]).toEqual(['36px', '36px', '12px']);
    expect(css(screen.getByTestId('small').firstElementChild!).width).toBe('20px');
  });
});

describe('TST-UX-001 ListRow', () => {
  it('has an icon that is not spoken and a value that is, and is no button without a press handler', () => {
    show(<ListRow title="Appearance" value="Light" icon={{ name: 'moon', tint: 'orange', small: true }} testID="r" />);
    const row = screen.getByTestId('r');
    expect(icons(row)).toEqual(['moon']);
    expect(row.querySelector('img')!.closest('[aria-hidden="true"]')).not.toBeNull();
    expect(row.textContent).toBe('AppearanceLight');
    expect(screen.queryByRole('button')).toBeNull();
    const value = css(screen.getByText('Light'));
    expect([value.fontSize, value.lineHeight, value.fontWeight, value.color]).toEqual(['14px', '20px', '400', rgb(light.color.text.secondary)]);
  });

  it.each([
    [{ title: 'Legal' }, 'Legal'],
    [{ title: 'Coffee', subtitle: 'Today' }, 'Coffee. Today'],
    [{ title: 'Appearance', value: 'Light' }, 'Appearance. Light'],
    [{ title: 'Profile', subtitle: 'In Israel', value: 'Student' }, 'Profile. In Israel. Student'],
  ])('is named by title, subtitle and value in that order (%o)', (props, name) => {
    const onPress = vi.fn();
    show(<ListRow {...props} onPress={onPress} testID="r" />);
    fireEvent.click(screen.getByRole('button', { name }));
    expect(onPress).toHaveBeenCalledTimes(1);
  });

  it.each(['en', 'he'] as const)('says it is selected, and shows a check in place of the chevron (%s)', (locale) => {
    show(
      <>
        <ListRow title="a" selected onPress={nothing} testID="on" />
        <ListRow title="b" selected={false} onPress={nothing} testID="off" />
        <ListRow title="c" selected testID="still" />
      </>,
      'light',
      locale,
    );
    expect(['on', 'off', 'still'].map((id) => screen.getByTestId(id).getAttribute('aria-selected') ?? screen.getByTestId(id).getAttribute('aria-pressed'))).toEqual(['true', 'false', 'true']);
    expect(icons(screen.getByTestId('on'))).toEqual(['check']);
    expect(icons(screen.getByTestId('off'))).toEqual([]);
    expect(icons(screen.getByTestId('still'))).toEqual(['check']);
    expect(screen.getByTestId('on').textContent).toBe('a');
  });

  it('keeps the states a screen passes beside selected', () => {
    const onPress = vi.fn();
    show(<ListRow title="a" selected accessibilityState={{ busy: true, disabled: true }} onPress={onPress} testID="r" />);
    const row = screen.getByTestId('r');
    expect(['aria-pressed', 'aria-busy', 'aria-disabled'].map((a) => row.getAttribute(a))).toEqual(['true', 'true', 'true']);
    fireEvent.click(row);
    expect(onPress).not.toHaveBeenCalled();
  });

  it('is at least 56 high, 62 with a subtitle, never fixed, with no line between rows', () => {
    show(
      <div data-testid="rows">
        <ListRow title="a" testID="one" onPress={nothing} />
        <ListRow title="b" subtitle="c" testID="two" />
      </div>,
    );
    const inner = (id: string) => css(screen.getByTestId(id).firstElementChild!);
    expect([inner('one').minHeight, inner('two').minHeight]).toEqual([`${light.size.row}px`, `${light.size.rowTwoLine}px`]);
    expect(['', 'auto']).toContain(inner('one').height);
    expect(screen.getByTestId('rows').children).toHaveLength(2);
  });

  it('writes its title 16 at 500, and 15 at 600 beside an amount; money in takes the success colour', () => {
    show(
      <>
        <ListRow title="plain" trailing="Pending" />
        <ListRow title="out" trailing="-₪18.00" />
        <ListRow title="in" trailing="+$250.00" amountTone="in" />
      </>,
    );
    const type = (s: string) => [css(screen.getByText(s)).fontSize, css(screen.getByText(s)).fontWeight];
    expect(type('plain')).toEqual(['16px', '500']);
    expect(type('out')).toEqual(['15px', '600']);
    expect(type('in')).toEqual(['15px', '600']);
    expect(type('-₪18.00')).toEqual(['15px', '600']);
    expect(css(screen.getByText('+$250.00')).color).toBe(rgb(light.color.money.in));
    expect(css(screen.getByText('-₪18.00')).color).toBe(rgb(light.color.text.primary));
  });

  it('points onward with an icon when it can be pressed and shows nothing else at the end', () => {
    show(
      <>
        <ListRow title="a" onPress={nothing} testID="a" />
        <ListRow title="b" value="v" onPress={nothing} testID="b" />
        <ListRow title="c" trailing="✓" onPress={nothing} testID="c" />
        <ListRow title="d" testID="d" />
      </>,
    );
    expect(['a', 'b', 'c', 'd'].map((id) => icons(screen.getByTestId(id)))).toEqual([['chevron-right'], ['chevron-right'], [], []]);
  });

  /** Whether a text sits in the column that holds the title. */
  const under = (title: string, text: string) => screen.getByText(title).parentElement === screen.getByText(text).parentElement;
  it.each([
    [390, 1, false],
    [340, 1.3, false],
    [339, 1, true],
    [320, 1, true],
    [390, 1.31, true],
    [430, 2, true],
  ])('at %i wide with text at %f, value and amount move under the title: %s', (width, fontScale, moved) => {
    phone.width = width;
    phone.fontScale = fontScale;
    show(
      <>
        <ListRow title="t" value="Dollars" trailing="-₪18.00" testID="r" />
        <ListRow title="mark" trailing="✓" />
      </>,
    );
    expect([under('t', 'Dollars'), under('t', '-₪18.00')]).toEqual([moved, moved]);
    expect(under('mark', '✓')).toBe(false);
    expect(screen.getByTestId('r').textContent).toBe('tDollars-₪18.00');
  });
});

describe('TST-UX-001 Avatar', () => {
  it.each([
    ['Dana E.', 'D'],
    ['  dana', 'D'],
    ['דנה', 'ד'],
    ['e\u0301mile', 'E\u0301'],
    ['\u{1F600} Sam', '\u{1F600}'],
    ['\u{1F468}\u200D\u{1F469} home', '\u{1F468}\u200D\u{1F469}'],
    ['\u{1F44D}\u{1F3FD}', '\u{1F44D}\u{1F3FD}'],
    ['\u{1F1EE}\u{1F1F1}', '\u{1F1EE}\u{1F1F1}'],
    ['\u200Fdana', 'D'],
    ['<b>', '<'],
    ['', ''],
    ['   ', ''],
  ])('the letter of %j is %j', (name, letter) => {
    expect(initialOf(name)).toBe(letter);
  });

  it('is a circle of 44, or 60, in the avatar colours, and hidden from screen readers', () => {
    show(
      <>
        <Avatar name="Dana E." testID="a" />
        <Avatar name="Avi" large tone="pink" testID="b" />
      </>,
    );
    const a = screen.getByTestId('a');
    const b = screen.getByTestId('b');
    expect([css(a).minWidth, css(a).minHeight, css(b).minWidth, css(b).minHeight]).toEqual(['44px', '44px', '60px', '60px']);
    expect([css(a).backgroundColor, css(screen.getByText('D')).color]).toEqual([rgb(light.color.avatar.fill), rgb(light.color.avatar.ink)]);
    expect([css(b).backgroundColor, css(screen.getByText('A')).color]).toEqual([rgb(light.color.tint.pink.fill), rgb(light.color.tint.pink.ink)]);
    expect([a.getAttribute('aria-hidden'), b.getAttribute('aria-hidden')]).toEqual(['true', 'true']);
  });

  it('grows with the text, so a large letter stays inside its circle', () => {
    phone.fontScale = 2;
    show(<Avatar name="Dana" testID="a" />);
    const a = css(screen.getByTestId('a'));
    expect(a.minWidth).toBe(a.minHeight);
    expect(parseFloat(a.minHeight)).toBeGreaterThanOrEqual(parseFloat(css(screen.getByText('D')).lineHeight));
  });

  it.each([undefined, '', '  '])('shows a person when there is no name (%j)', (name) => {
    show(<Avatar {...(name === undefined ? {} : { name })} testID="a" />);
    expect(icons(screen.getByTestId('a'))).toEqual(['user-round']);
    expect(screen.getByTestId('a').textContent).toBe('');
  });
});

describe('TST-UX-001 SectionTitle', () => {
  it('is a heading, 18 at 700, with an action of 44 points at the end', () => {
    const onPress = vi.fn();
    show(<SectionTitle title="Recent activity" action={{ label: 'See all', onPress, testID: 'all' }} />);
    const heading = screen.getByRole('heading', { name: 'Recent activity' });
    expect([css(heading).fontSize, css(heading).fontWeight]).toEqual(['18px', '700']);
    const action = screen.getByRole('button', { name: 'See all' });
    expect(action).toBe(screen.getByTestId('all'));
    expect(parseFloat(css(action).minHeight)).toBeGreaterThanOrEqual(44);
    expect(parseFloat(css(action).minWidth)).toBeGreaterThanOrEqual(44);
    expect([css(screen.getByText('See all')).fontSize, css(screen.getByText('See all')).fontWeight]).toEqual(['14px', '600']);
    fireEvent.click(action);
    expect(onPress).toHaveBeenCalledTimes(1);
  });

  it.each(['en', 'he'] as const)('puts the action at the far edge in either direction, by growth and not by a side margin (%s)', (locale) => {
    show(<SectionTitle title="Recent activity" action={{ label: 'See all', onPress: nothing, testID: 'all' }} />, 'light', locale);
    const action = css(screen.getByTestId('all'));
    // A side margin is resolved by the app's direction on a phone but not by a browser's `direction`, which left it beside the title.
    expect([action.marginLeft, action.marginRight, action.getPropertyValue('margin-inline-start')]).not.toContain('auto');
    expect(action.flexGrow).toBe('1');
    expect(action.alignItems).toBe('flex-end');
    expect(Number(css(screen.getByRole('heading')).flexGrow)).toBeGreaterThanOrEqual(100);
  });

  it('is small and secondary for a group of rows, with no action', () => {

    show(<SectionTitle title="Money" small />);
    const heading = css(screen.getByRole('heading', { name: 'Money' }));
    expect([heading.fontSize, heading.fontWeight, heading.color]).toEqual(['14px', '600', rgb(light.color.text.secondary)]);
    expect(screen.queryByRole('button')).toBeNull();
  });
});

describe('TST-UX-001 Banner', () => {
  const TONES: readonly [BannerTone, string, string, string][] = [
    ['info', light.color.action.primarySubtle, light.color.action.onSubtle, 'bell'],
    ['success', light.color.status.successSubtle, light.color.status.success, 'check'],
    ['warning', light.color.status.warningSubtle, light.color.status.warning, 'bell'],
    ['danger', light.color.status.dangerSubtle, light.color.status.danger, 'bell'],
  ];
  it.each(TONES)('%s: radius 20, no side bar, its fill and a small icon tile', (tone, fill, ink, icon) => {
    show(<Banner tone={tone} title="T" body="B" testID="b" />);
    const banner = screen.getByTestId('b');
    expect([css(banner).backgroundColor, css(banner).borderTopLeftRadius]).toEqual([rgb(fill), '20px']);
    expect(['', '0px', 'medium']).toContain(css(banner).borderLeftWidth);
    expect(icons(banner)).toEqual([icon]);
    expect(banner.querySelector('feFlood')?.getAttribute('flood-color')).toBe(ink);
    expect(banner.textContent).toBe('TB');
    expect(banner.getAttribute('role')).toBe(tone === 'danger' ? 'alert' : 'region');
    expect(banner.getAttribute('aria-live')).toBe('polite');
  });

  it('keeps its action', () => {
    const onPress = vi.fn();
    show(<Banner tone="info" body="B" action={{ label: 'Try again', onPress }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(onPress).toHaveBeenCalledTimes(1);
  });
});

describe('TST-UX-001 Toggle', () => {
  it('has the row’s height and type, and keeps its role and state', () => {
    const onChange = vi.fn();
    show(
      <>
        <Toggle label="Online" value onChange={onChange} testID="one" />
        <Toggle label="Abroad" hint="Outside Israel" value={false} onChange={nothing} testID="two" />
      </>,
    );
    const one = screen.getByRole('switch', { name: 'Online' });
    expect([css(one).minHeight, css(screen.getByTestId('two')).minHeight]).toEqual([`${light.size.row}px`, `${light.size.rowTwoLine}px`]);
    expect([css(screen.getByText('Online')).fontSize, css(screen.getByText('Online')).fontWeight]).toEqual(['16px', '500']);
    expect(one.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(one);
    expect(onChange).toHaveBeenCalledWith(false);
  });
});

describe('TST-UX-001 the switch takes its colours from the tokens (T-1949)', () => {
  const rgb = (hex: string) => `rgb(${[1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(', ')})`;
  it.each(['light', 'dark'] as const)('%s: track and knob, on, off and disabled', (mode) => {
    const th = mobileTheme[mode];
    show(
      <>
        <Toggle label="a" value onChange={nothing} testID="on" />
        <Toggle label="b" value={false} onChange={nothing} testID="off" />
        <Toggle label="c" value disabled onChange={nothing} testID="on-disabled" />
        <Toggle label="d" value={false} disabled onChange={nothing} testID="off-disabled" />
      </>,
      mode,
    );
    // react-native-web draws a switch as its track, its knob and the input.
    const colours = (id: string) => {
      const [track, knob] = Array.from(screen.getByTestId(id).querySelector('input')!.parentElement!.children);
      return [css(track!).backgroundColor, css(knob!).backgroundColor];
    };
    const on = [rgb(th.color.action.primary), rgb(th.color.text.onAction)];
    const off = [rgb(th.color.border.strong), rgb(th.color.switch.thumbOff)];
    expect(['on', 'off', 'on-disabled', 'off-disabled'].map(colours)).toEqual([on, off, on, off]);
  });
});

// The browser only: a phone mirrors its own switch.
describe('TST-UX-001 the switch right to left (T-1949)', () => {
  it.each([
    ['he', 'ltr', 'scaleX(-1)'],
    ['en', 'ltr', 'none'],
  ] as const)('%s: the knob is laid out left to right on its track, and mirrored only in Hebrew', (locale, direction, transform) => {
    show(<Toggle label="a" value onChange={nothing} testID="on" />, 'light', locale);
    const root = screen.getByTestId('on').querySelector('input')!.parentElement!;
    expect([css(root).direction, css(root).transform]).toEqual([direction, transform]);
  });
});

describe('TST-UX-001 Hebrew order', () => {
  it.each([
    ['en', 'ltr'],
    ['he', 'rtl'],
  ] as const)('the row, the toggle, the section title and the banner run in the reading order on the web (%s)', (locale, direction) => {
    show(
      <>
        <ListRow title="a" testID="row" />
        <ListRow title="b" onPress={nothing} testID="button" />
        <Toggle label="c" value onChange={nothing} testID="toggle" />
        <SectionTitle title="d" testID="section" />
        <Banner tone="info" body="e" testID="banner" />
      </>,
      'light',
      locale,
    );
    const laidOut = [screen.getByTestId('row').firstElementChild!, screen.getByTestId('button').firstElementChild!, ...['toggle', 'section', 'banner'].map((id) => screen.getByTestId(id))];
    expect(laidOut.map((e) => css(e).direction)).toEqual(Array(5).fill(direction));
  });
});

describe('TST-UX-001 the shared index', () => {
  it('gives the new parts', () => {
    expect([index.IconTile, index.Avatar, index.SectionTitle]).toEqual([IconTile, Avatar, SectionTitle]);
  });
});

describe('TST-UX-001 a row never breaks a word (T-1946)', () => {
  afterEach(() => vi.unstubAllGlobals());
  const row = <ListRow title="Notifications" subtitle="A short line" icon={{ name: 'bell', tint: 'orange', small: true }} onPress={nothing} testID="r" />;
  const sizeOf = (text: string) => parseFloat(css(screen.getByText(text)).fontSize);
  // The points the words have at 320 wide: less the gutters, the card's sides, the icon, the chevron and the gaps.
  const room = 320 - 2 * light.layout.gutter.mobile - 2 * light.space[4] - light.size.tileSm - light.icon.size.sm - 2 * light.space[3];

  it('at 320 and twice the text size a long title gets a size at which it fits, and never under the usual size', () => {
    phone.width = 320;
    phone.fontScale = 2;
    show(row);
    const size = sizeOf('Notifications');
    expect(size).toBeLessThan(16);
    expect(size * 2 * 'Notifications'.length * 0.58).toBeLessThanOrEqual(room);
    expect(size * 2).toBeGreaterThanOrEqual(16);
    // Words that fit keep their size; the line height follows the size.
    expect(sizeOf('A short line')).toBe(13);
    expect(parseFloat(css(screen.getByText('Notifications')).lineHeight)).toBeLessThan(44);
  });

  it('a word too long even for that stays at the usual size on the screen', () => {
    phone.width = 320;
    phone.fontScale = 2;
    show(<ListRow title={'a'.repeat(60)} onPress={nothing} />);
    expect(sizeOf('a'.repeat(60))).toBe(8);
  });

  it('keeps the usual sizes at the usual text size, and where the words have room', () => {
    phone.width = 320;
    show(row);
    expect(sizeOf('Notifications')).toBe(16);
    cleanup();
    phone.width = 430;
    phone.fontScale = 1.4;
    show(row);
    expect(sizeOf('Notifications')).toBe(16);
  });

  it('cuts nothing, and a browser that draws a word wider than its line shrinks it', () => {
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
    show(row);
    const title = screen.getByText('Notifications');
    expect(title.style.overflowWrap || title.style.wordWrap).toBe('normal');
    expect(css(title).textOverflow).not.toBe('ellipsis');
    expect(css(title).whiteSpace).not.toBe('nowrap');
    Object.defineProperties(title, { clientWidth: { configurable: true, value: 172 }, scrollWidth: { configurable: true, value: 215 } });
    checks.forEach((check) => check());
    expect(title.style.fontSize).toBe(`${Math.floor((16 * 172) / 215)}px`);
  });
});

describe('TST-UX-001 a large amount beside an icon (T-1947)', () => {
  const AMOUNTS = ['\u2066+$99,999,999.99\u2069', '\u2066−99,999,999.99 ₪\u2069'];
  const row = (amount: string) => <ListRow title="a" subtitle="b" icon={{ name: 'gift', tint: 'blue' }} trailing={amount} onPress={nothing} />;

  it.each(AMOUNTS)('gets smaller under the title with large text on a narrow phone, never broken: %s', (amount) => {
    phone.width = 320;
    phone.fontScale = 2;
    show(row(amount), 'light', 'he');
    const text = screen.getByText(amount);
    expect(parseFloat(css(text).fontSize)).toBeLessThan(15);
    expect(css(text).overflowWrap).toBe('normal');
  });

  it.each(AMOUNTS)('is one line: no break after its sign or before its symbol: %s', (amount) => {
    phone.width = 320;
    phone.fontScale = 2;
    show(row(amount));
    expect(css(screen.getByText(amount)).whiteSpace).toBe('nowrap');
  });

  it.each([
    ['\u2066−₪99,999.99\u2069', false],
    ['\u2066−₪100,000.00\u2069', true],
    ['\u2066−100,000.00 ₪\u2069', true],
  ])('a long one moves under the title at any width and size: %s %s', (amount, under) => {
    show(row(amount));
    const text = screen.getByText(amount);
    expect(text.parentElement === screen.getByText('a').parentElement).toBe(under);
    expect(css(text).whiteSpace).toBe('nowrap');
  });

  it('a long trailing word that is no amount stays where it was', () => {
    show(<ListRow title="a" trailing="Waiting for review" />);
    expect(screen.getByText('Waiting for review').parentElement).not.toBe(screen.getByText('a').parentElement);
  });

  it('keeps the usual size where it fits', () => {
    phone.width = 320;
    show(row(AMOUNTS[0]!));
    expect(css(screen.getByText(AMOUNTS[0]!)).fontSize).toBe('15px');
  });
});

describe('TST-UX-001 money is sized by the widest glyphs of the bundled fonts (T-2042)', () => {
  /** The widest advance of any weight of Inter or Rubik, as a share of the size (tabular figures), the space included. */
  const widest = (text: string) =>
    [...text.replace(/[\u200e\u200f\u2066-\u2069]/g, '')].reduce((sum, ch) => sum + (ch === '₪' ? 0.971 : ch === ',' || ch === '.' ? 0.284 : /\s/.test(ch) ? 0.281 : 0.668), 0);
  /** A right-to-left amount with the direction marks a text may carry, which `format` does not write, and its no-break space before the symbol. */
  const AMOUNT = '\u200f\u200e+1,240.50\u00a0\u200f₪';
  const fits = (el: Element, text: string, fontScale: number, room: number) => expect(parseFloat(css(el).fontSize) * fontScale * widest(text)).toBeLessThanOrEqual(room);
  /** As written: the default matcher turns a no-break space into a plain one. */
  const drawnText = (text: string) => screen.getByText(text, { normalizer: (t) => t });
  const card = 320 - 2 * light.layout.gutter.mobile;
  const beside = card - 2 * light.space[4] - light.size.tile - light.space[3] - light.icon.size.sm - light.space[3];

  it.each([AMOUNT, '+1,240.50\u00a0₪'])('an amount alone on a screen fits one line at 320 and twice the text size: %s', (amount) => {
    phone.width = 320;
    phone.fontScale = 2;
    show(<Words text={amount} room={card} whole variant="title1" tabular />, 'light', 'he');
    fits(drawnText(amount), amount, 2, card);
  });

  it.each([
    [AMOUNT, 2],
    ['\u2066−99,999,999.99\u00a0₪\u2069', 2],
    ['\u2066−99,999,999.99\u00a0₪\u2069', 1.3],
  ])('an amount under the title beside an icon fits: %s at %f', (amount, fontScale) => {
    phone.width = 320;
    phone.fontScale = fontScale;
    show(<ListRow title="a" icon={{ name: 'gift', tint: 'blue' }} trailing={amount} onPress={nothing} />, 'light', 'he');
    fits(drawnText(amount), amount, fontScale, beside);
  });

  it('a sentence gets the size at which the amount in it, symbol and all, is not broken', () => {
    phone.width = 320;
    phone.fontScale = 2;
    const amount = '+1,240.50\u00a0₪';
    const text = `Back to you: ${amount}`;
    show(<Words text={text} room={150} variant="title2" />);
    fits(drawnText(text), amount, 2, 150);
  });

  it.each([
    [`Back to you: ${format(money(124050n, 'ILS'), 'he-IL')}`, 'tabular-nums'],
    ['3 members', 'tabular-nums'],
    ['Back to you', 'normal'],
    ['₪ and $', 'normal'],
  ])('a line with figures has them one width each, which its size counts on: %s', (text, variant) => {
    show(<Words text={text} room={card} />);
    expect(css(drawnText(text)).fontVariant).toBe(variant);
  });

  it('the amount format writes in Hebrew is one word to the line that sizes it', () => {
    expect(wordsOf(`שילמתם ${format(money(124050n, 'ILS'), 'he-IL')}`)).toEqual(['שילמתם', '1,240.50\u00a0₪']);
  });

  it('a button keeps the symbol with its number when it sizes the label', () => {
    phone.width = 320;
    phone.fontScale = 2;
    const amount = '\u200f99,999,999.99\u00a0\u200f₪';
    show(<Button label={`שליחת ${amount}`} onPress={nothing} wholeNumbers />, 'light', 'he');
    fits(drawnText(`שליחת ${amount}`), amount, 2, card - 2 * light.space[5]);
  });
});

describe('a text with its own cap on the text size (T-1951)', () => {
  it('says the cap on the web, for the screenshot tool to hold', () => {
    show(<><Txt maxFontSizeMultiplier={1.3}>capped</Txt><Txt>free</Txt></>);
    expect(screen.getByText('capped').getAttribute('data-font-cap')).toBe('1.3');
    expect(screen.getByText('free').getAttribute('data-font-cap')).toBeNull();
  });
});

describe('the shared wholeNumbers option of Button and Banner (T-1954, T-2032)', () => {
  const AMOUNT = '$99,999,999,999,999.99';
  const both = (on: boolean) => (
    <>
      <Button label={`Add ${AMOUNT}`} onPress={nothing} {...(on ? { wholeNumbers: true } : {})} />
      <Banner tone="info" body={`Adding ${AMOUNT}`} {...(on ? { wholeNumbers: true } : {})} />
    </>
  );
  const lines = () => [screen.getByText(`Add ${AMOUNT}`), screen.getByText(`Adding ${AMOUNT}`)];

  it('with large text makes a line with a long amount smaller and never breaks its number; without it nothing changes', () => {
    phone.width = 320;
    phone.fontScale = 2;
    show(both(false));
    const plain = lines().map((el) => parseFloat(css(el).fontSize));
    cleanup();
    show(both(true));
    for (const [i, el] of lines().entries()) {
      expect(parseFloat(css(el).fontSize)).toBeLessThan(plain[i]!);
      expect(el.style.overflowWrap || el.style.wordWrap).toBe('normal');
    }
  });
});
