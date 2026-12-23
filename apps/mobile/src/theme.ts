// Theme access for screens: the app's own light/dark from @zuz/tokens (tokens.mobile.json, T-1938), following the system unless Settings
// overrides it (Tab 2, "Dark mode follows the system setting, with a manual override").
import { createContext, useContext } from 'react';
import { useColorScheme } from 'react-native';
import { mobileTheme as tokens, type MobileTheme, type ThemeMode } from '@zuz/tokens';

export type Theme = MobileTheme;
export type { ThemeMode };

/** `undefined` follows the system. */
export const ThemeOverrideContext = createContext<ThemeMode | undefined>(undefined);
export const ThemeOverrideProvider = ThemeOverrideContext.Provider;

export function useThemeMode(): ThemeMode {
  const override = useContext(ThemeOverrideContext);
  const system = useColorScheme();
  return override ?? (system === 'dark' ? 'dark' : 'light');
}

export function useTheme(): Theme {
  return tokens[useThemeMode()];
}
