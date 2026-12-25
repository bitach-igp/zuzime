// T-1860: every word a console page shows comes from the copy file. The scan reads every `.tsx` under `app`: text between tags,
// a string literal a tag renders, a `label`, `aria-label`, `title`, `heading`, `placeholder` or `alt`, and a `const` that holds words
// (a phrase, or one capitalised word; an identifier such as `weekly` is not words). A string that names a copy key is copy.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { COPY } from './i18n.ts';

const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../app');
const NAMED = new Set(['label', 'aria-label', 'title', 'heading', 'placeholder', 'alt']);
/** What a constant must hold to be read as words: two words, or one capitalised word. */
const WORDS = /[A-Za-z]{2}[,.:!?]? +[A-Za-z]|^\s*[A-Z][a-z]+[.!?…]?\s*$/;
/** Operators whose answer is a yes or no: neither side is rendered. */
const COMPARISONS = new Set([
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
  ts.SyntaxKind.LessThanToken,
  ts.SyntaxKind.LessThanEqualsToken,
  ts.SyntaxKind.GreaterThanToken,
  ts.SyntaxKind.GreaterThanEqualsToken,
]);
/** Names and formats a page may spell out, each with its reason. */
const ALLOWED: ReadonlyMap<string, string> = new Map<string, string>([]);

/** The string literals an expression can render; a call's arguments are not rendered as written. */
function literals(e: ts.Expression): string[] {
  if (ts.isStringLiteralLike(e)) return [e.text];
  if (ts.isTemplateExpression(e)) return [e.head.text, ...e.templateSpans.flatMap((s) => [...literals(s.expression), s.literal.text])];
  if (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e)) return literals(e.expression);
  if (ts.isConditionalExpression(e)) return [...literals(e.whenTrue), ...literals(e.whenFalse)];
  if (ts.isBinaryExpression(e)) {
    if (COMPARISONS.has(e.operatorToken.kind)) return [];
    // The left of `&&` is the condition.
    return e.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ? literals(e.right) : [...literals(e.left), ...literals(e.right)];
  }
  return [];
}

/** The string literals a constant holds, through its lists and objects; an object's keys are not held text. */
function held(e: ts.Expression): string[] {
  if (ts.isArrayLiteralExpression(e)) return e.elements.flatMap(held);
  if (ts.isObjectLiteralExpression(e)) return e.properties.flatMap((p) => (ts.isPropertyAssignment(p) ? held(p.initializer) : []));
  if (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e)) return held(e.expression);
  return literals(e);
}

function texts(source: string): string[] {
  const found: string[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isJsxText(n)) found.push(n.text);
    if (ts.isJsxExpression(n) && n.expression && (ts.isJsxElement(n.parent) || ts.isJsxFragment(n.parent))) found.push(...literals(n.expression));
    if (ts.isJsxAttribute(n) && NAMED.has(n.name.getText()) && n.initializer) {
      if (ts.isStringLiteral(n.initializer)) found.push(n.initializer.text);
      else if (ts.isJsxExpression(n.initializer) && n.initializer.expression) found.push(...literals(n.initializer.expression));
    }
    // The document title is a `title` property of the page's metadata, not an attribute.
    if (ts.isPropertyAssignment(n) && NAMED.has(n.name.getText().replace(/['"]/g, ''))) found.push(...literals(n.initializer));
    if (ts.isVariableDeclaration(n) && n.initializer && ts.getCombinedNodeFlags(n) & ts.NodeFlags.Const) found.push(...held(n.initializer).filter((s) => WORDS.test(s)));
    ts.forEachChild(n, visit);
  };
  visit(ts.createSourceFile('page.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX));
  // Once each: a constant's `title` is read by both rules.
  return [...new Set(found.map((s) => s.replace(/\s+/g, ' ').trim()))].filter((s) => /[A-Za-z][^A-Za-z]*[A-Za-z]/.test(s.replace(/&[a-z]+;/g, '')) && !Object.hasOwn(COPY.en, s));
}

const files = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : e.name.endsWith('.tsx') ? [path.join(dir, e.name)] : []));
const scanned = () => files(app).flatMap((f) => texts(fs.readFileSync(f, 'utf8')).map((text) => ({ file: path.relative(app, f), text })));
const offenders = (found: { file: string; text: string }[]) => found.filter((x) => !ALLOWED.has(x.text));
const stale = (allowed: ReadonlyMap<string, string>, found: { text: string }[]) => [...allowed.keys()].filter((k) => !found.some((x) => x.text === k));

describe('console pages hold no text of their own (T-1860)', () => {
  it('no page of the console holds text outside the copy file', () => {
    expect(files(app).length).toBeGreaterThan(20);
    expect(offenders(scanned())).toEqual([]);
  });

  it('a planted English label fails', () => {
    for (const planted of [
      '<dt>Your role</dt>',
      '<nav aria-label="Console" />',
      '<input placeholder="Search names" />',
      "<img alt={busy ? 'Loading now' : undefined} />",
      "<p>{'Sign out'}</p>",
      '<p>{a ?? `Hello ${name}`}</p>',
    ]) {
      expect(texts(`const x = ${planted};`), planted).not.toEqual([]);
    }
    expect(texts("export const metadata = { title: 'Institution console' };")).toEqual(['Institution console']);
    expect(texts("const x = <Step title=\"nav.home\" label={t('nav.home', locale)}> · {t('nav.home', locale)}</Step>;")).toEqual([]);
  });

  it('a heading passed as a prop, and text held in a constant, fail', () => {
    for (const [planted, found] of [
      ['const x = <Card heading="Your role" />;', 'Your role'],
      ["const x = <Card heading={wide ? 'All members' : undefined} />;", 'All members'],
      ["const TITLE = 'Sign out now'; const x = <h1>{TITLE}</h1>;", 'Sign out now'],
      ["const WORD = 'Members';", 'Members'],
      ["const LABELS = { staff: 'Finance staff' } as const;", 'Finance staff'],
      ["const STEPS: readonly string[] = ['nav.home', 'Add people'];", 'Add people'],
      ["const x = () => { const line = `You have ${n} left`; return <p>{line}</p>; };", 'You have'],
      ["const HINT = busy ? 'Still loading' : '';", 'Still loading'],
      ["const x = <p>{ready && 'All set'}</p>;", 'All set'],
    ] as const) {
      expect(texts(planted), planted).toEqual([found]);
    }
  });

  it('an identifier, a copy key, a format name and the left side of a condition are left alone', () => {
    for (const source of [
      "const STORE = 'zuz-roster-selection';",
      "const MODES = ['weekly', 'once'] as const;",
      "const ROLE = { staff: 'team.role.staff' };",
      "const ZONE = 'Asia/Jerusalem';",
      "const HEADER = 'Content-Type';",
      "const line = t('nav.home', 'en');",
      "const same = kind === 'Not the same';",
      "const x = <p>{mode === 'edit' && name}</p>;",
      "const x = <p>{(label ?? 'Not shown') && name}</p>;",
      "const x = <p>{mode !== 'edit' && <b>{name}</b>}</p>;",
      "const x = <p title={mode === 'edit' && other ? name : undefined}>{'nav.home' && name}</p>;",
    ]) {
      expect(texts(source), source).toEqual([]);
    }
  });

  it('the allow-list has no stale entry', () => {
    expect(stale(ALLOWED, scanned())).toEqual([]);
    expect(stale(new Map([['Planted', 'on no page']]), scanned())).toEqual(['Planted']);
  });
});
