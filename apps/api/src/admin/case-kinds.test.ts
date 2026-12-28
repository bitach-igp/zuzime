// TST-ADM-005 (T-2003): every kind of ops.case the source opens is in one queue: the ops queue (OPS_CASE_KINDS) or the compliance alerts (ALERT_KINDS).
// How the scan reads the source: it starts at each `insert into ops.case` and reads the value of its kind column. A literal is a kind; a constant is
// followed through its import to where it is declared, so two constants of one name are two kinds; a field of a constant object is read there. A parameter, or a field of one, is read at every call of
// the function around it, so the openers of ops/cases.ts and wallet/load-cases.ts and every wrapper of them are followed by themselves. What it cannot read
// that way is told, and fails the test unless ELSEWHERE names it: an opener that is renamed, passed on as a value or reached through a type this tree does
// not hold, an insert that is not written in its query, a kind that is computed.
// What it cannot see: a table name put together from parts, and a parameter, or a field of a constant, that is written to before it is used.
// T-1767: only the files of MAY_INSERT write `insert into ops.case` in their SQL, a kind of a queue that no source opens is named in UNOPENED,
// and the openers take a `CaseKind`.
import { readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { describe, expect, it } from 'vitest';
import ts from 'typescript';
import type { SqlClient } from '../db.ts';
import { ROOT, sourceFiles } from '../notify/copy-scan.ts';
import { openCase } from '../ops/cases.ts';
import { reopenableCase, upsertPaymentCase } from '../wallet/load-cases.ts';
import { ALERT_KINDS } from './alerts.ts';
import { OPS_CASE_KINDS } from './cases.ts';

type Fn = ts.FunctionDeclaration | ts.MethodDeclaration | ts.ArrowFunction | ts.FunctionExpression;
interface Scan {
  opened: { file: string; kind: string }[];
  unread: { file: string; text: string }[];
  /** The files with an `insert into ops.case` in a string. */
  inserts: Set<string>;
}

const INSERT = /insert\s+into\s+"?ops"?\."?case"?(?!\w)/gi;
/** The columns and the one row of values that follow the table's name. */
const ROW = /^\s*\(([^()]*)\)\s*values\s*\(([^()]*)\)(?!\s*,)/i;

const isFn = (n: ts.Node): n is Fn => ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n) || ts.isArrowFunction(n) || ts.isFunctionExpression(n);
const unwrap = (e: ts.Expression): ts.Expression => (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e) || ts.isNonNullExpression(e) ? unwrap(e.expression) : e);
const nodesOf = (tree: ts.Node): ts.Node[] => {
  const out: ts.Node[] = [];
  const walk = (n: ts.Node): void => {
    out.push(n);
    ts.forEachChild(n, walk);
  };
  walk(tree);
  return out;
};

/** The kinds a set of sources opens, by path from the repository's root. */
function scan(sources: ReadonlyMap<string, string>): Scan {
  const trees = new Map([...sources].map(([file, source]) => [`/${file}`, ts.createSourceFile(`/${file}`, source, ts.ScriptTarget.ESNext, true)]));
  const checker = ts.createProgram({
    rootNames: [...trees.keys()],
    options: { noLib: true, types: [], target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler },
    host: {
      getSourceFile: (f) => trees.get(f),
      fileExists: (f) => trees.has(f),
      readFile: (f) => sources.get(f.slice(1)),
      writeFile: () => undefined,
      getDefaultLibFileName: () => '/lib.d.ts',
      getCurrentDirectory: () => '/',
      getCanonicalFileName: (f) => f,
      useCaseSensitiveFileNames: () => true,
      getNewLine: () => '\n',
      resolveModuleNameLiterals: (names, from) =>
        names.map(({ text }) => {
          const path = text.startsWith('@zuz/api/') ? `/apps/api/src/${text.slice('@zuz/api/'.length)}.ts` : posix.join(posix.dirname(from), text);
          return { resolvedModule: trees.has(path) ? { resolvedFileName: path, extension: ts.Extension.Ts, isExternalLibraryImport: false } : undefined };
        }),
    },
  }).getTypeChecker();
  /** What a name stands for, through its imports. */
  const symbolOf = (id: ts.Identifier): ts.Symbol | undefined => {
    const s = ts.isShorthandPropertyAssignment(id.parent) ? checker.getShorthandAssignmentValueSymbol(id.parent) : checker.getSymbolAtLocation(id);
    return s && s.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(s) : s;
  };

  const out: Scan = { opened: [], unread: [], inserts: new Set() };
  const fileOf = (n: ts.Node) => n.getSourceFile().fileName.slice(1);
  const unread = (n: ts.Node, field?: string) => void out.unread.push({ file: fileOf(n), text: n.getText().replace(/\s+/g, ' ').slice(0, 80) + (field === undefined ? '' : `.${field}`) });
  const followed = new Set<string>();

  /** The calls of a function. A use of its name that is not a call of it is told. */
  const callsOf = (fn: Fn): ts.CallExpression[] => {
    const made = ts.isVariableDeclaration(fn.parent) ? fn.parent : fn;
    const name = made.name;
    const has = (flag: ts.ModifierFlags) => (ts.getCombinedModifierFlags(made) & flag) !== 0;
    if (!name || !ts.isIdentifier(name) || (ts.isMethodDeclaration(fn) && !has(ts.ModifierFlags.Private))) {
      unread(fn);
      return [];
    }
    const target = symbolOf(name);
    const calls: ts.CallExpression[] = [];
    for (const [file, tree] of trees) {
      if (!sources.get(file.slice(1))!.includes(name.text)) continue;
      for (const n of nodesOf(tree)) {
        if (!ts.isIdentifier(n) || n.text !== name.text || n === name) continue;
        const s = symbolOf(n);
        // Another function of the same name has a declaration of its own; one without a declaration may be this one only when this one is exported.
        if (s !== target && (s?.declarations || !has(ts.ModifierFlags.Export))) continue;
        const use = ts.isPropertyAccessExpression(n.parent) && n.parent.name === n ? n.parent : n;
        if (ts.isCallExpression(use.parent) && use.parent.expression === use && s === target) calls.push(use.parent);
        else if (!(ts.isImportSpecifier(n.parent) || ts.isExportSpecifier(n.parent)) || n.parent.propertyName || s !== target) unread(use);
      }
    }
    return calls;
  };
  /** A kind that is a parameter of a function, or the field `field` of one: read at each call. */
  const passed = (p: ts.ParameterDeclaration, field: string | undefined): void => {
    const fn = p.parent;
    const key = `${fileOf(p)}:${p.pos}:${field ?? ''}`;
    if (followed.has(key)) return;
    followed.add(key);
    if (!isFn(fn)) return unread(p);
    const at = fn.parameters.indexOf(p);
    if (p.initializer) read(p.initializer, field);
    for (const call of callsOf(fn)) {
      const arg = call.arguments[at];
      if (arg && !call.arguments.slice(0, at + 1).some(ts.isSpreadElement)) read(arg, field);
      else if (!p.initializer) unread(call);
    }
  };
  /** The kinds an expression can be, or that its field `field` can be. */
  const read = (e: ts.Expression, field?: string): void => {
    const v = unwrap(e);
    if (ts.isConditionalExpression(v)) return [v.whenTrue, v.whenFalse].forEach((x) => read(x, field));
    if (field !== undefined && ts.isObjectLiteralExpression(v)) {
      const i = v.properties.findIndex((p) => p.name && ts.isIdentifier(p.name) && p.name.text === field);
      const p = v.properties[i];
      if (!p || v.properties.slice(i + 1).some(ts.isSpreadAssignment)) return unread(v);
      return ts.isPropertyAssignment(p) ? read(p.initializer) : ts.isShorthandPropertyAssignment(p) ? read(p.name) : unread(v);
    }
    if (field === undefined && ts.isStringLiteralLike(v)) return void out.opened.push({ file: fileOf(v), kind: v.text });
    const of = field === undefined && ts.isPropertyAccessExpression(v) ? unwrap(v.expression) : v;
    const d = ts.isIdentifier(of) ? symbolOf(of)?.valueDeclaration : undefined;
    if (d && ts.isParameter(d) && ts.isIdentifier(d.name)) return passed(d, of === v ? field : (v as ts.PropertyAccessExpression).name.text);
    const constant = d && of === v && ts.isVariableDeclaration(d) && ts.isVariableDeclarationList(d.parent) && d.parent.flags & ts.NodeFlags.Const && d.initializer ? unwrap(d.initializer) : undefined;
    // The kind is told at the file that opens the case, not at the one that declares the constant.
    if (field === undefined && constant && ts.isStringLiteralLike(constant)) return void out.opened.push({ file: fileOf(v), kind: constant.text });
    if (field !== undefined && constant && ts.isObjectLiteralExpression(constant)) return read(constant, field);
    unread(v, field);
  };

  for (const [file, tree] of trees) {
    if (sources.get(file.slice(1))!.search(INSERT) < 0) continue;
    for (const n of nodesOf(tree)) {
      if (!ts.isStringLiteralLike(n) && !ts.isTemplateExpression(n)) continue;
      const sql = n.getText().slice(1, -1);
      for (const m of sql.matchAll(INSERT)) {
        out.inserts.add(fileOf(n));
        const [, columns, values] = ROW.exec(sql.slice(m.index + m[0].length)) ?? [];
        const value = values?.split(',')[columns!.split(',').findIndex((c) => c.trim() === 'kind')]?.trim() ?? '';
        const literal = /^'(\w+)'$/.exec(value)?.[1];
        const params = ts.isCallExpression(n.parent) && n.parent.arguments[0] === n ? n.parent.arguments[1] : undefined;
        const given = params && ts.isArrayLiteralExpression(params) && !params.elements.some(ts.isSpreadElement) ? params.elements[Number(/^\$(\d+)$/.exec(value)?.[1]) - 1] : undefined;
        if (literal) out.opened.push({ file: fileOf(n), kind: literal });
        else if (given) read(given);
        else unread(n);
      }
    }
  }
  return out;
}

/** The kinds a later card brings into a queue: none now. */
const LATER: readonly string[] = ['per_diem_topup_stuck']; // a queue for it is T-2088
/** What the scan cannot read, by file and expression, with the kinds it can be. */
const ELSEWHERE: Readonly<Record<string, readonly string[]>> = {
  // A finding of the monitoring rules: `CaseKind` of monitoring/rules.ts.
  'apps/worker/src/monitoring/job.ts f.caseKind': ['structuring', 'velocity'],
  // The concierge port's own `openCase`, which opens no ops.case.
  'apps/api/src/help/cases.ts this.d.port.openCase': [],
};

/** The files whose SQL may insert into ops.case, and why each. Every other file opens a case through them. */
const MAY_INSERT: Readonly<Record<string, string>> = {
  'apps/api/src/ops/cases.ts': '`openCase`, the plain opener',
  'apps/api/src/wallet/load-cases.ts': '`reopenableCase` and the payment-case upsert, which reopen a decided case',
  'apps/api/src/wallet/sub-accounts.ts': 'the quota case counts each refusal in its payload, in the statement itself',
  'apps/api/src/fx/rates.ts': 'a refused rate offer replaces the payload of its case and reopens a decided one, in the statement itself',
};
/** The kinds a queue lists that no source file opens, and why each keeps its place. */
const UNOPENED: Readonly<Record<string, string>> = {
  payout_stranded: 'rows from before T-1907 have it and staff still decide them',
  sanctions_hit: 'a screening alert: the alerts queue, its contract and the risk tier rule (T-1911) read it',
  kyc_manual_review: 'an identity review alert: the alerts queue, its contract and the risk tier rule (T-1911) read it',
};

/** The unread expressions that `elsewhere` names, and every kind opened: by a source it reads or by one of those. */
function kindsOf({ opened, unread }: Scan, elsewhere: Readonly<Record<string, readonly string[]>>) {
  const named = unread.filter((u) => elsewhere[`${u.file} ${u.text}`]);
  return { named, kinds: [...opened, ...named.flatMap((u) => elsewhere[`${u.file} ${u.text}`]!.map((kind) => ({ file: u.file, kind })))] };
}

/** The files that insert into ops.case and are not in MAY_INSERT. */
const misplaced = ({ inserts }: Scan): string[] => [...inserts].filter((file) => !MAY_INSERT[file]).map((file) => `${file}: inserts into ops.case and is not in MAY_INSERT`);

/** The kinds of the queues that no source opens and `named` gives no reason for, and the names in `named` that no longer apply. */
function unopened(s: Scan, named: Readonly<Record<string, string>>, elsewhere: Readonly<Record<string, readonly string[]>> = {}, listed: readonly string[] = [...OPS_CASE_KINDS, ...ALERT_KINDS]): string[] {
  const opened = new Set(kindsOf(s, elsewhere).kinds.map((o) => o.kind));
  return [
    ...listed.filter((k) => !opened.has(k) && !named[k]).map((k) => `${k} is opened by no source and is not in UNOPENED`),
    ...Object.keys(named).filter((k) => opened.has(k) || !listed.includes(k)).map((k) => `${k} is opened by a source or is in no queue: take it off UNOPENED`),
  ];
}

/** What does not hold, by file and kind; nothing when every kind is in one queue. */
function problems(s: Scan, later: readonly string[] = [], elsewhere: Readonly<Record<string, readonly string[]>> = {}): string[] {
  const listed = new Set<string>([...OPS_CASE_KINDS, ...ALERT_KINDS]);
  const { unread } = s;
  const { named, kinds } = kindsOf(s, elsewhere);
  return [...new Set([
    ...kinds.filter((o) => !listed.has(o.kind) && !later.includes(o.kind)).map((o) => `${o.file}: ${o.kind} is in no queue`),
    ...unread.filter((u) => !named.includes(u)).map((u) => `${u.file}: cannot read ${u.text}`),
    ...later.filter((k) => listed.has(k)).map((k) => `${k} is in a queue: take it off the later list`),
    ...later.filter((k) => !kinds.some((o) => o.kind === k)).map((k) => `${k} is opened by no source: take it off the later list`),
    ...Object.keys(elsewhere).filter((e) => !named.some((u) => `${u.file} ${u.text}` === e)).map((e) => `${e} is not in the source: take it off ELSEWHERE`),
  ])];
}

const text = (path: string) => readFileSync(join(ROOT, path), 'utf8');

describe('TST-ADM-005 every case kind the source opens is in one queue (T-2003)', () => {
  it('the source tree: each kind is in the ops queue or in the alerts', () => {
    const tree = scan(new Map(sourceFiles(['apps/api/src', 'apps/worker/src']).map((f) => [f, text(f)])));
    expect(problems(tree, LATER, ELSEWHERE)).toEqual([]);
    expect(unopened(tree, UNOPENED, ELSEWHERE)).toEqual([]);
    expect(misplaced(tree)).toEqual([]);
    expect(Object.keys(MAY_INSERT).filter((f) => !tree.inserts.has(f))).toEqual([]);
    const loads = OPS_CASE_KINDS.filter((k) => k.startsWith('load_'));
    expect(loads).toHaveLength(10);
    expect(tree.opened.map((o) => o.kind)).toEqual(expect.arrayContaining(['us_fee_collection', 'us_funding_failed', 'recon_break', ...loads]));
  }, 120_000);

  const OPENER = 'apps/api/src/ops/cases.ts';
  const REOPENER = 'apps/api/src/wallet/load-cases.ts';
  const FIXTURE = 'apps/api/src/billing/fixture.ts';
  const OPEN = "import { openCase } from '../ops/cases.ts';\n";
  /** The scan of some sources beside the two real openers. The kinds of load-cases.ts are all in the queue. */
  const beside = (files: Record<string, string>) => scan(new Map([...[OPENER, REOPENER].map((f) => [f, text(f)] as const), ...Object.entries(files)]));
  const said = (files: Record<string, string>, later?: readonly string[], elsewhere?: Record<string, readonly string[]>) => problems(beside(files), later, elsewhere);
  const call = (kind: string) => `await openCase(db, { ${kind}, dedupeKey: 'k', severity: 'high', payload: {}, now });`;

  it('a kind that is listed says nothing, as a literal, a constant, an alert or through a wrapper', () => {
    expect(said({
      [FIXTURE]: `${OPEN}const KIND = 'suspense';\nexport async function f(db, now) { ${call("kind: 'recon_break'")} ${call('kind: KIND')} }`,
      'apps/worker/src/fixture.ts': `import { openCase } from '@zuz/api/ops/cases';\nclass A { private async openCase(kind: string) { ${call('kind')} }\n run() { this.openCase('balance_break'); } }`,
    })).toEqual([]);
  });

  it.each<[string, Record<string, string>, string[]]>([
    ['an unlisted literal', { [FIXTURE]: `${OPEN}export async function f(db, now) { ${call("kind: 'made_up'")} }` }, [`${FIXTURE}: made_up is in no queue`]],
    ['an unlisted literal given to reopenableCase', { [FIXTURE]: `import { reopenableCase } from '../wallet/load-cases.ts';\nexport async function f(db, now) { ${call("kind: 'made_up'").replace('openCase', 'reopenableCase')} }` }, [`${FIXTURE}: made_up is in no queue`]],
    ['an unlisted literal in the worker', { 'apps/worker/src/fixture.ts': `import { openCase } from '@zuz/api/ops/cases';\nexport async function f(db, now) { ${call("kind: 'made_up'")} }` }, ['apps/worker/src/fixture.ts: made_up is in no queue']],
    ['one side of a condition', { [FIXTURE]: `${OPEN}export async function f(db, now, late) { ${call("kind: late ? 'made_up' : 'suspense'")} }` }, [`${FIXTURE}: made_up is in no queue`]],
    ['an unlisted constant', { [FIXTURE]: `${OPEN}export const MADE_UP_CASE = 'made_up';\nexport async function f(db, now) { ${call('kind: MADE_UP_CASE')} }` }, [`${FIXTURE}: made_up is in no queue`]],
    ['an unlisted kind in a constant case', { [FIXTURE]: `${OPEN}export async function f(db, now) { const opened: NewCase = { kind: 'made_up', dedupeKey: 'k', severity: 'high', payload: {}, now }; await openCase(db, opened); }` }, [`${FIXTURE}: made_up is in no queue`]],
    ['two constants of one name in two modules', {
      'apps/api/src/a.ts': "export const STUCK_CASE = 'suspense';", 'apps/api/src/b.ts': "export const STUCK_CASE = 'made_up';",
      'apps/api/src/uses-a.ts': `import { openCase } from './ops/cases.ts';\nimport { STUCK_CASE } from './a.ts';\nexport async function f(db, now) { ${call('kind: STUCK_CASE')} }`,
      'apps/api/src/uses-b.ts': `import { openCase } from './ops/cases.ts';\nimport { STUCK_CASE as OTHER } from './b.ts';\nexport async function f(db, now) { ${call('kind: OTHER')} }`,
    }, ['apps/api/src/uses-b.ts: made_up is in no queue']],
    ['a raw insert', { [FIXTURE]: "export const f = (db) => db.query(`insert into ops.case (id, kind, payload) values ($1, 'made_up', $2)`, [1, {}]);" }, [`${FIXTURE}: made_up is in no queue`]],
    ['a raw insert with the kind as a parameter', { [FIXTURE]: "const K = 'made_up';\nexport const f = (db) => db.query(`INSERT INTO ops.case (id, kind) values ($2, $1)`, [K, 1]);" }, [`${FIXTURE}: made_up is in no queue`]],
    ['a wrapper, at the call that names the kind', {
      [FIXTURE]: `${OPEN}export async function wrap(db, now, kind: string) { ${call('kind')} }`,
      'apps/api/src/caller.ts': "import { wrap } from './billing/fixture.ts';\nexport const f = (db, now) => wrap(db, now, 'made_up');",
    }, ['apps/api/src/caller.ts: made_up is in no queue']],
    ['a kind it cannot read', { [FIXTURE]: `${OPEN}export async function f(db, now, x) { ${call('kind: `made_${x}`')} ${call('kind: pick(x)')} }` }, [`${FIXTURE}: cannot read \`made_\${x}\``, `${FIXTURE}: cannot read pick(x)`]],
    ['a case that is not written in the call', { [FIXTURE]: `${OPEN}export async function f(db, c) { const made = { ...c }; await openCase(db, made); await openCase(db, { kind: 'suspense', ...c }); }` }, [`${FIXTURE}: cannot read { ...c }`, `${FIXTURE}: cannot read { kind: 'suspense', ...c }`]],
    ['an insert whose values are not in the call', { [FIXTURE]: "const SQL = 'insert into ops.case (id, kind) values ($1, $2)';\nexport const f = (db) => db.query(SQL, [1, 'made_up']);" }, [`${FIXTURE}: cannot read 'insert into ops.case (id, kind) values ($1, $2)'`]],
    ['a second row of values', { [FIXTURE]: "export const f = (db) => db.query(\"insert into ops.case (kind) values ('suspense'), ('made_up')\");" }, [`${FIXTURE}: cannot read "insert into ops.case (kind) values ('suspense'), ('made_up')"`]],
    ['an opener that is renamed or passed on', { [FIXTURE]: "import { openCase as open } from '../ops/cases.ts';\nexport const f = open;", 'apps/api/src/passes.ts': "import { openCase } from './ops/cases.ts';\nexport const deps = { openCase };" }, [`${FIXTURE}: cannot read openCase`, 'apps/api/src/passes.ts: cannot read openCase']],
    ['an openCase this tree does not declare', { [FIXTURE]: 'export const f = (port: Port) => port.openCase({});' }, [`${FIXTURE}: cannot read port.openCase`]],
    ['a public method that passes a kind on', { [FIXTURE]: `${OPEN}export class A { async open(kind: string) { ${call('kind')} } }` }, [`${FIXTURE}: cannot read async open(kind: string) { await openCase(db, { kind, dedupeKey: 'k', severity: `]],
  ])('is told of %s', (_what, files, expected) => expect(said(files)).toEqual(expected));

  it('a name kept for later that no source opens, or that has joined a queue, is told; so is an expression that is gone', () => {
    const files = { [FIXTURE]: `${OPEN}export async function f(db, now) { ${call("kind: 'made_up'")} ${call("kind: 'suspense'")} }` };
    expect(said(files, ['made_up'])).toEqual([]);
    expect(said(files, ['made_up', 'gone', 'suspense'], { 'a.ts x.kind': ['suspense'] })).toEqual([
      'suspense is in a queue: take it off the later list', 'gone is opened by no source: take it off the later list', 'a.ts x.kind is not in the source: take it off ELSEWHERE',
    ]);
  });

  it('is told, by file, of an insert in a file that is not listed', () => {
    const found = beside({
      [FIXTURE]: "export const f = (db) => db.query(`insert into ops.case (id, kind) values ($1, 'suspense')`, [1]);",
      'apps/worker/src/fixture.ts': `export const f = (db, k) => db.query('INSERT INTO "ops"."case" (id, kind) values ($1, $2)', [1, k]);`,
      'apps/api/src/reads.ts': "// insert into ops.case\nexport const f = (db) => db.query('select 1 from ops.case');",
    });
    expect(misplaced(found)).toEqual([`${FIXTURE}: inserts into ops.case and is not in MAY_INSERT`, 'apps/worker/src/fixture.ts: inserts into ops.case and is not in MAY_INSERT']);
  });

  it('is told of a kind of a queue that nothing opens and nobody named, and of a name that no longer applies', () => {
    const found = beside({ [FIXTURE]: `${OPEN}export async function f(db, now, x) { ${call("kind: 'suspense'")} ${call('kind: pick(x)')} }` });
    const queues = ['suspense', 'velocity', 'sanctions_hit'];
    const elsewhere = { [`${FIXTURE} pick(x)`]: ['velocity'] };
    expect(unopened(found, {}, elsewhere, queues)).toEqual(['sanctions_hit is opened by no source and is not in UNOPENED']);
    expect(unopened(found, { sanctions_hit: 'why' }, elsewhere, queues)).toEqual([]);
    expect(unopened(found, { sanctions_hit: '' }, elsewhere, queues)).toEqual(['sanctions_hit is opened by no source and is not in UNOPENED']);
    expect(unopened(found, { sanctions_hit: 'why', suspense: 'why', gone: 'why' }, elsewhere, queues)).toEqual([
      'suspense is opened by a source or is in no queue: take it off UNOPENED', 'gone is opened by a source or is in no queue: take it off UNOPENED',
    ]);
  });

  it('the typed openers take a kind of either queue and no other', () => {
    const c = { dedupeKey: 'k', severity: 'high', payload: {}, now: new Date(0) } as const;
    // Never called: `pnpm typecheck` holds it, and fails on a directive that has no error under it.
    const typed = (db: SqlClient) => [
      openCase(db, { ...c, kind: 'suspense' }),
      openCase(db, { ...c, kind: 'recon_break' }),
      // @ts-expect-error -- a kind outside the union
      openCase(db, { ...c, kind: 'made_up' }),
      // @ts-expect-error -- a kind outside the union
      reopenableCase(db, { ...c, kind: 'made_up' }),
      // @ts-expect-error -- a kind outside the union
      upsertPaymentCase(db, { ...c, kind: 'made_up', paymentIds: [] }),
    ];
    expect(typed).toBeTypeOf('function');
  });

  it('a kind named for an expression the scan cannot read is held to the queues too', () => {
    const files = { [FIXTURE]: `${OPEN}export async function f(db, now, x) { ${call('kind: pick(x)')} }` };
    expect(said(files, [], { [`${FIXTURE} pick(x)`]: ['suspense'] })).toEqual([]);
    expect(said(files, [], { [`${FIXTURE} pick(x)`]: ['suspense', 'made_up'] })).toEqual([`${FIXTURE}: made_up is in no queue`]);
  });

  it('the ops kinds are the enum of the contract, each once, and none of them is an alert', () => {
    const contract = /^ {4}OpsCaseKind:\n {6}type: string\n {6}enum: \[([^\]]+)\]/m.exec(text('contracts/openapi.yaml'))![1]!.split(/,\s*/);
    expect([...contract].sort()).toEqual([...OPS_CASE_KINDS].sort());
    expect(new Set(OPS_CASE_KINDS).size).toBe(OPS_CASE_KINDS.length);
    expect(OPS_CASE_KINDS.filter((k) => (ALERT_KINDS as readonly string[]).includes(k))).toEqual([]);
  });
});
