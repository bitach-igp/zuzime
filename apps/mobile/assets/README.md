# App icon and splash

`icon.png` (1024x1024, opaque, no alpha), `adaptive-icon-foreground.png` (1024x1024, transparent, mark inside the Android safe zone) and `splash.png` (1600x1600) are the current logo cut, cleaned up by T-1701: a plain white background (no off-white fringe), flat colour with clean edges on the letters, and a rebuilt US flag disc (13 stripes, a canton of small five-point stars, a thin navy ring). `tools/brand/make-app-icons.py` documents and reproduces that cleanup from the original cut; it needs Pillow and numpy only.

The artwork awaits the owner's confirmation (PRV-204): a store submission needs it confirmed. When the logo is final, replace the three files by overwriting them at the same sizes; `src/config.test.ts` checks the sizes, that the icon has no alpha channel, that the icon and the splash have a pure white background, and that the adaptive foreground is transparent at the corners with the mark inside the safe zone.

## Icons

`icons/` holds the app's icons as PNG files: Lucide shapes, white on transparent, 24 points at 1x, 2x and 3x, and the 3x again as `name.web.png` (a web build takes that one, since it gets a single file per image), which `src/components/Icon.tsx` tints. Do not edit them by hand. To add or change one, put its SVG file (`lucide-static` 1.95.0) in `tools/brand/lucide`, list it in `tools/brand/mobile-icons.json` (name, Lucide file, stroke), then run `node tools/brand/make-mobile-icons.mjs`. That needs the Chromium of `apps/demo`'s Playwright and also writes `src/components/icons.generated.ts`. The licence text is kept beside the shapes and beside the images. `tools/mobile-icons.test.mjs` checks that the list, the files and the map agree; a new name is also added there.
