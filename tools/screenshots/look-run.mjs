// One run of the look tool (look.mjs, T-1940), with the stack, the browser and the signals handed in, so that
// look-run.test.mjs can run it against fakes.
/* global document -- used inside the browser page (page.evaluate) */
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { badState, busyPorts, enlargeText, fileName, hasRoute, leaks, openRoute, restoreText, runSteps, scrollBoxes, scrollsSideways, selectorOf, signIn, testIds } from './look-lib.mjs';

const HEIGHT = 844;
const SIGNALS = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 };

/** Held for as long as a run has a stack of its own: the system lets it go however the process ends. */
const takeLock = (port) =>
  new Promise((done, fail) => {
    const server = net.createServer();
    server.once('error', () => fail(new Error(`Another look run has a stack, or is starting one (port ${port}). Wait for it, or --attach if it is yours.`)));
    server.listen(port, '127.0.0.1', () => done(server));
  });

/** Runs, stops whatever it started and answers the exit code: 0, 1 for a failure, or 128 and the signal's number. */
export async function run({ opts, screens, files, startStack, ports, lockPort, urls, launch, proc, log, warn }) {
  const chosen = opts.screens.map((key) => screens.find((s) => s.key === key));
  const failures = [];
  let stack; // { stop, logDir }, from the moment its servers are spawned
  let browser;
  let lock;
  let signalled;
  let halt;
  const halted = new Promise((done) => (halt = done));
  const handlers = Object.entries(SIGNALS).map(([signal, code]) => [signal, () => { signalled ??= code; halt(); }]);
  for (const [signal, handler] of handlers) proc.on(signal, handler);

  async function picture(page, screen, combo) {
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(1500); // the screen's own reads
    // A screen can send the member on once its reads are in: a picture of the next one must not take this one's name.
    if (!(await page.locator(selectorOf(screen.wait)).count())) throw new Error(`${screen.route} went on to ${new URL(page.url()).pathname}`);
    const bad = (await testIds(page)).filter((id) => badState(id) && id !== screen.wait && !screen.shows?.includes(id));
    if (bad.length) throw new Error(`${screen.route} shows ${bad.join(', ')}`);
    for (const text of opts.texts) {
      const file = fileName({ screen: screen.key, ...combo, text });
      if (text !== 1) await enlargeText(page, text);
      await page.waitForTimeout(300);
      const boxes = await scrollBoxes(page);
      const wide = boxes.find(scrollsSideways);
      if (wide) failures.push(`${file}: scrolls sideways (${wide.scrollWidth} in ${wide.clientWidth})`);
      if (leaks(await page.evaluate(() => document.body.innerText))) failures.push(`${file}: the page shows something like a token or a card number; not taken`);
      else {
        if (opts.full) await page.setViewportSize({ width: combo.width, height: HEIGHT + Math.max(...boxes.map((b) => b.hidden)) });
        await page.screenshot({ path: path.join(opts.out, file), animations: 'disabled' });
        if (opts.full) await page.setViewportSize({ width: combo.width, height: HEIGHT });
        log(`  took ${file}`);
      }
      if (text !== 1) await restoreText(page);
    }
  }

  /** One browser context for each persona (and one signed out) in this mode, language and width. */
  async function pictures(combo) {
    const pages = new Map();
    // A failed step or an unknown route can cost the session: sign in again.
    const drop = async (who) => {
      await pages.get(who)?.context().close();
      pages.delete(who);
    };
    for (const screen of chosen) {
      if (signalled) return;
      // A screen that fails or is skipped must not leave an earlier run's picture to be read as this one's.
      for (const text of opts.texts) fs.rmSync(path.join(opts.out, fileName({ screen: screen.key, ...combo, text })), { force: true });
      const name = `${screen.key} (${combo.locale}, ${combo.mode}, ${combo.width})`;
      if (screen.skip) {
        log(`  skipped ${screen.key}: ${screen.skip}`);
        continue;
      }
      if (screen.from && !hasRoute(files, screen.route)) {
        log(`  skipped ${name}: there is no ${screen.route} yet; it comes with ${screen.from}`);
        continue;
      }
      const who = screen.signedIn === false ? 'signed-out' : screen.persona;
      try {
        let page = pages.get(who);
        if (!page) {
          const context = await browser.newContext({ viewport: { width: combo.width, height: HEIGHT }, deviceScaleFactor: 2, locale: combo.locale === 'he' ? 'he-IL' : 'en-US', timezoneId: 'Asia/Jerusalem', colorScheme: combo.mode });
          page = await context.newPage();
          page.on('pageerror', (err) => log(`  page error: ${err.message.slice(0, 200)}`));
          if (screen.signedIn !== false) await signIn(page, urls.member, screen.persona);
          pages.set(who, page);
        }
        if (screen.signedIn === false) await page.goto(`${urls.member}${screen.route}${screen.route.includes('?') ? '&' : '?'}persona=${screen.persona}`, { timeout: 180_000 });
        else {
          // By way of Help, so that a screen opened before is mounted anew.
          await openRoute(page, '/help');
          await page.locator(selectorOf('screen-help')).waitFor({ timeout: 60_000 });
          await openRoute(page, screen.route);
        }
        await runSteps(page, screen.steps);
        await page.locator(selectorOf(screen.wait)).first().waitFor({ timeout: 60_000 });
        await picture(page, screen, combo);
      } catch (err) {
        failures.push(`${name}: ${err.message.split('\n')[0]}`);
        await drop(who);
      }
    }
    for (const page of pages.values()) await page.context().close();
  }

  async function work() {
    fs.mkdirSync(opts.out, { recursive: true });
    if (!opts.attach) {
      lock = await takeLock(lockPort);
      const busy = await busyPorts(ports);
      if (busy.length) throw new Error(`Port ${busy.join(', ')} is in use: another stack is up. Wait for it, or --attach if it is yours.`);
      if (signalled) return;
      log('Starting the stack...');
      await startStack({ onStop: (started) => (stack = started) });
    }
    if (signalled) return;
    // Without these three the browser library ends the process on a signal before the stack is stopped.
    browser = await launch({ handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false });
    if (signalled) return void (await browser.close());
    for (const mode of opts.modes) for (const locale of opts.locales) for (const width of opts.widths) await pictures({ mode, locale, width });
  }

  try {
    await Promise.race([work(), halted]);
  } catch (err) {
    failures.push(err.stack ?? String(err));
  } finally {
    await Promise.allSettled([stack?.stop(), browser?.close()]);
    lock?.close();
    for (const [signal, handler] of handlers) proc.off(signal, handler);
  }
  const failed = !signalled && failures.length > 0;
  if (stack && !failed) fs.rmSync(stack.logDir, { recursive: true, force: true });
  if (signalled) return signalled;
  if (failed) {
    warn(`Failed${stack ? ` (the stack's logs are in ${stack.logDir})` : ''}:\n${failures.map((f) => `  ${f}`).join('\n')}`);
    return 1;
  }
  log(`Done: ${opts.out}`);
  return 0;
}
