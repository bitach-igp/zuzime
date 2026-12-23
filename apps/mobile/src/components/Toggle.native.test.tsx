// @vitest-environment jsdom
// T-1949 (TST-UX-001): what the toggle hands a phone's Switch. react-native-web drops the iPhone's off-track colour, so the
// switch is replaced by a probe that records its props.
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mobileTheme } from '@zuz/tokens';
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
    expect(probe.props).toMatchObject({ ios_backgroundColor: th.color.border.strong, trackColor: { true: th.color.action.primary, false: th.color.border.strong }, thumbColor: th.color.bg.surface });
  });
});
