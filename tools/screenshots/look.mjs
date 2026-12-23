// Pictures of the member app's screens in any mix of mode, language, width and text size, to hold beside the design
// (design/approved.png) (T-1940). docs/setup/screenshots.md, "Checking a screen against the design".
//
//   node tools/screenshots/look.mjs --out <dir> [--screens home,settings] [--modes light,dark] [--locales en,he]
//                                   [--widths 390,320] [--text 1,2] [--full] [--attach]
//
// It starts stack.mjs's stack and stops it; --attach uses one already up. The pictures go outside the repository.
/* global document -- used inside the browser page (page.evaluate) */
import fs from 'node:fs';
import path from 'node:path';
import { demoRequire, ROOT } from './lib.mjs';
import { busyPorts, enlargeText, fileName, leaks, loadScreens, openRoute, parseArgs, restoreText, runSteps, scrollBoxes, scrollsSideways, selectorOf, signIn } from './look-lib.mjs';
import { PORTS, startStack, URLS } from './stack.mjs';

const all = loadScreens();
const opts = parseArgs(process.argv.slice(2), { keys: all.map((s) => s.key), root: ROOT });
const screens = opts.screens.map((key) => all.find((s) => s.key === key));
const { chromium } = demoRequire('@playwright/test');
const HEIGHT = 844;
const log = (line) => process.stdout.write(`${line}\n`);
const failures = [];
let stack;
let browser;

async function picture(page, screen, combo) {
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(1500); // the screen's own reads
  // A screen can send the member on once its reads are in: a picture of the next one must not take this one's name.
  if (!(await page.locator(selectorOf(screen.wait)).count())) throw new Error(`${screen.route} went on to ${new URL(page.url()).pathname}`);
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
async function run(combo) {
  const pages = new Map();
  // A route the app does not have (a screen not built yet) or a failed step can cost the session: sign in again.
  const drop = async (who) => {
    await pages.get(who)?.context().close();
    pages.delete(who);
  };
  for (const screen of screens) {
    if (screen.skip) {
      log(`  skipped ${screen.key}: ${screen.skip}`);
      continue;
    }
    const who = screen.signedIn === false ? 'signed-out' : screen.persona;
    const name = `${screen.key} (${combo.locale}, ${combo.mode}, ${combo.width})`;
    try {
      let page = pages.get(who);
      if (!page) {
        const context = await browser.newContext({ viewport: { width: combo.width, height: HEIGHT }, deviceScaleFactor: 2, locale: combo.locale === 'he' ? 'he-IL' : 'en-US', timezoneId: 'Asia/Jerusalem', colorScheme: combo.mode });
        page = await context.newPage();
        page.on('pageerror', (err) => log(`  page error: ${err.message.slice(0, 200)}`));
        if (screen.signedIn !== false) await signIn(page, URLS.member, screen.persona);
        pages.set(who, page);
      }
      if (screen.signedIn === false) await page.goto(`${URLS.member}${screen.route}${screen.route.includes('?') ? '&' : '?'}persona=${screen.persona}`, { timeout: 180_000 });
      else {
        // By way of Help, so that a screen opened before is mounted anew.
        await openRoute(page, '/help');
        await page.locator(selectorOf('screen-help')).waitFor({ timeout: 60_000 });
        await openRoute(page, screen.route);
      }
      await runSteps(page, screen.steps);
      const shown = await page.locator(selectorOf(screen.wait)).first().waitFor({ timeout: screen.from ? 8000 : 60_000 }).then(() => true, (err) => { if (screen.from) return false; throw err; });
      if (shown) await picture(page, screen, combo);
      else {
        log(`  skipped ${name}: ${screen.route} shows no ${screen.wait}; it comes with ${screen.from}`);
        await drop(who);
      }
    } catch (err) {
      failures.push(`${name}: ${err.message.split('\n')[0]}`);
      await drop(who);
    }
  }
  for (const page of pages.values()) await page.context().close();
}

const stop = async () => {
  await browser?.close().catch(() => undefined);
  await stack?.stop();
};
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => void stop().then(() => process.exit(130)));
try {
  fs.mkdirSync(opts.out, { recursive: true });
  if (!opts.attach) {
    const busy = await busyPorts(Object.values(PORTS));
    if (busy.length) throw new Error(`Port ${busy.join(', ')} is in use: another stack is up. Wait for it, or --attach if it is yours.`);
    log('Starting the stack...');
    stack = await startStack();
  }
  browser = await chromium.launch();
  for (const mode of opts.modes) for (const locale of opts.locales) for (const width of opts.widths) await run({ mode, locale, width });
} catch (err) {
  failures.push(err.stack ?? String(err));
} finally {
  await stop();
}
if (failures.length) {
  process.stderr.write(`Failed${stack ? ` (the stack's logs are in ${stack.logDir})` : ''}:\n${failures.map((f) => `  ${f}`).join('\n')}\n`);
  process.exit(1);
}
if (stack) fs.rmSync(stack.logDir, { recursive: true, force: true });
log(`Done: ${opts.out}`);
