// TST-AUTH-009 (d), (e) of T-1510: Next resolves a server action by its id whatever path it is posted to, and the proxy lets /auth/sign-in, /auth/enrol
// and /auth/sign-out through with no session. So a gated action or route handler reached that way must still stop on `currentActor()`, which throws
// without the identity header the proxy sets. (d) drives the real proxy for the exempt-path request and feeds what it forwards to every gated handler;
// (e) walks the source so a new gated action cannot skip the check.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { exportJWK, generateKeyPair } from 'jose';
import ts from 'typescript';

const APP = fileURL('../../app');
const SRC = fileURL('../../src');
const BASE = 'https://admin.staging.zuz.example';
const STAFF = { sessionId: '01932e5a-0000-7000-8000-0000000000a1', staffId: '01932e5a-0000-7000-8000-0000000000b1', displayName: 'Dana', roles: ['admin', 'ops', 'finance'], expiresAt: '2026-12-15T17:00:00.000Z' };
const SECRET = 'staff-secret-value-0123456789';

function fileURL(rel: string): string {
  return `${path.dirname(fileURLToPath(import.meta.url))}/${rel}`;
}

const walk = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
const rel = (f: string) => path.relative(path.resolve(APP, '..'), f).split(path.sep).join('/');
const outsideAuth = (f: string) => !rel(f).startsWith('app/auth/');

/** POST route handlers under app/ other than the passkey flow and the health check. */
const gatedRoutes = () => walk(path.resolve(APP)).filter((f) => /\/route\.ts$/.test(f) && outsideAuth(f) && !f.includes('/healthz/') && /export (async function|const) POST/.test(fs.readFileSync(f, 'utf8')));

describe('a gated action posted to an exempt path fails (TST-AUTH-009 d)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.doUnmock('next/headers');
    vi.doUnmock('../data/index.ts');
    vi.resetModules();
  });

  async function boot() {
    vi.resetModules();
    const { privateKey } = await generateKeyPair('ES256', { extractable: true });
    const env = {
      NODE_ENV: 'production',
      ADMIN_ENVIRONMENT: 'staging',
      ADMIN_BASE_URL: BASE,
      ADMIN_DATA: 'api',
      ADMIN_API_URL_IL: 'https://api-il.staging.zuz.example/v1',
      ADMIN_API_SIGNING_KEY: JSON.stringify(await exportJWK(privateKey)),
      ADMIN_API_SIGNING_KID: 'zuz-staging-admin-1',
    };
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
    // The fake API: the session lookup (the proxy's only call) answers the staff session; anything else is counted as a call the gated code made.
    const calls: string[] = [];
    vi.stubGlobal('fetch', async (input: unknown) => {
      if (String(input).endsWith('/admin/auth/session')) return Response.json(STAFF);
      calls.push(String(input));
      return Response.json({});
    });
    // The data layer: every method call is recorded (`getAdminData()` itself only hands the object over; nothing happens until a method runs).
    const dataCalls: string[] = [];
    const data = new Proxy({}, { get: (_t, name) => (name === 'then' ? undefined : async () => void dataCalls.push(String(name))) });
    vi.doMock('../data/index.ts', () => ({ getAdminData: async () => data }));
    let seen = new Headers();
    vi.doMock('next/headers', () => ({ headers: async () => seen, cookies: async () => ({ get: () => undefined, set: () => undefined }) }));
    const { NextRequest } = await import('next/server');
    const { default: proxy } = await import('../../proxy.ts');
    const send = (pathname: string, init: { cookie?: string; headers?: Record<string, string> } = {}) =>
      proxy(new NextRequest(`${BASE}${pathname}`, { method: 'POST', headers: { 'next-action': 'a1b2c3d4e5', ...(init.cookie ? { cookie: init.cookie } : {}), ...init.headers } }));
    /** What the pages see of a request the real proxy handled: Next's override channel, rebuilt into headers. */
    const through = async (pathname: string, init: { cookie?: string; headers?: Record<string, string> } = {}) => {
      const res = await send(pathname, init);
      expect(res.status).toBe(200);
      const forwarded = new Headers();
      for (const name of (res.headers.get('x-middleware-override-headers') ?? '').split(',').filter(Boolean)) forwarded.set(name, res.headers.get(`x-middleware-request-${name}`) ?? '');
      seen = forwarded;
      return forwarded;
    };
    return { calls, dataCalls, send, through };
  }

  const FORGED = { 'x-zuz-admin-subject': 'forged', 'x-zuz-admin-roles': 'admin', 'x-zuz-admin-session': 'forged-session' };
  // A form each handler accepts as valid, so it is the identity check that stops it and not an input check that happens to come first.
  const formPost = (url: string, file: string) =>
    new Request(url, { method: 'POST', body: new URLSearchParams({ action: 'approve', decision: file.includes('/alerts/') ? 'cleared' : 'approve', to: 'true', reason: 'because', note: 'because', status: 'verified', revision: '1' }) });
  const PARAMS: Record<string, string> = { decision: 'approve', planVersion: 'basic:1' };
  const paramsFor = (file: string) => Object.fromEntries([...file.matchAll(/\[(\w+)\]/g)].map((m) => [m[1]!, PARAMS[m[1]!] ?? `${m[1]}-1`]));

  it('every gated POST route handler (flag flip approve and propose, kill switch, approvals, case work) throws before any API or data call', async () => {
    const files = gatedRoutes();
    // Positive control: the walk finds the handlers this card names, so an empty or shrunken list cannot pass.
    expect(files.map(rel)).toEqual(expect.arrayContaining(['app/providers/[key]/flip/route.ts', 'app/providers/[key]/kill/route.ts', 'app/ops/[caseId]/actions/route.ts', 'app/institutions/[id]/kyb/actions/route.ts']));
    expect(files.length).toBeGreaterThanOrEqual(10);
    for (const exempt of ['/auth/sign-in', '/auth/enrol', '/auth/sign-out']) {
      const { calls, dataCalls, through } = await boot();
      // The forged identity headers are dropped by the real proxy; nothing identifies the request.
      const forwarded = await through(exempt, { headers: FORGED });
      expect(forwarded.get('x-zuz-admin-subject')).toBeNull();
      for (const file of files) {
        const { POST } = (await import(file)) as { POST: (r: Request, c: { params: Promise<Record<string, string>> }) => Promise<Response> };
        await expect(POST(formPost(`${BASE}${exempt}`, file), { params: Promise.resolve(paramsFor(file)) }), `${rel(file)} via ${exempt}`).rejects.toThrow('No admin identity');
      }
      expect(calls).toEqual([]);
      expect(dataCalls).toEqual([]);
    }
  }, 60_000); // imports every gated route module: the 5 s default times out when the whole workspace's suites run at once

  it('the step-up server actions answer the one failure line and call nothing; the same handlers work with a real session (positive control)', async () => {
    const { calls, dataCalls, through } = await boot();
    await through('/auth/sign-in', { headers: FORGED });
    const stepUp = await import('../../app/step-up.ts');
    expect(await stepUp.beginStepUp()).toMatchObject({ ok: false });
    expect(await stepUp.finishStepUp({ id: 'x' })).toMatchObject({ ok: false });
    expect(calls).toEqual([]);

    // With the cookie the real proxy resolves, the flag-flip handler goes past currentActor and reaches the data layer.
    const forwarded = await through('/providers/p1/flip', { cookie: `__Host-zuz_admin_staff=${SECRET}`, headers: { 'sec-fetch-site': 'same-origin' } });
    expect(forwarded.get('x-zuz-admin-subject')).toBe(STAFF.staffId);
    const { POST } = await import('../../app/providers/[key]/flip/route.ts');
    const res = await POST(formPost(`${BASE}/providers/p1/flip`, 'flip'), { params: Promise.resolve({ key: 'p1' }) });
    expect(res.status).toBe(303);
    expect(dataCalls).toContain('approveFlip');
  });

  // TST-AUTH-006 and TST-AUTH-009 (T-2108): every POST route outside /auth/ takes a post from the console's own pages only.
  it('at the proxy, a cross-site POST with a good session to any gated POST route is 403 and a same-origin one goes through', async () => {
    const { send, through } = await boot();
    const cookie = `__Host-zuz_admin_staff=${SECRET}`;
    const paths = gatedRoutes().map((f) => rel(f).slice('app'.length, -'/route.ts'.length).replace(/\[(\w+)\]/g, (_m, name: string) => PARAMS[name] ?? `${name}-1`));
    expect(paths).toEqual(expect.arrayContaining(['/providers/key-1/flip', '/compliance/alerts/id-1', '/institutions/new/actions']));
    for (const pathname of paths) {
      expect((await send(pathname, { cookie, headers: { 'sec-fetch-site': 'cross-site' } })).status, pathname).toBe(403);
      const forwarded = await through(pathname, { cookie, headers: { 'sec-fetch-site': 'same-origin' } });
      expect(forwarded.get('x-zuz-admin-subject'), pathname).toBe(STAFF.staffId);
    }
  }, 60_000);
});

/**
 * Every server action under app/ and src/, found with the TypeScript compiler (not a regex): a file-level 'use server' makes each export an action;
 * a 'use server' directive in a function body (any component or module) makes that function one. Returns what it found and every action that is
 * not provably gated: its first statement after the directive must be an awaited `currentActor(...)` (an expression statement, or the first declaration
 * of a variable statement) or `return [await] adminAction(...)`; a mere mention of those names is not enough. The two step-up actions are the explicit
 * allow list below. Anything it cannot read (a re-export, an export that is not a function, an unresolved name)
 * is a problem too. The passkey flow under app/auth/ is the exempt set: it runs before a session exists.
 */
/** The only actions allowed to start with something else, each with its reason. A name the scan no longer finds fails the test (`staleAllow`). */
export const STEP_UP_ALLOW: ReadonlyMap<string, string> = new Map([
  ['app/step-up.ts#beginStepUp', 'the wrapper reaches stepUpDeps, whose first statement is the identity check; the step-up behaviour test proves it'],
  ['app/step-up.ts#finishStepUp', 'the wrapper reaches stepUpDeps, whose first statement is the identity check; the step-up behaviour test proves it'],
]);
type Fn = ts.FunctionDeclaration | ts.FunctionExpression | ts.ArrowFunction | ts.MethodDeclaration;
const isFn = (n: ts.Node | undefined): n is Fn => !!n && (ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isMethodDeclaration(n));
const unwrap = (e: ts.Expression | undefined): ts.Expression | undefined => {
  let x = e;
  while (x && (ts.isParenthesizedExpression(x) || ts.isAsExpression(x) || ts.isSatisfiesExpression(x) || ts.isNonNullExpression(x))) x = x.expression;
  return x;
};
const directiveOf = (s: ts.Statement): string | undefined => (ts.isExpressionStatement(s) && ts.isStringLiteral(s.expression) ? s.expression.text : undefined);
const prologue = (statements: readonly ts.Statement[]): { hasUseServer: boolean; rest: ts.Statement[] } => {
  let n = 0;
  while (n < statements.length && directiveOf(statements[n]!) !== undefined) n++;
  return { hasUseServer: statements.slice(0, n).some((s) => directiveOf(s) === 'use server'), rest: statements.slice(n) };
};
const isCallTo = (e: ts.Expression | undefined, name: string): boolean => {
  const x = unwrap(e);
  return !!x && ts.isCallExpression(x) && ts.isIdentifier(x.expression) && x.expression.text === name;
};
const isAwaitedCallTo = (e: ts.Expression | undefined, name: string): boolean => {
  const x = unwrap(e);
  return !!x && ts.isAwaitExpression(x) && isCallTo(x.expression, name);
};
/** `await currentActor(...)`, `const x = await currentActor(...)`, `return adminAction(...)` or `return await adminAction(...)`; nothing else. */
const isIdentityFirst = (st: ts.Node): boolean => {
  if (ts.isExpressionStatement(st)) return isAwaitedCallTo(st.expression, 'currentActor');
  if (ts.isVariableStatement(st)) return isAwaitedCallTo(st.declarationList.declarations[0]?.initializer, 'currentActor');
  if (ts.isReturnStatement(st)) return isCallTo(st.expression, 'adminAction') || (!!st.expression && ts.isAwaitExpression(unwrap(st.expression)!) && isCallTo((unwrap(st.expression) as ts.AwaitExpression).expression, 'adminAction'));
  return false;
};

export interface ActionReport { readonly file: string; readonly name: string; readonly problem?: string }

export function scanServerActions(root: string, allow: ReadonlyMap<string, string> = new Map()): { actions: ActionReport[]; problems: ActionReport[]; staleAllow: string[] } {
  const actions: ActionReport[] = [];
  const check = (file: string, name: string, fn: Fn | undefined): void => {
    if (!fn) return void actions.push({ file, name, problem: 'not a function the scan can read' });
    const first: ts.Node | undefined = fn.body && ts.isBlock(fn.body) ? prologue(fn.body.statements).rest[0] : fn.body;
    if (!first) return void actions.push({ file, name, problem: 'empty body' });
    actions.push(isIdentityFirst(first) || allow.has(`${file}#${name}`) ? { file, name } : { file, name, problem: 'first statement is not an awaited identity call' });
  };
  for (const dir of ['app', 'src']) {
    for (const abs of walk(path.join(root, dir)).filter((f) => /\.(ts|tsx)$/.test(f))) {
      const file = path.relative(root, abs).split(path.sep).join('/');
      if (file.startsWith('app/auth/')) continue;
      const sf = ts.createSourceFile(abs, fs.readFileSync(abs, 'utf8'), ts.ScriptTarget.Latest, true, abs.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
      // Inline directives, in any function anywhere in the file.
      const visit = (n: ts.Node): void => {
        if (isFn(n) && n.body && ts.isBlock(n.body)) {
          const pro = prologue(n.body.statements);
          if (pro.hasUseServer) check(file, ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n) ? (n.name?.getText(sf) ?? '<anonymous>') : '<inline>', n);
        }
        ts.forEachChild(n, visit);
      };
      visit(sf);
      // A file-level directive: every export is an action.
      if (!prologue(sf.statements).hasUseServer) continue;
      const hasExport = (n: ts.Node) => ts.canHaveModifiers(n) && !!ts.getModifiers(n)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
      const local = new Map<string, Fn | undefined>();
      for (const st of sf.statements) {
        if (ts.isFunctionDeclaration(st) && st.name) local.set(st.name.text, st);
        if (ts.isVariableStatement(st)) for (const d of st.declarationList.declarations) if (ts.isIdentifier(d.name)) local.set(d.name.text, (() => { const i = unwrap(d.initializer); return isFn(i) ? i : undefined; })());
      }
      for (const st of sf.statements) {
        if (ts.isFunctionDeclaration(st) && hasExport(st) && st.body) check(file, st.name?.text ?? 'default', st);
        else if (ts.isVariableStatement(st) && hasExport(st)) for (const d of st.declarationList.declarations) { const i = unwrap(d.initializer); check(file, d.name.getText(sf), isFn(i) ? i : undefined); }
        else if (ts.isExportAssignment(st)) { const i = unwrap(st.expression); check(file, 'default', isFn(i) ? i : undefined); }
        else if (ts.isExportDeclaration(st) && !st.isTypeOnly) {
          if (st.moduleSpecifier || !st.exportClause || !ts.isNamedExports(st.exportClause)) actions.push({ file, name: '<re-export>', problem: 're-export in a use server file: the scan cannot see the action' });
          else for (const sp of st.exportClause.elements) if (!sp.isTypeOnly) check(file, sp.name.text, local.get((sp.propertyName ?? sp.name).text));
        } else if (ts.isClassDeclaration(st) && hasExport(st)) actions.push({ file, name: st.name?.text ?? 'default', problem: 'exported class in a use server file' });
      }
    }
  }
  const found = new Set(actions.map((a) => `${a.file}#${a.name}`));
  return { actions, problems: actions.filter((a) => a.problem !== undefined), staleAllow: [...allow.keys()].filter((k) => !found.has(k)) };
}

describe('every gated action starts with the identity check (TST-AUTH-009 e)', () => {
  const adminRoot = path.resolve(APP, '..');

  it("no 'use server' function anywhere in app/ or src/ outside app/auth/ is ungated or unreadable", () => {
    const { actions, problems, staleAllow } = scanServerActions(adminRoot, STEP_UP_ALLOW);
    expect(problems).toEqual([]);
    expect(staleAllow).toEqual([]);
    expect([...STEP_UP_ALLOW.keys()]).toEqual(['app/step-up.ts#beginStepUp', 'app/step-up.ts#finishStepUp']);
    // Positive controls: the scan sees the step-up actions, so an empty walk cannot pass.
    expect(actions.map((a) => `${a.file}#${a.name}`).sort()).toEqual(['app/account/passkeys/actions.ts#beginAddPasskey', 'app/account/passkeys/actions.ts#finishAddPasskey', 'app/step-up.ts#beginStepUp', 'app/step-up.ts#finishStepUp']);
  });

  it('negative controls: a planted inline action, an `export const` action, a src/ module, a default export and a re-export are each caught; gated ones and app/auth/ pass', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zuz-actions-'));
    const put = (rel: string, text: string) => {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), text);
    };
    try {
      put('app/inline-bad/page.tsx', "export default function Page() {\n  async function save(): Promise<{ ok: boolean }> {\n    'use server';\n    await write();\n    return { ok: true };\n  }\n  return null;\n}\n");
      put('app/inline-good/page.tsx', "export default function Page() {\n  const save = async () => {\n    'use server';\n    await currentActor();\n    await write();\n  };\n  return null;\n}\n");
      put('app/const-bad.ts', "'use server';\nexport const doIt = async (x: number): Promise<{ a: 1 }> => {\n  await write(x);\n  return { a: 1 };\n};\n");
      put('app/const-good.ts', "'use server';\nexport const doIt = async (): Promise<{ a: 1 }> => {\n  await currentActor();\n  return { a: 1 };\n};\nexport async function two(): Promise<{ a: 1 }> {\n  return adminAction('/x', async () => ({ a: 1 }));\n}\n");
      put('src/deep/actions.ts', "// a comment first\n'use server';\nexport async function approve(): Promise<void> {\n  await api.approve();\n}\n");
      put('app/default-bad.ts', "'use server';\nexport default async function () {\n  await write();\n}\n");
      put('app/default-arrow-bad.ts', "'use server';\nexport default async () => {\n  await write();\n};\n");
      put('app/reexport.ts', "'use server';\nexport { thing } from './elsewhere.ts';\n");
      put('app/unresolved.ts', "'use server';\nexport const wrapped = wrap(async () => currentActor());\n");
      put('app/auth/exempt.ts', "'use server';\nexport async function signIn(): Promise<void> {\n  await write();\n}\n");
      put('src/plain.ts', "export async function notAnAction(): Promise<void> {\n  await write();\n}\n// 'use server' in a comment is not a directive\nconst s = \"'use server'\";\nexport { s };\n");
      const { actions, problems } = scanServerActions(root);
      expect(problems.map((p) => `${p.file}#${p.name}`).sort()).toEqual(['app/const-bad.ts#doIt', 'app/default-arrow-bad.ts#default', 'app/default-bad.ts#default', 'app/inline-bad/page.tsx#save', 'app/reexport.ts#<re-export>', 'app/unresolved.ts#wrapped', 'src/deep/actions.ts#approve']);
      expect(actions.filter((a) => a.problem === undefined).map((a) => `${a.file}#${a.name}`).sort()).toEqual(['app/const-good.ts#doIt', 'app/const-good.ts#two', 'app/inline-good/page.tsx#<inline>']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('first statement rule: a mention, a void, a missing await, a conditional, a closure or a later call is caught; the awaited forms pass (TST-AUTH-009 b)', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zuz-first-'));
    const bad = { 'mention.ts': 'const f = currentActor;', 'void.ts': 'void currentActor();', 'noawait.ts': 'currentActor();', 'cond.ts': 'if (x) await currentActor();', 'closure.ts': 'const run = async () => await currentActor();', 'late.ts': 'await other();\n  await currentActor();' };
    const good = { 'plain.ts': 'await currentActor();', 'decl.ts': 'const by = await currentActor();', 'cast.ts': 'const by = (await currentActor()) as AdminActor;', 'ret.ts': "return adminAction('/x', run);", 'retawait.ts': "return await adminAction('/x', run);" };
    try {
      fs.mkdirSync(path.join(root, 'app'), { recursive: true });
      fs.mkdirSync(path.join(root, 'src'), { recursive: true });
      for (const [f, body] of Object.entries({ ...bad, ...good })) fs.writeFileSync(path.join(root, 'app', f), `'use server';\nexport async function act(): Promise<unknown> {\n  ${body}\n  return 1;\n}\n`);
      const { problems, actions } = scanServerActions(root);
      expect(problems.map((p) => p.file).sort()).toEqual(Object.keys(bad).map((f) => `app/${f}`).sort());
      for (const p of problems) expect(p.problem).toBe('first statement is not an awaited identity call');
      expect(actions.filter((a) => a.problem === undefined).map((a) => a.file).sort()).toEqual(Object.keys(good).map((f) => `app/${f}`).sort());
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('the allow list cannot go stale: an entry naming an action the scan does not find is reported, and a listed action is accepted (TST-AUTH-009 c)', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zuz-allow-'));
    try {
      fs.mkdirSync(path.join(root, 'app'), { recursive: true });
      fs.mkdirSync(path.join(root, 'src'), { recursive: true });
      fs.writeFileSync(path.join(root, 'app', 'w.ts'), "'use server';\nexport async function wrapped(): Promise<void> {\n  return other();\n}\n");
      expect(scanServerActions(root).problems.map((p) => p.name)).toEqual(['wrapped']);
      const listed = scanServerActions(root, new Map([['app/w.ts#wrapped', 'reason']]));
      expect(listed.problems).toEqual([]);
      expect(listed.staleAllow).toEqual([]);
      const stale = scanServerActions(root, new Map([['app/w.ts#wrapped', 'reason'], ['app/w.ts#gone', 'reason']]));
      expect(stale.staleAllow).toEqual(['app/w.ts#gone']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('stepUpDeps, the wrapper the step-up actions go through, checks the identity first (before any config or key)', () => {
    const file = path.resolve(SRC, 'auth/relay.ts');
    const sf = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
    const fn = sf.statements.find((st): st is ts.FunctionDeclaration => ts.isFunctionDeclaration(st) && st.name?.text === 'stepUpDeps');
    const first = fn?.body?.statements[0];
    expect(first && ts.isVariableStatement(first) && first.getText(sf)).toMatch(/await currentActor\(\)/);
  });

  it('every gated POST route handler reaches currentActor() or adminAction() (which calls it first)', () => {
    for (const f of gatedRoutes()) expect(fs.readFileSync(f, 'utf8'), rel(f)).toMatch(/\bcurrentActor\(|\badminAction\(/);
  });
});
