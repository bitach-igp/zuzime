// The redesign's rules for the screens to come (T-1956, REQ-UX-001): a colour, a text size and a corner come from the
// theme, no label is put in capitals, and no character stands where an icon does. Read from the source of every screen
// and component, so a new file is held to them without being listed here.
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const MOBILE = fileURLToPath(new URL('../..', import.meta.url));
const sources = ['app', 'src/components'].flatMap((dir) =>
  readdirSync(path.join(MOBILE, dir), { recursive: true, encoding: 'utf8' })
    .map((file) => `${dir}/${file.split(path.sep).join('/')}`)
    .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file) && !file.endsWith('.generated.ts')),
);

type Rule = 'colour' | 'fontSize' | 'borderRadius' | 'textTransform' | 'character';

/** A file that may break one rule, and why. An entry that no longer breaks its rule fails too. */
const EXCEPTIONS: readonly { file: string; rule: Rule; reason: string }[] = [
  { file: 'src/components/ProviderButton.tsx', rule: 'colour', reason: "Apple's and Google's sign-in button rules fix these colours in both modes" },
  { file: 'src/components/QrCode.tsx', rule: 'colour', reason: 'a camera reads a code best black on white, in dark mode too' },
];

const COLOUR = /#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})\b|\b(?:rgba?|hsla?)\(/i;
// The tick, the old tab glyphs and the row chevrons; "?" was the Help tab's, and is banned only when it stands alone.
const CHARACTERS = /[✓✔⌂▭◇↗›‹]/;

/** The values a style can end up with: the expression itself, or each side of a choice between two. */
function outcomes(node: ts.Expression): ts.Expression[] {
  if (ts.isConditionalExpression(node)) return [...outcomes(node.whenTrue), ...outcomes(node.whenFalse)];
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)) return outcomes(node.expression);
  if (ts.isBinaryExpression(node) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.AmpersandAmpersandToken].includes(node.operatorToken.kind)) return [...outcomes(node.left), ...outcomes(node.right)];
  return [node];
}

/** What a file writes by hand that the rules say it must not, as "rule: text (line)". */
function broken(file: string, text: string): { rule: Rule; at: string }[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found: { rule: Rule; at: string }[] = [];
  const add = (rule: Rule, node: ts.Node) => found.push({ rule, at: `${node.getText(source).slice(0, 60)} (line ${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1})` });
  const literal = (v: ts.Expression) => ts.isStringLiteralLike(v) || ts.isNumericLiteral(v) || (ts.isPrefixUnaryExpression(v) && ts.isNumericLiteral(v.operand));
  const visit = (node: ts.Node) => {
    if (ts.isPropertyAssignment(node) || ts.isJsxAttribute(node) || ts.isShorthandPropertyAssignment(node)) {
      const name = node.name.getText(source).replace(/['"]/g, '');
      if (name === 'textTransform') add('textTransform', node);
      const init = ts.isShorthandPropertyAssignment(node) ? undefined : node.initializer;
      const value = init && ts.isJsxExpression(init) ? init.expression : init;
      for (const v of value ? outcomes(value) : []) {
        if (!literal(v)) continue;
        if (name === 'fontSize') add('fontSize', node);
        if (/^border\w*Radius$/.test(name)) add('borderRadius', node);
        // A colour by name ("white"); hex and rgb() are caught wherever they are written.
        if (/color$/i.test(name) && ts.isStringLiteralLike(v) && v.text !== 'transparent' && !COLOUR.test(v.text)) add('colour', node);
      }
    }
    if (ts.isStringLiteralLike(node) || ts.isJsxText(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      if (COLOUR.test(node.text)) add('colour', node);
      if (CHARACTERS.test(node.text)) add('character', node);
      // A "?" at the end of a template is an address's, not an icon.
      if ((ts.isStringLiteral(node) || ts.isJsxText(node)) && node.text.trim() === '?') add('character', node);
    }
    // The same chevron taken from the copy helper.
    if (ts.isPropertyAccessExpression(node) && node.name.text === 'chevron' && ts.isCallExpression(node.expression) && node.expression.expression.getText(source) === 'onward') add('character', node);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

const read = (file: string) => readFileSync(path.join(MOBILE, file), 'utf8');
const excepted = (file: string, rule: Rule) => EXCEPTIONS.some((e) => e.file === file && e.rule === rule);

describe('TST-UX-001 the redesign holds in every screen and component (T-1956)', () => {
  it('looks at the screens and the components', () => {
    expect(sources).toContain('app/(tabs)/home.tsx');
    expect(sources).toContain('app/pay/confirm.tsx');
    expect(sources).toContain('src/components/Button.tsx');
  });

  it('takes colours, text sizes and corners from the theme, with no capitals and no character for an icon', () => {
    const problems = sources.flatMap((file) => broken(file, read(file)).filter((b) => !excepted(file, b.rule)).map((b) => `${file}: ${b.rule}: ${b.at}`));
    expect(problems).toEqual([]);
  });

  it('keeps no exception that is not needed, and gives each one a reason', () => {
    for (const e of EXCEPTIONS) {
      expect(broken(e.file, read(e.file)).map((b) => b.rule), e.file).toContain(e.rule);
      expect(e.reason.length, e.file).toBeGreaterThan(20);
    }
  });

  it.each<[Rule, string]>([
    ['colour', "const s = { backgroundColor: '#0057F7' };"],
    ['colour', "const s = { boxShadow: '0 1px 2px rgba(0, 0, 0, 0.2)' };"],
    ['colour', "const s = { color: on ? 'white' : th.color.text.primary };"],
    ['colour', '<Icon tintColor="red" />;'],
    ['fontSize', 'const s = { fontSize: 14 };'],
    ['fontSize', 'const s = { fontSize: big ? 40 : size };'],
    ['borderRadius', 'const s = { borderRadius: 12 };'],
    ['borderRadius', 'const s = { borderTopStartRadius: th.radius.md ?? 8 };'],
    ['textTransform', "const s = { textTransform: 'uppercase' };"],
    ['character', '<Txt>✓</Txt>;'],
    ['character', "const row = { trailing: '›' };"],
    ['character', "const tab = { glyph: '⌂' };"],
    ['character', "const tab = { glyph: '?' };"],
    ['character', 'const c = onward(locale).chevron;'],
  ])('sees a %s written by hand: %s', (rule, code) => {
    expect(broken('x.tsx', code).map((b) => b.rule)).toContain(rule);
  });

  it('lets the theme and a computed size through', () => {
    const code = "const s = { color: th.color.text.primary, borderColor: 'transparent', borderRadius: th.radius.md, fontSize: size * 2, title: 'Why?' };";
    expect(broken('x.tsx', code)).toEqual([]);
  });
});
