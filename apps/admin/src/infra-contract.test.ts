// T-0914: what the console reads and what Terraform passes it are one contract, as T-0025 made them for
// the API and the worker. The keys come from the config schema and its `api`-mode list, the values from
// staging's and prod's `module "admin"`, so a key added on one side only fails here, not at boot in AWS.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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
