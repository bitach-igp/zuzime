// @vitest-environment jsdom
// T-1938 (TST-UX-001, REQ-UX-001): the app draws with its own tokens, not the website's, and `Txt` takes its
// tracking from the token and forces no capitals.
import type { ReactNode } from 'react';
import { cleanup, render, renderHook, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { mobileDark, mobileLight } from '@zuz/tokens';
import { Txt } from './components/Txt.tsx';
import { ThemeOverrideProvider, useTheme, type ThemeMode } from './theme.ts';

afterEach(cleanup);

const themeIn = (mode: ThemeMode) =>
  renderHook(() => useTheme(), { wrapper: ({ children }: { children: ReactNode }) => <ThemeOverrideProvider value={mode}>{children}</ThemeOverrideProvider> }).result.current;

describe('TST-UX-001 the app theme', () => {
  it('is the member app’s own set in both modes', () => {
    expect(themeIn('light')).toBe(mobileLight);
    expect(themeIn('dark')).toBe(mobileDark);
    expect(themeIn('light').color.action.primary).toBe('#0558F5');
  });

  it('draws micro with no capitals and no tracking, and title1 with the token’s tracking', () => {
    render(
      <>
        <Txt variant="micro">small</Txt>
        <Txt variant="title1">large</Txt>
      </>,
    );
    const micro = screen.getByText('small').style;
    expect([micro.textTransform, micro.letterSpacing]).toEqual(['', '']);
    expect(screen.getByText('large').style.letterSpacing).toBe(`${mobileLight.typography.title1.letterSpacing}px`);
  });
});
