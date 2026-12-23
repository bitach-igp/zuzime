// What the look tool (look.mjs, T-1940) is made of: its options, the two rules that fail a run, the list of screens, and
// the steps in the browser (sign-in and opening a route as record.mjs does them; record.mjs runs on import, so they are
// written again here). No Playwright import: the tests run without a browser.
/* global document, window, history, dispatchEvent, PopStateEvent, getComputedStyle, Node -- used inside the browser page (page.evaluate) */
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const SCREENS_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'look-screens.json');
const CHOICES = { modes: ['light', 'dark'], locales: ['en', 'he'] };

// ---------------------------------------------------------------- options

/** The real path of `p`, through any link in the part of it that exists. */
function real(p) {
  const abs = path.resolve(p);
  if (fs.existsSync(abs) || path.dirname(abs) === abs) return fs.existsSync(abs) ? fs.realpathSync(abs) : abs;
  return path.join(real(path.dirname(abs)), path.basename(abs));
}

const packageName = (dir) => {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).name;
  } catch {
    return undefined;
  }
};

/** Is `dir` in a checkout of the repository at `root`, this one or another? */
function inCheckout(dir, root) {
  const inside = path.relative(real(root), dir);
  if (inside !== '..' && !inside.startsWith(`..${path.sep}`) && !path.isAbsolute(inside)) return true;
  const name = packageName(root);
  for (let at = dir; name; at = path.dirname(at)) {
    if (packageName(at) === name) return true;
    if (path.dirname(at) === at) break;
  }
  return false;
}

export function parseArgs(argv, { keys, root }) {
  const got = { screens: keys, modes: CHOICES.modes, locales: CHOICES.locales, widths: [390, 320], texts: [1, 2], out: undefined, attach: false, full: false };
  const numbers = (name, list, ok, what) => list.map((v) => { const n = Number(v); if (!ok(n)) throw new Error(`${name} takes ${what}, not ${v}`); return n; });
  for (let i = 0; i < argv.length; i++) {
    const name = argv[i];
    if (name === '--attach') got.attach = true;
    else if (name === '--full') got.full = true;
    else {
      if (!['--screens', '--modes', '--locales', '--widths', '--text', '--out'].includes(name)) throw new Error(`Unknown option ${name}`);
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new Error(`${name} needs a value`);
      const list = value.split(',');
      if (name === '--out') got.out = path.resolve(value);
      else if (name === '--screens') {
        const unknown = list.filter((k) => !keys.includes(k));
        if (unknown.length) throw new Error(`Unknown screen ${unknown.join(', ')}; they are ${keys.join(', ')}`);
        got.screens = list;
      } else if (name === '--widths') got.widths = numbers(name, list, (n) => Number.isInteger(n) && n > 0, 'whole numbers');
      else if (name === '--text') got.texts = numbers(name, list, (n) => Number.isFinite(n) && n > 0, 'numbers above 0');
      else {
        const key = name.slice(2);
        if (list.some((v) => !CHOICES[key].includes(v))) throw new Error(`${name} takes ${CHOICES[key].join(',')}, not ${value}`);
        got[key] = list;
      }
    }
  }
  if (!got.out) throw new Error('--out <dir> is required');
  if (inCheckout(real(got.out), root)) throw new Error('--out must be outside the repository: these pictures are not committed');
  return got;
}

export const fileName = ({ screen, locale, mode, width, text }) => `${screen}-${locale}-${mode}-${width}-${text}.png`;

// ---------------------------------------------------------------- the rules that fail a run

export const scrollsSideways = ({ scrollWidth, clientWidth }) => scrollWidth > clientWidth;

/** record.mjs's assertClean rule: a bearer or step-up token, or a card number. */
export const leaks = (text) => /eyJ[\w-]{10,}\.[\w-]{10,}\./.test(text) || /\b(?:\d[ -]?){13,19}\b/.test(text);

/**
 * The ports something already answers on. stack.mjs waits for an answer, not for its own server, so beside another
 * stack it would seem to start and the pictures would be of that one's code.
 */
export async function busyPorts(ports) {
  const answers = (port) =>
    new Promise((done) => {
      const socket = net.connect({ port, host: 'localhost' });
      socket.once('connect', () => (socket.destroy(), done(true)));
      socket.once('error', () => done(false));
    });
  const busy = await Promise.all(ports.map(answers));
  return ports.filter((_, i) => busy[i]);
}

/**
 * A test id of an error or off state. A screen that shows one fails, unless its entry waits for that id or names it in
 * "shows". An error banner with no test id is not seen.
 */
export const badState = (id) => /(-error|-unavailable|-gone|-not-found|-problem)$|^screen-.*-off$|^(reload|funding-links)-off$/.test(id);

// ---------------------------------------------------------------- the list of screens

export const loadScreens = (file = SCREENS_PATH) => JSON.parse(fs.readFileSync(file, 'utf8')).screens;

/** The persona keys in apps/demo/src/personas.ts, read as text so that no TypeScript is loaded to check a list. */
export const personaKeys = (source) => [...(/PERSONAS: readonly Persona\[\] = \[([\s\S]*?)\n\];/.exec(source)?.[1] ?? '').matchAll(/\{ key: '([\w-]+)'/g)].map((m) => m[1]);

/** Route to file for every screen under apps/mobile/app: `(group)` folders and `index` are not part of an address. */
export function routeFiles(appDir) {
  const out = new Map();
  for (const file of fs.readdirSync(appDir, { recursive: true }).map((f) => f.split(path.sep).join('/'))) {
    if (!file.endsWith('.tsx') || /(^|\/)[_+]|\.test\.tsx$/.test(file)) continue;
    const parts = file.slice(0, -4).split('/').filter((p) => !p.startsWith('(') && p !== 'index');
    out.set(`/${parts.join('/')}`, file);
  }
  return out;
}

export const hasRoute = (files, route) => {
  const at = route.split('?')[0];
  return [...files.keys()].some((r) => new RegExp(`^${r.replace(/\[\w+\]/g, '[^/]+')}$`).test(at));
};

/** What is wrong with the list of screens, as sentences. */
export function screenProblems(screens, { personas, files }) {
  const out = [];
  const seen = new Set();
  const step = (s) => (typeof s.fill === 'string' && typeof s.value === 'string') || typeof s.click === 'string';
  for (const e of screens) {
    if (seen.has(e.key)) out.push(`${e.key} is listed twice`);
    seen.add(e.key);
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(e.key ?? '')) out.push(`${e.key}: the key is lower case words joined by -`);
    if (!personas.includes(e.persona)) out.push(`${e.key}: no persona ${e.persona}`);
    if (e.from !== undefined && !/^T-\d{4}$/.test(e.from)) out.push(`${e.key}: "from" is a card, T-NNNN`);
    if (e.from === undefined && !hasRoute(files, e.route ?? '')) out.push(`${e.key}: no file under apps/mobile/app for ${e.route}, and no "from" card`);
    if (e.skip !== undefined && !(typeof e.skip === 'string' && e.skip)) out.push(`${e.key}: "skip" says why the seeded data cannot show the screen`);
    if (e.shows !== undefined && !(Array.isArray(e.shows) && e.shows.every((id) => typeof id === 'string'))) out.push(`${e.key}: "shows" lists test ids`);
    if (!e.wait) out.push(`${e.key}: wait names a test id`);
    if (!(e.steps ?? []).every(step)) out.push(`${e.key}: a step is a fill with a value, or a click`);
  }
  return out;
}

export const selectorOf = (id) => (id.endsWith('*') ? `[data-testid^="${id.slice(0, -1)}"]` : `[data-testid="${id}"]`);

// ---------------------------------------------------------------- in the browser

const at = (page, id) => page.locator(selectorOf(id)).first();

/** Signs the persona in with the seeded passkey and leaves the first-time choice if it opens. */
export async function signIn(page, base, persona) {
  await page.goto(`${base}/?persona=${persona}`, { timeout: 180_000 });
  const consents = page.waitForResponse((r) => r.url().includes('/me/consents'), { timeout: 180_000 });
  consents.catch(() => undefined);
  await at(page, 'signin-passkey').click({ timeout: 180_000 });
  await consents;
  if (await at(page, 'intent-skip').waitFor({ timeout: 12_000 }).then(() => true, () => false)) await at(page, 'intent-skip').click();
  await page.waitForTimeout(1500);
}

/** Opens a route inside the app, with no reload, so the in-memory session stays. */
export const openRoute = (page, route) =>
  page.evaluate((to) => {
    history.pushState({}, '', to);
    dispatchEvent(new PopStateEvent('popstate', { state: {} }));
  }, route);

export const testIds = (page) => page.evaluate(() => [...document.querySelectorAll('[data-testid]')].map((el) => el.getAttribute('data-testid')));

export async function runSteps(page, steps = []) {
  for (const s of steps) {
    if (s.fill) await at(page, s.fill).fill(s.value, { timeout: 60_000 });
    else await at(page, s.click).click({ timeout: 60_000 });
  }
}

/**
 * Multiplies the font size and line height of every element that holds text (react-native-web has a fixed font scale).
 * Every size is read before any is written, so a child does not take its parent's enlarged size a second time.
 * A text with its own cap on the phone (`maxFontSizeMultiplier`, which the app writes as `data-font-cap`) stops at it (T-1951).
 */
export const enlargeText = (page, factor) =>
  page.evaluate((by) => {
    const holders = [...document.body.querySelectorAll('*')].filter((el) => el.matches('input, textarea') || [...el.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && n.textContent.trim()));
    const factorOf = (el) => Math.min(by, Number(el.closest('[data-font-cap]')?.getAttribute('data-font-cap')) || by);
    const sizes = holders.map((el) => [el, el.getAttribute('style'), parseFloat(getComputedStyle(el).fontSize), parseFloat(getComputedStyle(el).lineHeight), factorOf(el)]);
    for (const [el, , size, line, factor] of sizes) {
      el.style.fontSize = `${size * factor}px`;
      if (line) el.style.lineHeight = `${line * factor}px`; // `normal` parses as NaN and follows the size by itself
    }
    window.lookRestore = () => sizes.forEach(([el, style]) => (style === null ? el.removeAttribute('style') : el.setAttribute('style', style)));
  }, factor);

export const restoreText = (page) => page.evaluate(() => window.lookRestore?.());

/**
 * The page and everything in it that scrolls. A vertical scroller of react-native-web hides what is too wide for it,
 * so its `scrollWidth` is asked too, not only the page's.
 */
export const scrollBoxes = (page) =>
  page.evaluate(() =>
    [document.documentElement, ...[...document.body.querySelectorAll('*')].filter((el) => !el.matches('input, textarea') && /auto|scroll/.test(`${getComputedStyle(el).overflowX} ${getComputedStyle(el).overflowY}`))].map((el) => ({
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
      hidden: el.scrollHeight - el.clientHeight,
    })),
  );

