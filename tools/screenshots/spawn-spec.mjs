// T-1674: how the screenshots stack starts and stops a child process on each platform. Pure: it builds the arguments
// for `spawn` and the plan to stop a child, and runs nothing, so the platform switch is tested on Linux.
//
// Why: on Windows `pnpm` is a shim (`pnpm.cmd`) and node's `spawn` cannot run it without a shell (`spawn pnpm ENOENT`;
// since the CVE-2024-27980 fix `spawn('pnpm.cmd')` without one is refused too). On POSIX each child leads its own process
// group (`detached`) and is stopped by signalling the group (`process.kill(-pid)`); Windows has no groups, so the tree is
// stopped with `taskkill /T`.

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
 */
export function spawnSpec(platform, command, args) {
  if (!Array.isArray(args)) throw new Error('spawnSpec: args must be an array');
  if (platform !== 'win32') return { command, args, options: { shell: false, detached: true } };
  const shell = SHIMS.has(command);
  if (shell) {
    for (const a of args) if (typeof a !== 'string' || !PLAIN.test(a)) throw new Error(`spawnSpec: the argument ${JSON.stringify(a)} is not a plain token`);
  }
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
