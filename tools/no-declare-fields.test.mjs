// T-1662 (TST-WAL-003): no `declare` class field in tracked TypeScript under packages/*/src or apps/*/src.
// Playwright's loader (its bundled Babel TypeScript preset) and Metro's Babel refuse a class property with the
// `declare` modifier, so one such field in a file the demo or the mobile app imports stops the whole run (T-1657's
// desktop result). `declare const`, `declare global` and `declare module` are not class fields and are fine.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

/** `line` of every class property declared with the `declare` modifier in `source`. */
export function declareFields(source, file = 'x.ts') {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.ES2023, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const hits = [];
  const visit = (node) => {
    if (ts.isPropertyDeclaration(node) && (ts.getModifiers(node) ?? []).some((m) => m.kind === ts.SyntaxKind.DeclareKeyword)) {
      hits.push(sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

function trackedSources() {
  const out = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return out.split('\0').filter((f) => /^(packages|apps)\/[^/]+\/src\/.*\.tsx?$/.test(f) && !f.endsWith('.d.ts'));
}

test('the detector flags a declare class field and nothing else', () => {
  assert.deepEqual(declareFields('class A { declare x?: number }'), [1]);
  assert.deepEqual(declareFields('class A {\n  y = 1;\n  declare x: number;\n}'), [3]);
  assert.deepEqual(declareFields('declare const y: number;'), []);
  assert.deepEqual(declareFields('declare global {}'), []);
  assert.deepEqual(declareFields("declare module 'm' {}"), []);
  assert.deepEqual(declareFields('class A { x?: number }'), []);
});

test('no tracked TypeScript source has a declare class field (Playwright and Metro Babel refuse it)', async () => {
  const { readFileSync } = await import('node:fs');
  const files = trackedSources();
  assert.ok(files.length > 100, 'the scan found the sources');
  const hits = [];
  for (const f of files) for (const line of declareFields(readFileSync(new URL(`../${f}`, import.meta.url), 'utf8'), f)) hits.push(`${f}:${line}`);
  assert.deepEqual(hits, [], `declare class fields, which Playwright's and Metro's Babel refuse (use a constructor assignment instead):\n${hits.join('\n')}`);
});
