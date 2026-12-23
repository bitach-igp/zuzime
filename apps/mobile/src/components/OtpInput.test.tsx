// @vitest-environment jsdom
// TST-APP-1935 (T-1935): the code field through react-native-web. Focus, paste, the caret and what a
// screen reader and a narrow screen get. The phone-only props are in OtpInput.native.test.tsx.
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { mobileTheme } from '@zuz/tokens';
import { ThemeOverrideProvider } from '../theme.ts';
import { codeFrom, OtpInput } from './OtpInput.tsx';

afterEach(cleanup);

const input = () => screen.getByTestId('otp') as HTMLInputElement;

function Harness({ start = '', onCode, ...props }: { start?: string; onCode?: (code: string) => void; error?: string; busy?: boolean; disabled?: boolean }) {
  const [value, setValue] = useState(start);
  return (
    <OtpInput
      label="Code"
      value={value}
      onChange={(code) => {
        onCode?.(code);
        setValue(code);
      }}
      {...props}
    />
  );
}

describe('focus', () => {
  it('has focus when it opens', () => {
    render(<Harness />);
    expect(document.activeElement).toBe(input());
  });

  it('takes focus back after a wrong or expired code', () => {
    const view = render(<Harness />);
    act(() => input().blur());
    view.rerender(<Harness busy />);
    view.rerender(<Harness error="Wrong code" />);
    expect(document.activeElement).toBe(input());
    act(() => input().blur());
    view.rerender(<Harness />);
    view.rerender(<Harness error="Expired" />);
    expect(document.activeElement).toBe(input());
  });

  it('takes focus back when the answer is over, and when it is enabled again', () => {
    const view = render(<Harness />);
    act(() => input().blur());
    view.rerender(<Harness busy />);
    view.rerender(<Harness />);
    expect(document.activeElement).toBe(input());
    view.rerender(<Harness disabled />);
    expect(input().readOnly).toBe(true);
    view.rerender(<Harness />);
    expect(input().readOnly).toBe(false);
    expect(document.activeElement).toBe(input());
  });

  it('does not take focus while disabled', () => {
    render(<Harness disabled />);
    expect(document.activeElement).not.toBe(input());
  });
});

describe('what is typed and pasted', () => {
  it.each([
    ['123456', '123456'],
    ['123 456', '123456'],
    ['123-456', '123456'],
    [' 123-456 ', '123456'],
    ['Your code is 123456.', '123456'],
    ['1234567', '123456'],
  ])('keeps the six digits of %j', (pasted, code) => {
    const onCode = vi.fn();
    render(<Harness onCode={onCode} />);
    expect(input().getAttribute('maxlength')).toBeNull();
    fireEvent.change(input(), { target: { value: pasted } });
    expect(onCode).toHaveBeenLastCalledWith(code);
    expect(input().value).toBe(code);
  });

  it('a whole code pasted after some digits replaces them', () => {
    expect(codeFrom('12', '12987654')).toBe('987654');
    expect(codeFrom('123456', '123456987 654')).toBe('987654');
    expect(codeFrom('12', '129999')).toBe('129999');
    expect(codeFrom('', '')).toBe('');
  });

  it('digits stay in the order typed and backspace removes the last one', () => {
    render(<Harness />);
    let typed = '';
    for (const d of '904817') {
      typed += d;
      fireEvent.change(input(), { target: { value: typed } });
    }
    expect(input().value).toBe('904817');
    fireEvent.change(input(), { target: { value: '90481' } });
    expect(input().value).toBe('90481');
  });

  it('changes nothing while an answer is awaited, and stays focused', () => {
    const onCode = vi.fn();
    render(<Harness start="123456" busy onCode={onCode} />);
    fireEvent.change(input(), { target: { value: '12345' } });
    expect(onCode).not.toHaveBeenCalled();
    expect(input().value).toBe('123456');
    expect(input().readOnly).toBe(false);
  });

  it('a caret put inside the digits goes back to the end', () => {
    render(<Harness start="1234" />);
    act(() => input().setSelectionRange(1, 1));
    fireEvent.select(input());
    expect([input().selectionStart, input().selectionEnd]).toEqual([4, 4]);
  });
});

describe('layout and accessibility', () => {
  it('lies over the six boxes, so a tap anywhere on them reaches it', () => {
    render(<Harness />);
    const style = getComputedStyle(input());
    expect(style.position).toBe('absolute');
    expect([style.top, style.bottom]).toEqual(['0px', '0px']);
    expect([style.left, style.right]).toEqual(['0px', '0px']);
    expect(style.opacity).toBe('1');
    const boxes = input().previousElementSibling as HTMLElement;
    expect(boxes.children).toHaveLength(6);
    expect(input().parentElement!.children).toHaveLength(2);
  });

  it('six boxes shrink to the row instead of overflowing a narrow screen', () => {
    render(<Harness />);
    for (const box of Array.from((input().previousElementSibling as HTMLElement).children)) {
      const style = getComputedStyle(box);
      expect(style.flexShrink).toBe('1');
      expect(style.flexBasis).toBe('48px');
      expect(style.minWidth).toBe('0px');
      expect(style.minHeight).toBe('56px');
    }
  });

  it('is one labelled element: the caption and the boxes are hidden from a screen reader', () => {
    render(<Harness start="12" />);
    expect(screen.getByLabelText('Code')).toBe(input());
    expect(screen.getByText('Code').closest('[aria-hidden="true"]')).not.toBeNull();
    expect((input().previousElementSibling as HTMLElement).getAttribute('aria-hidden')).toBe('true');
  });

  it('announces the error', () => {
    render(<Harness error="Wrong code" />);
    expect(screen.getByRole('alert').textContent).toBe('Wrong code');
  });
});

describe('the boxes look as the fields do (T-1949, TST-UX-001)', () => {
  const rgb = (hex: string) => `rgb(${[1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(', ')})`;
  const boxes = () =>
    Array.from((input().previousElementSibling as HTMLElement).children).map((box) => {
      const s = getComputedStyle(box);
      return [s.backgroundColor, s.borderTopLeftRadius, s.borderTopWidth, s.borderTopColor];
    });

  it.each(['light', 'dark'] as const)('%s: surface fill, radius 14, a strong line; the box for the next digit has the focus line', (mode) => {
    const th = mobileTheme[mode];
    render(
      <ThemeOverrideProvider value={mode}>
        <Harness start="12" />
      </ThemeOverrideProvider>,
    );
    const rest = [rgb(th.color.bg.surface), '14px', '1.5px', rgb(th.color.border.strong)];
    expect(boxes()).toEqual([rest, rest, [rgb(th.color.bg.surface), '14px', '2px', rgb(th.color.border.focus)], rest, rest, rest]);
  });

  it('every box takes the danger line on an error', () => {
    render(<Harness error="Wrong code" />);
    const th = mobileTheme.light;
    expect(boxes()).toEqual(Array.from({ length: 6 }, () => [rgb(th.color.bg.surface), '14px', `${th.borderWidth.error}px`, rgb(th.color.status.danger)]));
  });
});
