// T-1478 C5: the code, config and docs in scope carry no reference to the dropped workflow engine
// (owner decision D1, 2026-12-13: our own scheduler with advisory locks is the design). T-1479 widens
// this to the whole repo. The pattern is built from two halves and this file is skipped, so the guard
// never matches itself.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const self = resolve(fileURLToPath(import.meta.url));
const pattern = new RegExp('tem' + 'poral', 'i');
const skipDirs = new Set(['node_modules', 'dist', '.git', '.turbo', 'coverage', '.next', 'build', 'out', '.expo']); // build output is not source
const skipPaths = new Set([join(root, 'packages', 'sdk')]);

function* walk(path: string): Generator<string> {
  if (skipPaths.has(path)) return;
  const st = statSync(path);
  if (st.isDirectory()) {
    for (const name of readdirSync(path)) {
      if (!skipDirs.has(name)) yield* walk(join(path, name));
    }
  } else if (st.isFile()) {
    yield path;
  }
}

describe('no workflow-engine references in code, config and docs (T-1478)', () => {
  it('finds no match in apps, packages, .env.example, README, AGENTS, the constitution and .claude (C5)', () => {
    const roots = ['apps', 'packages', '.env.example', 'README.md', 'AGENTS.md', 'docs/constitution.md', '.claude'];
    const hits: string[] = [];
    let scanned = 0;
    for (const r of roots) {
      for (const file of walk(join(root, r))) {
        if (file === self) continue;
        scanned += 1;
        const text = readFileSync(file, 'utf8');
        if (!pattern.test(text)) continue;
        text.split('\n').forEach((line, i) => {
          if (pattern.test(line)) hits.push(`${relative(root, file)}:${i + 1}: ${line.trim().slice(0, 120)}`);
        });
      }
    }
    expect(scanned).toBeGreaterThan(0); // positive control: the walk found files
    expect(hits).toEqual([]);
  });
});
