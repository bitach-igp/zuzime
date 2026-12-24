// @vitest-environment jsdom
// T-1949 (TST-UX-001): what the toggle hands a phone's Switch. react-native-web drops the iPhone's off-track colour, so the
// switch is replaced by a probe that records its props.
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { contrastRatio, mobileTheme } from '@zuz/tokens';
import { ThemeOverrideProvider } from '../theme.ts';
import { Toggle } from './Toggle.tsx';

const probe = vi.hoisted(() => ({ props: {} as Record<string, unknown> }));
vi.mock('react-native', async (original) => ({
  ...(await original<object>()),
  Switch: (props: Record<string, unknown>) => ((probe.props = props), null),
}));

afterEach(cleanup);

describe('TST-UX-001 the switch on a phone (T-1949)', () => {
  it.each(['light', 'dark'] as const)('%s: the off track has the token colour on an iPhone and on Android', (mode) => {
    const th = mobileTheme[mode];
    render(
      <ThemeOverrideProvider value={mode}>
        <Toggle label="a" value={false} onChange={() => undefined} />
      </ThemeOverrideProvider>,
    );
    expect(probe.props).toMatchObject({ ios_backgroundColor: th.color.border.strong, trackColor: { true: th.color.action.primary, false: th.color.border.strong }, thumbColor: th.color.switch.thumbOff });
  });

  it('dark: the knob of a switch that is off stands out from its card and from its track (T-2053)', () => {
    const { color } = mobileTheme.dark;
    expect(contrastRatio(color.switch.thumbOff, color.bg.surface)).toBeGreaterThanOrEqual(7);
    expect(contrastRatio(color.switch.thumbOff, color.border.strong)).toBeGreaterThanOrEqual(3);
  });
});
