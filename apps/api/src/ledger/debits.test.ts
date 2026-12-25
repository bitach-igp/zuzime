// TST-LED-001 (T-2012, REQ-LED-001): every debit of the ledger is checked or listed. `postNoOverdraft` posts only what a member's wallet holds; `post` and
// `reverse` do not look. So each call of those two, in the API and the worker, is a row of LISTED: the file, the journal's key as the source writes it,
// the accounts it debits, and why the balance check does not apply. A call that is not there fails by file and key, and so does a row with no call.
// How the scan reads the source: with the TypeScript checker, so a call is known by the method it reaches and not by the name of the variable before
// it. The debited accounts are read from the postings where the source writes them out; where they are computed the row says them by hand, with a `~`.
// `postNoOverdraft` checks wallets only: one that debits an `institution_master` needs a guard that reads a balance row. That it reads one is all the scan
// proves; what it compares the balance with is for the tests of that post.
// Postings held in a constant count as written out only while nothing changes the constant or is given it: otherwise they are computed.
// What it cannot see: a ledger handed on under a type of one's own that repeats its methods, the sign of a computed amount, and a table name put together from parts.
import { readFileSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import { describe, expect, it } from 'vitest';
import ts from 'typescript';
import { ROOT, sourceFiles } from '../notify/copy-scan.ts';

const LEDGER = 'apps/api/src/ledger/post.ts';
type Method = 'post' | 'reverse' | 'postNoOverdraft';
const METHODS: ReadonlySet<string> = new Set<Method>(['post', 'reverse', 'postNoOverdraft']);
interface Call {
  file: string;
  method: Method;
  key: string;
  /** Undefined when the source computes them. */
  debits: string[] | undefined;
  /** The guard reads a balance. */
  readsBalance: boolean;
}
interface Scan {
  calls: Call[];
  problems: string[];
}

const LIB_DIR = dirname(ts.getDefaultLibFilePath({}));
const OPTIONS: ts.CompilerOptions = { types: [], lib: ['lib.es2023.d.ts'], strict: true, target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler };
const libs = new Map<string, ts.SourceFile>();
const lib = (file: string): ts.SourceFile => {
  const found = libs.get(file) ?? ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.ESNext, true);
  libs.set(file, found);
  return found;
};

const nodesOf = (tree: ts.Node): ts.Node[] => {
  const out: ts.Node[] = [];
  const walk = (n: ts.Node): void => {
    out.push(n);
    ts.forEachChild(n, walk);
  };
  walk(tree);
  return out;
};
const unwrap = (e: ts.Expression): ts.Expression => (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e) || ts.isNonNullExpression(e) || ts.isAwaitExpression(e) ? unwrap(e.expression) : e);
const textOf = (n: ts.Node): string => n.getText().replace(/\s+/g, ' ');
const isText = (n: ts.Node): boolean => ts.isStringLiteralLike(n) || ts.isTemplateExpression(n);
/** The methods of a list that leave it as it is. */
const READS: ReadonlySet<string> = new Set(['filter', 'map', 'some', 'every', 'find', 'reduce', 'flatMap', 'includes', 'concat', 'slice']);
const BY_METHOD: Record<string, string> = { institutionAccount: 'institution_master', institutionHoldAccount: 'pending', institutionPayoutReserveAccount: 'payout_reserve' };
const BY_ARGUMENT: Record<string, number> = { memberAccount: 1, systemAccount: 0, findSystemAccount: 0 };

/** The calls of the ledger in a set of sources, by path from the repository's root, and what the scan found that no list can hold. */
function scan(sources: ReadonlyMap<string, string>): Scan {
  const trees = new Map([...sources].map(([file, source]) => [`/${file}`, ts.createSourceFile(`/${file}`, source, ts.ScriptTarget.ESNext, true)]));
  const checker = ts
    .createProgram({
      rootNames: [...trees.keys()],
      options: OPTIONS,
      host: {
        getSourceFile: (f) => trees.get(f) ?? (f.startsWith(LIB_DIR) ? lib(f) : undefined),
        fileExists: (f) => trees.has(f),
        readFile: (f) => sources.get(f.slice(1)),
        writeFile: () => undefined,
        getDefaultLibFileName: () => join(LIB_DIR, 'lib.es2023.d.ts'),
        getDefaultLibLocation: () => LIB_DIR,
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
    })
    .getTypeChecker();
  const out: Scan = { calls: [], problems: [] };
  const fileOf = (n: ts.Node): string => n.getSourceFile().fileName.slice(1);
  const declared = (id: ts.Node): ts.Declaration | undefined => {
    const s = ts.isShorthandPropertyAssignment(id.parent) ? checker.getShorthandAssignmentValueSymbol(id.parent) : checker.getSymbolAtLocation(id);
    const target = s && s.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(s) : s;
    return target?.valueDeclaration ?? target?.declarations?.[0];
  };
  const isLedgerMethod = (d: ts.Declaration | undefined): boolean => d !== undefined && fileOf(d) === LEDGER && ts.isMethodDeclaration(d) && METHODS.has(textOf(d.name));
  const isLedgerCall = (n: ts.Node): boolean => ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && isLedgerMethod(declared(n.expression.name));
  /** Whether a use of a constant can change the list or the object it holds: a write into it, a method that is not a known reader, or another holder of it. */
  const changes = (id: ts.Identifier): boolean => {
    let use: ts.Node = id;
    while (((ts.isPropertyAccessExpression(use.parent) || ts.isElementAccessExpression(use.parent)) && use.parent.expression === use) || ts.isNonNullExpression(use.parent) || ts.isParenthesizedExpression(use.parent) || ts.isAsExpression(use.parent)) use = use.parent;
    const by = use.parent;
    if (ts.isBinaryExpression(by)) return by.left === use && by.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && by.operatorToken.kind <= ts.SyntaxKind.LastAssignment;
    if (ts.isCallExpression(by) && by.expression === use) return !(ts.isPropertyAccessExpression(use) && READS.has(use.name.text));
    if (ts.isShorthandPropertyAssignment(by) || ts.isPropertyAssignment(by)) {
      const holder = by.parent.parent;
      return ts.isVariableDeclaration(holder) ? changed(holder) : !isLedgerCall(holder);
    }
    if (ts.isCallExpression(by)) return !isLedgerCall(by);
    return ts.isNewExpression(by) || ts.isVariableDeclaration(by) || ts.isForOfStatement(by) || ts.isDeleteExpression(by) || ts.isPostfixUnaryExpression(by);
  };
  const changed = (d: ts.VariableDeclaration): boolean => nodesOf(d.getSourceFile()).some((n) => ts.isIdentifier(n) && n !== d.name && n.text === textOf(d.name) && declared(n) === d && changes(n));
  /** What a `const` was made of; the expression itself when it is no such name, or a list or an object that is changed after it is made. */
  const made = (e: ts.Expression): ts.Expression => {
    const v = unwrap(e);
    const d = ts.isIdentifier(v) ? declared(v) : undefined;
    if (!d || !ts.isVariableDeclaration(d) || !d.initializer || !ts.isVariableDeclarationList(d.parent) || !(d.parent.flags & ts.NodeFlags.Const)) return v;
    const of = made(d.initializer);
    const holds = ts.isArrayLiteralExpression(of) || ts.isObjectLiteralExpression(of) || (ts.isCallExpression(of) && ts.isPropertyAccessExpression(of.expression) && of.expression.name.text === 'filter');
    return holds && changed(d) ? v : of;
  };
  const union = (parts: readonly (string[] | undefined)[]): string[] | undefined => (parts.every((p) => p !== undefined) ? [...new Set(parts.flat())] : undefined);

  const literals = (e: ts.Expression): string[] | undefined => {
    const v = made(e);
    if (ts.isConditionalExpression(v)) return union([literals(v.whenTrue), literals(v.whenFalse)]);
    return ts.isStringLiteralLike(v) ? [v.text] : undefined;
  };
  /** The type of the account an id was asked for. */
  const accounts = (e: ts.Expression): string[] | undefined => {
    const v = made(e);
    if (ts.isConditionalExpression(v)) return union([accounts(v.whenTrue), accounts(v.whenFalse)]);
    if (!ts.isCallExpression(v) || !ts.isPropertyAccessExpression(v.expression)) return undefined;
    const name = v.expression.name.text;
    if (BY_METHOD[name]) return [BY_METHOD[name]];
    const type = v.arguments[BY_ARGUMENT[name] ?? -1];
    return type && literals(type);
  };
  const field = (o: ts.ObjectLiteralExpression, name: string): ts.Expression | undefined => {
    const p = o.properties.find((x) => x.name && textOf(x.name) === name);
    return p && ts.isPropertyAssignment(p) ? p.initializer : p && ts.isShorthandPropertyAssignment(p) ? p.name : undefined;
  };
  /** The accounts a list of postings debits: those whose amount is written without a minus. */
  const debits = (e: ts.Expression | undefined): string[] | undefined => {
    const v = e && made(e);
    if (v && ts.isCallExpression(v) && ts.isPropertyAccessExpression(v.expression) && v.expression.name.text === 'filter') return debits(v.expression.expression);
    if (!v || !ts.isArrayLiteralExpression(v)) return undefined;
    return union(
      v.elements.map((x) => {
        const amount = ts.isObjectLiteralExpression(x) ? field(x, 'amountMinor') : undefined;
        const id = ts.isObjectLiteralExpression(x) ? field(x, 'accountId') : undefined;
        if (!amount || !id) return undefined;
        const a = unwrap(amount);
        return ts.isPrefixUnaryExpression(a) && a.operator === ts.SyntaxKind.MinusToken ? [] : accounts(id);
      }),
    );
  };
  /** Whether a guard, or a function it uses, reads a balance row. */
  const readsBalance = (from: ts.Node | undefined, seen = new Set<ts.Node>()): boolean => {
    if (!from || seen.has(from)) return false;
    seen.add(from);
    return nodesOf(from).some((n) => {
      if (isText(n)) return /\bfrom[^;]*\bops\.account_balance\b/i.test(n.getText());
      const d = ts.isIdentifier(n) ? declared(n) : undefined;
      if (!d || fileOf(d) === LEDGER || !trees.has(d.getSourceFile().fileName)) return false;
      return ts.isFunctionDeclaration(d) || ts.isMethodDeclaration(d) || (ts.isVariableDeclaration(d) && d.initializer !== undefined) ? readsBalance(d, seen) : false;
    });
  };

  for (const [path, tree] of trees) {
    const [file, source] = [path.slice(1), sources.get(path.slice(1))!];
    if (file === LEDGER) continue;
    const nodes = nodesOf(tree);
    for (const n of nodes) {
      for (const m of isText(n) ? n.getText().matchAll(/insert\s+into\s+"?ledger"?\s*\.\s*"?(journal|posting)"?(?!\w)/gi) : []) out.problems.push(`${file} inserts into ledger.${m[1]!.toLowerCase()}: only the ledger core does`);
    }
    if (![...METHODS].some((m) => source.includes(m))) continue;
    const unread = (n: ts.Node): void => void out.problems.push(`${file} uses the ledger in a way the scan cannot follow: ${textOf(n).slice(0, 80)}`);
    for (const n of nodes) {
      // A method taken out of the ledger by a pattern: `const { post } = ledger`.
      if (ts.isBindingElement(n) && ts.isObjectBindingPattern(n.parent) && METHODS.has(textOf(n.propertyName ?? n.name))) {
        const p = checker.getTypeAtLocation(n.parent).getProperty(textOf(n.propertyName ?? n.name));
        if (isLedgerMethod(p?.valueDeclaration ?? p?.declarations?.[0])) unread(n.parent.parent);
        continue;
      }
      if (!(ts.isIdentifier(n) || ts.isStringLiteralLike(n)) || !METHODS.has(n.text)) continue;
      const use = ts.isPropertyAccessExpression(n.parent) && n.parent.name === n ? n.parent : ts.isElementAccessExpression(n.parent) && n.parent.argumentExpression === n ? n.parent : undefined;
      if (!use) continue;
      const d = declared(n);
      const call = ts.isCallExpression(use.parent) && use.parent.expression === use ? use.parent : undefined;
      // A receiver the checker knows nothing of may be the ledger.
      if (!d && checker.getTypeAtLocation(use.expression).flags & ts.TypeFlags.Any) unread(call ?? use);
      if (!isLedgerMethod(d)) continue;
      if (!call) {
        unread(use.parent);
        continue;
      }
      const method = n.text as Method;
      const [first, second] = call.arguments;
      if (method === 'reverse') {
        out.calls.push({ file, method, key: second ? textOf(second) : '', debits: undefined, readsBalance: false });
        continue;
      }
      const input = first && made(first);
      const literal = input && ts.isObjectLiteralExpression(input) ? input : undefined;
      const key = literal && field(literal, 'idempotencyKey');
      if (!literal || !key || literal.properties.some(ts.isSpreadAssignment)) {
        unread(call);
        continue;
      }
      out.calls.push({ file, method, key: textOf(key), debits: debits(field(literal, 'postings')), readsBalance: readsBalance(second) });
    }
  }
  return out;
}

/** Why the balance check does not apply, and the accounts each reason can speak for. */
const REASONS = {
  setAside: 'the money was set aside first, and this pays out of it or gives it back',
  system: 'only system accounts are debited',
  claim: 'the claim of the card processor is final, whatever the wallet holds',
  paidRefund: 'a closure refund the provider has paid; one made before T-2011 has no set-aside',
  ownReversal: "a reversal of the same party's own earlier journal, under its own guard",
  correction: 'a correction approved by two people',
} as const;
type Reason = keyof typeof REASONS;
const SYSTEM = ['partner_settlement', 'suspense', 'fx_position', 'fee_income', 'addon_payable'];
const SPEAKS_FOR: Record<Reason, readonly string[]> = {
  setAside: ['pending', 'payout_reserve', ...SYSTEM],
  system: SYSTEM,
  claim: ['wallet', 'pending', ...SYSTEM],
  paidRefund: ['wallet', 'pending', ...SYSTEM],
  ownReversal: ['wallet', 'institution_master', 'pending', 'payout_reserve', ...SYSTEM],
  correction: ['any'],
};

/** File, method, key, the debited accounts (`~`: by hand, the source computes them), the reason. */
type Row = readonly [file: string, method: Method, key: string, debits: string, reason: Reason];
/** File, key and accounts of a checked post whose postings the source computes. */
type Computed = readonly [file: string, key: string, debits: string];

const LISTED: readonly Row[] = [
  // Card clearings: above the hold, or after its release, the purse that paid is charged.
  ['apps/api/src/cards/settlement.ts', 'post', 'endKey(c.authId)', '~pending wallet fx_position', 'claim'],
  ['apps/api/src/cards/settlement.ts', 'post', 'lateKey(c.authId)', '~wallet fx_position', 'claim'],
  ['apps/api/src/cards/settlement.ts', 'post', 'endKey(auth_id)', '~pending fx_position fee_income', 'setAside'],
  ['apps/api/src/fx/service.ts', 'post', 'settleKey(key)', '~pending fx_position', 'setAside'],
  ['apps/api/src/institutions/deposits.ts', 'post', '`deposit:${r.id}:settle`', 'partner_settlement', 'system'],
  ['apps/api/src/p2p/holds.ts', 'post', 'releaseKey(workflowId)', 'pending', 'setAside'],
  ['apps/api/src/p2p/send.ts', 'post', 'releaseKey(workflowId)', '~pending fx_position', 'setAside'],
  ['apps/api/src/wallet/closure.ts', 'post', 'refundSettleKey(t.idempotencyKey)', '~pending wallet fx_position', 'paidRefund'],
  ['apps/api/src/wallet/closure.ts', 'post', '`${holdKey(t.idempotencyKey)}:reversal`', 'pending', 'setAside'],
  // A refund finance ended by hand (T-2133): paid out of its set-aside, or the set-aside given back.
  ['apps/api/src/wallet/closure.ts', 'post', 'refundSettleKey(refund.idempotencyKey)', '~pending fx_position', 'setAside'],
  ['apps/api/src/wallet/closure.ts', 'post', '`${holdKey(refund.idempotencyKey)}:reversal`', 'pending', 'setAside'],
  ['apps/api/src/wallet/load-closed.ts', 'post', 'closedKey(workflowId)', 'partner_settlement', 'system'],
  ['apps/api/src/wallet/load-closed.ts', 'post', 'settleKey(refundTransfer.idempotencyKey)', '~suspense', 'system'],
  ['apps/api/src/wallet/loads.ts', 'post', 'settleKey(workflowId)', '~partner_settlement fx_position', 'system'],
  ['apps/api/src/wallet/loads.ts', 'post', 'holdKey(workflowId)', '~partner_settlement fx_position', 'system'],
  ['apps/api/src/wallet/loads.ts', 'post', 'releaseKey(workflowId)', '~pending', 'setAside'],
  ['apps/api/src/addons/orders.ts', 'reverse', '`addon:${o.id}:refund`', '~addon_payable fee_income', 'system'],
  ['apps/api/src/approvals/ledger-correction.ts', 'reverse', 'key', '~any', 'correction'],
  ['apps/api/src/fx/service.ts', 'reverse', 'unreserveKey(key)', '~pending', 'setAside'],
  ['apps/api/src/p2p/holds.ts', 'reverse', 'returnKey(t.idempotencyKey)', '~pending', 'setAside'],
  ['apps/api/src/payouts/service.ts', 'reverse', 'reversalKey', '~partner_settlement pending payout_reserve', 'ownReversal'],
  ['apps/api/src/payouts/service.ts', 'reverse', 'unreserveKey(t.idempotencyKey)', '~pending', 'setAside'],
  ['apps/api/src/wallet/load-closed.ts', 'reverse', '`${closedKey(transfer.idempotencyKey)}:reversal`', '~suspense', 'system'],
  // A load the provider took back: what it credited, wherever that was.
  ['apps/api/src/wallet/loads.ts', 'reverse', '`${key}:reversal`', '~wallet institution_master pending suspense', 'ownReversal'],
];
const COMPUTED: readonly Computed[] = [
  ['apps/api/src/cards/jit.ts', 'holdKey(req.authId)', 'wallet fx_position'],
  ['apps/api/src/p2p/send.ts', 'settleKey(workflowId)', 'wallet fx_position'],
];

const words = (s: string): string => s.replace('~', '').split(' ').sort().join(' ');
/** What is wrong with a set of sources against the lists: nothing, when every debit is checked or listed. */
function check(sources: ReadonlyMap<string, string>, listed: readonly Row[], computed: readonly Computed[] = []): string[] {
  const { calls, problems } = scan(sources);
  const rows = [...listed];
  const checked = [...computed];
  for (const c of calls) {
    const at = `${c.file} ${c.method} ${c.key}`;
    let debits = c.debits?.join(' ');
    if (c.method !== 'postNoOverdraft') {
      const i = rows.findIndex(([file, method, key]) => file === c.file && method === c.method && key === c.key);
      const [row] = i < 0 ? [] : rows.splice(i, 1);
      if (!row) problems.push(`${at}: not listed`);
      else if (row[3].startsWith('~') !== (debits === undefined) || (debits !== undefined && words(debits) !== words(row[3]))) problems.push(`${at}: debits ${debits ?? 'what the source computes'}, and the list says ${row[3]}`);
      continue;
    }
    if (debits === undefined) {
      const i = checked.findIndex(([file, key]) => file === c.file && key === c.key);
      debits = i < 0 ? undefined : checked.splice(i, 1)[0]![2];
      if (debits === undefined) problems.push(`${at}: debits what the source computes, and is not listed`);
    }
    if (debits?.split(' ').includes('institution_master') && !c.readsBalance) problems.push(`${at}: debits an institution_master with no guard that reads its balance`);
  }
  for (const [file, method, key] of rows) problems.push(`${file} ${method} ${key}: listed, and no call posts it`);
  for (const [file, key] of checked) problems.push(`${file} postNoOverdraft ${key}: listed, and no call posts it`);
  for (const [file, method, key, debits, reason] of listed) {
    const other = words(debits).split(' ').filter((a) => !SPEAKS_FOR[reason].includes(a));
    if (other.length > 0) problems.push(`${file} ${method} ${key}: "${REASONS[reason]}" says nothing of ${other.join(', ')}`);
  }
  return problems.sort();
}

describe('every debit of the ledger is checked or listed (TST-LED-001, T-2012)', () => {
  it('in the API and the worker', () => {
    const tree = new Map(sourceFiles(['apps/api/src', 'apps/worker/src']).map((f) => [f, readFileSync(join(ROOT, f), 'utf8')]));
    expect(check(tree, LISTED, COMPUTED)).toEqual([]);
  }, 60_000);

  const CORE = `
    export interface JournalInput { idempotencyKey: string; postings: readonly { accountId: string; amountMinor: bigint }[] }
    export class PostgresLedger {
      async post(input: JournalInput, guard?: (tx: Tx) => Promise<void>): Promise<{ id: string }> { await db.query('insert into ledger.journal (id) values ($1)'); return { id: '' }; }
      async postNoOverdraft(input: JournalInput, guard?: (tx: Tx) => Promise<void>): Promise<{ id: string }> { return this.post(input, guard); }
      async reverse(id: string, key: string): Promise<{ id: string }> { return this.post({ idempotencyKey: key, postings: [] }); }
    }
    export interface Tx { query(sql: string): Promise<unknown> }
    export interface Accounts { memberAccount(id: string, type: 'wallet' | 'pending'): Promise<string>; institutionAccount(id: string): Promise<string>; systemAccount(type: string): Promise<string> }`;
  /** A service whose one method does `body`, beside the ledger core. */
  const service = (body: string, more = '') =>
    new Map([
      [LEDGER, CORE],
      ['apps/api/src/new/service.ts', `import type { Accounts, PostgresLedger, Tx } from '../ledger/post.ts';\n${more}\nexport class S { constructor(private readonly d: { ledger: PostgresLedger; accounts: Accounts }) {}\n async run(k: string, n: bigint) { ${body} } }`],
    ]);
  const FILE = 'apps/api/src/new/service.ts';
  /** Postings from `pending` in a constant, then a master's added by `change`, and the journal that carries them. */
  const changed = (method: Method, change: string) =>
    service(`const extra = { accountId: await this.d.accounts.institutionAccount(k), amountMinor: n }; const postings = ${legs(`memberAccount(k, 'pending')`)}; ${change} await this.d.ledger.${method}({ idempotencyKey: k, postings });`);
  const legs = (from: string) => `[{ accountId: await this.d.accounts.${from}, amountMinor: n }, { accountId: await this.d.accounts.systemAccount('partner_settlement'), amountMinor: -n }]`;
  const wallet = legs(`memberAccount(k, 'wallet')`);
  const master = legs('institutionAccount(k)');

  it.each<[string, Map<string, string>, readonly Row[], string[]]>([
    ['a new post', service(`await this.d.ledger.post({ idempotencyKey: spendKey(k), postings: ${wallet} });`), [], [`${FILE} post spendKey(k): not listed`]],
    ['a new reverse', service('await this.d.ledger.reverse(k, `${k}:back`);'), [], [`${FILE} reverse \`\${k}:back\`: not listed`]],
    ['a call through another name of the ledger', service(`const { ledger: books } = this.d; const other = books; await other.post({ idempotencyKey: k, postings: ${wallet} });`), [], [`${FILE} post k: not listed`]],
    ['a call by the method in brackets', service(`await this.d.ledger['reverse'](k, k);`), [], [`${FILE} reverse k: not listed`]],
    ['the method taken as a value', service('const post = this.d.ledger.post.bind(this.d.ledger); const { reverse } = this.d.ledger; return [post, reverse];'), [], [
      `${FILE} uses the ledger in a way the scan cannot follow: this.d.ledger.post.bind`,
      `${FILE} uses the ledger in a way the scan cannot follow: { reverse } = this.d.ledger`,
    ]],
    ['a ledger of no known type', service(`await (this.d as any).ledger.post({ idempotencyKey: k, postings: [] });`), [], [`${FILE} uses the ledger in a way the scan cannot follow: (this.d as any).ledger.post({ idempotencyKey: k, postings: [] })`]],
    ['a journal handed on whole', service('await this.d.ledger.post(journalOf(k));'), [], [`${FILE} uses the ledger in a way the scan cannot follow: this.d.ledger.post(journalOf(k))`]],
    ['a second call under a listed key', service(`for (const i of [1, 2]) await this.d.ledger.reverse(k, k); await this.d.ledger.reverse(k, k);`), [[FILE, 'reverse', 'k', '~wallet', 'ownReversal']], [`${FILE} reverse k: not listed`]],
    ['a master debited with no guard', service(`await this.d.ledger.postNoOverdraft({ idempotencyKey: k, postings: ${master} });`), [], [`${FILE} postNoOverdraft k: debits an institution_master with no guard that reads its balance`]],
    [
      'a master debited under a guard that reads something else',
      service(`await this.d.ledger.postNoOverdraft({ idempotencyKey: k, postings: ${master} }, live);`, `const live = async (tx: Tx) => { await tx.query('select state from ops.transfer for update'); };`),
      [],
      [`${FILE} postNoOverdraft k: debits an institution_master with no guard that reads its balance`],
    ],
    ['a checked post of computed postings', service('await this.d.ledger.postNoOverdraft({ idempotencyKey: k, postings: legsOf(k) });'), [], [`${FILE} postNoOverdraft k: debits what the source computes, and is not listed`]],
    ['an insert into the journal or its postings', service("await db.query('insert into ledger.journal (id) values ($1)'); await db.query(`INSERT INTO \"ledger\".posting (id) values (${n})`);"), [], [
      `${FILE} inserts into ledger.journal: only the ledger core does`,
      `${FILE} inserts into ledger.posting: only the ledger core does`,
    ]],
    ['an entry with no call', service(''), [[FILE, 'post', 'spendKey(k)', 'pending', 'setAside']], [`${FILE} post spendKey(k): listed, and no call posts it`]],
    ['an entry whose accounts are not the debited ones', service(`await this.d.ledger.post({ idempotencyKey: k, postings: ${wallet} });`), [[FILE, 'post', 'k', 'pending', 'setAside']], [`${FILE} post k: debits wallet, and the list says pending`]],
    ['a reason that does not speak for a wallet', service(`await this.d.ledger.post({ idempotencyKey: k, postings: ${wallet} });`), [[FILE, 'post', 'k', 'wallet', 'setAside']], [`${FILE} post k: "${REASONS.setAside}" says nothing of wallet`]],
  ])('the scan reports %s', (_what, sources, listed, problems) => {
    expect(check(sources, listed)).toEqual(problems);
  }, 60_000);

  it.each([
    'postings.push(extra);',
    'postings.unshift(extra);',
    'postings.splice(0, 1, extra);',
    'postings[0] = extra;',
    'postings[0]!.accountId = extra.accountId;',
    'addTo(postings);',
    'addTo({ postings });',
    'const same = postings; same.push(extra);',
    'const held = { postings }; held.postings.push(extra);',
    'for (const p of postings) p.accountId = extra.accountId;',
  ])('postings changed after they are made are computed ones: %s', (change) => {
    expect(check(changed('postNoOverdraft', change), [])).toEqual([`${FILE} postNoOverdraft k: debits what the source computes, and is not listed`]);
    expect(check(changed('post', change), [[FILE, 'post', 'k', 'pending', 'setAside']])).toEqual([`${FILE} post k: debits what the source computes, and the list says pending`]);
  }, 60_000);

  it('postings in a constant that is only read are the ones written out', () => {
    expect(check(changed('post', 'if (postings.length < 2 || postings.some((p) => p.amountMinor === 0n)) return;'), [[FILE, 'post', 'k', 'pending', 'setAside']])).toEqual([]);
  }, 60_000);

  it('the scan passes a listed post, a checked wallet, a master under a guard that reads its balance, and a method of the same name elsewhere', () => {
    const sources = service(
      `await this.d.ledger.post({ idempotencyKey: k, postings: ${legs(`memberAccount(k, 'pending')`)} });
       await this.d.ledger.postNoOverdraft({ idempotencyKey: k, postings: ${wallet} });
       await this.d.ledger.postNoOverdraft({ idempotencyKey: k, postings: ${master} }, held(k));
       return [k].reverse();`,
      `const held = (id: string) => async (tx: Tx) => { await tx.query('select balance_minor from ops.account_balance where account_id = $1'); };`,
    );
    expect(check(sources, [[FILE, 'post', 'k', 'pending', 'setAside']])).toEqual([]);
  }, 60_000);
});
