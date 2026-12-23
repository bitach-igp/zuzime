// T-1848 (REQ-NOT-001): a notice turns money into text in one place, `noticeAmount`, in the notice's language. This reads the sources of the API and the
// worker and judges the `data` of every notice: each object literal that has `data` beside a `template` or a `locale`, and each message given to `notify.send(`.
// The data is refused when it holds a `currency` key; an amount key that is not a `noticeAmount(` call in the notice's own `locale`; or, under any other key,
// a value that names minor units, an amount or a currency, or that calls the money format.
// How it sees data that is not written in the call: a constant is read where it is declared, a spread and both sides of a condition where they stand, a parameter of a
// private method or of a function the file does not export at every call of it, and a helper of the same file at what it returns. Data it cannot read that way
// (an imported helper, a parameter of an exported function, a computed key, an object written to after it is built) is refused, not passed.
// What it cannot see: text under a harmless name that arrives already made, from another file or from a stored row; a sender outside the two `src` trees.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

interface Notice {
  file: string;
  line: number;
  /** The keys of its data; one that is there only sometimes ends in `?`. */
  keys: string[];
  problems: string[];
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

/** Every notice of one source. */
function notices(file: string, source: string): Notice[] {
  // Parsing is the slow part, and a source with neither word sends no notice.
  if (!/\bdata\b/.test(source) && !/notify/i.test(source)) return [];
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
  /** What a parameter is given at every call, or `undefined` when a call can be out of sight. */
  const given = (p: ts.ParameterDeclaration): ts.Expression[] | undefined => {
    const fn = p.parent;
    if (!isFn(fn) || p.dotDotDotToken) return undefined;
    const holder = ts.isVariableDeclaration(fn.parent) ? fn.parent : fn;
    const name = 'name' in holder && holder.name && ts.isIdentifier(holder.name) ? holder.name.text : undefined;
    const outside = ts.isMethodDeclaration(fn) ? !has(fn, ts.SyntaxKind.PrivateKeyword) : ts.isVariableDeclaration(holder) ? has(holder.parent.parent, ts.SyntaxKind.ExportKeyword) : has(fn, ts.SyntaxKind.ExportKeyword);
    if (name === undefined || outside) return undefined;
    const at = fn.parameters.indexOf(p);
    const out: ts.Expression[] = p.initializer ? [p.initializer] : [];
    for (const n of all) {
      if (!ts.isIdentifier(n) || n.text !== name || n.parent === holder) continue;
      const ref = ts.isPropertyAccessExpression(n.parent) && n.parent.name === n ? n.parent : n;
      if (ts.isMethodDeclaration(fn) !== (ref !== n)) continue;
      if (!ts.isCallExpression(ref.parent) || ref.parent.expression !== ref || ref.parent.arguments.slice(0, at + 1).some(ts.isSpreadElement)) return undefined;
      const arg = ref.parent.arguments[at];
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
  const judge = (e: ts.Expression, locale: string | undefined, out: Notice, sometimes: boolean, seen: Set<ts.Node>): void => {
    const v = unwrap(e);
    const again = (next: ts.Expression, maybe = sometimes) => judge(next, locale, out, maybe, seen);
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
      const parts = d && ts.isParameter(d) ? given(d) : constant(d);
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

  /** The object literals a message is made of: itself, a constant it names, and what it spreads. */
  const literalsOf = (e: ts.Expression): ts.ObjectLiteralExpression[] => {
    const v = unwrap(e);
    if (ts.isIdentifier(v)) {
      const init = constant(declared(v));
      return init ? literalsOf(init) : [];
    }
    return ts.isObjectLiteralExpression(v) ? [v, ...v.properties.flatMap((p) => (ts.isSpreadAssignment(p) ? literalsOf(p.expression) : []))] : [];
  };

  const messages: { at: ts.Node; literals: ts.ObjectLiteralExpression[] }[] = [];
  for (const n of all) {
    if (ts.isObjectLiteralExpression(n) && prop(n, 'data') && (prop(n, 'template') || prop(n, 'locale'))) messages.push({ at: n, literals: [n] });
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === 'send' && /notif(y|ier)\)?$/i.test(n.expression.expression.getText())) {
      const literals = n.arguments.flatMap(literalsOf);
      if (!literals.some((l) => literals.length === 1 && messages.some((m) => m.at === l))) messages.push({ at: n, literals });
    }
  }
  const judged = new Set<ts.Node>();
  return messages.flatMap(({ at, literals }) => {
    const notice: Notice = { file, line: tree.getLineAndCharacterOfPosition(at.getStart()).line + 1, keys: [], problems: [] };
    const data = literals.flatMap((l) => prop(l, 'data') ?? []);
    if (data.length === 0) return [{ ...notice, problems: ['a message whose data the scan cannot read'] }];
    const fresh = data.filter((p) => !judged.has(p));
    if (fresh.length === 0) return [];
    const locale = literals.map((l) => valueOf(prop(l, 'locale'))).find((x) => x !== undefined)?.getText();
    for (const p of fresh) {
      judged.add(p);
      const value = valueOf(p);
      if (value) judge(value, locale, notice, false, new Set());
      else notice.problems.push('data the scan cannot read');
    }
    return [notice];
  });
}

const refused = (source: string): string[] => notices('x.ts', source).flatMap((n) => n.problems);

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const tree = (dir: string): string[] =>
  readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
    const path = `${dir}/${e.name}`;
    if (e.isDirectory()) return tree(path);
    return /\.ts$/.test(e.name) && !/\.(test|d)\.ts$/.test(e.name) ? [path] : [];
  });

/** Each file with an amount in a notice, and the templates it sends one in. */
const SENDERS: Record<string, readonly string[]> = {
  'apps/api/src/p2p/request-notices.ts': ['p2p.request_received', 'p2p.request_declined'],
  'apps/api/src/p2p/send.ts': ['money.p2p_received'],
  'apps/api/src/payouts/service.ts': ['money.payout_checking', 'money.payout_failed'],
  'apps/api/src/wallet/load-notices.ts': ['wallet.load.failed', 'wallet.load.released', 'wallet.load.returned'],
  'apps/api/src/wallet/per-diem-notices.ts': ['wallet.perdiem.credit', 'wallet.perdiem.debit'],
};

describe('REQ-NOT-001: no notice carries raw money', () => {
  const read = () => [...tree('apps/api/src'), ...tree('apps/worker/src')].flatMap((f) => notices(f, readFileSync(join(ROOT, f), 'utf8')));

  it('every notice of the API and the worker is read, and none holds minor units, a currency or an amount made elsewhere', () => {
    const found = read();
    expect(found.flatMap((n) => n.problems.map((p) => `${n.file}:${n.line} ${p}`))).toEqual([]);
    // The staff mailbox, a message built before its call, one spread into it, and data given through a parameter are all seen.
    for (const f of ['admin/staff-auth', 'auth/auth-events', 'wallet/load-notices']) expect(found.some((n) => n.file === `apps/api/src/${f}.ts`)).toBe(true);
    expect(found.find((n) => n.file === 'apps/worker/src/billing/dunning.ts')!.keys).toEqual(expect.arrayContaining(['membershipId', 'reason', 'retryDays', 'termEnd']));
  }, 60_000);

  it('the placeholder table states the data keys of every template with an amount', () => {
    const doc = readFileSync(join(ROOT, 'docs/setup/notify-aws.md'), 'utf8');
    const table = new Map([...doc.matchAll(/^\| `([\w.]+)` \| [^|]+ \| ([^|]+) \|/gm)].map((m) => [m[1]!, [...m[2]!.matchAll(/`(\w+)`/g)].map((k) => k[1]!)]));
    const withAmount = read().filter((n) => n.keys.includes('amount'));
    expect([...new Set(withAmount.map((n) => n.file))].sort()).toEqual(Object.keys(SENDERS));
    expect([...table.keys()].sort()).toEqual(Object.values(SENDERS).flat().sort());
    for (const n of withAmount) for (const template of SENDERS[n.file]!) {
      const always = n.keys.filter((k) => !k.endsWith('?'));
      const keys = table.get(template)!;
      expect(keys, template).toEqual(expect.arrayContaining(always));
      expect([...always, ...n.keys.map((k) => k.replace('?', ''))], template).toEqual(expect.arrayContaining(keys));
    }
    expect(table.get('money.payout_failed')).toContain('reason');
    expect(table.get('money.payout_checking')).not.toContain('reason');
  }, 60_000);

  const IMPORTS = "import { noticeAmount } from '../notify/amount.ts';\n";
  const send = (data: string) => `this.d.notify.send({ channel: 'sms', to, template: 'a.b', locale, data: ${data}, category: 'money' }, key);`;

  it('a planted raw amount and a planted `currency` key fail', () => {
    expect(refused(IMPORTS + send('{ amount: t.amount.minor.toString() }'))).toEqual(['amount is not a noticeAmount( call']);
    expect(refused(IMPORTS + send('{ amount }'))).toEqual(['amount is not a noticeAmount( call']);
    expect(refused(IMPORTS + send('{ amount: format(m, "he-IL") }'))).toEqual(['amount is not a noticeAmount( call']);
    expect(refused(IMPORTS + send('{ amount: noticeAmount(m, locale), currency: m.currency }'))).toEqual(['a currency key']);
    expect(refused(IMPORTS + send('{ total: t.received.minor.toString() }'))).toEqual(['money under the key total']);
    expect(refused(IMPORTS + send('{ amount: noticeAmount(m, locale), id: t.id }'))).toEqual([]);
  });

  it('an amount in another language than the notice fails, and so does a function that only has the name', () => {
    expect(refused(IMPORTS + send("{ amount: noticeAmount(m, 'en') }"))).toEqual(["amount is not in the notice's locale"]);
    expect(refused(send('{ amount: noticeAmount(m, locale) }'))).toEqual(['amount is not a noticeAmount( call']);
    // The staff mailbox: in English, by the same helper.
    const staff = (language: string) => `${IMPORTS}notify.send({ channel: 'email', to: alertTo, template: 'zuz_staff.x', locale: 'en', data: { amount: noticeAmount(m, ${language}) } }, key);`;
    expect(refused(staff("'en'"))).toEqual([]);
    expect(refused(staff("'he'"))).toHaveLength(1);
  });

  it('raw money that reaches the data through a variable, a parameter, a spread, a condition or a helper fails', () => {
    const planted = [
      `const data = { amount: t.amount.minor.toString() };\n${send('data')}`,
      `const total = t.amount.minor.toString();\n${send('{ total }')}`,
      `const { minor: units } = t.sum;\n${send('{ units }')}`,
      `const extra = { currency: 'USD' };\n${send('{ id, ...extra }')}`,
      send("{ id, ...(t.held ? { amount: t.sum } : {}) }"),
      `function dataOf(t) { return { amount: String(t.sum) }; }\n${send('dataOf(t)')}`,
      `const text = (t) => toDecimal(t.sum);\n${send('{ total: text(t) }')}`,
      `function label(t) { return String(t.sum.minor); }\n${send('{ total: label(t) }')}`,
      `class S { label(t) { return String(t.sum.minor); }\n run(t) { ${send('{ total: this.label(t) }')} } }`,
      `const notice = { template: 'a.b', locale, data: { amount } };\nthis.d.notify.send(partyId, { channel: 'sms', to, ...notice }, key);`,
      `class S { run(m) { return this.tell(m, 'a.b', { amount: m.sum }); }\n private tell(m, template: string, data: Record<string, string>) { ${send('{ id: m.id, ...data }')} } }`,
      `class S { run(m) { return this.tell(m, String(m.sum.minor)); }\n private tell(m, text: string) { ${send('{ text }')} } }`,
    ];
    for (const source of planted) expect(refused(IMPORTS + source), source).toHaveLength(1);
  });

  it('data the scan cannot read fails', () => {
    const planted = [
      send('dataFor(t)'),
      `export function tell(data: Record<string, string>) { ${send('data')} }\ntell({ id });`,
      `class S { run() { this.tell({ id }); }\n tell(data: Record<string, string>) { ${send('data')} } }`,
      `const data = {};\ndata.total = units;\n${send('data')}`,
      `let data = {};\n${send('data')}`,
      send('{ [key]: units }'),
      'this.d.notify.send(messageFor(t), key);',
    ];
    for (const source of planted) expect(refused(IMPORTS + source), source).toHaveLength(1);
  });
});
