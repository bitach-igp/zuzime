// @zuz/tokens: the typed theme for React Native plus the WCAG helpers.
// Web surfaces consume dist/css/tokens.css and dist/tailwind/preset.js instead (see README.md).
export { light, dark, theme } from './theme.generated.ts';
export type { Theme, ThemeMode } from './theme.generated.ts';
// The member app's own values (T-1938, tokens.mobile.json). The web never reads these.
export { mobileLight, mobileDark, mobileTheme } from './mobile-theme.generated.ts';
export type { MobileTheme } from './mobile-theme.generated.ts';
export { contrastRatio, relativeLuminance, hexToRgb, meetsContrast, WCAG_AA_TEXT, WCAG_AA_LARGE_TEXT, WCAG_AA_NON_TEXT } from './contrast.ts';
