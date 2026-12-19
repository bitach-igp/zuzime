# App icon and splash

`icon.png` (1024x1024, opaque, no alpha), `adaptive-icon-foreground.png` (1024x1024, transparent, mark inside the Android safe zone) and `splash.png` (1600x1600) are the current logo cut, cleaned up by T-1701: a plain white background (no off-white fringe), flat colour with clean edges on the letters, and a rebuilt US flag disc (13 stripes, a canton of small five-point stars, a thin navy ring). `tools/brand/make-app-icons.py` documents and reproduces that cleanup from the original cut; it needs Pillow and numpy only.

The artwork awaits the owner's confirmation (PRV-204): a store submission needs it confirmed. When the logo is final, replace the three files by overwriting them at the same sizes; `src/config.test.ts` checks the sizes, that the icon has no alpha channel, that the icon and the splash have a pure white background, and that the adaptive foreground is transparent at the corners with the mark inside the safe zone.
