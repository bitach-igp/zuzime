// @vitest-environment jsdom
// T-2042 (TST-UX-001, REQ-UX-001): the two families the theme names are in the app, one file per weight it uses.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { mobileTheme } from '@zuz/tokens';
import { describe, expect, it } from 'vitest';
import { fontStack } from './font-stack.ts';
import { installFonts } from './fonts.ts';

const app = path.resolve(import.meta.dirname, '..');
const WEIGHTS = [400, 500, 600, 700];
const FAMILIES = [mobileTheme.light.font.family.latin, mobileTheme.light.font.family.hebrew];
/** The files as they came from `@expo-google-fonts/inter` 0.4.3 and `@expo-google-fonts/rubik` 0.4.2. */
const SHA256: Record<string, string> = {
  'Inter_400Regular.ttf': 'a414b48aa577ef2c62ebb135341ddeef33ee26a4f5dc9f787f93c1aab08ebb50',
  'Inter_500Medium.ttf': 'f1738576525e86db1d5cf63a6c1b56e0a7e2a2898b499ac93db95f2e7a9f9cd5',
  'Inter_600SemiBold.ttf': 'f30e9d2574c3bec5144347ff965f9841c8f06857f0b7383000f8c9489a161841',
  'Inter_700Bold.ttf': 'fbe825cbfc749317f57a1433d3905aa9d3f388732fd29b8e8a36f34845e3bc3e',
  'Rubik_400Regular.ttf': '6b94e23adedab4522e1b65d21158e83c75f377fc99f916c58f8ec40ecc7dd035',
  'Rubik_500Medium.ttf': 'f8a3689e56c32d880491b0e11c0a1c16ab51f6bd010cfbf7ffe6da52ae6737bd',
  'Rubik_600SemiBold.ttf': '3645e8b65efcdd3bccde6afeb1e482fbdc34c1a810ee2f19fb9e6e8837744938',
  'Rubik_700Bold.ttf': '2fb105e3a66c3540e2308321e7c5bd786ce98a232930cd31c62e20d47747ad20',
};

/** The family name (the typographic one where there is one, as iOS takes it) and the weight a TrueType file says it has. */
function faceOf(file: string): { family: string; weight: number } {
  const b = readFileSync(file);
  const table = (tag: string) => {
    for (let i = 0; i < b.readUInt16BE(4); i++) {
      const at = 12 + i * 16;
      if (b.toString('latin1', at, at + 4) === tag) return b.readUInt32BE(at + 8);
    }
    throw new Error(`${file} has no ${tag} table`);
  };
  const name = table('name');
  const names = new Map<number, string>();
  for (let i = 0; i < b.readUInt16BE(name + 2); i++) {
    const at = name + 6 + i * 12;
    if (b.readUInt16BE(at) !== 3) continue; // the Windows records, UTF-16BE
    const start = name + b.readUInt16BE(name + 4) + b.readUInt16BE(at + 10);
    names.set(b.readUInt16BE(at + 6), Buffer.from(b.subarray(start, start + b.readUInt16BE(at + 8))).swap16().toString('utf16le'));
  }
  return { family: names.get(16) ?? names.get(1) ?? '', weight: b.readUInt16BE(table('OS/2') + 4) };
}

interface Definition { path: string; weight: number }
interface FontPlugin { ios: { fonts: string[] }; android: { fonts: { fontFamily: string; fontDefinitions: Definition[] }[] } }
const plugin = (): FontPlugin => {
  const { expo } = JSON.parse(readFileSync(path.join(app, 'app.json'), 'utf8')) as { expo: { plugins: unknown[] } };
  const entry = expo.plugins.find((p): p is [string, FontPlugin] => Array.isArray(p) && p[0] === 'expo-font');
  if (!entry) throw new Error('app.json has no expo-font plugin');
  return entry[1];
};

/** Every value under a `fontWeight` key, and every weight token. */
function weightsIn(node: unknown, out = new Set<number>()): Set<number> {
  if (node && typeof node === 'object')
    for (const [k, v] of Object.entries(node)) {
      if (k === 'fontWeight') out.add(Number(v));
      else weightsIn(v, out);
    }
  return out;
}
const sources = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => {
    const p = path.join(dir, n);
    return statSync(p).isDirectory() ? sources(p) : /\.tsx?$/.test(n) && !/\.test\./.test(n) ? [p] : [];
  });

describe('TST-UX-001 the bundled fonts', () => {
  it('has a file for every weight the theme or a screen asks for', () => {
    const used = new Set([...weightsIn(mobileTheme), ...Object.values(mobileTheme.light.font.weight).map(Number)]);
    for (const file of [...sources(path.join(app, 'src')), ...sources(path.join(app, 'app'))])
      for (const m of readFileSync(file, 'utf8').matchAll(/fontWeight: '(\w+)'/g)) used.add(Number(m[1]));
    expect(used.size).toBeGreaterThan(1);
    for (const weight of used) expect(WEIGHTS, `weight ${weight}`).toContain(weight);
  });

  it('gives Android one family per name the theme uses, with a face for each weight', () => {
    const families = plugin().android.fonts;
    expect(families.map((f) => f.fontFamily)).toEqual(FAMILIES);
    for (const { fontFamily, fontDefinitions } of families) {
      expect(fontDefinitions.map((d) => d.weight)).toEqual(WEIGHTS);
      for (const d of fontDefinitions) expect(faceOf(path.join(app, d.path))).toEqual({ family: fontFamily, weight: d.weight });
    }
  });

  it('gives iOS the same eight files, each naming its family as the theme does', () => {
    const android = plugin().android.fonts.flatMap((f) => f.fontDefinitions.map((d) => d.path));
    expect(plugin().ios.fonts).toEqual(android);
    expect(android.map((p) => path.basename(p))).toEqual(Object.keys(SHA256));
  });

  it('keeps the files as they were published, each family with its licence, and nothing else', () => {
    expect(readdirSync(path.join(app, 'fonts')).sort()).toEqual([...Object.keys(SHA256), ...FAMILIES.map((f) => `OFL-${f}.txt`)].sort());
    for (const [file, sha] of Object.entries(SHA256))
      expect(createHash('sha256').update(readFileSync(path.join(app, 'fonts', file))).digest('hex'), file).toBe(sha);
    for (const family of FAMILIES) {
      const licence = path.join(app, 'fonts', `OFL-${family}.txt`);
      expect(existsSync(licence)).toBe(true);
      expect(readFileSync(licence, 'utf8')).toContain('SIL OPEN FONT LICENSE Version 1.1');
    }
  });

  it('declares the eight faces to a browser from the app itself, once, never holding text back for long', () => {
    installFonts(document);
    installFonts(document);
    const styles = document.querySelectorAll('style#zuz-fonts');
    expect(styles).toHaveLength(1);
    const rules = (styles[0]!.textContent ?? '').split('@font-face').slice(1);
    expect(rules).toHaveLength(8);
    for (const family of FAMILIES)
      for (const weight of WEIGHTS) {
        const rule = rules.filter((r) => r.includes(`font-family:'${family}'`) && r.includes(`font-weight:${weight};`));
        expect(rule, `${family} ${weight}`).toHaveLength(1);
        expect(rule[0]).toMatch(new RegExp(`url\\("[^"]*${family}_${weight}[^"]*\\.ttf[^"]*"\\)`));
        expect(rule[0]).toContain('font-display:fallback');
        expect(rule[0]).not.toMatch(/url\("(https?:)?\/\//);
      }
  });

  it('falls back to the system font in a browser, and names the one family on a phone', () => {
    expect(fontStack('Inter', 'web')).toBe('Inter, Rubik, system-ui, sans-serif');
    expect(fontStack('Rubik', 'web')).toBe('Rubik, Inter, system-ui, sans-serif');
    for (const os of ['ios', 'android']) for (const family of FAMILIES) expect(fontStack(family, os)).toBe(family);
  });

  it('is installed by the root layout, and the phone builds carry no second copy', () => {
    expect(readFileSync(path.join(app, 'app/_layout.tsx'), 'utf8')).toMatch(/^import '\.\.\/src\/fonts';$/m);
    expect(readFileSync(path.join(app, 'src/fonts.native.ts'), 'utf8')).not.toMatch(/ttf/);
  });
});
