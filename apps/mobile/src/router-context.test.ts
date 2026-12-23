// TST-APP-1931: the app's real `app/` tree against the router's list of screens (router-context.js).
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

const mobile = join(import.meta.dirname, '..');
const appDir = join(mobile, 'app');

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

/** A regular expression written as a literal in a source file, as the value it is. */
function literal(source: string, pattern: RegExp): RegExp {
  const found = pattern.exec(source);
  if (!found) throw new Error(`no expression matching ${pattern.source}`);
  return new RegExp(found[1]!);
}

const listed = literal(readFileSync(join(mobile, 'src', 'router-context.js'), 'utf8'), /^\s*\/(\^.*\$)\/,$/m);
// What Metro never sees (metro.config.js): the tests beside the screens.
const blocked = literal(readFileSync(join(mobile, 'metro.config.js'), 'utf8'), /blockList = \[.*?, \/(.+)\/\];/);

const keys = walk(appDir)
  .map((file) => `./${relative(appDir, file).split(sep).join('/')}`)
  .filter((key) => !blocked.test(key));
const name = (key: string) => key.slice(key.lastIndexOf('/') + 1);
const isModel = (key: string) => /\.model\.tsx?$/.test(key);

describe('the router list against app/ (TST-APP-1931)', () => {
  it('reads both expressions from the sources', () => {
    expect(blocked.test('./pay/pay.model.test.ts')).toBe(true);
    expect(listed.test('./pay/index.tsx')).toBe(true);
    expect(keys.length).toBeGreaterThan(50);
  });

  it('every file is a screen, a layout, a + file or a model', () => {
    const odd = keys.filter((key) => {
      if (isModel(key) || name(key).startsWith('+')) return false;
      // A screen or a layout is a component module with a default export.
      return !/\.tsx$/.test(key) || !/^export default /m.test(readFileSync(join(appDir, key), 'utf8'));
    });
    expect(odd).toEqual([]);
  });

  it('drops the models and nothing else', () => {
    const dropped = keys.filter((key) => !listed.test(key));
    expect(dropped).toEqual(keys.filter(isModel));
    expect(dropped.length).toBeGreaterThan(0);
  });

  it('keeps the link hook, which the router finds in the same list', () => {
    expect(keys.filter((key) => listed.test(key) && name(key).startsWith('+'))).toEqual(['./+native-intent.tsx']);
  });
});
