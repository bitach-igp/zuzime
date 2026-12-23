// @vitest-environment jsdom
// T-1943 (TST-UX-001): the frame of every screen. The header's back button, the phone's safe areas, the keyboard, the card, and the tab
// bar's labels with large text.
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type * as ReactNative from 'react-native';
import { mobileLight } from '@zuz/tokens';
import { LocaleProvider, type Locale } from '../i18n.ts';
import { BackContext, type Back } from '../navigation.ts';
import { Button } from './Button.tsx';
import { ListRow } from './ListRow.tsx';
import { AboveContext, BottomTakenContext, Card, EmptyState, Screen, Skeleton, TopTakenContext } from './Screen.tsx';
import { TabBar } from './TabBar.tsx';
import { Txt } from './Txt.tsx';

const phone = vi.hoisted(() => ({ os: 'web', fontScale: 1, top: 0, bottom: 0, behavior: undefined as string | undefined, offset: undefined as number | undefined, keys: new Map<string, () => void>(), labels: [] as { text: unknown; max: unknown }[] }));
vi.mock('react-native', async (orig) => {
  const real = await orig<typeof ReactNative>();
  const { createElement, forwardRef } = await import('react');
  return {
    ...real,
    Platform: { ...real.Platform, get OS() { return phone.os; } },
    useWindowDimensions: () => ({ width: 320, height: 640, scale: 2, fontScale: phone.fontScale }),
    Keyboard: {
      ...real.Keyboard,
      isVisible: () => false,
      addListener: (name: string, run: () => void) => (phone.keys.set(name, run), { remove: () => void phone.keys.delete(name) }),
    },
    KeyboardAvoidingView: forwardRef(({ behavior, keyboardVerticalOffset, ...rest }: ReactNative.KeyboardAvoidingViewProps, ref) => {
      phone.behavior = behavior;
      phone.offset = keyboardVerticalOffset;
      return createElement(real.View, { ...rest, ref: ref as never });
    }),
    Text: forwardRef((props: ReactNative.TextProps, ref) => {
      phone.labels.push({ text: props.children, max: props.maxFontSizeMultiplier });
      return createElement(real.Text, { ...props, ref: ref as never });
    }),
  };
});
vi.mock('../insets', () => ({ useInsets: () => ({ top: phone.top, bottom: phone.bottom }) }));

beforeEach(() => {
  Object.assign(phone, { os: 'web', fontScale: 1, top: 0, bottom: 0, behavior: undefined, offset: undefined, labels: [] });
  phone.keys.clear();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const back = (over: Partial<Back> = {}): Back => ({ off: false, press: vi.fn(), ...over });
const show = (node: ReactNode, value?: Back, locale: Locale = 'en') =>
  render(
    <LocaleProvider value={locale}>
      <BackContext.Provider value={value}>{node}</BackContext.Provider>
    </LocaleProvider>,
  );
const button = () => screen.getByTestId('screen-back');
const off = (el: HTMLElement) => el.getAttribute('aria-disabled') === 'true';
const chevron = () => getComputedStyle(button().querySelector('img[src$="chevron-left.png"]')!.parentElement!).transform;

describe('the header (T-1943)', () => {
  it('has a named back button of 44 points that calls the handler, and the title is still the first heading', () => {
    const value = back();
    show(<Screen title="How much?" subtitle="To Avi">{null}</Screen>, value);
    expect(button().getAttribute('aria-label')).toBe('Back');
    expect(button().getAttribute('role') ?? button().tagName.toLowerCase()).toBe('button');
    expect(getComputedStyle(button()).minHeight).toBe('44px');
    expect(getComputedStyle(button()).minWidth).toBe('44px');
    // 12 points out into the gutter, so the icon lines up with what is under it.
    expect(getComputedStyle(button()).marginLeft).toBe('-12px');
    expect(screen.getAllByRole('heading')[0]!.textContent).toBe('How much?');
    expect(screen.getByText('To Avi')).toBeTruthy();
    fireEvent.click(button());
    expect(value.press).toHaveBeenCalledTimes(1);
  });

  it('points back in reading order in both languages, and is spoken in Hebrew', () => {
    show(<Screen title="t">{null}</Screen>, back());
    expect(chevron()).not.toContain('scaleX(-1)');
    cleanup();
    show(<Screen title="t">{null}</Screen>, back(), 'he');
    expect(chevron()).toContain('scaleX(-1)');
    expect(button().getAttribute('aria-label')).toBe('חזרה');
    // The pull into the gutter is on the reading start: the right in Hebrew.
    expect([getComputedStyle(button()).marginRight, getComputedStyle(button()).marginLeft || '0px']).toEqual(['-12px', '0px']);
  });

  it('is not there without a handler', () => {
    show(<Screen title="Home">{null}</Screen>);
    expect(screen.queryByTestId('screen-back')).toBeNull();
  });

  it('shows what the screen puts at the far side, on the title row', () => {
    show(<Screen title="Hi" headerEnd={<Txt testID="end">D</Txt>}>{null}</Screen>);
    expect(screen.getByTestId('screen-header').contains(screen.getByTestId('end'))).toBe(true);
    expect(screen.getByTestId('screen-header').contains(screen.getByRole('heading'))).toBe(true);
  });

  it('is off when the flow says so, and then a press does nothing', () => {
    const value = back({ off: true });
    show(<Screen title="t">{null}</Screen>, value);
    expect(off(button())).toBe(true);
    fireEvent.click(button());
    expect(value.press).not.toHaveBeenCalled();
  });

  it('is off while the screen says a write is out, for 30 seconds at most, and again for the next write', () => {
    vi.useFakeTimers();
    const value = back();
    const node = (writing: boolean) => (
      <LocaleProvider value="en">
        <BackContext.Provider value={value}>
          <Screen title="t" writing={writing}>{null}</Screen>
        </BackContext.Provider>
      </LocaleProvider>
    );
    const view = render(node(true));
    expect(off(button())).toBe(true);
    fireEvent.click(button());
    expect(value.press).not.toHaveBeenCalled();
    act(() => void vi.advanceTimersByTime(29_999));
    expect(off(button())).toBe(true);
    act(() => void vi.advanceTimersByTime(1));
    expect(off(button())).toBe(false);
    view.rerender(node(false));
    expect(off(button())).toBe(false);
    view.rerender(node(true));
    expect(off(button()), 'a second write holds again').toBe(true);
  });

  it('a button that waits says nothing of a write by itself: a read behind it leaves back on', () => {
    const load = <Button label="Load more" onPress={() => undefined} loading />;
    show(<Screen title="t" footer={load}>{load}</Screen>, back());
    expect(off(button())).toBe(false);
  });
});

/** Every top or bottom padding in the frame that holds at least the inset. */
const paddings = (side: 'paddingTop' | 'paddingBottom', atLeast: number) =>
  Array.from(document.body.querySelectorAll('div')).map((el) => parseFloat(getComputedStyle(el)[side]) || 0).filter((v) => v >= atLeast);

describe('safe areas (T-1943)', () => {
  const content = <Txt>body</Txt>;
  beforeEach(() => Object.assign(phone, { top: 47, bottom: 34 }));

  it('adds the top inset over the header and the bottom one at the end of the scroll, once each', () => {
    show(<Screen title="t">{content}</Screen>);
    expect(paddings('paddingTop', 47)).toEqual([67]);
    expect(paddings('paddingBottom', 34)).toEqual([54]);
  });

  it('with a footer, adds the bottom one under the footer and not to the scroll as well', () => {
    show(<Screen title="t" footer={<Txt testID="foot">f</Txt>}>{content}</Screen>);
    expect(paddings('paddingTop', 47)).toEqual([67]);
    expect(paddings('paddingBottom', 34)).toEqual([54]);
    expect(getComputedStyle(screen.getByTestId('foot').parentElement!).paddingBottom).toBe('54px');
  });

  it('above the tab bar adds no bottom one, and the bar adds it under its labels', () => {
    for (const footer of [undefined, <Txt key="f">f</Txt>]) {
      show(
        <>
          <BottomTakenContext.Provider value>
            <Screen title="t" {...(footer ? { footer } : {})}>{content}</Screen>
          </BottomTakenContext.Provider>
          <TabBar items={[{ key: 'home', label: 'Home', icon: 'tab-home' }]} active="home" onSelect={() => undefined} testID="bar" />
        </>,
      );
      expect(paddings('paddingBottom', 34)).toEqual([34]);
      expect(getComputedStyle(screen.getByTestId('bar')).paddingBottom).toBe('34px');
      cleanup();
    }
  });

  it('under something that already took the top, adds no top one', () => {
    show(
      <TopTakenContext.Provider value>
        <Screen title="t">{content}</Screen>
      </TopTakenContext.Provider>,
    );
    expect(paddings('paddingTop', 47)).toEqual([]);
  });
});

describe('the keyboard does not cover the pinned button (T-1943)', () => {
  it.each([['ios', 'padding'], ['android', 'padding'], ['web', undefined]] as const)('on %s', (os, behavior) => {
    phone.os = os;
    show(<Screen title="t" footer={<Txt>go</Txt>}>{null}</Screen>);
    expect(phone.behavior).toBe(behavior);
  });
});

describe('an open keyboard (T-1943)', () => {
  beforeEach(() => Object.assign(phone, { bottom: 34 }));

  it.each([['ios', 'keyboardWillShow', 'keyboardWillHide'], ['android', 'keyboardDidShow', 'keyboardDidHide']] as const)('covers the home bar, so on %s the inset goes while it is open', (os, shows, hides) => {
    phone.os = os;
    for (const footer of [<Txt key="f" testID="foot">f</Txt>, undefined]) {
      show(<Screen title="t" {...(footer ? { footer } : {})}>{null}</Screen>);
      expect(paddings('paddingBottom', 34)).toEqual([54]);
      act(() => phone.keys.get(shows)!());
      expect(paddings('paddingBottom', 34)).toEqual([]);
      act(() => phone.keys.get(hides)!());
      expect(paddings('paddingBottom', 34)).toEqual([54]);
      cleanup();
      expect(phone.keys.size).toBe(0);
    }
  });

  it('is measured from the screen\'s own top: what sits above the screen is added back', () => {
    show(<Screen title="t">{null}</Screen>);
    expect(phone.offset).toBe(0);
    cleanup();
    show(
      <AboveContext.Provider value={61}>
        <Screen title="t">{null}</Screen>
      </AboveContext.Provider>,
    );
    expect(phone.offset).toBe(61);
  });
});

describe('the card, the empty state and the skeleton (T-1943)', () => {
  const style = (id: string) => getComputedStyle(screen.getByTestId(id));

  it('a card of rows has 4 points above and below and 16 at the sides, no border and no gap', () => {
    show(<Card testID="c">{[1, 2].map((i) => <ListRow key={i} title={`row ${i}`} />)}{false}</Card>);
    expect([style('c').paddingTop, style('c').paddingBottom, style('c').paddingLeft, style('c').paddingRight]).toEqual(['4px', '4px', '16px', '16px']);
    expect([style('c').borderTopLeftRadius, style('c').borderTopWidth || '0px', style('c').gap || '0px']).toEqual(['24px', '0px', '0px']);
    expect(style('c').backgroundColor).toBe('rgb(255, 255, 255)');
  });

  it('a card that holds anything else keeps its content off the edges', () => {
    show(<Card testID="c"><Txt>a title</Txt><ListRow title="row" /></Card>);
    expect([style('c').paddingTop, style('c').paddingBottom, style('c').paddingLeft, style('c').gap]).toEqual(['16px', '16px', '16px', '12px']);
  });

  it('rows that follow a heading stay together, with no gap between them', () => {
    show(<Card testID="c"><Txt>a title</Txt>{[1, 2].map((i) => <ListRow key={i} title={`row ${i}`} testID={`r${i}`} />)}</Card>);
    const rows = screen.getByTestId('r1').parentElement!;
    expect(screen.getByTestId('r2').parentElement).toBe(rows);
    expect([screen.getByTestId('c').children.length, getComputedStyle(rows).gap || '0px']).toEqual([2, '0px']);
  });

  it('the empty state has an icon in its circle: a default one, or the screen\'s own (T-1949)', () => {
    show(
      <>
        <EmptyState title="t" body="b" />
        <EmptyState title="u" body="b" icon="lock" />
      </>,
    );
    const icon = (title: string) => Array.from(screen.getByText(title).parentElement!.firstElementChild!.querySelectorAll('img')).map((i) => /([a-z0-9-]+)\.png$/.exec(i.getAttribute('src') ?? '')?.[1]);
    expect([icon('t'), icon('u')]).toEqual([['file-text'], ['lock']]);
  });

  it('the empty state keeps its circle, in the blue tint; the skeleton keeps its role and takes the new radius', () => {
    show(
      <>
        <EmptyState title="t" body="b" />
        <Skeleton />
      </>,
    );
    const circle = screen.getByText('t').parentElement!.firstElementChild as HTMLElement;
    const hex = mobileLight.color.tint.blue.fill;
    const rgb = `rgb(${[1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(', ')})`;
    expect([getComputedStyle(circle).backgroundColor, getComputedStyle(circle).width]).toEqual([rgb, '120px']);
    expect(getComputedStyle(screen.getByRole('progressbar').firstElementChild!).borderTopLeftRadius).toBe(`${mobileLight.radius.md}px`);
  });
});

describe('the tab labels with large text (T-1943)', () => {
  it('stop growing at 130%, and a screen reader has the whole label', () => {
    phone.fontScale = 2;
    show(<TabBar items={[{ key: 'club', label: 'מועדון', icon: 'tab-club' }]} active="club" onSelect={() => undefined} />, undefined, 'he');
    expect(phone.labels.filter((l) => l.text === 'מועדון').map((l) => l.max)).toContain(1.3);
    // 16 points of line, grown only as far as the letters grow.
    expect(getComputedStyle(screen.getByText('מועדון')).lineHeight).toBe('21px');
    expect(screen.getByRole('tab').getAttribute('aria-label')).toBe('מועדון');
  });
});

describe('the title (T-1954)', () => {
  const size = () => parseFloat(getComputedStyle(screen.getByRole('heading')).fontSize);
  it('at the usual text size it has the type\u2019s size', () => {
    show(<Screen title="Emergency">{null}</Screen>, back());
    expect(size()).toBe(mobileLight.typography.title1.fontSize);
  });

  it('with large text a long word gets smaller, and no word is broken inside itself', () => {
    phone.fontScale = 2;
    show(<Screen title="Emergency">{null}</Screen>, back());
    expect(getComputedStyle(screen.getByRole('heading')).overflowWrap).toBe('normal');
    expect(size()).toBeLessThan(mobileLight.typography.title1.fontSize);
    expect(size() * 2).toBeGreaterThanOrEqual(mobileLight.typography.title1.fontSize);
    cleanup();
    show(<Screen title="Pay a friend now">{null}</Screen>, back());
    expect(size()).toBe(mobileLight.typography.title1.fontSize);
  });
});
