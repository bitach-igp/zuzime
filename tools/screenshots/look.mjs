// Pictures of the member app's screens in any mix of mode, language, width and text size, to hold beside the design
// (design/approved.png) (T-1940). docs/setup/screenshots.md, "Checking a screen against the design".
//
//   node tools/screenshots/look.mjs --out <dir> [--screens home,settings] [--modes light,dark] [--locales en,he]
//                                   [--widths 390,320] [--text 1,2] [--full] [--attach]
//
// It starts stack.mjs's stack and stops it; --attach uses one already up. The pictures go outside the repository.
import path from 'node:path';
import { demoRequire, ROOT } from './lib.mjs';
import { loadScreens, parseArgs, routeFiles } from './look-lib.mjs';
import { run } from './look-run.mjs';
import { PORTS, startStack, URLS } from './stack.mjs';

const screens = loadScreens();
const opts = parseArgs(process.argv.slice(2), { keys: screens.map((s) => s.key), root: ROOT });
const { chromium } = demoRequire('@playwright/test');

process.exit(
  await run({
    opts,
    screens,
    files: routeFiles(path.join(ROOT, 'apps/mobile/app')),
    startStack,
    ports: Object.values(PORTS),
    lockPort: PORTS.ready - 1,
    urls: URLS,
    launch: (options) => chromium.launch(options),
    proc: process,
    log: (line) => process.stdout.write(`${line}\n`),
    warn: (line) => process.stderr.write(`${line}\n`),
  }),
);
