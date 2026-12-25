// T-0914: what the console reads and what Terraform passes it are one contract, as T-0025 made them for
// the API and the worker. The keys come from the config schema and its `api`-mode list, the values from
// staging's and prod's `module "admin"`, so a key added on one side only fails here, not at boot in AWS.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { CLIENT_ID_MAX } from './assistants/view.ts';
import { PROXY_MATCHER } from './auth/proxy.ts';
import { adminConfigSchema, API_MODE_KEYS, API_MODE_OPTIONAL_KEYS } from './config.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

type Shape = Record<string, { safeParse(v: unknown): { success: boolean } }>;
const required = Object.entries((adminConfigSchema as unknown as { shape: Shape }).shape)
  .filter(([, field]) => !field.safeParse(undefined).success)
  .map(([key]) => key);

/** The body of the first `{ … }` after `head` in `hcl`, by brace matching. */
function bodyAfter(hcl: string, head: RegExp): string {
  const start = hcl.search(head);
  if (start < 0) throw new Error(`no ${String(head)}`);
  const open = hcl.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < hcl.length; i++) {
    if (hcl[i] === '{') depth++;
    if (hcl[i] === '}' && --depth === 0) return hcl.slice(open + 1, i);
  }
  throw new Error(`unclosed ${String(head)}`);
}
const entries = (body: string): Map<string, string> => new Map([...body.matchAll(/^\s*([A-Z][A-Z0-9_]*)\s*=\s*(.+)$/gm)].map((m) => [m[1]!, m[2]!.trim()]));

/** The retired identity-provider key prefix, in pieces so the repo-wide scan for it (boot.test.ts) finds nothing here. */
const OLD_PREFIX = `ADMIN_${'OIDC'}_`;

/** Read as secrets: they must arrive through ECS secrets, never as plain environment. */
const SECRET_KEYS = ['ADMIN_API_SIGNING_KEY'];

describe('the console config and Terraform agree (T-0914)', () => {
  for (const file of ['infra/terraform/envs/staging/main.tf', 'infra/terraform/envs/prod/main.tf']) {
    describe(file, () => {
      const admin = bodyAfter(fs.readFileSync(path.join(ROOT, file), 'utf8'), /^module "admin" \{/m);
      // The environment is the fixed map merged over `local.admin_us_env`, which holds ADMIN_API_URL_US only when US is built (T-1180).
      const hcl = fs.readFileSync(path.join(ROOT, file), 'utf8');
      expect(admin).toMatch(/^\s*environment\s*=\s*merge\(local\.admin_us_env,\s*\{/m);
      const env = entries(bodyAfter(admin, /^\s*environment\s*=\s*merge\(local\.admin_us_env,\s*\{/m));
      const secrets = entries(bodyAfter(admin, /^\s*secrets\s*=\s*\{/m));

      it('passes every key the console requires in api mode', () => {
        const passed = new Set([...env.keys(), ...secrets.keys()]);
        expect([...required, ...API_MODE_KEYS].filter((k) => !passed.has(k))).toEqual([]);
      });

      it('passes the signing key as an ECS secret only', () => {
        for (const k of SECRET_KEYS) {
          expect([...secrets.keys()]).toContain(k);
          expect([...env.keys()]).not.toContain(k);
        }
      });

      // T-1507 (ADR-020, T-1492): there is no external identity provider: Terraform passes no key for one, and the console reads and requires none.
      it('passes no identity-provider key and no OIDC secret, the root declares no admin_oidc variable or container, and the console requires none', () => {
        expect([...env.keys(), ...secrets.keys()].filter((k) => k.startsWith(OLD_PREFIX))).toEqual([]);
        expect(hcl).not.toMatch(/admin-oidc|admin_oidc/);
        const variables = fs.readFileSync(path.join(ROOT, path.dirname(file), 'variables.tf'), 'utf8');
        expect(variables).not.toMatch(/admin_oidc/);
        expect(SECRET_KEYS).toEqual(['ADMIN_API_SIGNING_KEY']);
        expect(required.filter((k) => k.startsWith(OLD_PREFIX))).toEqual([]);
        expect(Object.keys((adminConfigSchema as unknown as { shape: Shape }).shape).filter((k) => k.startsWith(OLD_PREFIX))).toEqual([]);
      });

      // T-1497: the internal ALB admits only named senders (T-0069); the admin console is one, beside the institution console.
      it('lets the internal ALB admit the admin service as well as the console', () => {
        const alb = bodyAfter(hcl, /^module "internal_alb" \{/m);
        const m = alb.match(/^\s*allowed_security_group_ids\s*=\s*\[([^\]]*)\]/m);
        expect(m, 'allowed_security_group_ids').not.toBeNull();
        expect(m![1]!.split(',').map((x) => x.trim()).filter(Boolean).sort()).toEqual(['module.admin.security_group_id', 'module.console.security_group_id']);
      });

      it('runs on the API and reaches each market under /v1', () => {
        expect(env.get('ADMIN_DATA')).toBe('"api"');
        // T-1497: the IL API is reached through the internal ALB (private addresses), never the public host, so the console's calls
        // do not leave through the NAT gateway and every staff ceremony does not count against one address.
        expect(env.get('ADMIN_API_URL_IL')).toMatch(/^"https:\/\/\$\{local\.internal_api_host\}\/v1"/);
        expect(hcl).toMatch(/^\s*internal_api_host\s*=\s*"api-il-internal\.\$\{var\.domain\}"/m);
        // US is dormant by default (T-1179) and its URL is optional (T-1180): the fixed map never carries it, it is never pointed
        // at the IL API, and it comes only from the us entry of the market hosts.
        expect(env.has('ADMIN_API_URL_US')).toBe(false);
        expect(hcl).not.toContain('admin_api_host_us');
        expect(bodyAfter(hcl, /^\s*admin_us_env\s*=\s*\{/m)).toMatch(/"ADMIN_API_URL_US"\s*=>\s*"https:\/\/\$\{h\.api\}\/v1"\s+if k == "us"/);
        expect(API_MODE_OPTIONAL_KEYS).toEqual(['ADMIN_API_URL_US']);
      });

      // T-1499 (owner answer 8, no VPN): the console has no IP gate, so Terraform passes no address list.
      it('passes no ADMIN_VPN_CIDRS and names no VPN source list in the admin module', () => {
        expect([...env.keys(), ...secrets.keys()]).not.toContain('ADMIN_VPN_CIDRS');
        expect(admin).not.toMatch(/ADMIN_VPN_CIDRS|client_vpn_source_cidrs/);
        expect(required).not.toContain('ADMIN_VPN_CIDRS');
        // The keys the console does require are all still passed (the guard against deleting too much).
        const passed = new Set([...env.keys(), ...secrets.keys()]);
        expect(required.length).toBeGreaterThan(0);
        expect([...required, ...API_MODE_KEYS].filter((k) => !passed.has(k))).toEqual([]);
      });

      // T-1500 (owner answer 8, no VPN): the console is on the internet behind the public ALB's WAF, not on an internal ALB behind a Client VPN.
      it('serves the admin host from the public ALB: its listener, its security group, its own priority, and the Route 53 alias', () => {
        const ingress = bodyAfter(admin, /^\s*ingress\s*=\s*\{/m);
        expect(ingress).toMatch(/^\s*listener_arn\s*=\s*module\.alb\.https_listener_arn\s*$/m);
        expect(ingress).toMatch(/^\s*alb_security_group_id\s*=\s*module\.alb\.security_group_id\s*$/m);
        expect(ingress).toMatch(/^\s*host_headers\s*=\s*\[local\.hosts\.admin\]\s*$/m);
        expect(hcl).not.toMatch(/admin_alb/);
        // The priority is free on the public listener: the api rules take 10 + the market's rule, the jit rules 20 +, the institution console 30.
        const priorities = [...hcl.matchAll(/listener_arn\s*=\s*module\.alb\.https_listener_arn[\s\S]*?\n\s*priority\s*=\s*([^\n#]+)/g)].map((m) => m[1]!.trim()).sort();
        expect(priorities).toEqual(['10 + each.value.rule', '20 + each.value.rule', '30', '40']);
        expect(/^\s*priority\s*=\s*(\d+)/m.exec(ingress)?.[1]).toBe('40');
        const record = bodyAfter(hcl, /^resource "aws_route53_record" "admin" \{/m);
        expect(record).toMatch(/name\s*=\s*module\.alb\.dns_name/);
        expect(record).toMatch(/zone_id\s*=\s*module\.alb\.zone_id/);
        expect(record).toMatch(/name\s*=\s*local\.hosts\.admin/);
      });

      it('still alarms on the admin target group (5xx and unhealthy hosts) through the public ALB', () => {
        expect(hcl).toMatch(/\{\s*admin\s*=\s*\{\s*load_balancer_arn\s*=\s*module\.alb\.arn,\s*target_group_arn\s*=\s*module\.admin\.target_group_arn,\s*run\s*=\s*"RUN-05"\s*\}\s*\}/);
        // The alarms module makes the two alarms for every ingress service (modules/alarms/main.tf for_each = var.ingress_services).
        const alarms = fs.readFileSync(path.join(ROOT, 'infra/terraform/modules/alarms/main.tf'), 'utf8');
        expect(alarms.match(/for_each\s*=\s*var\.ingress_services/g)).toHaveLength(2);
        expect(alarms).toMatch(/HTTPCode_Target_5XX_Count/);
        expect(alarms).toMatch(/UnHealthyHostCount/);
      });

      it('has no Client VPN, no SAML provider and no identity_center_saml_metadata in the root, its variables or its outputs', () => {
        const dir = path.join(ROOT, path.dirname(file));
        for (const f of ['main.tf', 'variables.tf', 'outputs.tf']) {
          const text = fs.readFileSync(path.join(dir, f), 'utf8');
          expect(text, f).not.toMatch(/client_vpn|aws_iam_saml_provider|identity_center|aws_ec2_client_vpn|vpn\.\$\{var\.domain\}/);
        }
        expect(fs.readFileSync(path.join(dir, 'variables.tf'), 'utf8')).toMatch(/variable "admin_allowed_countries"[\s\S]*?default\s*=\s*\[\]/);
      });

      it('passes the admin host and an /auth/ limit of 100 to the public ALB, and the allow-list from var.admin_allowed_countries', () => {
        const alb = bodyAfter(hcl, /^module "alb" \{/m);
        const rules = bodyAfter(alb, /^\s*admin_host_rules\s*=\s*\{/m);
        expect(rules).toMatch(/host\s*=\s*local\.hosts\.admin/);
        expect(rules).toMatch(/auth_per_5_minutes\s*=\s*100\b/);
        expect(rules).toMatch(/countries\s*=\s*var\.admin_allowed_countries/);
        // The internal ALB, which every console task shares one address on, has no admin rule.
        expect(bodyAfter(hcl, /^module "internal_alb" \{/m)).not.toMatch(/admin_host_rules/);
      });

      // T-1500 round 2, finding 3: a large admin body crosses two WAFs. The decision is below the `describe`.
      it('exempts the legal-text proposal on the admin host (public ALB) and on the API (internal ALB), beside the roster import', () => {
        const pub = bodyAfter(hcl, /^module "alb" \{/m);
        const internal = bodyAfter(hcl, /^module "internal_alb" \{/m);
        const routes = (body: string) => [...(/^\s*large_body_routes\s*=\s*\[([\s\S]*?)\n\s*\]/m.exec(body)?.[1] ?? '').matchAll(/host\s*=\s*([^,]+),\s*path_regex\s*=\s*([^}]+?)\s*\}/g)].map((m) => [m[1]!.trim(), m[2]!.trim()]);
        expect(routes(pub)).toEqual([
          ['local.market_hosts["il"].api', '"^/v1/institutions/[0-9a-f-]+/rosters$"'],
          ['local.hosts.admin', 'local.admin_legal_proposal_path_regex'],
        ]);
        expect(routes(internal)).toEqual([
          ['local.internal_api_host', '"^/v1/institutions/[0-9a-f-]+/rosters$"'],
          ['local.internal_api_host', 'local.api_legal_proposal_path_regex'],
        ]);
        expect(hcl).toMatch(/^\s*admin_legal_proposal_path_regex\s*=\s*"\^\/legal\/documents\$"/m);
        expect(hcl).toMatch(/^\s*api_legal_proposal_path_regex\s*=\s*"\^\/v1\/admin\/legal\/documents\$"/m);
        // The API path is the OpenAPI operation under the server's /v1, and the route table serves it.
        expect(fs.readFileSync(path.join(ROOT, 'contracts/openapi.yaml'), 'utf8')).toMatch(/\n {2}\/admin\/legal\/documents:\n {4}post:\n {6}operationId: proposeAdminLegalDocument/);
        expect(fs.readFileSync(path.join(ROOT, 'apps/api/src/routes.ts'), 'utf8')).toMatch(/path: '\/admin\/legal\/documents', operationId: 'proposeAdminLegalDocument'/);
      });

      it('health-checks a path the console serves and the proxy leaves to the load balancer (T-0917)', () => {
        const healthPath = /^\s*health_check_path\s*=\s*"([^"]+)"/m.exec(bodyAfter(admin, /^\s*ingress\s*=\s*\{/m))?.[1];
        expect(healthPath).toBe('/healthz');
        expect(fs.existsSync(path.join(ROOT, 'apps/admin/app/healthz/route.ts'))).toBe(true);
        // Next anchors each matcher to the whole path; a matched path goes through the session gate.
        expect(PROXY_MATCHER.some((m) => new RegExp(`^${m}$`).test(healthPath!))).toBe(false);
        expect(PROXY_MATCHER.some((m) => new RegExp(`^${m}$`).test('/api/healthz'))).toBe(true);
      });
    });
  }
});

// T-1500 (round 2, finding 3), the measurement behind the body-size decision. The admin console's request bodies are the HTML forms its pages post
// (`request.formData()` in each route handler: urlencoded, so every non-ASCII byte becomes three characters, and a Hebrew letter six) and the JSON
// the console sends the API. The public ALB's WAF blocks a body over 8 192 bytes (SizeRestrictions_BODY) unless the route is exempt.
describe('the admin console request bodies against the WAF body limit (T-1500)', () => {
  const WAF_LIMIT = 8192;
  const HEBREW_URLENCODED_BYTES_PER_CHAR = 6; // two UTF-8 bytes, each %XX
  const appDir = path.join(ROOT, 'apps/admin/app');
  const walk = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? walk(path.join(dir, d.name)) : [path.join(dir, d.name)]));
  const pages = walk(appDir).filter((f) => f.endsWith('.tsx'));
  const CONSTANTS: Record<string, number> = { NOTE_MAX: 500, REASON_MAX: 500, NICKNAME_MAX: 120, TITLE_MAX: 200, BODY_MAX: 200_000, SUMMARY_MAX: 2_000 };
  // T-1639: not a text field, so no length to bound.
  const NON_TEXT_TYPES = new Set(['hidden', 'checkbox', 'radio', 'date', 'time', 'submit']);
  type Field = { file: string; name: string; max: string | undefined; at: string };

  /** Every JSX `input` / `textarea` with a `name`, read by the compiler (an arrow function in an attribute, a multi-line element or a controlled input does not hide it); `max` is the source text of `maxLength`, or undefined when absent. */
  function scanFields(fileName: string, text: string): Field[] {
    const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const found: Field[] = [];
    const attrText = (a: ts.JsxAttribute): string | undefined => {
      const i = a.initializer;
      if (!i) return undefined;
      if (ts.isStringLiteral(i)) return i.text;
      if (ts.isJsxExpression(i) && i.expression) return ts.isStringLiteralLike(i.expression) ? i.expression.text : i.expression.getText(sf);
      return undefined;
    };
    const visit = (n: ts.Node): void => {
      if ((ts.isJsxSelfClosingElement(n) || ts.isJsxOpeningElement(n)) && (n.tagName.getText(sf) === 'input' || n.tagName.getText(sf) === 'textarea')) {
        const attrs = new Map<string, ts.JsxAttribute>();
        for (const a of n.attributes.properties) if (ts.isJsxAttribute(a)) attrs.set(a.name.getText(sf), a);
        const name = attrs.get('name');
        const type = attrs.get('type');
        if (name && !attrs.has('readOnly') && !(type && NON_TEXT_TYPES.has(attrText(type) ?? ''))) {
          const max = attrs.get('maxLength');
          found.push({ file: fileName, name: attrText(name) ?? name.getText(sf), max: max ? attrText(max) : undefined, at: `${fileName}:${n.pos}` });
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
    return found;
  }
  const allFields = pages.flatMap((f) => scanFields(path.relative(appDir, f), fs.readFileSync(f, 'utf8')));
  const limits = allFields.filter((l): l is Field & { max: string } => l.max !== undefined);

  // T-1639 (a), (b): a field with no maxLength used to be invisible to the regex; now it is listed, and an empty walk cannot pass.
  it('has no named text field under apps/admin/app without a maxLength, and the scan saw them all', () => {
    expect(allFields.length).toBeGreaterThan(30);
    expect(allFields.filter((l) => l.max === undefined).map((l) => `${l.file}:${l.name}`)).toEqual([]);
  });

  it('reports a field with no maxLength, whatever else the element holds, and skips hidden, read-only and non-text ones (positive control)', () => {
    const fixture = [
      'export const X = () => (<form>',
      '  <input name="x" />',
      '  <input name="y" onChange={(e) => f(e)} />',
      '  <textarea name="z" />',
      '  <input name="w" maxLength={5} />',
      '  <input type="hidden" name="h" />',
      '  <input type="checkbox" name="c" />',
      '  <input type="date" name="d" />',
      '  <input name="r" readOnly />',
      '  <textarea readOnly />',
      '</form>);',
    ].join('\n');
    const seen = scanFields('fixture.tsx', fixture);
    expect(seen.map((s) => s.name)).toEqual(['x', 'y', 'z', 'w']);
    expect(seen.filter((s) => s.max === undefined).map((s) => s.name)).toEqual(['x', 'y', 'z']);
    expect(seen.find((s) => s.name === 'w')?.max).toBe('5');
  });

  it('has no field with a limit that cannot be read: every maxLength is a number or a known constant', () => {
    expect(limits.length).toBeGreaterThan(10);
    for (const l of limits) expect(Number.isFinite(Number(l.max)) || l.max in CONSTANTS, `${l.file} ${l.name} ${l.max}`).toBe(true);
  });

  const LEGAL_PAGE = path.join('legal', 'page.tsx');
  const sourceFiles = () => walk(path.join(ROOT, 'apps/admin')).filter((f) => /\.(ts|tsx)$/.test(f) && !f.includes('node_modules') && !f.includes('.next') && !/infra-contract\.test\.ts$/.test(f));

  // T-1622: the legal-text page is the one place a field can pass 8 KB, and its form posts to the one exempt path.
  it('has no admin console field with a maxLength that can post over 8 KB in Hebrew, except the legal-text form that posts to the exempt /legal/documents', () => {
    const over = limits.filter((l) => (CONSTANTS[l.max] ?? Number(l.max)) * HEBREW_URLENCODED_BYTES_PER_CHAR > WAF_LIMIT);
    expect(over.filter((l) => l.file !== LEGAL_PAGE).map((l) => `${l.file}:${l.name}`)).toEqual([]);
    expect(over.map((l) => l.name).sort()).toEqual(['bodyEn', 'bodyHe', 'summaryEn', 'summaryHe']);
    // The page's own forms: exactly one posts a large field, its action is the literal path the WAF exempts, and it is multipart (UTF-8 bytes, not six characters a letter).
    const page = fs.readFileSync(path.join(appDir, LEGAL_PAGE), 'utf8');
    const forms = [...page.matchAll(/<form\b[\s\S]*?<\/form>/g)].map((m) => m[0]);
    const large = forms.filter((f) => /name="body(En|He)"/.test(f));
    expect(large).toHaveLength(1);
    const action = /\baction="([^"]+)"/.exec(large[0]!)?.[1];
    expect(action).toBe('/legal/documents');
    expect(action).toMatch(/^\/legal\/documents$/); // the WAF's admin_legal_proposal_path_regex: no trailing slash, no query
    expect(large[0]).toMatch(/encType="multipart\/form-data"/);
    expect(forms.filter((f) => f !== large[0]).every((f) => !/name="(titleEn|titleHe|bodyEn|bodyHe|summaryEn|summaryHe)"/.test(f))).toBe(true);
    // The route that takes it exists: the console's code that calls the legal API needs `app/legal/documents/route.ts` (T-1500), and nothing else posts to that path.
    const mentions = sourceFiles().filter((f) => /admin\/legal|proposeAdminLegalDocument|legal\/documents/.test(fs.readFileSync(f, 'utf8'))).map((f) => path.relative(ROOT, f));
    expect(mentions.length).toBeGreaterThan(0);
    expect(fs.existsSync(path.join(appDir, 'legal/documents/route.ts')), `the console calls the legal API from ${mentions.join(', ')}: its form must post to /legal/documents (the WAF exemption in envs/*/main.tf)`).toBe(true);
    const posters = pages.filter((f) => /action="\/legal\/documents"/.test(fs.readFileSync(f, 'utf8'))).map((f) => path.relative(appDir, f));
    expect(posters).toEqual([LEGAL_PAGE]);
  });

  // T-1620 (c): the largest form, every field at its maximum, as the browser urlencodes it.
  const kybBody = new URLSearchParams({ action: 'decide', key: '0198f1a2-7b3c-7d4e-8f5a-6b7c8d9e0f1a', status: 'approved_with_limits', risk: 'medium', reasons: '\u05D0'.repeat(1000) }).toString();
  const kybBytes = Buffer.byteLength(kybBody);
  it(`keeps the whole KYB decision body at its limits under ${WAF_LIMIT} bytes in Hebrew (${kybBytes} bytes)`, () => {
    const reasons = limits.find((l) => l.file === path.join('institutions', '[id]', 'kyb', 'page.tsx') && l.name === 'reasons');
    expect(reasons?.max).toBe('1000');
    expect(kybBody).toContain('reasons=' + '%D7%90'.repeat(1000));
    expect(kybBytes).toBeLessThan(WAF_LIMIT);
  });

  // T-2213: a request carries every field of its form at once, so each form is added up whole, as the browser urlencodes it.
  /** The longest computed value a page puts in a hidden field, an option or a button: an id is 36 characters, and one with its kind or prefix under 64. */
  const COMPUTED_MAX = 64;
  /** The computed values that are longer. A client id is the assistant's metadata URL, up to the API's length, counted as URL letters of one byte. */
  const LONGER: Record<string, number> = { clientId: CLIENT_ID_MAX, cursor: 200, check: 80 };
  /** How many times a list inside a form repeats its fields, at most. A list not named here cannot be counted. */
  const REPEATS: Record<string, number> = { 'f.fields': 1, 'view.inviteRoles': 8, 'Object.entries(ROLE_WORDS)': 8 };
  type Form = { file: string; action: string; names: string[]; bytes: number };
  type Part = { name: string; value: string; times: number; one?: 'radio' | 'button' };
  type Source = { file: string; sf: ts.SourceFile; declared: Map<string, ts.Node>; imported: Map<string, string> };

  function parse(file: string, text: string): Source {
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const declared = new Map<string, ts.Node>();
    const imported = new Map<string, string>();
    const visit = (n: ts.Node): void => {
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) declared.set(n.name.text, n.initializer);
      if (ts.isFunctionDeclaration(n) && n.name && n.body) declared.set(n.name.text, n.body);
      if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier) && /^\..*\.tsx$/.test(n.moduleSpecifier.text)) {
        const from = path.join(path.dirname(file), n.moduleSpecifier.text);
        const names = n.importClause?.namedBindings;
        if (names && ts.isNamedImports(names)) for (const e of names.elements) imported.set(e.name.text, from);
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
    return { file, sf, declared, imported };
  }

  /** Every `<form>` of `sources`, added up: its own fields and those of the helpers, lists of elements and components it renders. `reached` collects the fields counted. */
  function formsOf(sources: Map<string, Source>, reached = new Set<string>()): Form[] {
    const literal = (a: ts.JsxAttribute | undefined): string | undefined => {
      const i = a?.initializer;
      if (i && ts.isStringLiteral(i)) return i.text;
      return i && ts.isJsxExpression(i) && i.expression && ts.isStringLiteralLike(i.expression) ? i.expression.text : undefined;
    };
    const attrsOf = (el: ts.JsxOpeningLikeElement, sf: ts.SourceFile) => new Map(el.attributes.properties.filter(ts.isJsxAttribute).map((a) => [a.name.getText(sf), a]));
    const computed = (name: string) => 'x'.repeat(LONGER[name] ?? COMPUTED_MAX);
    const valueOf = (name: string, a: ts.JsxAttribute) => literal(a) ?? computed(name);

    const control = (src: Source, el: ts.JsxOpeningLikeElement, times: number | undefined): Part | undefined => {
      const tag = el.tagName.getText(src.sf);
      const attrs = attrsOf(el, src.sf);
      const name = literal(attrs.get('name'));
      if (!attrs.has('name')) return undefined;
      const where = `${src.file} ${name ?? attrs.get('name')!.getText(src.sf)}`;
      if (name === undefined) throw new Error(`${where}: a computed name cannot be counted`);
      if (times === undefined) throw new Error(`${where}: the list it is in is not in REPEATS`);
      reached.add(`${src.file}:${el.pos}`);
      const value = attrs.get('value');
      const type = literal(attrs.get('type'));
      if (tag === 'button') return { name, value: value ? valueOf(name, value) : '', times, one: 'button' };
      if (tag === 'select') {
        const options: string[] = [];
        const find = (n: ts.Node): void => {
          if ((ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) && n.tagName.getText(src.sf) === 'option') {
            const v = attrsOf(n, src.sf).get('value');
            if (!v) throw new Error(`${where}: an option without a value cannot be counted`);
            options.push(valueOf(name, v));
          }
          ts.forEachChild(n, find);
        };
        find(el.parent);
        const size = (v: string) => new URLSearchParams({ v }).toString().length;
        return { name, value: options.sort((a, b) => size(b) - size(a))[0] ?? '', times };
      }
      if (type === 'hidden') return { name, value: value ? valueOf(name, value) : '', times };
      if (type === 'checkbox' || type === 'radio') return { name, value: value ? valueOf(name, value) : 'on', times, ...(type === 'radio' ? { one: 'radio' as const } : {}) };
      if (type === 'date') return { name, value: '2026-12-31', times };
      if (type === 'time') return { name, value: '23:59', times };
      const max = attrs.get('maxLength')?.initializer;
      const text = max && ts.isJsxExpression(max) ? max.expression?.getText(src.sf) : literal(attrs.get('maxLength'));
      const length = text === undefined ? Number.NaN : (CONSTANTS[text] ?? Number(text));
      if (!Number.isFinite(length)) throw new Error(`${where}: no length to count`);
      return { name, value: '\u05D0'.repeat(length), times };
    };

    const walkNode = (src: Source, n: ts.Node, times: number | undefined, open: Set<ts.Node>, parts: Part[]): void => {
      const expand = (from: Source, name: string) => {
        const body = from.declared.get(name);
        if (!body || open.has(body)) return;
        open.add(body);
        walkNode(from, body, times, open, parts);
        open.delete(body);
      };
      if (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) {
        const tag = n.tagName.getText(src.sf);
        if (tag === 'input' || tag === 'textarea' || tag === 'select' || tag === 'button') {
          const part = control(src, n, times);
          if (part) parts.push(part);
        } else if (/^[A-Z]/.test(tag)) {
          const file = src.imported.get(tag);
          if (file) {
            const other = sources.get(file);
            if (!other?.declared.has(tag)) throw new Error(`${src.file}: <${tag}> cannot be read`);
            expand(other, tag);
          } else expand(src, tag);
        }
        ts.forEachChild(n.attributes, (c) => walkNode(src, c, times, open, parts));
        return;
      }
      if (ts.isJsxClosingElement(n)) return;
      if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && (n.expression.name.text === 'map' || n.expression.name.text === 'flatMap')) {
        const list = n.expression.expression.getText(src.sf);
        const repeated = times === undefined || REPEATS[list] === undefined ? undefined : times * REPEATS[list];
        walkNode(src, n.expression.expression, times, open, parts);
        for (const a of n.arguments) walkNode(src, a, repeated, open, parts);
        return;
      }
      if (ts.isPropertyAccessExpression(n)) return walkNode(src, n.expression, times, open, parts);
      if (ts.isIdentifier(n)) {
        if (!ts.isJsxAttribute(n.parent)) expand(src, n.text);
        return;
      }
      ts.forEachChild(n, (c) => walkNode(src, c, times, open, parts));
    };

    const forms: Form[] = [];
    for (const src of sources.values()) {
      const find = (n: ts.Node): void => {
        if (ts.isJsxElement(n) && n.openingElement.tagName.getText(src.sf) === 'form') {
          const parts: Part[] = [];
          for (const child of n.children) walkNode(src, child, 1, new Set(), parts);
          const size = (p: Part) => new URLSearchParams([[p.name, p.value]]).toString().length;
          const sent = new Map<string, Part>();
          const all: [string, string][] = [];
          for (const p of parts) {
            if (!p.one) for (let i = 0; i < p.times; i++) all.push([p.name, p.value]);
            else {
              // One button is pressed, and one radio of a name is ticked: the longest of each is sent.
              const key = p.one === 'button' ? 'button' : `radio ${p.name}`;
              const held = sent.get(key);
              if (!held || size(p) > size(held)) sent.set(key, p);
            }
          }
          for (const p of sent.values()) all.push([p.name, p.value]);
          const action = attrsOf(n.openingElement, src.sf).get('action');
          forms.push({ file: src.file, action: literal(action) ?? action?.initializer?.getText(src.sf) ?? '', names: [...new Set(all.map(([name]) => name))], bytes: Buffer.byteLength(new URLSearchParams(all).toString()) });
        }
        ts.forEachChild(n, find);
      };
      find(src.sf);
    }
    return forms;
  }

  const appSources = () => new Map(pages.map((f) => [path.relative(appDir, f), parse(path.relative(appDir, f), fs.readFileSync(f, 'utf8'))]));

  it(`keeps each form under ${WAF_LIMIT} bytes with its hidden fields and every field at its longest in Hebrew, the legal-text form excepted`, () => {
    const reached = new Set<string>();
    const forms = formsOf(appSources(), reached);
    expect(forms.length).toBeGreaterThan(40);
    // No field is left out of the count: each named text field belongs to a form that was added up.
    expect(allFields.filter((l) => !reached.has(l.at)).map((l) => `${l.file}:${l.name}`)).toEqual([]);
    const over = forms.filter((f) => f.bytes >= WAF_LIMIT && !(f.file === LEGAL_PAGE && f.action === '/legal/documents'));
    expect(over.map((f) => `${f.file} ${f.names.join(',')}: ${f.bytes}`)).toEqual([]);
    // The fields a form takes from a list of elements are counted in it.
    expect(forms.find((f) => f.names.includes('lpa'))?.names).toEqual(expect.arrayContaining(['action', 'market', 'key', 'outcome', 'vendorOrderId', 'iccid', 'lpa', 'note']));
  });

  it('counts a form over the limit whose fields are each under it, wherever they come from (positive control)', () => {
    const page = [
      "import { Extra } from './Extra.tsx';",
      'const INPUTS = { a: <input name="a" maxLength={700} />, b: <input name="b" maxLength={NOTE_MAX} /> };',
      'export default function P() {',
      '  const hidden = () => <><input type="hidden" name="key" value={k} /></>;',
      '  return <form action="/x">{hidden()}{f.fields.map((n) => <p key={n}>{INPUTS[n]}</p>)}<Extra /><button name="go" value="yes">Go</button><button name="go" value="no">No</button></form>;',
      '}',
    ].join('\n');
    const extra = 'export function Extra() { return <textarea name="c" maxLength={200} />; }';
    const [form] = formsOf(new Map([['page.tsx', parse('page.tsx', page)], ['Extra.tsx', parse('Extra.tsx', extra)]]));
    expect(form!.names).toEqual(['key', 'a', 'b', 'c', 'go']);
    const body = `key=${'x'.repeat(COMPUTED_MAX)}&a=${'%D7%90'.repeat(700)}&b=${'%D7%90'.repeat(500)}&c=${'%D7%90'.repeat(200)}&go=yes`;
    expect(form!.bytes).toBe(body.length);
    expect(form!.bytes).toBeGreaterThan(WAF_LIMIT);
    expect(700 * HEBREW_URLENCODED_BYTES_PER_CHAR).toBeLessThan(WAF_LIMIT);
  });

  it('refuses a field it cannot count: in a list of unknown length, or with no length', () => {
    const one = (body: string) => () => formsOf(new Map([['p.tsx', parse('p.tsx', `export default () => <form>${body}</form>;`)]]));
    expect(one('{rows.map((r) => <input key={r} name="x" maxLength={5} />)}')).toThrow(/not in REPEATS/);
    expect(one('<input name="x" />')).toThrow(/no length/);
  });
});
