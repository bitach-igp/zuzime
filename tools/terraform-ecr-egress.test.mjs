// T-1545: a Fargate task in a private subnet pulls its image from ECR: the manifest through the ecr.api and ecr.dkr interface
// endpoints (443 inside the VPC) and the layers from S3, whose addresses are public (the S3 gateway endpoint routes them, a
// security group still judges them). The first `aws ecs run-task` of the migrate task failed with `dial tcp 3.5.75.38:443: i/o
// timeout` because its group allowed 443 only to the VPC range. The mock provider has no network, so this reads the .tf sources:
// every group that belongs to a task definition whose image sits in the private registry must have a 443 egress rule that
// reaches S3 (0.0.0.0/0 or a prefix list). A task whose image sits in public ECR is a different case: public ECR has no VPC
// endpoint and serves its layers from CloudFront, so an S3 rule does not help and only the NAT path (or a private copy of the
// image) does; such a task is listed as a known gap with its follow-up card, and the test fails when the image moves, so the
// entry cannot go stale. A task definition this test does not know fails (per task definition, not per file), so a new task cannot
// skip the check. T-1546: the preview db-tool task's image is in private ECR (T-1558: the release's zuz/migrate image, see
// tools/db-tool-image.test.mjs), so it is in TASKS and the known-gap list is empty. Every check reads the task definition's own block and asserts that the group exists, so a rename
// cannot make a test vacuous.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const TF = join(REPO, 'infra', 'terraform');
const read = (p) => readFileSync(join(TF, p), 'utf8');

function blocks(src) {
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

// Egress rules on `aws_security_group.<group>` that allow tcp 443 and say where to: a CIDR or a prefix list.
export function egress443(src, group) {
  const out = [];
  for (const b of blocks(src)) {
    if (b.type !== 'aws_vpc_security_group_egress_rule') continue;
    if (!new RegExp(`security_group_id\\s*=\\s*aws_security_group\\.${group}\\.id`).test(b.text)) continue;
    if (!/from_port\s*=\s*443\b/.test(b.text) || !/to_port\s*=\s*443\b/.test(b.text)) continue;
    out.push({
      name: b.name,
      cidr: /cidr_ipv4\s*=\s*(.+)/.exec(b.text)?.[1].trim(),
      prefixList: /prefix_list_id\s*=\s*(.+)/.exec(b.text)?.[1].trim(),
    });
  }
  return out;
}

export const reachesS3 = (rules) => rules.some((r) => r.cidr === '"0.0.0.0/0"' || r.prefixList !== undefined);

/** The resource block `<type>.<name>` in `src`, or undefined. */
export const resourceBlock = (src, type, name) => blocks(src).find((b) => b.type === type && b.name === name);

/** The literal `image = "..."` of a task definition block (a variable or an expression gives undefined). */
export const literalImage = (taskBlock) => /^\s*image\s*=\s*"([^"]*)"/m.exec(taskBlock.text)?.[1];

// Each task definition, the security group its task runs in, and where its image comes from. `image: 'private'`: the image is in the
// private registry (a variable the root fills with the ECR registry, or an expression over var.ecr_registry), so the group needs the
// S3 rule.
const TASKS = [
  { file: 'modules/ecs-service/main.tf', taskDefinition: 'this', group: 'this' },
  { file: 'modules/migrate-task/main.tf', taskDefinition: 'this', group: 'this' },
  { file: 'envs/staging/preview.tf', taskDefinition: 'db_tool', group: 'db_tool' }, // T-1546
];

// Known gaps: tasks that pull from public ECR, which an S3 prefix-list rule cannot reach. None since T-1546.
const PUBLIC_IMAGE_TASKS = [];

test('the checker: a rule to the VPC range alone does not reach S3', () => {
  const rule = (extra) => `resource "aws_vpc_security_group_egress_rule" "r" {\n  security_group_id = aws_security_group.g.id\n  ${extra}\n  from_port = 443\n  to_port = 443\n}\n`;
  assert.equal(reachesS3(egress443(rule('cidr_ipv4 = var.vpc_cidr'), 'g')), false);
  assert.equal(reachesS3(egress443(rule('cidr_ipv4 = "0.0.0.0/0"'), 'g')), true);
  assert.equal(reachesS3(egress443(rule('prefix_list_id = var.s3_prefix_list_id'), 'g')), true);
  assert.equal(reachesS3(egress443(rule('cidr_ipv4 = "0.0.0.0/0"'), 'other')), false);
});

test('the checker: the image is read from the task definition block, not from the file', () => {
  const src = 'resource "aws_ecs_task_definition" "a" {\n  image = "123.dkr.ecr.eu-west-1.amazonaws.com/x@sha256:0"\n}\nresource "aws_ecs_task_definition" "b" {\n  image = "public.ecr.aws/docker/library/postgres:16-bookworm"\n}\n';
  assert.match(literalImage(resourceBlock(src, 'aws_ecs_task_definition', 'b')), /^public\.ecr\.aws\//);
  assert.doesNotMatch(literalImage(resourceBlock(src, 'aws_ecs_task_definition', 'a')), /^public\.ecr\.aws\//);
  assert.equal(resourceBlock(src, 'aws_ecs_task_definition', 'missing'), undefined);
});

for (const { file, taskDefinition, group } of TASKS) {
  test(`${file}: ${taskDefinition} runs in aws_security_group.${group}, which has a 443 egress rule that reaches S3`, () => {
    const src = read(file);
    assert.ok(resourceBlock(src, 'aws_security_group', group), `${file}: aws_security_group.${group} exists (renamed? update TASKS)`);
    const task = resourceBlock(src, 'aws_ecs_task_definition', taskDefinition);
    assert.ok(task, `${file}: aws_ecs_task_definition.${taskDefinition} exists (renamed? update TASKS)`);
    assert.doesNotMatch(literalImage(task) ?? '', /^public\.ecr\.aws\//, `${file}: ${taskDefinition} pulls from public ECR, which has no VPC endpoint: copy the image into private ECR (T-1546) or list it in PUBLIC_IMAGE_TASKS`);
    const rules = egress443(src, group);
    assert.ok(rules.length > 0, 'a 443 egress rule exists');
    assert.ok(reachesS3(rules), `only ${JSON.stringify(rules)}: add tcp 443 to the S3 gateway endpoint's prefix list (module.network.s3_prefix_list_id)`);
  });
}

for (const { file, taskDefinition, group, followUp } of PUBLIC_IMAGE_TASKS) {
  test(`${file}: aws_security_group.${group} is a known gap (${followUp}) while ${taskDefinition}'s image comes from public ECR`, () => {
    const src = read(file);
    assert.ok(resourceBlock(src, 'aws_security_group', group), `${file}: aws_security_group.${group} exists`);
    const task = resourceBlock(src, 'aws_ecs_task_definition', taskDefinition);
    assert.ok(task, `${file}: aws_ecs_task_definition.${taskDefinition} exists`);
    assert.match(literalImage(task) ?? '', /^public\.ecr\.aws\//, `${file}: the image of ${taskDefinition} no longer comes from public ECR: move it to TASKS (it now needs the S3 rule) and close ${followUp}`);
    assert.ok(!reachesS3(egress443(src, group)), `${file}: ${group} now has an S3-reaching rule: if the image is private, move it to TASKS`);
  });
}

test('every task definition is covered above, group by group (not file by file)', () => {
  const known = new Set([...TASKS, ...PUBLIC_IMAGE_TASKS].map((t) => `${t.file}#${t.taskDefinition}`));
  const found = [];
  for (const f of tfFiles(TF)) {
    if (f.includes(`${join('terraform', 'bootstrap')}`)) continue;
    for (const b of blocks(readFileSync(f, 'utf8'))) {
      if (b.type === 'aws_ecs_task_definition') found.push(`${relative(TF, f)}#${b.name}`);
    }
  }
  for (const t of found) assert.ok(known.has(t), `${t} is a task definition this test does not know: add it, with its security group, to TASKS`);
  for (const k of known) assert.ok(found.includes(k), `${k} is listed above but no longer exists: update TASKS`);
  assert.ok(found.length >= 3, `task definitions found: ${found.join(', ')}`);
});

test('the roots pass the network module\'s S3 prefix list to the migrate task', () => {
  for (const env of ['staging', 'prod']) {
    const src = read(`envs/${env}/main.tf`);
    const m = /module\s+"migrate"\s*\{[\s\S]*?\n\}/.exec(src);
    assert.ok(m, `envs/${env}: module "migrate"`);
    assert.match(m[0], /s3_prefix_list_id\s*=\s*module\.network\.s3_prefix_list_id/, `envs/${env}: migrate gets module.network.s3_prefix_list_id`);
  }
});

// The gateway endpoint carries no policy (the default allows everything). If one is ever added it must keep the ECR layer bucket:
// AWS docs, "Amazon ECR interface VPC endpoints: Minimum Amazon S3 bucket permissions".
test('the S3 gateway endpoint has no policy, or one that allows the regional ECR layer bucket', () => {
  const net = read('modules/network/main.tf');
  const ep = blocks(net).find((b) => b.type === 'aws_vpc_endpoint' && b.name === 's3');
  assert.ok(ep, 'aws_vpc_endpoint.s3');
  if (/^\s*policy\s*=/m.test(ep.text)) {
    assert.match(net, /prod-\$\{[^}]*region[^}]*\}-starport-layer-bucket\/\*/, 'the endpoint policy allows arn:aws:s3:::prod-<region>-starport-layer-bucket/*');
  }
});

test('the network module exports the endpoint\'s own prefix list', () => {
  assert.match(read('modules/network/outputs.tf'), /output\s+"s3_prefix_list_id"\s*\{[^}]*aws_vpc_endpoint\.s3\.prefix_list_id/);
});
