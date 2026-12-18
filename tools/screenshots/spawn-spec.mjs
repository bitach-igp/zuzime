// T-1674: how the screenshots stack starts and stops a child process on each platform. Pure: it builds the arguments
// for `spawn` and the plan to stop a child, and runs nothing, so the platform switch is tested on Linux.
//
// Why: on Windows `pnpm` is a shim (`pnpm.cmd`) and node's `spawn` cannot run it without a shell (`spawn pnpm ENOENT`;
// since the CVE-2024-27980 fix `spawn('pnpm.cmd')` without one is refused too). On POSIX each child leads its own process
// group (`detached`) and is stopped by signalling the group (`process.kill(-pid)`); Windows has no groups, so the tree is
// stopped with `taskkill /T`.
//
// T-1689 adds three more helpers the stack needs on Windows: the "run directly" guard, the joined command string for a
// shell spawn (no DEP0190), and the `error` handler of a child.
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

/** Commands that are shims on Windows (run through the shell there); everything else is spawned directly. */
const SHIMS = new Set(['pnpm', 'npx']);
/** A shimmed command and its arguments are fixed constants; the shell only ever sees these characters, none of which cmd.exe reads as syntax. */
const PLAIN = /^[A-Za-z0-9_.:=@/-]+$/;

/**
 * `{ command, args, options }` for `child_process.spawn(command, args, { ...options, cwd, env, stdio })`.
 * win32: a shimmed command (`pnpm`, `npx`) runs with `shell: true`, and only after every argument matches
 * PLAIN (an unexpected character throws instead of reaching cmd.exe); other commands (node's absolute path) run without a
 * shell (it is never interpreted); no `detached` (it opens a console window and there is no group to signal) and `windowsHide`.
 * Elsewhere: no shell, `detached` so the child leads its own process group.
 *
 * T-1689: a shell spawn gets ONE command string (`pnpm exec next dev -p 3100`) and an empty argument array, so Node does not
 * warn that arguments given with `shell: true` are concatenated, not escaped (DEP0190). The string is built only after every
 * argument passed PLAIN, so it is the same words the shell ran before: no quote is added or needed (PLAIN has no space and
 * no character cmd.exe reads), and the directory the child runs in is the `cwd` option, never part of the string, so a path
 * with a space needs no quoting either. A command that is not a shim (node's absolute path) never meets a shell: spawn
 * quotes its path and each argument itself.
 */
export function spawnSpec(platform, command, args) {
  if (!Array.isArray(args)) throw new Error('spawnSpec: args must be an array');
  if (platform !== 'win32') return { command, args, options: { shell: false, detached: true } };
  const shell = SHIMS.has(command);
  if (shell) {
    for (const a of args) if (typeof a !== 'string' || !PLAIN.test(a)) throw new Error(`spawnSpec: the argument ${JSON.stringify(a)} is not a plain token`);
  }
  if (shell) return { command: [command, ...args].join(' '), args: [], options: { shell, detached: false, windowsHide: true } };
  return { command, args, options: { shell, detached: false, windowsHide: true } };
}

/**
 * How to stop a child started with `spawnSpec` and its descendants.
 * win32: `taskkill /pid <pid> /T /F` (the tree, forced; with a shell the pid is cmd.exe's and /T reaches `next` below it).
 * Elsewhere: signal the process group, the negative pid.
 */
export function stopPlan(platform, pid, signal) {
  if (!Number.isInteger(pid) || pid <= 0) throw new Error(`stopPlan: pid ${String(pid)} is not a positive integer`);
  if (platform === 'win32') return { kind: 'taskkill', command: 'taskkill', args: ['/pid', String(pid), '/T', '/F'] };
  return { kind: 'signal', pid: -pid, signal };
}

/**
 * T-1689: is this module the one `node <file>` started? `metaUrl` is the module's `import.meta.url`, `argv1` is
 * `process.argv[1]`. The old check, `import.meta.url === `file://${process.argv[1]}``, is false on Windows (`file:///C:/x/y`
 * against `file://C:\x\y`) and for any path that needs URL escaping (a space). Here argv[1] is turned into a file URL the way Node
 * builds the module's own (`pathToFileURL`, with Windows rules when `windows` is set), also from its real path when it is a link
 * (the loader names the real file), and the two are compared; a Windows path is compared without regard to case.
 * `realpath` and `windows` are parameters so Windows forms are tested on Linux.
 */
export function isRunDirectly(metaUrl, argv1, { windows = process.platform === 'win32', realpath = fs.realpathSync } = {}) {
  if (typeof metaUrl !== 'string' || typeof argv1 !== 'string' || argv1 === '') return false;
  const same = (a, b) => (windows ? a.toLowerCase() === b.toLowerCase() : a === b);
  const candidates = [argv1];
  try {
    const real = realpath(argv1);
    if (typeof real === 'string' && real !== argv1) candidates.push(real);
  } catch { /* a path that cannot be resolved is compared as written */ }
  return candidates.some((p) => same(pathToFileURL(p, { windows }).href, metaUrl));
}

/** T-1689: the one line logged for a child's `error` event: its name and the error code, never the message (it holds a path and the command). */
export function childErrorLine(name, err) {
  const code = err !== null && typeof err === 'object' && typeof err.code === 'string' && /^[A-Z0-9_]{1,40}$/.test(err.code) ? err.code : 'error';
  return `${name} could not start or be signalled (${code})`;
}

/**
 * T-1689: wires the events of a spawned child into its stack entry. `exit` marks it not alive. `error` used to be an
 * unhandled event, which throws in the process that owns the child. It is emitted when the spawn failed (the program is missing
 * or not allowed; the child has no pid and never runs) and when a message or kill sent through the child object failed (the
 * stack signals by pid, so this one is rare). Now it logs `childErrorLine` and calls `onFail(entry)` once so the stack stops the
 * rest. The entry is marked not alive only when the spawn failed (no pid); a child that did start stays alive until its `exit`,
 * or the stop would skip it and leave its tree running. Pure apart from the callbacks it is given.
 */
export function watchChild(entry, child, { log, onFail }) {
  let failed = false;
  child.on('exit', () => { entry.alive = false; });
  child.on('error', (err) => {
    if (child.pid === undefined) entry.alive = false;
    if (failed) return;
    failed = true;
    log(childErrorLine(entry.name, err));
    onFail(entry);
  });
}
