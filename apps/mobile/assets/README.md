# App icon and splash

`icon.png` (1024x1024, opaque, no alpha), `adaptive-icon-foreground.png` (1024x1024, transparent, mark inside the Android safe zone) and `splash.png` (1600x1600) are the current logo cut. When the logo is final, replace them by overwriting the three files at the same sizes; `src/config.test.ts` checks the sizes and that the icon has no alpha channel. A store submission needs the artwork confirmed (PRV-204).
