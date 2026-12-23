// How a notice is read from the source (T-1848, T-1849, REQ-NOT-001): each object literal that has `data` beside a `template` or a `locale`, and
// each message given to `notify.send(` or `noticeGate.send(`. For tests and tools; nothing in the running service imports it.
// Two readings. `keys` and `problems`: the data of the notice and what `amount-scan.test.ts` refuses in it. `sends`: each template on each channel
// with the data keys that very call passes, which `copy.test.ts` and `staff-mail-templates.test.ts` hold the copy to, and whether the gate sends it, which
// `gate-scan.test.ts` judges.
// The data is refused when it holds a `currency` key; an amount key that is not a `noticeAmount(` call in the notice's own `locale`; or, under any other key,
// a value that names minor units, an amount or a currency, or that calls the money format.
// A notice for the gate (T-1853) has no `locale`, and its `amount` stands beside its data as `Money`: it is read as a data key, since the gate makes the text of it.
// How it sees data that is not written in the call: a constant is read where it is declared, a spread and both sides of a condition where they stand, a parameter of a
// private method or of a function the file does not export at every call of it, and a helper of the same file at what it returns. Data it cannot read that way
// (an imported helper, a parameter of an exported function, a computed key, an object written to after it is built) is refused, not passed.
// What it cannot see: text under a harmless name that arrives already made, from another file or from a stored row; a sender outside the folders it is given.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

/** One template on one channel, as one call of a sender gives it. */
export interface Send {
  file: string;
  line: number;
  template: string;
  channel: string;
  category: string | undefined;
  /** Whether it goes through `NoticeGate`: every use of the message is a call of the gate's `send`, and it names no address and no language. */
  gate: boolean;
  /** Every data key this call passes. */
  keys: string[];
  /** The keys among them that are there only sometimes. */
  sometimes: string[];
}

export interface Notice {
  file: string;
  line: number;
  /** The keys of its data; one that is there only sometimes ends in `?`. */
  keys: string[];
  problems: string[];
  sends: Send[];
  /** Why a template or a channel of this notice could not be read. */
  unread: string[];
}

const MONEY_NAME = /minor|amount|currency/i;
const MONEY_CALL = new Set(['format', 'formatMoney', 'toDecimal', 'toWire']);
const IMPORT = /import \{[^}]*\bnoticeAmount\b[^}]*\} from '(@zuz\/api|\.\.?)\/(notify\/)?amount(\.ts)?'/;

type Fn = ts.FunctionDeclaration | ts.MethodDeclaration | ts.ArrowFunction | ts.FunctionExpression;
type Named = ts.VariableDeclaration | ts.ParameterDeclaration | ts.FunctionDeclaration | ts.BindingElement;

const unwrap = (e: ts.Expression): ts.Expression =>
  ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e) || ts.isNonNullExpression(e) || ts.isTypeAssertionExpression(e) || ts.isAwaitExpression(e) ? unwrap(e.expression) : e;
const nameOf = (p: ts.ObjectLiteralElementLike): string | undefined => (p.name && (ts.isIdentifier(p.name) || ts.isStringLiteralLike(p.name)) ? p.name.text : undefined);
const valueOf = (p: ts.ObjectLiteralElementLike | undefined): ts.Expression | undefined => (p && ts.isPropertyAssignment(p) ? p.initializer : p && ts.isShorthandPropertyAssignment(p) ? p.name : undefined);
const prop = (o: ts.ObjectLiteralExpression, name: string) => o.properties.find((p) => nameOf(p) === name);
const has = (n: ts.Node, kind: ts.SyntaxKind) => ts.canHaveModifiers(n) && (ts.getModifiers(n) ?? []).some((m) => m.kind === kind);
const isFn = (n: ts.Node | undefined): n is Fn => n !== undefined && (ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n) || ts.isArrowFunction(n) || ts.isFunctionExpression(n));

/**
 * Values no literal of the sender's own file holds, by file and expression. `receipt.template`: the per-diem notice whose push failed, one of the two the
 * same file sends first.
 */
export const ELSEWHERE: Readonly<Record<string, readonly string[]>> = {
  'apps/api/src/wallet/per-diem-notices.ts receipt.template': ['wallet.perdiem.debit', 'wallet.perdiem.credit'],
};

/** What the parameters of the function around a notice are at one call of it. */
type Bound = ReadonlyMap<ts.Node, ts.Expression | undefined>;
const UNBOUND: Bound = new Map();

/** `notify.send` or `noticeGate.send`, whatever holds the port or the gate. */
const isPortSend = (e: ts.Node): boolean => ts.isPropertyAccessExpression(e) && e.name.text === 'send' && /(notif(y|ier)|noticeGate)\)?$/i.test(e.expression.getText());

/** Every notice of one source. `constants` are the string constants other files export, by name. */
export function notices(file: string, source: string, constants: ReadonlyMap<string, string> = new Map()): Notice[] {
  // Parsing is the slow part, and a source with neither word sends no notice.
  if (!/\bdata\b/.test(source) && !/notify|noticeGate/i.test(source)) return [];
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const all: ts.Node[] = [];
  const collect = (n: ts.Node): void => {
    all.push(n);
    ts.forEachChild(n, collect);
  };
  collect(tree);
  const imported = IMPORT.test(source);

  const boundIn = (name: ts.BindingName, text: string, whole: Named): Named | undefined => {
    if (ts.isIdentifier(name)) return name.text === text ? whole : undefined;
    for (const e of name.elements) if (!ts.isOmittedExpression(e)) {
      const hit = boundIn(e.name, text, e);
      if (hit) return hit;
    }
    return undefined;
  };
  /** Where a name is declared, by the nearest scope that declares it. */
  const declared = (id: ts.Identifier): Named | undefined => {
    for (let at: ts.Node | undefined = id.parent; at; at = at.parent) {
      if (isFn(at) || ts.isConstructorDeclaration(at)) for (const p of at.parameters) {
        const hit = boundIn(p.name, id.text, p);
        if (hit) return hit;
      }
      const lists = ts.isBlock(at) || ts.isSourceFile(at) || ts.isCaseClause(at) ? at.statements.flatMap((s) => (ts.isVariableStatement(s) ? [s.declarationList] : [])) : (ts.isForOfStatement(at) || ts.isForStatement(at)) && at.initializer && ts.isVariableDeclarationList(at.initializer) ? [at.initializer] : [];
      for (const d of lists.flatMap((l) => l.declarations)) {
        const hit = boundIn(d.name, id.text, d);
        if (hit) return hit;
      }
      if (ts.isBlock(at) || ts.isSourceFile(at)) for (const s of at.statements) if (ts.isFunctionDeclaration(s) && s.name?.text === id.text) return s;
    }
    return undefined;
  };

  /** The function a call names, when this file holds it: `f(…)` or `this.f(…)`. */
  const callee = (call: ts.CallExpression): Fn | undefined => {
    const e = unwrap(call.expression);
    if (ts.isIdentifier(e)) {
      const d = declared(e);
      const init = d && ts.isVariableDeclaration(d) && d.initializer ? unwrap(d.initializer) : d;
      return isFn(init) ? init : undefined;
    }
    if (ts.isPropertyAccessExpression(e) && e.expression.kind === ts.SyntaxKind.ThisKeyword) return all.find((n): n is ts.MethodDeclaration => ts.isMethodDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === e.name.text);
    return undefined;
  };
  const returns = (fn: Fn): ts.Expression[] => {
    if (fn.body && !ts.isBlock(fn.body)) return [fn.body];
    const out: ts.Expression[] = [];
    const walk = (n: ts.Node): void => {
      if (isFn(n)) return;
      if (ts.isReturnStatement(n) && n.expression) out.push(n.expression);
      ts.forEachChild(n, walk);
    };
    if (fn.body) ts.forEachChild(fn.body, walk);
    return out;
  };
  /** Every call of a function, or `undefined` when a call can be out of sight. */
  const callsOf = (fn: Fn): ts.CallExpression[] | undefined => {
    const holder = ts.isVariableDeclaration(fn.parent) ? fn.parent : fn;
    const name = 'name' in holder && holder.name && ts.isIdentifier(holder.name) ? holder.name.text : undefined;
    const outside = ts.isMethodDeclaration(fn) ? !has(fn, ts.SyntaxKind.PrivateKeyword) : ts.isVariableDeclaration(holder) ? has(holder.parent.parent, ts.SyntaxKind.ExportKeyword) : has(fn, ts.SyntaxKind.ExportKeyword);
    if (name === undefined || outside) return undefined;
    const out: ts.CallExpression[] = [];
    for (const n of all) {
      if (!ts.isIdentifier(n) || n.text !== name || n.parent === holder) continue;
      const ref = ts.isPropertyAccessExpression(n.parent) && n.parent.name === n ? n.parent : n;
      // A method of the same name as the port's own `send` is not what `notify.send` calls.
      if (ts.isMethodDeclaration(fn) !== (ref !== n) || isPortSend(ref)) continue;
      if (!ts.isCallExpression(ref.parent) || ref.parent.expression !== ref) return undefined;
      out.push(ref.parent);
    }
    return out;
  };
  /** What a parameter is given at every call, or `undefined` when a call can be out of sight. */
  const given = (p: ts.ParameterDeclaration): ts.Expression[] | undefined => {
    const fn = p.parent;
    if (!isFn(fn) || p.dotDotDotToken) return undefined;
    const calls = callsOf(fn);
    if (!calls) return undefined;
    const at = fn.parameters.indexOf(p);
    const out: ts.Expression[] = p.initializer ? [p.initializer] : [];
    for (const call of calls) {
      if (call.arguments.slice(0, at + 1).some(ts.isSpreadElement)) return undefined;
      const arg = call.arguments[at];
      if (arg) out.push(arg);
      else if (!p.initializer && !p.questionToken) return undefined;
    }
    return out.length > 0 ? out : undefined;
  };
  /** Whether a constant's object is written to after it is built. */
  const written = (d: ts.VariableDeclaration): boolean =>
    all.some((n) => {
      const target = ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken ? n.left : ts.isCallExpression(n) && n.expression.getText() === 'Object.assign' ? n.arguments[0] : undefined;
      let root: ts.Node | undefined = target;
      while (root && (ts.isPropertyAccessExpression(root) || ts.isElementAccessExpression(root))) root = root.expression;
      return root !== undefined && ts.isIdentifier(root) && declared(root) === d;
    });
  const constant = (d: Named | undefined): ts.Expression | undefined => (d && ts.isVariableDeclaration(d) && d.initializer && d.parent.flags & ts.NodeFlags.Const && !written(d) ? d.initializer : undefined);

  /** Whether a value names money, or a constant, an argument or a helper it is made of does. */
  const raw = (node: ts.Node, seen: Set<ts.Node>): boolean => {
    if (seen.has(node)) return false;
    seen.add(node);
    if (ts.isTypeNode(node)) return false;
    if (ts.isCallExpression(node)) {
      const called = node.expression;
      if (ts.isIdentifier(called) && MONEY_CALL.has(called.text)) return true;
      const fn = callee(node);
      if (fn && returns(fn).some((r) => raw(r, seen))) return true;
    }
    if (ts.isIdentifier(node)) {
      if (MONEY_NAME.test(node.text)) return true;
      const isName = (ts.isPropertyAccessExpression(node.parent) && node.parent.name === node) || (ts.isPropertyAssignment(node.parent) && node.parent.name === node);
      const d = isName ? undefined : declared(node);
      if (d && ts.isVariableDeclaration(d)) return d.initializer !== undefined && raw(d.initializer, seen);
      if (d && ts.isParameter(d)) return (given(d) ?? []).some((a) => raw(a, seen));
      if (d && ts.isBindingElement(d)) {
        let whole: ts.Node = d;
        while (!ts.isVariableDeclaration(whole) && !ts.isParameter(whole)) whole = whole.parent;
        return (d.propertyName !== undefined && MONEY_NAME.test(d.propertyName.getText())) || (whole.initializer !== undefined && raw(whole.initializer, seen));
      }
      return false;
    }
    return ts.forEachChild(node, (c) => raw(c, seen)) ?? false;
  };

  /** Judges one `data` expression; `sometimes` marks the keys of a conditional part. */
  const judge = (e: ts.Expression, locale: string | undefined, out: Pick<Notice, 'keys' | 'problems'>, sometimes: boolean, seen: Set<ts.Node>, bound: Bound = UNBOUND): void => {
    const v = unwrap(e);
    const again = (next: ts.Expression, maybe = sometimes) => judge(next, locale, out, maybe, seen, bound);
    const unread = () => void out.problems.push(`data the scan cannot read: ${v.getText().slice(0, 60)}`);
    if (ts.isConditionalExpression(v)) return [v.whenTrue, v.whenFalse].forEach((x) => again(x, true));
    if (ts.isBinaryExpression(v) && v.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) return again(v.right, true);
    if (ts.isObjectLiteralExpression(v)) {
      for (const p of v.properties) {
        if (ts.isSpreadAssignment(p)) {
          again(p.expression);
          continue;
        }
        const key = nameOf(p);
        const value = valueOf(p);
        if (key === undefined || value === undefined) {
          out.problems.push(`a key the scan cannot read: ${p.getText().slice(0, 60)}`);
          continue;
        }
        out.keys.push(sometimes ? `${key}?` : key);
        if (/currency/i.test(key)) out.problems.push(`a ${key} key`);
        else if (/amount/i.test(key)) {
          const call = unwrap(value);
          if (!imported || !ts.isCallExpression(call) || call.expression.getText() !== 'noticeAmount') out.problems.push(`${key} is not a noticeAmount( call`);
          else if (call.arguments[1]?.getText() !== locale) out.problems.push(`${key} is not in the notice's locale`);
        } else if (raw(value, new Set())) out.problems.push(`money under the key ${key}`);
      }
      return;
    }
    if (seen.has(v)) return unread();
    seen.add(v);
    if (ts.isIdentifier(v)) {
      const d = declared(v);
      const parts = d && ts.isParameter(d) ? (bound.get(d) ?? given(d)) : constant(d);
      if (parts === undefined) return unread();
      return (Array.isArray(parts) ? parts : [parts as ts.Expression]).forEach((x) => again(x));
    }
    if (ts.isCallExpression(v)) {
      const fn = callee(v);
      const parts = fn ? returns(fn) : [];
      return parts.length > 0 ? parts.forEach((x) => again(x)) : unread();
    }
    unread();
  };

  /** The values a string expression can have, or `undefined` when one cannot be read. A value that is not there (`undefined`) is left out. */
  const strings = (e: ts.Expression, bound: Bound, seen: ReadonlySet<ts.Node> = new Set()): string[] | undefined => {
    const v = unwrap(e);
    const known = ELSEWHERE[`${file} ${v.getText()}`];
    if (known) return [...known];
    if (seen.has(v)) return undefined;
    const each = (parts: readonly (ts.Expression | undefined)[] | undefined): string[] | undefined => {
      const read = parts?.map((p) => (p ? strings(p, bound, new Set([...seen, v])) : undefined));
      return read && read.length > 0 && read.every((r) => r !== undefined) ? [...new Set(read.flat())] : undefined;
    };
    if (ts.isStringLiteralLike(v)) return [v.text];
    if (ts.isConditionalExpression(v)) return each([v.whenTrue, v.whenFalse]);
    if (ts.isTemplateExpression(v)) {
      return v.templateSpans.reduce<string[] | undefined>((heads, span) => {
        const values = each([span.expression]);
        return values && heads?.flatMap((h) => values.map((x) => h + x + span.literal.text));
      }, [v.head.text]);
    }
    if (ts.isIdentifier(v)) {
      if (v.text === 'undefined') return [];
      const d = declared(v);
      if (!d) return constants.has(v.text) ? [constants.get(v.text)!] : undefined;
      if (ts.isParameter(d)) return each(bound.has(d) ? [bound.get(d)] : given(d));
      return each([constant(d)]);
    }
    // One value of a constant table, whatever the key.
    if (ts.isElementAccessExpression(v) && ts.isIdentifier(v.expression)) {
      const init = constant(declared(v.expression));
      const table = init && unwrap(init);
      return table && ts.isObjectLiteralExpression(table) ? each(table.properties.map(valueOf)) : undefined;
    }
    return undefined;
  };

  /** The object literals a message is made of: itself, a constant it names, and what it spreads. */
  const literalsOf = (e: ts.Expression): ts.ObjectLiteralExpression[] => {
    const v = unwrap(e);
    if (ts.isIdentifier(v)) {
      const init = constant(declared(v));
      return init ? literalsOf(init) : [];
    }
    return ts.isObjectLiteralExpression(v) ? [v, ...v.properties.flatMap((p) => (ts.isSpreadAssignment(p) ? literalsOf(p.expression) : []))] : [];
  };

  /** The gate by its name, or a constant that is the gate. */
  const isGate = (e: ts.Expression): boolean => {
    const v = unwrap(e);
    if ((ts.isIdentifier(v) && v.text === 'noticeGate') || (ts.isPropertyAccessExpression(v) && v.name.text === 'noticeGate')) return true;
    const init = ts.isIdentifier(v) ? constant(declared(v)) : undefined;
    return init !== undefined && isGate(init);
  };
  const isGateSend = (n: ts.Node): boolean => ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === 'send' && isGate(n.expression.expression);
  /** Whether each use of a value, through the constants that hold it and the messages it is spread into, is a call of the gate's `send`. */
  const givenToGate = (n: ts.Node): boolean => {
    const at = n.parent;
    if (ts.isCallExpression(at)) return at.expression !== n && isGateSend(at);
    if (ts.isSpreadAssignment(at)) return givenToGate(at.parent);
    if (ts.isVariableDeclaration(at) && ts.isIdentifier(at.name) && constant(at)) {
      const uses = all.filter((u): u is ts.Identifier => ts.isIdentifier(u) && u !== at.name && u.text === (at.name as ts.Identifier).text && declared(u) === at);
      return uses.length > 0 && uses.every(givenToGate);
    }
    return ts.isExpression(at) && unwrap(at) !== at && givenToGate(at);
  };
  /** A message is the gate's when every literal it is made of goes there only: a part that is also sent another way is not. */
  const throughGate = (at: ts.Node, literals: readonly ts.ObjectLiteralExpression[]) => (!ts.isCallExpression(at) || isGateSend(at)) && literals.every(givenToGate) && !literals.some((l) => prop(l, 'to') || prop(l, 'locale'));

  /** Whether a message is the gate's and gives it an amount: the notice then has the key `amount`. */
  const gateAmount = (literals: readonly ts.ObjectLiteralExpression[]) => literals.some((l) => prop(l, 'amount')) && !literals.some((l) => prop(l, 'locale'));

  const messages: { at: ts.Node; literals: ts.ObjectLiteralExpression[] }[] = [];
  for (const n of all) {
    if (ts.isObjectLiteralExpression(n) && prop(n, 'data') && (prop(n, 'template') || prop(n, 'locale'))) messages.push({ at: n, literals: [n] });
    if (ts.isCallExpression(n) && isPortSend(n.expression)) {
      const literals = n.arguments.flatMap(literalsOf);
      if (!literals.some((l) => literals.length === 1 && messages.some((m) => m.at === l))) messages.push({ at: n, literals });
    }
  }
  /** What a message sends: once for each call of the function around it, with that call's arguments. */
  const sendsOf = (at: ts.Node, literals: ts.ObjectLiteralExpression[], line: number): Pick<Notice, 'sends' | 'unread'> => {
    // The first literal that has the key, as written: a sender that names one twice is refused below, since a later one would win.
    const value = (key: string) => literals.map((l) => valueOf(prop(l, key))).find((x) => x !== undefined);
    const [template, channel, category, data] = ['template', 'channel', 'category', 'data'].map(value);
    let fn: ts.Node | undefined = at;
    while (fn && !isFn(fn)) fn = fn.parent;
    const calls = fn && fn.parameters.length > 0 ? callsOf(fn) : undefined;
    const bounds: Bound[] = calls?.length ? calls.map((c) => new Map(fn!.parameters.map((p, i) => [p, c.arguments[i] ?? p.initializer] as const))) : [UNBOUND];
    const twice = ['template', 'channel', 'category', 'data'].filter((k) => literals.filter((l) => prop(l, k)).length > 1);
    const gate = throughGate(at, literals);
    const out: Pick<Notice, 'sends' | 'unread'> = { sends: [], unread: twice.map((k) => `a message that names its ${k} twice`) };
    for (const bound of bounds) {
      const templates = template && strings(template, bound);
      const channels = channel && strings(channel, bound);
      if (!templates?.length) out.unread.push(`a template the scan cannot read: ${template?.getText() ?? 'none'}`);
      if (!channels?.length) out.unread.push(`a channel the scan cannot read: ${channel?.getText() ?? 'none'}`);
      const read = { keys: [] as string[], problems: [] as string[] };
      if (data) judge(data, undefined, read, false, new Set(), bound);
      if (gateAmount(literals)) read.keys.push('amount');
      // The amount rules are the notice's own; here only data that could not be read matters.
      out.unread.push(...read.problems.filter((p) => p.includes('cannot read')));
      const bare = (k: string) => k.replace('?', '');
      const always = new Set(read.keys.filter((k) => !k.endsWith('?')));
      const keys = [...new Set(read.keys.map(bare))];
      const kind = category && strings(category, bound);
      for (const t of templates ?? []) for (const c of channels ?? []) out.sends.push({ file, line, template: t, channel: c, category: kind?.length === 1 ? kind[0] : undefined, gate, keys, sometimes: keys.filter((k) => !always.has(k)) });
    }
    return out;
  };

  const judged = new Set<ts.Node>();
  return messages.flatMap(({ at, literals }) => {
    const line = tree.getLineAndCharacterOfPosition(at.getStart()).line + 1;
    // A part spread into another message is told with that message.
    const part = messages.some((m) => m.at !== at && m.literals.some((l) => l === at));
    const notice: Notice = { file, line, keys: [], problems: [], ...(part ? { sends: [], unread: [] } : sendsOf(at, literals, line)) };
    const data = literals.flatMap((l) => prop(l, 'data') ?? []);
    if (data.length === 0) return [{ ...notice, problems: ['a message whose data the scan cannot read'] }];
    const fresh = data.filter((p) => !judged.has(p));
    if (fresh.length === 0) return notice.sends.length + notice.unread.length > 0 ? [notice] : [];
    const locale = literals.map((l) => valueOf(prop(l, 'locale'))).find((x) => x !== undefined)?.getText();
    for (const p of fresh) {
      judged.add(p);
      const value = valueOf(p);
      if (value) judge(value, locale, notice, false, new Set());
      else notice.problems.push('data the scan cannot read');
    }
    if (gateAmount(literals)) notice.keys.push('amount');
    return [notice];
  });
}

export const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const tree = (dir: string): string[] =>
  readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
    const path = `${dir}/${e.name}`;
    if (e.isDirectory()) return tree(path);
    return /\.ts$/.test(e.name) && !/\.(test|d)\.ts$/.test(e.name) ? [path] : [];
  });

/** The sources that send notices: the API, the worker, and the adapters that send one themselves (the sign-in code). */
export const SENDER_SOURCES = ['apps/api/src', 'apps/worker/src', 'packages/adapters/src'] as const;
/** Every source file under the folders, from the repository's root, tests left out. */
export const sourceFiles = (dirs: readonly string[]): string[] => dirs.flatMap(tree);

/** The sends of one source, and what could not be read. */
export function sendsOf(file: string, source: string, constants?: ReadonlyMap<string, string>): { sent: Send[]; unread: string[] } {
  if (!/\btemplate\b/.test(source) && !/(notif(y|ier)|noticeGate)\)?\.send\(/.test(source)) return { sent: [], unread: [] };
  const found = notices(file, source, constants);
  return { sent: found.flatMap((n) => n.sends), unread: found.flatMap((n) => n.unread.map((u) => `${n.file}:${n.line} ${u}`)) };
}

/** Every send of the source tree. */
export function sends(): { sent: Send[]; unread: string[] } {
  const read = sourceFiles([...SENDER_SOURCES, 'packages/ports/src']).map((f) => [f, readFileSync(join(ROOT, f), 'utf8')] as const);
  // A name exported with two values reads as neither.
  const constants = new Map<string, string>();
  const twice = new Set<string>();
  for (const [, source] of read) for (const m of source.matchAll(/^export const (\w+)(?:: \w+)? = '([^']*)'/gm)) {
    if (constants.has(m[1]!) && constants.get(m[1]!) !== m[2]) twice.add(m[1]!);
    constants.set(m[1]!, m[2]!);
  }
  twice.forEach((name) => constants.delete(name));
  const all = read.filter(([f]) => !f.startsWith('packages/ports/')).map(([f, source]) => sendsOf(f, source, constants));
  return { sent: all.flatMap((a) => a.sent), unread: all.flatMap((a) => a.unread) };
}
