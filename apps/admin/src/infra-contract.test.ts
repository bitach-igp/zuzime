// T-0914: what the console reads and what Terraform passes it are one contract, as T-0025 made them for
// the API and the worker. The keys come from the config schema and its `api`-mode list, the values from
// staging's and prod's `module "admin"`, so a key added on one side only fails here, not at boot in AWS.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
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
  type Field = { file: string; name: string; max: string | undefined };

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
          found.push({ file: fileName, name: attrText(name) ?? name.getText(sf), max: max ? attrText(max) : undefined });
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
});
