// T-1940: the pure parts of the look tool (tools/screenshots/look.mjs): its options, file names, the two rules that fail
// a run, and the list of screens. No browser and no stack, so this runs wherever `pnpm test` does.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ROOT } from './lib.mjs';
import { badState, busyPorts, fileName, leaks, loadScreens, parseArgs, personaKeys, routeFiles, screenProblems, scrollsSideways, selectorOf, enlargeText } from './look-lib.mjs';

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

test('a test id of an error or off state is told from a control that only sounds like one', () => {
  for (const id of ['screen-family-off', 'screen-link-error', 'screen-per-diem-unavailable', 'connect-gone', 'case-not-found', 'case-load-error', 'payout-problem', 'request-link-unavailable', 'fund-error', 'reload-off', 'funding-links-off']) assert.equal(badState(id), true, id);
  for (const id of ['reload-turn-off', 'screen-home', 'screen-join-signin', 'who-problem-name', 'errors-help', 'esim-not-capable']) assert.equal(badState(id), false, id);
});

test('--out in another checkout of this repository is refused too', () => {
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'look-other-'));
  fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(other, 'package.json'));
  assert.throws(() => parse('--out', path.join(other, 'shots')), /outside the repository/);
  fs.rmSync(other, { recursive: true, force: true });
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

test('each entry waits for one named state, not for whichever the screen is in', () => {
  assert.deepEqual(loadScreens().filter((s) => s.wait.includes('*')).map((s) => s.key), []);
});

test('every screen under apps/mobile/app has an entry', () => {
  const screens = loadScreens();
  // "/" only redirects. A screen opened by a tap from another route names itself in "opens".
  const opened = screens.flatMap((s) => [s.route.split('?')[0], ...(s.opens ? [s.opens] : [])]);
  const missing = [...files.keys()].filter((route) => route !== '/' && !opened.some((o) => new RegExp(`^${route.replace(/\[\w+\]/g, '[^/]+')}$`).test(o)));
  assert.deepEqual(missing, []);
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
  assert.deepEqual(found({ wait: 'screen-*' }), []);
  assert.deepEqual(found({ shows: 'x-error' }), ['b: "shows" lists test ids']);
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

test('large text stops at an element\'s own cap', async () => {
  const element = (cap) => ({
    childNodes: [{ nodeType: 3, textContent: 'x' }],
    style: {},
    matches: () => false,
    getAttribute: () => null,
    closest: () => (cap === undefined ? null : { getAttribute: () => cap }),
  });
  const [free, capped, high] = [element(), element('1.3'), element('3')];
  const before = { document: globalThis.document, window: globalThis.window, Node: globalThis.Node, getComputedStyle: globalThis.getComputedStyle };
  Object.assign(globalThis, { document: { body: { querySelectorAll: () => [free, capped, high] } }, window: {}, Node: { TEXT_NODE: 3 }, getComputedStyle: () => ({ fontSize: '10px', lineHeight: '20px' }) });
  try {
    await enlargeText({ evaluate: (fn, arg) => fn(arg) }, 2);
  } finally {
    Object.assign(globalThis, before);
  }
  assert.deepEqual([free.style.fontSize, capped.style.fontSize, high.style.fontSize], ['20px', '13px', '20px']);
  assert.deepEqual([free.style.lineHeight, capped.style.lineHeight], ['40px', '26px']);
});
