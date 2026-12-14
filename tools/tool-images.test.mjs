// T-1546: the preview db-tool task (psql in the official Postgres image) runs in private subnets that cannot reach public ECR
// (no VPC endpoint; layers come from CloudFront). Owner decision 2026-12-14: copy the image into private ECR, by digest, and do not
// open 0.0.0.0/0 egress on the db-tool group. The pieces, each checked here from the sources (no AWS, no network):
//   1. infra/terraform/envs/staging/tool-images.json pins the bytes: source, platform manifest digest, and the private repository
//      and tag it is mirrored to. Terraform reads the file; release.yml's `tool-images` job reads the same file.
//   2. the repository zuz/<name> is created by envs/shared (the release set: same push Deny, pull Allow, replication, no lifecycle,
//      Inspector scope zuz/*) because the name is in var.ecr_repositories.
//   3. release.yml's `tool-images` job copies the pin BY DIGEST as the release role, verifies the digest it landed under, and runs the
//      same Inspector critical-with-a-fix gate as the app images.
//   4. envs/staging/preview.tf runs `${var.ecr_registry}/<repository>@<digest>` and the group gets the S3 prefix-list rule.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { IMAGES } from './release/ignore-list.mjs';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(REPO, p), 'utf8');
const PIN_PATH = 'infra/terraform/envs/staging/tool-images.json';
const pin = () => JSON.parse(read(PIN_PATH));
const DIGEST = /^sha256:[0-9a-f]{64}$/;

/** The lines under `header` (at `indent` spaces) up to the next line at that indent or shallower. */
function yamlBlock(text, header, indent) {
  const lines = text.split('\n');
  const start = lines.indexOf(`${' '.repeat(indent)}${header}`);
  assert.notEqual(start, -1, `missing ${header}`);
  const out = [];
  for (const l of lines.slice(start + 1)) {
    if (l.trim() === '') continue;
    if (l.length - l.trimStart().length <= indent) break;
    out.push(l);
  }
  return out.join('\n');
}
const releaseYml = () => read('.github/workflows/release.yml');
const job = () => yamlBlock(releaseYml(), 'tool-images:', 2);
const step = (name) => {
  const text = job();
  const start = text.indexOf(`- name: ${name}`);
  assert.ok(start >= 0, `tool-images has no step "${name}"`);
  const next = text.indexOf('\n      - ', start + 1);
  return text.slice(start, next > 0 ? next : undefined);
};
const code = (text) => text.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');

/** The default list of a `variable` block in envs/shared/variables.tf. */
function sharedList(name) {
  const m = new RegExp(`variable\\s+"${name}"\\s*\\{[\\s\\S]*?default\\s*=\\s*\\[([^\\]]*)\\]`).exec(read('infra/terraform/envs/shared/variables.tf'));
  assert.ok(m, `variable ${name} with a list default`);
  return [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
}

test('the pin file: every entry names its source, platform digest, private repository and tag', () => {
  const entries = Object.entries(pin());
  assert.ok(entries.length >= 1, 'at least the postgres tool image');
  for (const [name, e] of entries) {
    assert.match(name, /^[a-z0-9][a-z0-9-]*$/);
    assert.deepEqual(Object.keys(e).sort(), ['digest', 'platform', 'repository', 'source', 'sourceIndexDigest', 'sourceTag', 'tag']);
    assert.match(e.source, /^public\.ecr\.aws\/docker\/library\/[a-z0-9._-]+$/, 'the upstream is an official image on public ECR');
    assert.match(e.sourceTag, /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/);
    assert.match(e.digest, DIGEST, 'digest: the platform manifest, sha256 and 64 lowercase hex');
    assert.match(e.sourceIndexDigest, DIGEST);
    assert.notEqual(e.digest, e.sourceIndexDigest, 'the pinned digest is one platform manifest, not the multi-platform index (Inspector scans single images; Fargate runs linux/amd64)');
    assert.equal(e.platform, 'linux/amd64');
    assert.equal(e.repository, `zuz/${name}`, 'the repository is zuz/<name>, a release-set repository');
    assert.equal(e.tag, `${e.sourceTag}-${e.digest.slice('sha256:'.length, 'sha256:'.length + 12)}`, 'the mirror tag is <source tag>-<first 12 hex of the digest>, so a tag can never mean two images');
  }
});

// T-1555: the Alpine image (16-alpine) copied fine but ended UNSUPPORTED_IMAGE in the ECR Inspector scan (release run 49388678269), so the
// gate failed. The pin moves to the Debian image, a base Inspector supports. Whether the scan now passes is only known from a release run
// that copies the image; these assertions pin what the file says, not what Inspector answers.
test('postgres-tool is pinned to the Debian (bookworm) image, by the digests read from the registry on 2026-12-14', () => {
  const e = pin()['postgres-tool'];
  assert.equal(e.source, 'public.ecr.aws/docker/library/postgres');
  assert.equal(e.sourceTag, '16-bookworm');
  assert.equal(e.sourceIndexDigest, 'sha256:cd0e9518bda5f2ea667ff84d22795d089720c883f288e215d97ce57437e8ef37');
  assert.equal(e.platform, 'linux/amd64');
  assert.equal(e.digest, 'sha256:d755a91aff87574a57060f86ecc0d55f83ccb51ceec6ec6f904c1210d018d998');
  assert.equal(e.repository, 'zuz/postgres-tool');
  assert.equal(e.tag, '16-bookworm-d755a91aff87', 'the mirror tag is the source tag and the first 12 hex of the amd64 digest');
  assert.ok(e.tag.endsWith(e.digest.slice('sha256:'.length, 'sha256:'.length + 12)));
  assert.doesNotMatch(JSON.stringify(pin()), /alpine/i, 'no Alpine tag or tag suffix is left in the pin file');
});

test('the repository is created by envs/shared: its name is in the release set, and it is not a preview or standing repository', () => {
  const release = sharedList('ecr_repositories');
  for (const name of Object.keys(pin())) assert.ok(release.includes(name), `${name} is in var.ecr_repositories (default ${release.join(', ')})`);
  for (const name of Object.keys(pin())) assert.ok(!sharedList('preview_ecr_repositories').includes(name));
});

test('every pinned repository can carry an exception in the scan ignore list', () => {
  for (const e of Object.values(pin())) assert.ok(IMAGES.includes(e.repository), `${e.repository} is in IMAGES of tools/release/ignore-list.mjs`);
});

test('release.yml: the tool-images job needs resolve, matrix = the pin keys, runs as the release role, and nothing else needs it', () => {
  const text = job();
  assert.match(text, /^ {4}needs: resolve$/m);
  const apps = [...text.matchAll(/\{ app: ([a-z0-9-]+) \}/g)].map((m) => m[1]).sort();
  assert.deepEqual(apps, Object.keys(pin()).sort());
  assert.ok(text.includes(`PIN: ${PIN_PATH}`));
  const roles = [...text.matchAll(/role-to-assume: (.*)$/gm)].map((m) => m[1].trim());
  assert.deepEqual(roles, ['${{ vars.AWS_RELEASE_ROLE_ARN }}']);
  assert.doesNotMatch(text, /^\s+environment:/m);
  // Not part of the release record or the deploy chain: the digest is pinned in Terraform, not recorded per commit.
  for (const other of ['record', 'summary', 'deploy-staging', 'handoff']) {
    assert.doesNotMatch(yamlBlock(releaseYml(), `${other}:`, 2).split('\n').filter((l) => /^ {4}needs:/.test(l)).join('\n'), /tool-images/, `${other} does not wait for tool-images`);
  }
});

test('release.yml: the copy is by digest, verified, idempotent, and refuses a tag that holds another digest', () => {
  const copy = code(step('Copy the pinned image into private ECR'));
  assert.match(copy, /imagetools create --prefer-index=false --tag "\$\{REGISTRY\}\/\$\{REPOSITORY\}:\$\{TAG\}" "\$\{SOURCE\}@\$\{DIGEST\}"/, 'the source is named by digest, never by its floating tag');
  assert.doesNotMatch(copy, /SOURCE_TAG/, 'the floating upstream tag is never used to copy');
  assert.match(copy, /imagetools inspect "\$\{SOURCE\}@\$\{DIGEST\}"/, 'the source digest is resolved before the copy');
  assert.match(copy, /describe-images/, 'the digest the tag landed under is read back');
  assert.match(copy, /!= "\$DIGEST"/, 'and compared with the pin');
  const exists = code(step('Is the pinned image already in private ECR?'));
  assert.match(exists, /ImageNotFoundException/);
  assert.match(exists, /!= "\$DIGEST"/, 'a tag that holds another digest fails the run (the repository is IMMUTABLE)');
  assert.match(step('Copy the pinned image into private ECR'), /if: steps\.existing\.outputs\.found == 'false'/);
});

test('release.yml: the pin is validated before any credential', () => {
  const text = job();
  assert.ok(text.indexOf('- name: Read and validate the pin') > 0);
  assert.ok(text.indexOf('- name: Read and validate the pin') < text.indexOf('role-to-assume'));
  const pinStep = step('Read and validate the pin');
  assert.match(pinStep, /\^sha256:\[0-9a-f\]\{64\}\$/);
  assert.match(pinStep, /\^public\\\.ecr\\\.aws\//);
  assert.match(pinStep, /"zuz\/\$\{APP\}"/, 'the repository must be zuz/<app>');
});

test('release.yml: the mirrored image goes through the same Inspector gate as the app images', () => {
  assert.match(step('Require enhanced scanning on the registry (mirror)'), /get-registry-scanning-configuration/);
  assert.match(step('Require enhanced scanning on the registry (mirror)'), /!= "ENHANCED"/);
  const wait = step('Wait for the ECR scan of the mirrored image');
  assert.match(wait, /describe-image-scan-findings/);
  assert.match(wait, /"\$REPOSITORY"/);
  assert.match(wait, /imageDigest=\$\{DIGEST\}/);
  assert.match(wait, /FAILED \| UNSUPPORTED_IMAGE/);
  const gate = step('Fail on critical findings that have a fix (mirror)');
  assert.match(gate, /set -o pipefail/);
  assert.match(gate, /PARTIAL/);
  assert.match(gate, /SUPPRESSED/);
  assert.match(gate, /inspector2 list-findings/);
  assert.match(gate, /check-findings\.mjs --ignore \.github\/security\/image-scan-ignore\.json --image "\$\{REPOSITORY\}"/);
  assert.match(step('Validate the scan exception list (mirror)'), /check-findings\.mjs --ignore/);
  // The three steps are in this order: the guard, the wait, the gate.
  const text = job();
  assert.ok(text.indexOf('Require enhanced scanning on the registry (mirror)') < text.indexOf('Wait for the ECR scan of the mirrored image'));
  assert.ok(text.indexOf('Wait for the ECR scan of the mirrored image') < text.indexOf('Fail on critical findings that have a fix (mirror)'));
});

test('envs/staging/preview.tf: the db-tool image is the private copy by digest, from the pin file, and public ECR appears nowhere', () => {
  const src = read('infra/terraform/envs/staging/preview.tf');
  assert.doesNotMatch(code(src), /public\.ecr\.aws/);
  assert.match(src, /jsondecode\(file\("\$\{path\.module\}\/tool-images\.json"\)\)/);
  const td = /resource "aws_ecs_task_definition" "db_tool" \{[\s\S]*?\n\}\n/.exec(src);
  assert.ok(td, 'aws_ecs_task_definition.db_tool');
  assert.match(td[0], /image\s*=\s*local\.db_tool_image/);
  assert.match(src, /db_tool_image\s*=\s*"\$\{var\.ecr_registry\}\/\$\{local\.db_tool_pin\.repository\}@\$\{local\.db_tool_pin\.digest\}"/, 'registry from var.ecr_registry (the replica in the stack region), repository and digest from the pin');
  assert.match(src, /db_tool_pin\s*=\s*local\.tool_images\["postgres-tool"\]/);
  assert.ok(pin()['postgres-tool'], 'the pin has postgres-tool');
});

test('envs/staging/preview.tf: the db-tool group has the S3 prefix-list rule beside its existing rules, and the group is unchanged', () => {
  const src = read('infra/terraform/envs/staging/preview.tf');
  const rule = /resource "aws_vpc_security_group_egress_rule" "db_tool_s3" \{[\s\S]*?\n\}\n/.exec(src);
  assert.ok(rule, 'aws_vpc_security_group_egress_rule.db_tool_s3 is a new resource');
  assert.match(rule[0], /security_group_id\s*=\s*aws_security_group\.db_tool\.id/);
  assert.match(rule[0], /prefix_list_id\s*=\s*module\.network\.s3_prefix_list_id/);
  assert.match(rule[0], /from_port\s*=\s*443/);
  assert.match(rule[0], /to_port\s*=\s*443/);
  assert.match(rule[0], /ip_protocol\s*=\s*"tcp"/);
  assert.doesNotMatch(rule[0], /cidr_ipv4/);
  // No 0.0.0.0/0 on the group that holds the master credentials (owner decision 2026-12-14).
  assert.doesNotMatch(code(src), /0\.0\.0\.0\/0/);
  // The two rules and the group that existed stay as they were (the group's description is ForceNew).
  assert.match(src, /resource "aws_security_group" "db_tool" \{\n {2}name {8}= "\$\{local\.name\}-db-tool"\n {2}description = "One-off psql tasks for preview databases"/);
  assert.match(src, /resource "aws_vpc_security_group_egress_rule" "db_tool_postgres"/);
  assert.match(src, /resource "aws_vpc_security_group_egress_rule" "db_tool_https"/);
});

test('the db-tool execution role may pull the copy: the repository policy names it, and the role holds the managed pull policy', () => {
  const preview = read('infra/terraform/envs/staging/preview.tf');
  assert.match(preview, /resource "aws_iam_role" "db_tool_execution" \{\n {2}name {17}= "\$\{local\.name\}-db-tool-execution"/);
  assert.match(preview, /policy_arn = "arn:\$\{data\.aws_partition\.current\.partition\}:iam::aws:policy\/service-role\/AmazonECSTaskExecutionRolePolicy"/);
  assert.match(read('infra/terraform/envs/staging/main.tf'), /env\s*=\s*"staging"/);
  // zuz-staging-db-tool-execution matches the release pull pattern zuz-staging-*-execution of envs/shared.
  assert.match(read('infra/terraform/envs/shared/main.tf'), /role\/zuz-staging-\*-execution"/);
});

// The step scripts run for real under `bash -e` with stub `aws`, `docker` and `sleep` first on the PATH (as tools/release/release.test.mjs
// does for the image job's), where bash and jq exist.
const haveTools = ['bash', 'jq'].every((c) => spawnSync(c, ['--version'], { stdio: 'ignore' }).status === 0) && process.platform !== 'win32';
const maybe = haveTools ? test : test.skip;

/** The `run: |` script of a step, dedented. */
function runOf(stepText) {
  const lines = stepText.split('\n');
  const at = lines.findIndex((l) => /^\s+run: \|$/.test(l));
  assert.notEqual(at, -1, 'the step has a `run: |` script');
  const indent = lines[at].length - lines[at].trimStart().length;
  const body = [];
  for (const l of lines.slice(at + 1)) {
    if (l.trim() !== '' && l.length - l.trimStart().length <= indent) break;
    body.push(l);
  }
  const strip = Math.min(...body.filter((l) => l.trim() !== '').map((l) => l.length - l.trimStart().length));
  return body.map((l) => l.slice(strip)).join('\n');
}

const PINNED = `sha256:${'5'.repeat(64)}`;
const OTHER = `sha256:${'6'.repeat(64)}`;

/** Runs a step script with stubs. `ecr` is what `aws ecr describe-images` reports (or { missing: true }); `inspect` is what imagetools inspect prints. */
function runStep(name, { ecr, inspect = PINNED, createFails = false }) {
  const dir = mkdtempSync(join(tmpdir(), 'tool-images-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const out = join(dir, 'out');
  writeFileSync(out, '');
  const stub = (n, body) => { writeFileSync(join(bin, n), `#!/bin/bash\n${body}\n`); chmodSync(join(bin, n), 0o755); };
  stub('sleep', 'exit 0');
  stub('aws', `echo "aws $*" >> "${dir}/calls"
case "$*" in
  *"--query"*) ${ecr?.missing ? 'echo None' : `echo ${ecr}`};;
  *) ${ecr?.missing ? 'echo "An error occurred (ImageNotFoundException) when calling the DescribeImages operation" >&2; exit 254' : `echo '{"imageDetails":[{"imageDigest":"${ecr}"}]}'`};;
esac`);
  stub('docker', `echo "docker $*" >> "${dir}/calls"
case "$*" in
  *"imagetools inspect"*) echo ${inspect};;
  *"imagetools create"*) ${createFails ? 'exit 1' : 'exit 0'};;
esac`);
  writeFileSync(join(dir, 'script.sh'), runOf(step(name)));
  const r = spawnSync('bash', ['-e', join(dir, 'script.sh')], {
    env: {
      PATH: `${bin}:${process.env.PATH}`, GITHUB_OUTPUT: out, REGISTRY_ID: '111111111111', REGISTRY: '111111111111.dkr.ecr.us-east-1.amazonaws.com',
      SOURCE: 'public.ecr.aws/docker/library/postgres', REPOSITORY: 'zuz/postgres-tool', TAG: '16-bookworm-555555555555', DIGEST: PINNED, PIN: PIN_PATH,
    },
    encoding: 'utf8',
  });
  const calls = existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf8') : '';
  return { status: r.status, stdout: r.stdout + r.stderr, outputs: readFileSync(out, 'utf8'), calls };
}

maybe('the existing-image check: absent means copy, the pinned digest means skip, another digest fails', () => {
  const absent = runStep('Is the pinned image already in private ECR?', { ecr: { missing: true } });
  assert.equal(absent.status, 0);
  assert.match(absent.outputs, /found=false/);
  const same = runStep('Is the pinned image already in private ECR?', { ecr: PINNED });
  assert.equal(same.status, 0);
  assert.match(same.outputs, /found=true/);
  const other = runStep('Is the pinned image already in private ECR?', { ecr: OTHER });
  assert.notEqual(other.status, 0);
  assert.match(other.stdout, /::error::.*already in ECR as sha256:6+, but .* pins sha256:5+/);
  assert.doesNotMatch(other.outputs, /found=/);
});

maybe('the copy is a carbon copy of the digest, and a digest that lands differently fails the run', () => {
  const ok = runStep('Copy the pinned image into private ECR', { ecr: PINNED });
  assert.equal(ok.status, 0, ok.stdout);
  assert.match(ok.calls, new RegExp(`docker buildx imagetools create --prefer-index=false --tag 111111111111\\.dkr\\.ecr\\.us-east-1\\.amazonaws\\.com/zuz/postgres-tool:16-bookworm-555555555555 public\\.ecr\\.aws/docker/library/postgres@${PINNED}`));
  const landed = runStep('Copy the pinned image into private ECR', { ecr: OTHER });
  assert.notEqual(landed.status, 0);
  assert.match(landed.stdout, /::error::zuz\/postgres-tool:16-bookworm-555555555555 landed as sha256:6+, not the pinned sha256:5+/);
  const moved = runStep('Copy the pinned image into private ECR', { ecr: PINNED, inspect: OTHER });
  assert.notEqual(moved.status, 0);
  assert.doesNotMatch(moved.calls, /imagetools create/, 'a source that does not resolve to the pinned digest is never copied');
  const down = runStep('Copy the pinned image into private ECR', { ecr: PINNED, createFails: true });
  assert.notEqual(down.status, 0);
  assert.equal((down.calls.match(/imagetools create/g) ?? []).length, 4, 'a failed copy is retried, then fails');
  assert.doesNotMatch(down.calls, /describe-images/, 'and nothing is read back or recorded');
});
