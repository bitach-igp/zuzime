// T-1938, TST-UX-001 (REQ-UX-001): the member app's own token values. tokens.mobile.json is merged over
// tokens.json for one extra output, src/mobile-theme.generated.ts; the four web outputs do not move.
// A failing contrast row changes the VALUE in tokens.mobile.json, never the assertion.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildTokens, parseHex, tint, toHex, type BuildResult } from '../sd.config.mjs';
import { contrastRatio, WCAG_AA_NON_TEXT, WCAG_AA_TEXT } from './contrast.ts';
import { mobileDark, mobileLight, mobileTheme, type MobileTheme } from './mobile-theme.generated.ts';
import * as entry from './index.ts';
import { light as webLight } from './theme.generated.ts';

const modes: ReadonlyArray<readonly [string, MobileTheme]> = [
  ['light', mobileLight],
  ['dark', mobileDark],
];

const at = (t: MobileTheme, p: string): string => {
  const v = p.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], t.color);
  if (typeof v !== 'string') throw new Error(`no colour token color.${p}`);
  return v;
};

type Pair = readonly [fg: string, bg: string];
const on = (fg: string, ...bgs: string[]): Pair[] => bgs.map((bg) => [fg, bg] as const);

const TINTS = ['blue', 'green', 'orange', 'pink'] as const;
const STATUSES = ['success', 'warning', 'danger'] as const;

const textPairs: readonly Pair[] = [
  ...on('text.primary', 'bg.canvas', 'bg.surface', 'bg.sunken', 'bg.stone', 'action.primarySubtle'),
  // bg.sunken: a neutral badge and a pressed row. primarySubtle: a member's own message in a help case.
  ...on('text.secondary', 'bg.canvas', 'bg.surface', 'bg.sunken', 'action.primarySubtle'),
  // text.secondary as a fill: the dimmed card art.
  ...on('text.onAction', 'action.primary', 'action.primaryHover', 'status.danger', 'text.secondary'),
  // A banner's body and its tertiary button on a status fill (the info banner is primarySubtle, above).
  ...STATUSES.flatMap((s) => on('text.primary', `status.${s}Subtle`)),
  ...STATUSES.flatMap((s) => on('action.primary', `status.${s}Subtle`)),
  ...on('action.primary', 'bg.canvas', 'bg.surface', 'action.primarySubtle'),
  ...on('action.onSubtle', 'action.primarySubtle'),
  ...TINTS.flatMap((c) => on(`tint.${c}.ink`, `tint.${c}.fill`)),
  ...on('segment.text', 'segment.track'),
  ...on('text.primary', 'segment.thumb'),
  ...on('avatar.ink', 'avatar.fill'),
  ...STATUSES.flatMap((s) => on(`status.${s}`, 'bg.canvas', 'bg.surface', `status.${s}Subtle`)),
  ...on('money.in', 'bg.canvas', 'bg.surface'),
  ...on('money.out', 'bg.canvas', 'bg.surface'),
  ...['blue', 'orange', 'magenta'].flatMap((c) => on(`facet.${c}`, 'bg.canvas', 'bg.surface')),
];

const nonTextPairs: readonly Pair[] = [
  ...on('border.strong', 'bg.canvas', 'bg.surface'),
  // The knob of a switch that is off, on its track (T-2053).
  ...on('switch.thumbOff', 'border.strong'),
  ...on('border.focus', 'bg.canvas', 'bg.surface'),
  ...on('icon.muted', 'bg.surface'),
  ...on('text.disabled', 'bg.surface'),
  ...on('accent.blue', 'bg.canvas', 'bg.surface'),
  ...on('accent.cyan', 'bg.canvas', 'bg.surface'),
  ...on('facet.yellow', 'bg.canvas', 'bg.surface'),
];
const darkOnlyNonText: readonly Pair[] = on('accent.sky', 'bg.canvas', 'bg.surface');

/** Checked by the gradient tests below, not as flat pairs. */
const HERO = ['hero.start', 'hero.mid', 'hero.end', 'hero.text', 'hero.label', 'hero.accent', 'hero.panel'];

const EXEMPT: Readonly<Record<string, string>> = {
  'border.default': 'decorative hairline; border.strong carries the 3:1 claim',
};

const colourLeaves = (o: unknown, p = ''): string[] =>
  typeof o === 'string' ? [p] : Object.entries(o as Record<string, unknown>).flatMap(([k, v]) => colourLeaves(v, p ? `${p}.${k}` : k));

/** `#RRGGBBAA` laid over an opaque colour. */
const over = (hex: string, under: string): string => tint(hex.slice(0, 7), under, parseHex(hex).a);

describe('TST-UX-001 the app palette holds AA in both modes', () => {
  for (const [mode, theme] of modes) {
    it(`${mode}: every text pair is >= 4.5:1`, () => {
      const bad = textPairs.filter(([fg, bg]) => contrastRatio(at(theme, fg), at(theme, bg)) < WCAG_AA_TEXT);
      expect(bad).toEqual([]);
    });

    it(`${mode}: every non-text pair is >= 3:1`, () => {
      const pairs = mode === 'dark' ? [...nonTextPairs, ...darkOnlyNonText] : nonTextPairs;
      const bad = pairs.filter(([fg, bg]) => contrastRatio(at(theme, fg), at(theme, bg)) < WCAG_AA_NON_TEXT);
      expect(bad).toEqual([]);
    });

    it(`${mode}: text over the scrim keeps 4.5:1`, () => {
      const fg = mode === 'light' ? theme.color.text.onAction : theme.color.text.primary;
      for (const bg of [theme.color.bg.canvas, theme.color.bg.surface]) {
        expect(contrastRatio(fg, over(theme.color.overlay.scrim, bg))).toBeGreaterThanOrEqual(WCAG_AA_TEXT);
      }
    });
  }

  it('every colour is in a pair, in the gradient tests or exempt', () => {
    const covered = new Set([...textPairs, ...nonTextPairs, ...darkOnlyNonText].flat().concat(HERO, 'overlay.scrim'));
    for (const [, theme] of modes) {
      expect(colourLeaves(theme.color).filter((p) => !covered.has(p) && !(p in EXEMPT))).toEqual([]);
    }
    for (const p of Object.keys(EXEMPT)) expect(covered.has(p), p).toBe(false);
  });
});

// The balance card: a gradient with stops at 0, 55% and 100% and two facets drawn over it (T-1944).
const MID_AT = 0.55;
const WHITE_FACET = 0.07;
const CYAN_FACET = 0.16;
const STEPS = 1000;

const gradient = (t: MobileTheme, x: number): string => {
  const { start, mid, end } = t.color.hero;
  return x <= MID_AT ? tint(mid, start, x / MID_AT) : tint(end, mid, (x - MID_AT) / (1 - MID_AT));
};
const points = (upTo: number): number[] => Array.from({ length: Math.round(upTo * STEPS) + 1 }, (_, i) => i / STEPS);
const luminanceOrder = (a: string, b: string): number => contrastRatio(b, '#000000') - contrastRatio(a, '#000000');

describe('TST-UX-001 the balance card gradient', () => {
  for (const [mode, theme] of modes) {
    const { hero } = theme.color;
    const white = toHex(parseHex('#FFFFFF'));

    it(`${mode}: hero.label is 4.5:1 up to 70% of the gradient, under the white facet too`, () => {
      const worst = Math.min(
        ...points(0.7).flatMap((x) => {
          const base = gradient(theme, x);
          return [base, tint(white, base, WHITE_FACET)].map((bg) => contrastRatio(hero.label, bg));
        }),
      );
      expect(worst).toBeGreaterThanOrEqual(WCAG_AA_TEXT);
    });

    it(`${mode}: hero.text is 3:1 at every point, both facets included`, () => {
      const worst = Math.min(
        ...points(1).flatMap((x) => {
          const base = gradient(theme, x);
          return [base, tint(white, base, WHITE_FACET), tint(mobileDark.color.action.primary, base, CYAN_FACET)].map((bg) => contrastRatio(hero.text, bg));
        }),
      );
      expect(worst).toBeGreaterThanOrEqual(WCAG_AA_NON_TEXT);
    });

    it(`${mode}: on hero.panel, text, label and accent are 4.5:1 at the brightest point`, () => {
      const end = gradient(theme, 1);
      const [brightest] = [end, tint(white, end, WHITE_FACET), tint(mobileDark.color.action.primary, end, CYAN_FACET)].sort(luminanceOrder);
      const panel = over(hero.panel, brightest!);
      for (const fg of [hero.text, hero.label, hero.accent]) expect(contrastRatio(fg, panel), fg).toBeGreaterThanOrEqual(WCAG_AA_TEXT);
    });
  }
});

describe('TST-UX-001 the app values', () => {
  // [path under color, light, dark]
  const colours: ReadonlyArray<readonly [string, string, string]> = [
    ['bg.canvas', '#F3F6FC', '#010235'], ['bg.surface', '#FFFFFF', '#0E1655'],
    ['text.primary', '#0A1236', '#EEF1F7'], ['text.secondary', '#56627A', '#A9B4D0'], ['text.disabled', '#8A94A6', '#6B7894'],
    ['action.primary', '#0558F5', '#04F7E8'], ['action.primaryHover', '#0344C4', '#7FFBF3'],
    ['action.primarySubtle', '#DCE8FF', '#16246F'], ['action.onSubtle', '#0344C4', '#04F7E8'],
    ['status.success', '#146B3C', '#6BE0A0'], ['status.danger', '#B3261E', '#FF8A80'],
    ['border.default', '#E3E9F3', '#1F2A6B'], ['border.strong', '#858FA2', '#6B7894'], ['border.focus', '#0558F5', '#04F7E8'],
    ['icon.muted', '#7C88A0', '#6B7894'],
    ['tint.blue.fill', '#DCE8FF', '#16246F'], ['tint.blue.ink', '#0344C4', '#8FB8FF'],
    ['tint.green.fill', '#DDF5E7', '#0F3A45'], ['tint.green.ink', '#146B3C', '#6BE0A0'],
    ['tint.orange.fill', '#FFEBD6', '#3A2440'], ['tint.orange.ink', '#9A4E00', '#FFA24A'],
    ['tint.pink.fill', '#FFE0F3', '#3B1C5C'], ['tint.pink.ink', '#A3006C', '#FF8AD6'],
    ['segment.track', '#E1E8F5', '#0E1655'], ['segment.thumb', '#FFFFFF', '#24358F'], ['segment.text', '#4A566E', '#A9B4D0'],
    ['avatar.fill', '#010235', '#16246F'], ['avatar.ink', '#04F7E8', '#04F7E8'],
    ['hero.start', '#010235', '#111C7A'], ['hero.mid', '#14208A', '#1B2FB0'], ['hero.end', '#0558F5', '#0558F5'],
    ['hero.text', '#FFFFFF', '#FFFFFF'], ['hero.label', '#C9D6FF', '#C9D6FF'], ['hero.accent', '#04F7E8', '#04F7E8'],
    ['hero.panel', '#0102358C', '#0102358C'],
  ];

  it('holds the card colours, the light action #0558F5 and the dark action #04F7E8 among them', () => {
    for (const [p, l, d] of colours) expect([p, at(mobileLight, p), at(mobileDark, p)]).toEqual([p, l, d]);
    expect(contrastRatio(mobileLight.color.action.primary, '#FFFFFF')).toBeGreaterThanOrEqual(WCAG_AA_TEXT);
    expect(webLight.color.action.primary).toBe('#293B8F');
  });

  it('holds the radii, layout and sizes', () => {
    expect(mobileLight.radius).toMatchObject({ md: 18, lg: 24, xl: 28, button: 20, segment: 16, segmentThumb: 12, tile: 14, tileSm: 12 });
    expect(mobileLight.layout.gutter.mobile).toBe(20);
    expect(mobileLight.layout.sectionGap).toBe(20);
    expect(mobileLight.space).toEqual(webLight.space);
    expect(mobileLight.size).toEqual({ touch: 44, field: 56, button: 58, action: 58, row: 56, rowTwoLine: 62, tile: 40, tileSm: 36, avatar: 44, avatarLg: 60 });
  });

  it('holds the type scale', () => {
    const scale: ReadonlyArray<readonly [keyof MobileTheme['typography'], number, number, string, number?]> = [
      ['title1', 26, 32, '700', -0.52], ['title2', 20, 26, '700', -0.2], ['section', 18, 24, '700', -0.18],
      ['button', 17, 24, '700'], ['body', 16, 22, '400'], ['rowTitle', 15, 20, '600'], ['label', 14, 20, '600'],
      ['caption', 13, 18, '500'], ['micro', 12, 16, '600'], ['moneyHero', 44, 52, '700', -1.32], ['moneyEntry', 68, 76, '700', -2.72],
    ];
    for (const [name, fontSize, lineHeight, fontWeight, tracking] of scale) {
      const t = mobileLight.typography[name] as Record<string, unknown>;
      expect([name, t.fontSize, t.lineHeight, t.fontWeight, t.letterSpacing]).toEqual([name, fontSize, lineHeight, fontWeight, tracking]);
    }
    for (const name of ['moneyHero', 'moneyEntry'] as const) expect(mobileLight.typography[name].fontVariant).toEqual(['tabular-nums']);
  });

  it('micro has no capitals and no tracking in the app, and keeps both in the shared theme', () => {
    expect(mobileLight.typography.micro).not.toHaveProperty('textTransform');
    expect(mobileLight.typography.micro).not.toHaveProperty('letterSpacing');
    expect(webLight.typography.micro).toMatchObject({ textTransform: 'uppercase', letterSpacing: 0.44 });
  });

  it('holds the glows', () => {
    expect(mobileLight.glow).toEqual({
      action: '0 2px 8px rgba(10, 18, 54, 0.08)',
      button: '0 12px 24px -12px rgba(5, 88, 245, 0.7)',
      hero: '0 18px 36px -16px rgba(5, 60, 200, 0.55)',
    });
  });

  it('is exported by the package entry, with one shape for both modes', () => {
    expect(entry.mobileTheme).toBe(mobileTheme);
    expect(mobileTheme).toEqual({ light: mobileLight, dark: mobileDark });
    expect(colourLeaves(mobileDark.color)).toEqual(colourLeaves(mobileLight.color));
  });
});

describe('TST-UX-001 only the app output changes', () => {
  let tmp: string;
  let without: BuildResult;
  let withApp: BuildResult;
  let loud: BuildResult;

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zuz-mobile-tokens-'));
    const file = path.join(tmp, 'override.json');
    // An override of a shared colour, size and type style: none may reach a web output.
    fs.writeFileSync(
      file,
      JSON.stringify({
        color: { action: { primary: { $value: '#123456' } } },
        space: { '4': { $value: { value: 99, unit: 'px' } } },
        typography: { micro: { $value: { fontFamily: 'X', fontSize: { value: 30, unit: 'px' }, lineHeight: { value: 31, unit: 'px' }, fontWeight: 400 } } },
      }),
    );
    without = await buildTokens({ outDir: path.join(tmp, 'a'), generatedFile: null, mobileTokensFile: null, silent: true });
    withApp = await buildTokens({ outDir: path.join(tmp, 'b'), generatedFile: null, silent: true });
    loud = await buildTokens({ outDir: path.join(tmp, 'c'), generatedFile: null, mobileTokensFile: file, silent: true });
  });

  afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const read = (f: string | URL) => fs.readFileSync(f, 'utf8');

  it('writes the same four files with and without the app tokens', () => {
    expect(without.mobileFile).toBeNull();
    for (const key of ['css', 'tailwind', 'native', 'json'] as const) {
      expect(read(withApp.files[key]), key).toBe(read(without.files[key]));
      expect(read(loud.files[key]), key).toBe(read(without.files[key]));
    }
    expect(read(loud.mobileFile!)).toContain('#123456');
    // And the web build never reads the app's file: its action is still navy, with no app-only group.
    expect(read(withApp.files.css)).toContain('--color-action-primary: #293B8F;');
    expect(read(withApp.files.css)).not.toContain('--glow-action');
  });

  it('the committed src/mobile-theme.generated.ts matches a fresh build (run `pnpm --filter @zuz/tokens build`)', () => {
    expect(read(new URL('./mobile-theme.generated.ts', import.meta.url))).toBe(read(withApp.mobileFile!));
  });
});
