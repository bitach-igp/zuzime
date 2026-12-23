// @vitest-environment jsdom
// T-1941 (TST-UX-001, REQ-UX-001): the controls in the app's look. Buttons, the field, the segmented control and
// the badge draw with the app's tokens in both modes, say their state, and write no label in capitals.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { useState, type ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mobileTheme } from '@zuz/tokens';
import { Platform } from 'react-native';
import { LocaleProvider, type Locale } from '../i18n.ts';
import { ThemeOverrideProvider, type ThemeMode } from '../theme.ts';
import { Badge, type BadgeTone } from './Badge.tsx';
import { Button, type ButtonVariant } from './Button.tsx';
import { SegmentedControl } from './SegmentedControl.tsx';
import { TextField } from './TextField.tsx';
import { Txt } from './Txt.tsx';

afterEach(cleanup);

const MODES: readonly ThemeMode[] = ['light', 'dark'];
const show = (node: ReactNode, mode: ThemeMode = 'light', locale: Locale = 'en') =>
  render(
    <ThemeOverrideProvider value={mode}>
      <LocaleProvider value={locale}>{node}</LocaleProvider>
    </ThemeOverrideProvider>,
  );
/** A token colour as jsdom reports it. */
const rgb = (hex: string) => {
  const [r, g, b, a] = [1, 3, 5, 7].map((i) => parseInt(hex.slice(i, i + 2), 16));
  return Number.isNaN(a) ? `rgb(${r}, ${g}, ${b})` : `rgba(${r}, ${g}, ${b}, ${(a! / 255).toFixed(2)})`;
};
const css = (el: Element) => getComputedStyle(el);
const nothing = () => undefined;

describe('TST-UX-001 Txt', () => {
  it('has the app’s new styles, money in tabular figures', () => {
    const variants = ['section', 'button', 'rowTitle', 'label', 'moneyHero', 'moneyHeroSymbol', 'moneyEntry'] as const;
    show(<>{variants.map((v) => <Txt key={v} variant={v}>{v}</Txt>)}</>);
    for (const v of variants) expect(css(screen.getByText(v)).fontSize).toBe(`${mobileTheme.light.typography[v].fontSize}px`);
    for (const v of ['moneyHero', 'moneyHeroSymbol', 'moneyEntry']) expect(screen.getByText(v).style.fontVariant).toBe('tabular-nums');
    expect(screen.getByText('label').style.fontVariant).toBe('');
  });

  it.each(MODES)('has the tones for a subtle fill and for the balance card (%s)', (mode) => {
    show(
      <>
        <Txt tone="onSubtle">a</Txt>
        <Txt tone="heroText">b</Txt>
        <Txt tone="heroLabel">c</Txt>
      </>,
      mode,
    );
    const c = mobileTheme[mode].color;
    expect(['a', 'b', 'c'].map((s) => css(screen.getByText(s)).color)).toEqual([c.action.onSubtle, c.hero.text, c.hero.label].map(rgb));
  });
});

describe('TST-UX-001 Button', () => {
  const th = (mode: ThemeMode) => mobileTheme[mode];
  const LOOKS: readonly [ButtonVariant, number, (mode: ThemeMode) => string | undefined, (mode: ThemeMode) => string, boolean][] = [
    ['primary', 58, (m) => th(m).color.action.primary, (m) => th(m).color.text.onAction, true],
    ['secondary', 58, (m) => th(m).color.action.primarySubtle, (m) => th(m).color.action.onSubtle, false],
    ['tertiary', 44, () => undefined, (m) => th(m).color.action.primary, false],
    ['destructive', 58, (m) => th(m).color.status.danger, (m) => th(m).color.text.onAction, false],
    ['quietDanger', 48, () => undefined, (m) => th(m).color.status.danger, false],
  ];

  describe.each(MODES)('in %s', (mode) => {
    it.each(LOOKS)('%s: at least %i high, its fill, text colour and glow', (variant, high, fill, text, glows) => {
      show(<Button label="Go" onPress={nothing} variant={variant} testID="b" />, mode);
      const button = screen.getByTestId('b');
      const style = css(button);
      expect(style.minHeight).toBe(`${high}px`);
      expect(['', 'auto']).toContain(style.height);
      expect(style.borderTopLeftRadius).toBe(`${th(mode).radius.button}px`);
      const background = fill(mode);
      expect(style.backgroundColor).toBe(background ? rgb(background) : 'rgba(0, 0, 0, 0)');
      expect(['', '0px']).toContain(style.borderTopWidth);
      expect(style.boxShadow !== '' && style.boxShadow !== 'none').toBe(glows);
      const label = css(screen.getByText('Go'));
      expect([label.color, label.fontSize, label.fontWeight]).toEqual([rgb(text(mode)), '17px', '700']);
    });
  });

  it.each(LOOKS)('%s: pressed looks different from resting', async (variant) => {
    vi.useFakeTimers();
    try {
      show(<Button label="Go" onPress={nothing} variant={variant} testID="b" />);
      const button = screen.getByTestId('b');
      const look = () => [css(button).backgroundColor, css(button).opacity, css(button).transform].join('|');
      const resting = look();
      await act(async () => {
        fireEvent.mouseDown(button, { button: 0 });
        vi.advanceTimersByTime(200);
      });
      expect(look()).not.toBe(resting);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a disabled button is faded, loses its glow, says so and is not pressed', () => {
    const onPress = vi.fn();
    show(<Button label="Go" onPress={onPress} disabled testID="b" />);
    const button = screen.getByTestId('b');
    expect(css(button).opacity).toBe('0.4');
    expect(['', 'none']).toContain(css(button).boxShadow);
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(button.getAttribute('aria-busy')).toBe('false');
    fireEvent.click(button);
    expect(onPress).not.toHaveBeenCalled();
  });

  it('a busy button shows a spinner in the text colour, keeps its name and glow, says so and is not pressed', () => {
    const onPress = vi.fn();
    show(<Button label="Go" onPress={onPress} loading variant="secondary" testID="b" />);
    const button = screen.getByTestId('b');
    expect(button.getAttribute('aria-busy')).toBe('true');
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(button.getAttribute('aria-label')).toBe('Go');
    const spinner = screen.getByRole('progressbar');
    expect(spinner.querySelector('circle')!.getAttribute('style')).toContain(rgb(mobileTheme.light.color.action.onSubtle));
    expect(css(screen.getByText('Go').closest('[dir]')!).opacity).toBe('0');
    fireEvent.click(button);
    expect(onPress).not.toHaveBeenCalled();
  });

  it('may shrink, so that two in one row share it and wrap their labels', () => {
    show(<Button label="Go" onPress={nothing} testID="b" />);
    expect(css(screen.getByTestId('b')).flexShrink).toBe('1');
  });

  it('an enabled one is pressed once, under its own name and hint', () => {
    const onPress = vi.fn();
    show(<Button label="Go" accessibilityLabel="Go now" onPress={onPress} testID="b" />);
    fireEvent.click(screen.getByRole('button', { name: 'Go now' }));
    expect(onPress).toHaveBeenCalledTimes(1);
  });
});

describe('TST-UX-001 no label in capitals', () => {
  it('no component or screen sets textTransform or upper-cases a label', () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
    const walk = (dir: string): string[] =>
      fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : e.name.endsWith('.tsx') && !e.name.includes('.test.') ? [path.join(dir, e.name)] : []));
    const files = [...walk(path.join(root, 'src/components')), ...walk(path.join(root, 'app'))];
    expect(files.length).toBeGreaterThan(30);
    expect(files.filter((f) => /textTransform|to(Locale)?UpperCase/.test(fs.readFileSync(f, 'utf8')))).toEqual([]);
  });
});

describe('TST-UX-001 TextField', () => {
  it.each(MODES)('rests with a strong border, takes the focus border while focused and gives it back (%s)', (mode) => {
    const onFocus = vi.fn();
    const onBlur = vi.fn();
    show(<TextField label="Note" value="" onFocus={onFocus} onBlur={onBlur} testID="f" />, mode);
    const th = mobileTheme[mode];
    const input = screen.getByTestId('f');
    const border = () => [css(input).borderTopWidth, css(input).borderTopColor];
    expect(css(input).height).toBe('auto');
    expect([css(input).minHeight, css(input).borderTopLeftRadius, css(input).backgroundColor]).toEqual(['56px', `${th.radius.md}px`, rgb(th.color.bg.surface)]);
    expect(border()).toEqual(['1.5px', rgb(th.color.border.strong)]);
    const inset = () => parseFloat(css(input).paddingLeft) + parseFloat(css(input).borderTopWidth);
    const resting = inset();
    fireEvent.focus(input);
    expect(border()).toEqual(['2px', rgb(th.color.border.focus)]);
    expect(inset()).toBe(resting);
    // Chrome draws its `auto` ring whatever the width, so the style is set too.
    expect([css(input).outlineStyle, css(input).outlineWidth]).toEqual(['solid', '0px']);
    expect(onFocus).toHaveBeenCalledTimes(1);
    fireEvent.blur(input);
    expect(border()).toEqual(['1.5px', rgb(th.color.border.strong)]);
    expect(onBlur).toHaveBeenCalledTimes(1);
  });

  it.each(MODES)('with an error, adds a ring in the focus colour while focused and drops it after (%s)', (mode) => {
    show(<TextField label="Note" value="" error="Too long" testID="f" />, mode);
    const th = mobileTheme[mode];
    const input = screen.getByTestId('f');
    const look = () => [css(input).borderTopWidth, css(input).borderTopColor, css(input).outlineWidth, css(input).paddingLeft];
    const ring = () => [css(input).outlineStyle, css(input).outlineWidth, css(input).outlineColor, css(input).outlineOffset];
    const resting = look();
    expect(ring()[1]).toBe('0px');
    fireEvent.focus(input);
    expect(look()).not.toEqual(resting);
    expect(ring()).toEqual(['solid', `${th.borderWidth.focus}px`, rgb(th.color.border.focus), `${th.borderWidth.focusOffset}px`]);
    // A ring outside the box moves nothing inside it.
    expect([look()[0], look()[1], look()[3]]).toEqual([resting[0], resting[1], resting[3]]);
    fireEvent.blur(input);
    expect(look()).toEqual(resting);
  });

  it('keeps the danger border with an error, focused or not, and announces the text below', () => {
    show(<TextField label="Note" value="" error="Too long" helper="Up to 140" testID="f" />);
    const input = screen.getByTestId('f');
    const danger = rgb(mobileTheme.light.color.status.danger);
    expect([css(input).borderTopWidth, css(input).borderTopColor]).toEqual(['2px', danger]);
    fireEvent.focus(input);
    expect(css(input).borderTopColor).toBe(danger);
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toBe('Too long');
    expect(alert.getAttribute('aria-live')).toBe('polite');
    expect(css(alert).color).toBe(danger);
    expect(screen.queryByText('Up to 140')).toBeNull();
    expect(input.compareDocumentPosition(alert) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('has its label above in the label style, 4 points in, tied to the input, and a readable placeholder', () => {
    show(<TextField label="Note" placeholder="Optional" value="" testID="f" />);
    const label = screen.getByText('Note');
    expect([css(label).fontSize, css(label).fontWeight, css(label).color]).toEqual(['14px', '600', rgb(mobileTheme.light.color.text.primary)]);
    expect(css(label).paddingLeft).toBe('4px');
    const input = screen.getByTestId('f');
    expect(input.getAttribute('aria-labelledby')).toBe(label.id);
    expect(input.getAttribute('aria-label')).toBe('Note');
    // react-native-web hands the placeholder colour to its ::placeholder rule as a custom property.
    expect((input as HTMLElement).style.getPropertyValue('--placeholderTextColor')).toBe(mobileTheme.light.color.text.secondary);
  });

  it('writes right to left in Hebrew', () => {
    show(<TextField label="הערה" value="" testID="f" />, 'light', 'he');
    expect(css(screen.getByTestId('f')).direction).toBe('rtl');
  });
});

describe('TST-UX-001 SegmentedControl', () => {
  const OPTIONS = [
    { value: 'USD' as const, label: 'Dollars', testID: 'usd' },
    { value: 'ILS' as const, label: 'Shekels', accessibilityLabel: 'Shekels, ILS', testID: 'ils' },
  ];

  it('is a named radio group with each option’s checked state, and calls back once for the other one only', () => {
    const onChange = vi.fn();
    show(<SegmentedControl label="Currency" options={OPTIONS} value="USD" onChange={onChange} />);
    expect(screen.getByRole('radiogroup').getAttribute('aria-label')).toBe('Currency');
    expect(screen.getAllByRole('radio').map((r) => [r.getAttribute('aria-label'), r.getAttribute('aria-checked')])).toEqual([['Dollars', 'true'], ['Shekels, ILS', 'false']]);
    fireEvent.click(screen.getByTestId('usd'));
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('ils'));
    expect(onChange.mock.calls).toEqual([['ILS']]);
  });

  it.each(MODES)('draws the track, the thumb under the chosen one and 44 point segments that wrap (%s)', (mode) => {
    show(<SegmentedControl label="Currency" options={OPTIONS} value="ILS" onChange={nothing} />, mode);
    const th = mobileTheme[mode];
    const track = css(screen.getByRole('radiogroup'));
    expect([track.backgroundColor, track.borderTopLeftRadius, track.paddingTop, track.flexWrap]).toEqual([rgb(th.color.segment.track), `${th.radius.segment}px`, '4px', 'wrap']);
    const [off, on] = screen.getAllByRole('radio').map(css);
    expect(on!.height).toBe('auto');
    expect([on!.minHeight, on!.borderTopLeftRadius, on!.backgroundColor]).toEqual(['44px', `${th.radius.segmentThumb}px`, rgb(th.color.segment.thumb)]);
    expect(off!.backgroundColor).toBe('rgba(0, 0, 0, 0)');
    const label = css(screen.getByText('Shekels'));
    expect([label.fontSize, label.fontWeight, label.color]).toEqual(['14px', '600', rgb(th.color.text.primary)]);
    expect(css(screen.getByText('Dollars')).color).toBe(rgb(th.color.segment.text));
  });

  function Three({ start }: { start: string }) {
    const [value, setValue] = useState(start);
    const options = ['a', 'b', 'c'].map((v) => ({ value: v, label: v.toUpperCase(), testID: v }));
    return <SegmentedControl label="Letter" options={options} value={value} onChange={setValue} />;
  }
  const radios = () => screen.getAllByRole('radio');
  const stops = () => radios().map((r) => r.getAttribute('tabindex'));
  const checked = () => radios().map((r) => r.getAttribute('aria-checked') === 'true');
  const key = (name: string) => {
    const at = document.activeElement!;
    // False when the handler has called preventDefault, so the page does not scroll as well.
    const passed = fireEvent.keyDown(at, { key: name });
    fireEvent.keyUp(at, { key: name });
    return passed;
  };

  it('is one tab stop, on the chosen option, or on the first when none is', () => {
    show(<Three start="b" />);
    expect(stops()).toEqual(['-1', '0', '-1']);
    cleanup();
    show(<Three start="z" />);
    expect(stops()).toEqual(['0', '-1', '-1']);
  });

  it('selects with Space and with Enter, once each', () => {
    const onChange = vi.fn();
    show(<SegmentedControl label="Currency" options={OPTIONS} value="USD" onChange={onChange} />);
    screen.getByTestId('ils').focus();
    expect(key(' ')).toBe(false);
    expect(onChange.mock.calls).toEqual([['ILS']]);
    key('Enter');
    expect(onChange.mock.calls).toEqual([['ILS'], ['ILS']]);
  });

  it('moves and selects with the arrow keys, round the ends', () => {
    show(<Three start="a" />);
    screen.getByTestId('a').focus();
    for (const [name, at] of [['ArrowRight', 1], ['ArrowDown', 2], ['ArrowRight', 0], ['ArrowLeft', 2], ['ArrowUp', 1]] as const) {
      expect(key(name), name).toBe(false);
      expect(document.activeElement, name).toBe(radios()[at]);
      expect(checked(), name).toEqual([0, 1, 2].map((i) => i === at));
      expect(stops()[at]).toBe('0');
    }
    expect(key('Tab')).toBe(true);
  });

  // The browser's own shortcuts (back, forward, a tab) keep these keys.
  it.each(['altKey', 'ctrlKey', 'metaKey'] as const)('leaves the arrows and Space alone while %s is held', (held) => {
    show(<Three start="b" />);
    screen.getByTestId('b').focus();
    for (const name of ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', ' ']) {
      expect(fireEvent.keyDown(document.activeElement!, { key: name, [held]: true }), name).toBe(true);
      expect(checked(), name).toEqual([false, true, false]);
      expect(document.activeElement, name).toBe(radios()[1]);
    }
  });

  it('switched off it says so, is faded, and neither a press nor a key chooses', () => {
    const onChange = vi.fn();
    show(<SegmentedControl label="Currency" options={OPTIONS} value="USD" onChange={onChange} disabled />);
    fireEvent.click(screen.getByTestId('ils'));
    screen.getByTestId('usd').focus();
    fireEvent.keyDown(screen.getByTestId('usd'), { key: 'ArrowRight' });
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getAllByRole('radio').map((r) => r.getAttribute('aria-disabled'))).toEqual(['true', 'true']);
    expect(css(screen.getByRole('radiogroup')).opacity).toBe('0.4');
  });

  it('turns left and right round in Hebrew, where the row runs the other way', () => {
    show(<Three start="a" />, 'light', 'he');
    screen.getByTestId('a').focus();
    key('ArrowLeft');
    expect(checked()).toEqual([false, true, false]);
    key('ArrowRight');
    expect(checked()).toEqual([true, false, false]);
    key('ArrowDown');
    expect(checked()).toEqual([false, true, false]);
  });

  describe.each(['ios', 'android'] as const)('on %s', (os) => {
    const web = Platform.OS;
    beforeEach(() => {
      Platform.OS = os;
    });
    afterEach(() => {
      Platform.OS = web;
    });

    it('reads the group’s name with each option, since the phone does not read it from the group', () => {
      show(<SegmentedControl label="Currency" options={OPTIONS} value="USD" onChange={nothing} />);
      expect(radios().map((r) => r.getAttribute('aria-label'))).toEqual(['Currency, Dollars', 'Currency, Shekels, ILS']);
      expect(screen.getByRole('radiogroup').getAttribute('aria-label')).toBeNull();
    });
  });

  it('keeps the options in reading order and runs right to left in Hebrew', () => {
    show(<SegmentedControl label="מטבע" options={[{ value: 'a', label: 'דולרים' }, { value: 'b', label: 'שקלים' }]} value="a" onChange={nothing} />, 'light', 'he');
    expect(screen.getAllByRole('radio').map((r) => r.textContent)).toEqual(['דולרים', 'שקלים']);
    expect(css(screen.getByRole('radiogroup')).direction).toBe('rtl');
  });
});

describe('TST-UX-001 Badge', () => {
  it.each(MODES)('is 12 on 16 on a tint fill, in the matching ink (%s)', (mode) => {
    const tones: readonly BadgeTone[] = ['success', 'warning', 'danger', 'neutral', 'brand'];
    show(<>{tones.map((t) => <Badge key={t} label={t} tone={t} testID={t} />)}</>, mode);
    const c = mobileTheme[mode].color;
    const pairs: Record<BadgeTone, [string, string]> = {
      success: [c.tint.green.fill, c.tint.green.ink],
      warning: [c.tint.orange.fill, c.tint.orange.ink],
      danger: [c.status.dangerSubtle, c.status.danger],
      neutral: [c.bg.sunken, c.text.secondary],
      brand: [c.tint.blue.fill, c.tint.blue.ink],
    };
    for (const t of tones) {
      const text = css(screen.getByText(t));
      expect([css(screen.getByTestId(t)).backgroundColor, text.color], t).toEqual(pairs[t].map(rgb));
      expect([text.fontSize, text.lineHeight]).toEqual(['12px', '16px']);
      expect(['', 'none']).toContain(text.textTransform);
    }
  });
});
