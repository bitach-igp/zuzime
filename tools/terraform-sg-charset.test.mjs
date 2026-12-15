// T-1544: EC2 refuses a security group or security-group-rule description (and a group name) with a character outside
// a-zA-Z0-9, space and ._-:/()#,@[]+=&;{}!$* ("InvalidParameterValue: Invalid rule description", the first real apply of
// envs/staging, on an apostrophe). The mock provider accepts any string, so no terraform test can see it. This reads the
// .tf sources of every root and module (no terraform binary, no AWS) and fails on a description or a group name that
// carries another character: an apostrophe, a quote, a dash that is not a hyphen-minus, ">", "<", "?", "%", "|", "~", a
// backtick, a non-ASCII letter. An interpolation (${...}) is replaced by one letter: what it yields is a name or a key,
// which are already limited to this set elsewhere.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const INFRA = join(REPO, 'infra');

export const ALLOWED = /^[a-zA-Z0-9. _\-:/()#,@[\]+=&;{}!$*]*$/;
const SG_TYPES = new Set([
  'aws_security_group',
  'aws_vpc_security_group_ingress_rule',
  'aws_vpc_security_group_egress_rule',
  'aws_security_group_rule',
  'aws_default_security_group',
]);

function tfFiles(dir) {
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === '.terraform' || e.name === 'node_modules') continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...tfFiles(p));
    else if (e.name.endsWith('.tf')) out.push(p);
  }
  return out;
}

// Resource blocks start at column 0 and end at the first line that is a lone "}" at column 0.
export function resourceBlocks(src) {
  const out = [];
  let cur = null;
  for (const line of src.split('\n')) {
    if (cur === null) {
      const m = /^resource\s+"([^"]+)"\s+"([^"]+)"/.exec(line);
      if (m) cur = { type: m[1], name: m[2], lines: [line] };
    } else {
      cur.lines.push(line);
      if (line === '}') { out.push({ type: cur.type, name: cur.name, text: cur.lines.join('\n') }); cur = null; }
    }
  }
  return out;
}

// Every `description = "..."` and `name = "..."` string literal in the block with its interpolations flattened to "x".
// A value that is not a string literal (a reference) comes back as { dynamic: true } so the test can refuse what it cannot read.
export function stringAttributes(text, attr) {
  const out = [];
  const re = new RegExp(`^\\s*${attr}\\s*=\\s*(.*)$`, 'gm');
  let m;
  while ((m = re.exec(text)) !== null) {
    const rest = m[1];
    if (!rest.startsWith('"')) { out.push({ dynamic: true, raw: rest.trim() }); continue; }
    let i = 1;
    let s = '';
    for (; i < rest.length; i++) {
      const c = rest[i];
      if (c === '\\') { s += rest.slice(i, i + 2); i++; continue; }
      if (c === '"') break;
      if (c === '$' && rest[i + 1] === '{') {
        let depth = 0;
        let inStr = false;
        for (; i < rest.length; i++) {
          const d = rest[i];
          if (inStr) { if (d === '\\') i++; else if (d === '"') inStr = false; continue; }
          if (d === '"') inStr = true;
          else if (d === '{') depth++;
          else if (d === '}' && --depth === 0) break;
        }
        s += 'x';
        continue;
      }
      s += c;
    }
    out.push({ value: s });
  }
  return out;
}

export function badCharacters(value) {
  return [...new Set([...value].filter((ch) => !ALLOWED.test(ch)))];
}

export function findings(src, file = 'inline.tf') {
  const out = [];
  for (const b of resourceBlocks(src)) {
    if (!SG_TYPES.has(b.type)) continue;
    const attrs = [...stringAttributes(b.text, 'description').map((a) => ({ ...a, attr: 'description' }))];
    if (b.type === 'aws_security_group' || b.type === 'aws_default_security_group') {
      // `name` also appears in tags maps ("Name" is capitalised, so the lowercase attribute is the group's own).
      attrs.push(...stringAttributes(b.text, 'name').map((a) => ({ ...a, attr: 'name' })));
    }
    for (const a of attrs) {
      const where = `${file}: ${b.type}.${b.name} ${a.attr}`;
      // A group name is usually var.name, which the callers' names (and the uniqueness run in tests/first-apply-known-counts.tftest.hcl) cover.
      if (a.dynamic && a.attr === 'name') continue;
      if (a.dynamic) { out.push(`${where} is not a string literal (${a.raw}); AWS's character set cannot be checked`); continue; }
      const bad = badCharacters(a.value);
      if (bad.length > 0) out.push(`${where} has characters AWS refuses: ${bad.map((c) => JSON.stringify(c)).join(' ')} in ${JSON.stringify(a.value)}`);
      if (a.attr === 'description' && a.value.length > 255) out.push(`${where} is ${a.value.length} characters (limit 255)`);
    }
  }
  return out;
}

test('the checker refuses the description that failed the first apply, and accepts the fix', () => {
  const tf = (d) => `resource "aws_vpc_security_group_ingress_rule" "x" {\n  description = "${d}"\n}\n`;
  assert.equal(findings(tf("Container port from the internal load balancer (the console's calls)")).length, 1);
  assert.deepEqual(findings(tf('Container port from the internal load balancer (calls from the console)')), []);
  for (const ch of ['—', '–', '>', '<', '?', '%', '|', '~', '`', 'é', "'", '\\"', '^']) {
    assert.equal(findings(tf(`a${ch}b`)).length, 1, `refuses ${JSON.stringify(ch)}`);
  }
  assert.deepEqual(findings(tf('az AZ 09 . _-:/()#,@[]+=&;{}!$*')), [], 'accepts all of the documented set');
  assert.deepEqual(findings(tf('Postgres from ${each.key}')), []);
  assert.deepEqual(findings(tf('${join(", ", var.x)} tasks')), [], 'a quoted string inside an interpolation is flattened');
  assert.equal(findings('resource "aws_security_group" "g" {\n  name = "a|b"\n  description = "ok"\n}\n').length, 1);
  assert.equal(findings('resource "aws_security_group" "g" {\n  description = local.text\n}\n').length, 1, 'a reference cannot be read');
  assert.deepEqual(findings('resource "aws_s3_bucket" "b" {\n  description = "it\'s fine here"\n}\n'), [], 'other resources are not judged');
});

test('every security group, group name and rule description in infra/ uses only characters EC2 accepts', () => {
  const files = tfFiles(INFRA);
  assert.ok(files.length > 20, 'found the terraform sources');
  const all = files.flatMap((f) => findings(readFileSync(f, 'utf8'), relative(REPO, f)));
  assert.deepEqual(all, []);
});

test('the audit reads the groups and rules that exist (a rename of the resource types would otherwise pass vacuously)', () => {
  let groups = 0;
  let rules = 0;
  for (const f of tfFiles(INFRA)) {
    for (const b of resourceBlocks(readFileSync(f, 'utf8'))) {
      if (b.type === 'aws_security_group') groups++;
      if (b.type.startsWith('aws_vpc_security_group_')) rules++;
    }
  }
  assert.ok(groups >= 6, `security groups found: ${groups}`); // T-1500: 7 before the Client VPN's group went
  assert.ok(rules >= 20, `security group rules found: ${rules}`);
});

// T-1544: one security group per name in a VPC (InvalidGroup.Duplicate). The roots' whole-plan tests (first-apply-known-counts) compare the
// names every module reports through its security_group_names output, so a module that makes a group must report it, and each root's test
// must read every such module the root calls.
test('every module that makes a security group reports its names, and the root tests read every such module call', () => {
  const MODULES = join(INFRA, 'terraform', 'modules');
  const reporting = new Set();
  for (const d of readdirSync(MODULES, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    const files = tfFiles(join(MODULES, d.name)).map((f) => readFileSync(f, 'utf8'));
    const makes = files.some((src) => resourceBlocks(src).some((b) => b.type === 'aws_security_group'));
    const reports = files.some((src) => /^output\s+"security_group_names"/m.test(src));
    if (makes) assert.ok(reports, `modules/${d.name} makes a security group and has no output "security_group_names"`);
    if (reports) reporting.add(d.name);
  }
  assert.ok(reporting.size >= 5, `modules that report: ${[...reporting].join(', ')}`);
  const tftest = readFileSync(join(INFRA, 'terraform', 'tests', 'first-apply-known-counts.tftest.hcl'), 'utf8');
  for (const env of ['staging', 'prod']) {
    const root = readFileSync(join(INFRA, 'terraform', 'envs', env, 'main.tf'), 'utf8');
    const run = tftest.slice(tftest.indexOf(`run "${env}_plans_with_every_id_unknown"`));
    const body = run.slice(0, run.indexOf('\nrun "', 10) === -1 ? undefined : run.indexOf('\nrun "', 10));
    for (const m of root.matchAll(/^module\s+"([^"]+)"\s*\{\s*\n(?:\s*#[^\n]*\n)*\s*source\s*=\s*"\.\.\/\.\.\/modules\/([^"]+)"/gm)) {
      if (!reporting.has(m[2])) continue;
      assert.match(body, new RegExp(`module\\.${m[1]}\\b`), `envs/${env}: module.${m[1]} (${m[2]}) is not in the security group name check of first-apply-known-counts.tftest.hcl`);
    }
  }
});
