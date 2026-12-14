// T-1544: an ELBv2 target group can belong to one load balancer ("TargetGroupAssociationLimit: target group ... cannot be associated
// with more than one load balancer"). envs/staging forwarded both the public ALB's rules and the internal ALB's rule to
// module.api["il"].target_group_arn, and the first real apply failed on the second. The mock provider enforces no such limit, so this
// reads the .tf sources: in each root, every target group (named by the module output that carries it) is the target of listener rules
// on ONE load balancer module only. A module ecs-service call attaches its own group to the listener in its `ingress` block; a root
// aws_lb_listener_rule attaches whatever its action names. No terraform binary, no AWS.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const ROOTS = ['staging', 'prod'].map((e) => join('infra', 'terraform', 'envs', e, 'main.tf'));

function topBlocks(src, kind) {
  const out = [];
  let cur = null;
  for (const line of src.split('\n')) {
    if (cur === null) {
      const m = new RegExp(`^${kind}\\s+"([^"]+)"(?:\\s+"([^"]+)")?\\s*\\{`).exec(line);
      if (m) cur = { a: m[1], b: m[2], lines: [line] };
    } else {
      cur.lines.push(line);
      if (line === '}') { out.push({ a: cur.a, b: cur.b, text: cur.lines.join('\n') }); cur = null; }
    }
  }
  return out;
}

const ALB_REF = /module\.([a-z_]+)\.(?:https|webhook)_listener_arn/;

// { 'module.api.target_group_arn' -> Set of load balancer module names }
export function attachments(src) {
  const map = new Map();
  const add = (tg, alb) => { if (!map.has(tg)) map.set(tg, new Set()); map.get(tg).add(alb); };
  for (const m of topBlocks(src, 'module')) {
    if (!/source\s*=\s*"[^"]*modules\/ecs-service"/.test(m.text)) continue;
    const l = /ingress\s*=\s*\{[\s\S]*?listener_arn\s*=\s*([^\n]+)/.exec(m.text);
    const alb = l && ALB_REF.exec(l[1]);
    if (alb) add(`module.${m.a}.target_group_arn`, alb[1]);
  }
  for (const r of topBlocks(src, 'resource')) {
    if (r.a !== 'aws_lb_listener_rule') continue;
    const l = /listener_arn\s*=\s*([^\n]+)/.exec(r.text);
    const t = /target_group_arn\s*=\s*module\.([a-z_]+)(?:\[[^\]]*\])?\.([a-z_]*target_group_arn)/.exec(r.text);
    const alb = l && ALB_REF.exec(l[1]);
    if (alb && t) add(`module.${t[1]}.${t[2]}`, alb[1]);
  }
  return map;
}

export function sharedGroups(src) {
  return [...attachments(src)].filter(([, albs]) => albs.size > 1).map(([tg, albs]) => `${tg} is forwarded to by ${[...albs].sort().join(' and ')}`);
}

test('the checker names a target group that two load balancers forward to', () => {
  const src = [
    'module "alb" {\n  source = "../../modules/alb"\n}',
    'module "internal_alb" {\n  source = "../../modules/alb"\n}',
    'module "api" {\n  source = "../../modules/ecs-service"\n  ingress = {\n    listener_arn = module.alb.https_listener_arn\n  }\n}',
    'resource "aws_lb_listener_rule" "api_internal" {\n  listener_arn = module.internal_alb.https_listener_arn\n  action {\n    target_group_arn = module.api["il"].target_group_arn\n  }\n}',
  ].join('\n') + '\n';
  assert.deepEqual(sharedGroups(src), ['module.api.target_group_arn is forwarded to by alb and internal_alb']);
  // The webhook listener is the same load balancer as the HTTPS listener: one ALB, no finding.
  const same = src.replace('module.internal_alb.https_listener_arn', 'module.alb.webhook_listener_arn');
  assert.deepEqual(sharedGroups(same), []);
  // The service's second group is a different group.
  assert.deepEqual(sharedGroups(src.replace('module.api["il"].target_group_arn', 'module.api["il"].internal_target_group_arn')), []);
});

for (const file of ROOTS) {
  test(`${file}: no target group is attached to two load balancers`, () => {
    const src = readFileSync(join(REPO, file), 'utf8');
    const map = attachments(src);
    assert.deepEqual(sharedGroups(src), []);
    assert.ok(map.size >= 5, `the audit found the services' target groups (${map.size})`);
    assert.ok(map.has('module.api.internal_target_group_arn'), 'the internal ALB rule targets the api service\'s second group');
  });
}
