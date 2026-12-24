// T-1958: every screen that can write has a decided way out. A screen that reaches a writing call of the API must be named below, as a
// flow with its own end or as a screen that keeps ordinary back, so a new writing screen fails here until someone decides which it is.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (f: string) => readFileSync(join(root, f), 'utf8');

/** A finished flow here has its own way out: the screen calls `useFlowEnd`. */
const ENDS = [
  // T-1957
  '(auth)/kyc', 'pay/confirm', 'pay/request', 'pay/split',
  // T-1958
  'fund/add-money', 'convert/index', 'payout/new:payout/[id]', 'card/activate', 'card/lost', 'card/physical', 'settings/close', 'club/esim:club/esim/install', 'funder/invite',
];

/** A screen that writes and keeps ordinary back: it is a step, ends on a list, stays where it is or empties its form. */
const ORDINARY_BACK = [
  // Steps of the pay flow, the pay screens and the request inbox (T-1957).
  'pay/index', 'pay/recipient', 'pay/amount', 'pay/inbox',
  // T-1757: a button in a list, which opens the amount step.
  'pay/invites',
  // Named by T-1958.
  'fund/auto-reload', 'pay/request-link', 'funder/link-invite', 'help/case', 'settings/notifications', 'settings/name', 'settings/currency',
  'settings/appearance', 'per-diem/fee-authorization', 'settings/assistants/proposal', 'connect/[id]', '(auth)/invite', '(auth)/join', '(auth)/link',
  // Switches, buttons in place and lists.
  'card/index', 'card/controls', 'funder/controls', 'funder/billing', 'funder/family', 'per-diem/index', 'settings/assistants/index',
  'settings/funding-details', 'settings/funding-links', 'settings/sign-in-methods', 'settings/passkeys', 'settings/qualification', 'settings/referral', 'settings/profile', 'help/cases', 'funder/plans',
  // A held payment is cancelled in place (T-1749).
  'wallet/transaction',
  // Signing in, what is owed before the app and signing out (T-1743): the guard moves the member on.
  '(auth)/sign-in', '(auth)/consent', '(auth)/profile', 'settings/index',
];

/** No writing button of its own: it reaches a write only through a module it shares with a screen above. */
const SHARED_MODULE_ONLY = [
  '(tabs)/home', 'club/esim/usage', 'funder/member', 'help/index', 'intent', 'pay/qr', 'pay/who', 'payout/index', 'settings/legal',
  'wallet/index',
];

/**
 * T-1943: the header's back waits while the screen says `writing`. A writing screen says so, or is named here with the reason it need
 * not. A name with `blocked` holds through its flow end instead.
 */
const HOLDS_BY_FLOW_END = ['pay/confirm', 'convert/index', 'card/lost', 'club/esim'];
const NEVER_HOLDS = [
  // No header back: a tab's first screen, or an (auth) screen.
  'pay/index', 'card/index', '(auth)/sign-in', '(auth)/consent', '(auth)/profile', '(auth)/invite', '(auth)/join', '(auth)/link',
  // Signing out clears the phone in the same tap and waits for nothing (T-1743).
  'settings/index',
  // The identity check goes Home as its own buttons do (T-1957).
  '(auth)/kyc',
  // Its writes are made on other screens.
  'pay/amount', 'club/esim/install',
];

/** The operations of `sdkApi` that are not a read: the method names the models call on their `api` or `deps`. */
function writing(): Set<string> {
  const source = read('src/api.ts');
  const body = source.slice(source.indexOf('export function sdkApi('), source.indexOf('/** True for an `ApiError`'));
  const names = new Set<string>();
  for (const method of body.split(/\n {6}(?=\w+:)/).slice(1)) {
    const operation = method.split(/\n {4}\S/)[0]!;
    if (/\.(post|patch|delete)\(|closeSendKey\(|startSend\(/.test(operation)) names.add(/^\w+/.exec(operation)![0]);
  }
  return names;
}

const WRITES = writing();
// `deps.group.method(`, `api.group.method(` or `deps.method(` handed on as a function.
const CALL = /\b(?:deps|api)(?:\.\w+)?\.(\w+)\b/g;

/** The screen and every module of the app it imports, outside the shared components and the API itself. */
function modules(file: string, seen = new Set<string>()): Set<string> {
  if (seen.has(file)) return seen;
  seen.add(file);
  for (const [, from] of read(file).matchAll(/^import (?!type )[^;]*?from '(\.[^']+)';/gm)) {
    const next = relative(root, resolve(root, dirname(file), from!)).replace(/\\/g, '/');
    if (/^(app\/|src\/consent\.ts)/.test(next) && existsSync(join(root, next))) modules(next, seen);
  }
  return seen;
}

const writesFrom = (file: string) => [...modules(file)].some((f) => [...read(f).matchAll(CALL)].some((m) => WRITES.has(m[1]!)));

const walk = (dir: string): string[] => readdirSync(join(root, dir), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(`${dir}/${e.name}`) : [`${dir}/${e.name}`]));
const screens = walk('app')
  .filter((f) => f.endsWith('.tsx') && !f.endsWith('.test.tsx') && !/(^|\/)_layout\.tsx$/.test(f) && /export default/.test(read(f)))
  .map((f) => f.slice('app/'.length, -'.tsx'.length));
/** `a:b` is a flow that starts on screen `a` and ends on screen `b`. */
const listed = [...ENDS.flatMap((e) => e.split(':')), ...ORDINARY_BACK, ...SHARED_MODULE_ONLY];

describe('every writing screen has a decided way out (T-1958)', () => {
  it('the writing operations are read from sdkApi', () => {
    for (const name of ['send', 'createLoad', 'convert', 'create', 'setStatus', 'updateControls', 'activate', 'orderPhysical', 'replaceVirtual', 'close', 'createAddonOrder', 'invite', 'cancelMembership', 'set', 'record']) expect(WRITES, name).toContain(name);
    for (const name of ['listCards', 'getCard', 'listAccounts', 'members', 'memberships', 'getUsage']) expect(WRITES, name).not.toContain(name);
    expect(screens.length).toBeGreaterThanOrEqual(50);
  });

  it('each screen that reaches one is in a list', () => {
    expect(screens.filter((s) => writesFrom(`app/${s}.tsx`) && !listed.includes(s))).toEqual([]);
  });

  it('the lists hold only screens that exist and write, each once', () => {
    expect(listed.filter((s) => !screens.includes(s))).toEqual([]);
    expect(listed.filter((s) => !writesFrom(`app/${s}.tsx`))).toEqual([]);
    expect(listed.filter((s, i) => listed.indexOf(s) !== i)).toEqual([]);
  });

  it('each writing screen with a back button says when its write is out (T-1943)', () => {
    // `card/index` has no back button, yet shares its model; `(auth)/profile` draws Settings' profile screen too.
    const drawnBy = (s: string) => [...modules(`app/${s}.tsx`)].filter((f) => f.endsWith('.tsx'));
    const all = [...new Set([...ENDS.flatMap((e) => e.split(':')), ...ORDINARY_BACK])];
    const says = (s: string) => drawnBy(s).some((f) => /<Screen\b[^\n]*?\swriting=\{|\n\s+writing=\{/.test(read(f)));
    expect(all.filter((s) => !HOLDS_BY_FLOW_END.includes(s) && !NEVER_HOLDS.includes(s) && !says(s))).toEqual([]);
    expect(HOLDS_BY_FLOW_END.filter((s) => !/useFlowEnd\([^\n]*blocked: true/.test(read(`app/${s}.tsx`)))).toEqual([]);
    expect([...HOLDS_BY_FLOW_END, ...NEVER_HOLDS].filter((s) => !all.includes(s))).toEqual([]);
  });

  it('each flow with an end asks for it on its last screen', () => {
    expect(ENDS.map((e) => e.split(':').pop()!).filter((s) => !/\buseFlowEnd\(/.test(read(`app/${s}.tsx`)))).toEqual([]);
  });
});
