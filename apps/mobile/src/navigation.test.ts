// T-1266: the tab bar shows Card, Club and Pay only while something behind them is on; Home and Help always.
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { APP_LINK_PATHS, LINK_HOST, systemPathFor } from './deep-links.ts';
import { activeTab, backParent, isTabRoot, memoryRouter, TABS, visibleTabs } from './navigation.ts';
import { NOTICE_ROUTES } from './notice-routes.ts';
import { ICONS } from './components/icons.generated.ts';
import type { CapabilityState, ServiceStatus } from './api.ts';

const status = (o: Partial<Record<'card' | 'fx' | 'p2p' | 'payouts' | 'wallet', CapabilityState>> = {}): ServiceStatus => ({ capabilities: { card: 'off', fx: 'off', p2p: 'off', payouts: 'off', wallet: 'off', ...o }, features: { 'growth.referral': false } });
const keys = (i: Parameters<typeof visibleTabs>[0]) => visibleTabs(i).map((t) => t.key);
const off = { status: status(), features: {}, requestLinkOn: false, inviteOn: false };

describe('finish (T-1957)', () => {
  it('goes to the screen and leaves nothing behind it', () => {
    const r = memoryRouter('/pay');
    r.push('/pay/amount');
    r.push('/pay/confirm');
    r.finish('/(tabs)/home');
    expect(r.history).toEqual(['/(tabs)/home']);
    r.back();
    expect(r.current()).toBe('/(tabs)/home');
  });
});

// T-1943 (TST-UX-001): which screens have a back button, and where it leads with nothing behind.
describe('the way back of each kind of route', () => {
  const HOME = '/(tabs)/home';
  it.each([
    ['(tabs)/home', undefined], ['card', undefined], ['club', undefined], ['pay', undefined], ['help', undefined],
    ['pay/amount', '/pay'], ['pay/confirm', '/pay'], ['card/controls', '/card'], ['club/esim', '/club'], ['club/esim/install', '/club'], ['help/case', '/help'],
    ['settings', HOME], ['settings/name', HOME], ['settings/assistants/proposal', HOME], ['fund/add-money', HOME], ['wallet/transaction', HOME], ['payout/[id]', HOME],
    ['connect/[id]', HOME],
    ['(auth)/kyc', HOME], ['(auth)/sign-in', undefined], ['(auth)/consent', undefined], ['(auth)/profile', undefined], ['(auth)/invite', undefined], ['(auth)/join', undefined], ['(auth)/link', undefined],
    ['intent', undefined], ['+not-found', undefined], ['', undefined],
  ])('%s: %s', (route, parent) => {
    const segments = route ? route.split('/') : [];
    expect(backParent(segments, true)).toBe(parent);
    expect(backParent(segments, false)).toBeUndefined();
  });

  it('the emergency screen leads to sign-in signed out and to Help signed in (T-2137)', () => {
    expect(backParent(['help', 'emergency'], false)).toBe('/(auth)/sign-in');
    expect(backParent(['help', 'emergency'], true)).toBe('/help');
    for (const segments of [['help'], ['help', 'cases'], ['help', 'case'], ['help', 'emergency', 'more'], ['emergency']]) expect(backParent(segments, false), segments.join('/')).toBeUndefined();
  });

  it('only the five first screens are tab roots', () => {
    expect(TABS.map((t) => isTabRoot(t.key === 'home' ? ['(tabs)', 'home'] : [t.root]))).toEqual([true, true, true, true, true]);
    for (const route of ['pay/amount', 'card/controls', 'club/esim', 'help/cases', 'wallet', 'settings', '(auth)/kyc']) expect(isTabRoot(route.split('/')), route).toBe(false);
  });

  it('/settings belongs to no tab, and leads back to Home (T-1945)', () => {
    expect(activeTab(['settings'])).toBeUndefined();
    expect(backParent(['settings'], true)).toBe('/(tabs)/home');
  });

  it('memoryRouter says whether anything is behind', () => {
    const r = memoryRouter('/pay');
    expect(r.canGoBack()).toBe(false);
    r.push('/pay/amount');
    expect(r.canGoBack()).toBe(true);
    r.back();
    expect(r.canGoBack()).toBe(false);
  });
});

describe('visibleTabs', () => {
  it('with everything off, only Home and Help', () => {
    expect(keys(off)).toEqual(['home', 'help']);
  });

  it('Card follows the card capability: ok and degraded keep it, off hides it', () => {
    expect(keys({ ...off, status: status({ card: 'ok' }) })).toEqual(['home', 'card', 'help']);
    expect(keys({ ...off, status: status({ card: 'degraded' }) })).toEqual(['home', 'card', 'help']);
    expect(keys({ ...off, status: status({ wallet: 'ok', fx: 'ok' }) })).toEqual(['home', 'help']);
  });

  it('Pay stays for p2p, the request-link probe or the invite probe, each alone', () => {
    expect(keys({ ...off, status: status({ p2p: 'ok' }) })).toEqual(['home', 'pay', 'help']);
    expect(keys({ ...off, status: status({ p2p: 'degraded' }) })).toEqual(['home', 'pay', 'help']);
    expect(keys({ ...off, requestLinkOn: true })).toEqual(['home', 'pay', 'help']);
    expect(keys({ ...off, inviteOn: true })).toEqual(['home', 'pay', 'help']);
  });

  it('Club shows while any add-on flag is true, and only true counts', () => {
    for (const flag of ['esim.airalo', 'esim.holafly', 'insurance.coverGenius', 'concierge.partner']) {
      expect(keys({ ...off, features: { [flag]: true } })).toEqual(['home', 'club', 'help']);
    }
    expect(keys({ ...off, features: { 'esim.airalo': false, 'phase1.requestLink': true, 'card.virtual': true } })).toEqual(['home', 'help']);
  });

  it('each tab has its own icon and the active one of it (T-1939)', () => {
    expect(TABS.map((t) => t.icon)).toEqual(TABS.map((t) => `tab-${t.key}`));
    for (const t of TABS) expect([ICONS[t.icon], ICONS[`${t.icon}-active`]].every(Boolean)).toBe(true);
  });

  it('keeps TABS order when everything is on', () => {
    expect(keys({ status: status({ card: 'ok', p2p: 'ok' }), features: { 'esim.airalo': true }, requestLinkOn: true, inviteOn: true })).toEqual(['home', 'card', 'club', 'pay', 'help']);
  });

  it('fails closed: unknown status, missing features and unread probes leave Home and Help', () => {
    expect(keys({ status: undefined, features: undefined, requestLinkOn: false, inviteOn: false })).toEqual(['home', 'help']);
    expect(keys({ status: undefined, features: { 'esim.airalo': true }, requestLinkOn: false, inviteOn: false })).toEqual(['home', 'club', 'help']);
    expect(keys({ status: status({ card: 'ok' }), features: undefined, requestLinkOn: false, inviteOn: false })).toEqual(['home', 'card', 'help']);
  });
});

// T-1713: every navigation literal in the app resolves to a route file under `app/`. The scan reads the
// non-test sources once (comments and regex literals blanked, string text blanked before an anchor is
// looked for, so neither a comment nor a string that talks about `router.push(` counts), takes the
// literal after each anchor, and matches it against the route files by the expo-router file rules. A target that reaches
// `router.push` through a helper's return value (`href(await afterRecipient(), ...)`) is not a literal at the call and is not read.
type Masked = { code: string; bare: string; recovered: number };

/** Blanks comments and regex literals in `code`, and the text of every string and template in `bare` (delimiters and `${ }` code stay). */
function maskSource(src: string): Masked {
  const code = src.split('');
  const bare = src.split('');
  let recovered = 0;
  const blank = (arr: string[], from: number, to: number): void => {
    for (let k = from; k < to; k++) if (arr[k] !== '\n') arr[k] = ' ';
  };
  const isWord = (c: string | undefined): boolean => c !== undefined && /[\w$]/.test(c);
  const scanString = (start: number): number => {
    const q = src[start]!;
    let i = start + 1;
    while (i < src.length && src[i] !== q) {
      if (src[i] === '\\') i++;
      else if (src[i] === '\n') {
        recovered++; // JSX text with a lone quote: end the string at the line, do not swallow the file
        break;
      }
      i++;
    }
    blank(bare, start + 1, i);
    return Math.min(i + 1, src.length);
  };
  // Scans code from `start` and returns the index after it ends: at a `}` that closes a `${` when `inTemplate`, else at the end.
  const scanCode = (start: number, inTemplate: boolean): number => {
    let i = start;
    let depth = 0;
    let prev = '';
    while (i < src.length) {
      const c = src[i]!;
      const n = src[i + 1];
      if (c === '/' && n === '/') {
        const end = src.indexOf('\n', i);
        const to = end < 0 ? src.length : end;
        blank(code, i, to);
        blank(bare, i, to);
        i = to;
      } else if (c === '/' && n === '*') {
        const end = src.indexOf('*/', i + 2);
        const to = end < 0 ? src.length : end + 2;
        blank(code, i, to);
        blank(bare, i, to);
        i = to;
      } else if (
        c === '/' &&
        !(prev === '}' && n === '>') && // `prop={x} />` closes a JSX tag
        (prev === '' || '(,=:[!&|?{};'.includes(prev) || /\breturn$|=>$/.test(src.slice(Math.max(0, i - 8), i).trimEnd()))
      ) {
        let j = i + 1;
        let inClass = false;
        while (j < src.length && src[j] !== '\n' && (inClass || src[j] !== '/')) {
          if (src[j] === '\\') j++;
          else if (src[j] === '[') inClass = true;
          else if (src[j] === ']') inClass = false;
          j++;
        }
        j++;
        while (isWord(src[j])) j++;
        blank(code, i, j);
        blank(bare, i, j);
        i = j;
        prev = ')';
      } else if (c === "'" || c === '"') {
        i = scanString(i);
        prev = c;
      } else if (c === '`') {
        let j = i + 1;
        while (j < src.length && src[j] !== '`') {
          if (src[j] === '\\') {
            blank(bare, j, j + 2);
            j += 2;
          } else if (src[j] === '$' && src[j + 1] === '{') {
            j = scanCode(j + 2, true);
          } else {
            blank(bare, j, j + 1);
            j++;
          }
        }
        i = j + 1;
        prev = '`';
      } else if (c === '{') {
        depth++;
        prev = c;
        i++;
      } else if (c === '}') {
        if (inTemplate && depth === 0) return i + 1;
        depth--;
        prev = c;
        i++;
      } else {
        if (!/\s/.test(c)) prev = c;
        i++;
      }
    }
    return i;
  };
  scanCode(0, false);
  return { code: code.join(''), bare: bare.join(''), recovered };
}

interface NavLiteral {
  /** The path part of the literal (query and hash cut off), or its static prefix when `dynamic`. */
  path: string;
  /** The literal ran into a `${ }` before any `?`: only the prefix is known. */
  dynamic: boolean;
  anchor: string;
  line: number;
}

const QUOTE = '[\'"`]';
// Each anchor is found in the string-blanked text and must be followed by a quote; the literal is read from the code text.
// `pathOnly` anchors (a ternary branch, a return value) are everywhere in code, so only a literal that starts with `/` counts.
const ANCHORS: readonly { name: string; re: RegExp; pathOnly?: true }[] = [
  { name: 'router call', re: new RegExp(`\\brouter\\s*\\.\\s*(?:push|replace|navigate|dismissTo)\\s*\\(\\s*(?=${QUOTE})`, 'g') },
  { name: 'href()', re: new RegExp(`\\bhref\\s*\\(\\s*(?=${QUOTE})`, 'g') },
  { name: 'href prop', re: new RegExp(`\\b\\w*[hH]ref\\s*[=:]\\s*\\{?\\s*(?=${QUOTE})`, 'g') },
  { name: 'href fallback', re: new RegExp(`\\b\\w*[hH]ref\\s*\\?\\?\\s*(?=${QUOTE})`, 'g') },
  { name: '_HREF constant', re: new RegExp(`\\b[A-Z][A-Z0-9_]*_HREF\\b(?:\\s*:[^=\\n]+)?\\s*=\\s*(?=${QUOTE})`, 'g') },
  // `cond ? '/a' : '/b'`: the branch after `?` and the branch after the `:` that pairs with it (`?.`, `??` and `?:` do not start one).
  { name: 'ternary', re: new RegExp(`(?<!\\?)\\?(?![.?:])\\s*(?=${QUOTE})`, 'g'), pathOnly: true },
  { name: 'ternary', re: new RegExp(`(?<!\\?)\\?(?![.?:])[^?:;\\n]*[^?:;\\s]\\s*:\\s*(?=${QUOTE})`, 'g'), pathOnly: true },
  { name: 'return value', re: new RegExp(`(?:\\breturn\\b|=>)\\s*(?=${QUOTE})`, 'g'), pathOnly: true },
];
// `X_ROUTES = { kind: '/path' }`: every string value of the object.
const ROUTE_TABLE = /\b[A-Z][A-Z0-9_]*_ROUTES\b(?:\s*:[^=\n]+)?\s*=\s*(?=\{)/g;
const EXTERNAL = /^[a-z][a-z0-9+.-]*:/i;

function readLiteral(code: string, at: number): { text: string; dynamic: boolean } {
  const q = code[at]!;
  let i = at + 1;
  let text = '';
  while (i < code.length && code[i] !== q) {
    if (code[i] === '\\') {
      text += code[i + 1] ?? '';
      i += 2;
    } else if (q === '`' && code[i] === '$' && code[i + 1] === '{') {
      return { text, dynamic: true };
    } else if (code[i] === '\n' && q !== '`') {
      break;
    } else {
      text += code[i];
      i++;
    }
  }
  return { text, dynamic: false };
}

function scanNavLiterals(src: string): { literals: NavLiteral[]; skipped: number; recovered: number } {
  const { code, bare, recovered } = maskSource(src);
  const lineOf = (at: number): number => src.slice(0, at).split('\n').length;
  const literals: NavLiteral[] = [];
  let skipped = 0;
  const take = (at: number, anchor: string, pathOnly = false): void => {
    const lit = readLiteral(code, at);
    if (pathOnly && !lit.text.startsWith('/')) return;
    if (EXTERNAL.test(lit.text)) {
      skipped++;
      return;
    }
    const cut = lit.text.search(/[?#]/);
    const path = cut < 0 ? lit.text : lit.text.slice(0, cut);
    // A literal that is only `${ ... }` or only a query holds no path of its own: the constant it uses is scanned where it is defined.
    if (path === '' && (lit.dynamic || cut >= 0)) {
      skipped++;
      return;
    }
    literals.push({ path, dynamic: lit.dynamic && cut < 0, anchor, line: lineOf(at) });
  };
  for (const { name, re, pathOnly } of ANCHORS) {
    for (const m of bare.matchAll(re)) take(m.index + m[0].length, name, pathOnly === true);
  }
  for (const m of bare.matchAll(ROUTE_TABLE)) {
    const open = m.index + m[0].length;
    let depth = 0;
    let close = open;
    for (; close < bare.length; close++) {
      if (bare[close] === '{') depth++;
      else if (bare[close] === '}' && --depth === 0) break;
    }
    for (const v of bare.slice(open, close).matchAll(new RegExp(`:\\s*(?=${QUOTE})`, 'g'))) take(open + v.index + v[0].length, '_ROUTES table');
  }
  return { literals, skipped, recovered };
}

/** The route table of an `app/` tree: the files that can be a target, as segment lists (groups kept, `index` dropped). */
function routeSegments(relFiles: readonly string[]): string[][] {
  const out: string[][] = [];
  for (const rel of relFiles) {
    const parts = rel.replace(/\\/g, '/').split('/');
    // `foo.web.tsx` and `foo.native.tsx` are the platform variants of the route `foo`: one route, not a `foo.web` segment.
    const file = parts.pop()!.replace(/\.(?:[jt]sx?)$/, '').replace(/\.(?:web|native|ios|android)$/, '');
    if (file.startsWith('_layout') || file.startsWith('+')) continue; // layouts and +native-intent, +not-found, +html are not targets
    const seg = file === 'index' ? parts : [...parts, file];
    if (!out.some((o) => o.join('/') === seg.join('/'))) out.push(seg);
  }
  return out;
}

/** A source file of the scan: a script that is not a test file. */
const isScanned = (f: string): boolean => /\.[jt]sx?$/.test(f) && !/\.test\.[jt]sx?$/.test(f);

/** A route file has a default export: `export default`, `export { default } from`, `export { x as default }` (comments and strings already blanked). */
const hasDefaultExport = (bare: string): boolean =>
  /^\s*export\s+default\b/m.test(bare) || /^\s*export\s*\{[^}]*(?:\{|,|\bas)?\s*\bdefault\b[^}]*\}/m.test(bare);

const isGroup = (s: string): boolean => /^\(.+\)$/.test(s);

/** One route against one target: a group in the route may be left out of the target, one in the target must be the route's next group; `[x]` takes one segment, `[...x]` the rest. */
function matches(route: readonly string[], target: readonly string[], prefix: boolean): boolean {
  if (route.length === 0) return target.length === 0 && !prefix;
  const [r, ...rest] = route as [string, ...string[]];
  if (target.length === 0) return prefix ? route.some((x) => !isGroup(x)) : route.every(isGroup);
  const [t, ...more] = target as [string, ...string[]];
  if (isGroup(r)) return (t === r && matches(rest, more, prefix)) || (!isGroup(t) && matches(rest, target, prefix));
  if (/^\[\.\.\..+\]$/.test(r)) return !isGroup(t) && rest.length === 0;
  if (isGroup(t)) return false;
  if (/^\[.+\]$/.test(r) || r === t) return matches(rest, more, prefix);
  return false;
}

function resolves(routes: readonly (readonly string[])[], lit: Pick<NavLiteral, 'path' | 'dynamic'>): boolean {
  const segs = lit.path.split('/').filter((s) => s !== '');
  // A dynamic tail (`/a/${x}`) leaves the last segment open: only the whole segments before it are checked.
  const target = lit.dynamic && !lit.path.endsWith('/') ? segs.slice(0, -1) : segs;
  return routes.some((r) => matches(r, target, lit.dynamic));
}

describe('route targets (T-1713): scanner and resolver on inline samples', () => {
  const scan = (s: string) => scanNavLiterals(s).literals.map((l) => l.path);
  const routes = routeSegments(['(auth)/sign-in.tsx', '(auth)/_layout.tsx', '(tabs)/home.tsx', 'index.tsx', 'card/index.tsx', 'card/lost.tsx', 'connect/[id].tsx', 'club/esim.tsx', 'club/esim/usage.tsx', '+native-intent.tsx', 'pay/pay.model.test.ts', 'docs/[...rest].tsx']);

  it('finds the five anchors and the route table, with the query cut off', () => {
    const src = [
      "router.push('/card/lost?x=1');",
      "deps.router.replace(`/club/esim`);",
      "const a = href('/pay/who', { a: '1' });",
      "<Link href=\"/help\" />; const t = { href: '/club' };",
      "const o = deps.kycHref ?? '/kyc';",
      "export const FOO_HREF = '/settings/x';",
      "export const ADDON_ROUTES: Readonly<Record<K, string>> = { a: '/club/esim', b: '/help' };",
    ].join('\n');
    expect(scan(src).sort()).toEqual(['/card/lost', '/club', '/club/esim', '/club/esim', '/help', '/help', '/kyc', '/pay/who', '/settings/x'].sort());
  });

  it('does not match inside a comment, a string or a regex literal', () => {
    const src = [
      "// router.push('/in-line-comment')",
      "/* router.push('/in-block') and href: '/in-block-2' */",
      "const s = \"router.push('/in-string')\";",
      "const t = 'text with // and href: \\'/x\\'';",
      "const r = /router\\.push\\('\\/x'\\)\\//;",
      "router.push('/real'); // router.replace('/trailing-comment')",
    ].join('\n');
    const out = scanNavLiterals(src);
    expect(out.literals.map((l) => l.path)).toEqual(['/real']);
    expect(out.recovered).toBe(0);
  });

  it('keeps line numbers, skips external links and bare queries, and keeps a template prefix', () => {
    const out = scanNavLiterals("\nconst a = { href: 'https://example.invalid/x' };\nrouter.push(`${CONSENT_HREF}?returnTo=1`);\nrouter.push(`/wallet/${id}`);\nrouter.push('/card');");
    expect(out.literals).toEqual([
      { path: '/wallet/', dynamic: true, anchor: 'router call', line: 4 },
      { path: '/card', dynamic: false, anchor: 'router call', line: 5 },
    ]);
    expect(out.skipped).toBe(2);
  });

  it('routes: groups are not part of the path, layouts, test files and +files are not targets, index is its directory', () => {
    const ok = (p: string, dynamic = false) => resolves(routes, { path: p, dynamic });
    expect(['/sign-in', '/(auth)/sign-in', '/home', '/(tabs)/home', '/', '/card', '/card/lost', '/club/esim', '/club/esim/usage', '/connect/abc', '/connect/[id]', '/docs/a/b'].filter((p) => !ok(p))).toEqual([]);
    expect(['/(tabs)/sign-in', '/(nope)/home', '/_layout', '/(auth)/_layout', '/native-intent', '/+native-intent', '/club/insurance', '/card/lost/x', '/pay/pay.model', '/connect', '/connect/a/b', '/club'].filter((p) => ok(p))).toEqual([]);
    expect(ok('/connect/', true)).toBe(true);
    expect(ok('/club/esim/', true)).toBe(true);
    expect(ok('/card/lost/', true)).toBe(false);
    expect(ok('/nothing/', true)).toBe(false);
  });
});

describe('route targets (T-1718): scanner hardening on inline samples', () => {
  const scan = (s: string) => scanNavLiterals(s).literals.map((l) => l.path);

  it('a `/` after `}` that closes a JSX tag is not a regex start, and does not hide a literal on the same line', () => {
    const out = scanNavLiterals("const a = <X prop={x} />;\nrouter.push('/after-tag');\nconst half = 1 / 2;");
    expect(out.literals.map((l) => l.path)).toEqual(['/after-tag']);
    expect(out.recovered).toBe(0);
    expect(scan("const b = <X prop={x} /> ; router.push('/same-line'); const c = {a: 1}.a / 2; router.push('/same-line-2');")).toEqual(['/same-line', '/same-line-2']);
  });

  it('a regex literal right after `=>` is blanked, a division after `)` is not', () => {
    expect(scan("const f = (s) => /href: '\\/x'/.test(s);\nrouter.push('/real');")).toEqual(['/real']);
    expect(scan("const g = (a) => a / 2;\nrouter.push('/after-division');")).toEqual(['/after-division']);
    expect(scan("const h = () => (a) / 2 + b / 3;\nrouter.push('/two-divisions');")).toEqual(['/two-divisions']);
  });

  it('finds a literal in either branch of a ternary, and a return value, when it is a path', () => {
    const src = [
      "router.replace(iccid ? href('/club/esim/usage', { iccid }) : '/club');",
      "router.push(ok ? '/pay/who' : '/pay/amount');",
      "function a() { return '/help'; }",
      "const b = () => '/card';",
      "const c = flag ? 'not a path' : 'x';",
      "type T = { a?: '/typed' | '/also' };",
      "function d() { return 'text'; }",
    ].join('\n');
    expect(scan(src).sort()).toEqual(['/card', '/club', '/club/esim/usage', '/help', '/pay/amount', '/pay/who']);
    expect(scanNavLiterals(src).literals.filter((l) => l.anchor === 'ternary').map((l) => l.path).sort()).toEqual(['/club', '/pay/amount', '/pay/who']);
    expect(scan("a ? b?.c : d;\nconst e = x ?? '/nullish';")).toEqual([]);
  });

  it('a ternary or return literal inside a comment or a string is not read', () => {
    expect(scan("// router.push(a ? '/c1' : '/c2');\nconst s = \"return '/in-string'\";")).toEqual([]);
  });

  it('route files: a platform suffix is dropped, `.js` and `.jsx` count, re-exports of default count', () => {
    expect(routeSegments(['foo.web.tsx', 'bar.native.ts', 'baz.ios.tsx', 'qux.android.jsx', 'legacy.js', 'dir/leaf.web.js', 'plain.tsx'])).toEqual([['foo'], ['bar'], ['baz'], ['qux'], ['legacy'], ['dir', 'leaf'], ['plain']]);
    expect(routeSegments(['foo.web.tsx', 'foo.tsx']).filter((s) => s.join('/') === 'foo')).toHaveLength(1);
    const isRoute = (src: string) => hasDefaultExport(maskSource(src).bare);
    expect(isRoute('export default function A() {}')).toBe(true);
    expect(isRoute("export { default } from './impl';")).toBe(true);
    expect(isRoute("export { default, x } from './impl';")).toBe(true);
    expect(isRoute("export { Screen as default } from './impl';")).toBe(true);
    expect(isRoute('const A = 1;\nexport { A as default };')).toBe(true);
    expect(isRoute("export { other } from './impl';")).toBe(false);
    expect(isRoute("// export { default } from './impl';\nexport const x = 1;")).toBe(false);
    expect(isRoute("const s = 'export default';")).toBe(false);
  });

  it('a script is a source file for the tree: `.js` and `.jsx` as well as `.ts` and `.tsx`, never a test file', () => {
    const src = ['a.ts', 'b.tsx', 'c.js', 'd.jsx', 'e.test.ts', 'f.test.js', 'g.md', 'h.json'].filter(isScanned);
    expect(src).toEqual(['a.ts', 'b.tsx', 'c.js', 'd.jsx']);
  });
});

// Targets that are known not to resolve today. A listed target must STILL be unresolvable: fixing the gap (adding the route, or
// pointing the literal at one that exists) fails the test below until the entry is removed, so the list can only shrink.
// The tree holds 97 literals in 132 sources and 59 screens; the floors leave room to delete some, not for a scan that reads nothing.
const NAV_LITERALS_MIN = 70;
// Each entry names the file that holds the literal and why it does not resolve. A new entry is a code change in this list AND in PINNED_GAPS below.
const KNOWN_GAP_ENTRIES: readonly { path: string; file: string; reason: string }[] = [
  { path: '/club/insurance', file: 'app/club/hub.model.ts', reason: 'the Club hub insurance tile has no screen yet; it sits behind insurance.coverGenius' },
];
const KNOWN_GAPS: readonly string[] = KNOWN_GAP_ENTRIES.map((g) => g.path);
// The gap list only shrinks (T-1718): its exact content is pinned here, so adding an entry fails this pin until the pin is edited too, which review sees.
const PINNED_GAPS: readonly string[] = ['/club/insurance'];

describe('route targets (T-1713): every navigation literal in apps/mobile resolves to a route file', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]));
  const sources = ['app', 'src'].flatMap((d) => walk(join(root, d)).map((f) => relative(root, f).replace(/\\/g, '/')));
  const read = new Map(sources.filter(isScanned).map((f) => [f, readFileSync(join(root, f), 'utf8')] as const));
  // A route file is a script under app/ with a default export (the `*.model.ts` and `*.test.*` files beside the screens are not routes).
  const routeFiles = [...read].filter(([f, text]) => f.startsWith('app/') && hasDefaultExport(maskSource(text).bare)).map(([f]) => f.slice('app/'.length));
  const routes = routeSegments(routeFiles);
  const found = [...read].flatMap(([file, text]) => {
    const out = scanNavLiterals(text);
    return out.literals.map((l) => ({ ...l, file }));
  });
  const unresolved = found.filter((l) => !resolves(routes, l));
  const gapSet = new Set(KNOWN_GAPS);

  it('the scan is not vacuous: sources, route files and literals were found', () => {
    expect(read.size).toBeGreaterThanOrEqual(100);
    expect(routeFiles.length).toBeGreaterThanOrEqual(45);
    expect(found.length).toBeGreaterThanOrEqual(NAV_LITERALS_MIN);
    for (const a of ANCHORS.map((x) => x.name).concat('_ROUTES table')) expect(found.some((l) => l.anchor === a), a).toBe(true);
    expect(routeFiles).toContain('index.tsx');
    expect(routeFiles).toContain('(auth)/sign-in.tsx');
    expect(routeFiles).toContain('connect/[id].tsx');
    expect(routeFiles.some((f) => /\.model\.|\.test\./.test(f))).toBe(false);
  });

  it('the gap list only shrinks: its entries are exactly the pinned list, each with a file and a reason', () => {
    expect(KNOWN_GAPS).toEqual(PINNED_GAPS);
    expect(new Set(KNOWN_GAPS).size).toBe(KNOWN_GAPS.length);
    expect(KNOWN_GAP_ENTRIES.filter((g) => !g.file.startsWith('app/') || g.reason.trim() === '')).toEqual([]);
    // the named file holds the literal
    expect(KNOWN_GAP_ENTRIES.filter((g) => !found.some((l) => l.file === g.file && l.path === g.path))).toEqual([]);
  });

  it('the ternary and return-value scans read real sources', () => {
    const at = (anchor: string) => found.filter((l) => l.anchor === anchor).map((l) => `${l.file} ${l.path}`);
    expect(at('ternary')).toContain('app/club/esim.model.ts /club');
    expect(at('ternary')).toContain('app/pay/pay.model.ts /pay/who');
    expect(at('ternary')).toContain('app/pay/pay.model.ts /pay/amount');
    expect(at('return value').length).toBeGreaterThan(0);
  });

  it('deep links: every path systemPathFor can answer resolves, and +native-intent is the hook that answers it', () => {
    const answers = new Set<string>();
    for (const e of APP_LINK_PATHS) {
      const tail = e.kind === 'prefix' ? 'abc' : '';
      answers.add(systemPathFor(`https://${LINK_HOST}${e.path}${tail}?token=t`, { linkHost: LINK_HOST }));
    }
    for (const name of ['invite', 'join', 'link']) answers.add(systemPathFor(`zuz://${name}?token=t`, { linkHost: LINK_HOST }));
    answers.add(systemPathFor('zuz://connect/abc', { linkHost: LINK_HOST }));
    answers.add(systemPathFor('https://other.invalid/x', { linkHost: LINK_HOST }));
    // The empty answer is the return address of a browser sign-in (T-2128): the router is told to open nothing.
    const paths = [...answers].filter((a) => a !== '').map((a) => a.split(/[?#]/)[0]!);
    expect(paths.length).toBeGreaterThanOrEqual(5);
    expect(paths).toEqual(expect.arrayContaining(['/', '/invite', '/join', '/link', '/connect/abc']));
    expect(paths.filter((p) => !resolves(routes, { path: p, dynamic: false }))).toEqual([]);
    expect(read.get('app/+native-intent.tsx')).toContain('systemPathFor');
    expect(read.get('app/+native-intent.tsx')).toMatch(/^export function redirectSystemPath\(/m);
    expect(resolves(routes, { path: '/+native-intent', dynamic: false })).toBe(false);
  });

  it('deep links: the https return address of a browser sign-in opens nothing and has no route; an address beside it goes home (T-2128)', () => {
    const at = (url: string) => systemPathFor(url, { linkHost: LINK_HOST });
    for (const tail of ['', '?code=t', '?error=cancelled', '#f', '?code=t#f']) expect(at(`https://${LINK_HOST}/auth/social${tail}`), tail).toBe('');
    for (const url of [`https://other.invalid/auth/social?code=t`, `https://${LINK_HOST}/auth/social/x?code=t`, `https://${LINK_HOST}/auth/social/?code=t`]) {
      expect(at(url), url).toBe('/');
    }
    expect(resolves(routes, { path: '/auth/social', dynamic: false })).toBe(false);
  });

  it('the screens a tapped notice opens are read as targets too (T-1855)', () => {
    const scanned = new Set(scanNavLiterals(read.get('src/notice-routes.ts') ?? '').literals.map((l) => l.path));
    expect(Object.values(NOTICE_ROUTES).filter((r) => !scanned.has(r))).toEqual([]);
  });

  it('the masker stayed in step with every source file (no string was cut at a line end)', () => {
    expect([...read].flatMap(([f, text]) => (maskSource(text).recovered > 0 ? [f] : []))).toEqual([]);
  });

  it('every target resolves to a route file, except the named known gaps', () => {
    const bad = unresolved.filter((l) => !gapSet.has(l.path)).map((l) => `${l.file}:${l.line} ${l.path}`);
    expect(bad).toEqual([]);
  });

  it('every known gap is still unresolvable and still referenced: a fixed or deleted one must leave the list', () => {
    const stillBad = new Set(unresolved.map((l) => l.path));
    const fixed = KNOWN_GAPS.filter((g) => resolves(routes, { path: g, dynamic: false }));
    const unused = KNOWN_GAPS.filter((g) => !stillBad.has(g));
    expect({ fixed, unused }).toEqual({ fixed: [], unused: [] });
  });
});
