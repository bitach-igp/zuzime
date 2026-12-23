// TST-INS-1934: the provider webhook is served under the literal spellings the network rule matches, and under no other. The table is shared with
// infra/terraform/tests/alb.tftest.hcl, which evaluates the planned WAF expression over the same rows. The routes are off here, so reaching the
// receiver is its closed answer (T-1928, 429) and nothing else answers that.
import fs from 'node:fs';
import { SimulatorHost } from '@zuz/simulators';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { beforeAll, describe, expect, it } from 'vitest';
import { createApp, type App } from '../app.ts';
import { dispatch } from '../server.ts';
import { ROUTES } from '../routes.ts';
import { createTestDatabase } from '../test-db.ts';

const read = (p: string): string => fs.readFileSync(new URL(`../../../../${p}`, import.meta.url), 'utf8');
const rows = JSON.parse(read('infra/terraform/tests/webhook-paths.json')) as { path: string; rule: boolean; receiver: boolean }[];
const alb = read('infra/terraform/modules/alb/main.tf');
const expression = new RegExp(JSON.parse(/webhook_path_regex\s*=\s*("(?:[^"\\]|\\.)*")/.exec(alb)?.[1] ?? '"(?!)"') as string);
const matched = (path: string): boolean => expression.test(path.split(/[?#]/)[0]!);

let app: App;
beforeAll(async () => {
  app = createApp({ db: await createTestDatabase(), registry: new SimulatorHost().registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', flags: new StaticFlags(), crowdedWebhookSecrets: ['s'.repeat(32)] });
}, 60_000);

const post = (url: string) => dispatch(app, { method: 'POST', url, headers: {}, rawBody: '{}' });

describe('TST-INS-1934 the webhook paths and the network rule agree', () => {
  it.each(rows)('$path: rule $rule, receiver $receiver', async ({ path, rule, receiver }) => {
    expect(matched(path)).toBe(rule);
    const r = await post(path);
    expect(r.status === 429).toBe(receiver);
    if (receiver) expect(rule).toBe(true);
    // Under the rule or aimed at the receiver, what is not the receiver is not served at all.
    if (!receiver && (rule || path.includes('crowded')) && !path.includes('hooks/crowded')) expect(r.status).toBe(404);
  });

  it('covers every route under /webhooks/, with and without /v1', () => {
    const paths = ROUTES.filter((r) => r.path.startsWith('/webhooks/')).map((r) => r.path);
    expect(paths).toEqual(['/webhooks/crowded']);
    for (const p of paths) for (const url of [p, `/v1${p}`]) expect(rows).toContainEqual({ path: url, rule: true, receiver: true });
  });

  it('is the expression of the one webhook rule, on the raw URI path', () => {
    const rule = alb.slice(alb.indexOf('name     = "webhooks-provider-allowlist"'));
    expect(rule).toMatch(/regex_string\s*=\s*local\.webhook_path_regex[\s\S]*?uri_path\s*\{\}[\s\S]*?type\s*=\s*"NONE"/);
  });
});
