// T-1940: a whole run of the look tool against a fake stack and a fake browser: what it takes, skips and fails, its exit
// code, and that a signal stops what was started. No server and no Playwright.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setImmediate } from 'node:timers';
import { run } from './look-run.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'look-run-'));
const files = new Map([['/home', 'h.tsx'], ['/help', 'p.tsx'], ['/settings', 's.tsx']]);
const home = { key: 'home', persona: 'dana', route: '/home', wait: 'screen-home', signedIn: false };

/** A browser whose pages show, on each route, the test ids `shows` gives it. */
function fakeBrowser(shows) {
  const seen = { launched: [], closed: 0 };
  const page = () => {
    let route = '/';
    const ids = () => ['screen-help', ...(shows[route] ?? [])].filter((id) => route === '/help' || id !== 'screen-help');
    const locator = (selector) => {
      const [, start, id] = /\[data-testid(\^?)="(.*)"\]/.exec(selector);
      const count = () => ids().filter((x) => (start ? x.startsWith(id) : x === id)).length;
      const one = {
        count: async () => count(),
        waitFor: async () => { if (!count()) throw new Error(`no ${id}`); },
        click: async () => {},
        fill: async () => {},
      };
      return { ...one, first: () => one };
    };
    const context = { close: async () => {} };
    return {
      locator,
      on: () => {},
      context: () => context,
      url: () => `http://fake${route}`,
      goto: async (url) => { route = new URL(url).pathname; },
      evaluate: async (fn, arg) => {
        const source = String(fn);
        if (source.includes('pushState')) route = arg;
        if (source.includes('[data-testid]')) return ids();
        if (source.includes('scrollWidth')) return [{ scrollWidth: 1, clientWidth: 1, hidden: 0 }];
        return source.includes('innerText') ? '' : undefined;
      },
      waitForTimeout: async () => {},
      waitForResponse: async () => {},
      screenshot: async ({ path: file }) => fs.writeFileSync(file, 'png'),
      setViewportSize: async () => {},
    };
  };
  const launch = async (options) => {
    seen.launched.push(options);
    return { newContext: async () => ({ newPage: async () => page() }), close: async () => void seen.closed++ };
  };
  return { launch, seen };
}

function setUp({ screens = [home], shows = { '/home': ['screen-home'] }, start, ...more } = {}) {
  const stack = { started: 0, stopped: 0, logDir: tmp() };
  const browser = fakeBrowser(shows);
  const lines = [];
  const deps = {
    opts: { screens: screens.map((s) => s.key), modes: ['light'], locales: ['en'], widths: [390], texts: [1], out: tmp(), attach: false, full: false },
    screens,
    files,
    ports: [],
    lockPort: 0,
    urls: { member: 'http://fake' },
    startStack: async ({ onStop }) => {
      stack.started++;
      const stop = async () => void stack.stopped++;
      onStop({ stop, logDir: stack.logDir });
      await start?.();
      return { stop, logDir: stack.logDir };
    },
    launch: browser.launch,
    proc: new EventEmitter(),
    log: (line) => lines.push(line),
    warn: (line) => lines.push(line),
    ...more,
  };
  return { deps, stack, browser: browser.seen, text: () => lines.join('\n') };
}

const listen = async (port = 0) => {
  const server = net.createServer();
  await new Promise((done) => server.listen(port, '127.0.0.1', done));
  return server;
};

test('a good run takes the picture, stops the stack and the browser, removes the logs and exits 0', async () => {
  const { deps, stack, browser, text } = setUp();
  assert.equal(await run(deps), 0, text());
  assert.ok(fs.existsSync(path.join(deps.opts.out, 'home-en-light-390-1.png')));
  assert.deepEqual([stack.started, stack.stopped, browser.closed], [1, 1, 1]);
  assert.ok(!fs.existsSync(stack.logDir));
  assert.equal(deps.proc.listenerCount('SIGINT'), 0);
});

test('--attach starts no stack', async () => {
  const { deps, stack } = setUp();
  deps.opts.attach = true;
  assert.equal(await run(deps), 0);
  assert.equal(stack.started, 0);
});

test('the browser is told to leave the signals to the tool', async () => {
  const { deps, browser } = setUp();
  await run(deps);
  assert.deepEqual(browser.launched, [{ handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false }]);
});

for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) {
  test(`${signal} while the stack is starting stops it and exits ${code}`, { timeout: 5000 }, async () => {
    let made;
    const starting = () => new Promise(() => setImmediate(() => made.deps.proc.emit(signal)));
    made = setUp({ start: starting });
    assert.equal(await run(made.deps), code);
    assert.equal(made.stack.stopped, 1);
    assert.equal(made.browser.launched.length, 0);
    assert.ok(!fs.existsSync(made.stack.logDir));
  });
}

test('a signal in the middle of the screens stops the stack and the browser', { timeout: 5000 }, async () => {
  const made = setUp();
  made.deps.log = (line) => { if (line.includes('took')) made.deps.proc.emit('SIGINT'); };
  assert.equal(await run(made.deps), 130);
  assert.deepEqual([made.stack.stopped, made.browser.closed], [1, 1]);
});

test('a busy port fails the run and no stack is started', async () => {
  const server = await listen();
  const { deps, stack, text } = setUp({ ports: [server.address().port] });
  assert.equal(await run(deps), 1);
  server.close();
  assert.match(text(), /is in use/);
  assert.equal(stack.started, 0);
});

test('of two runs started together one is refused before it starts a stack', async () => {
  const free = await listen();
  const lockPort = free.address().port;
  await new Promise((done) => free.close(done));
  const runs = [setUp({ lockPort }), setUp({ lockPort })];
  const codes = await Promise.all(runs.map((r) => run(r.deps)));
  assert.deepEqual(codes.sort(), [0, 1]);
  assert.equal(runs[0].stack.started + runs[1].stack.started, 1);
  assert.equal(await run(setUp({ lockPort }).deps), 0, 'the lock is let go');
});

test('a screen that does not show its test id fails the run, and an older picture of it is removed', async () => {
  const { deps, text } = setUp({ shows: {} });
  const old = path.join(deps.opts.out, 'home-en-light-390-1.png');
  fs.writeFileSync(old, 'old');
  assert.equal(await run(deps), 1);
  assert.match(text(), /home \(en, light, 390\): no screen-home/);
  assert.ok(!fs.existsSync(old));
});

test('a screen whose card has not made its route is skipped and the run passes', async () => {
  const { deps, text } = setUp({ screens: [{ ...home, key: 'soon', route: '/soon', from: 'T-9999' }] });
  assert.equal(await run(deps), 0);
  assert.match(text(), /skipped soon \(en, light, 390\): there is no \/soon yet; it comes with T-9999/);
});

test('once the route exists, a "from" screen that does not show fails like any other', async () => {
  const { deps } = setUp({ screens: [{ ...home, key: 'settings', route: '/settings', wait: 'home-close', from: 'T-1945' }], shows: {} });
  assert.equal(await run(deps), 1);
});

test('a "skip" screen is named, not opened, and the run passes', async () => {
  const { deps, text } = setUp({ screens: [{ ...home, skip: 'no data' }], shows: {} });
  assert.equal(await run(deps), 0);
  assert.match(text(), /skipped home: no data/);
});

test('an error or off state fails the screen unless the entry asks for that test id', async () => {
  const shows = { '/home': ['screen-home', 'home-error'] };
  const bad = setUp({ shows });
  assert.equal(await run(bad.deps), 1);
  assert.match(bad.text(), /shows home-error/);
  assert.equal(await run(setUp({ shows, screens: [{ ...home, shows: ['home-error'] }] }).deps), 0);
  assert.equal(await run(setUp({ shows: { '/home': ['screen-home-off'] }, screens: [{ ...home, wait: 'screen-home-off' }] }).deps), 0, 'the test id waited for is asked for');
});
