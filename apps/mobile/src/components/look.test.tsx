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

/** A file that may write these values, and no other, against one rule; and why. A value that is no longer there fails too. */
const EXCEPTIONS: readonly { file: string; rule: Rule; values: readonly string[]; reason: string }[] = [
  { file: 'src/components/ProviderButton.tsx', rule: 'colour', values: ['#FFFFFF', '#000000', '#1F1F1F', '#747775'], reason: "Apple's and Google's sign-in button rules fix these colours in both modes" },
  { file: 'src/components/QrCode.tsx', rule: 'colour', values: ['#000000', '#FFFFFF'], reason: 'a camera reads a code best black on white, in dark mode too' },
];

const COLOUR = /#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})\b|\b(?:rgba?|hsla?)\(/i;
// The tick, the old tab glyphs and the row chevrons; "?" was the Help tab's, and is banned only when it stands alone.
const CHARACTERS = /[✓✔⌂▭◇↗›‹]/;

// CSS colour names, looked for inside the properties that take a colour among other words.
const NAMED = /\b(?:white|black|red|green|blue|yellow|orange|purple|pink|brown|gr[ae]y|silver|gold|navy|teal|cyan|magenta|lime|maroon|olive|aqua|fuchsia)\b/i;
const SHORTHAND = /^(?:background(?:Image)?|border(?:Top|Right|Bottom|Left|Start|End)?|boxShadow|textShadow|outline)$/;
const ARITHMETIC = [ts.SyntaxKind.PlusToken, ts.SyntaxKind.MinusToken, ts.SyntaxKind.AsteriskToken, ts.SyntaxKind.SlashToken];

/** The initializer of the `const` this name means where it is used; nothing for a parameter, a `let`, a destructured or an imported name. */
function constInitializer(name: ts.Identifier): ts.Expression | undefined {
  const is = (binding: ts.BindingName): boolean => (ts.isIdentifier(binding) ? binding.text === name.text : binding.elements.some((e) => ts.isBindingElement(e) && is(e.name)));
  for (let at: ts.Node | undefined = name.parent; at; at = at.parent) {
    if (ts.isFunctionLike(at) && at.parameters.some((p) => is(p.name))) return undefined;
    if (!ts.isBlock(at) && !ts.isSourceFile(at)) continue;
    for (const statement of at.statements) {
      if (!ts.isVariableStatement(statement)) continue;
      const found = statement.declarationList.declarations.find((d) => is(d.name));
      if (found) return statement.declarationList.flags & ts.NodeFlags.Const && ts.isIdentifier(found.name) ? found.initializer : undefined;
    }
  }
  return undefined;
}

/** A number or a string fixed in the file: written there, worked out from written numbers, or a `const` of one. */
function fixed(v: ts.Expression): boolean {
  if (ts.isStringLiteralLike(v) || ts.isNumericLiteral(v)) return true;
  if (ts.isPrefixUnaryExpression(v)) return fixed(v.operand);
  if (ts.isParenthesizedExpression(v) || ts.isAsExpression(v)) return fixed(v.expression);
  if (ts.isBinaryExpression(v) && ARITHMETIC.includes(v.operatorToken.kind)) return fixed(v.left) && fixed(v.right);
  if (ts.isIdentifier(v)) {
    const init = constInitializer(v);
    return init !== undefined && fixed(init);
  }
  return false;
}

/** The values a style can end up with: the expression itself, or each side of a choice between two. */
function outcomes(node: ts.Expression): ts.Expression[] {
  if (ts.isConditionalExpression(node)) return [...outcomes(node.whenTrue), ...outcomes(node.whenFalse)];
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)) return outcomes(node.expression);
  if (ts.isBinaryExpression(node) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.AmpersandAmpersandToken].includes(node.operatorToken.kind)) return [...outcomes(node.left), ...outcomes(node.right)];
  return [node];
}

/** What a file writes by hand that the rules say it must not. `value` is the text of a written string. */
function broken(file: string, text: string): { rule: Rule; at: string; value?: string }[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found: { rule: Rule; at: string; value?: string }[] = [];
  const add = (rule: Rule, node: ts.Node, value?: string) =>
    found.push({ rule, at: `${node.getText(source).slice(0, 60)} (line ${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1})`, ...(value === undefined ? {} : { value }) });
  const isOnward = (v: ts.Expression | undefined) => v !== undefined && ts.isCallExpression(v) && v.expression.getText(source) === 'onward';
  const visit = (node: ts.Node) => {
    if (ts.isPropertyAssignment(node) || ts.isJsxAttribute(node) || ts.isShorthandPropertyAssignment(node)) {
      const name = node.name.getText(source).replace(/['"]/g, '');
      if (name === 'textTransform') add('textTransform', node);
      const init = ts.isShorthandPropertyAssignment(node) ? node.name : node.initializer;
      const value = init && ts.isJsxExpression(init) ? init.expression : init;
      for (const v of value ? outcomes(value as ts.Expression) : []) {
        if (name === 'fontSize' && fixed(v)) add('fontSize', node);
        if (/^border\w*Radius$/.test(name) && fixed(v)) add('borderRadius', node);
        // A colour by name ("white"); hex and rgb() are caught wherever they are written.
        if (/color$/i.test(name) && ts.isStringLiteralLike(v) && v.text !== 'transparent' && !COLOUR.test(v.text)) add('colour', node, v.text);
        if (SHORTHAND.test(name)) {
          const words = ts.isStringLiteralLike(v) ? [v.text] : ts.isTemplateExpression(v) ? [v.head.text, ...v.templateSpans.map((x) => x.literal.text)] : [];
          if (words.some((w) => NAMED.test(w))) add('colour', node);
        }
      }
    }
    if (ts.isStringLiteralLike(node) || ts.isJsxText(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      if (COLOUR.test(node.text)) add('colour', node, node.text);
      if (CHARACTERS.test(node.text)) add('character', node);
      // A "?" at the end of a template is an address's, not an icon.
      if ((ts.isStringLiteral(node) || ts.isJsxText(node)) && node.text.trim() === '?') add('character', node);
    }
    // The same chevron taken from the copy helper: read from the call, from what holds its answer, or unpacked.
    if (ts.isPropertyAccessExpression(node) && node.name.text === 'chevron') {
      const from = ts.isIdentifier(node.expression) ? constInitializer(node.expression) : node.expression;
      if (isOnward(from)) add('character', node);
    }
    if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name) && isOnward(node.initializer) && node.name.elements.some((e) => (e.propertyName ?? e.name).getText(source) === 'chevron')) add('character', node);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

const read = (file: string) => readFileSync(path.join(MOBILE, file), 'utf8');
const excepted = (file: string, b: { rule: Rule; value?: string }) => EXCEPTIONS.some((e) => e.file === file && e.rule === b.rule && b.value !== undefined && e.values.includes(b.value));

describe('TST-UX-001 the redesign holds in every screen and component (T-1956)', () => {
  it('looks at the screens and the components', () => {
    expect(sources).toContain('app/(tabs)/home.tsx');
    expect(sources).toContain('app/pay/confirm.tsx');
    expect(sources).toContain('src/components/Button.tsx');
  });

  // One test per file: parsing the whole tree in one outgrows the default time limit as screens are added.
  it.each(sources)('%s takes colours, text sizes and corners from the theme, with no capitals and no character for an icon', (file) => {
    const problems = broken(file, read(file)).filter((b) => !excepted(file, b)).map((b) => `${file}: ${b.rule}: ${b.at}`);
    expect(problems).toEqual([]);
  });

  it('keeps no exception that is not needed, and gives each one a reason', () => {
    for (const e of EXCEPTIONS) {
      const written = broken(e.file, read(e.file)).filter((b) => b.rule === e.rule).map((b) => b.value);
      expect(written, e.file).toEqual(expect.arrayContaining([...e.values]));
      expect(e.reason.length, e.file).toBeGreaterThan(20);
    }
  });

  it('allows an excepted file its listed values only', () => {
    expect(excepted('src/components/QrCode.tsx', { rule: 'colour', value: '#000000' })).toBe(true);
    expect(excepted('src/components/QrCode.tsx', { rule: 'colour', value: '#FF0000' })).toBe(false);
    expect(excepted('src/components/QrCode.tsx', { rule: 'fontSize' })).toBe(false);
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
    ['character', 'const { chevron } = onward(locale);'],
    ['character', 'const { chevron: c } = onward(locale);'],
    ['character', 'const way = onward(locale); const c = way.chevron;'],
    ['fontSize', 'const s = { fontSize: 7 * 2 };'],
    ['fontSize', 'const SIZE = 14; const s = { fontSize: SIZE };'],
    ['fontSize', 'const fontSize = 14; const s = { fontSize };'],
    ['borderRadius', 'const R = 4 + 4; function f() { return { borderRadius: R }; }'],
    ['colour', "const s = { background: 'white' };"],
    ['colour', "const s = { border: '1px solid black' };"],
    ['colour', 'const s = { boxShadow: `0 0 ${blur}px gray` };'],
  ])('sees a %s written by hand: %s', (rule, code) => {
    expect(broken('x.tsx', code).map((b) => b.rule)).toContain(rule);
  });

  it('lets the theme and a computed size through', () => {
    const code = "const s = { color: th.color.text.primary, borderColor: 'transparent', borderRadius: th.radius.md, fontSize: size * 2, title: 'Why?' };";
    expect(broken('x.tsx', code)).toEqual([]);
    // Names that are not fixed in the file: a worked-out size, a parameter over a const of its name, a destructured theme value, the arrow.
    for (const computed of [
      'const size = fit(text); const s = { fontSize: size };',
      'const size = 4; function f(size: number) { return { fontSize: size }; }',
      'const { fontSize } = th.typography.caption; const s = { fontSize };',
      'const { arrow } = onward(locale);',
      "const s = { background: 'transparent', boxShadow: th.glow.hero };",
    ])
      expect(broken('x.tsx', computed), computed).toEqual([]);
  });
});
