// Test helper: checks a member answer against the MemberIntent schema in contracts/openapi.yaml. It reads the
// few constructs that schema uses (type, required, properties, enum, pattern, $ref Money) and fails on a
// field the contract does not name.
import fs from 'node:fs';
import { expect } from 'vitest';

const yaml = fs.readFileSync(new URL('../../../../contracts/openapi.yaml', import.meta.url), 'utf8');

interface Node {
  inline: string;
  children: Map<string, Node>;
}

function schema(name: string): Node {
  const root: Node = { inline: '', children: new Map() };
  const open: { indent: number; node: Node }[] = [{ indent: 4, node: root }];
  const lines = yaml.slice(yaml.indexOf(`\n    ${name}:\n`) + 1).split('\n').slice(1);
  for (const line of lines) {
    const indent = line.search(/\S/);
    if (indent >= 0 && indent <= 4) break;
    const m = /^ *([$\w]+):(.*)$/.exec(line);
    if (!m) continue;
    while (open.at(-1)!.indent >= indent) open.pop();
    const node: Node = { inline: m[2]!.trim(), children: new Map() };
    open.at(-1)!.node.children.set(m[1]!, node);
    open.push({ indent, node });
  }
  return root;
}

/** A keyword of a schema written either in flow form (`{ type: x }`) or as a block. */
const keyword = (n: Node, key: string): string | undefined =>
  n.children.get(key)?.inline ?? [...n.inline.matchAll(/(?:^\{|,) *([$\w]+): *("[^"]*"|\[[^\]]*\]|[^,}]+)/g)].find((m) => m[1] === key)?.[2]?.trim();
const list = (v: string | undefined): string[] | undefined => v?.replace(/^\[|\]$/g, '').split(',').map((x) => x.trim());

function check(value: unknown, n: Node, at: string): void {
  const ref = keyword(n, '$ref');
  if (ref) return check(value, schema(/schemas\/(\w+)/.exec(ref)![1]!), at);
  const type = keyword(n, 'type');
  if (type === 'object') {
    expect(value, at).toBeTypeOf('object');
    const o = value as Record<string, unknown>;
    for (const key of list(keyword(n, 'required')) ?? []) expect(o, at).toHaveProperty(key);
    for (const [key, v] of Object.entries(o)) {
      const property = n.children.get('properties')?.children.get(key);
      expect(property, `${at}.${key} is in the contract`).toBeDefined();
      check(v, property!, `${at}.${key}`);
    }
    return;
  }
  if (type === 'integer') expect(Number.isInteger(value), at).toBe(true);
  else expect(typeof value, at).toBe(type);
  const allowed = list(keyword(n, 'enum'));
  if (allowed) expect(allowed, at).toContain(value);
  const pattern = keyword(n, 'pattern');
  if (pattern) expect(value as string, at).toMatch(new RegExp(JSON.parse(pattern) as string));
}

export function expectMemberIntent<T>(answer: T): T {
  check(answer, schema('MemberIntent'), 'MemberIntent');
  return answer;
}
