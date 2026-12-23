// @vitest-environment jsdom
// TST-APP-1935 (T-1935): what the code field hands a phone's TextInput. react-native-web drops these
// props, so the input is replaced by a probe that records them and answers focus, blur and isFocused.
import { forwardRef, useImperativeHandle } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import type * as ReactNative from 'react-native';
import { OtpInput } from './OtpInput.tsx';

const probe = vi.hoisted(() => ({ props: {} as Record<string, unknown>, calls: [] as string[], focused: false, keyboard: false, os: 'android', mounts: 0 }));

vi.mock('react-native', async (original) => {
  const real = await original<typeof ReactNative>();
  const react = await import('react');
  const TextInput = forwardRef((props: Record<string, unknown>, ref) => {
    probe.props = props;
    react.useEffect(() => void probe.mounts++, []);
    useImperativeHandle(ref, () => ({
      focus: () => void probe.calls.push('focus'),
      blur: () => void probe.calls.push('blur'),
      isFocused: () => probe.focused,
    }));
    return null;
  });
  return {
    ...real,
    TextInput,
    Platform: {
      get OS() {
        return probe.os;
      },
      select: real.Platform.select,
    },
    Keyboard: { isVisible: () => probe.keyboard },
    AccessibilityInfo: { announceForAccessibility: (m: string) => void probe.calls.push(`announce:${m}`) },
  };
});

beforeEach(() => Object.assign(probe, { props: {}, calls: [], focused: false, keyboard: false, os: 'android', mounts: 0 }));
afterEach(cleanup);

const show = (props: Partial<Parameters<typeof OtpInput>[0]> = {}) => <OtpInput label="Code" value="" onChange={() => undefined} {...props} />;
const press = () => (probe.props['onPress'] as () => void)();
const select = (start: number, end: number) => act(() => (probe.props['onSelectionChange'] as (e: unknown) => void)({ nativeEvent: { selection: { start, end } } }));

describe.each(['android', 'ios'])('on %s', (os) => {
  beforeEach(() => void (probe.os = os));

  it('asks the platform for focus as it is attached, with the number pad and SMS autofill', () => {
    render(show());
    expect(probe.props).toMatchObject({ autoFocus: true, editable: true, keyboardType: 'number-pad', textContentType: 'oneTimeCode', autoComplete: 'sms-otp' });
    expect(probe.props).not.toHaveProperty('maxLength');
  });

  it('draws no caret, selection or handle, and keeps the long-press menu', () => {
    render(show());
    expect(probe.props).toMatchObject({ cursorColor: 'transparent', selectionColor: 'transparent', selectionHandleColor: 'transparent', underlineColorAndroid: 'transparent' });
    expect(probe.props['caretHidden']).not.toBe(true);
    expect(probe.props['contextMenuHidden']).not.toBe(true);
  });

  it('holds the caret at the end of what is typed', () => {
    const view = render(show({ value: '12' }));
    expect(probe.props['selection']).toEqual({ start: 2, end: 2 });
    select(0, 0);
    expect(probe.props['selection']).toEqual({ start: 2, end: 2 });
    view.rerender(show({ value: '123' }));
    expect(probe.props['selection']).toEqual({ start: 3, end: 3 });
  });

  it('leaves a long-press selection alone, so its menu stays open', () => {
    render(show({ value: '123' }));
    select(0, 3);
    expect(probe.props['selection']).toBeUndefined();
    select(1, 1);
    expect(probe.props['selection']).toEqual({ start: 3, end: 3 });
  });

  it('pins the caret again once the code is cleared, with or without a selection event', () => {
    const view = render(show({ value: '123' }));
    select(0, 3);
    view.rerender(show({ value: '' }));
    expect(probe.props['selection']).toEqual({ start: 0, end: 0 });
  });

  it('is made again when it is enabled again, so it takes focus as it is attached', () => {
    const view = render(show({ disabled: true }));
    expect(probe.props).toMatchObject({ autoFocus: false, editable: false });
    view.rerender(show());
    expect(probe.props).toMatchObject({ autoFocus: true, editable: true });
    expect(probe.mounts).toBe(2);
  });

  it('stays editable while an answer is awaited, so the keyboard stays', () => {
    render(show({ busy: true }));
    expect(probe.props['editable']).toBe(true);
  });
});

describe('a keyboard that was closed', () => {
  it('on Android a focused input is blurred first, so focusing it opens the keyboard again', () => {
    probe.focused = true;
    const view = render(show({ busy: true }));
    view.rerender(show({ error: 'Wrong code' }));
    expect(probe.calls).toEqual(['blur', 'focus']);
    probe.calls = [];
    act(() => press());
    expect(probe.calls).toEqual(['blur']); // the input's own press handling focuses it next
  });

  it('an open keyboard is left alone', () => {
    Object.assign(probe, { focused: true, keyboard: true });
    render(show());
    act(() => press());
    expect(probe.calls).toEqual([]);
  });

  it('nothing is blurred on iOS', () => {
    Object.assign(probe, { focused: true, os: 'ios' });
    render(show());
    act(() => press());
    expect(probe.calls).toEqual([]);
  });
});

describe('a screen reader', () => {
  it('reads the digits one by one', () => {
    const view = render(show());
    expect(probe.props).not.toHaveProperty('accessibilityValue');
    view.rerender(show({ value: '4071' }));
    expect(probe.props['accessibilityValue']).toEqual({ text: '4 0 7 1' });
    expect(probe.props['accessibilityLabel']).toBe('Code');
  });

  it('VoiceOver is told the error, which has no live region there', () => {
    probe.os = 'ios';
    const view = render(show());
    view.rerender(show({ error: 'Wrong code' }));
    expect(probe.calls).toContain('announce:Wrong code');
  });
});
