// Guard (T-1567): no tracked text file under docs/, specs/, tools/, infra/ or .github/ may hold a leftover
// merge-conflict marker. docs/ops/autopilot-log.md carried one for a day (T-1561's squash, #1020) because a
// hand-resolved merge kept the markers, and every reader of the log (and the union merge that appends to it)
// then treated them as log lines. A marker is a whole line: `<<<<<<< ` + a label, `=======` alone, or
// `>>>>>>> ` + a label. A longer run of `=` (a licence rule, a setext underline) is not a marker.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const DIRS = ['docs', 'specs', 'tools', 'infra', '.github'];

// Files that may contain a marker line on purpose (a fixture that demonstrates one). Path from the repo root,
// with the reason; an entry whose file is gone fails the last test, so the list cannot go stale.
const ALLOWED = new Map([
  ['tools/conflict-markers.test.mjs', 'this file: its fixtures spell markers out'],
]);

const mark = (c) => c.repeat(7);
const isMarker = (line) => {
  const l = line.endsWith('\r') ? line.slice(0, -1) : line;
  return l.startsWith(`${mark('<')} `) || l === mark('=') || l.startsWith(`${mark('>')} `);
};
/** 1-based line numbers of the marker lines in a text. */
const markerLines = (text) => text.split('\n').flatMap((l, i) => (isMarker(l) ? [i + 1] : []));

const tracked = () =>
  execFileSync('git', ['ls-files', '-z', '--', ...DIRS], { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 26 })
    .split('\0')
    .filter(Boolean);

test('the detector flags the three marker lines and nothing else', () => {
  const [open, mid, close] = [`${mark('<')} HEAD`, mark('='), `${mark('>')} origin/main`];
  assert.deepEqual(markerLines(['a', open, 'b', mid, 'c', close, 'd'].join('\n')), [2, 4, 6]);
  assert.deepEqual(markerLines(`${open}\r\n${mid}\r\n${close}\r\n`), [1, 2, 3], 'CRLF files count');
  assert.deepEqual(markerLines(mark('<')), [], 'a bare run of < has no label');
  assert.deepEqual(markerLines('='.repeat(8)), [], 'a longer rule is not a marker');
  assert.deepEqual(markerLines(` ${mid}\n${mid} x\n\`${open}\``), [], 'indented, trailing text or quoted is not a marker');
});

test('no tracked text file under docs, specs, tools, infra or .github has a conflict marker line', () => {
  const hits = [];
  for (const file of tracked()) {
    if (ALLOWED.has(file) || !existsSync(`${ROOT}/${file}`)) continue;
    const buf = readFileSync(`${ROOT}/${file}`);
    if (buf.includes(0)) continue; // binary
    for (const n of markerLines(buf.toString('utf8'))) hits.push(`${file}:${n}`);
  }
  assert.deepEqual(hits, [], `leftover merge-conflict markers (resolve the merge, keep both sides' lines):\n${hits.join('\n')}`);
});

test('every allowlisted file exists and says why', () => {
  for (const [file, why] of ALLOWED) {
    assert.ok(existsSync(`${ROOT}/${file}`), `${file} is allowlisted but missing: drop the entry`);
    assert.ok(why.length > 0);
  }
});
