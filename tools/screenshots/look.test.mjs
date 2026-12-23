// T-1940: the pure parts of the look tool (tools/screenshots/look.mjs): its options, file names, the two rules that fail
// a run, and the list of screens. No browser and no stack, so this runs wherever `pnpm test` does.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ROOT } from './lib.mjs';
import { busyPorts, fileName, leaks, loadScreens, parseArgs, personaKeys, routeFiles, screenProblems, scrollsSideways, selectorOf } from './look-lib.mjs';

const KEYS = ['home', 'settings', 'amount'];
const OUT = path.join(os.tmpdir(), 'look-out');
const parse = (...argv) => parseArgs(argv, { keys: KEYS, root: ROOT });

test('defaults: every screen, both modes, both languages, both widths, both text sizes', () => {
  assert.deepEqual(parse('--out', OUT), {
    screens: KEYS, modes: ['light', 'dark'], locales: ['en', 'he'], widths: [390, 320], texts: [1, 2], out: OUT, attach: false, full: false,
  });
});

test('one of each option', () => {
  const got = parse('--screens', 'home,amount', '--modes', 'dark', '--locales', 'he', '--widths', '430', '--text', '2', '--out', OUT, '--attach', '--full');
  assert.deepEqual(got, { screens: ['home', 'amount'], modes: ['dark'], locales: ['he'], widths: [430], texts: [2], out: OUT, attach: true, full: true });
});

test('a bad option is refused and named', () => {
  assert.throws(() => parse('--screens', 'home,nope', '--out', OUT), /Unknown screen nope/);
  assert.throws(() => parse('--screens', 'home'), /--out <dir> is required/);
  assert.throws(() => parse('--out'), /--out needs a value/);
  assert.throws(() => parse('--modes', '--full', '--out', OUT), /--modes needs a value/);
  assert.throws(() => parse('--modes', 'sepia', '--out', OUT), /--modes takes light,dark/);
  assert.throws(() => parse('--locales', 'fr', '--out', OUT), /--locales takes en,he/);
  assert.throws(() => parse('--widths', 'wide', '--out', OUT), /--widths takes whole numbers/);
  assert.throws(() => parse('--text', '0', '--out', OUT), /--text takes numbers above 0/);
  assert.throws(() => parse('--screen', 'home', '--out', OUT), /Unknown option --screen/);
});

test('--out inside the repository is refused, also by a relative path or a link', () => {
  assert.throws(() => parse('--out', path.join(ROOT, 'handoff/done')), /outside the repository/);
  assert.throws(() => parse('--out', ROOT), /outside the repository/);
  assert.throws(() => parseArgs(['--out', 'shots'], { keys: KEYS, root: process.cwd() }), /outside the repository/);
  const link = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'look-link-')), 'repo');
  fs.symlinkSync(ROOT, link, 'junction');
  assert.throws(() => parse('--out', path.join(link, 'new-dir')), /outside the repository/);
  fs.rmSync(path.dirname(link), { recursive: true, force: true });
  // A sibling whose name starts like the repository's is outside it.
  assert.equal(parse('--out', `${ROOT}-shots`).out, `${ROOT}-shots`);
});

test('a file is named screen, language, mode, width, text', () => {
  assert.equal(fileName({ screen: 'home', locale: 'he', mode: 'dark', width: 320, text: 2 }), 'home-he-dark-320-2.png');
});

test('a screen scrolls sideways when its content is wider than it is', () => {
  assert.equal(scrollsSideways({ scrollWidth: 320, clientWidth: 320 }), false);
  assert.equal(scrollsSideways({ scrollWidth: 321, clientWidth: 320 }), true);
  assert.equal(scrollsSideways({ scrollWidth: 300, clientWidth: 320 }), false);
});

test('a token or a card number on the page is a leak; an amount and a phone are not', () => {
  assert.equal(leaks(`Bearer eyJ${'a'.repeat(12)}.${'b'.repeat(12)}.sig`), true);
  assert.equal(leaks('card 4111 1111 1111 1111'), true);
  assert.equal(leaks('4111-1111-1111-1111'), true);
  assert.equal(leaks('$500.00 and +15555550102, 12 items'), false);
});

test('a test id ending in * matches its start', () => {
  assert.equal(selectorOf('screen-home'), '[data-testid="screen-home"]');
  assert.equal(selectorOf('wallet-tx-*'), '[data-testid^="wallet-tx-"]');
});

const personas = personaKeys(fs.readFileSync(path.join(ROOT, 'apps/demo/src/personas.ts'), 'utf8'));
const files = routeFiles(path.join(ROOT, 'apps/mobile/app'));

test('the personas and the route files are read from the app', () => {
  for (const key of ['dana', 'avi', 'noa', 'tamar', 'ruth']) assert.ok(personas.includes(key), key);
  assert.ok(!personas.includes('yeshiva'), 'the institution is not a persona');
  for (const route of ['/home', '/sign-in', '/pay', '/pay/amount', '/connect/[id]', '/settings/assistants']) assert.ok(files.has(route), route);
  assert.ok(!files.has('/pay/amount.view.test'), 'a test is not a screen');
});

test('every entry of look-screens.json has a unique key, a known persona and a route that exists or a card that makes it', () => {
  const screens = loadScreens();
  assert.ok(screens.length > 40);
  assert.deepEqual(screenProblems(screens, { personas, files }), []);
  // The keys the redesign's cards (T-1939, T-1941 to T-1956) check.
  const keys = screens.map((s) => s.key);
  for (const k of ['home', 'sign-in', 'name', 'amount', 'confirm', 'appearance', 'notifications', 'wallet', 'pay', 'settings', 'card-controls', 'help', 'request', 'transaction', 'consent', 'profile-step', 'intent']) assert.ok(keys.includes(k), k);
});

test('a broken entry is reported', () => {
  const good = { key: 'a', persona: 'dana', route: '/home', wait: 'screen-home' };
  const found = (entry) => screenProblems([good, { ...good, key: 'b', ...entry }], { personas, files });
  assert.deepEqual(found({}), []);
  assert.deepEqual(found({ key: 'a' }), ['a is listed twice']);
  assert.deepEqual(found({ key: 'B b' }), ['B b: the key is lower case words joined by -']);
  assert.deepEqual(found({ persona: 'nobody' }), ['b: no persona nobody']);
  assert.deepEqual(found({ route: '/nowhere' }), ['b: no file under apps/mobile/app for /nowhere, and no "from" card']);
  assert.deepEqual(found({ route: '/nowhere', from: 'T-1945' }), []);
  assert.deepEqual(found({ route: '/connect/x?y=1' }), []);
  assert.deepEqual(found({ from: 'soon' }), ['b: "from" is a card, T-NNNN']);
  assert.deepEqual(found({ wait: '' }), ['b: wait names a test id']);
  assert.deepEqual(found({ steps: [{ fill: 'amount-input' }] }), ['b: a step is a fill with a value, or a click']);
  assert.deepEqual(found({ steps: [{ tap: 'x' }] }), ['b: a step is a fill with a value, or a click']);
  assert.deepEqual(found({ steps: [{ fill: 'x', value: '1' }, { click: 'y' }] }), []);
  assert.deepEqual(found({ skip: 'every seeded persona has answered it' }), []);
  assert.deepEqual(found({ skip: true }), ['b: "skip" says why the seeded data cannot show the screen']);
});

test('a port that something answers on is busy, so a second stack is not pictured by mistake', async (t) => {
  const server = net.createServer();
  t.after(() => server.close()); // or a failed assert leaves it listening and the run never ends
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address();
  assert.deepEqual(await busyPorts([port]), [port]);
  await new Promise((done) => server.close(done));
  assert.deepEqual(await busyPorts([port]), []);
});
