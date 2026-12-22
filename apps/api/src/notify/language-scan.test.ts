// T-1845 (REQ-NOT-001): a notice takes its language from the person it goes to. This reads the sources of the API and the worker and
// fails on a `locale` property written as the literal 'en', in a `notify.send` call or in a message built before one.
// What it cannot see: a value held in a variable, returned by a function or chosen by a condition; a shorthand or computed `locale`;
// a sender outside the two `src` trees. A file on the allow-list is let through whole, so a new sender in it is not named either.
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

interface Allowed {
  /** A template of the staff mailbox, or a file whose card has not landed; one of the two. */
  template?: string;
  file?: string;
  card: string;
}

const ALLOWED: readonly Allowed[] = [
  // The staff mailbox: these mails stay in English.
  { template: 'zuz_staff.sign_in_failures', card: 'T-1845' },
  { template: 'zuz_staff.suspended', card: 'T-1845' },
  { template: 'zuz_staff.founding_issued', card: 'T-1845' },
  { template: 'institution.admin_none', card: 'T-1845' },
  // Security and per-diem senders.
  { file: 'apps/api/src/wallet/per-diem-notices.ts', card: 'T-1846' },
  { file: 'apps/api/src/cards/per-diem-card.ts', card: 'T-1846' },
  { file: 'apps/api/src/auth/auth-events.ts', card: 'T-1846' },
  { file: 'apps/api/src/auth/recovery.ts', card: 'T-1846' },
  // Invites to people without an account.
  { file: 'apps/api/src/institutions/invites.ts', card: 'T-1847' },
  { file: 'apps/api/src/institutions/team.ts', card: 'T-1847' },
  { file: 'apps/api/src/institutions/funder-link.ts', card: 'T-1847' },
  { file: 'apps/api/src/billing/funding-link-invites.ts', card: 'T-1847' },
  { file: 'apps/api/src/billing/funder-invites.ts', card: 'T-1847' },
];

interface Literal {
  file: string;
  line: number;
  template: string | undefined;
}

const unwrap = (e: ts.Expression): ts.Expression => (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e) || ts.isNonNullExpression(e) || ts.isTypeAssertionExpression(e) ? unwrap(e.expression) : e);
const nameOf = (p: ts.ObjectLiteralElementLike): string | undefined => (p.name && (ts.isIdentifier(p.name) || ts.isStringLiteralLike(p.name)) ? p.name.text : undefined);

/** Every `locale: 'en'` of an object literal in one source, with the template named beside it. */
function literals(file: string, source: string): Literal[] {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const constants = new Map<string, string>();
  const found: Literal[] = [];
  const text = (e: ts.Expression): string | undefined => {
    const v = unwrap(e);
    return ts.isStringLiteralLike(v) ? v.text : ts.isIdentifier(v) ? constants.get(v.text) : undefined;
  };
  const walk = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const value = unwrap(node.initializer);
      if (ts.isStringLiteralLike(value)) constants.set(node.name.text, value.text);
    }
    if (ts.isObjectLiteralExpression(node)) {
      for (const p of node.properties) {
        if (!ts.isPropertyAssignment(p) || nameOf(p) !== 'locale') continue;
        const value = unwrap(p.initializer);
        if (!ts.isStringLiteralLike(value) || value.text !== 'en') continue;
        const template = node.properties.find((q) => nameOf(q) === 'template');
        found.push({ file, line: tree.getLineAndCharacterOfPosition(p.getStart()).line + 1, template: template && ts.isPropertyAssignment(template) ? text(template.initializer) : undefined });
      }
    }
    ts.forEachChild(node, walk);
  };
  walk(tree);
  return found;
}

/** The literals no entry allows, and the entries that allow nothing. */
function judge(sources: ReadonlyMap<string, string>, allowed: readonly Allowed[]) {
  const all = [...sources].flatMap(([file, source]) => literals(file, source));
  const covers = (a: Allowed, l: Literal) => (a.file !== undefined ? a.file === l.file : a.template === l.template);
  return {
    refused: all.filter((l) => !allowed.some((a) => covers(a, l))).map((l) => `${l.file}:${l.line} ${l.template ?? '(template not read)'}`),
    stale: allowed.filter((a) => !all.some((l) => covers(a, l))).map((a) => `${a.file ?? a.template} (${a.card})`),
  };
}

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const tree = (dir: string): string[] =>
  readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
    const path = `${dir}/${e.name}`;
    if (e.isDirectory()) return tree(path);
    return /\.ts$/.test(e.name) && !/\.(test|d)\.ts$/.test(e.name) ? [path] : [];
  });
const sources = () => new Map([...tree('apps/api/src'), ...tree('apps/worker/src')].map((f) => [relative(ROOT, join(ROOT, f)), readFileSync(join(ROOT, f), 'utf8')]));

describe('REQ-NOT-001: no sender writes its own language', () => {
  it('the API and the worker hold no literal locale outside the allow-list, and every entry is still needed', () => {
    const read = sources();
    expect(read.has('apps/api/src/p2p/send.ts') && read.has('apps/worker/src/billing/dunning.ts')).toBe(true);
    expect(judge(read, ALLOWED)).toEqual({ refused: [], stale: [] });
  });

  it('a planted literal fails, however it is laid out', () => {
    const planted = [
      "await this.notify.send({ channel: 'sms', to, template: 'a.b', locale: 'en', data: {} }, key);",
      "await this.d.notify.send(partyId, {\n  channel: 'sms',\n  locale:\n    /* why */\n    'en',\n  template: T,\n}, key);\nconst T = 'c.d';",
      "const message = { template: 'e.f', 'locale': ('en' as const) };\nawait port.send(message, key);",
    ];
    planted.forEach((source) => expect(judge(new Map([['x.ts', source]]), []).refused).toHaveLength(1));
    const fine = "interface M { locale: 'en' | 'he' }\n// locale: 'en'\nconst m = { locale: await memberLanguage(db, id), note: \"locale: 'en'\" };";
    expect(judge(new Map([['x.ts', fine]]), []).refused).toEqual([]);
  });

  it('a stale allow-list entry fails', () => {
    const source = new Map([['x.ts', "send({ template: 'a.b', locale: 'en' })"]]);
    expect(judge(source, [{ file: 'x.ts', card: 'T-1' }, { template: 'a.b', card: 'T-1' }]).stale).toEqual([]);
    expect(judge(source, [{ file: 'x.ts', card: 'T-1' }, { file: 'gone.ts', card: 'T-2' }, { template: 'no.such', card: 'T-3' }]).stale).toEqual(['gone.ts (T-2)', 'no.such (T-3)']);
  });
});
